// @ts-nocheck — Audit financier des écritures (BUG-007 — campagne 2026-12).
//
// RÈGLE DU RAPPORT : « chaque gain et chaque commission doivent correspondre
// à une opération réelle, identifiable et vérifiable ». Et exigence de la
// mission : NE MODIFIER AUCUN SOLDE SANS RAPPROCHEMENT PRÉALABLE.
//
// Deux modes :
//   bun run scripts/audit-finances.ts
//       → AUDIT SEUL (lecture seule) : reconstruct le solde attendu de chaque
//         laveur et station depuis les opérations réelles (commandes terminées,
//         retraits, règlements de commission, compensations d'annulation) et
//         le compare au solde stocké. Écrit scripts/audit-rapport.json.
//
//   bun run scripts/audit-finances.ts --apply --washer=<téléphone|idWasher|YTRDR>
//       → Après revue humaine du rapport : aligne le solde DU compte indiqué
//         sur la valeur reconstructée via UNE écriture CORRECTION tracée dans
//         le registre (jamais de mutation silencieuse). Un seul compte par
//         commande, jamais « --apply » sans cible.
//
// À exécuter sur le VPS (base de production) APRÈS le déploiement du registre :
//   cd /opt/socline && bun run scripts/audit-finances.ts
// ---------------------------------------------------------------------------
import { db } from '../src/lib/db';

const round2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number) => n.toLocaleString('fr-FR');

interface WasherAudit {
  washerId: string;
  userId: string;
  name: string;
  phone: string;
  stocke: { totalEarnings: number; cashDebt: number };
  attendu: { totalEarnings: number; cashDebt: number };
  ecart: { earnings: number; debt: number };
  ledger: { entries: number; sum: number; coherent: boolean };
  detail: {
    prestationsPortefeuille: { count: number; net: number };
    prestationsEspeces: { count: number; commission: number };
    compensations: number;
    retraits: { count: number; total: number };
    reglementsWallet: number;   // anciens règlements (portefeuille → dette)
    reglementsGains: number;    // règlements post-registre (gains)
    creditNonJustifie: number;  // ex. compte de démonstration seedé
  };
}

async function auditWasher(w: any): Promise<WasherAudit> {
  const [user, orders, withdrawals, settlements, ledger] = await Promise.all([
    db.user.findUnique({ where: { id: w.userId }, select: { name: true, phone: true } }),
    db.order.findMany({
      where: { washerId: w.id },
      select: {
        id: true, status: true, stationId: true, basePrice: true, totalPrice: true,
        commission: true, isSubscriptionOrder: true, isCompanyOrder: true,
        washerCompensation: true, payment: { select: { method: true } },
      },
    }),
    db.washerWithdrawal.findMany({ where: { washerId: w.id, status: 'COMPLETED' }, select: { amount: true } }),
    db.walletTransaction.findMany({
      where: { wallet: { userId: w.userId }, type: 'COMMISSION_SETTLEMENT', status: 'COMPLETED' },
      select: { amount: true, createdAt: true },
    }),
    db.providerLedgerEntry.findMany({ where: { washerId: w.id }, select: { type: true, amount: true, paymentMethod: true } }),
  ]);

  const detail = {
    prestationsPortefeuille: { count: 0, net: 0 },
    prestationsEspeces: { count: 0, commission: 0 },
    compensations: 0,
    retraits: { count: withdrawals.length, total: round2(withdrawals.reduce((a, x) => a + x.amount, 0)) },
    reglementsWallet: 0,
    reglementsGains: 0,
    creditNonJustifie: 0,
  };

  let expectedEarnings = 0;
  let expectedDebt = 0;

  for (const o of orders) {
    if (o.status === 'COMPLETED') {
      const isPrepaid = o.isSubscriptionOrder || o.isCompanyOrder;
      const washValue = round2(isPrepaid ? o.basePrice : o.totalPrice);
      const commission = Math.max(0, round2(o.commission));
      const isCash = !isPrepaid && o.payment?.method === 'CASH';
      if (isCash) {
        detail.prestationsEspeces.count++;
        detail.prestationsEspeces.commission = round2(detail.prestationsEspeces.commission + commission);
        expectedDebt = round2(expectedDebt + commission);
      } else {
        detail.prestationsPortefeuille.count++;
        const net = Math.max(0, round2(washValue - commission));
        detail.prestationsPortefeuille.net = round2(detail.prestationsPortefeuille.net + net);
        expectedEarnings = round2(expectedEarnings + net);
      }
    } else if (o.status === 'CANCELLED' && (o.washerCompensation ?? 0) > 0) {
      detail.compensations = round2(detail.compensations + o.washerCompensation);
      expectedEarnings = round2(expectedEarnings + o.washerCompensation);
    }
  }

  // Anciens règlements de commission (portefeuille → dette) : cashDebt −= X
  for (const st of settlements) {
    detail.reglementsWallet = round2(detail.reglementsWallet + st.amount);
    expectedDebt = round2(expectedDebt - st.amount);
  }
  // Règlements post-registre sur les GAINS : earnings −= X et dette −= X
  for (const e of ledger) {
    if (e.type === 'DEBT_SETTLEMENT' && e.paymentMethod === 'GAINS') {
      const applied = Math.abs(e.amount);
      detail.reglementsGains = round2(detail.reglementsGains + applied);
      expectedEarnings = round2(expectedEarnings - applied);
      expectedDebt = round2(expectedDebt - applied);
    }
  }

  expectedEarnings = round2(expectedEarnings - detail.retraits.total);

  const ecartEarnings = round2(w.totalEarnings - expectedEarnings);
  const ecartDebt = round2(w.cashDebt - Math.max(0, expectedDebt));
  if (ecartEarnings > 0.01 && detail.prestationsPortefeuille.count === 0 && detail.retraits.count === 0) {
    detail.creditNonJustifie = ecartEarnings; // ex. compte de démonstration seedé
  }

  const ledgerSum = round2(ledger.reduce((a, e) => a + e.amount, 0));
  return {
    washerId: w.id, userId: w.userId,
    name: user?.name || '?', phone: user?.phone || '?',
    stocke: { totalEarnings: round2(w.totalEarnings), cashDebt: round2(w.cashDebt) },
    attendu: { totalEarnings: expectedEarnings, cashDebt: Math.max(0, expectedDebt) },
    ecart: { earnings: ecartEarnings, debt: ecartDebt },
    ledger: { entries: ledger.length, sum: ledgerSum, coherent: Math.abs(ledgerSum - round2(w.totalEarnings)) < 0.01 },
    detail,
  };
}

