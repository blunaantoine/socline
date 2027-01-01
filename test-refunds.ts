// @ts-nocheck
// ---------------------------------------------------------------------------
// TESTS E2E — Règles remboursement 2026-12 :
//   1. Remboursement UNIQUEMENT si l'argent a été prélevé du portefeuille
//      (paiement espèces → jamais de remboursement).
//   2. Chaque remboursement est VALIDÉ PAR UN ADMIN avant crédit.
//
// Usage : bun run test-refunds.ts (serveur dev sur :3000 requis)
// ---------------------------------------------------------------------------
import { db } from './src/lib/db';

const BASE = 'http://localhost:3000';
let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, extra?: string) {
  if (ok) {
    passed++;
    console.log(`  [OK] ${label}${extra ? ` — ${extra}` : ''}`);
  } else {
    failed++;
    console.log(`  [ÉCHEC] ${label}${extra ? ` — ${extra}` : ''}`);
  }
}

function cookieFrom(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return (raw || []).map((c) => c.split(';')[0]).join('; ');
}

async function login(phone: string, pin = '1234') {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, pin }),
  });
  return cookieFrom(res);
}

async function createWalletOrder(clientCookie, clientUserId, service, address) {
  const orderRes = await fetch(`${BASE}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({
      serviceId: service.id,
      isHomeService: true,
      address,
      latitude: 6.1725,
      longitude: 1.2314,
    }),
  });
  const orderData = await orderRes.json();
  if (!orderData.order) throw new Error(`Création commande échouée: ${orderData.error}`);
  // Débit réel du portefeuille (comme le flux client)
  await fetch(`${BASE}/api/wallet`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ userId: clientUserId, orderId: orderData.order.id, amount: orderData.order.totalPrice }),
  });
  await fetch(`${BASE}/api/orders/${orderData.order.id}/payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ amount: orderData.order.totalPrice, method: 'WALLET' }),
  });
  return orderData.order;
}

async function createCashOrder(clientCookie, service, address) {
  const orderRes = await fetch(`${BASE}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({
      serviceId: service.id,
      isHomeService: true,
      address,
      latitude: 6.1725,
      longitude: 1.2314,
    }),
  });
  const orderData = await orderRes.json();
  if (!orderData.order) throw new Error(`Création commande échouée: ${orderData.error}`);
  await fetch(`${BASE}/api/orders/${orderData.order.id}/payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ amount: orderData.order.totalPrice, method: 'CASH' }),
  });
  return orderData.order;
}

async function getWalletBalance(userId) {
  const wallet = await db.wallet.findUnique({ where: { userId } });
  return wallet?.balance ?? 0;
}

