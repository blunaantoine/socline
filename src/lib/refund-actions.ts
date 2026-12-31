// ---------------------------------------------------------------------------
// Traitement ADMIN des demandes de remboursement (règle 2026-12).
//
// processRefund(refundId, action, adminId) — transaction gardée :
//   - APPROVE : flip conditionnel PENDING → APPROVED (anti double-clic),
//     crédit du portefeuille client + transaction REFUND COMPLETED
//     (anti-doublon par commande), flip du Payment COMPLETED → REFUNDED,
//     Order.refundStatus = 'APPROVED'.
//   - REJECT  : flip conditionnel PENDING → REJECTED, aucun mouvement
//     d'argent, Order.refundStatus = 'REJECTED'.
//
// Codes de retour (même convention que processWithdrawal) :
//   NOT_FOUND | ALREADY_PROCESSED | OK | ERROR
// ---------------------------------------------------------------------------
import { db } from '@/lib/db';

export type ProcessRefundAction = 'approve' | 'reject';

export interface ProcessRefundResult {
  ok: boolean;
  code: 'NOT_FOUND' | 'ALREADY_PROCESSED' | 'OK' | 'ERROR';
  refund?: {
    id: string;
    orderId: string;
    clientId: string;
    amount: number;
    status: string;
  };
}

/**
 * Statue sur une demande de remboursement PENDING. Aucun crédit n'est
 * effectué ailleurs que dans cette transaction gardée.
 */
export async function processRefund(
  refundId: string,
  action: ProcessRefundAction,
  adminId: string,
  note?: string
): Promise<ProcessRefundResult> {
  try {
    const outcome = await db.$transaction(async (tx) => {
      const request = await tx.refundRequest.findUnique({
        where: { id: refundId },
        include: { order: { select: { orderNumber: true } } },
      });
      if (!request) {
        return { code: 'NOT_FOUND' as const, request: null };
      }
      if (request.status !== 'PENDING') {
        return { code: 'ALREADY_PROCESSED' as const, request };
      }

      // Flip conditionnel : seul le PREMIER appel passe (anti double-clic /
      // double admin). Les suivants voient ALREADY_PROCESSED.
      const flipped = await tx.refundRequest.updateMany({
        where: { id: refundId, status: 'PENDING' },
        data: {
          status: action === 'approve' ? 'APPROVED' : 'REJECTED',
          reviewedBy: adminId,
          reviewedAt: new Date(),
          ...(note ? { reviewNote: note } : {}),
        },
      });
      if (flipped.count === 0) {
        return { code: 'ALREADY_PROCESSED' as const, request };
      }

      if (action === 'approve') {
        // Anti-double remboursement : une seule transaction REFUND par commande.
        const existingRefundTx = await tx.walletTransaction.findFirst({
          where: { orderId: request.orderId, type: 'REFUND', status: 'COMPLETED' },
        });
        if (!existingRefundTx) {
          const wallet = await tx.wallet.upsert({
            where: { userId: request.clientId },
            update: {},
            create: { userId: request.clientId },
          });
          const updatedWallet = await tx.wallet.update({
            where: { id: wallet.id },
            data: {
              balance: { increment: request.amount },
              totalSpent: { decrement: Math.min(request.amount, wallet.totalSpent) },
            },
          });
          await tx.walletTransaction.create({
            data: {
              walletId: wallet.id,
              type: 'REFUND',
              amount: request.amount,
              status: 'COMPLETED',
              orderId: request.orderId,
              description: `Remboursement validé — commande ${request.order.orderNumber}`,
              balanceAfter: updatedWallet.balance,
            },
          });
        }

        // Le paiement wallet est officiellement remboursé (s'il était COMPLETED).
        await tx.payment.updateMany({
          where: { orderId: request.orderId, status: 'COMPLETED' },
          data: { status: 'REFUNDED' },
        });

        await tx.order.update({
          where: { id: request.orderId },
          data: { refundStatus: 'APPROVED' },
        });
      } else {
        // Rejet : l'argent reste à SOCLINE — décision traçable, aucun mouvement.
        await tx.order.update({
          where: { id: request.orderId },
          data: { refundStatus: 'REJECTED' },
        });
      }

      return { code: 'OK' as const, request };
    });

    if (outcome.code === 'NOT_FOUND') return { ok: false, code: 'NOT_FOUND' };
    if (outcome.code === 'ALREADY_PROCESSED') {
      return {
        ok: false,
        code: 'ALREADY_PROCESSED',
        refund: {
          id: outcome.request.id,
          orderId: outcome.request.orderId,
          clientId: outcome.request.clientId,
          amount: outcome.request.amount,
          status: outcome.request.status,
        },
      };
    }
    return {
      ok: true,
      code: 'OK',
      refund: {
        id: outcome.request.id,
        orderId: outcome.request.orderId,
        clientId: outcome.request.clientId,
        amount: outcome.request.amount,
        status: outcome.request.status,
      },
    };
  } catch (error) {
    console.error('[Refunds] processRefund error:', error);
    return { ok: false, code: 'ERROR' };
  }
}
