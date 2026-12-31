// ---------------------------------------------------------------------------
// Annulation de commande — règles financières (BUG-005).
//
// Le montant « réellement payé » fait foi : il est lu depuis la transaction
// PAYMENT du portefeuille client (post-promotion), JAMAIS depuis le prix
// initial. Règles appliquées (cahier des charges §5) :
//
//   - Annulation CLIENT avant le départ du laveur (PENDING/ACCEPTED/EN_ROUTE)
//     → remboursement intégral, aucun frais.
//   - Annulation CLIENT après arrivée / début du lavage (ARRIVED/IN_PROGRESS)
//     → frais de déplacement éventuels (settings `cancellation_fee`, DÉFAUT 0 :
//     aucune retenue tant que la politique commerciale n'est pas validée par
//     SOCLINE), solde remboursé, frais crédés au laveur en compensation.
//   - Annulation LAVEUR → remboursement intégral du client, AUCUN frais pour
//     le client (le motif est obligatoire, contrôlé dans les routes).
//   - Paiement CASH jamais encaissé (Payment PENDING) → paiement annulé,
//     aucun remboursement dû.
//   - Commande prépayée (abonnement/entreprise) → pas de remboursement
//     portefeuille (l'usage est annulé séparément), pas de frais.
//
// Anti-double remboursement : flip conditionnel du Payment (COMPLETED →
// REFUNDED, WHERE status='COMPLETED') + garde sur l'absence d'une transaction
// REFUND existante pour la commande — le tout dans la transaction Prisma de
// l'annulation (même atomicité que le changement de statut).
// ---------------------------------------------------------------------------
import { db } from '@/lib/db';
import { recordCancelCompensation } from '@/lib/provider-ledger';

export type CancelActor = 'CLIENT' | 'WASHER' | 'ADMIN';

/** Statuts depuis lesquels le client peut annuler (cas A à E du §5.1). */
export const CLIENT_CANCELLABLE_STATUSES = [
  'PENDING',
  'ACCEPTED',
  'EN_ROUTE',
  'ARRIVED',
  'IN_PROGRESS',
];

export interface CancellationFinancialsInput {
  orderId: string;
  orderNumber: string;
  clientId: string;
  /** Statut AVANT l'annulation — détermine la phase (§5.1). */
  statusBefore: string;
  cancelledBy: CancelActor;
  payment: { id: string; method: string; status: string; amount: number } | null;
  isPrepaid: boolean;
  washerId: string | null;
  promoCode: string | null;
  reason: string | null;
}

export interface CancellationFinancialsResult {
  refundAmount: number;
  cancellationFee: number;
  washerCompensation: number;
}

/**
 * Frais de déplacement configurables (settings `cancellation_fee`).
 * DÉFAUT 0 : tant que SOCLINE n'a pas validé sa politique tarifaire, aucun
 * montant n'est retenu sur les clients (remboursement intégral partout).
 */
export async function getCancellationFee(): Promise<number> {
  try {
    const row = await db.setting.findUnique({ where: { key: 'cancellation_fee' } });
    const parsed = Number(row?.value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

/**
 * Applique toutes les conséquences financières d'une annulation, DANS la
 * transaction Prisma fournie (tx) — à appeler uniquement pour un passage à
 * CANCELLED. Retourne le résumé pour les notifications post-commit.
 */
export async function applyCancellationFinancials(
  tx: any,
  input: CancellationFinancialsInput
): Promise<CancellationFinancialsResult> {
  // Montant réellement débité du portefeuille client pour cette commande.
  // Source de vérité = la transaction PAYMENT COMPLETED (elle n'existe que
  // si le portefeuille a réellement été débité via PATCH /api/wallet).
  const paymentTx = await tx.walletTransaction.findFirst({
    where: { orderId: input.orderId, type: 'PAYMENT', status: 'COMPLETED' },
  });
  const paid = paymentTx ? Math.max(0, paymentTx.amount) : 0;

  // Frais de déplacement : uniquement si le laveur était déjà arrivé (ou
  // lavage commencé) ET que l'annulation émane du client. Annulation laveur
  // ou admin : jamais de frais pour le client.
  let fee = 0;
  if (
    input.cancelledBy === 'CLIENT' &&
    !input.isPrepaid &&
    ['ARRIVED', 'IN_PROGRESS'].includes(input.statusBefore)
  ) {
    fee = Math.min(paid, await getCancellationFee());
  }
  const refund = input.cancelledBy === 'WASHER' ? paid : Math.max(0, paid - fee);
  const compensation = fee; // la totalité des frais retenus indemnise le laveur

  // 1) Traçabilité financière sur la commande (qui a annulé, montants).
  await tx.order.update({
    where: { id: input.orderId },
    data: {
      cancelledBy: input.cancelledBy,
      cancelCategory: `${input.cancelledBy}_CANCEL`,
      refundAmount: refund,
      cancellationFee: fee,
      washerCompensation: compensation,
    },
  });

  // 2) Paiement CASH jamais encaissé → annulé (aucun remboursement dû).
  if (input.payment && input.payment.method === 'CASH' && input.payment.status === 'PENDING') {
    await tx.payment.updateMany({
      where: { id: input.payment.id, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
  }

  // 3) Remboursement portefeuille client — fondé sur la transaction PAYMENT
  // COMPLETED (preuve du débit réel, même si le Payment record est absent).
  // Anti-double : une seule transaction REFUND possible par commande.
  if (paid > 0) {
    if (input.payment) {
      await tx.payment.updateMany({
        where: { id: input.payment.id, status: 'COMPLETED' },
        data: { status: 'REFUNDED' },
      });
    }
    const existingRefund = await tx.walletTransaction.findFirst({
      where: { orderId: input.orderId, type: 'REFUND', status: 'COMPLETED' },
    });
    if (!existingRefund) {
      const wallet = await tx.wallet.upsert({
        where: { userId: input.clientId },
        update: {},
        create: { userId: input.clientId },
      });
      const updatedWallet = await tx.wallet.update({
        where: { id: wallet.id },
        data: {
          balance: { increment: refund },
          totalSpent: { decrement: Math.min(refund, wallet.totalSpent) },
        },
      });
      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: 'REFUND',
          amount: refund,
          status: 'COMPLETED',
          orderId: input.orderId,
          description: `Remboursement commande ${input.orderNumber}${input.reason ? ` — ${input.reason}` : ''}`,
          balanceAfter: updatedWallet.balance,
        },
      });
    }
  }

  // 4) Compensation du laveur (déplacement engagé, frais retenus au client)
  //    — via le registre comptable (BUG-007 : écriture CANCEL_COMPENSATION
  //    identifiable, idempotente par commande).
  if (compensation > 0 && input.washerId) {
    await recordCancelCompensation(tx, {
      washerId: input.washerId,
      orderId: input.orderId,
      amount: compensation,
    });
  }

  // 5) Code promo : la commande annulée ne consomme plus le compteur global.
  if (input.promoCode) {
    await tx.promotion.updateMany({
      where: { code: input.promoCode, currentUses: { gt: 0 } },
      data: { currentUses: { decrement: 1 } },
    });
  }

  return { refundAmount: refund, cancellationFee: fee, washerCompensation: compensation };
}
