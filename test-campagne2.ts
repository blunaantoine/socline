// @ts-nocheck — Tests de la 2e vague de corrections (campagne 2026-12).
//   BUG-004  mutations des forfaits protégées (401 sans session, 403 client, admin OK)
//   BUG-005  la station voyage avec la commande (réponse POST + liste GET)
//   BUG-010  réservation avec laveur présélectionné (order.washerId + notif ciblée)
//   ÉVOL-002 mode PICKUP + frais de convoyage ajoutés au total (serveur)
//   ÉVOL-003/004/005  API des contenus administrables (CRUD admin + stats)
// Usage : bun run test-campagne2.ts (serveur de dev requis sur :3000)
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

async function main() {
  const client = await login('90123456');
  const washerCookie = await login('90234567');
  const admin = await login('71998155');
  check('logins', !!client && !!washerCookie && !!admin);
  const washerUser = (await db.user.findUnique({ where: { phone: '90234567' } }))!;
  const washer = (await db.washer.findUnique({ where: { userId: washerUser.id } }))!;
  await db.washer.update({ where: { id: washer.id }, data: { isAvailable: true, isVerified: true } });
  const service = await db.service.findFirst({ where: { isActive: true, stationId: null } });

  // ---------- BUG-010 : réservation avec laveur présélectionné ----------
  console.log('— BUG-010 : laveur présélectionné');
  const before = await db.notification.count({ where: { userId: washerUser.id, type: 'NEW_ORDER' } });
  let r = await api('POST', '/api/orders', client, { serviceId: service.id, isHomeService: true, address: 'Lomé', latitude: 6.13, longitude: 1.22, washerId: washer.id });
  const oW = r.data?.order;
  check('commande créée AVEC washerId', r.status === 200 && oW?.washerId === washer.id, `washerId=${oW?.washerId}`);
  check('le laveur est inclus dans la réponse (nom affichable)', oW?.washer?.user?.name != null, String(oW?.washer?.user?.name));
  const after = await db.notification.count({ where: { userId: washerUser.id, type: 'NEW_ORDER' } });
  check('notification ciblée créée pour CE laveur', after === before + 1, `${before} → ${after}`);
  const lastNotif = await db.notification.findFirst({ where: { userId: washerUser.id, type: 'NEW_ORDER' }, orderBy: { createdAt: 'desc' } });
  check('intitulé « Demande de prestation » (pas une diffusion)', lastNotif?.title === 'Demande de prestation', lastNotif?.title ?? '');
  // Refus laveur → annulation imputable tracée (BUG-010 : client informé)
  r = await api('PATCH', '/api/orders', washerCookie, { orderId: oW.id, status: 'CANCELLED', cancelReason: 'Indisponible' });
  check('refus du laveur accepté (CANCELLED)', r.data?.success === true, `HTTP ${r.status} : ${String(r.data?.error ?? r.data?.message).slice(0, 120)}`);
  const refusedOrder = await db.order.findUnique({ where: { id: oW.id }, select: { cancelledBy: true } });
  check('auteur du refus tracé (cancelledBy=WASHER)', refusedOrder?.cancelledBy === 'WASHER', String(refusedOrder?.cancelledBy));
  // Laveur hors ligne → refus propre
  await db.washer.update({ where: { id: washer.id }, data: { isAvailable: false } });
  r = await api('POST', '/api/orders', client, { serviceId: service.id, isHomeService: true, address: 'Lomé', washerId: washer.id });
  check('laveur hors ligne → demande refusée avec message clair', r.status === 400 && /hors ligne/.test(r.data?.error || ''), r.data?.error?.slice(0, 60));
  await db.washer.update({ where: { id: washer.id }, data: { isAvailable: true } });

  // ---------- BUG-005 + ÉVOL-002 : commande en station ----------
  console.log('— BUG-005 / ÉVOL-002 : commande en station + convoyage');
  const station = await db.station.findFirst({});
  if (station) {
    // station partenaire éligible : rattacher le laveur de démo vérifié
    // comme propriétaire (le seed ne lie pas toujours un owner).
    await db.station.update({ where: { id: station.id }, data: { ownerId: washerUser.id, isActive: true } });
    await db.setting.upsert({ where: { key: 'pickup_fee' }, update: { value: '500' }, create: { key: 'pickup_fee', value: '500', description: 'Frais de convoyage (test)' } });
    const r2 = await api('POST', '/api/orders', client, { serviceId: service.id, isHomeService: false, stationId: station.id, address: station.address, deliveryMode: 'PICKUP' });
    const oS = r2.data?.order;
    if (!oS) console.log('  création station refusée :', r2.status, String(r2.data?.error).slice(0, 120));
    check('commande station créée en mode PICKUP', r2.status === 200 && oS?.stationId === station.id);
    check('station INCLUSE dans la réponse (BUG-005 : suivi affichable)', oS?.station?.name === station.name, String(oS?.station?.name));
    check('mode de remise enregistré', oS?.deliveryMode === 'PICKUP', String(oS?.deliveryMode));
    check('frais de convoyage ajoutés au total', Math.abs(oS?.totalPrice - (oS?.basePrice + 500)) < 0.01, `total=${oS?.totalPrice}`);
    const config = await api('GET', '/api/config/pickup-fee');
    check('frais de convoyage publics (communiqués avant validation)', config.data?.pickupFee === 500, `pickupFee=${config.data?.pickupFee}`);
    if (!oS) { console.log('  ⏭ suite du scénario station ignorée'); } else {
    const list = await api('GET', '/api/orders', client);
    const mine = (list.data?.orders || []).find((o: any) => o.id === oS.id);
    check('la liste client transporte AUSSI la station (restauration de session)', mine?.station?.id === station.id, mine?.station?.name ?? 'absent');
    await api('PATCH', '/api/orders', client, { orderId: oS.id, status: 'CANCELLED', cancelReason: 'Test' });
    }
  } else {
    console.log('  ⏭ station absente du seed — scénario station ignoré');
  }

  // ---------- BUG-004 : mutations des forfaits protégées ----------
  console.log('— BUG-004 : forfaits (subscription-plans) verrouillés admin');
  r = await api('POST', '/api/subscription-plans', undefined, { name: 'Hack' });
  check('sans session → 401', r.status === 401, `HTTP ${r.status}`);
  r = await api('DELETE', '/api/subscription-plans?id=inexistant', client);
  check('client connecté → 403', r.status === 403, `HTTP ${r.status}`);
  r = await api('PUT', '/api/subscription-plans', admin, { id: 'inexistant', name: 'X' });
  check('admin → passe le garde (pas 401/403)', r.status !== 401 && r.status !== 403, `HTTP ${r.status}`);

  // ---------- ÉVOL-003/004/005 : contenus administrables ----------
  console.log('— ÉVOL-003/004/005 : contenus administrables');
  r = await api('GET', '/api/content-slides?slot=PAYMENT_STEP');
  check('API publique des slides répond', r.data?.success === true && Array.isArray(r.data?.slides), `${r.data?.slides?.length ?? '?'} slides`);
  // La route publique n'expose AUCUNE mutation (405) et la route admin
  // exige une session admin (401) : deux barrières, zéro création sauvage.
  r = await api('POST', '/api/content-slides', undefined, { slot: 'PAYMENT_STEP', title: 'Hack' });
  check('route publique : aucune mutation possible', r.status === 405, `HTTP ${r.status}`);
  r = await api('POST', '/api/admin/content-slides', undefined, { slot: 'PAYMENT_STEP', title: 'Hack' });
  check('création admin sans session → 401', r.status === 401, `HTTP ${r.status}`);
  r = await api('POST', '/api/admin/content-slides', admin, { slot: 'PAYMENT_STEP', title: 'Nettoyage intérieur', description: 'Découvrez nos formules', image: '/carousel/lavage-3.png', targetUrl: 'https://socline.oquitogo.com', sortOrder: 1 });
  const slide = r.data?.slide;
  check('admin crée une slide', r.data?.success === true && !!slide?.id);
  r = await api('GET', '/api/content-slides?slot=PAYMENT_STEP');
  check('slide publiée visible publiquement', (r.data?.slides || []).some((s: any) => s.id === slide.id));
  await api('POST', `/api/content-slides/${slide.id}/event`, undefined, { type: 'impression' });
  await api('POST', `/api/content-slides/${slide.id}/event`, undefined, { type: 'click' });
  const counted = await db.contentSlide.findUnique({ where: { id: slide.id } });
  check('statistiques impressions/clics comptabilisées', counted?.impressions === 1 && counted?.clicks === 1, `imp=${counted?.impressions} clic=${counted?.clicks}`);
  r = await api('PATCH', '/api/admin/content-slides', admin, { id: slide.id, isActive: false });
  r = await api('GET', '/api/content-slides?slot=PAYMENT_STEP');
  check('désactivation → la slide disparaît du public', !(r.data?.slides || []).some((s: any) => s.id === slide.id));
  r = await api('DELETE', `/api/admin/content-slides?id=${slide.id}`, admin);
  check('suppression admin', r.data?.success === true);

  // ---------- Chariow : gardes de configuration ----------
  console.log('— EVOL-007 : gardes Chariow');
  r = await api('POST', '/api/payment/chariow/create', client, { amount: 5000 });
  check('non configuré → 503 clair (pas de crash)', r.status === 503 || r.status === 400, `HTTP ${r.status} : ${String(r.data?.error).slice(0, 60)}`);

  console.log(failures === 0 ? '\n TOUS LES TESTS PASSENT' : `\n ${failures} échec(s)`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
