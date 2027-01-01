// ---------------------------------------------------------------------------
// Socline — Réglages du système de paiement (table `settings`, clé/valeur)
//
// L'administrateur choisit depuis le panneau admin quel système de paiement
// est affiché aux clients :
//   - MIXX_USSD : paiement via le composeur USSD (Mixx by Yas / Flooz),
//     validation manuelle par l'admin dans « Demandes de recharge ».
//   - PAYDUNYA  : paiement en ligne via la page de checkout PayDunya
//     (T-Money, Moov Money, Wave…), validation AUTOMATIQUE.
//
// Les clés PayDunya sont stockées en base (visibles/masquées uniquement par
// l'admin). Aucune clé ne quitte le backend : l'endpoint public ne renvoie
// jamais les secrets.
// ---------------------------------------------------------------------------

import { db } from '@/lib/db';

export type PaymentProvider = 'MIXX_USSD' | 'PAYDUNYA' | 'CHARIOW';
export type PaydunyaMode = 'test' | 'live';

export interface PaydunyaCredentials {
  mode: PaydunyaMode;
  masterKey: string;
  privateKey: string;
  token: string;
  storeName: string;
}

export interface PaymentConfig {
  /** Fournisseur principal (premier activé) — compatibilité ascendante. */
  provider: PaymentProvider;
  paydunya: PaydunyaCredentials;
  paydunyaConfigured: boolean;
  // EVOL-007 — Chariow configuré (clé API + produit) ?
  chariowConfigured: boolean;
  // BUG-014 — TOUS les fournisseurs ACTIVÉS par l'admin (multi-activation),
  // avec leur état de configuration. Le client choisit librement parmi les
  // disponibles ; tout nouveau fournisseur activé apparaît automatiquement.
  providers: EnabledProviderInfo[];
}

export interface EnabledProviderInfo {
  id: PaymentProvider;
  name: string;
  /** true = entièrement configuré (visible et utilisable côté client). */
  configured: boolean;
}

/** Libellés d'affichage des fournisseurs (interface client + admin). */
export const PROVIDER_LABELS: Record<PaymentProvider, string> = {
  MIXX_USSD: 'Mobile Money (code USSD)',
  PAYDUNYA: 'PayDunya (paiement en ligne)',
  CHARIOW: 'Chariow (paiement en ligne)',
};

// Clés de la table settings
export const SETTING_KEYS = {
  provider: 'payment_provider',
  // BUG-014 — liste des fournisseurs ACTIVÉS (JSON ["MIXX_USSD","PAYDUNYA",…]).
  providersEnabled: 'payment_providers_enabled',
  paydunyaMode: 'paydunya_mode',
  paydunyaMasterKey: 'paydunya_master_key',
  paydunyaPrivateKey: 'paydunya_private_key',
  paydunyaToken: 'paydunya_token',
  paydunyaStoreName: 'paydunya_store_name',
  // ÉVOLUTION-001 — Chariow (checkout produit + webhook signé « Pulse »)
  // EVOL-007 — Chariow « Prix libre » : configuration MINIMALE vérifiée sur
  // la doc officielle (chariow.dev + OpenAPI) :
  //   · l'API checkout (POST /v1/checkout) N'EXPOSE AUCUN champ montant et
  //     REJETTE les produits « Prix libre » (422 Pay-what-you-want not
  //     supported) → le client paie sur la PAGE PRODUIT publique Chariow,
  //     où il saisit lui-même son montant ;
  //   · la confirmation officielle = webhook « Pulse » signé HMAC-SHA256
  //     (secret whsec_… par Pulse) + vérification serveur GET /v1/sales/{id}
  //     (clé API sk_…).
  chariowApiKey: 'chariow_api_key',
  chariowPulseSecret: 'chariow_pulse_secret',
  chariowProductUrl: 'chariow_product_url', // page produit publique (Prix libre)
  chariowMinDeposit: 'chariow_min_deposit', // limite basse du montant libre (XOF)
  chariowMaxDeposit: 'chariow_max_deposit', // limite haute du montant libre (XOF)
} as const;

// Limites par défaut du montant libre Chariow (XOF) — l'admin peut les
// ajuster dans le panneau de configuration.
export const CHAROW_DEFAULT_MIN_DEPOSIT = 500;
export const CHAROW_DEFAULT_MAX_DEPOSIT = 500000;

// Lire une setting (retourne null si absente)
async function readSetting(key: string): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { key } });
  return row?.value ?? null;
}

