import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin } from '@/lib/auth';
import { processRefund } from '@/lib/refund-actions';
import { notify } from '@/lib/notify';

// GET /api/admin/refunds — demandes de remboursement (annulations de commande)
// Query: ?status=PENDING (défaut) | APPROVED | REJECTED | ALL
//
// RÈGLE MÉTIER 2026-12 : les remboursements ne sont crédités au client
// qu'après validation explicite d'un admin — cette liste est la file
// d'attente de ces validations.
export async function GET(request: NextRequest) {
  const { authorized, response } = await requireAdmin(request);
  if (!authorized) return response;

  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || 'PENDING';

    const refunds = await db.refundRequest.findMany({
      where: status === 'ALL' ? {} : { status },
      orderBy: { createdAt: 'desc' },
      include: {
        client: { select: { id: true, name: true, phone: true } },
        order: {
          select: {
            id: true,
            orderNumber: true,
            cancelReason: true,
            cancelledBy: true,
            refundAmount: true,
            cancellationFee: true,
            status: true,
          },
        },
      },
    });

    return NextResponse.json({ success: true, refunds });
  } catch (error) {
    console.error('Get refunds error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la récupération des remboursements' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/refunds — valider ou rejeter une demande de remboursement.
// Body: { refundId: string, action: 'approve' | 'reject', note?: string }
//
// APPROVE → crédit du portefeuille client (transaction REFUND COMPLETED,
//           anti-doublon) + Payment COMPLETED → REFUNDED.
// REJECT  → aucun mouvement d'argent, décision tracée (reviewedBy/reviewNote).
// Le client est notifié de la décision (in-app + best-effort temps réel).
export async function PATCH(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized || !auth.user) return auth.response;
  const adminId = auth.user.id;

  try {
    const body = await request.json();
    const { refundId, action, note } = body;

    if (!refundId || !action) {
      return NextResponse.json(
        { success: false, error: 'Paramètres manquants (refundId, action)' },
        { status: 400 }
      );
    }
    if (action !== 'approve' && action !== 'reject') {
      return NextResponse.json(
        { success: false, error: 'Action invalide (approve | reject)' },
        { status: 400 }
      );
    }

    const result = await processRefund(refundId, action, adminId, typeof note === 'string' ? note : undefined);

    if (!result.ok) {
      const status =
        result.code === 'NOT_FOUND' ? 404 : result.code === 'ALREADY_PROCESSED' ? 409 : 500;
      const message =
        result.code === 'NOT_FOUND'
          ? 'Demande de remboursement introuvable'
          : result.code === 'ALREADY_PROCESSED'
          ? 'Cette demande a déjà été traitée'
          : 'Erreur lors du traitement du remboursement';
      return NextResponse.json({ success: false, error: message, code: result.code }, { status });
    }

    const refund = result.refund!;
    // Notification du client — best-effort, jamais bloquante.
    try {
      const order = await db.order.findUnique({
        where: { id: refund.orderId },
        select: { orderNumber: true },
      });
      const amountLabel = `${Math.round(refund.amount).toLocaleString('fr-FR')} XOF`;
      if (action === 'approve') {
        await notify({
          userId: refund.clientId,
          title: 'Remboursement validé 💰',
          message: `Votre remboursement de ${amountLabel} a été validé et crédité sur votre portefeuille (commande ${order?.orderNumber ?? refund.orderId}).`,
          type: 'payment',
          data: { orderId: refund.orderId, refund: refund.amount },
        });
      } else {
        await notify({
          userId: refund.clientId,
          title: 'Demande de remboursement non validée ❌',
          message: `Votre demande de remboursement (${amountLabel}, commande ${order?.orderNumber ?? refund.orderId}) n'a pas été validée par SOCLINE. Contactez le support pour toute question.`,
          type: 'order',
          data: { orderId: refund.orderId, refundRejected: true },
        });
      }
    } catch (notifyError) {
      console.warn('[Refunds] notification de décision échouée :', notifyError);
    }

    return NextResponse.json({
      success: true,
      message:
        action === 'approve'
          ? 'Remboursement validé et crédité au portefeuille client'
          : 'Remboursement rejeté',
      refund,
    });
  } catch (error) {
    console.error('Process refund error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors du traitement du remboursement' },
      { status: 500 }
    );
  }
}
