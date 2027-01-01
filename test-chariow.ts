// @ts-nocheck — Tests E2E de l'intégration Chariow « Prix libre » (EVOL-007).
//
//   · Configuration minimale (clé API + secret Pulse + URL produit + limites)
//   · Montant libre validé contre les limites min/max (serveur)
//   · Webhook Pulse : signature HMAC-SHA256 (401 si invalide), rapprochement
//     par téléphone, crédit du montant RÉELLEMENT PAYÉ, anti-double (rejeu),
//     pulses de test rejetés, événements non-succès ignorés, ventes non
//     rapprochées ignorées, rapprochement exact par métadonnées (flux legacy)
//   · Sondage de statut : PENDING tant que le webhook n'a pas confirmé
//
// Usage : bun run test-chariow.ts (serveur de dev requis sur :3000)
import { createHmac } from 'crypto';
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
async function api(method: string, path: string, cookie?: string, body?: any) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data };
}
async function login(phone: string) {
  const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, pin: '1234' }),
  });
  await res.json().catch(() => null);
  return cookieFrom(res);
}

// --- Outils webhook : charge utile + signature HMAC-SHA256 (corps brut) ---
const PULSE_SECRET = 'whsec_test_evolution007';
function signPayload(body: string): string {
  return 'sha256=' + createHmac('sha256', PULSE_SECRET).update(body, 'utf8').digest('hex');
}
function salePayload(sale: any, customerPhone = '90123456'): string {
  // Corps compact (le webhook signe/vérifie le corps BRUT, jamais re-sérialisé)
  return JSON.stringify({
    event: 'successful.sale',
    sale: { custom_metadata: null, ...sale },
    customer: { id: 'cus_test', name: 'Client Test', email: 'client@test.tg', phone: customerPhone, country: 'TG' },
    product: { id: 'prd_test', name: 'Rechargement portefeuille Socline' },
    store: { id: 'sto_test', name: 'Socline' },
  });
}
async function sendWebhook(rawBody: string, deliveryId: string, signature?: string, event = 'successful.sale') {
  return fetch(BASE + '/api/payment/chariow/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'x-chariow-signature': signature ?? signPayload(rawBody),
      'x-pulse-event': event,
      'x-pulse-delivery-id': deliveryId,
    },
    body: rawBody,
  });
}

// --- Nettoyage des réglages Chariow (état de départ/arrivée propre) ---
const CHAROW_KEYS = ['chariow_api_key', 'chariow_pulse_secret', 'chariow_product_url', 'chariow_min_deposit', 'chariow_max_deposit'];
async function clearChariowSettings() {
  await db.setting.deleteMany({ where: { key: { in: CHAROW_KEYS } } });
}
async function balanceOf(userId: string): Promise<number> {
  const w = await db.wallet.findUnique({ where: { userId } });
  return w?.balance ?? 0;
}

