// ---------------------------------------------------------------------------
// EVOL-007 — intégration Chariow « Prix libre » (faits vérifiés sur la
// documentation officielle : chariow.dev — guides Checkout / Pulses / Pulse
// Security — et spécification OpenAPI complète).
//
//   · Base URL      : https://api.chariow.com/v1
//   · Auth          : « Authorization: Bearer sk_… » (clé de boutique)
//   · MONTANT LIBRE : POST /v1/checkout N'EXPOSE AUCUN champ montant et
//                     REJETTE les produits « Prix libre » (422 « Pay-what-
//                     you-want not supported »). Vérifié sur la spec
//                     OpenAPI (CheckoutRequest : product_id, price_variant_
//                     id, email, prénom, nom, téléphone… — pas de amount).
//                     → Le client paie sur la PAGE PRODUIT PUBLIQUE Chariow
//                       (boutique), où il saisit lui-même son montant.
//   · Confirmation  : webhooks « Pulses » — POST signé HMAC-SHA256
//                     (en-tête x-chariow-signature = "sha256=<hex>", corps
//                     brut), secret par Pulse (whsec_…, obligatoire),
//                     clé d'idempotence x-pulse-delivery-id. Événement de
//                     succès : successful.sale (charge utile : sale.id,
//                     sale.amount.value, sale.custom_metadata, customer.
//                     phone…). Les PULSES DE TEST ont des ids préfixés
//                     « test_ » → jamais créditables.
//   · Vérification  : GET /v1/sales/{id} (statut + montant) — double
//                     contrôle serveur d'une vente annoncée par le webhook.
//   · Limites       : AUCUNE API de reversement (payout) documentée ; PAS de
//                     mode test/sandbox public. → Les retraits laveur/station
//                     restent traités manuellement par l'admin (process
//                     inchangé).
// ---------------------------------------------------------------------------

import { db } from '@/lib/db';
import {
  SETTING_KEYS,
  readSettingValues,
  CHAROW_DEFAULT_MIN_DEPOSIT,
  CHAROW_DEFAULT_MAX_DEPOSIT,
} from '@/lib/payment-settings';

const CHAROW_API_BASE = 'https://api.chariow.com/v1';

export interface ChariowConfig {
  /** Clé API de boutique (sk_…) — vérification serveur des ventes. */
  apiKey: string;
  /** Secret de signature du Pulse (whsec_…) — vérification du webhook. */
  pulseSecret: string;
  /** URL publique de la page produit « Rechargement » (Prix libre). */
  productUrl: string;
  /** Limites du montant libre choisi par le client (XOF). */
  minDeposit: number;
  maxDeposit: number;
}

export async function getChariowConfig(): Promise<ChariowConfig | null> {
  const values = await readSettingValues([
    SETTING_KEYS.chariowApiKey,
    SETTING_KEYS.chariowPulseSecret,
    SETTING_KEYS.chariowProductUrl,
    SETTING_KEYS.chariowMinDeposit,
    SETTING_KEYS.chariowMaxDeposit,
  ]);
  const apiKey = values[SETTING_KEYS.chariowApiKey] || '';
  const pulseSecret = values[SETTING_KEYS.chariowPulseSecret] || '';
  const productUrl = values[SETTING_KEYS.chariowProductUrl] || '';
  // Les 3 paramètres nécessaires (cf. EVOL-007) doivent être présents.
  if (!apiKey || !pulseSecret || !productUrl) return null;

  const min = Number(values[SETTING_KEYS.chariowMinDeposit]);
  const max = Number(values[SETTING_KEYS.chariowMaxDeposit]);
  const minDeposit =
    Number.isFinite(min) && min > 0 ? Math.round(min) : CHAROW_DEFAULT_MIN_DEPOSIT;
  const maxDeposit =
    Number.isFinite(max) && max > minDeposit ? Math.round(max) : CHAROW_DEFAULT_MAX_DEPOSIT;

  return { apiKey, pulseSecret, productUrl, minDeposit, maxDeposit };
}

export interface ChariowSaleStatus {
  saleStatus: string; // initiated | awaiting_payment | completed | failed | abandoned | settled
  paymentStatus: string | null; // initiated | pending | cancelled | failed | success
  amountValue: number | null;
}

