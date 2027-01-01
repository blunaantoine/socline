// @ts-nocheck — script de validation exécuté par bun (pas de build de prod).
/**
 * Tests fonctionnels des corrections SOCLINE (exécutés contre le serveur de
 * dev local + la base SQLite du projet). Scénarios :
 *   BUG-005  annulation client → remboursement portefeuille réel + anti-double
 *   BUG-007  dette commission cash → blocage acceptation → règlement → levée
 *            + expiration du délai → réattribution automatique
 *   BUG-008  paiement cash → trace CASH_PAYMENT dans l'historique client
 *   BUG-004  stations non partenaires filtrées + commande station sans id rejetée
 *   BUG-002  fiche station admin (GET/PATCH) + création de service par l'admin
 *   BUG-009  API avis : succès puis anti-doublon
 * Usage : (unset DATABASE_URL && bun run test-corrections.ts)
 */
import { db } from './src/lib/db';
import { enforceCommissionDeadlines } from './src/lib/commission-deadline-scheduler';

const BASE = 'http://localhost:3000';
let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) {
    console.log(`  [OK] ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    failures++;
    console.log(`  [ÉCHEC] ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function cookieFrom(res: any): string {
  const list = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') ?? ''];
  for (const c of list) {
    const m = /socline_token=([^;]+)/.exec(c || '');
    if (m) return 'socline_token=' + m[1];
  }
  return '';
}

async function api(method: string, path: string, cookie: string, body?: any) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data, cookie: cookieFrom(res) };
}

async function login(phone: string, pin: string): Promise<string> {
  const r = await api('POST', '/api/auth/login', '', { phone, pin });
  if (!r.cookie) throw new Error(`Login échoué pour ${phone} (HTTP ${r.status})`);
  return r.cookie;
}

async function getOtp(phone: string): Promise<string> {
  const r = await api('POST', '/api/auth/send-otp', '', { phone, channel: 'sms' });
  if (!r.data?.demoCode) throw new Error('Pas de code OTP démo reçu');
  return r.data.demoCode;
}