async function main() {
  const client = await login('90123456');
  const admin = await login('71998155');
  check('logins client + admin', !!client && !!admin);

  const clientUser = (await db.user.findUnique({ where: { phone: '90123456' } }))!;
  await clearChariowSettings();
  // Isolation : purge des ANCIENNES intentions de dépôt Chariow en attente
  // (des exécutions précédentes) pour un rapprochement déterministe.
  await db.walletTransaction.deleteMany({ where: { provider: 'CHARIOW', status: 'PENDING' } });

  // ---------------------------------------------------------------------
  console.log('— EVOL-007 : gardes de configuration');
  let r = await api('POST', '/api/payment/chariow/create', client, { amount: 5000 });
  check('non configuré → 503 clair (pas de crash)', r.status === 503, `HTTP ${r.status}`);

  // Configuration minimale via l'admin
  r = await api('POST', '/api/admin/payment-config', admin, {
    chariow: {
      apiKey: 'sk_test_evolution007',
      pulseSecret: PULSE_SECRET,
      productUrl: 'http://localhost:3000/chariow-product-page',
      minDeposit: 500,
      maxDeposit: 500000,
    },
  });
  check('configuration minimale enregistrée (admin)', r.status === 200 && r.data?.chariowConfigured === true);
  r = await api('GET', '/api/admin/payment-config', admin);
  check('config lue : 3 paramètres nécessaires seulement',
    r.data?.chariow?.productUrl === 'http://localhost:3000/chariow-product-page'
      && r.data?.chariow?.minDeposit === 500
      && r.data?.chariow?.maxDeposit === 500000
      && r.data?.chariow?.variants === undefined);
  // Un client ne peut ni lire ni écrire la configuration
  r = await api('GET', '/api/admin/payment-config', client);
  check('config illisible par un client (401/403)', r.status === 401 || r.status === 403, `HTTP ${r.status}`);

  // ---------------------------------------------------------------------
  console.log('— Montant libre : limites min/max appliquées côté serveur');
  r = await api('POST', '/api/payment/chariow/create', client, { amount: 300 });
  check('montant sous le minimum → 400', r.status === 400, `HTTP ${r.status}`);
  r = await api('POST', '/api/payment/chariow/create', client, { amount: 600000 });
  check('montant au-dessus du maximum → 400', r.status === 400, `HTTP ${r.status}`);
  r = await api('POST', '/api/payment/chariow/create', client, { amount: -5 });
  check('montant invalide → 400', r.status === 400, `HTTP ${r.status}`);

  // Dépôt valide → PENDING + URL de la page produit (Prix libre)
  const balance0 = await balanceOf(clientUser.id);
  r = await api('POST', '/api/payment/chariow/create', client, { amount: 5000 });
  check('dépôt 5 000 créé (PENDING + redirectUrl)', r.status === 200 && r.data?.success === true
    && r.data?.redirectUrl === 'http://localhost:3000/chariow-product-page', `HTTP ${r.status}`);
  const tx1 = (await db.walletTransaction.findFirst({
    where: { wallet: { userId: clientUser.id }, provider: 'CHARIOW', status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  }))!;
  check('transaction PENDING tracée (référence CHR-…)', tx1?.externalRef?.startsWith('CHR-') === true, tx1?.externalRef ?? '');
  check('aucun identifiant de vente avant le webhook (Prix libre)', !tx1?.providerSaleId);

  // Sondage de statut : PENDING (le retour navigateur n'est PAS une preuve)
  r = await api('GET', `/api/payment/chariow/status?transactionId=${tx1.id}`, client);
  check('statut PENDING avant confirmation serveur', r.status === 200 && r.data?.status === 'PENDING', `statut: ${r.data?.status}`);
  check('solde non crédité à la création', (await balanceOf(clientUser.id)) === balance0);

  // ---------------------------------------------------------------------
  console.log('— Webhook Pulse : signature + rapprochement par téléphone');
  // Le client paie 4 000 sur la page Chariow (montant différent de l'intention
  // 5 000) : le crédit doit porter le montant RÉELLEMENT PAYÉ.
  const body1 = salePayload({ id: 'sal_evol007_1', amount: { value: 4000, currency: 'XOF' }, status: 'completed' });
  let wr = await sendWebhook(body1, 'dlv_evol007_1');
  check('webhook signé accepté (HTTP 200)', wr.status === 200, `HTTP ${wr.status}`);
  const balance1 = await balanceOf(clientUser.id);
  check('portefeuille crédité du montant RÉELLEMENT PAYÉ (4 000)',
    Math.round(balance1 - balance0) === 4000, `${balance0} → ${balance1}`);
  const tx1After = await db.walletTransaction.findUnique({ where: { id: tx1.id } });
  check('dépôt COMPLETED, montant aligné sur le payé, vente tracée',
    tx1After?.status === 'COMPLETED' && Math.round(tx1After.amount) === 4000 && tx1After?.providerSaleId === 'sal_evol007_1',
    `${tx1After?.status}, ${tx1After?.amount} XOF, ${tx1After?.providerSaleId}`);

  // Anti-double : rejeu de la MÊME livraison → aucun second crédit
  wr = await sendWebhook(body1, 'dlv_evol007_1');
  const balance1Replay = await balanceOf(clientUser.id);
  check('rejeu de la même livraison → aucun double crédit',
    wr.status === 200 && Math.round(balance1Replay) === Math.round(balance1), `${balance1} → ${balance1Replay}`);

  // Signature invalide → 401, aucun effet
  const tx2 = await db.walletTransaction.create({
    data: {
      walletId: (await db.wallet.findUnique({ where: { userId: clientUser.id } }))!.id,
      type: 'DEPOSIT', amount: 2000, status: 'PENDING', paymentMethod: 'Chariow', provider: 'CHARIOW',
      externalRef: 'CHR-TEST-2', balanceAfter: balance1,
    },
  });
  wr = await sendWebhook(
    salePayload({ id: 'sal_evol007_2', amount: { value: 2000, currency: 'XOF' }, status: 'completed' }),
    'dlv_evol007_2',
    'sha256=' + '0'.repeat(64)
  );
  check('signature invalide → 401', wr.status === 401, `HTTP ${wr.status}`);
  check('aucun crédit sur signature invalide', (await balanceOf(clientUser.id)) === balance1);
  check('dépôt 2 toujours PENDING', (await db.walletTransaction.findUnique({ where: { id: tx2.id } }))?.status === 'PENDING');

  // Vente non rapprochée (téléphone inconnu) → ignorée, aucun crédit
  wr = await sendWebhook(
    salePayload({ id: 'sal_evol007_3', amount: { value: 2000, currency: 'XOF' }, status: 'completed' }, '99999999'),
    'dlv_evol007_3'
  );
  const wdata = await wr.json().catch(() => null);
  check('vente non rapprochée → ignorée (aucun crédit)',
    wr.status === 200 && wdata?.unmatched === true, `HTTP ${wr.status}, unmatched: ${wdata?.unmatched}`);
  check('dépôt 2 toujours PENDING après vente non rapprochée',
    (await db.walletTransaction.findUnique({ where: { id: tx2.id } }))?.status === 'PENDING');

  // Pulse de TEST du tableau de bord Chariow (id préfixé test_) → jamais crédité
  wr = await sendWebhook(
    salePayload({ id: 'test_sal_123', amount: { value: 9999, currency: 'XOF' }, status: 'completed' }),
    'dlv_evol007_4'
  );
  check('pulse de test (test_) → ignoré, aucun crédit', wr.status === 200, `HTTP ${wr.status}`);
  check('solde inchangé après pulse de test', (await balanceOf(clientUser.id)) === balance1);

  // Événement non-succès (abandoned.sale) → ignoré
  const abandonedBody = JSON.stringify({
    event: 'abandoned.sale',
    sale: { id: 'sal_evol007_5', amount: { value: 2000, currency: 'XOF' }, status: 'abandoned' },
    customer: { phone: '90123456' },
  });
  wr = await sendWebhook(abandonedBody, 'dlv_evol007_5', undefined, 'abandoned.sale');
  check('abandoned.sale → ignoré (rien à créditer)', wr.status === 200, `HTTP ${wr.status}`);
  check('dépôt 2 toujours PENDING après abandon', (await db.walletTransaction.findUnique({ where: { id: tx2.id } }))?.status === 'PENDING');

  // Rapprochement par téléphone : le dépôt 2 PENDING est crédité (montant exact)
  wr = await sendWebhook(
    salePayload({ id: 'sal_evol007_6', amount: { value: 2000, currency: 'XOF' }, status: 'completed' }),
    'dlv_evol007_6'
  );
  const balance2 = await balanceOf(clientUser.id);
  check('dépôt 2 crédité après confirmation signée', Math.round(balance2 - balance1) === 2000, `${balance1} → ${balance2}`);
  check('dépôt 2 COMPLETED avec vente tracée',
    (await db.walletTransaction.findUnique({ where: { id: tx2.id } }))?.providerSaleId === 'sal_evol007_6');

  // Statut final consultable par le client
  r = await api('GET', `/api/payment/chariow/status?transactionId=${tx2.id}`, client);
  check('statut COMPLETED visible par le client', r.data?.status === 'COMPLETED', `statut: ${r.data?.status}`);

  // ---------------------------------------------------------------------
  console.log('— Flux legacy : rapprochement exact par custom_metadata');
  const tx3 = await db.walletTransaction.create({
    data: {
      walletId: (await db.wallet.findUnique({ where: { userId: clientUser.id } }))!.id,
      type: 'DEPOSIT', amount: 1500, status: 'PENDING', paymentMethod: 'Chariow', provider: 'CHARIOW',
      externalRef: 'CHR-TEST-3', balanceAfter: balance2,
    },
  });
  const legacyBody = JSON.stringify({
    event: 'successful.sale',
    sale: {
      id: 'sal_evol007_7',
      amount: { value: 1500, currency: 'XOF' },
      status: 'completed',
      custom_metadata: { walletTransactionId: tx3.id, userId: clientUser.id },
    },
    customer: { phone: '70000000' }, // téléphone différent : metadata fait foi
  });
  wr = await sendWebhook(legacyBody, 'dlv_evol007_7');
  const balance3 = await balanceOf(clientUser.id);
  check('dépôt legacy crédité via custom_metadata (téléphone sans importance)',
    wr.status === 200 && Math.round(balance3 - balance2) === 1500, `${balance2} → ${balance3}`);
  check('dépôt legacy COMPLETED', (await db.walletTransaction.findUnique({ where: { id: tx3.id } }))?.status === 'COMPLETED');

  // Un autre client ne peut pas sonder la transaction d'autrui
  r = await api('GET', `/api/payment/chariow/status?transactionId=${tx2.id}`, admin);
  check('sondage refusé à un autre compte (404)', r.status === 404, `HTTP ${r.status}`);

  // ---------------------------------------------------------------------
  // Nettoyage : réglages Chariow supprimés (l'admin configurera ses vraies
  // clés en production) — les transactions de test restent tracées.
  await clearChariowSettings();
  console.log('\n' + (failures === 0 ? ' TOUS LES TESTS PASSENT' : ` ${failures} échec(s)`));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
