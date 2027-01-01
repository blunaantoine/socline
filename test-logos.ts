// @ts-nocheck — Gestion des logos d'opérateurs Mobile Money (admin) et
// exposition sur l'interface de recharge (opérateurs ACTIVÉS uniquement).
//
//   Test 1  Admin importe un logo (data URL compressée) → enregistré
//   Test 2  Liste publique activeOnly=true → logo exposé ; opérateur
//           désactivé masqué
//   Test 3  Un non-admin ne peut PAS modifier les opérateurs (403)
//   Test 4  Logo invalide (texte quelconque / trop grand) → 400, valeur
//           existante inchangée
//   Test 5  Remplacement du logo par un nouvel import
//   Test 6  Suppression du logo (null) → logo effacé, autres champs intacts
//   Test 7  Gardes existantes intactes : pattern USSD invalide → 400 ;
//           logo non fourni (undefined) → logo existant préservé
//   Test 8  Persistance : relecture après « reconnexion » (nouvelle session)
//
// Usage : bun run test-logos.ts (serveur de dev requis sur :3000)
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

// Logos de test — PNG 1×1 en data URL (format produit par la compression
// côté client dans l'interface admin).
const LOGO_1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const LOGO_2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function main() {
  console.log('— Setup : sessions admin + client');
  const admin = await login('71998155');
  const client = await login('90123456');
  check('logins admin + client', !!admin && !!client);

  // Opérateur de test isolé (purgé d'une éventuelle exécution précédente).
  const previous = await db.mobileMoneyOperator.findFirst({ where: { name: 'Logo Test Op' } });
  if (previous) await db.mobileMoneyOperator.delete({ where: { id: previous.id } });

  let r: any;

  // -----------------------------------------------------------------
  console.log('— Test 1 : import du logo par l\'admin (data URL)');
  r = await api('POST', '/api/operators', admin, {
    name: 'Logo Test Op',
    displayName: 'Opérateur Logo Test',
    ussdPattern: '*145*1*{montant}*{numero}*2#',
    recipientNumber: '90000000',
    color: '#3366CC',
    minAmount: 100,
    maxAmount: 500000,
    isActive: true,
    logo: LOGO_1,
  });
  const opId = r.data?.operator?.id;
  check('opérateur créé avec logo', r.data?.success === true && !!opId, r.data?.error ?? '');
  check('logo enregistré tel quel', r.data?.operator?.logo === LOGO_1);

  // -----------------------------------------------------------------
  console.log('— Test 2 : exposition publique (opérateurs ACTIVÉS uniquement)');
  r = await api('GET', '/api/operators?activeOnly=true', '');
  const activeOps = (r.data?.operators || []) as any[];
  const withLogo = activeOps.find((o) => o.id === opId);
  check('opérateur actif exposé avec son logo', !!withLogo && withLogo.logo === LOGO_1);

  // Désactivation → masqué de la liste publique de recharge.
  await db.mobileMoneyOperator.update({ where: { id: opId }, data: { isActive: false } });
  r = await api('GET', '/api/operators?activeOnly=true', '');
  check('opérateur désactivé masqué côté client', !(r.data?.operators || []).some((o: any) => o.id === opId));
  r = await api('GET', '/api/operators', admin);
  check('admin voit toujours l\'opérateur désactivé', (r.data?.operators || []).some((o: any) => o.id === opId));
  await db.mobileMoneyOperator.update({ where: { id: opId }, data: { isActive: true } });

  // -----------------------------------------------------------------
  console.log('— Test 3 : sécurité — un non-admin ne peut rien modifier');
  r = await api('POST', '/api/operators', client, { name: 'Pirate', displayName: 'Pirate', ussdPattern: '*1*{montant}#', recipientNumber: '1', color: '#000', logo: LOGO_2 });
  check('création par un client refusée (403)', r.status === 403, `HTTP ${r.status}`);
  r = await api('POST', '/api/operators', client, { id: opId, name: 'Logo Test Op', displayName: 'Pirate', ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000', color: '#3366CC', logo: LOGO_2 });
  check('modification par un client refusée (403)', r.status === 403, `HTTP ${r.status}`);

  // -----------------------------------------------------------------
  console.log('— Test 4 : validation du logo');
  r = await api('POST', '/api/operators', admin, {
    id: opId, name: 'Logo Test Op', displayName: 'Opérateur Logo Test',
    ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000',
    color: '#3366CC', minAmount: 100, maxAmount: 500000, isActive: true,
    logo: 'javascript:alert(1)',
  });
  check('logo non image/URL refusé (400)', r.status === 400, r.data?.error ?? '');
  r = await api('POST', '/api/operators', admin, {
    id: opId, name: 'Logo Test Op', displayName: 'Opérateur Logo Test',
    ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000',
    color: '#3366CC', minAmount: 100, maxAmount: 500000, isActive: true,
    logo: 'data:image/png;base64,' + 'A'.repeat(500_000),
  });
  check('logo trop volumineux refusé (400)', r.status === 400, r.data?.error ?? '');
  const opAfterInvalid = await db.mobileMoneyOperator.findUnique({ where: { id: opId }, select: { logo: true } });
  check('logo existant inchangé après tentative invalide', opAfterInvalid.logo === LOGO_1);

  // -----------------------------------------------------------------
  console.log('— Test 5 : remplacement du logo');
  r = await api('POST', '/api/operators', admin, {
    id: opId, name: 'Logo Test Op', displayName: 'Opérateur Logo Test',
    ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000',
    color: '#3366CC', minAmount: 100, maxAmount: 500000, isActive: true,
    logo: LOGO_2,
  });
  check('logo remplacé', r.data?.success === true && r.data?.operator?.logo === LOGO_2, r.data?.error ?? '');

  // -----------------------------------------------------------------
  console.log('— Test 6 : suppression du logo (null)');
  r = await api('POST', '/api/operators', admin, {
    id: opId, name: 'Logo Test Op', displayName: 'Opérateur Logo Test',
    ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000',
    color: '#3366CC', minAmount: 100, maxAmount: 500000, isActive: true,
    logo: null,
  });
  check('logo supprimé (null)', r.data?.success === true && r.data?.operator?.logo === null, r.data?.error ?? '');
  const opAfterDelete = await db.mobileMoneyOperator.findUnique({ where: { id: opId }, select: { logo: true, displayName: true, color: true, isActive: true } });
  check('autres champs intacts après suppression', opAfterDelete.displayName === 'Opérateur Logo Test' && opAfterDelete.color === '#3366CC' && opAfterDelete.isActive === true);

  // -----------------------------------------------------------------
  console.log('— Test 7 : gardes existantes intactes');
  r = await api('POST', '/api/operators', admin, {
    name: 'Logo Test Op 2', displayName: 'Sans logo',
    ussdPattern: '*145*{numero}#', recipientNumber: '90000000',
    color: '#3366CC', logo: LOGO_1,
  });
  check('pattern USSD invalide toujours rejeté (400)', r.status === 400, r.data?.error ?? '');

  // Logo non fourni (undefined) → logo existant préservé (compatibilité).
  await db.mobileMoneyOperator.update({ where: { id: opId }, data: { logo: LOGO_1 } });
  r = await api('POST', '/api/operators', admin, {
    id: opId, name: 'Logo Test Op', displayName: 'Opérateur Logo Test',
    ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000',
    color: '#3366CC', minAmount: 100, maxAmount: 500000, isActive: true,
    // pas de champ logo
  });
  check('update sans champ logo → logo préservé', r.data?.success === true && r.data?.operator?.logo === LOGO_1, r.data?.error ?? '');

  // -----------------------------------------------------------------
  console.log('— Test 8 : persistance après nouvelle session (reconnexion)');
  const admin2 = await login('71998155');
  r = await api('GET', '/api/operators', admin2);
  const reloaded = (r.data?.operators || []).find((o: any) => o.id === opId);
  check('logo persistant après relecture', reloaded?.logo === LOGO_1);

  // -----------------------------------------------------------------
  console.log('— Test 9 : régression — montants en CHAÎNES (formulaire admin)');
  // L'interface admin envoie minAmount/maxAmount comme chaînes ('100') —
  // Prisma attend un Float. Avant le correctif : 500 systématique sur
  // TOUTE sauvegarde d'opérateur depuis l'interface admin.
  r = await api('POST', '/api/operators', admin, {
    id: opId, name: 'Logo Test Op', displayName: 'Opérateur Logo Test',
    ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000',
    color: '#3366CC', minAmount: '150', maxAmount: '450000',
    isActive: true, logo: LOGO_2,
  });
  check('montants chaînes acceptés en MISE À JOUR (fini le HTTP 500)', r.data?.success === true, r.data?.error ?? `HTTP ${r.status}`);
  check('montants convertis en nombres', r.data?.operator?.minAmount === 150 && r.data?.operator?.maxAmount === 450000, `min=${r.data?.operator?.minAmount} max=${r.data?.operator?.maxAmount}`);
  check('logo remplacé dans la même mise à jour', r.data?.operator?.logo === LOGO_2);

  // Création avec chaînes également (opérateur distinct).
  r = await api('POST', '/api/operators', admin, {
    name: 'Logo Test Op 2', displayName: 'Opérateur Logo Test 2',
    ussdPattern: '*145*1*{montant}*{numero}*2#', recipientNumber: '90000000',
    color: '#3366CC', minAmount: '200', maxAmount: '460000',
    isActive: true,
  });
  check('création avec montants chaînes OK', r.data?.success === true && r.data?.operator?.minAmount === 200, r.data?.error ?? `HTTP ${r.status}`);
  const opId2 = r.data?.operator?.id;

  // Nettoyage des opérateurs de test.
  r = await api('DELETE', `/api/operators?id=${opId}`, admin);
  check('opérateur de test supprimé (DELETE intact)', r.data?.success === true, r.data?.error ?? '');
  r = await api('DELETE', `/api/operators?id=${opId2}`, admin);
  check('2e opérateur de test supprimé', r.data?.success === true, r.data?.error ?? '');

  console.log(failures === 0 ? '\n TOUS LES TESTS PASSENT' : `\n ${failures} échec(s)`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
