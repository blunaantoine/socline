// ---------------------------------------------------------------------------
// Annulation de commande — règles financières (BUG-005 + règles 2026-12).
//
// RÈGLE 1 — Source de vérité du « payé » : la transaction PAYMENT COMPLETED
// du portefeuille client (argent RÉELLEMENT prélevé via PATCH /api/wallet).
//   - Paiement ESPÈCES → jamais prélevé du portefeuille → AUCUN
//     remboursement, aucun frais (le client ne paye les espèces qu'à la
//     fin du lavage : une commande annulée n'a rien encaissé).
//   - Commande prépayée (abonnement/entreprise) → la séance est annulée
//     séparément, aucun remboursement d'argent.
//   - Paiement WALLET → remboursement du montant réellement débité
//     (post-promotion), moins les frais éventuels.
//
// RÈGLE 2 — VALIDATION ADMIN OBLIGATOIRE : l'annulation n'écrête JAMAIS le
// solde du client. Elle enregistre une RefundRequest PENDING (+ Order
// refundStatus='PENDING'). Le crédit du portefeuille, la transaction REFUND
// et le flip du Payment (COMPLETED→REFUNDED) n'ont lieu que lorsque qu'un
// ADMIN valide la demande (src/lib/refund-actions.ts → processRefund).
//
// Frais de déplacement (settings `cancellation_fee`, DÉFAUT 0 = remboursement
// intégral tant que la politique commerciale n'est pas validée par SOCLINE) :
// retenus uniquement si le laveur était arrivé (ou lavage commencé), que
// l'annulation émane du CLIENT et que la commande était payée par
// portefeuille. La totalité des frais indemnise le laveur (compensation
// automatique — mouvement interne, hors périmètre de la validation admin).
//
// Anti-double : RefundRequest unique par commande (orderId @unique) + garde
// sur une éventuelle transaction REFUND existante au moment de la validation.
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
  /** Montant demandé en remboursement (0 si rien à rembourser). */
  refundAmount: number;
  cancellationFee: number;
  washerCompensation: number;
  /**
   * Statut de la demande de remboursement créée :
   * 'PENDING' (en attente de validation admin) ou null (rien à rembourser —
   * espèces, prépayé ou montant nul).
   */
  refundStatus: 'PENDING' | null;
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
 *
 * IMPORTANT : cette fonction ne crédite JAMAIS le portefeuille client.
 * Elle enregistre la demande (RefundRequest PENDING) — le crédit n'a lieu
 * qu'après validation par un admin (processRefund).
 */
export async function applyCancellationFinancials(
  tx: any,
  input: CancellationFinancialsInput
): Promise<CancellationFinancialsResult> {
  // ---------------------------------------------------------------------
  // RÈGLE 1 : montant réellement PRÉLEVÉ DU PORTEFEUILLE client pour cette
  // commande. Source de vérité = la transaction PAYMENT COMPLETED (elle
  // n'existe que si le portefeuille a réellement été débité). Un paiement
  // ESPÈCES ne produit aucune transaction PAYMENT → paid = 0 → aucun
  // remboursement, aucun frais.
  // ---------------------------------------------------------------------
  const paymentTx = await tx.walletTransaction.findFirst({
    where: { orderId: input.orderId, type: 'PAYMENT', status: 'COMPLETED' },
  });
  const paid = paymentTx ? Math.max(0, paymentTx.amount) : 0;

  // Anti-double : une seule demande de remboursement par commande.
  const existingRequest = await tx.refundRequest.findUnique({
    where: { orderId: input.orderId },
  });

  // Frais de déplacement : client + laveur déjà sur place + payé par
  // portefeuille. Espèces / prépayé / annulation laveur ou admin → 0.
  let fee = 0;
  if (
    input.cancelledBy === 'CLIENT' &&
    paid > 0 &&
    !input.isPrepaid &&
    ['ARRIVED', 'IN_PROGRESS'].includes(input.statusBefore)
  ) {
    fee = Math.min(paid, await getCancellationFee());
  }
  const refund = input.cancelledBy === 'WASHER' ? paid : Math.max(0, paid - fee);
  const compensation = fee; // la totalité des frais retenus indemnise le laveur

  // Une demande est créée seulement s'il y a un montant à rembourser.
  const needsRequest = refund > 0 && !existingRequest;
  const refundStatus: 'PENDING' | null =
    refund > 0 ? ((existingRequest?.status as 'PENDING') ?? 'PENDING') : null;

  // 1) Traçabilité financière sur la commande (qui a annulé, montants, statut
  //    de la demande pour le suivi client).
  await tx.order.update({
    where: { id: input.orderId },
    data: {
      cancelledBy: input.cancelledBy,
      cancelCategory: `${input.cancelledBy}_CANCEL`,
      refundAmount: refund,
      cancellationFee: fee,
      washerCompensation: compensation,
      refundStatus,
    },
  });

  // 2) RÈGLE 2 : enregistrement de la demande de remboursement —
  //    PENDING, en attente de validation par l'administration. Aucun
  //    mouvement d'argent ici : le portefeuille client est crédité par
  //    processRefund UNIQUEMENT après approbation admin.
  if (needsRequest) {
    await tx.refundRequest.create({
      data: {
        orderId: input.orderId,
        clientId: input.clientId,
        amount: refund,
        fee,
        status: 'PENDING',
        reason: input.reason,
      },
    });
  }

  // 3) Paiement CASH jamais encaissé → annulé (aucun remboursement dû).
  //    Le Payment WALLET reste COMPLETED jusqu'à la décision admin :
  //    APPROVED → REFUNDED (processRefund), REJECTED → conservé.
  if (input.payment && input.payment.method === 'CASH' && input.payment.status === 'PENDING') {
    await tx.payment.updateMany({
      where: { id: input.payment.id, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
  }

  // 4) Compensation du laveur (déplacement engagé, frais retenus au client)
  //    — via le registre comptable (BUG-007 : écriture CANCEL_COMPENSATION
  //    identifiable, idempotente par commande). Mouvement interne SOCLINE ↔
  //    prestataire : automatique, hors périmètre de la validation admin.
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

  return { refundAmount: refund, cancellationFee: fee, washerCompensation: compensation, refundStatus };
}
