// ---------------------------------------------------------------------------
// ÉVOLUTION-001 — intégration Chariow (vérifiée sur la documentation
// officielle https://chariow.dev —_GUIDE et RÉFÉRENCE API consultés).
//
// Faits vérifiés qui cadrent l'intégration :
//   · Base URL      : https://api.chariow.com/v1
//   · Auth          : « Authorization: Bearer sk_… » (clé de boutique)
//   · Paiement      : POST /v1/checkout — crée une vente pour un PRODUIT
//                     (product_id + client) ; le montant vient du PRIX du
//                     produit ou d'une PRICE VARIANT — il n'existe PAS de
//                     montant libre. Les dépôts se font donc par PALIERS
//                     prédéfinis (variantes configurées par l'admin).
//   · Suivi         : GET /v1/sales/{id} — statut awaiting_payment |
//                     completed | failed | abandoned (+ payment.status).
//   · Confirmation  : webhooks « Pulses » — POST signé HMAC-SHA256
//                     (en-tête x-chariow-signature = "sha256=<hex>", corps
//                     brut), secret par Pulse (whsec_…), clé d'idempotence
//                     x-pulse-delivery-id. 5 tentatives puis Pulse désactivé.
//   · Limites       : AUCUNE API de reversement (payout) documentée ; PAS de
//                     mode test/sandbox public. → Les retraits laveur/station
//                     restent traités manuellement par l'admin (process
//                     inchangé), et la validation de chaque paiement passe
//                     par le webhook signé + le sondage de statut.
// ---------------------------------------------------------------------------

import { db } from '@/lib/db';
import {
  SETTING_KEYS,
  readSettingValues,
  getBaseUrlFromRequest,
} from '@/lib/payment-settings';

const CHAROW_API_BASE = 'https://api.chariow.com/v1';

export interface ChariowVariant {
  amount: number;
  variantId: string;
  label?: string;
}

export interface ChariowConfig {
  apiKey: string;
  pulseSecret: string;
  productId: string;
  variants: ChariowVariant[];
}

export async function getChariowConfig(): Promise<ChariowConfig | null> {
  const values = await readSettingValues([
    SETTING_KEYS.chariowApiKey,
    SETTING_KEYS.chariowPulseSecret,
    SETTING_KEYS.chariowProductId,
    SETTING_KEYS.chariowVariants,
  ]);
  const apiKey = values[SETTING_KEYS.chariowApiKey] || '';
  const productId = values[SETTING_KEYS.chariowProductId] || '';
  if (!apiKey || !productId) return null;

  let variants: ChariowVariant[] = [];
  try {
    const raw = values[SETTING_KEYS.chariowVariants];
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        variants = parsed
          .filter((v: unknown) => {
            const e = v as { amount?: unknown; variantId?: unknown };
            return Number.isFinite(Number(e?.amount)) && typeof e?.variantId === 'string' && e.variantId;
          })
          .map((v: { amount: number; variantId: string; label?: string }) => ({
            amount: Math.round(Number(v.amount)),
            variantId: v.variantId,
            label: v.label,
          }));
      }
    }
  } catch {
    variants = [];
  }

  return {
    apiKey,
    pulseSecret: values[SETTING_KEYS.chariowPulseSecret] || '',
    productId,
    variants,
  };
}

export interface ChariowCheckoutResult {
  checkoutUrl: string;
  saleId: string;
}

/**
 * Initie un checkout Chariow pour une variante de prix (palier de dépôt).
 * cf. POST /v1/checkout — redirectUrl ramène le client dans l'app (même
 * origine que sa session, cf. BUG-004).
 */
export async function initiateChariowCheckout(params: {
  apiKey: string;
  productId: string;
  variantId?: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string; // format national 8 chiffres
  baseUrl: string;
  customMetadata: Record<string, string>;
}): Promise<ChariowCheckoutResult> {
  const res = await fetch(`${CHAROW_API_BASE}/checkout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify({
      product_id: params.productId,
      ...(params.variantId ? { price_variant_id: params.variantId } : {}),
      email: params.email,
      first_name: params.firstName,
      last_name: params.lastName,
      phone: { number: params.phone, country_code: '+228' },
      payment_currency: 'XOF',
      redirect_url: `${params.baseUrl}/?chariow=return`,
      custom_metadata: params.customMetadata,
    }),
  });

  const data = (await res.json().catch(() => null)) as any;
  if (!res.ok || !data) {
    const message =
      data?.message ||
      (Array.isArray(data?.errors) && data.errors[0]) ||
      `Chariow a refusé la requête (HTTP ${res.status})`;
    throw new Error(`Chariow: ${message}`);
  }

  const step = data?.data?.step ?? data?.step;
  const checkoutUrl = data?.data?.payment?.checkout_url ?? data?.payment?.checkout_url;
  const saleId = data?.data?.purchase?.id ?? data?.purchase?.id;

  if (step === 'already_purchased') {
    throw new Error('Chariow: ce dépôt a déjà été réglé (already_purchased).');
  }
  if (step === 'completed' || !checkoutUrl || !saleId) {
    throw new Error('Chariow: réponse inattendue du checkout (étape ' + String(step) + ').');
  }
  return { checkoutUrl, saleId };
}

export interface ChariowSaleStatus {
  saleStatus: string; // initiated | awaiting_payment | completed | failed | abandoned | settled
  paymentStatus: string | null; // initiated | pending | cancelled | failed | success
  amountValue: number | null;
}

/** Sondage du statut d'une vente — GET /v1/sales/{id}. */
export async function getChariowSale(apiKey: string, saleId: string): Promise<ChariowSaleStatus> {
  const res = await fetch(`${CHAROW_API_BASE}/sales/${encodeURIComponent(saleId)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const data = (await res.json().catch(() => null)) as any;
  if (!res.ok || !data) {
    throw new Error(`Chariow: vente introuvable (HTTP ${res.status})`);
  }
  const sale = data?.data ?? data;
  return {
    saleStatus: String(sale?.status ?? 'unknown'),
    paymentStatus: sale?.payment?.status ? String(sale.payment.status) : null,
    amountValue:
      Number(sale?.amount?.value) >= 0 ? Number(sale.amount.value) : null,
  };
}

// ---------------------------------------------------------------------------
// Pulses (webhooks) — vérification de signature.
//   signature = "sha256=" + hex(hmac_sha256(corps brut, secret whsec_…))
//   comparaison en temps constant ; le corps doit être lu AVANT tout parsing
//   JSON (jamais de re-sérialisation).
// ---------------------------------------------------------------------------
import { createHmac, timingSafeEqual } from 'crypto';

export function verifyPulseSignature(
  rawBody: string,
  signatureHeader: string | null,
  pulseSecret: string
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=') || !pulseSecret) {
    return false;
  }
  const expected = createHmac('sha256', pulseSecret).update(rawBody, 'utf8').digest('hex');
  const given = signatureHeader.slice('sha256='.length).toLowerCase();
  if (given.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}
