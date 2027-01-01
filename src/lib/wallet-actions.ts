// Atomic deposit / withdrawal processing shared by the admin endpoints.
//
// Both flows are implemented as guarded Prisma transactions:
//   - the status flip is a conditional updateMany (WHERE status = PENDING) so
//     a double-click or two concurrent admins can NEVER process twice;
//   - balance changes happen inside the same transaction (all-or-nothing);
//   - a notification (in-app + realtime + SMS) is sent AFTER the transaction
//     commits, via the centralized notify() service.

import { db } from '@/lib/db';
import { notify } from '@/lib/notify';
import { recordWasherWithdrawal, recordStationWithdrawal } from '@/lib/provider-ledger';

type DepositAction = 'validate' | 'reject';
type WithdrawalAction = 'approve' | 'reject';

export interface ProcessResult {
  ok: boolean;
  code:
    | 'OK'
    | 'NOT_FOUND'
    | 'ALREADY_PROCESSED'
    | 'NOT_A_DEPOSIT'
    | 'INSUFFICIENT_EARNINGS'
    | 'COMMISSION_DEBT'
    | 'ERROR';
  error?: string;
}

const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(2);
const fmtXof = (n: number) => `${fmt(n)} XOF`;

// ---------------------------------------------------------------------------
// DEPOSIT — admin validates (credits the wallet) or rejects.
// ---------------------------------------------------------------------------
export async function processDeposit(
  transactionId: string,
  action: DepositAction
): Promise<ProcessResult & { wallet?: { userId: string; balance: number } }> {
  let walletInfo: { userId: string; balance: number } | null = null;

  try {
    const outcome = await db.$transaction(async (tx) => {
      const transaction = await tx.walletTransaction.findUnique({
        where: { id: transactionId },
        include: { wallet: { select: { id: true, userId: true, balance: true } } },
      });

      if (!transaction) return { code: 'NOT_FOUND' as const };
      if (transaction.type !== 'DEPOSIT') return { code: 'NOT_A_DEPOSIT' as const };

      // Guarded status flip — fails (count 0) if already processed.
      const flip = await tx.walletTransaction.updateMany({
        where: { id: transactionId, status: 'PENDING' },
        data:
          action === 'validate'
            ? {
                status: 'COMPLETED',
                description: `Rechargement validé via ${transaction.paymentMethod ?? 'Mobile Money'}`,
              }
            : {
                status: 'FAILED',
                description: `Rechargement échoué via ${transaction.paymentMethod ?? 'Mobile Money'}`,
              },
      });

      if (flip.count === 0) return { code: 'ALREADY_PROCESSED' as const };

      if (action === 'validate') {
        const updatedWallet = await tx.wallet.update({
          where: { id: transaction.wallet.id },
          data: {
            balance: { increment: transaction.amount },
            totalDeposited: { increment: transaction.amount },
          },
        });

        await tx.walletTransaction.update({
          where: { id: transactionId },
          data: { balanceAfter: updatedWallet.balance },
        });

        return {
          code: 'OK' as const,
          wallet: { userId: transaction.wallet.userId, balance: updatedWallet.balance },
        };
      }

      return {
        code: 'OK' as const,
        wallet: { userId: transaction.wallet.userId, balance: transaction.wallet.balance },
      };
    });

    if (outcome.code !== 'OK') {
      return { ok: false, code: outcome.code };
    }
    walletInfo = outcome.wallet!;
  } catch (error) {
    console.error('[WalletActions] processDeposit error:', error);
    return { ok: false, code: 'ERROR', error: 'Erreur lors du traitement du dépôt' };
  }

  // Notification AFTER commit (in-app + realtime + SMS).
  try {
    const user = await db.user.findUnique({
      where: { id: walletInfo.userId },
      select: { phone: true },
    });
    const phone = user?.phone ?? '';

    if (action === 'validate') {
      await notify({
        userId: walletInfo.userId,
        type: 'payment',
        title: 'Rechargement validé',
        message: `Votre rechargement a été validé. Nouveau solde : ${fmtXof(walletInfo.balance)}.`,
        sms: phone
          ? {
              phone,
              text: `Socline: Rechargement valide. Nouveau solde: ${fmt(walletInfo.balance)} XOF.`,
            }
          : undefined,
      });
    } else {
      await notify({
        userId: walletInfo.userId,
        type: 'payment',
        title: 'Rechargement échoué',
        message: `Votre demande de rechargement n'a pas été validée. Contactez le support si vous avez déjà payé.`,
        sms: phone
          ? {
              phone,
              text: `Socline: Rechargement non valide. Contactez le support si vous avez paye.`,
            }
          : undefined,
      });
    }
  } catch (error) {
    console.warn('[WalletActions] deposit notification failed:', error);
  }

  return { ok: true, code: 'OK', wallet: walletInfo };
}