async function main() {
  console.log('=== TESTS REMBOURSEMENTS — règles 2026-12 ===\n');

  const clientCookie = await login('90123456');
  const adminCookie = await login('71998155');

  const clientUser = await db.user.findUnique({ where: { phone: '90123456' } });
  const svcRes = await fetch(`${BASE}/api/services`);
  const svcData = await svcRes.json();
  const service = svcData.services?.[0];

  // Solde de départ connu
  await db.wallet.upsert({
    where: { userId: clientUser.id },
    update: { balance: 50000 },
    create: { userId: clientUser.id, balance: 50000 },
  });
  const startBalance = await getWalletBalance(clientUser.id);

  // -------------------------------------------------------------------
  console.log('— Scénario 1 : commande PORTEFEUILLE annulée → demande PENDING (pas de crédit auto)');
  const order1 = await createWalletOrder(clientCookie, clientUser.id, service, 'Test remboursement 1');
  const balanceAfterPay1 = await getWalletBalance(clientUser.id);

  const cancelRes1 = await fetch(`${BASE}/api/orders`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ orderId: order1.id, status: 'CANCELLED' }),
  });
  const cancelData1 = await cancelRes1.json();
  check('annulation acceptée (HTTP 200)', cancelRes1.status === 200, `HTTP ${cancelRes1.status}`);

  const request1 = await db.refundRequest.findUnique({ where: { orderId: order1.id } });
  check('RefundRequest créée PENDING', request1?.status === 'PENDING', `statut: ${request1?.status}`);
  check(
    'montant demandé = montant payé (2 500)',
    Math.round(request1?.amount ?? -1) === 2500,
    `${request1?.amount} XOF`
  );

  const balanceAfterCancel1 = await getWalletBalance(clientUser.id);
  check(
    'PAS de crédit automatique (solde inchangé)',
    balanceAfterCancel1 === balanceAfterPay1,
    `${balanceAfterPay1} → ${balanceAfterCancel1}`
  );

  const payment1 = await db.payment.findUnique({ where: { orderId: order1.id } });
  check(
    'Payment reste COMPLETED (pas encore REFUNDED)',
    payment1?.status === 'COMPLETED',
    `statut: ${payment1?.status}`
  );

  const order1db = await db.order.findUnique({ where: { id: order1.id } });
  check('Order.refundStatus = PENDING', order1db?.refundStatus === 'PENDING');
  check(
    'Notification admin « Remboursement à valider » créée',
    (await db.notification.count({
      where: { title: 'Remboursement à valider', data: { contains: order1.id } },
    })) >= 1
  );

  // Ré-annulation impossible (état terminal) et toujours UNE demande
  const cancelAgain = await fetch(`${BASE}/api/orders`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ orderId: order1.id, status: 'CANCELLED' }),
  });
  check('ré-annulation bloquée (403 état terminal)', cancelAgain.status === 403, `HTTP ${cancelAgain.status}`);

  // -------------------------------------------------------------------
  console.log('\n— Scénario 2 : VALIDATION ADMIN (approve) → crédit portefeuille');
  const listRes = await fetch(`${BASE}/api/admin/refunds?status=PENDING`, { headers: { Cookie: adminCookie } });
  const listData = await listRes.json();
  check('liste admin des demandes (HTTP 200)', listRes.status === 200 && Array.isArray(listData.refunds));
  check(
    'la demande de la commande apparaît dans la liste',
    (listData.refunds || []).some((r) => r.orderId === order1.id)
  );

  const approveRes = await fetch(`${BASE}/api/admin/refunds`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ refundId: request1.id, action: 'approve' }),
  });
  const approveData = await approveRes.json();
  check('approbation réussie (HTTP 200)', approveRes.status === 200 && approveData.success, `HTTP ${approveRes.status}`);

  const balanceAfterApprove = await getWalletBalance(clientUser.id);
  check(
    'portefeuille client crédité après validation',
    Math.round(balanceAfterApprove - balanceAfterPay1) === 2500,
    `${balanceAfterPay1} → ${balanceAfterApprove}`
  );

  const refundTx = await db.walletTransaction.findFirst({
    where: { orderId: order1.id, type: 'REFUND', status: 'COMPLETED' },
  });
  check('transaction REFUND COMPLETED créée', Boolean(refundTx), refundTx ? `${refundTx.amount} XOF` : 'absente');

  const payment1After = await db.payment.findUnique({ where: { orderId: order1.id } });
  check('Payment → REFUNDED', payment1After?.status === 'REFUNDED', `statut: ${payment1After?.status}`);

  const request1After = await db.refundRequest.findUnique({ where: { orderId: order1.id } });
  check('RefundRequest → APPROVED (avec reviewedBy)', request1After?.status === 'APPROVED' && Boolean(request1After?.reviewedBy));
  const order1After = await db.order.findUnique({ where: { id: order1.id } });
  check('Order.refundStatus → APPROVED', order1After?.refundStatus === 'APPROVED');

  // Anti-double approbation
  const approveAgain = await fetch(`${BASE}/api/admin/refunds`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ refundId: request1.id, action: 'approve' }),
  });
  check('double approbation bloquée (409)', approveAgain.status === 409, `HTTP ${approveAgain.status}`);
  const balanceAfterDouble = await getWalletBalance(clientUser.id);
  check(
    'aucun double crédit',
    Math.round(balanceAfterDouble) === Math.round(balanceAfterApprove),
    `${balanceAfterApprove} → ${balanceAfterDouble}`
  );

  // -------------------------------------------------------------------
  console.log('\n— Scénario 3 : REJET ADMIN → aucun mouvement d\'argent');
  const order2 = await createWalletOrder(clientCookie, clientUser.id, service, 'Test remboursement 2');
  const balanceAfterPay2 = await getWalletBalance(clientUser.id);
  await fetch(`${BASE}/api/orders`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ orderId: order2.id, status: 'CANCELLED' }),
  });
  const request2 = await db.refundRequest.findUnique({ where: { orderId: order2.id } });
  check('demande 2 créée PENDING', request2?.status === 'PENDING');

  const rejectRes = await fetch(`${BASE}/api/admin/refunds`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ refundId: request2.id, action: 'reject', note: 'Annulation abusive' }),
  });
  check('rejet réussi (HTTP 200)', rejectRes.status === 200);

  const balanceAfterReject = await getWalletBalance(clientUser.id);
  check(
    'AUCUN crédit après rejet (solde inchangé)',
    Math.round(balanceAfterReject) === Math.round(balanceAfterPay2),
    `${balanceAfterPay2} → ${balanceAfterReject}`
  );
  const request2After = await db.refundRequest.findUnique({ where: { orderId: order2.id } });
  check('RefundRequest → REJECTED', request2After?.status === 'REJECTED');
  const order2After = await db.order.findUnique({ where: { id: order2.id } });
  check('Order.refundStatus → REJECTED', order2After?.refundStatus === 'REJECTED');
  const refundTx2 = await db.walletTransaction.findFirst({
    where: { orderId: order2.id, type: 'REFUND' },
  });
  check('aucune transaction REFUND créée', !refundTx2);

  // -------------------------------------------------------------------
  console.log('\n— Scénario 4 : paiement ESPÈCES annulé → JAMAIS de remboursement');
  const order3 = await createCashOrder(clientCookie, service, 'Test espèces annulation');
  const balanceBefore3 = await getWalletBalance(clientUser.id);
  const cancelRes3 = await fetch(`${BASE}/api/orders`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ orderId: order3.id, status: 'CANCELLED' }),
  });
  check('annulation espèces acceptée (HTTP 200)', cancelRes3.status === 200, `HTTP ${cancelRes3.status}`);

  const request3 = await db.refundRequest.findUnique({ where: { orderId: order3.id } });
  check('AUCUNE RefundRequest pour les espèces', request3 === null);
  const order3After = await db.order.findUnique({ where: { id: order3.id } });
  check('refundAmount = 0, refundStatus = null', (order3After?.refundAmount ?? 0) === 0 && order3After?.refundStatus === null);
  const payment3 = await db.payment.findUnique({ where: { orderId: order3.id } });
  check('Payment espèces PENDING → CANCELLED', payment3?.status === 'CANCELLED', `statut: ${payment3?.status}`);
  const balanceAfter3 = await getWalletBalance(clientUser.id);
  check('solde strictement inchangé', Math.round(balanceAfter3) === Math.round(balanceBefore3));

  // -------------------------------------------------------------------
  console.log('\n— Scénario 5 : sécurité de la route admin');
  const secRes = await fetch(`${BASE}/api/admin/refunds?status=PENDING`, { headers: { Cookie: clientCookie } });
  check('liste refusée à un client (401/403)', secRes.status === 401 || secRes.status === 403, `HTTP ${secRes.status}`);
  const secRes2 = await fetch(`${BASE}/api/admin/refunds`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
    body: JSON.stringify({ refundId: request1.id, action: 'approve' }),
  });
  check('approbation refusée à un client (401/403)', secRes2.status === 401 || secRes2.status === 403, `HTTP ${secRes2.status}`);
  const noAuth = await fetch(`${BASE}/api/admin/refunds`);
  check('liste refusée sans session (401/403)', noAuth.status === 401 || noAuth.status === 403, `HTTP ${noAuth.status}`);

  // -------------------------------------------------------------------
  console.log('\n============================================');
  if (failed === 0) {
    console.log(` TOUS LES TESTS PASSENT (${passed})`);
  } else {
    console.log(` ${failed} échec(s) sur ${passed + failed}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error('ERREUR SCRIPT:', e);
    process.exit(1);
  })
  .finally(async () => {
    await db.$disconnect?.();
  });
