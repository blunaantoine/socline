import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { computePartnerLevel, commissionForLevel } from '@/lib/washer-level';
import { notify } from '@/lib/notify';
import {
  applyCancellationFinancials,
  type CancellationFinancialsResult,
  type CancelActor,
} from '@/lib/order-cancellation';
import { getCommissionDeadlineHours } from '@/lib/commission';
import {
  applyCompletionCredits,
  stationCommissionFor,
  getStationCommissionPercent,
  type CompletionCreditResult,
} from '@/lib/provider-ledger';
import { emitRealtime } from '@/lib/realtime';
import { notifyOrderStatusChange } from '@/lib/order-notifications';

// GET /api/orders/[id] - Get single order
// NOTE: migrated to Next 16 async params (was sync params — pre-existing bug:
// params.id was undefined at runtime, making GET 500 and PATCH unusable).
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const order = await db.order.findUnique({
      where: { id },
      include: {
        client: { select: { id: true, name: true, phone: true } },
        washer: {
          include: {
            user: { select: { id: true, name: true, phone: true } },
          },
        },
        service: true,
        // Véhicule concerné — le suivi côté client affiche la même fiche
        // véhicule que le côté laveur (photo/marque/couleur/plaque).
        car: true,
        company: { select: { id: true, name: true } },
        station: true,
        payment: true,
        review: true,
        tracking: { orderBy: { createdAt: 'desc' } },
      },
    });

    if (!order) {
      return NextResponse.json(
        { success: false, error: 'Order not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      order,
    });
  } catch (error) {
    console.error('Get order error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to get order' },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// Order status state machine (same rules as PATCH /api/orders).
// ---------------------------------------------------------------------------
const ORDER_TRANSITIONS: Record<string, string[]> = {
  PENDING: ['ACCEPTED', 'CANCELLED'],
  // Espace station « sur place » : le client DÉPOSE son véhicule à la
  // station — ACCEPTED → ARRIVED sans passage par EN_ROUTE (déplacement).
  ACCEPTED: ['EN_ROUTE', 'ARRIVED', 'CANCELLED'],
  EN_ROUTE: ['ARRIVED', 'CANCELLED'],
  // BUG-005 (cas D/E) : l'annulation reste possible après l'arrivée du laveur
  // et après le début du lavage — frais éventuels calculés côté serveur
  // (settings `cancellation_fee`, défaut 0 = remboursement intégral).
  ARRIVED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [], // terminal
  CANCELLED: [], // terminal
};

const VALID_ORDER_STATUSES = Object.keys(ORDER_TRANSITIONS);

// PATCH /api/orders/[id] - Update order status
// Same hardening as PATCH /api/orders (auth + state machine + role rules):
//   - WASHER: may ACCEPT a PENDING order (self-assignment, body washerId
//     ignored) and move orders assigned to them forward; may cancel their own
//     orders while ACCEPTED/EN_ROUTE.
//   - CLIENT: may only CANCEL their own order while PENDING/ACCEPTED.
//   - ADMIN: any (valid) transition on any order.
//   - Same-status repeat PATCH is idempotent (no side effects).
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: orderId } = await params;

    const auth = await requireAuth(request);
    if (!auth.authorized || !auth.user) {
      return auth.response!;
    }
    const session = auth.user;

    const body = await request.json();
    const { status, washerId, cancelReason } = body;

    if (!status || !VALID_ORDER_STATUSES.includes(status)) {
      return NextResponse.json(
        { success: false, error: 'Statut invalide' },
        { status: 400 }
      );
    }

    // Load the order with the relations needed for authorization, the
    // business logic and the realtime payload.
    const existingOrder = await db.order.findUnique({
      where: { id: orderId },
      include: {
        client: { select: { id: true, name: true, phone: true } },
        washer: { include: { user: { select: { id: true, name: true, phone: true } } } },
        service: true,
        payment: true,
      },
    });

    if (!existingOrder) {
      return NextResponse.json(
        { success: false, error: 'Order not found' },
        { status: 404 }
      );
    }

    // -----------------------------------------------------------------
    // Authorization per role
    // -----------------------------------------------------------------
    let assignWasherId: string | null = null; // set when a washer accepts a PENDING order
    let resolvedCancelReason: string | null = null;

    if (session.role === 'WASHER') {
      // Order.washerId stores the Washer RECORD id — resolve the session user
      // to their washer record (id or userId are both accepted).
      const washer = await db.washer.findFirst({
        where: { OR: [{ id: session.id }, { userId: session.id }] },
      });
      if (!washer) {
        return NextResponse.json(
          { success: false, error: 'Accès non autorisé' },
          { status: 403 }
        );
      }

      const isOwnOrder = existingOrder.washerId === washer.id;
      const isSelfAssign =
        status === 'ACCEPTED' && existingOrder.status === 'PENDING' && !existingOrder.washerId;
      // BUG-010 : une demande DIRECTE (laveur présélectionné) naît PENDING et
      // déjà attribuée — le laveur doit pouvoir la REFUSER (« Demande
      // refusée » côté client) avant de l'avoir acceptée. PENDING est donc
      // annulable par le laveur attribué (jamais pour les commandes du bassin
      // commun, dont washerId est null → isOwnOrder faux).
      // Espace station : le propriétaire peut aussi REFUSER une commande
      // destinée à SA station avant de l'avoir acceptée (PENDING, washerId
      // null). BUG-015 : impossible pour toute commande hors de sa station,
      // et un laveur indépendant ne peut jamais refuser une commande station.
      const isStationCancel =
        washer.washerType === 'STATION_OWNER' &&
        !!existingOrder.stationId &&
        existingOrder.stationId === washer.stationId;
      const isOwnCancel =
        status === 'CANCELLED' &&
        (isOwnOrder || isStationCancel) &&
        ['PENDING', 'ACCEPTED', 'EN_ROUTE'].includes(existingOrder.status);

      // Availability is enforced SERVER-SIDE (parity with PATCH /api/orders):
      // an offline washer cannot grab jobs from the pool. Une STATION n'a pas
      // de mode « en ligne » (son ouverture est station.isActive).
      if (isSelfAssign && !washer.isAvailable && washer.washerType !== 'STATION_OWNER') {
        return NextResponse.json(
          { success: false, error: 'Vous êtes hors ligne. Passez « En ligne » pour accepter des commandes.' },
          { status: 403 }
        );
      }

      // BUG-001 : un laveur non validé par l'administration ne peut pas
      // accepter de prestations.
      if (isSelfAssign && !washer.isVerified) {
        return NextResponse.json(
          { success: false, error: 'Votre compte laveur est en cours de validation. Vous pourrez accepter des prestations une fois validé par SOCLINE.' },
          { status: 403 }
        );
      }

      // BUG-007 : commission espèces impayée → nouvelles acceptations bloquées.
      if (isSelfAssign && washer.cashDebt > 0) {
        return NextResponse.json(
          {
            success: false,
            error: `Commission espèces non réglée (${washer.cashDebt.toLocaleString('fr-FR')} XOF). ${
              washer.washerType === 'STATION_OWNER'
                ? 'Réglez-la depuis le portefeuille de votre station pour accepter de nouvelles commandes.'
                : 'Réglez-la depuis votre portefeuille pour accepter de nouvelles prestations.'
            }`,
          },
          { status: 403 }
        );
      }

      // -----------------------------------------------------------------
      // BUG-015 : séparation STRICTE des circuits d'attribution (serveur).
      //   · Commande EN STATION → seul le PROPRIÉTAIRE de cette station
      //     peut l'accepter (jamais un laveur indépendant).
      //   · Commande INDIVIDUELLE → seuls les laveurs INDÉPENDANTS peuvent
      //     l'accepter (jamais une station).
      // -----------------------------------------------------------------
      if (isSelfAssign) {
        if (existingOrder.stationId) {
          if (
            washer.washerType !== 'STATION_OWNER' ||
            washer.stationId !== existingOrder.stationId
          ) {
            return NextResponse.json(
              {
                success: false,
                error:
                  "Cette commande est destinée à la station partenaire sélectionnée — elle s'accepte depuis l'espace de cette station.",
              },
              { status: 403 }
            );
          }
        } else if (washer.washerType === 'STATION_OWNER') {
          return NextResponse.json(
            {
              success: false,
              error:
                "Cette commande est destinée aux laveurs indépendants — elle n'apparaît pas dans votre espace station.",
            },
            { status: 403 }
          );
        }
      }

      if (isSelfAssign) {
        // Accepting a PENDING order assigns the accepting washer — a raw
        // body washerId is never trusted (only admins may reassign).
        assignWasherId = washer.id;
      } else if (!isOwnOrder && !isOwnCancel) {
        return NextResponse.json(
          { success: false, error: 'Accès non autorisé' },
          { status: 403 }
        );
      }

      if (status === 'CANCELLED') {
        if (!isOwnCancel) {
          return NextResponse.json(
            { success: false, error: 'Accès non autorisé' },
            { status: 403 }
          );
        }
        // BUG-005 §5.2 : motif OBLIGATOIRE — conservé dans l'historique de la
        // commande (cancelReason) et consultable par l'administration.
        const washerReason = typeof cancelReason === 'string' ? cancelReason.trim() : '';
        if (!washerReason) {
          return NextResponse.json(
            { success: false, error: 'Motif d\'annulation obligatoire (panne, urgence, indisponibilité…).' },
            { status: 400 }
          );
        }
        resolvedCancelReason = `${washer.washerType === 'STATION_OWNER' ? 'Annulée par la station' : 'Annulée par le laveur'} : ${washerReason}`;
      }
    } else if (session.role === 'CLIENT') {
      // BUG-005 §5.1 : annulation possible à toutes les phases (cas A à E) ;
      // les frais éventuels (après départ/arrivée) sont déterminés côté serveur.
      const isOwnCancel =
        existingOrder.clientId === session.id &&
        status === 'CANCELLED' &&
        ['PENDING', 'ACCEPTED', 'EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(existingOrder.status);

      if (!isOwnCancel) {
        return NextResponse.json(
          { success: false, error: 'Accès non autorisé' },
          { status: 403 }
        );
      }
      resolvedCancelReason = cancelReason || 'Annulée par le client';
    }
    // ADMIN: any valid transition on any order (admin tooling).

    // -----------------------------------------------------------------
    // Idempotent repeat: same status → success with the unchanged order,
    // without re-running any side effect (credit, timestamps, emit).
    // -----------------------------------------------------------------
    if (existingOrder.status === status) {
      return NextResponse.json({ success: true, order: existingOrder });
    }

    // -----------------------------------------------------------------
    // State machine
    // -----------------------------------------------------------------
    if (!ORDER_TRANSITIONS[existingOrder.status]?.includes(status)) {
      return NextResponse.json(
        { success: false, error: 'Transition de statut invalide' },
        { status: 400 }
      );
    }

    // -----------------------------------------------------------------
    // Verification photos (washers only): a wash cannot START without a
    // BEFORE photo and cannot be marked COMPLETED without an AFTER photo.
    // -----------------------------------------------------------------
    if (session.role === 'WASHER') {
      if (status === 'IN_PROGRESS' && !existingOrder.beforePhotoUrl) {
        return NextResponse.json(
          { success: false, error: 'PHOTO_REQUIRED:BEFORE', message: 'Prenez une photo de la voiture avant de commencer le lavage.' },
          { status: 400 }
        );
      }
      if (status === 'COMPLETED' && !existingOrder.afterPhotoUrl) {
        return NextResponse.json(
          { success: false, error: 'PHOTO_REQUIRED:AFTER', message: 'Prenez une photo de la voiture propre avant de terminer.' },
          { status: 400 }
        );
      }
    }

    // -----------------------------------------------------------------
    // Build the update payload (timestamps per new status)
    // -----------------------------------------------------------------
    const updateData: any = { status };

    if (status === 'ACCEPTED') updateData.acceptedAt = new Date();
    if (status === 'EN_ROUTE') updateData.startedAt = new Date();
    if (status === 'ARRIVED') updateData.arrivedAt = new Date();
    // IN_PROGRESS: no dedicated wash-start field — arrivedAt is kept as-is.
    if (status === 'COMPLETED') updateData.completedAt = new Date();
    if (status === 'CANCELLED') {
      updateData.cancelledAt = new Date();
      const reason = resolvedCancelReason || (typeof cancelReason === 'string' ? cancelReason : null);
      if (reason) updateData.cancelReason = reason;
    }
    if (assignWasherId) {
      updateData.washerId = assignWasherId;
    } else if (session.role === 'ADMIN' && washerId) {
      // Admin may (re)assign a washer — resolve User id vs Washer record id.
      const washerRecord = await db.washer.findFirst({
        where: { OR: [{ id: washerId }, { userId: washerId }] },
      });
      if (!washerRecord) {
        return NextResponse.json(
          { success: false, error: 'Laveur non trouvé' },
          { status: 400 }
        );
      }
      updateData.washerId = washerRecord.id;
    }

    // Contrat de Partenariat SOCLINE, Article 5: freeze the commission
    // according to the accepting washer's progressive level at ACCEPTED.
    if (updateData.washerId && existingOrder.status === 'PENDING' && status === 'ACCEPTED') {
      const washerRecordId = updateData.washerId as string;
      const [completedJobs, cancelledJobs, assignedJobs, washerRecord] = await Promise.all([
        db.order.count({ where: { washerId: washerRecordId, status: 'COMPLETED' } }),
        db.order.count({ where: { washerId: washerRecordId, status: 'CANCELLED' } }),
        db.order.count({ where: { washerId: washerRecordId } }),
        db.washer.findUnique({ where: { id: washerRecordId }, select: { rating: true } }),
      ]);
      const cancellationRate = assignedJobs > 0 ? (cancelledJobs / assignedJobs) * 100 : 0;
      const partnerLevel = computePartnerLevel({
        completedJobs,
        rating: washerRecord?.rating ?? 0,
        cancellationRate,
      });
      // Prépayé (abonnement / entreprise) : commission sur la valeur du service.
      const commissionBase = (existingOrder.isSubscriptionOrder || existingOrder.isCompanyOrder)
        ? (existingOrder.basePrice ?? 0)
        : (existingOrder.totalPrice ?? 0);
      // BUG-006 : prestation EN STATION → commission au TAUX STATION
      // (settings `station_commission_percent`, défaut 25 % — taux à
      // vérifier avant généralisation), PAS au taux progressif du laveur.
      if (existingOrder.stationId) {
        const stationPercent = await getStationCommissionPercent();
        updateData.commission = stationCommissionFor(stationPercent, commissionBase);
      } else {
        updateData.commission = commissionForLevel(partnerLevel, commissionBase);
      }
    }

    // Credit the washer when the order transitions to COMPLETED
    // (only if its previous status was not already COMPLETED — anti double-credit)
    const isCompletion = status === 'COMPLETED' && existingOrder.status !== 'COMPLETED';
    // Prépayé (abonnement / entreprise) : le total client vaut 0 mais la
    // valeur de la prestation est le prix du service — jamais d'espèces.
    const isPrepaid = Boolean(existingOrder.isSubscriptionOrder || existingOrder.isCompanyOrder);
    const totalPrice = isPrepaid ? (existingOrder.basePrice ?? 0) : (existingOrder.totalPrice ?? 0);
    // Commission frozen at ACCEPTED per Contrat Article 5, clamped >= 0
    // (e.g. subscription orders at 0).
    const commission = Math.max(0, existingOrder.commission ?? 0);
    // -----------------------------------------------------------------
    // ENCAISSEMENT ESPÈCES — le laveur détient PHYSIQUEMENT la totalité du
    // montant : RIEN n'est crédité dans ses gains in-app (il a déjà l'argent
    // en main — créditer serait le payer EN DOUBLE : espèces + retrait).
    // Seule la commission de la plateforme est comptabilisée en DETTE
    // (cashDebt) qu'il rembourse depuis son portefeuille (ou recouvrement
    // admin) — un garde-fou bloque les retraits tant que la dette n'est pas
    // soldée.
    // Paiement WALLET ou abonnement : la plateforme détient déjà l'argent,
    // seule la part nette du partenaire est créditée.
    // -----------------------------------------------------------------
    const isCash = !isPrepaid && (existingOrder.payment?.method ?? null) === 'CASH';

    // BUG-007 : échéance de régularisation posée en même temps que la dette de
    // commission espèces du LAVEUR INDÉPENDANT (1 à 3 h, configurable —
    // settings `commission_deadline_hours`). En station, la dette est portée
    // par la station (BUG-006) : pas d'échéance laveur.
    const commissionDeadline =
      isCompletion && isCash && !existingOrder.stationId && commission > 0
        ? new Date(Date.now() + (await getCommissionDeadlineHours()) * 3_600_000)
        : null;

    const txOutcome = await db.$transaction(async (tx) => {
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: updateData,
        include: {
          client: { select: { id: true, name: true, phone: true } },
          washer: {
            include: {
              user: { select: { id: true, name: true, phone: true } },
            },
          },
          service: true,
          payment: true,
        },
      });

      // -----------------------------------------------------------------
      // BUG-005 : conséquences financières de l'annulation (remboursement
      // client, frais éventuels, compensation laveur) — dans la MÊME
      // transaction que le changement de statut, anti-double intégré.
      // -----------------------------------------------------------------
      // BUG-005 : résultat transporté via le retour de la transaction (le CFA
      // de TypeScript ne suit pas les affectations dans les closures).
      let cancellationFinancials: CancellationFinancialsResult | null = null;
      let creditResult: CompletionCreditResult | null = null;
      if (status === 'CANCELLED') {
        cancellationFinancials = await applyCancellationFinancials(tx, {
          orderId,
          orderNumber: existingOrder.orderNumber,
          clientId: existingOrder.clientId,
          statusBefore: existingOrder.status,
          cancelledBy: (session.role === 'WASHER' || session.role === 'ADMIN' ? session.role : 'CLIENT') as CancelActor,
          payment: existingOrder.payment
            ? {
                id: existingOrder.payment.id,
                method: existingOrder.payment.method,
                status: existingOrder.payment.status,
                amount: existingOrder.payment.amount,
              }
            : null,
          isPrepaid: Boolean(existingOrder.isSubscriptionOrder || existingOrder.isCompanyOrder),
          washerId: existingOrder.washerId,
          promoCode: existingOrder.promoCode,
          reason: resolvedCancelReason || (typeof cancelReason === 'string' ? cancelReason : null),
        });
      }

      // Credit the beneficiary (station for station orders, washer otherwise):
      // completedJobs always; earnings ONLY for WALLET/prepaid orders (CASH
      // money never enters the app balance — the prestataire already holds it
      // physically). CASH commission is booked as cashDebt. Every movement
      // writes a ProviderLedgerEntry (BUG-007 : registre vérifiable, idempotent).
      if (isCompletion) {
        creditResult = await applyCompletionCredits(tx, {
          id: updatedOrder.id,
          orderNumber: updatedOrder.orderNumber,
          stationId: updatedOrder.stationId,
          washerId: updatedOrder.washerId,
          basePrice: updatedOrder.basePrice ?? 0,
          totalPrice: updatedOrder.totalPrice ?? 0,
          commission: updatedOrder.commission ?? 0,
          isSubscriptionOrder: updatedOrder.isSubscriptionOrder ?? false,
          isCompanyOrder: updatedOrder.isCompanyOrder ?? false,
          paymentMethod: (updatedOrder.payment?.method ?? null) as string | null,
        });
        if (creditResult.credited && updatedOrder.washerId) {
          await tx.washer.update({
            where: { id: updatedOrder.washerId },
            data: {
              completedJobs: { increment: 1 },
              // BUG-007 : échéance de régularisation (1 à 3 h).
              ...(commissionDeadline ? { commissionDueAt: commissionDeadline } : {}),
            },
          });
        }
      }

      // Cash collection is final at COMPLETED (the washer holds the money):
      // mark the CASH payment record as completed for traceability.
      if (isCompletion && isCash && updatedOrder.payment) {
        await tx.payment.update({
          where: { id: updatedOrder.payment.id },
          data: { status: 'COMPLETED' },
        });

        // -------------------------------------------------------------
        // BUG-008 : trace du paiement en espèces dans l'historique du
        // portefeuille CLIENT (sans toucher au solde). Anti-doublon.
        // -------------------------------------------------------------
        const alreadyTraced = await tx.walletTransaction.findFirst({
          where: { orderId, type: 'CASH_PAYMENT', status: 'COMPLETED' },
        });
        if (!alreadyTraced) {
          const clientWallet = await tx.wallet.upsert({
            where: { userId: updatedOrder.clientId },
            update: {},
            create: { userId: updatedOrder.clientId },
          });
          await tx.walletTransaction.create({
            data: {
              walletId: clientWallet.id,
              type: 'CASH_PAYMENT',
              amount: updatedOrder.payment.amount,
              status: 'COMPLETED',
              orderId,
              paymentMethod: 'Espèces',
              description: `Paiement en espèces — commande ${updatedOrder.orderNumber}${updatedOrder.washer?.user?.name ? ` remis à ${updatedOrder.washer.user.name}` : ''}`,
              balanceAfter: clientWallet.balance,
            },
          });
        }
      }

      return { order: updatedOrder, cancellationFinancials, creditResult };
    });

    const order = txOutcome.order;
    const cancellationFinancials = txOutcome.cancellationFinancials;
    const creditResult = txOutcome.creditResult as CompletionCreditResult | null;
    // Montant affiché dans la notification de complétion : en CASH c'est la
    // somme ENCAISSÉE physiquement (pas un crédit de gains), sinon la part
    // effectivement créditée (laveur ou station — BUG-006).
    const notifiedAmount = isCompletion
      ? isCash
        ? totalPrice
        : creditResult?.washerAmount || creditResult?.stationAmount || 0
      : 0;

    // Create tracking event (kept from the original route behavior)
    await db.trackingEvent.create({
      data: {
        orderId,
        event: status,
        message: `Order status changed to ${status}`,
      },
    });

    // Create conversation if order is accepted (parity with PATCH /api/orders)
    if (status === 'ACCEPTED' && order.washerId && order.clientId) {
      const existingConversation = await db.conversation.findFirst({
        where: { orderId: order.id },
      });

      if (!existingConversation) {
        await db.conversation.create({
          data: {
            orderId: order.id,
            clientId: order.clientId,
            washerId: order.washerId,
            isActive: true,
          },
        });
      }
    }

    // Best-effort realtime push (client tracking screen + washer app).
    emitRealtime(
      [
        'order:' + order.id,
        'user:' + order.clientId,
        ...(order.washer?.userId ? ['user:' + order.washer.userId] : []),
      ],
      'order:updated',
      order
    );

    // Persistent step notification for the client (and the washer when the
    // client cancels or the washer gets credited) — best-effort, never blocks.
    // RÈGLE 2026-12 : le remboursement n'est PAS crédité ici — la demande est
    // enregistrée (RefundRequest PENDING) et notée au client + aux ADMINS,
    // qui la valident depuis Plus → Remboursements.
    if (status === 'CANCELLED' && cancellationFinancials) {
      try {
        if (cancellationFinancials.refundAmount > 0) {
          await notify({
            userId: order.clientId,
            title: 'Remboursement demandé',
            message: `Votre remboursement de ${Math.round(cancellationFinancials.refundAmount).toLocaleString('fr-FR')} XOF (commande ${order.orderNumber}) a été enregistré. Il sera crédité sur votre portefeuille après validation par l'administration SOCLINE.`,
            type: 'payment',
            data: { orderId: order.id, refund: cancellationFinancials.refundAmount, refundStatus: 'PENDING' },
          });
          // Alerte TOUS les admins : une demande attend leur décision.
          const admins = await db.user.findMany({
            where: { role: 'ADMIN', isActive: true },
            select: { id: true },
          });
          await Promise.all(
            admins.map((a) =>
              notify({
                userId: a.id,
                title: 'Remboursement à valider',
                message: `Commande ${order.orderNumber} annulée — remboursement de ${Math.round(cancellationFinancials.refundAmount).toLocaleString('fr-FR')} XOF demandé par ${order.client?.name || 'un client'}.`,
                type: 'order',
                data: { orderId: order.id, refund: cancellationFinancials.refundAmount, toValidate: true },
              }).catch(() => undefined)
            )
          );
        }
        if (cancellationFinancials.washerCompensation > 0 && order.washer?.userId) {
          await notify({
            userId: order.washer.userId,
            title: 'Compensation de déplacement',
            message: `${Math.round(cancellationFinancials.washerCompensation).toLocaleString('fr-FR')} XOF crédités sur vos gains (déplacement de la commande ${order.orderNumber} annulée).`,
            type: 'payment',
            data: { orderId: order.id, compensation: cancellationFinancials.washerCompensation },
          });
        }
      } catch (error) {
        console.warn('[Orders] notification d\'annulation échouée :', error);
      }
    }

    await notifyOrderStatusChange(order, {
      actorRole: session.role as 'WASHER' | 'CLIENT' | 'ADMIN',
      ...(isCompletion
        ? {
            washerAmount: notifiedAmount,
            paymentMethod: isCash ? 'CASH' as const : 'WALLET' as const,
            commissionAmount: creditResult?.cashDebtIncrement ?? 0,
          }
        : {}),
    });

    return NextResponse.json({
      success: true,
      order,
    });
  } catch (error) {
    console.error('Update order error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update order' },
      { status: 500 }
    );
  }
}