// ---------------------------------------------------------------------------
// WITHDRAWAL — admin approves (debits the washer earnings) or rejects.
// ---------------------------------------------------------------------------
export async function processWithdrawal(
  withdrawalId: string,
  action: WithdrawalAction
): Promise<ProcessResult> {
  let info: { washerUserId: string; amount: number; balanceAfter: number | null } | null = null;

  try {
    const outcome = await db.$transaction(async (tx) => {
      const withdrawal = await tx.washerWithdrawal.findUnique({
        where: { id: withdrawalId },
        include: { washer: { select: { userId: true } } },
      });

      if (!withdrawal) return { code: 'NOT_FOUND' as const };

      // Guarded status flip — fails (count 0) if already processed.
      const flip = await tx.washerWithdrawal.updateMany({
        where: { id: withdrawalId, status: 'PENDING' },
        data:
          action === 'approve'
            ? { status: 'COMPLETED', processedAt: new Date() }
            : { status: 'REJECTED', processedAt: new Date() },
      });

      if (flip.count === 0) return { code: 'ALREADY_PROCESSED' as const };

      if (action === 'approve') {
        // BUG-007 : revalidation serveur À l'approbation — une commission
        // espèces impayée bloque le retrait même si la demande avait été
        // créée avant l'apparition de la dette.
        const current = await tx.washer.findUnique({
          where: { id: withdrawal.washerId },
          select: { cashDebt: true },
        });
        if (current && current.cashDebt > 0) {
          throw new Error('COMMISSION_DEBT');
        }

        // BUG-007 : le décompte passe par le registre comptable (écriture
        // WITHDRAWAL, idempotente) — plus jamais de mutation silencieuse.
        const ledgerOk = await recordWasherWithdrawal(tx, {
          washerId: withdrawal.washerId,
          withdrawalId: withdrawal.id,
          amount: withdrawal.amount,
        });
        if (!ledgerOk) {
          throw new Error('ALREADY_PROCESSED');
        }

        const washer = await tx.washer.findUnique({
          where: { id: withdrawal.washerId },
          select: { totalEarnings: true },
        });

        // Roll the whole transaction back if the earnings went negative
        // (concurrent-withdrawal race).
        if (!washer || washer.totalEarnings < 0) {
          throw new Error('INSUFFICIENT_EARNINGS');
        }

        return {
          code: 'OK' as const,
          washerUserId: withdrawal.washer.userId,
          amount: withdrawal.amount,
          balanceAfter: washer.totalEarnings,
        };
      }

      return {
        code: 'OK' as const,
        washerUserId: withdrawal.washer.userId,
        amount: withdrawal.amount,
        balanceAfter: null,
      };
    });

    if (outcome.code !== 'OK') {
      return { ok: false, code: outcome.code };
    }
    info = {
      washerUserId: outcome.washerUserId!,
      amount: outcome.amount,
      balanceAfter: outcome.balanceAfter,
    };
  } catch (error) {
    if (error instanceof Error && error.message === 'INSUFFICIENT_EARNINGS') {
      return {
        ok: false,
        code: 'INSUFFICIENT_EARNINGS',
        error: 'Solde insuffisant sur les gains du laveur (déjà retiré ?)',
      };
    }
    if (error instanceof Error && error.message === 'COMMISSION_DEBT') {
      return {
        ok: false,
        code: 'COMMISSION_DEBT',
        error: 'Commission espèces non réglée : le retrait reste bloqué jusqu\u2019à la régularisation.',
      };
    }
    console.error('[WalletActions] processWithdrawal error:', error);
    return { ok: false, code: 'ERROR', error: 'Erreur lors du traitement du retrait' };
  }

  // Notification AFTER commit (in-app + realtime + SMS).
  try {
    const user = await db.user.findUnique({
      where: { id: info.washerUserId },
      select: { phone: true },
    });
    const phone = user?.phone ?? '';

    if (action === 'approve') {
      await notify({
        userId: info.washerUserId,
        type: 'payment',
        title: 'Retrait approuvé',
        message:
          info.balanceAfter != null
            ? `Votre retrait de ${fmtXof(info.amount)} a été approuvé et payé sur votre Mobile Money. Nouveau solde de gains : ${fmtXof(info.balanceAfter)}.`
            : `Votre retrait de ${fmtXof(info.amount)} a été approuvé et payé sur votre Mobile Money.`,
        sms: phone
          ? {
              phone,
              text: `Socline: Retrait de ${fmt(info.amount)} XOF approuve et paye.`,
            }
          : undefined,
      });
    } else {
      await notify({
        userId: info.washerUserId,
        type: 'payment',
        title: 'Retrait refusé',
        message: `Votre demande de retrait de ${fmtXof(info.amount)} a été refusée. Le montant reste sur vos gains.`,
        sms: phone
          ? {
              phone,
              text: `Socline: Retrait de ${fmt(info.amount)} XOF refuse. Le montant reste sur vos gains.`,
            }
          : undefined,
      });
    }
  } catch (error) {
    console.warn('[WalletActions] withdrawal notification failed:', error);
  }

  return { ok: true, code: 'OK' };
}

