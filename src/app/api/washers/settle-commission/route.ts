import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { notify } from '@/lib/notify';
import { settleCashDebt } from '@/lib/provider-ledger';

// POST /api/washers/settle-commission
// ---------------------------------------------------------------
// BUG-007 (compte YTRDR) : le laveur rembourse sa dette de commission
// espèces (cashDebt). AVANT, seule source admise = solde du portefeuille
// de recharge → « Portefeuille vide — rechargez-le d'abord » alors que
// l'écran affichait des gains : contradiction (deux registres disjoints).
// APRÈS, deux sources au choix :
//   source "WALLET"   — portefeuille de recharge (comportement historique) ;
//   source "EARNINGS"  — prélèvement sur les gains disponibles (netting :
//                        la dette EST la part plateforme d'espèces détenues).
// Chaque règlement écrit une entrée DEBT_SETTLEMENT dans le registre
// comptable (vérifiable) + une trace portefeuille le cas échéant.
//
// Body: { source?: "WALLET" | "EARNINGS", amount?: number }
//   — défauts : source = "EARNINGS" si le portefeuille est vide, sinon
//     "WALLET" ; montant = toute la dette.
export async function POST(request: NextRequest) {
  const auth = await requireAuth(request);
  if (!auth.authorized) return auth.response!;

  let body: { source?: string; amount?: number } = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const requestedSource =
    body.source === 'WALLET' || body.source === 'EARNINGS' ? body.source : null;

  try {
    const washer = await db.washer.findUnique({
      where: { userId: auth.user!.id },
      include: { user: { select: { name: true, phone: true } } },
    });

    if (!washer) {
      return NextResponse.json(
        { success: false, error: 'Profil de laveur introuvable' },
        { status: 404 }
      );
    }

    if (washer.cashDebt <= 0) {
      return NextResponse.json(
        { success: false, error: 'Aucune commission à régler' },
        { status: 400 }
      );
    }

    // Source : demandée, sinon la plus pertinente automatiquement — les
    // gains couvrent la dette quand le portefeuille de recharge est vide.
    const wallet = await db.wallet.findUnique({
      where: { userId: auth.user!.id },
    });
    const source =
      requestedSource ??
      (wallet && wallet.balance > 0 ? 'WALLET' : 'EARNINGS');

    const result = await db.$transaction(async (tx) =>
      settleCashDebt(tx, {
        washerId: washer.id,
        amount: body.amount,
        source,
        userId: auth.user!.id,
      })
    );

    const fmt = (n: number) => n.toLocaleString('fr-FR');
    const sourceLabel =
      result.fromWallet > 0 && result.fromEarnings > 0
        ? 'portefeuille + gains'
        : result.fromWallet > 0
          ? 'portefeuille'
          : 'gains';

    // Notify the washer + every active admin (recovery trace) — best-effort.
    try {
      await notify({
        userId: auth.user!.id,
        type: 'payment',
        title: 'Commission réglée ✅',
        message: result.remainingDebt > 0
          ? `${fmt(result.settled)} XOF prélevés de vos ${sourceLabel === 'gains' ? 'gains' : 'gains/portefeuille'}. Il reste ${fmt(result.remainingDebt)} XOF de commission à régler.`
          : `${fmt(result.settled)} XOF réglés via ${sourceLabel}. Votre commission est entièrement réglée — vous pouvez retirer vos gains.`,
        data: { settled: result.settled, remaining: result.remainingDebt },
      });

      const admins = await db.user.findMany({
        where: { role: 'ADMIN', isActive: true },
        select: { id: true },
      });

      for (const admin of admins) {
        await notify({
          userId: admin.id,
          type: 'payment',
          title: 'Commission espèces récupérée 💰',
          message: `${washer.user?.name ?? 'Un laveur'} a réglé ${fmt(result.settled)} XOF de commission${result.remainingDebt > 0 ? ` (reste dû : ${fmt(result.remainingDebt)} XOF)` : ' — dette soldée ✅'}.`,
          data: { washerId: washer.id, settled: result.settled, remaining: result.remainingDebt },
        });
      }
    } catch (error) {
      console.warn('[SettleCommission] notification failed:', error);
    }

    return NextResponse.json({
      success: true,
      settled: result.settled,
      fromWallet: result.fromWallet,
      fromEarnings: result.fromEarnings,
      remainingDebt: result.remainingDebt,
      message:
        result.remainingDebt > 0
          ? `${fmt(result.settled)} XOF réglés. Il reste ${fmt(result.remainingDebt)} XOF de commission à payer.`
          : `Commission entièrement réglée (${fmt(result.settled)} XOF) ✅`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('Portefeuille de recharge vide')) {
      return NextResponse.json(
        { success: false, error: message },
        { status: 400 }
      );
    }
    if (message.includes('Aucun gain disponible')) {
      return NextResponse.json(
        { success: false, error: message },
        { status: 400 }
      );
    }
    console.error('Settle commission error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors du règlement de la commission' },
      { status: 500 }
    );
  }
}