// Lire PLUSIEURS settings en une passe (ÉVOLUTION-001 — config Chariow).
export async function readSettingValues(
  keys: readonly string[]
): Promise<Record<string, string | null>> {
  const rows = await db.setting.findMany({ where: { key: { in: keys as string[] } } });
  const out: Record<string, string | null> = {};
  for (const k of keys) out[k] = null;
  for (const row of rows) out[row.key] = row.value;
  return out;
}

// BUG-004 : origine dérivée de la requête (retour de paiement sur la MÊME
// origine que la session du client). Défini ici car il est partagé par
// PayDunya et Chariow.
export function getBaseUrlFromRequest(request: Request): string {
  try {
    const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
    const host =
      request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
      request.headers.get('host')?.trim();
    if (host && /^[\w.-]+(:\d+)?$/.test(host)) {
      return `${proto || 'http'}://${host}`;
    }
  } catch {
    // ignore — repli ci-dessous
  }
  return process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, '') || 'https://socline.oquitogo.com';
}

// Écrire une setting (upsert) — description conservée à la création
export async function writeSetting(
  key: string,
  value: string,
  description?: string
): Promise<void> {
  await db.setting.upsert({
    where: { key },
    update: { value },
    create: { key, value, description: description ?? null },
  });
}

// ---------------------------------------------------------------------------
// Lecture de la configuration complète (backend uniquement)
// ---------------------------------------------------------------------------
const ALL_PROVIDERS: PaymentProvider[] = ['MIXX_USSD', 'PAYDUNYA', 'CHARIOW'];

export async function getPaymentConfig(): Promise<PaymentConfig> {
  const [provider, providersEnabledRaw, mode, masterKey, privateKey, token, storeName] =
    await Promise.all([
      readSetting(SETTING_KEYS.provider),
      readSetting(SETTING_KEYS.providersEnabled),
      readSetting(SETTING_KEYS.paydunyaMode),
      readSetting(SETTING_KEYS.paydunyaMasterKey),
      readSetting(SETTING_KEYS.paydunyaPrivateKey),
      readSetting(SETTING_KEYS.paydunyaToken),
      readSetting(SETTING_KEYS.paydunyaStoreName),
    ]);
  const chariowValues = await readSettingValues([
    SETTING_KEYS.chariowApiKey,
    SETTING_KEYS.chariowPulseSecret,
    SETTING_KEYS.chariowProductUrl,
  ]);
  // EVOL-007 — Chariow est « configuré » quand les 3 paramètres réellement
  // nécessaires sont présents : clé API (vérification serveur des ventes),
  // secret Pulse (signature du webhook) et URL publique du produit Prix
  // libre (redirection du client).
  const chariowConfigured = Boolean(
    chariowValues[SETTING_KEYS.chariowApiKey] &&
      chariowValues[SETTING_KEYS.chariowPulseSecret] &&
      chariowValues[SETTING_KEYS.chariowProductUrl]
  );

  const paydunya: PaydunyaCredentials = {
    mode: mode === 'live' ? 'live' : 'test',
    masterKey: masterKey ?? '',
    privateKey: privateKey ?? '',
    token: token ?? '',
    storeName: storeName || 'Socline',
  };

  const paydunyaConfigured =
    Boolean(paydunya.masterKey) &&
    Boolean(paydunya.privateKey) &&
    Boolean(paydunya.token);

  // ---------------------------------------------------------------------
  // BUG-014 — fournisseurs ACTIVÉS : liste multi (payment_providers_enabled).
  // Compatibilité ascendante : sans liste, l'unique fournisseur historique
  // (`payment_provider`) reste actif. Rien n'est codé en dur : tout
  // fournisseur activé par l'admin apparaît automatiquement côté client.
  // ---------------------------------------------------------------------
  let enabledIds: PaymentProvider[] = [];
  try {
    const parsed = providersEnabledRaw ? JSON.parse(providersEnabledRaw) : null;
    if (Array.isArray(parsed)) {
      enabledIds = parsed.filter(
        (p): p is PaymentProvider => typeof p === 'string' && (ALL_PROVIDERS as string[]).includes(p)
      );
    }
  } catch { /* JSON illisible → repli */ }
  if (enabledIds.length === 0) {
    const legacy: PaymentProvider =
      provider === 'PAYDUNYA' ? 'PAYDUNYA' : provider === 'CHARIOW' ? 'CHARIOW' : 'MIXX_USSD';
    enabledIds = [legacy];
  }

  const configuredById: Record<PaymentProvider, boolean> = {
    MIXX_USSD: true, // USSD : opérateurs Mobile Money gérés dans l'admin
    PAYDUNYA: paydunyaConfigured,
    CHARIOW: chariowConfigured,
  };
  const providers: EnabledProviderInfo[] = enabledIds.map((id) => ({
    id,
    name: PROVIDER_LABELS[id],
    configured: configuredById[id],
  }));

  return {
    provider: enabledIds[0] ?? 'MIXX_USSD',
    paydunya,
    paydunyaConfigured,
    chariowConfigured,
    providers,
  };
}

