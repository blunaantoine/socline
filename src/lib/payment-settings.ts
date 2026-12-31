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
  provider: PaymentProvider;
  paydunya: PaydunyaCredentials;
  paydunyaConfigured: boolean;
  // ÉVOLUTION-001 — Chariow configuré (clé API + produit) ?
  chariowConfigured: boolean;
}

// Clés de la table settings
export const SETTING_KEYS = {
  provider: 'payment_provider',
  paydunyaMode: 'paydunya_mode',
  paydunyaMasterKey: 'paydunya_master_key',
  paydunyaPrivateKey: 'paydunya_private_key',
  paydunyaToken: 'paydunya_token',
  paydunyaStoreName: 'paydunya_store_name',
  // ÉVOLUTION-001 — Chariow (checkout produit + webhook signé « Pulse »)
  chariowApiKey: 'chariow_api_key',
  chariowPulseSecret: 'chariow_pulse_secret',
  chariowProductId: 'chariow_product_id',
  chariowVariants: 'chariow_variants', // JSON [{amount, variantId, label?}]
} as const;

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
export async function getPaymentConfig(): Promise<PaymentConfig> {
  const [provider, mode, masterKey, privateKey, token, storeName] =
    await Promise.all([
      readSetting(SETTING_KEYS.provider),
      readSetting(SETTING_KEYS.paydunyaMode),
      readSetting(SETTING_KEYS.paydunyaMasterKey),
      readSetting(SETTING_KEYS.paydunyaPrivateKey),
      readSetting(SETTING_KEYS.paydunyaToken),
      readSetting(SETTING_KEYS.paydunyaStoreName),
    ]);
  const chariowValues = await readSettingValues([
    SETTING_KEYS.chariowApiKey,
    SETTING_KEYS.chariowProductId,
  ]);
  const chariowConfigured = Boolean(
    chariowValues[SETTING_KEYS.chariowApiKey] && chariowValues[SETTING_KEYS.chariowProductId]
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

  return {
    provider:
      provider === 'PAYDUNYA'
        ? 'PAYDUNYA'
        : provider === 'CHARIOW'
          ? 'CHARIOW'
          : 'MIXX_USSD',
    paydunya,
    paydunyaConfigured,
    chariowConfigured,
  };
}

// ---------------------------------------------------------------------------
// Écriture de la configuration (admin)
// ---------------------------------------------------------------------------
export async function setPaymentConfig(input: {
  provider?: PaymentProvider;
  paydunya?: Partial<PaydunyaCredentials>;
  chariow?: {
    apiKey?: string;
    pulseSecret?: string;
    productId?: string;
    variants?: unknown; // [{amount, variantId, label?}] — sérialisé en JSON
  };
}): Promise<void> {
  if (input.provider) {
    await writeSetting(
      SETTING_KEYS.provider,
      input.provider,
      'Système de paiement affiché aux clients (MIXX_USSD | PAYDUNYA)'
    );
  }

  // ÉVOLUTION-001 — configuration Chariow (clés masquées : on n'écrase que
  // si une valeur réelle non vide est envoyée).
  const c = input.chariow;
  if (c) {
    if (typeof c.apiKey === 'string' && c.apiKey.trim() && !c.apiKey.includes('••••')) {
      await writeSetting(SETTING_KEYS.chariowApiKey, c.apiKey.trim(), 'Clé API Chariow (sk_…)');
    }
    if (typeof c.pulseSecret === 'string' && c.pulseSecret.trim() && !c.pulseSecret.includes('••••')) {
      await writeSetting(SETTING_KEYS.chariowPulseSecret, c.pulseSecret.trim(), 'Secret de signature du webhook Chariow (whsec_…)');
    }
    if (typeof c.productId === 'string' && c.productId.trim()) {
      await writeSetting(SETTING_KEYS.chariowProductId, c.productId.trim(), 'Identifiant du produit dépôt Chariow');
    }
    if (Array.isArray(c.variants)) {
      const clean = c.variants
        .filter((v): v is { amount: number; variantId: string; label?: string } =>
          v && Number.isFinite(Number((v as any).amount)) && typeof (v as any).variantId === 'string')
        .map((v) => ({
          amount: Math.round(Number(v.amount)),
          variantId: String(v.variantId),
          ...(typeof v.label === 'string' ? { label: v.label } : {}),
        }));
      await writeSetting(SETTING_KEYS.chariowVariants, JSON.stringify(clean), 'Paliers de dépôt Chariow (price variants) — JSON');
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
