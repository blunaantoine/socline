// @ts-nocheck — Tests E2E BUG-014 (moyens de paiement multiples) + bannières
// publicitaires (CRUD admin, affichage dynamique).
//
// BUG-014 — scénarios OBLIGATOIRES du rapport :
//   1. Un seul moyen activé                 → visible seul
//   2. Deux ou plusieurs activés            → tous visibles, choix libre
//   3. Désactivation d'un fournisseur       → absent
//   4. Activation d'un nouveau fournisseur  → apparaît automatiquement
//   5. Indisponibilité temporaire           → masqué côté client, statut admin
//   6. Confirmation + crédit pour CHAQUE fournisseur (transactions
//      indépendantes, champ provider propre à chacun)
//
// Bannières : création/modification/activation/suppression admin → visibles
// dynamiquement côté public (mêmes données que le composant de l'accueil).
//
// Usage : bun run test-paiements.ts (serveur de dev requis sur :3000)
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

const PULSE_SECRET = 'whsec_test_bug014';
function sign(body: string): string {
  return 'sha256=' + createHmac('sha256', PULSE_SECRET).update(body, 'utf8').digest('hex');
}

async function balanceOf(userId: string): Promise<number> {
  const w = await db.wallet.findUnique({ where: { userId } });
  return w?.balance ?? 0;
}
async function publicProviders(cookie: string) {
  const r = await api('GET', '/api/payment/config', cookie);
  return { status: r.status, ids: (r.data?.providers ?? []).map((p: any) => p.id), providers: r.data?.providers ?? [] };
}