// ---------------------------------------------------------------------------
// Écriture de la configuration (admin)
// ---------------------------------------------------------------------------
export async function setPaymentConfig(input: {
  provider?: PaymentProvider;
  /** BUG-014 — activation MULTIPLE : liste des fournisseurs à afficher. */
  providers?: string[];
  paydunya?: Partial<PaydunyaCredentials>;
  chariow?: {
    apiKey?: string;
    pulseSecret?: string;
    productUrl?: string;
    minDeposit?: number;
    maxDeposit?: number;
  };
}): Promise<void> {
  // BUG-014 — liste multi-fournisseurs : validée, dédupliquée, ordre conservé.
  if (Array.isArray(input.providers)) {
    const valid = input.providers.filter(
      (p): p is PaymentProvider => typeof p === 'string' && (ALL_PROVIDERS as string[]).includes(p)
    );
    const unique = [...new Set(valid)];
    if (unique.length > 0) {
      await writeSetting(
        SETTING_KEYS.providersEnabled,
        JSON.stringify(unique),
        'Moyens de paiement activés pour les clients — JSON ["MIXX_USSD","PAYDUNYA","CHARIOW"]'
      );
      // Compatibilité ascendante : le fournisseur « principal » reste le
      // premier de la liste (d'anciennes lectures l'utilisent encore).
      await writeSetting(
        SETTING_KEYS.provider,
        unique[0],
        'Système de paiement principal (premier activé)'
      );
    }
  }
  if (input.provider && !Array.isArray(input.providers)) {
    await writeSetting(
      SETTING_KEYS.provider,
      input.provider,
      'Système de paiement affiché aux clients (MIXX_USSD | PAYDUNYA | CHARIOW)'
    );
  }

  // EVOL-007 — configuration Chariow « Prix libre » : seuls les paramètres
  // réellement nécessaires (clés masquées : on n'écrase que si une valeur
  // réelle non vide est envoyée).
  const c = input.chariow;
  if (c) {
    if (typeof c.apiKey === 'string' && c.apiKey.trim() && !c.apiKey.includes('••••')) {
      await writeSetting(SETTING_KEYS.chariowApiKey, c.apiKey.trim(), 'Clé API Chariow (sk_…)');
    }
    if (typeof c.pulseSecret === 'string' && c.pulseSecret.trim() && !c.pulseSecret.includes('••••')) {
      await writeSetting(SETTING_KEYS.chariowPulseSecret, c.pulseSecret.trim(), 'Secret de signature du webhook Chariow (whsec_…)');
    }
    if (typeof c.productUrl === 'string') {
      await writeSetting(SETTING_KEYS.chariowProductUrl, c.productUrl.trim(), 'URL publique du produit Chariow « Rechargement » (Prix libre)');
    }
    if (Number.isFinite(Number(c.minDeposit)) && Number(c.minDeposit) > 0) {
      await writeSetting(SETTING_KEYS.chariowMinDeposit, String(Math.round(Number(c.minDeposit))), 'Montant minimal de recharge Chariow (XOF)');
    }
    if (Number.isFinite(Number(c.maxDeposit)) && Number(c.maxDeposit) > 0) {
      await writeSetting(SETTING_KEYS.chariowMaxDeposit, String(Math.round(Number(c.maxDeposit))), 'Montant maximal de recharge Chariow (XOF)');
    }
  }

  const p = input.paydunya;
  if (!p) return;

  if (p.mode) {
    await writeSetting(
      SETTING_KEYS.paydunyaMode,
      p.mode === 'live' ? 'live' : 'test',
      'Mode PayDunya (test | live)'
    );
  }
  if (typeof p.masterKey === 'string') {
    await writeSetting(SETTING_KEYS.paydunyaMasterKey, p.masterKey, 'Clé maître PayDunya');
  }
  if (typeof p.privateKey === 'string') {
    await writeSetting(SETTING_KEYS.paydunyaPrivateKey, p.privateKey, 'Clé privée PayDunya');
  }
  if (typeof p.token === 'string') {
    await writeSetting(SETTING_KEYS.paydunyaToken, p.token, 'Token PayDunya');
  }
  if (typeof p.storeName === 'string' && p.storeName.trim()) {
    await writeSetting(SETTING_KEYS.paydunyaStoreName, p.storeName.trim(), 'Nom de boutique PayDunya');
  }
}

// Masquer une clé pour l'affichage admin (garde le préfixe + 4 derniers)
export function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 6)}••••••••${value.slice(-4)}`;
}