/**
 * Vérification serveur d'une vente — GET /v1/sales/{id}. Utilisée comme
 * double contrôle d'un « successful.sale » reçu par le webhook (défense en
 * profondeur : la signature Pulse prouve déjà l'authenticité).
 */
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
    amountValue: Number(sale?.amount?.value) >= 0 ? Number(sale.amount.value) : null,
  };
}

/**
 * Normalise un numéro de téléphone pour le rapprochement webhook ↔ dépôt :
 * ne garde que les chiffres et compare les 8 derniers (numéro togolais).
 * « +228 90 12 34 56 », « 0022890123456 » et « 90123456 » sont équivalents.
 */
export function normalizePhoneForMatch(phone: unknown): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length > 8 ? digits.slice(-8) : digits;
}

// ---------------------------------------------------------------------------
// Pulses (webhooks) — vérification de signature.
//   signature = "sha256=" + hex(hmac_sha256(corps brut, secret whsec_…))
//   comparaison en temps constant ; le corps doit être lu AVANT tout parsing
//   JSON (jamais de re-sérialisation) — spécifié par le guide Pulse Security.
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

// ---------------------------------------------------------------------------
// Rapprochement d'une vente Chariow avec un dépôt SOCLINE en attente.
//
// Priorités (EVOL-007) :
//   1. custom_metadata.walletTransactionId — dépôt créé par l'API checkout
//      (ancien flux) : rapprochement EXACT par identifiant.
//   2. Téléphone du client acheteur (customer.phone du Pulse, au format
//      libre) : le portefeuille SOCLINE est identifié par le numéro de
//      téléphone (comptes phone-first) et le paiement Mobile Money se fait
//      avec ce même numéro → rapprochement par numéro normalisé (8 derniers
//      chiffres). Parmi les dépôts CHARIOW PENDING de ce client, on préfère
//      celui dont le montant correspond EXACTEMENT au montant payé (le plus
//      récent), sinon le plus ancien dans les 48 h. Le crédit porte TOUJOURS
//      le montant RÉELLEMENT PAYÉ (jamais le montant initialement saisi).
//   3. Aucun rapprochement → aucun crédit (200 ignoré) : le dépôt reste
//      PENDING et l'admin peut le valider manuellement dans « Demandes de
//      recharge » après vérification dans le tableau de bord Chariow.
// ---------------------------------------------------------------------------
export interface ChariowSaleToMatch {
  saleId: string;
  amount: number;
  walletTransactionId?: string | null;
  customerPhone: string;
}

export async function matchDepositForSale(
  sale: ChariowSaleToMatch
): Promise<{ transactionId: string; amountToCredit: number } | null> {
  // 1) Rapprochement exact par métadonnées (dépôts créés via l'API checkout).
  if (sale.walletTransactionId) {
    const tx = await db.walletTransaction.findUnique({
      where: { id: sale.walletTransactionId },
    });
    if (tx && tx.provider === 'CHARIOW') {
      return { transactionId: tx.id, amountToCredit: tx.amount };
    }
  }

  // 2) Rapprochement par téléphone du client acheteur.
  const normalized = normalizePhoneForMatch(sale.customerPhone);
  if (normalized.length !== 8) return null;

  const user = await db.user.findFirst({
    where: { phone: normalized, isActive: true },
    select: { id: true },
  });
  if (!user) return null;

  const wallet = await db.wallet.findUnique({ where: { userId: user.id } });
  if (!wallet) return null;

  // Dépôts PENDING des dernières 48 h — du PLUS RÉCENT au plus ancien :
  // l'intention de recharge du client est TOUJOURS la plus récente (créée
  // juste avant la redirection vers Chariow). Une ancienne intention
  // abandonnée ne doit JAMAIS capter le crédit d'un paiement récent.
  const pending = await db.walletTransaction.findMany({
    where: {
      walletId: wallet.id,
      type: 'DEPOSIT',
      provider: 'CHARIOW',
      status: 'PENDING',
      createdAt: { gte: new Date(Date.now() - 48 * 3_600_000) },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (pending.length === 0) return null;

  // 1) Montant EXACT (le plus récent des correspondants) — le client a payé
  //    le montant qu'il avait saisi : rapprochement certain.
  // 2) Sinon : le PLUS RÉCENT en attente (Prix libre — le montant payé peut
  //    différer de l'intention ; le crédit porte le montant réellement payé).
  const exact = pending.find((t) => Math.round(t.amount) === Math.round(sale.amount));
  const target = exact ?? pending[0];
  return { transactionId: target.id, amountToCredit: sale.amount };
}