async function auditStations() {
  const stations = await db.station.findMany();
  const out = [];
  for (const st of stations) {
    const orders = await db.order.findMany({
      where: { stationId: st.id, status: 'COMPLETED' },
      select: { basePrice: true, totalPrice: true, commission: true, isSubscriptionOrder: true, isCompanyOrder: true, payment: { select: { method: true } } },
    });
    const withdrawals = await db.stationWithdrawal.findMany({ where: { stationId: st.id, status: 'COMPLETED' }, select: { amount: true } });
    let expectedBalance = 0;
    let expectedDebt = 0;
    let expectedGross = 0;
    for (const o of orders) {
      const isPrepaid = o.isSubscriptionOrder || o.isCompanyOrder;
      const washValue = round2(isPrepaid ? o.basePrice : o.totalPrice);
      const commission = Math.max(0, round2(o.commission));
      const isCash = !isPrepaid && o.payment?.method === 'CASH';
      expectedGross = round2(expectedGross + washValue);
      if (isCash) expectedDebt = round2(expectedDebt + commission);
      else expectedBalance = round2(expectedBalance + Math.max(0, washValue - commission));
    }
    const wdTotal = round2(withdrawals.reduce((a, x) => a + x.amount, 0));
    expectedBalance = round2(expectedBalance - wdTotal);
    out.push({
      stationId: st.id, name: st.name,
      stocke: { earningsBalance: round2(st.earningsBalance), totalEarnings: round2(st.totalEarnings), commissionTotal: round2(st.commissionTotal), cashDebt: round2(st.cashDebt) },
      attendu: { earningsBalance: expectedBalance, totalEarnings: expectedGross, cashDebt: expectedDebt },
      ecart: {
        balance: round2(st.earningsBalance - expectedBalance),
        gross: round2(st.totalEarnings - expectedGross),
        debt: round2(st.cashDebt - expectedDebt),
      },
      prestations: orders.length, retraits: withdrawals.length,
    });
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const applyIdx = args.indexOf('--apply');
  const doApply = applyIdx !== -1;
  const target = doApply ? (args[applyIdx + 1] || '').replace('--washer=', '') : null;

  console.log('=== AUDIT FINANCIER SOCLINE — ' + new Date().toISOString() + ' ===\n');
  console.log('Mode : ' + (doApply ? `CORRECTION ciblée (« ${target} ») APRÈS rapprochement` : 'LECTURE SEULE (aucun solde modifié)') + '\n');

  const washers = await db.washer.findMany();
  const audits: WasherAudit[] = [];
  for (const w of washers) audits.push(await auditWasher(w));
  const stationsAudit = await auditStations();

  // ---- Rapport laveurs ----
  let anomalies = 0;
  for (const a of audits) {
    const flag =
      Math.abs(a.ecart.earnings) > 0.01 || Math.abs(a.ecart.debt) > 0.01 || !a.ledger.coherent;
    if (flag) anomalies++;
    console.log(
      `${flag ? '🚨' : '✅'} ${a.name} (${a.phone})` +
      `\n     Gains stockés ${fmt(a.stocke.totalEarnings)} / attendus ${fmt(a.attendu.totalEarnings)} → écart ${fmt(a.ecart.earnings)}` +
      `\n     Dette stockée ${fmt(a.stocke.cashDebt)} / attendue ${fmt(a.attendu.cashDebt)} → écart ${fmt(a.ecart.debt)}` +
      `\n     Registre : ${a.ledger.entries} écritures, Σ ${fmt(a.ledger.sum)} ${a.ledger.coherent ? 'cohérent' : '≠ SOLDE STOCKÉ'}`
    );
    if (a.detail.creditNonJustifie > 0.01) {
      console.log(`     ⚠️  crédit non justifié par des prestations : ${fmt(a.detail.creditNonJustifie)} XOF (ex. données de démonstration)`);
    }
    if (/ytrdr/i.test(a.name) || /ytrdr/i.test(a.phone)) {
      console.log('     🔎 COMPTE YTRDR (cas du rapport BUG-007) — rapprochement détaillé :');
      console.log(JSON.stringify(a.detail, null, 6).replace(/^/gm, '        '));
    }
  }

  // ---- Rapport stations ----
  console.log('\n--- STATIONS ---');
  for (const s of stationsAudit) {
    const flag = Math.abs(s.ecart.balance) > 0.01 || Math.abs(s.ecart.debt) > 0.01 || Math.abs(s.ecart.gross) > 0.01;
    if (flag) anomalies++;
    console.log(
      `${flag ? '🚨' : '✅'} ${s.name} — ${s.prestations} prestations, ${s.retraits} retraits` +
      `\n     Solde stocké ${fmt(s.stocke.earningsBalance)} / attendu ${fmt(s.attendu.earningsBalance)} → écart ${fmt(s.ecart.balance)}` +
      `\n     Revenus stockés ${fmt(s.stocke.totalEarnings)} / attendus ${fmt(s.attendu.totalEarnings)} ; dette ${fmt(s.stocke.cashDebt)} / ${fmt(s.attendu.cashDebt)}`
    );
  }

  // ---- Mode correction ciblée ----
  if (doApply) {
    const match = audits.find(
      (a) =>
        a.phone === target ||
        a.washerId === target ||
        a.userId === target ||
        a.name.toLowerCase() === String(target).toLowerCase()
    );
    if (!match) {
      console.error(`\n❌ Cible « ${target} » introuvable parmi les laveurs — aucun changement effectué.`);
      process.exit(1);
    }
    if (Math.abs(match.ecart.earnings) <= 0.01) {
      console.log(`\n✅ ${match.name} : aucun écart — rien à corriger.`);
      process.exit(0);
    }
    // Écriture CORRECTION tracée + alignement de l'agrégat (même transaction).
    const delta = -match.ecart.earnings; // ramener le stocké vers l'attendu
    await db.$transaction(async (tx) => {
      const fresh = await tx.washer.findUnique({ where: { id: match.washerId }, select: { totalEarnings: true } });
      const balanceAfter = round2((fresh?.totalEarnings ?? 0) + delta);
      await tx.providerLedgerEntry.create({
        data: {
          washerId: match.washerId,
          type: 'CORRECTION',
          amount: delta,
          balanceAfter,
          paymentMethod: 'CORRECTION',
          description: `Audit ${new Date().toISOString().slice(0, 10)} : rapprochement commandes/retraits/règlements — solde ${fmt(fresh?.totalEarnings ?? 0)} → ${fmt(balanceAfter)} XOF`,
        },
      });
      await tx.washer.update({ where: { id: match.washerId }, data: { totalEarnings: { increment: delta } } });
    });
    console.log(`\n✍️  CORRECTION appliquée à ${match.name} (${match.phone}) : ${fmt(delta)} XOF (écriture CORRECTION tracée).`);
    console.log("    → Relancez l'audit pour confirmer : bun run scripts/audit-finances.ts");
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mode: doApply ? `apply:${target}` : 'read-only',
    anomalies,
    washers: audits,
    stations: stationsAudit,
  };
  const { writeFileSync } = await import('fs');
  writeFileSync('scripts/audit-rapport.json', JSON.stringify(report, null, 2));
  console.log(`\n=== ${anomalies === 0 ? '🎉 AUCUNE ANOMALIE' : `🚨 ${anomalies} compte(s) en écart`} — rapport : scripts/audit-rapport.json ===`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
