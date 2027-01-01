import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getChariowConfig, verifyPulseSignature, getChariowSale, matchDepositForSale } from '@/lib/chariow';
import { processDeposit } from '@/lib/wallet-actions';

export const dynamic = 'force-dynamic';

// POST /api/payment/chariow/webhook — confirmation serveur « Pulse »
// (EVOL-007 — flux « Prix libre » : le client paie sur la page produit
// publique Chariow ; CE webhook est la SEULE preuve de paiement officielle,
// jamais le retour du navigateur).
//
// Sécurité et idempotence (guide officiel « Pulse Security ») :
//   · signature HMAC-SHA256 du corps BRUT vérifiée en temps constant
//     (en-tête x-chariow-signature, secret whsec_… du Pulse) — requête non
//     signée → 401 ;
//   · les PULSES DE TEST (ids préfixés « test_ ») ne créditent jamais ;
//   · rapprochement : custom_metadata.walletTransactionId (dépôts créés via
//     l'API checkout — ancien flux) PUIS téléphone de l'acheteur (flux
//     Prix libre : comptes SOCLINE phone-first, paiement Mobile Money avec
//     le même numéro). Le crédit porte le montant RÉELLEMENT PAYÉ ;
//   · double contrôle serveur : GET /v1/sales/{id} re-vérifie statut et
//     montant de la vente (défense en profondeur) — une contradiction
//     (statut non réussi / montant différent) bloque le crédit ;
//   · le crédit passe par processDeposit, dont le flip conditionnel
//     (PENDING → COMPLETED) rend TOUT rejeu inopérant (anti double-crédit),
//     y compris les rejeux Chariow (x-pulse-delivery-id) ;
//   · la réponse est 200 RAPIDE — Chariow désactive un Pulse après 5 échecs.
//   · sans rapprochement : 200 « ignoré » — le dépôt reste PENDING et
//     l'admin peut le valider manuellement (« Demandes de recharge »).
export async function POST(request: NextRequest) {
  const rawBody = await request.text();

  const signature = request.headers.get('x-chariow-signature');
  const event = request.headers.get('x-pulse-event');
  const deliveryId = request.headers.get('x-pulse-delivery-id');

  const config = await getChariowConfig();
  if (!config?.pulseSecret) {
    // Non configuré : 503 pour que Chariow retente après configuration.
    return NextResponse.json({ error: 'Webhook non configuré' }, { status: 503 });
  }
  if (!verifyPulseSignature(rawBody, signature, config.pulseSecret)) {
    console.warn('[Chariow webhook] signature invalide (delivery ' + deliveryId + ')');
    return NextResponse.json({ error: 'Signature invalide' }, { status: 401 });
  }

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Corps illisible' }, { status: 400 });
  }

  // Traçons la livraison (observabilité) sans bloquer le traitement.
  try {
    await db.setting.upsert({
      where: { key: 'chariow_last_pulse' },
      update: { value: JSON.stringify({ deliveryId, event, at: new Date().toISOString() }) },
      create: {
        key: 'chariow_last_pulse',
        value: JSON.stringify({ deliveryId, event, at: new Date().toISOString() }),
        description: 'Dernier Pulse Chariow reçu (traçabilité webhook)',
      },
    });
  } catch { /* best-effort */ }

  if (event !== 'successful.sale' && payload?.event !== 'successful.sale') {
    // abandoned.sale / failed.sale : la transaction reste PENDING → le client
    // voit « en attente » ; l'admin peut la rejeter. Rien à créditer.
    return NextResponse.json({ success: true, ignored: true });
  }

  const saleId: string | undefined = payload?.sale?.id;
  if (!saleId) {
    return NextResponse.json({ success: true, ignored: true });
  }
  // Pulses de test du tableau de bord Chariow : ids préfixés « test_ » —
  // un test ne doit JAMAIS créditer d'argent réel.
  if (saleId.startsWith('test_')) {
    console.warn('[Chariow webhook] pulse de test ignoré (delivery ' + deliveryId + ')');
    return NextResponse.json({ success: true, ignored: true, test: true });
  }

  // Montant réellement payé — fait foi pour le crédit (Prix libre : le
  // montant saisi sur Chariow peut différer de l'intention enregistrée).
  const paidAmount = Math.round(Number(payload?.sale?.amount?.value));
  if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
    return NextResponse.json({ success: true, ignored: true });
  }

  // Double contrôle serveur (EVOL-007 §4 : « vérification serveur auprès de
  // Chariow ») — best-effort : en cas d'indisponibilité réseau, la signature
  // Pulse valide reste la preuve d'authenticité ; en cas de CONTRADICTION
  // (statut non réussi ou montant différent), le crédit est bloqué.
  try {
    const sale = await getChariowSale(config.apiKey, saleId);
    const saleSucceeded = sale.saleStatus === 'completed' || sale.paymentStatus === 'success';
    if (!saleSucceeded) {
      console.warn('[Chariow webhook] vente non confirmée côté Chariow — crédit bloqué', {
        saleId,
        saleStatus: sale.saleStatus,
        paymentStatus: sale.paymentStatus,
      });
      return NextResponse.json({ success: true, ignored: true, unconfirmed: true });
    }
    if (sale.amountValue != null && Math.round(sale.amountValue) !== paidAmount) {
      console.warn('[Chariow webhook] montant contredit par la vérification serveur — crédit bloqué', {
        saleId,
        webhook: paidAmount,
        server: sale.amountValue,
      });
      return NextResponse.json({ success: true, ignored: true, amountMismatch: true });
    }
  } catch (verifyError) {
    // Vérification serveur indisponible (réseau/5xx) : la signature HMAC
    // valide du Pulse reste la confirmation officielle — on poursuit.
    console.warn('[Chariow webhook] double contrôle indisponible :', verifyError);
  }

  // Rapprochement dépôt ↔ vente (métadonnées exactes, puis téléphone).
  const match = await matchDepositForSale({
    saleId,
    amount: paidAmount,
    walletTransactionId: payload?.sale?.custom_metadata?.walletTransactionId ?? null,
    customerPhone: String(payload?.customer?.phone ?? ''),
  });
  if (!match) {
    console.warn('[Chariow webhook] vente non rapprochée à un dépôt — aucun crédit', {
      saleId,
      deliveryId,
    });
    return NextResponse.json({ success: true, ignored: true, unmatched: true });
  }

  const tx = await db.walletTransaction.findUnique({ where: { id: match.transactionId } });
  if (!tx || tx.provider !== 'CHARIOW') {
    return NextResponse.json({ success: true, ignored: true });
  }

  // Trace la vente sur le dépôt (première fois) et aligne le montant du
  // dépôt sur le montant RÉELLEMENT PAYÉ (Prix libre) avant le crédit.
  if (tx.providerSaleId && tx.providerSaleId !== saleId) {
    console.warn('[Chariow webhook] saleId non rapproché', { saleId, txId: tx.id });
    return NextResponse.json({ success: true, ignored: true });
  }
  if (tx.providerSaleId !== saleId || Math.round(tx.amount) !== match.amountToCredit) {
    await db.walletTransaction.update({
      where: { id: tx.id, status: 'PENDING' },
      data: {
        providerSaleId: saleId,
        externalRef: tx.externalRef?.startsWith('CHR-') ? tx.externalRef : saleId,
        ...(Math.round(tx.amount) !== match.amountToCredit
          ? {
              amount: match.amountToCredit,
              description: `Rechargement Chariow (Prix libre) — ${match.amountToCredit.toLocaleString('fr-FR')} XOF payés — vente ${saleId}`,
            }
          : {}),
      },
    });
  }

  const outcome = await processDeposit(tx.id, 'validate');
  return NextResponse.json({ success: outcome.ok, code: outcome.code });
}
