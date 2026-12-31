import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { getChariowConfig, initiateChariowCheckout } from '@/lib/chariow';
import { getBaseUrlFromRequest } from '@/lib/payment-settings';

export const dynamic = 'force-dynamic';

// POST /api/payment/chariow/create — initie un dépôt via la page de paiement
// Chariow (ÉVOLUTION-001). Le montant DOIT correspondre à un palier configuré
// par l'admin (price variant) : l'API Chariow ne supporte pas de montant
// libre (vérifié sur la documentation officielle).
export async function POST(request: NextRequest) {
  const auth = await requireAuth(request);
  if (!auth.authorized || !auth.user) return auth.response!;

  try {
    const body = await request.json().catch(() => null);
    const amount = Math.round(Number(body?.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: 'Montant invalide' }, { status: 400 });
    }

    const config = await getChariowConfig();
    if (!config) {
      return NextResponse.json(
        {
          error:
            'Chariow n\'est pas configuré (clé API / produit / paliers). L\'administrateur doit compléter la configuration dans le panneau admin.',
        },
        { status: 503 }
      );
    }

    const variant = config.variants.find((v) => v.amount === amount);
    if (!variant) {
      return NextResponse.json(
        {
          error: `Montant non proposé par Chariow. Paliers disponibles : ${config.variants
            .map((v) => v.amount.toLocaleString('fr-FR'))
            .join(', ')} XOF.`,
          variants: config.variants.map((v) => ({ amount: v.amount, label: v.label })),
        },
        { status: 400 }
      );
    }

    const user = await db.user.findUnique({ where: { id: auth.user.id } });
    if (!user) return NextResponse.json({ error: 'Compte introuvable' }, { status: 404 });

    const wallet = await db.wallet.upsert({
      where: { userId: user.id },
      update: {},
      create: { userId: user.id },
    });

    // Transaction de dépôt PENDING — créditera le solde uniquement à la
    // confirmation serveur (webhook signé ou sondage de statut).
    const tx = await db.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: 'DEPOSIT',
        amount,
        status: 'PENDING',
        paymentMethod: 'Chariow',
        provider: 'CHARIOW',
        phoneNumber: user.phone,
        description: `Rechargement Chariow — ${amount.toLocaleString('fr-FR')} XOF`,
        balanceAfter: wallet.balance,
      },
    });

    const baseUrl = getBaseUrlFromRequest(request);
    const checkout = await initiateChariowCheckout({
      apiKey: config.apiKey,
      productId: config.productId,
      variantId: variant.variantId,
      // Chariow exige un e-mail : les comptes Socline sont phone-first —
      // adresse technique dérivée du numéro quand aucun e-mail n'est renseigné.
      email: user.email || `${user.phone}@socline.app`,
      firstName: (user.name || 'Client').split(' ')[0],
      lastName: (user.name || 'Socline').split(' ').slice(1).join(' ') || 'Socline',
      phone: user.phone,
      baseUrl,
      customMetadata: {
        walletTransactionId: tx.id,
        userId: user.id,
        amount: String(amount),
      },
    });

    await db.walletTransaction.update({
      where: { id: tx.id },
      data: {
        checkoutUrl: checkout.checkoutUrl,
        providerSaleId: checkout.saleId,
        externalRef: checkout.saleId,
      },
    });

    return NextResponse.json({
      success: true,
      checkoutUrl: checkout.checkoutUrl,
      saleId: checkout.saleId,
      transactionId: tx.id,
    });
  } catch (error) {
    console.error('Chariow create error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Erreur lors de l\'initialisation du paiement' },
      { status: 500 }
    );
  }
}
