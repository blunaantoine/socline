import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { getChariowConfig, getChariowSale } from '@/lib/chariow';
import { processDeposit } from '@/lib/wallet-actions';

export const dynamic = 'force-dynamic';

// GET /api/payment/chariow/status?transactionId=… — sondage du statut d'un
// dépôt Chariow (filet de sécurité si le webhook n'est pas encore configuré
// dans le tableau de bord Chariow, ou retour du navigateur).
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

    if (tx.status !== 'PENDING') {
      return NextResponse.json({
        success: true,
        status: tx.status,
        balance: null,
      });
    }

    const config = await getChariowConfig();
    if (!config) {
      return NextResponse.json({ success: true, status: 'PENDING', balance: null });
    }

    const sale = await getChariowSale(config.apiKey, tx.providerSaleId || '');
    let finalStatus: string = tx.status;
    if (sale.saleStatus === 'completed' || sale.paymentStatus === 'success') {
      const outcome = await processDeposit(tx.id, 'validate');
      finalStatus = outcome.ok ? 'COMPLETED' : String(tx.status);
    } else if (['failed', 'abandoned'].includes(sale.saleStatus)) {
      finalStatus = sale.saleStatus.toUpperCase();
    }

    const wallet = await db.wallet.findUnique({ where: { userId: auth.user.id } });
    return NextResponse.json({
      success: true,
      status: finalStatus,
      saleStatus: sale.saleStatus,
      balance: wallet?.balance ?? null,
    });
  } catch (error) {
    console.error('Chariow status error:', error);
    return NextResponse.json({ success: true, status: 'PENDING', balance: null });
  }
}
