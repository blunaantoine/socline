// @ts-nocheck — BUG-015 : séparation stricte des circuits d'attribution
// + portefeuille station de bout en bout.
//
//   Test 1  Commande EN STATION → vue/acceptation par SA station uniquement
//           (pool indépendant vide, propriétaire notifié, autre station exclue)
//   Test 2  Commande INDIVIDUELLE → laveurs indépendants uniquement
//           (une station ne peut ni la voir ni l'accepter)
//   Test 3  Refus par la station avec MOTIF (indépendant exclu du refus)
//   Test 4  Cycle complet station : acceptation → sur place (ACCEPTED→ARRIVED)
//           → photos → complétion → revenu net + commission AU PORTFEUILLE
//           DE LA STATION (jamais chez un laveur) + accès API wallet
//   Test 5  Commande CASH en station → dette de commission → règlement
//           depuis le solde (settle-commission)
//   Test 6  Retrait station : demande → validation admin (approbation et
//           refus) → décompte du solde, registre WITHDRAWAL, notifications
//   Test 7  Admin non restreint (annulation admin d'une commande station)
//   Test 8  Demande DIRECTE à un laveur (BUG-010) : inchangée
//
// Usage : bun run test-attribution.ts (serveur de dev requis sur :3000)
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
  const t0 = new Date(Date.now() - 1000);

  // -----------------------------------------------------------------
  // Setup : fixtures dédiées (2 stations + propriétaires), reset agrégats
  // -----------------------------------------------------------------
  console.log('— Setup : comptes de test, stations A et B, service indépendant');
  const clientCookie = await login('90123456');
  check('login client 90123456', !!clientCookie);
  const washerCookie = await login('90234567');
  check('login laveur indépendant 90234567', !!washerCookie);
  const adminCookie = await login('71998155');
  check('login admin 71998155', !!adminCookie);

  const clientUser = (await db.user.findUnique({ where: { phone: '90123456' } }))!;
  const washerUser = (await db.user.findUnique({ where: { phone: '90234567' } }))!;
  const washerRec = await db.washer.findUnique({ where: { userId: washerUser.id } });

  // Propriétaires de stations (créés en base ; PIN legacy accepté puis migré)
  async function ensureOwner(phone: string, name: string) {
    let u = await db.user.findUnique({ where: { phone } });
    if (!u) {
      u = await db.user.create({ data: { phone, name, role: 'WASHER', pin: '1234', isActive: true } });
    } else {
      await db.user.update({ where: { id: u.id }, data: { name, role: 'WASHER', pin: '1234', isActive: true } });
    }
    return u;
  }
  const ownerA = await ensureOwner('90777777', 'Propriétaire Station A');
  const ownerB = await ensureOwner('90777778', 'Propriétaire Station B');
  const ownerACookie = await login('90777777');
  const ownerBCookie = await login('90777778');
  check('login propriétaire station A', !!ownerACookie);
  check('login propriétaire station B', !!ownerBCookie);

  // Purge des fixtures précédentes (ordres d'abord, puis stations en cascade)
  for (const ownerId of [ownerA.id, ownerB.id]) {
    const stations = await db.station.findMany({ where: { ownerId }, select: { id: true } });
    const ids = stations.map((s: any) => s.id);
    if (ids.length) {
      await db.order.deleteMany({ where: { OR: [{ stationId: { in: ids } }, { service: { stationId: { in: ids } } }] } });
      await db.station.deleteMany({ where: { id: { in: ids } } });
    }
    await db.washer.deleteMany({ where: { userId: ownerId } });
  }
  await db.notification.deleteMany({ where: { userId: { in: [ownerA.id, ownerB.id] } } });

  // Laveurs-station A et B (validés, rattachés)
  const washerA = await db.washer.create({
    data: { userId: ownerA.id, washerType: 'STATION_OWNER', isVerified: true, isAvailable: true, totalEarnings: 0, cashDebt: 0 },
  });
  const washerB = await db.washer.create({
    data: { userId: ownerB.id, washerType: 'STATION_OWNER', isVerified: true, isAvailable: true, totalEarnings: 0, cashDebt: 0 },
  });
  const stationA = await db.station.create({
    data: { ownerId: ownerA.id, name: 'Station Test A', address: 'Adresse A, Lomé', phone: '90000001', isActive: true, earningsBalance: 0, totalEarnings: 0, commissionTotal: 0, cashDebt: 0 },
  });
  const stationB = await db.station.create({
    data: { ownerId: ownerB.id, name: 'Station Test B', address: 'Adresse B, Lomé', phone: '90000002', isActive: true, earningsBalance: 0, totalEarnings: 0, commissionTotal: 0, cashDebt: 0 },
  });
  await db.washer.update({ where: { id: washerA.id }, data: { stationId: stationA.id } });
  await db.washer.update({ where: { id: washerB.id }, data: { stationId: stationB.id } });

  // Services : un en station A (source STATION), un indépendant
  const svcA = await db.service.create({
    data: { name: 'Lavage station test', description: 'Prestation en station', price: 5000, duration: 30, category: 'standard', coverage: 'FULL', isActive: true, stationId: stationA.id, source: 'STATION' },
  });
  let svcInd = await db.service.findFirst({ where: { isActive: true, stationId: null, source: 'APP' } });
  if (!svcInd) {
    svcInd = await db.service.create({
      data: { name: 'Lavage indépendant test', description: 'Prestation à domicile', price: 4000, duration: 30, category: 'standard', coverage: 'FULL', isActive: true, source: 'APP' },
    });
  }

  // Reset du laveur indépendant de démo (maths déterministes)
  await db.washer.update({ where: { id: washerRec.id }, data: { washerType: 'INDEPENDENT', stationId: null, totalEarnings: 0, cashDebt: 0, isVerified: true, isAvailable: true, commissionDueAt: null } });
  await db.providerLedgerEntry.deleteMany({ where: { washerId: washerRec.id } });

  // Portefeuille client approvisionné + opérateur Mobile Money de test
  await db.wallet.upsert({ where: { userId: clientUser.id }, update: { balance: 100000 }, create: { userId: clientUser.id, balance: 100000 } });
  let operator = await db.mobileMoneyOperator.findFirst({ where: { name: 'Test Mobile Money' } });
  if (!operator) {
    operator = await db.mobileMoneyOperator.create({ data: { name: 'Test Mobile Money', displayName: 'Test Mobile Money', ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000', color: '#FF6600', minAmount: 500, maxAmount: 1000000, isActive: true } });
  }

  let r: any;

  // -----------------------------------------------------------------
  // Test 1 — Commande EN STATION : attribution exclusive à SA station
  // -----------------------------------------------------------------
  console.log('— Test 1 : commande en station → vue et acceptation par la station A uniquement');
  r = await api('POST', '/api/orders', clientCookie, { serviceId: svcA.id, stationId: stationA.id, isHomeService: false, address: 'Station Test A, Lomé' });
  const o1 = r.data?.order?.id;
  check('commande station créée', !!o1 && r.data?.order?.stationId === stationA.id, `order=${o1}`);

  // Le pool commun des indépendants ne contient JAMAIS les commandes station
  r = await api('GET', '/api/orders?role=WASHER&status=PENDING', washerCookie);
  const poolInd = (r.data?.orders || []) as any[];
  check('pool indépendant : commande station absente', !poolInd.some((o) => o.id === o1));
  check('pool indépendant : aucune commande avec stationId', poolInd.every((o) => !o.stationId));

  // Une station n'accède pas au bassin commun
  r = await api('GET', '/api/orders?role=WASHER&status=PENDING', ownerACookie);
  check('bassin commun inaccessible à une station', Array.isArray(r.data?.orders) && r.data.orders.length === 0, `${r.data?.orders?.length ?? '?'} commandes`);

  // La station voit SES commandes via ?stationId=
  r = await api('GET', `/api/orders?stationId=${stationA.id}`, ownerACookie);
  check('espace station A : commande présente', (r.data?.orders || []).some((o: any) => o.id === o1));

  // Un laveur indépendant ne peut pas l'accepter (BUG-015, serveur)
  r = await api('PATCH', '/api/orders', washerCookie, { orderId: o1, status: 'ACCEPTED', washerId: washerRec.id });
  check('indépendant bloqué à l\'acceptation (403)', r.status === 403, r.data?.error ?? '');

  // La station B (autre station) n'est ni notifiée ni autorisée
  r = await api('PATCH', '/api/orders', ownerBCookie, { orderId: o1, status: 'ACCEPTED', washerId: washerB.id });
  check('autre station bloquée à l\'acceptation (403)', r.status === 403, r.data?.error ?? '');

  // Notifications : propriétaire A OUI, indépendant NON, propriétaire B NON
  const notifA = await db.notification.findFirst({ where: { userId: ownerA.id, createdAt: { gte: t0 }, data: { contains: o1 } } });
  check('propriétaire A notifié (Nouvelle demande pour votre station)', !!notifA, notifA?.title ?? '');
  const notifW = await db.notification.findFirst({ where: { userId: washerUser.id, createdAt: { gte: t0 }, data: { contains: o1 } } });
  check('laveur indépendant NON notifié', !notifW);
  const notifB = await db.notification.findFirst({ where: { userId: ownerB.id, createdAt: { gte: t0 }, data: { contains: o1 } } });
  check('autre station NON notifiée', !notifB);

  // La station A accepte — la commande lui est attribuée
  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o1, status: 'ACCEPTED', washerId: washerA.id });
  check('station A accepte sa commande', r.data?.success === true, r.data?.error ?? '');
  const o1rec = await db.order.findUnique({ where: { id: o1 }, select: { washerId: true, status: true } });
  check('commande attribuée au laveur-station A', o1rec.washerId === washerA.id && o1rec.status === 'ACCEPTED', `washerId=${o1rec.washerId}`);

  // Nettoyage : la station annule cette commande de test (motif) — sans impact financier
  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o1, status: 'CANCELLED', cancelReason: 'Commande de test annulée par la station' });
  check('annulation par la station depuis ACCEPTED', r.data?.success === true, r.data?.error ?? '');

  // -----------------------------------------------------------------
  // Test 2 — Commande INDIVIDUELLE : laveurs indépendants uniquement
  // -----------------------------------------------------------------
  console.log('— Test 2 : commande individuelle → indépendants uniquement');
  r = await api('POST', '/api/orders', clientCookie, { serviceId: svcInd.id, isHomeService: true, address: 'Domicile test, Lomé', latitude: 6.13, longitude: 1.22 });
  const o2 = r.data?.order?.id;
  check('commande individuelle créée (stationId null)', !!o2 && !r.data?.order?.stationId);

  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o2, status: 'ACCEPTED', washerId: washerA.id });
  check('station bloquée à l\'acceptation d\'une commande individuelle (403)', r.status === 403, r.data?.error ?? '');

  r = await api('GET', '/api/orders?role=WASHER&status=PENDING', washerCookie);
  check('pool indépendant : commande individuelle visible', (r.data?.orders || []).some((o: any) => o.id === o2));

  const stA0 = await db.station.findUnique({ where: { id: stationA.id }, select: { earningsBalance: true, totalEarnings: true } });
  r = await api('PATCH', '/api/orders', washerCookie, { orderId: o2, status: 'ACCEPTED', washerId: washerRec.id });
  check('indépendant accepte la commande individuelle', r.data?.success === true, r.data?.error ?? '');

  // Cycle complet côté indépendant → gains chez le LAVEUR, station inchangée
  const pay2 = await api('PATCH', '/api/wallet', clientCookie, { orderId: o2 });
  check('paiement portefeuille (commande individuelle)', pay2.data?.success === true, pay2.data?.error ?? '');
  await api('PATCH', '/api/orders', washerCookie, { orderId: o2, status: 'EN_ROUTE' });
  await api('PATCH', '/api/orders', washerCookie, { orderId: o2, status: 'ARRIVED' });
  await api('POST', `/api/orders/${o2}/photos`, washerCookie, { type: 'BEFORE', photo });
  await api('PATCH', '/api/orders', washerCookie, { orderId: o2, status: 'IN_PROGRESS' });
  await api('POST', `/api/orders/${o2}/photos`, washerCookie, { type: 'AFTER', photo });
  r = await api('PATCH', '/api/orders', washerCookie, { orderId: o2, status: 'COMPLETED' });
  check('commande individuelle complétée', r.data?.success === true, r.data?.error ?? '');
  const rec2 = await db.order.findUnique({ where: { id: o2 }, select: { commission: true, totalPrice: true } });
  const net2 = rec2.totalPrice - rec2.commission;
  const wAfter = await db.washer.findUnique({ where: { id: washerRec.id }, select: { totalEarnings: true } });
  check('gains crédités au LAVEUR (net)', Math.abs(wAfter.totalEarnings - net2) < 0.01, `earnings=${wAfter.totalEarnings} / net attendu=${net2}`);
  const stA1 = await db.station.findUnique({ where: { id: stationA.id }, select: { earningsBalance: true, totalEarnings: true } });
  check('station A inchangée par une commande individuelle', stA1.earningsBalance === stA0.earningsBalance && stA1.totalEarnings === stA0.totalEarnings);
  const ledgerSt2 = await db.providerLedgerEntry.findMany({ where: { orderId: o2, stationId: { not: null } } });
  check('aucune écriture station pour une commande individuelle', ledgerSt2.length === 0);

  // -----------------------------------------------------------------
  // Test 3 — Refus par la station avec motif
  // -----------------------------------------------------------------
  console.log('— Test 3 : refus de commande station (motif obligatoire)');
  r = await api('POST', '/api/orders', clientCookie, { serviceId: svcA.id, stationId: stationA.id, isHomeService: false, address: 'Station Test A, Lomé' });
  const o3 = r.data?.order?.id;
  check('commande station (refus) créée', !!o3);

  r = await api('PATCH', '/api/orders', washerCookie, { orderId: o3, status: 'CANCELLED', cancelReason: 'Je refuse' });
  check('indépendant ne peut pas refuser une commande station (403)', r.status === 403, r.data?.error ?? '');

  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o3, status: 'CANCELLED' });
  check('refus sans motif rejeté (400)', r.status === 400, r.data?.error ?? '');

  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o3, status: 'CANCELLED', cancelReason: 'Personnel complet ce samedi' });
  check('station refuse avec motif', r.data?.success === true, r.data?.error ?? '');
  const o3rec = await db.order.findUnique({ where: { id: o3 }, select: { cancelReason: true, status: true } });
  check('motif enregistré (« Annulée par la station »)', o3rec.status === 'CANCELLED' && /Annulée par la station/.test(o3rec.cancelReason || ''), o3rec.cancelReason ?? '');

  // -----------------------------------------------------------------
  // Test 4 — Cycle complet station (paiement portefeuille) → portefeuille
  // -----------------------------------------------------------------
  console.log('— Test 4 : cycle complet station — acceptation, sur place, photos, complétion, portefeuille');
  r = await api('POST', '/api/orders', clientCookie, { serviceId: svcA.id, stationId: stationA.id, isHomeService: false, address: 'Station Test A, Lomé' });
  const o4 = r.data?.order?.id;
  check('commande station (cycle complet) créée', !!o4);

  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o4, status: 'ACCEPTED', washerId: washerA.id });
  check('station accepte', r.data?.success === true, r.data?.error ?? '');

  // Sur place : ACCEPTED → ARRIVED direct (le client dépose son véhicule)
  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o4, status: 'ARRIVED' });
  check('véhicule arrivé (ACCEPTED → ARRIVED, sur place)', r.data?.success === true, r.data?.error ?? '');

  // Photos de preuve + progression
  r = await api('POST', `/api/orders/${o4}/photos`, ownerACookie, { type: 'BEFORE', photo });
  check('photo avant lavage (station)', r.data?.success === true, r.data?.error ?? '');
  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o4, status: 'IN_PROGRESS' });
  check('lavage commencé', r.data?.success === true, r.data?.error ?? '');
  r = await api('POST', `/api/orders/${o4}/photos`, ownerACookie, { type: 'AFTER', photo });
  check('photo après lavage (station)', r.data?.success === true, r.data?.error ?? '');

  // Paiement portefeuille AVANT complétion
  const pay4 = await api('PATCH', '/api/wallet', clientCookie, { orderId: o4 });
  check('paiement portefeuille (commande station)', pay4.data?.success === true, pay4.data?.error ?? '');

  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o4, status: 'COMPLETED' });
  check('prestation terminée', r.data?.success === true, r.data?.error ?? '');

  const rec4 = await db.order.findUnique({ where: { id: o4 }, select: { commission: true, totalPrice: true } });
  const net4 = rec4.totalPrice - rec4.commission;
  const st4 = await db.station.findUnique({ where: { id: stationA.id }, select: { earningsBalance: true, totalEarnings: true, commissionTotal: true, cashDebt: true } });
  check('station : solde crédité du NET', Math.abs(st4.earningsBalance - net4) < 0.01, `balance=${st4.earningsBalance} / net=${net4}`);
  check('station : gains cumulés = montant brut', Math.abs(st4.totalEarnings - rec4.totalPrice) < 0.01, `totalEarnings=${st4.totalEarnings}`);
  check('station : commission SOCLINE comptabilisée', Math.abs(st4.commissionTotal - rec4.commission) < 0.01, `commissionTotal=${st4.commissionTotal}`);
  check('station : aucune dette pour un paiement portefeuille', st4.cashDebt === 0, `cashDebt=${st4.cashDebt}`);

  const entries4 = await db.providerLedgerEntry.findMany({ where: { orderId: o4 } });
  check('registre : EARNING (net) chez la station', entries4.some((e: any) => e.type === 'EARNING' && e.stationId === stationA.id && Math.abs(e.amount - net4) < 0.01));
  check('registre : COMMISSION tracée chez la station', entries4.some((e: any) => e.type === 'COMMISSION' && e.stationId === stationA.id));
  check('registre : AUCUNE écriture laveur pour cette commande', entries4.every((e: any) => e.washerId === null));

  const w4 = await db.washer.findUnique({ where: { id: washerRec.id }, select: { totalEarnings: true } });
  check('laveur indépendant : gains inchangés par la commande station', Math.abs(w4.totalEarnings - net2) < 0.01, `earnings=${w4.totalEarnings}`);

  // API portefeuille : propriétaire OUI, autre laveur NON, admin OUI (audit)
  r = await api('GET', `/api/stations/${stationA.id}/wallet`, ownerACookie);
  check('API wallet : propriétaire (200)', r.status === 200 && Math.abs(r.data?.wallet?.balance - net4) < 0.01, `balance=${r.data?.wallet?.balance}`);
  r = await api('GET', `/api/stations/${stationA.id}/wallet`, washerCookie);
  check('API wallet : laveur indépendant refusé (403)', r.status === 403);
  r = await api('GET', `/api/stations/${stationA.id}/wallet`, ownerBCookie);
  check('API wallet : autre station refusée (403)', r.status === 403);
  r = await api('GET', `/api/stations/${stationA.id}/wallet`, adminCookie);
  check('API wallet : admin (audit, 200)', r.status === 200 && r.data?.success === true);

  // -----------------------------------------------------------------
  // Test 5 — Commande CASH en station → dette de commission → règlement
  // -----------------------------------------------------------------
  console.log('— Test 5 : paiement espèces en station → dette → règlement depuis le solde');
  r = await api('POST', '/api/orders', clientCookie, { serviceId: svcA.id, stationId: stationA.id, isHomeService: false, address: 'Station Test A, Lomé' });
  const o5 = r.data?.order?.id;
  check('commande station (espèces) créée', !!o5);
  const pay5 = await api('POST', `/api/orders/${o5}/payment`, clientCookie, { method: 'CASH' });
  check('paiement espèces déclaré', pay5.data?.success === true, pay5.data?.error ?? '');
  await api('PATCH', '/api/orders', ownerACookie, { orderId: o5, status: 'ACCEPTED', washerId: washerA.id });
  await api('PATCH', '/api/orders', ownerACookie, { orderId: o5, status: 'ARRIVED' });
  await api('POST', `/api/orders/${o5}/photos`, ownerACookie, { type: 'BEFORE', photo });
  await api('PATCH', '/api/orders', ownerACookie, { orderId: o5, status: 'IN_PROGRESS' });
  await api('POST', `/api/orders/${o5}/photos`, ownerACookie, { type: 'AFTER', photo });
  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o5, status: 'COMPLETED' });
  check('prestation espèces terminée', r.data?.success === true, r.data?.error ?? '');

  const rec5 = await db.order.findUnique({ where: { id: o5 }, select: { commission: true, totalPrice: true } });
  const st5 = await db.station.findUnique({ where: { id: stationA.id }, select: { earningsBalance: true, cashDebt: true } });
  check('espèces : solde non crédité (argent en caisse)', Math.abs(st5.earningsBalance - net4) < 0.01, `balance=${st5.earningsBalance}`);
  check('espèces : dette = commission due', Math.abs(st5.cashDebt - rec5.commission) < 0.01, `cashDebt=${st5.cashDebt} / commission=${rec5.commission}`);
  const entries5 = await db.providerLedgerEntry.findMany({ where: { orderId: o5 } });
  check('registre : CASH_COMMISSION_DEBT tracée', entries5.some((e: any) => e.type === 'CASH_COMMISSION_DEBT' && e.stationId === stationA.id));

  // Retrait bloqué tant que la dette n'est pas réglée
  r = await api('POST', `/api/stations/${stationA.id}/withdrawals`, ownerACookie, { amount: 1000, phoneNumber: '90000001', operatorId: operator.id });
  check('retrait bloqué pendant la dette (400)', r.status === 400, r.data?.error ?? '');

  // Règlement depuis le solde de la station
  const balBefore5 = st5.earningsBalance;
  r = await api('POST', `/api/stations/${stationA.id}/settle-commission`, ownerACookie, {});
  check('règlement de la commission depuis le solde', r.data?.success === true, r.data?.error ?? '');
  const st5b = await db.station.findUnique({ where: { id: stationA.id }, select: { earningsBalance: true, cashDebt: true } });
  check('dette soldée', st5b.cashDebt === 0, `cashDebt=${st5b.cashDebt}`);
  check('solde décrémenté du montant réglé', Math.abs(st5b.earningsBalance - (balBefore5 - rec5.commission)) < 0.01, `balance=${st5b.earningsBalance}`);
  const settleEntry = await db.providerLedgerEntry.findFirst({ where: { stationId: stationA.id, type: 'DEBT_SETTLEMENT' } });
  check('registre : écriture DEBT_SETTLEMENT', !!settleEntry, settleEntry?.description ?? '');

  // -----------------------------------------------------------------
  // Test 6 — Retrait station : demande + validation admin (approuver/refuser)
  // -----------------------------------------------------------------
  console.log('— Test 6 : retrait station — demande, validation admin, décompte');
  const balanceForWithdraw = st5b.earningsBalance;
  r = await api('POST', `/api/stations/${stationA.id}/withdrawals`, ownerACookie, { amount: 1000, phoneNumber: '90000001', operatorId: operator.id });
  const wd1 = r.data?.withdrawal?.id;
  check('demande de retrait enregistrée', r.data?.success === true && !!wd1, r.data?.error ?? '');

  r = await api('POST', `/api/stations/${stationA.id}/withdrawals`, ownerACookie, { amount: 500, phoneNumber: '90000001', operatorId: operator.id });
  check('une seule demande en attente à la fois (400)', r.status === 400, r.data?.error ?? '');

  r = await api('POST', `/api/stations/${stationA.id}/withdrawals`, ownerBCookie, { amount: 500, phoneNumber: '90000002', operatorId: operator.id });
  check('retrait refusé pour un non-propriétaire (403)', r.status === 403, r.data?.error ?? '');

  const adminNotif = await db.notification.findFirst({ where: { createdAt: { gte: t0 }, title: 'Nouvelle demande de retrait station', data: { contains: wd1 } } });
  check('admin notifié de la demande', !!adminNotif);

  r = await api('GET', '/api/admin/withdrawals', adminCookie);
  const adminList = (r.data?.withdrawals || []) as any[];
  const wd1entry = adminList.find((w) => w.id === wd1);
  check('liste admin : retrait station visible avec kind=station', !!wd1entry && wd1entry.kind === 'station' && wd1entry.stationName === 'Station Test A', wd1entry?.stationName ?? '');

  r = await api('PATCH', '/api/admin/withdrawals', adminCookie, { withdrawalId: wd1, action: 'approve', kind: 'station' });
  check('admin approuve le retrait station', r.data?.success === true, r.data?.error ?? '');
  const st6 = await db.station.findUnique({ where: { id: stationA.id }, select: { earningsBalance: true } });
  check('solde décrémenté après approbation', Math.abs(st6.earningsBalance - (balanceForWithdraw - 1000)) < 0.01, `balance=${st6.earningsBalance}`);
  const wd1rec = await db.stationWithdrawal.findUnique({ where: { id: wd1 } });
  check('retrait marqué COMPLETED', wd1rec.status === 'COMPLETED', `status=${wd1rec.status}`);
  const wdEntry = await db.providerLedgerEntry.findFirst({ where: { stationId: stationA.id, type: 'WITHDRAWAL', withdrawalId: wd1 } });
  check('registre : écriture WITHDRAWAL (−1000)', !!wdEntry && Math.abs(wdEntry.amount + 1000) < 0.01, `amount=${wdEntry?.amount}`);
  const ownerNotif = await db.notification.findFirst({ where: { userId: ownerA.id, createdAt: { gte: t0 }, title: 'Retrait station approuvé' } });
  check('propriétaire notifié de l\'approbation', !!ownerNotif);

  // Refus admin : le solde ne bouge pas
  r = await api('POST', `/api/stations/${stationA.id}/withdrawals`, ownerACookie, { amount: 500, phoneNumber: '90000001', operatorId: operator.id });
  const wd2 = r.data?.withdrawal?.id;
  check('2e demande enregistrée', r.data?.success === true && !!wd2, r.data?.error ?? '');
  r = await api('PATCH', '/api/admin/withdrawals', adminCookie, { withdrawalId: wd2, action: 'reject', kind: 'station' });
  check('admin refuse le 2e retrait', r.data?.success === true, r.data?.error ?? '');
  const st6b = await db.station.findUnique({ where: { id: stationA.id }, select: { earningsBalance: true } });
  const wd2rec = await db.stationWithdrawal.findUnique({ where: { id: wd2 } });
  check('refus : solde inchangé, statut REJECTED', Math.abs(st6b.earningsBalance - (balanceForWithdraw - 1000)) < 0.01 && wd2rec.status === 'REJECTED', `balance=${st6b.earningsBalance}, status=${wd2rec.status}`);

  // -----------------------------------------------------------------
  // Test 7 — Admin non restreint
  // -----------------------------------------------------------------
  console.log('— Test 7 : administrateur non restreint');
  r = await api('POST', '/api/orders', clientCookie, { serviceId: svcA.id, stationId: stationA.id, isHomeService: false, address: 'Station Test A, Lomé' });
  const o7 = r.data?.order?.id;
  check('commande station (admin) créée', !!o7);
  r = await api('PATCH', '/api/orders', adminCookie, { orderId: o7, status: 'CANCELLED', cancelReason: 'Annulation administrative de test' });
  check('admin annule une commande station (aucune restriction)', r.data?.success === true, r.data?.error ?? '');

  // -----------------------------------------------------------------
  // Test 8 — Demande DIRECTE à un laveur (BUG-010) : inchangée
  // -----------------------------------------------------------------
  console.log('— Test 8 : demande directe à un laveur indépendant (BUG-010) intacte');
  r = await api('POST', '/api/orders', clientCookie, { serviceId: svcInd.id, isHomeService: true, address: 'Domicile test, Lomé', latitude: 6.13, longitude: 1.22, washerId: washerRec.id });
  const o8 = r.data?.order?.id;
  check('demande directe créée et pré-attribuée', !!o8 && r.data?.order?.washerId === washerRec.id, `order=${o8}`);
  r = await api('PATCH', '/api/orders', ownerACookie, { orderId: o8, status: 'ACCEPTED', washerId: washerA.id });
  check('une station ne peut pas s\'approprier une demande directe (403)', r.status === 403, r.data?.error ?? '');
  r = await api('PATCH', '/api/orders', washerCookie, { orderId: o8, status: 'CANCELLED', cancelReason: 'Indisponible ce créneau' });
  check('le laveur visé peut refuser sa demande directe', r.data?.success === true, r.data?.error ?? '');

  // -----------------------------------------------------------------
  console.log(failures === 0 ? '\n TOUS LES TESTS PASSENT' : `\n ${failures} échec(s)`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