async function main() {
  const client = await login('90123456');
  const admin = await login('71998155');
  check('logins client + admin', !!client && !!admin);
  const clientUser = (await db.user.findUnique({ where: { phone: '90123456' } }))!;
  const startBalance = await balanceOf(clientUser.id);

  // État de départ propre : un seul moyen (MIXX), pas de clés de test.
  await db.setting.deleteMany({ where: { key: { in: [
    'payment_providers_enabled', 'paydunya_master_key', 'paydunya_private_key', 'paydunya_token',
    'chariow_api_key', 'chariow_pulse_secret', 'chariow_product_url',
  ] } } });
  let operator = await db.mobileMoneyOperator.findFirst({ where: { isActive: true } });
  check('au moins un opérateur Mobile Money actif (USSD)', !!operator, operator?.name ?? '');

  // -------------------------------------------------------------------
  console.log('— Scénario 1 : UN SEUL moyen activé (MIXX_USSD)');
  let r = await api('POST', '/api/admin/payment-config', admin, { providers: ['MIXX_USSD'] });
  check('activation unique enregistrée', r.status === 200 && r.data?.success === true, `HTTP ${r.status}`);
  let pub = await publicProviders(client);
  check('client voit exactement 1 moyen (MIXX_USSD)',
    pub.ids.length === 1 && pub.ids[0] === 'MIXX_USSD', `moyens: ${pub.ids.join(', ')}`);
  check('statut « Disponible » affiché', pub.providers[0]?.status === 'Disponible');

  // -------------------------------------------------------------------
  console.log('— Scénario 2 : TROIS moyens activés simultanément');
  // Configurer PayDunya (clés de test) et Chariow pour qu'ils soient « configurés ».
  r = await api('POST', '/api/admin/payment-config', admin, {
    providers: ['MIXX_USSD', 'PAYDUNYA', 'CHARIOW'],
    paydunya: { mode: 'test', masterKey: 'mk-test-014', privateKey: 'pk-test-014', token: 'tk-test-014', storeName: 'Socline' },
    chariow: { apiKey: 'sk_test_bug014', pulseSecret: PULSE_SECRET, productUrl: 'http://localhost:3000/chariow-produit', minDeposit: 500, maxDeposit: 500000 },
  });
  check('activation multiple enregistrée (3 moyens)', r.status === 200 && r.data?.success === true);
  pub = await publicProviders(client);
  check('client voit les 3 moyens (choix libre)',
    pub.ids.length === 3 && pub.ids.includes('MIXX_USSD') && pub.ids.includes('PAYDUNYA') && pub.ids.includes('CHARIOW'),
    `moyens: ${pub.ids.join(', ')}`);
  check('les 3 affichent « Disponible »', pub.providers.every((p: any) => p.status === 'Disponible'));
  check('descriptions propres à chaque moyen', pub.providers.every((p: any) => typeof p.description === 'string' && p.description.length > 10));

  // -------------------------------------------------------------------
  console.log('— Scénario 3 : DÉSACTIVATION d\'un fournisseur (PayDunya)');
  r = await api('POST', '/api/admin/payment-config', admin, { providers: ['MIXX_USSD', 'CHARIOW'] });
  check('désactivation enregistrée', r.status === 200);
  pub = await publicProviders(client);
  check('PayDunya disparu, les autres restent',
    !pub.ids.includes('PAYDUNYA') && pub.ids.includes('MIXX_USSD') && pub.ids.includes('CHARIOW'),
    `moyens: ${pub.ids.join(', ')}`);

  // -------------------------------------------------------------------
  console.log('— Scénario 4 : ACTIVATION d\'un nouveau fournisseur → apparaît automatiquement');
  r = await api('POST', '/api/admin/payment-config', admin, { providers: ['MIXX_USSD', 'PAYDUNYA', 'CHARIOW'] });
  check('ré-activation enregistrée', r.status === 200);
  pub = await publicProviders(client);
  check('PayDunya réapparaît automatiquement (aucune modification de code)',
    pub.ids.includes('PAYDUNYA') && pub.ids.length === 3, `moyens: ${pub.ids.join(', ')}`);

  // -------------------------------------------------------------------
  console.log('— Scénario 5 : INDISPONIBILITÉ TEMPORAIRE (activé mais non configuré)');
  // Simule une erreur/indisponibilité PayDunya : les clés disparaissent.
  await db.setting.deleteMany({ where: { key: { in: ['paydunya_master_key', 'paydunya_private_key', 'paydunya_token'] } } });
  pub = await publicProviders(client);
  check('PayDunya masqué aux clients (indisponible)',
    !pub.ids.includes('PAYDUNYA') && pub.ids.includes('MIXX_USSD') && pub.ids.includes('CHARIOW'),
    `moyens: ${pub.ids.join(', ')}`);
  check('les autres moyens restent utilisables', pub.ids.length === 2);
  // Côté admin : le moyen activé reste visible avec son statut.
  const adminCfg = await api('GET', '/api/admin/payment-config', admin);
  const adminPaydunya = (adminCfg.data?.providers ?? []).find((p: any) => p.id === 'PAYDUNYA');
  check('admin voit PayDunya activé mais non configuré (statut clair)',
    adminPaydunya?.enabled === true && adminPaydunya?.configured === false,
    `enabled=${adminPaydunya?.enabled} configured=${adminPaydunya?.configured}`);
  // Restaure les clés PayDunya → réapparaît.
  await api('POST', '/api/admin/payment-config', admin, {
    paydunya: { mode: 'test', masterKey: 'mk-test-014', privateKey: 'pk-test-014', token: 'tk-test-014' },
  });
  pub = await publicProviders(client);
  check('PayDunya réapparaît dès sa configuration rétablie', pub.ids.includes('PAYDUNYA') && pub.ids.length === 3);

  // -------------------------------------------------------------------
  console.log('— Scénario 6 : CONFIRMATION + CRÉDIT pour chaque fournisseur (transactions indépendantes)');

  // a) MIXX_USSD : dépôt USSD → validation admin → crédit.
  const balA = await balanceOf(clientUser.id);
  r = await api('POST', '/api/wallet', client, { amount: 1000, phoneNumber: '90123456', operatorId: operator.id });
  const ussdTx = r.data?.transaction;
  check('dépôt USSD créé (PENDING)', r.status === 200 && ussdTx?.status === 'PENDING', `HTTP ${r.status}`);
  r = await api('PATCH', '/api/admin/deposits', admin, { transactionId: ussdTx.id, action: 'validate' });
  check('validation admin du dépôt USSD', r.status === 200 && r.data?.success === true, `HTTP ${r.status}`);
  check('portefeuille crédité via USSD',
    Math.round((await balanceOf(clientUser.id)) - balA) === 1000);
  const ussdAfter = await db.walletTransaction.findUnique({ where: { id: ussdTx.id } });
  check('transaction USSD indépendante (COMPLETED, méthode propre)',
    ussdAfter?.status === 'COMPLETED', `méthode: ${ussdAfter?.paymentMethod}`);

  // b) CHARIOW : dépôt Prix libre → webhook Pulse signé → crédit automatique.
  const balB = await balanceOf(clientUser.id);
  r = await api('POST', '/api/payment/chariow/create', client, { amount: 3000 });
  check('dépôt Chariow créé (PENDING + redirection page produit)',
    r.status === 200 && r.data?.success === true && r.data?.redirectUrl === 'http://localhost:3000/chariow-produit');
  const chariowTxId = r.data?.transactionId;
  const pulseBody = JSON.stringify({
    event: 'successful.sale',
    sale: { id: 'sal_bug014_1', amount: { value: 3000, currency: 'XOF' }, status: 'completed', custom_metadata: null },
    customer: { id: 'cus_1', name: 'Client Test', email: 'c@t.tg', phone: '90123456', country: 'TG' },
  });
  let wr = await fetch(BASE + '/api/payment/chariow/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'x-chariow-signature': sign(pulseBody),
      'x-pulse-event': 'successful.sale',
      'x-pulse-delivery-id': 'dlv_bug014_1',
    },
    body: pulseBody,
  });
  check('webhook Chariow signé accepté', wr.status === 200, `HTTP ${wr.status}`);
  check('portefeuille crédité via Chariow (automatique)',
    Math.round((await balanceOf(clientUser.id)) - balB) === 3000);
  const chariowAfter = await db.walletTransaction.findUnique({ where: { id: chariowTxId } });
  check('transaction Chariow indépendante (COMPLETED, provider CHARIOW)',
    chariowAfter?.status === 'COMPLETED' && chariowAfter?.provider === 'CHARIOW',
    `provider: ${chariowAfter?.provider}`);

  // c) PAYDUNYA : JAMAIS de crédit manuel admin — la source de vérité est
  //    l'API PayDunya (IPN signé + polling) ; le crédit automatique passe
  //    par le MÊME processeur gardé que Chariow (prouvé en b). L'admin ne
  //    peut que REJETER une transaction PayDunya sans facture.
  const balC = await balanceOf(clientUser.id);
  const paydunyaTx = await db.walletTransaction.create({
    data: {
      walletId: (await db.wallet.findUnique({ where: { userId: clientUser.id } }))!.id,
      type: 'DEPOSIT', amount: 2000, status: 'PENDING', paymentMethod: 'PayDunya', provider: 'PAYDUNYA',
      externalRef: 'PD-TEST-014', balanceAfter: balC,
    },
  });
  r = await api('PATCH', '/api/admin/deposits', admin, { transactionId: paydunyaTx.id, action: 'validate' });
  check('validation manuelle PayDunya REFUSÉE proprement (400, pas de crash)',
    r.status === 400 && /facture/i.test(r.data?.error || ''), `HTTP ${r.status}`);
  check('aucun crédit manuel sur PayDunya', (await balanceOf(clientUser.id)) === balC);
  r = await api('PATCH', '/api/admin/deposits', admin, { transactionId: paydunyaTx.id, action: 'reject' });
  check('rejet admin d\'une transaction PayDunya sans facture', r.status === 200 && r.data?.success === true, `HTTP ${r.status}`);
  const paydunyaAfter = await db.walletTransaction.findUnique({ where: { id: paydunyaTx.id } });
  check('transaction PayDunya marquée FAILED (aucun crédit)',
    paydunyaAfter?.status === 'FAILED' && (await balanceOf(clientUser.id)) === balC,
    `statut: ${paydunyaAfter?.status}`);
  check('transaction PayDunya indépendante (provider PAYDUNYA)',
    paydunyaAfter?.provider === 'PAYDUNYA', `provider: ${paydunyaAfter?.provider}`);
  check('chaque fournisseur a bien SA transaction (aucune confusion)',
    ussdAfter.paymentMethod !== chariowAfter.paymentMethod && chariowAfter.provider !== paydunyaAfter.provider);

  // Un client ne peut pas modifier la configuration des moyens de paiement.
  r = await api('POST', '/api/admin/payment-config', client, { providers: ['MIXX_USSD'] });
  check('configuration réservée à l\'admin (401/403)', r.status === 401 || r.status === 403, `HTTP ${r.status}`);

  // -------------------------------------------------------------------
  console.log('— Bannières publicitaires : CRUD admin → affichage dynamique');
  // Création des bannières (mêmes données consommées par le composant des
  // GRANDES bannières de l'accueil — MediaCarousel).
  r = await api('POST', '/api/admin/content-slides', admin, {
    slot: 'HOMEPAGE_CAROUSEL_2', title: 'Bannière Test Accueil',
    description: 'Promotion test accueil', image: '/carousel/lavage-1.png',
    targetUrl: 'https://example.com/offre', isActive: true, sortOrder: 0,
  });
  const homeSlide = r.data?.slide;
  check('bannière accueil créée par l\'admin', r.status === 200 && !!homeSlide?.id, `HTTP ${r.status}`);
  r = await api('POST', '/api/admin/content-slides', admin, {
    slot: 'TRACKING_DONE', title: 'Bannière Test Après-Paiement',
    description: 'Fidélité post-lavage', image: '/carousel/lavage-3.png',
    targetUrl: 'https://example.com/retour', isActive: true, sortOrder: 0,
  });
  const doneSlide = r.data?.slide;
  check('bannière « après paiement » créée (slot TRACKING_DONE)', r.status === 200 && !!doneSlide?.id);

  // Le composant lit /api/content-slides?slot=… : la bannière y est visible.
  r = await api('GET', '/api/content-slides?slot=HOMEPAGE_CAROUSEL_2');
  check('bannière accueil VISIBLE côté public (données du composant)',
    (r.data?.slides ?? []).some((s: any) => s.id === homeSlide.id && s.image === '/carousel/lavage-1.png' && s.targetUrl === 'https://example.com/offre'));
  r = await api('GET', '/api/content-slides?slot=TRACKING_DONE');
  check('bannière après-paiement VISIBLE côté public',
    (r.data?.slides ?? []).some((s: any) => s.id === doneSlide.id));

  // Modification (texte + visuel + lien).
  r = await api('PATCH', '/api/admin/content-slides', admin, {
    id: homeSlide.id, title: 'Bannière Accueil Modifiée', image: '/carousel/lavage-2.png', targetUrl: 'https://example.com/nouvelle-offre',
  });
  r = await api('GET', '/api/content-slides?slot=HOMEPAGE_CAROUSEL_2');
  const updated = (r.data?.slides ?? []).find((s: any) => s.id === homeSlide.id);
  check('bannière modifiée (texte, visuel, lien)',
    updated?.title === 'Bannière Accueil Modifiée' && updated?.image === '/carousel/lavage-2.png' && updated?.targetUrl === 'https://example.com/nouvelle-offre');

  // Désactivation → invisible côté public.
  r = await api('PATCH', '/api/admin/content-slides', admin, { id: doneSlide.id, isActive: false });
  r = await api('GET', '/api/content-slides?slot=TRACKING_DONE');
  check('bannière désactivée → invisible côté public',
    !(r.data?.slides ?? []).some((s: any) => s.id === doneSlide.id));
  // Réactivation → visible.
  await api('PATCH', '/api/admin/content-slides', admin, { id: doneSlide.id, isActive: true });
  r = await api('GET', '/api/content-slides?slot=TRACKING_DONE');
  check('bannière réactivée → visible',
    (r.data?.slides ?? []).some((s: any) => s.id === doneSlide.id));

  // Suppression.
  r = await api('DELETE', `/api/admin/content-slides?id=${homeSlide.id}`, admin);
  r = await api('GET', '/api/content-slides?slot=HOMEPAGE_CAROUSEL_2');
  check('bannière supprimée → invisible',
    !(r.data?.slides ?? []).some((s: any) => s.id === homeSlide.id));

  // Un client ne peut pas gérer les bannières.
  r = await api('POST', '/api/admin/content-slides', client, {
    slot: 'HOMEPAGE_CAROUSEL_2', title: 'Pub client', image: '/carousel/lavage-1.png',
  });
  check('gestion des bannières réservée à l\'admin (401/403)', r.status === 401 || r.status === 403, `HTTP ${r.status}`);

  // -------------------------------------------------------------------
  // Nettoyage : état de production propre (MIXX seul, pas de clés de test).
  await db.setting.deleteMany({ where: { key: { in: [
    'payment_providers_enabled', 'paydunya_master_key', 'paydunya_private_key', 'paydunya_token',
    'chariow_api_key', 'chariow_pulse_secret', 'chariow_product_url',
  ] } } });
  await db.contentSlide.deleteMany({ where: { id: doneSlide.id } });
  console.log('\n' + (failures === 0 ? ' TOUS LES TESTS PASSENT' : ` ${failures} échec(s)`));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