// ---------------------------------------------------------------------------
// BUG-015 / portefeuille STATION — traitement admin d'une demande de retrait
// station (même contrat atomique que processWithdrawal laveur) :
//   · flip conditionnel PENDING → COMPLETED/REJECTED (anti double-clic) ;
//   · approbation : revalidation serveur de la dette de commission espèces
//     de la station + décompte par le REGISTRE (écriture WITHDRAWAL
//     idempotente, débit du solde earningsBalance) ;
//   · notification de la station APRÈS le commit (in-app + SMS best-effort).
// ---------------------------------------------------------------------------
export async function processStationWithdrawal(
  withdrawalId: string,
  action: WithdrawalAction
): Promise<ProcessResult> {
  let info: { ownerUserId: string; amount: number; balanceAfter: number | null } | null = null;

  try {
    const outcome = await db.$transaction(async (tx) => {
      const withdrawal = await tx.stationWithdrawal.findUnique({
        where: { id: withdrawalId },
        include: { station: { select: { ownerId: true } } },
      });

      if (!withdrawal) return { code: 'NOT_FOUND' as const };

      // Flip conditionnel — échoue (count 0) si déjà traitée.
      const flip = await tx.stationWithdrawal.updateMany({
        where: { id: withdrawalId, status: 'PENDING' },
        data:
          action === 'approve'
            ? { status: 'COMPLETED', processedAt: new Date() }
            : { status: 'REJECTED', processedAt: new Date() },
      });

      if (flip.count === 0) return { code: 'ALREADY_PROCESSED' as const };

      if (action === 'approve') {
        // Commission espèces impayée → retrait bloqué (parité laveur).
        const current = await tx.station.findUnique({
          where: { id: withdrawal.stationId },
          select: { cashDebt: true },
        });
        if (current && current.cashDebt > 0) {
          throw new Error('COMMISSION_DEBT');
        }

        // Décompte par le registre (écriture WITHDRAWAL idempotente).
        const ledgerOk = await recordStationWithdrawal(tx, {
          stationId: withdrawal.stationId,
          withdrawalId: withdrawal.id,
          amount: withdrawal.amount,
        });
        if (!ledgerOk) {
          throw new Error('ALREADY_PROCESSED');
        }

        const station = await tx.station.findUnique({
          where: { id: withdrawal.stationId },
          select: { earningsBalance: true },
        });

        // Rollback si le solde devenait négatif (retraits concurrents).
        if (!station || station.earningsBalance < 0) {
          throw new Error('INSUFFICIENT_EARNINGS');
        }

        return {
          code: 'OK' as const,
          ownerUserId: withdrawal.station.ownerId,
          amount: withdrawal.amount,
          balanceAfter: station.earningsBalance,
        };
      }

      return {
        code: 'OK' as const,
        ownerUserId: withdrawal.station.ownerId,
        amount: withdrawal.amount,
        balanceAfter: null,
      };
    });

    if (outcome.code !== 'OK') {
      return { ok: false, code: outcome.code };
    }
    info = {
      ownerUserId: outcome.ownerUserId!,
      amount: outcome.amount,
      balanceAfter: outcome.balanceAfter,
    };
  } catch (error) {
    if (error instanceof Error && error.message === 'INSUFFICIENT_EARNINGS') {
      return {
        ok: false,
        code: 'INSUFFICIENT_EARNINGS',
        error: 'Solde insuffisant sur le portefeuille de la station (déjà retiré ?)',
      };
    }
    if (error instanceof Error && error.message === 'COMMISSION_DEBT') {
      return {
        ok: false,
        code: 'COMMISSION_DEBT',
        error: 'Commission espèces non réglée par la station : le retrait reste bloqué jusqu\u2019à la régularisation.',
      };
    }
    console.error('[WalletActions] processStationWithdrawal error:', error);
    return { ok: false, code: 'ERROR', error: 'Erreur lors du traitement du retrait station' };
  }

  // Notification APRÈS le commit (in-app + SMS best-effort).
  try {
    const user = await db.user.findUnique({
      where: { id: info.ownerUserId },
      select: { phone: true },
    });
    const phone = user?.phone ?? '';

    if (action === 'approve') {
      await notify({
        userId: info.ownerUserId,
        type: 'payment',
        title: 'Retrait station approuvé',
        message:
          info.balanceAfter != null
            ? `Le retrait de ${fmtXof(info.amount)} de votre station a été approuvé et payé sur votre Mobile Money. Nouveau solde disponible : ${fmtXof(info.balanceAfter)}.`
            : `Le retrait de ${fmtXof(info.amount)} de votre station a été approuvé et payé sur votre Mobile Money.`,
        sms: phone
          ? { phone, text: `Socline: Retrait station de ${fmt(info.amount)} XOF approuve et paye.` }
          : undefined,
      });
    } else {
      await notify({
        userId: info.ownerUserId,
        type: 'payment',
        title: 'Retrait station refusé',
        message: `La demande de retrait de ${fmtXof(info.amount)} de votre station a été refusée. Le montant reste sur votre solde.`,
        sms: phone
          ? { phone, text: `Socline: Retrait station de ${fmt(info.amount)} XOF refuse. Le montant reste sur votre solde.` }
          : undefined,
      });
    }
  } catch (error) {
    console.warn('[WalletActions] station withdrawal notification failed:', error);
  }

  return { ok: true, code: 'OK' };
}
