import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getChariowConfig, verifyPulseSignature } from '@/lib/chariow';
import { processDeposit } from '@/lib/wallet-actions';

export const dynamic = 'force-dynamic';

// POST /api/payment/chariow/webhook — confirmation serveur « Pulse »
// (ÉVOLUTION-001 : « Gérer les confirmations de paiement par notifications
// serveur »).
//
// Sécurité et idempotence :
//   · signature HMAC-SHA256 du corps BRUT vérifiée en temps constant
//     (en-tête x-chariow-signature) — requête non signée → 401 ;
//   · la vente est rapprochée de la transaction de dépôt via
//     custom_metadata.walletTransactionId (jamais depuis les montants seuls) ;
//   · le crédit passe par processDeposit, dont le flip conditionnel
//     (PENDING → COMPLETED) rend TOUT rejeu inopérant (anti double-crédit),
//     y compris les rejeux Chariow (x-pulse-delivery-id) ;
//   · la réponse est 200 RAPIDE (le traitement est court) — Chariow désactive
//     un Pulse après 5 échecs.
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
  const txId: string | undefined = payload?.sale?.custom_metadata?.walletTransactionId;
  if (!saleId || !txId) {
    return NextResponse.json({ success: true, ignored: true });
  }

  const tx = await db.walletTransaction.findUnique({ where: { id: txId } });
  if (!tx || tx.provider !== 'CHARIOW') {
    return NextResponse.json({ success: true, ignored: true });
  }

  // Rapprochement : la vente annoncée doit être celle ouverte pour CE dépôt.
  if (tx.providerSaleId && tx.providerSaleId !== saleId) {
    console.warn('[Chariow webhook] saleId non rapproché', { saleId, txId });
    return NextResponse.json({ success: true, ignored: true });
  }
  if (!tx.providerSaleId) {
    await db.walletTransaction.update({ where: { id: tx.id }, data: { providerSaleId: saleId } });
  }

  const outcome = await processDeposit(tx.id, 'validate');
  return NextResponse.json({ success: outcome.ok, code: outcome.code });
}
