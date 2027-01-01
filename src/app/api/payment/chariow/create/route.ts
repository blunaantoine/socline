import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { getChariowConfig } from '@/lib/chariow';

export const dynamic = 'force-dynamic';

// POST /api/payment/chariow/create — enregistre l'intention de recharge
// « Prix libre » (EVOL-007) et renvoie l'URL de la page produit Chariow où
// le client paie du montant qu'il a choisi.
//
// FAIT VÉRIFIÉ (doc officielle + spec OpenAPI) : POST /v1/checkout n'expose
// AUCUN champ montant et REJETTE les produits « Prix libre » (422 Pay-what-
// you-want not supported). Le paiement se fait donc sur la PAGE PRODUIT
// PUBLIQUE Chariow ; la confirmation officielle revient par le webhook
// signé « Pulse » (successful.sale) — jamais par le retour du navigateur.
//
//   · Le montant saisi est validé contre les limites min/max configurées.
//   · Un dépôt PENDING est créé (traçabilité + rapprochement webhook par
//     numéro de téléphone du payeur) ; le solde n'est crédité QU'à la
//     confirmation serveur (webhook vérifié + double contrôle GET /sales).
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
            'Chariow n\'est pas configuré (clé API, secret Pulse, URL du produit). L\'administrateur doit compléter la configuration dans le panneau admin.',
        },
        { status: 503 }
      );
    }

    // Limites du montant libre (EVOL-007 §2) — appliquées côté serveur.
    if (amount < config.minDeposit || amount > config.maxDeposit) {
      return NextResponse.json(
        {
          error: `Montant hors limites : entre ${config.minDeposit.toLocaleString('fr-FR')} et ${config.maxDeposit.toLocaleString('fr-FR')} XOF.`,
          minAmount: config.minDeposit,
          maxAmount: config.maxDeposit,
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

    // Transaction de dépôt PENDING — référence interne pour le suivi ; le
    // crédit n'aura lieu qu'à la confirmation serveur (webhook signé).
    const reference = `CHR-${Date.now().toString(36).toUpperCase()}-${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;
    const tx = await db.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: 'DEPOSIT',
        amount,
        status: 'PENDING',
        paymentMethod: 'Chariow',
        provider: 'CHARIOW',
        phoneNumber: user.phone,
        externalRef: reference,
        description: `Rechargement Chariow (Prix libre) — ${amount.toLocaleString('fr-FR')} XOF — réf. ${reference}`,
        balanceAfter: wallet.balance,
      },
    });

    return NextResponse.json({
      success: true,
      // Page produit publique Chariow (« Prix libre ») — le client y saisit
      // et règle son montant ; l'URL de retour est configurée sur le produit
      // dans le tableau de bord Chariow.
      redirectUrl: config.productUrl,
      transactionId: tx.id,
      reference,
      minAmount: config.minDeposit,
      maxAmount: config.maxDeposit,
    });
  } catch (error) {
    console.error('Chariow create error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Erreur lors de l\'initialisation du paiement' },
      { status: 500 }
    );
  }
}
