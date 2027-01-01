import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { getChariowConfig, getChariowSale } from '@/lib/chariow';
import { processDeposit } from '@/lib/wallet-actions';

export const dynamic = 'force-dynamic';

// GET /api/payment/chariow/status?transactionId=… — sondage du statut d'un
// dépôt Chariow (EVOL-007).
//
//   · Flux « Prix libre » (EVOL-007) : le dépôt est créé AVANT le paiement,
//     sans identifiant de vente (l'API checkout ne concerne pas les produits
//     Prix libre). Tant que le webhook signé n'a pas confirmé, la réponse
//     est PENDING — le RETOUR DU NAVIGATEUR N'EST JAMAIS UNE PREUVE DE
//     PAIEMENT.
//   · Dépôts legacy (créés via l'API checkout, providerSaleId renseigné) :
//     le sondage GET /v1/sales/{id} reste utilisable comme filet de
//     sécurité.
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (!auth.authorized || !auth.user) return auth.response!;

  try {
    const { searchParams } = new URL(request.url);
    const transactionId = searchParams.get('transactionId');
    if (!transactionId) {
      return NextResponse.json({ error: 'transactionId requis' }, { status: 400 });
    }

    const tx = await db.walletTransaction.findUnique({
      where: { id: transactionId },
      include: { wallet: { select: { userId: true } } },
    });
    if (!tx || tx.provider !== 'CHARIOW' || tx.wallet.userId !== auth.user.id) {
      return NextResponse.json({ error: 'Transaction introuvable' }, { status: 404 });
    }

    const wallet = await db.wallet.findUnique({ where: { userId: auth.user.id } });
    const balance = wallet?.balance ?? null;

    if (tx.status !== 'PENDING') {
      return NextResponse.json({ success: true, status: tx.status, balance });
    }

    // Flux « Prix libre » : pas d'identifiant de vente connu avant le
    // webhook — la confirmation officielle reste le Pulse signé.
    if (!tx.providerSaleId) {
      return NextResponse.json({ success: true, status: 'PENDING', balance });
    }

    // Dépôt legacy avec identifiant de vente : sondage de secours.
    const config = await getChariowConfig();
    if (!config) {
      return NextResponse.json({ success: true, status: 'PENDING', balance });
    }

    const sale = await getChariowSale(config.apiKey, tx.providerSaleId);
    let finalStatus: string = tx.status;
    if (sale.saleStatus === 'completed' || sale.paymentStatus === 'success') {
      const outcome = await processDeposit(tx.id, 'validate');
      finalStatus = outcome.ok ? 'COMPLETED' : String(tx.status);
    } else if (['failed', 'abandoned'].includes(sale.saleStatus)) {
      finalStatus = sale.saleStatus.toUpperCase();
    }

    const walletAfter = await db.wallet.findUnique({ where: { userId: auth.user.id } });
    return NextResponse.json({
      success: true,
      status: finalStatus,
      saleStatus: sale.saleStatus,
      balance: walletAfter?.balance ?? null,
    });
  } catch (error) {
    console.error('Chariow status error:', error);
    return NextResponse.json({ success: true, status: 'PENDING', balance: null });
  }
}
