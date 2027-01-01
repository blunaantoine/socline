// ---------------------------------------------------------------------------
// BUG-006 / BUG-007 — registre comptable des prestataires (laveurs + stations).
//
// RÈGLE FONDAMENTALE (rapport, BUG-007) : « chaque gain et chaque commission
// doivent correspondre à une opération réelle, identifiable et vérifiable
// dans l'historique financier ». Ce module est le point d'entrée des écritures :
// les agrégats (Washer.totalEarnings / cashDebt, Station.*) n'advancent plus
// QUE par une écriture ProviderLedgerEntry, dans la même transaction.
//
// Convention des champs :
//   amount       = effet SIGNÉ sur le SOLDE du bénéficiaire (laveur :
//                  Washer.totalEarnings ; station : Station.earningsBalance) ;
//                  0 pour une écriture purement documentaire (commission due,
//                  revenu encaissé en espèces…) ;
//   balanceAfter = solde APRÈS l'écriture, TOUJOURS égal à l'agrégat ;
//   description  = les montants d'information (revenu brut, commission due).
//
// Anti-doublon : la contrainte @@unique([orderId, type]) rend le crédit de
// complétion IDEMPOTENT — deux PATCH concurrents ne peuvent pas créditer deux
// fois la même commande (le second obtient P2002 → ignoré, sans incrément).
//
// Exigence n°2 du rapport respectée : les soldes ne sont jamais modifiés
// artificiellement pour masquer une incohérence — seule une écriture
// CORRECTION motivée (traçée, signée par l'admin) ajuste un solde.
// ---------------------------------------------------------------------------
import { db } from '@/lib/db';
import type { Prisma } from '@prisma/client';

type DbClient = Prisma.TransactionClient | typeof db;

export const STATION_COMMISSION_SETTING_KEY = 'station_commission_percent';
export const DEFAULT_STATION_COMMISSION_PERCENT = 25; // 25 % — taux à vérifier avant généralisation (BUG-006)
export const MIN_STATION_COMMISSION_PERCENT = 0;
export const MAX_STATION_COMMISSION_PERCENT = 50;

/**
 * Taux de commission SOCLINE pour les prestations EN STATION (BUG-006).
 * Lisible dans la table settings (`station_commission_percent`) pour rester
 * ajustable sans redéploiement — le taux de 25 % doit être vérifié par
 * SOCLINE avant sa généralisation (rapport §BUG-006).
 */
export async function getStationCommissionPercent(): Promise<number> {
  try {
    const row = await db.setting.findUnique({
      where: { key: STATION_COMMISSION_SETTING_KEY },
    });
    const parsed = Number(row?.value);
    if (!Number.isFinite(parsed)) return DEFAULT_STATION_COMMISSION_PERCENT;
    return Math.min(
      MAX_STATION_COMMISSION_PERCENT,
      Math.max(MIN_STATION_COMMISSION_PERCENT, parsed)
    );
  } catch {
    return DEFAULT_STATION_COMMISSION_PERCENT;
  }
}

