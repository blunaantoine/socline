// @ts-nocheck — Tests du registre comptable prestataires (campagne 2026-12).
// Reproduit fidèlement le cas YTRDR (BUG-007) :
//   1) commande WALLET → gains crédités (prix - commission) ;
//   2) commande CASH  → dette de commission (aucun gain créditée) ;
//   3) règlement via GAINS avec portefeuille de recharge VIDE (avant :
//      « Portefeuille vide — rechargez-le » bloquant) ;
//   4) anti-doublon de complétion + cohérence soldes ↔ écritures.
// Usage : bun run test-ledger.ts (serveur de dev requis sur :3000)
import { db } from './src/lib/db';

const BASE = 'http://localhost:3000';
let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`  [OK] ${name}${extra ? ` — ${extra}` : ''}`);
  else { failures++; console.log(`  [ÉCHEC] ${name}${extra ? ` — ${extra}` : ''}`); }
}
function cookieFrom(res: any): string {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  for (const c of list) { const m = /socline_token=([^;]+)/.exec(c || ''); if (m) return 'socline_token=' + m[1]; }
  return '';
}
async function api(method: string, path: string, cookie: string, body?: any) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data, cookie: cookieFrom(res) };
}
async function login(phone: string) {
  const r = await api('POST', '/api/auth/login', '', { phone, pin: '1234' });
  return r.cookie;
}
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function main() {
  console.log('— Setup : comptes de démo (seed) + reset des agrégats du laveur');
  const client = await login('90123456');
  check('login client', !!client);
  const washerCookie = await login('90234567');
  check('login laveur', !!washerCookie);
  const washerUser = (await db.user.findUnique({ where: { phone: '90234567' } }))!.id;
  const washerRec = await db.washer.findUnique({ where: { userId: washerUser } });
  const washerId = washerRec.id;
  await db.washer.update({ where: { id: washerId }, data: { totalEarnings: 0, cashDebt: 0, commissionDueAt: null } });
  await db.providerLedgerEntry.deleteMany({ where: { washerId } });
  const service = await db.service.findFirst({ where: { isActive: true } });

  // Portefeuille client approvisionné (dépôt simulé en base).
  const clientUser = (await db.user.findUnique({ where: { phone: '90123456' } }))!;
  await db.wallet.upsert({ where: { userId: clientUser.id }, update: { balance: 50000 }, create: { userId: clientUser.id, balance: 50000 } });

  let r: any;

  async function driveOrder(orderId: string, method: 'CASH' | 'WALLET') {
    r = await api('PATCH', '/api/orders', washerCookie, { orderId, status: 'ACCEPTED', washerId });
    check('acceptée', r.data?.success, r.data?.error ?? '');
    if (method === 'CASH') {
      const pay = await api('POST', `/api/orders/${orderId}/payment`, client, { method: 'CASH' });
      check('paiement espèces déclaré', pay.data?.success, pay.data?.error ?? '');
    } else {
      const pay = await api('PATCH', '/api/wallet', client, { orderId });
      check('paiement portefeuille', pay.data?.success, pay.data?.error ?? '');
    }
    r = await api('PATCH', '/api/orders', washerCookie, { orderId, status: 'EN_ROUTE' });
    r = await api('PATCH', '/api/orders', washerCookie, { orderId, status: 'ARRIVED' });
    await api('POST', `/api/orders/${orderId}/photos`, washerCookie, { type: 'BEFORE', photo });
    r = await api('PATCH', '/api/orders', washerCookie, { orderId, status: 'IN_PROGRESS' });
    await api('POST', `/api/orders/${orderId}/photos`, washerCookie, { type: 'AFTER', photo });
    r = await api('PATCH', '/api/orders', washerCookie, { orderId, status: 'COMPLETED' });
    check('complétée', r.data?.success, r.data?.error ?? '');
  }

  // ---- Étape 1 : commande WALLET → gains crédités + commission tracée
  console.log('— Étape 1 : commande WALLET → gains (précondition YTRDR)');
  r = await api('POST', '/api/orders', client, { serviceId: service.id, isHomeService: true, address: 'Lomé', latitude: 6.13, longitude: 1.22 });
  const oWallet = r.data?.order?.id;
  check('commande WALLET créée', !!oWallet);
  await driveOrder(oWallet, 'WALLET');
  const recW = await db.order.findUnique({ where: { id: oWallet }, select: { commission: true, totalPrice: true } });
  const expectedNet = recW.totalPrice - recW.commission;
  const w1 = await db.washer.findUnique({ where: { id: washerId }, select: { totalEarnings: true, cashDebt: true } });
  check('WALLET : net créditée aux gains', Math.abs(w1.totalEarnings - expectedNet) < 0.01, `earnings=${w1.totalEarnings} / attendu=${expectedNet}`);
  const entriesW = await db.providerLedgerEntry.findMany({ where: { orderId: oWallet } });
  check('registre : EARNING + COMMISSION tracées', entriesW.some(e => e.type === 'EARNING') && entriesW.some(e => e.type === 'COMMISSION'), entriesW.map(e => e.type).join(', '));

  // ---- Étape 2 : commande CASH → dette, aucun gain créditée
  console.log('— Étape 2 : commande CASH → dette de commission (espèces en main)');
  r = await api('POST', '/api/orders', client, { serviceId: service.id, isHomeService: true, address: 'Lomé', latitude: 6.13, longitude: 1.22 });
  const oCash = r.data?.order?.id;
  check('commande CASH créée', !!oCash);
  await driveOrder(oCash, 'CASH');
  const recC = await db.order.findUnique({ where: { id: oCash }, select: { commission: true } });
  const w2 = await db.washer.findUnique({ where: { id: washerId }, select: { totalEarnings: true, cashDebt: true } });
  check('CASH : gains inchangés (argent déjà en main)', Math.abs(w2.totalEarnings - expectedNet) < 0.01, `earnings=${w2.totalEarnings}`);
  check('CASH : dette = commission', Math.abs(w2.cashDebt - recC.commission) < 0.01, `cashDebt=${w2.cashDebt} / commission=${recC.commission}`);
  const entriesC = await db.providerLedgerEntry.findMany({ where: { orderId: oCash } });
  check('registre : EARNING (0) + CASH_COMMISSION_DEBT', entriesC.some(e => e.type === 'EARNING') && entriesC.some(e => e.type === 'CASH_COMMISSION_DEBT'), entriesC.map(e => e.type).join(', '));

  // ---- Étape 3 : règlement via GAINS avec portefeuille de recharge VIDE
  console.log('— Étape 3 : règlement via GAINS (portefeuille de recharge VIDE) — cas YTRDR');
  await db.wallet.upsert({ where: { userId: washerUser }, update: { balance: 0 }, create: { userId: washerUser, balance: 0 } });
  const wWallet = await db.wallet.findUnique({ where: { userId: washerUser } });
  check('portefeuille de recharge du laveur vide (précondition)', !wWallet || wWallet.balance === 0, `balance=${wWallet?.balance ?? 'aucun'}`);
  r = await api('POST', '/api/washers/settle-commission', washerCookie, { source: 'EARNINGS' });
  check('règlement via gains accepté (l\'ancien comportement : « Portefeuille vide — rechargez-le »)', r.data?.success === true, r.data?.message ?? r.data?.error ?? '');
  const w3 = await db.washer.findUnique({ where: { id: washerId }, select: { totalEarnings: true, cashDebt: true } });
  check('dette soldée', w3.cashDebt === 0, `cashDebt=${w3.cashDebt}`);
  check('gains décrémentés du montant réglé', Math.abs(w3.totalEarnings - (expectedNet - recC.commission)) < 0.01, `earnings=${w3.totalEarnings}`);
  const settleEntry = await db.providerLedgerEntry.findFirst({ where: { washerId, type: 'DEBT_SETTLEMENT' } });
  check('registre : écriture DEBT_SETTLEMENT', !!settleEntry, settleEntry?.description ?? '');

  // ---- Étape 4 : anti-doublon + cohérence comptable
  console.log('— Étape 4 : anti-doublon + cohérence soldes ↔ écritures');
  const beforeCount = await db.providerLedgerEntry.count({ where: { orderId: oCash } });
  await api('PATCH', '/api/orders', washerCookie, { orderId: oCash, status: 'COMPLETED' }); // re-PATCH terminal
  const afterCount = await db.providerLedgerEntry.count({ where: { orderId: oCash } });
  check('anti-doublon : aucune nouvelle écriture', beforeCount === afterCount, `${afterCount} écritures`);
  const sum = await db.providerLedgerEntry.aggregate({ where: { washerId }, _sum: { amount: true } });
  const w4 = await db.washer.findUnique({ where: { id: washerId }, select: { totalEarnings: true } });
  check('cohérence comptable : Σ écritures = totalEarnings', Math.abs((sum._sum.amount || 0) - w4.totalEarnings) < 0.01, `Σ=${sum._sum.amount} / earnings=${w4.totalEarnings}`);

  console.log(failures === 0 ? '\n TOUS LES TESTS PASSENT' : `\n ${failures} échec(s)`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