async function main() {
  console.log('— Préparation : connexions —');
  const client = await login('90123456', '1234');
  const washer = await login('90234567', '1234');
  const admin = await login('71998155', '1234');
  console.log('  connexions client / laveur / admin');

  const servicesRes = await api('GET', '/api/services', '');
  const svc = servicesRes.data?.services?.[0];
  if (!svc) throw new Error('Aucun service en base (seed requis)');

  // Le laveur de test doit être vérifié pour accepter des commandes.
  let washerRec = await db.washer.findFirst({ include: { user: true } });
  if (!washerRec?.isVerified) {
    await api('PATCH', '/api/admin/washers', admin, { washerId: washerRec!.id, action: 'verify' });
    console.log('  laveur de test vérifié par l\'admin');
  }

  // =====================================================================
  console.log('\n— BUG-005 : annulation client → remboursement VALIDÉ PAR L\'ADMIN (règle 2026-12) —');
  // Portefeuille client à 5000 XOF.
  const clientUser = await db.user.findUnique({ where: { phone: '90123456' } });
  await db.wallet.upsert({
    where: { userId: clientUser!.id },
    update: { balance: 5000, totalSpent: 0 },
    create: { userId: clientUser!.id, balance: 5000 },
  });
  const walletBefore = await db.wallet.findUnique({ where: { userId: clientUser!.id } });

  const order1 = await api('POST', '/api/orders', client, {
    serviceId: svc.id, isHomeService: true, address: 'Rue du Test 12, Lomé',
  });
  check('commande créée', order1.status === 200 && !!order1.data?.order?.id);
  const oid1 = order1.data.order.id;

  // Paiement portefeuille réel : PATCH /api/wallet débite et trace PAYMENT.
  const pay1 = await api('PATCH', '/api/wallet', client, { orderId: oid1 });
  check('paiement portefeuille débité', pay1.status === 200, `solde: ${pay1.data?.wallet?.balance}`);

  // Annulation par le client (statut PENDING → cas A).
  const cancel1 = await api('PATCH', `/api/orders/${oid1}`, client, { status: 'CANCELLED' });
  check('annulation acceptée', cancel1.status === 200);

  const walletAfter = await db.wallet.findUnique({ where: { userId: clientUser.id } });
  const order1Row = await db.order.findUnique({ where: { id: oid1 } });
  const refundReq = await db.refundRequest.findUnique({ where: { orderId: oid1 } });
  const refundTx = await db.walletTransaction.findFirst({ where: { orderId: oid1, type: 'REFUND' } });
  check('demande de remboursement PENDING (pas de crédit auto)',
    refundReq?.status === 'PENDING' && walletAfter!.balance === (walletBefore!.balance - 2500),
    `${refundReq?.status}, solde: ${walletAfter!.balance}`);
  check('aucune transaction REFUND avant validation admin', !refundTx);
  check('traçabilité commande (cancelledBy/refundAmount)',
    order1Row!.cancelledBy === 'CLIENT' && (order1Row!.refundAmount ?? 0) > 0,
    `refund=${order1Row!.refundAmount}`);

  // Validation ADMIN → crédit du portefeuille client (règle 2026-12).
  const approve1 = await api('PATCH', '/api/admin/refunds', admin, { refundId: refundReq!.id, action: 'approve' });
  const walletAfterApprove = await db.wallet.findUnique({ where: { userId: clientUser.id } });
  const refundTxA = await db.walletTransaction.findFirst({ where: { orderId: oid1, type: 'REFUND' } });
  check('remboursement crédité APRÈS validation admin',
    approve1.status === 200 && walletAfterApprove!.balance === walletBefore!.balance,
    `HTTP ${approve1.status}, solde: ${walletAfterApprove!.balance}`);
  check('transaction REFUND tracée', !!refundTxA, refundTxA?.description ?? '');

  // Anti-double : ré-annulation refusée (403) ; re-validation refusée (409) ;
  // toujours UNE seule transaction REFUND.
  const cancelAgain = await api('PATCH', `/api/orders/${oid1}`, client, { status: 'CANCELLED' });
  const approveAgain = await api('PATCH', '/api/admin/refunds', admin, { refundId: refundReq!.id, action: 'approve' });
  const refundsCount = await db.walletTransaction.count({ where: { orderId: oid1, type: 'REFUND' } });
  check('anti-double remboursement', cancelAgain.status === 403 && approveAgain.status === 409 && refundsCount === 1,
    `HTTP ${cancelAgain.status}/${approveAgain.status}, remboursements: ${refundsCount}`);

  // =====================================================================
  console.log('\n— BUG-007/008 : paiement espèces → dette, trace client, blocage —');
  const order2 = await api('POST', '/api/orders', client, {
    serviceId: svc.id, isHomeService: true, address: 'Rue du Test 13, Lomé',
  });
  const oid2 = order2.data.order.id;
  await api('POST', `/api/orders/${oid2}/payment`, client, { method: 'CASH' });

  const accept2 = await api('PATCH', '/api/orders', washer, { orderId: oid2, status: 'ACCEPTED' });
  check('laveur accepte la prestation', accept2.status === 200);

  // Photos obligatoires (posées directement en base pour le test).
  await db.order.update({ where: { id: oid2 }, data: { beforePhotoUrl: 'data:image/png;base64,x', afterPhotoUrl: 'data:image/png;base64,y' } });
  for (const st of ['EN_ROUTE', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED']) {
    const r = await api('PATCH', `/api/orders/${oid2}`, washer, { status: st });
    if (r.status !== 200) { check(`transition ${st}`, false, JSON.stringify(r.data)); break; }
  }
  const order2Row = await db.order.findUnique({ where: { id: oid2 } });
  check('prestation terminée', order2Row!.status === 'COMPLETED');

  washerRec = await db.washer.findFirst({})!;
  const clientWalletNow = await db.wallet.findUnique({ where: { userId: clientUser.id } });
  const cashTx = await db.walletTransaction.findFirst({ where: { orderId: oid2, type: 'CASH_PAYMENT' } });
  const pay2Row = await db.payment.findUnique({ where: { orderId: oid2 } });
  check('dette de commission inscrite (cashDebt)', washerRec.cashDebt > 0, `${washerRec.cashDebt} XOF`);
  check('échéance de régularisation posée', !!washerRec.commissionDueAt);
  check('BUG-008 : trace CASH_PAYMENT côté client', !!cashTx,
    cashTx ? `${cashTx.amount} XOF — ${cashTx.description}` : 'absente');
  check('solde client inchangé par le cash', clientWalletNow!.balance === walletAfterApprove!.balance,
    `${clientWalletNow!.balance} (réf. post-validation: ${walletAfterApprove!.balance})`);
  check('paiement cash marqué COMPLETED', pay2Row?.status === 'COMPLETED');

  // Blocage des nouvelles acceptations.
  const order3 = await api('POST', '/api/orders', client, {
    serviceId: svc.id, isHomeService: true, address: 'Rue du Test 14, Lomé',
  });
  const oid3 = order3.data.order.id;
  await api('POST', `/api/orders/${oid3}/payment`, client, { method: 'CASH' });
  const accept3blocked = await api('PATCH', '/api/orders', washer, { orderId: oid3, status: 'ACCEPTED' });
  check('BUG-007 : acceptation bloquée (commission impayée)', accept3blocked.status === 403,
    String(accept3blocked.data?.error ?? '').slice(0, 70));

  // Règlement de la commission depuis le portefeuille laveur.
  const washerUser = await db.user.findUnique({ where: { phone: '90234567' } });
  await db.wallet.upsert({
    where: { userId: washerUser.id },
    update: { balance: washerRec.cashDebt + 2000 },
    create: { userId: washerUser.id, balance: washerRec.cashDebt + 2000 },
  });
  const settle = await api('POST', '/api/washers/settle-commission', washer, {});
  check('règlement de la commission', settle.status === 200, settle.data?.message ?? '');
  washerRec = await db.washer.findFirst({})!;
  check('dette soldée + échéance levée', washerRec.cashDebt === 0 && washerRec.commissionDueAt === null);

  const accept3ok = await api('PATCH', '/api/orders', washer, { orderId: oid3, status: 'ACCEPTED' });
  check('acceptation de nouveau possible', accept3ok.status === 200);

  // Expiration du délai → réattribution automatique.
  await db.washer.update({
    where: { id: washerRec.id },
    data: { cashDebt: 400, commissionDueAt: new Date(Date.now() - 60_000) },
  });
  await enforceCommissionDeadlines();
  const order3After = await db.order.findUnique({ where: { id: oid3 } });
  check('BUG-007 : prestation réattribuée après expiration',
    order3After!.status === 'PENDING' && order3After!.washerId === null);
  const reassignNotif = await db.notification.findFirst({
    where: { userId: clientUser!.id, title: { contains: 'nouveau laveur' } },
  });
  check('client informé de la réattribution', !!reassignNotif, reassignNotif?.title ?? '');
  await db.washer.update({ where: { id: washerRec.id }, data: { cashDebt: 0, commissionDueAt: null } });

  // =====================================================================
  console.log('\n— BUG-009 : avis depuis l\'historique (API + anti-doublon) —');
  const review1 = await api('POST', `/api/orders/${oid2}/review`, client, { rating: 5, comment: 'Très propre !' });
  check('avis enregistré', review1.status === 200);
  const review2 = await api('POST', `/api/orders/${oid2}/review`, client, { rating: 4 });
  check('anti-doublon d\'avis', review2.status === 400, String(review2.data?.error ?? ''));

  // =====================================================================
  console.log('\n— BUG-004 : stations partenaires éligibles uniquement —');
  const stationsPublic = await api('GET', '/api/stations', '');
  const seedStationVisible = (stationsPublic.data?.stations ?? []).some((s: any) => s.name === 'Socline Centre-Ville');
  check('station non validée (sans responsable) masquée', !seedStationVisible);

  const otpSt = await getOtp('91334455');
  const regSt = await api('POST', '/api/auth/register', '', {
    name: 'Propriétaire Test', phone: '91334455', pin: '5555', otp: otpSt,
    role: 'WASHER', washerType: 'STATION_OWNER',
    stationName: 'Station Test Alpha', stationAddress: 'Bd du Test, Lomé',
  });
  check('inscription propriétaire (BUG-001) : rôle WASHER + statut attente',
    regSt.data?.user?.role === 'WASHER' && regSt.data?.washer?.isVerified === false,
    regSt.data?.message ?? '');
  const stationId = regSt.data?.station?.id;

  const listBefore = await api('GET', '/api/stations', '');
  check('station non validée absente du parcours client',
    !(listBefore.data?.stations ?? []).some((s: any) => s.id === stationId));

  await api('PATCH', '/api/admin/stations', admin, { stationId, action: 'verify-owner' });
  const svcSt = await api('POST', `/api/stations/${stationId}/services`, admin, {
    name: 'Lavage Station Test', price: 2500, duration: 30, category: 'standard', coverage: 'FULL',
  });
  check('service créé par l\'admin (BUG-002)', svcSt.status === 200);

  const listAfter = await api('GET', '/api/stations', '');
  const stShown = (listAfter.data?.stations ?? []).find((s: any) => s.id === stationId);
  check('station validée + configurée → visible avec ses tarifs',
    !!stShown && Array.isArray(stShown.services) && stShown.services.length > 0,
    stShown ? `${stShown.name} — ${stShown.services.length} service(s)` : 'absente');

  const noStation = await api('POST', '/api/orders', client, {
    serviceId: svc.id, isHomeService: false, address: 'Quelque part',
  });
  check('commande « en station » sans station rejetée', noStation.status === 400, String(noStation.data?.error ?? ''));

  // =====================================================================
  console.log('\n— BUG-002 : fiche station administrateur —');
  const detail = await api('GET', `/api/admin/stations/${stationId}`, admin);
  check('fiche complète consultable', detail.status === 200 && detail.data?.station?._count?.services >= 1);
  const patchSt = await api('PATCH', `/api/admin/stations/${stationId}`, admin, { description: 'Mise à jour par l\'admin' });
  check('infos générales modifiables', patchSt.status === 200 && patchSt.data?.station?.description === 'Mise à jour par l\'admin');
  const unauth = await api('PATCH', `/api/admin/stations/${stationId}`, client, { description: 'hack' });
  check('accès non-admin refusé', unauth.status === 401 || unauth.status === 403, `HTTP ${unauth.status}`);

  console.log(`\n${failures === 0 ? ' TOUS LES TESTS PASSENT' : `  ${failures} test(s) en échec`}`);
}

main()
  .catch((e) => { console.error('ERREUR FATALE:', e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