/** Commission d'une prestation en station au taux configuré. */
export function stationCommissionFor(percent: number, base: number): number {
  return Math.max(0, Math.round(base * (percent / 100)));
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// Primitives : lecture du solde courant + écriture idempotente.
// ---------------------------------------------------------------------------

async function washerBalance(tx: DbClient, washerId: string): Promise<number> {
  const w = await tx.washer.findUnique({
    where: { id: washerId },
    select: { totalEarnings: true },
  });
  return w ? round2(w.totalEarnings) : 0;
}

async function stationBalance(tx: DbClient, stationId: string): Promise<number> {
  const s = await tx.station.findUnique({
    where: { id: stationId },
    select: { earningsBalance: true },
  });
  return s ? round2(s.earningsBalance) : 0;
}

interface LedgerWriteInput {
  washerId?: string | null;
  stationId?: string | null;
  type:
    | 'EARNING'
    | 'COMMISSION'
    | 'CASH_COMMISSION_DEBT'
    | 'DEBT_SETTLEMENT'
    | 'WITHDRAWAL'
    | 'CANCEL_COMPENSATION'
    | 'REFUND_ADJUSTMENT'
    | 'CORRECTION';
  amount: number; // signé : + crédit solde / − débit solde / 0 documentaire
  orderId?: string | null;
  withdrawalId?: string | null;
  paymentMethod?: string | null;
  description?: string | null;
}

/** Crée l'écriture (idempotente). Null = déjà présente → ne rien répliquer. */
async function writeLedgerEntry(
  tx: DbClient,
  input: LedgerWriteInput
): Promise<{ id: string; balanceAfter: number } | null> {
  if (input.washerId && input.stationId) {
    throw new Error('Une écriture ne peut viser laveur ET station à la fois');
  }
  if (!input.washerId && !input.stationId) {
    throw new Error('Écriture sans bénéficiaire (laveur ou station requis)');
  }

  const before = input.washerId
    ? await washerBalance(tx, input.washerId)
    : await stationBalance(tx, input.stationId!);
  const balanceAfter = round2(before + input.amount);

  try {
    const entry = await tx.providerLedgerEntry.create({
      data: {
        washerId: input.washerId ?? null,
        stationId: input.stationId ?? null,
        type: input.type,
        amount: input.amount,
        balanceAfter,
        orderId: input.orderId ?? null,
        withdrawalId: input.withdrawalId ?? null,
        paymentMethod: input.paymentMethod ?? null,
        description: input.description ?? null,
      },
    });
    return { id: entry.id, balanceAfter };
  } catch (e: unknown) {
    if (
      typeof e === 'object' &&
      e !== null &&
      'code' in e &&
      (e as { code?: string }).code === 'P2002'
    ) {
      return null; // idempotence : l'écriture existe déjà pour cette commande
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Crédit de complétion d'une prestation (BUG-007 + BUG-006).
// Bénéficiaire : la STATION quand la commande a lieu en station (le laveur
// n'est que l'opérateur — les gains vont à la station), sinon le laveur.
//
//   paiement portefeuille / abonnement / entreprise :
//     EARNING +net          (la plateforme détient l'argent → solde crédité)
//     COMMISSION 0 (doc.)   (commission retenue AVANT le crédit net)
//   paiement espèces :
//     EARNING 0 (doc.)      (revenu brut encaissé en main propre — le
//                            créditer serait payer deux fois)
//     CASH_COMMISSION_DEBT 0 (doc.) (la commission devient une dette)
// ---------------------------------------------------------------------------

export interface CompletionCreditOrder {
  id: string;
  orderNumber: string;
  stationId?: string | null;
  washerId?: string | null;
  basePrice: number;
  totalPrice: number;
  commission: number;
  isSubscriptionOrder: boolean;
  isCompanyOrder: boolean;
  paymentMethod: string | null; // 'CASH' | 'WALLET' | null
}

export interface CompletionCreditResult {
  credited: boolean; // false = écritures déjà présentes (idempotence)
  beneficiary: 'WASHER' | 'STATION' | null;
  washerAmount: number; // part nette créditée au laveur (0 si station/espèces)
  stationAmount: number; // part nette créditée à la station (0 si espèces)
  commission: number;
  cashDebtIncrement: number; // dette de commission créée (espèces)
}

export async function applyCompletionCredits(
  tx: DbClient,
  order: CompletionCreditOrder
): Promise<CompletionCreditResult> {
  const isPrepaid = order.isSubscriptionOrder || order.isCompanyOrder;
  const washValue = round2(isPrepaid ? order.basePrice : order.totalPrice);
  const commission = Math.max(0, round2(order.commission));
  const isCash = !isPrepaid && order.paymentMethod === 'CASH';
  const net = Math.max(0, round2(washValue - commission));

  const result: CompletionCreditResult = {
    credited: false,
    beneficiary: null,
    washerAmount: 0,
    stationAmount: 0,
    commission,
    cashDebtIncrement: 0,
  };
  if (!order.stationId && !order.washerId) return result;

  // ---------------- Prestation EN STATION (BUG-006) ----------------
  if (order.stationId) {
    const stationId = order.stationId;

    // 1) Écriture EARNING (solde crédité uniquement hors espèces).
    const earning = await writeLedgerEntry(tx, {
      stationId,
      type: 'EARNING',
      amount: isCash ? 0 : net,
      orderId: order.id,
      paymentMethod: isCash ? 'CASH' : isPrepaid ? 'PREPAID' : 'WALLET',
      description: `Revenu ${washValue} XOF — ${order.orderNumber} (part nette ${net} XOF${isCash ? ', encaissé en espèces à la station : non crédité au solde' : ''})`,
    });
    if (earning) {
      await tx.station.update({
        where: { id: stationId },
        data: {
          totalEarnings: { increment: washValue },
          ...(isCash ? {} : { earningsBalance: { increment: net } }),
        },
      });
      result.credited = true;
    }

    // 2) Écriture de la commission (retenue ou due).
    if (commission > 0) {
      const commissionEntry = await writeLedgerEntry(tx, {
        stationId,
        type: isCash ? 'CASH_COMMISSION_DEBT' : 'COMMISSION',
        amount: 0,
        orderId: order.id,
        paymentMethod: 'CASH',
        description: `Commission SOCLINE ${commission} XOF sur ${order.orderNumber}${isCash ? ' — due (encaissement espèces)' : ' — prélevée avant crédit'}`,
      });
      if (commissionEntry) {
        if (isCash) {
          await tx.station.update({
            where: { id: stationId },
            data: { cashDebt: { increment: commission } },
          });
        } else {
          await tx.station.update({
            where: { id: stationId },
            data: { commissionTotal: { increment: commission } },
          });
        }
        result.cashDebtIncrement = isCash ? commission : 0;
      }
    }

    result.beneficiary = 'STATION';
    result.stationAmount = isCash ? 0 : net;
    return result;
  }

  // ---------------- Laveur indépendant (BUG-007) ----------------
  const washerId = order.washerId!;

  // 1) Écriture EARNING (net en portefeuille ; 0 en espèces — l'argent est
  //    déjà dans la poche du laveur, le créditer serait le payer deux fois).
  const earning = await writeLedgerEntry(tx, {
    washerId,
    type: 'EARNING',
    amount: isCash ? 0 : net,
    orderId: order.id,
    paymentMethod: isCash ? 'CASH' : isPrepaid ? 'PREPAID' : 'WALLET',
    description: `Revenu ${washValue} XOF — ${order.orderNumber} (part nette ${net} XOF${isCash ? ', encaissé en espèces : non crédité aux gains' : ', crédité aux gains'}`,
  });
  if (earning) {
    await tx.washer.update({
      where: { id: washerId },
      data: {
        ...(isCash ? {} : { totalEarnings: { increment: net } }),
      },
    });
    result.credited = true;
  }

  // 2) Commission : prélevée implicitement (portefeuille) ou due (espèces).
  if (commission > 0 && isCash) {
    const debt = await writeLedgerEntry(tx, {
      washerId,
      type: 'CASH_COMMISSION_DEBT',
      amount: 0,
      orderId: order.id,
      paymentMethod: 'CASH',
      description: `Commission espèces ${commission} XOF due à SOCLINE sur ${order.orderNumber} (encaissement en main propre)`,
    });
    if (debt) {
      await tx.washer.update({
        where: { id: washerId },
        data: { cashDebt: { increment: commission } },
      });
      result.cashDebtIncrement = commission;
    }
  } else if (commission > 0) {
    // Trace documentaire de la commission retenue (elle a déjà été déduite
    // du net crédité — le rapport exige qu'elle soit vérifiable).
    await writeLedgerEntry(tx, {
      washerId,
      type: 'COMMISSION',
      amount: 0,
      orderId: order.id,
      paymentMethod: isPrepaid ? 'PREPAID' : 'WALLET',
      description: `Commission SOCLINE ${commission} XOF prélevée sur ${order.orderNumber} (retenue avant le crédit des gains)`,
    });
  }

  result.beneficiary = 'WASHER';
  result.washerAmount = isCash ? 0 : net;
  return result;
}

// ---------------------------------------------------------------------------
// Règlement de la dette de commission espèces (BUG-007 — compte YTRDR).
//
// AVANT : seule source admise = solde du portefeuille de RECHARGE (Wallet) →
// « Portefeuille vide — rechargez-le d'abord » alors que le laveur AFFICHE
// 2 500 XOF de gains : contradiction du compte YTRDR (deux registres
// disjoints — gains virtuels d'un côté, portefeuille réel de l'autre).
// APRÈS : deux sources, au choix :
//   1. WALLET   — recharge mobile money (comportement historique conservé) ;
//   2. EARNINGS — prélèvement sur les GAINS disponibles : le netting honnête
//                 (la dette EST la part plateforme d'espèces détenues).
// Toujours : une écriture DEBT_SETTLEMENT dans le registre + trace
// WalletTransaction quand le portefeuille est utilisé.
// ---------------------------------------------------------------------------

export interface SettleCashDebtInput {
  washerId: string;
  amount?: number; // montant à régler (défaut : toute la dette)
  source: 'WALLET' | 'EARNINGS';
  userId: string; // user du laveur (portefeuille de recharge)
}

export interface SettleCashDebtResult {
  settled: number;
  fromWallet: number;
  fromEarnings: number;
  remainingDebt: number;
}

export async function settleCashDebt(
  tx: DbClient,
  input: SettleCashDebtInput
): Promise<SettleCashDebtResult> {
  const washer = await tx.washer.findUnique({
    where: { id: input.washerId },
    select: { id: true, cashDebt: true, totalEarnings: true },
  });
  if (!washer) throw new Error('Laveur introuvable');
  const debt = round2(washer.cashDebt);
  if (debt <= 0) {
    return { settled: 0, fromWallet: 0, fromEarnings: 0, remainingDebt: 0 };
  }
  const target = round2(
    Math.min(debt, input.amount && input.amount > 0 ? input.amount : debt)
  );

  let appliedWallet = 0;
  let appliedEarnings = 0;

  if (input.source === 'WALLET') {
    const wallet = await tx.wallet.findUnique({
      where: { userId: input.userId },
    });
    if (!wallet || wallet.balance <= 0) {
      throw new Error(
        'Portefeuille de recharge vide — réglez depuis vos gains ou rechargez-le.'
      );
    }
    appliedWallet = round2(Math.min(target, wallet.balance));
  } else {
    if (washer.totalEarnings <= 0) {
      throw new Error(
        'Aucun gain disponible pour régler la commission — contactez le support.'
      );
    }
    appliedEarnings = round2(Math.min(target, washer.totalEarnings));
  }

  const settled = round2(appliedWallet + appliedEarnings);
  if (settled <= 0) throw new Error('Montant à régler invalide');

  // Écriture de règlement : effet sur le solde = −settled si les gains
  // financent le règlement (portefeuille → solde laveur inchangé).
  const remaining = round2(debt - settled);
  await writeLedgerEntry(tx, {
    washerId: washer.id,
    type: 'DEBT_SETTLEMENT',
    amount: input.source === 'EARNINGS' ? -settled : 0,
    paymentMethod: input.source === 'WALLET' ? 'WALLET' : 'GAINS',
    description: `Règlement de commission espèces : ${settled} XOF via ${input.source === 'WALLET' ? 'portefeuille de recharge' : 'prélèvement sur gains'} — dette restante ${remaining} XOF`,
  });

  if (appliedWallet > 0) {
    const wallet = (await tx.wallet.findUnique({
      where: { userId: input.userId },
    }))!;
    await tx.wallet.update({
      where: { id: wallet.id },
      data: {
        balance: { decrement: appliedWallet },
        totalSpent: { increment: appliedWallet },
      },
    });
    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: 'COMMISSION_SETTLEMENT',
        amount: appliedWallet,
        status: 'COMPLETED',
        paymentMethod: 'Portefeuille',
        description: `Règlement de la commission espèces due à SOCLINE (${appliedWallet} XOF)`,
        balanceAfter: round2(wallet.balance - appliedWallet),
      },
    });
  }

  if (appliedEarnings > 0) {
    await tx.washer.update({
      where: { id: washer.id },
      data: { totalEarnings: { decrement: appliedEarnings } },
    });
  }

  await tx.washer.update({
    where: { id: washer.id },
    data: {
      cashDebt: { decrement: settled },
      ...(remaining <= 0 ? { commissionDueAt: null } : {}),
    },
  });

  return {
    settled,
    fromWallet: appliedWallet,
    fromEarnings: appliedEarnings,
    remainingDebt: remaining,
  };
}

// ---------------------------------------------------------------------------
// Règlement de la commission espèces — STATION (parité BUG-007 laveur).
//
// La station encaisse les prestations en espèces sur place : la part
// SOCLINE devient une dette (cashDebt) qui bloque ses retraits ET ses
// nouvelles acceptations. Source de règlement : le SOLDE DISPONIBLE de la
// station (earningsBalance) — le netting honnête, la dette étant la part
// plateforme des espèces détenues. Écriture DEBT_SETTLEMENT tracée.
// ---------------------------------------------------------------------------

export interface SettleStationDebtResult {
  settled: number;
  remainingDebt: number;
}

export async function settleStationCashDebt(
  tx: DbClient,
  input: { stationId: string; amount?: number }
): Promise<SettleStationDebtResult> {
  const station = await tx.station.findUnique({
    where: { id: input.stationId },
    select: { id: true, cashDebt: true, earningsBalance: true },
  });
  if (!station) throw new Error('Station introuvable');

  const debt = round2(station.cashDebt);
  if (debt <= 0) {
    return { settled: 0, remainingDebt: 0 };
  }

  const target = round2(
    Math.min(debt, input.amount && input.amount > 0 ? input.amount : debt)
  );
  if (target <= 0) throw new Error('Montant à régler invalide');

  if (round2(station.earningsBalance) < target) {
    throw new Error(
      `Solde disponible insuffisant (${Math.round(station.earningsBalance).toLocaleString('fr-FR')} XOF) — la commission espèces due est de ${Math.round(debt).toLocaleString('fr-FR')} XOF.`
    );
  }

  const remaining = round2(debt - target);

  await writeLedgerEntry(tx, {
    stationId: station.id,
    type: 'DEBT_SETTLEMENT',
    amount: -target,
    paymentMethod: 'SOLDE_STATION',
    description: `Règlement de commission espèces : ${target} XOF prélevés sur le solde de la station — dette restante ${remaining} XOF`,
  });

  await tx.station.update({
    where: { id: station.id },
    data: {
      earningsBalance: { decrement: target },
      cashDebt: { decrement: target },
    },
  });

  return { settled: target, remainingDebt: remaining };
}

// ---------------------------------------------------------------------------
// Retraits (laveur / station) — décompte + écriture WITHDRAWAL.
// ---------------------------------------------------------------------------

export async function recordWasherWithdrawal(
  tx: DbClient,
  params: { washerId: string; withdrawalId: string; amount: number }
): Promise<boolean> {
  const entry = await writeLedgerEntry(tx, {
    washerId: params.washerId,
    type: 'WITHDRAWAL',
    amount: -round2(params.amount),
    withdrawalId: params.withdrawalId,
    paymentMethod: 'RETRAIT',
    description: `Retrait Mobile Money de ${round2(params.amount)} XOF (réf. ${params.withdrawalId})`,
  });
  if (!entry) return false;
  await tx.washer.update({
    where: { id: params.washerId },
    data: { totalEarnings: { decrement: round2(params.amount) } },
  });
  return true;
}

export async function recordStationWithdrawal(
  tx: DbClient,
  params: { stationId: string; withdrawalId: string; amount: number }
): Promise<boolean> {
  const entry = await writeLedgerEntry(tx, {
    stationId: params.stationId,
    type: 'WITHDRAWAL',
    amount: -round2(params.amount),
    withdrawalId: params.withdrawalId,
    paymentMethod: 'RETRAIT',
    description: `Retrait Mobile Money station : ${round2(params.amount)} XOF (réf. ${params.withdrawalId})`,
  });
  if (!entry) return false;
  await tx.station.update({
    where: { id: params.stationId },
    data: { earningsBalance: { decrement: round2(params.amount) } },
  });
  return true;
}

// ---------------------------------------------------------------------------
// Compensation d'annulation (crédit laveur) + correction admin.
// ---------------------------------------------------------------------------

export async function recordCancelCompensation(
  tx: DbClient,
  params: { washerId: string; orderId: string; amount: number }
): Promise<boolean> {
  if (params.amount <= 0) return false;
  const entry = await writeLedgerEntry(tx, {
    washerId: params.washerId,
    type: 'CANCEL_COMPENSATION',
    amount: round2(params.amount),
    orderId: params.orderId,
    paymentMethod: 'COMPENSATION',
    description: `Compensation de déplacement ${round2(params.amount)} XOF (commande annulée)`,
  });
  if (!entry) return false;
  await tx.washer.update({
    where: { id: params.washerId },
    data: { totalEarnings: { increment: round2(params.amount) } },
  });
  return true;
}

export async function recordAdminCorrection(
  tx: DbClient,
  params: {
    washerId?: string | null;
    stationId?: string | null;
    amount: number; // signé : effet sur le solde
    description: string;
    adminId: string;
  }
): Promise<{ id: string; balanceAfter: number } | null> {
  if (params.amount === 0) return null;
  const entry = await writeLedgerEntry(tx, {
    washerId: params.washerId ?? null,
    stationId: params.stationId ?? null,
    type: 'CORRECTION',
    amount: round2(params.amount),
    paymentMethod: 'CORRECTION',
    description: `[Admin ${params.adminId}] ${params.description}`,
  });
  if (!entry) return null;
  if (params.washerId) {
    await tx.washer.update({
      where: { id: params.washerId },
      data: { totalEarnings: { increment: round2(params.amount) } },
    });
  } else if (params.stationId) {
    await tx.station.update({
      where: { id: params.stationId },
      data: { earningsBalance: { increment: round2(params.amount) } },
    });
  }
  return entry;
}
