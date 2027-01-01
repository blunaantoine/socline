import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { validatePromotionCode } from '@/lib/promo';
import { computePartnerLevel, commissionForLevel, DEFAULT_PARTNER_LEVEL } from '@/lib/washer-level';
import { getVehicleQuota } from '@/lib/company';
import { emitRealtime } from '@/lib/realtime';
import { calculateDistanceKm } from '@/lib/geo';
import { notifyOrderStatusChange } from '@/lib/order-notifications';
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

// GET /api/orders - Get orders (for washer or client)
// Query params:
//   - userId: string - User ID (required for role-based queries)
//   - role: 'WASHER' | 'CLIENT'
//   - status: OrderStatus - Filter by order status
//   - stationId: string - Filter orders belonging to a specific station
//                         (orders where Order.stationId or Service.stationId matches)
export async function GET(request: NextRequest) {
  try {
    // Identity ALWAYS comes from the signed session cookie — the query
    // params can no longer be used to read someone else's orders.
    const auth = await requireAuth(request);
    if (!auth.authorized || !auth.user) {
      return auth.response!;
    }
    const session = auth.user;

    const { searchParams } = new URL(request.url);
    const requestedUserId = searchParams.get('userId');
    const role = searchParams.get('role');
    const status = searchParams.get('status');
    const stationId = searchParams.get('stationId');

    // Admins may query on behalf of any user (admin tooling);
    // everyone else is scoped to their own id.
    const userId = session.role === 'ADMIN' && requestedUserId ? requestedUserId : session.id;

    // Common include for all queries
    const baseInclude = {
      client: { select: { id: true, name: true, phone: true } },
      // Car being washed + payment method — the washer needs both to
      // recognize the vehicle and know whether to collect cash.
      car: true,
      payment: true,
      service: true,
      // Review (étoiles + commentaire) — le laveur doit voir les notes
      // reçues sur chaque prestation terminée.
      review: true,
      // Offre Entreprises : nom de l'entreprise qui prend le lavage en charge.
      company: { select: { id: true, name: true } },
      // BUG-005 : la station voyage avec la commande (suivi client + restauration)
      station: true,
      subscriptionUsage: {
        include: {
          subscription: {
            include: { plan: true },
          },
        },
      },
    };

    let orders;

    // Station-scoped query: list all orders linked to a station (via Order.stationId
    // or via the service's stationId). Restricted to the station owner or an admin.
    if (stationId) {
      if (session.role !== 'ADMIN') {
        const station = await db.station.findUnique({ where: { id: stationId } });
        if (!station || station.ownerId !== session.id) {
          return NextResponse.json({ error: 'Accès non autorisé' }, { status: 403 });
        }
      }
      orders = await db.order.findMany({
        where: {
          OR: [
            { stationId },
            { service: { stationId } },
          ],
        },
        include: baseInclude,
        orderBy: { createdAt: 'desc' },
      });
    } else if (role === 'WASHER') {
      // Resolve the Washer RECORD from the session user. Order.washerId
      // stores the Washer record id — querying with the User id used to
      // silently return an empty list.
      const washer = await db.washer.findFirst({
        where: { OR: [{ id: userId }, { userId }] },
      });
      if (!washer) {
        return NextResponse.json({ success: true, orders: [] });
      }
      // Pending orders are a shared job pool visible to any washer.
      // The pool is sorted by PROXIMITY to the washer (closest first);
      // orders without coordinates land at the end of the list.
      if (status === 'PENDING') {
        // -----------------------------------------------------------------
        // BUG-015 : circuits d'attribution STRICTEMENT séparés.
        //   · Le bassin commun n'est visible que des laveurs INDÉPENDANTS,
        //     et ne contient JAMAIS les commandes de station (circuit propre
        //     à chaque station : elles arrivent dans l'espace de la station
        //     concernée) ni les demandes directes déjà attribuées (BUG-010).
        //   · Un PROPRIÉTAIRE DE STATION ne voit AUCUN bassin : ses commandes
        //     lui parviennent via ?stationId= (espace station).
        // -----------------------------------------------------------------
        if (washer.washerType === 'STATION_OWNER') {
          return NextResponse.json({ success: true, orders: [] });
        }
        orders = await db.order.findMany({
          where: {
            status: 'PENDING',
            stationId: null,
            washerId: null,
          },
          include: baseInclude,
          orderBy: { createdAt: 'desc' },
        });

        if (washer.latitude != null && washer.longitude != null) {
          const withDistance = orders.map((o) => ({
            ...o,
            distanceKm: calculateDistanceKm(washer.latitude, washer.longitude, o.latitude, o.longitude),
          }));
          withDistance.sort((a, b) => {
            if (a.distanceKm == null && b.distanceKm == null) return 0;
            if (a.distanceKm == null) return 1;
            if (b.distanceKm == null) return -1;
            return a.distanceKm - b.distanceKm;
          });
          orders = withDistance.map((o) => ({
            ...o,
            distanceKm: o.distanceKm != null ? Math.round(o.distanceKm * 10) / 10 : null,
          }));
        }
      } else {
        orders = await db.order.findMany({
          where: { washerId: washer.id },
          include: baseInclude,
          orderBy: { createdAt: 'desc' },
        });
      }
    } else {
      // Client's own orders.
      orders = await db.order.findMany({
        where: { clientId: userId },
        include: {
          ...baseInclude,
          washer: { include: { user: { select: { name: true, phone: true } } } },
          payment: true,
          review: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    // Add subscription info to each order
    const ordersWithSubscription = orders.map(order => ({
      ...order,
      subscriptionInfo: order.isSubscriptionOrder ? {
        validated: order.subscriptionValidated,
        planName: order.subscriptionUsage?.subscription?.plan?.displayName || 'Abonnement',
        status: order.subscriptionUsage?.status || 'PENDING',
      } : null,
    }));

    return NextResponse.json({ success: true, orders: ordersWithSubscription });
  } catch (error) {
    console.error('Get orders error:', error);
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 });
  }
}

// POST /api/orders - Create new order
// SECURITY + PRICING:
//   - clientId always comes from the session cookie (body clientId ignored)
//   - totalPrice / discount / commission are ALWAYS recomputed server-side
//     from the service price and a server-validated promo code — values sent
//     by the client are never trusted.
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request);
    if (!auth.authorized || !auth.user) {
      return auth.response!;
    }
    const clientId = auth.user.id;

    const body = await request.json();
    const {
      serviceId, isHomeService, address,
      latitude, longitude, scheduledAt,
      promoCode, useSubscription, stationId, carId,
      washerId, deliveryMode, pickupFee,
    } = body;
    // NOTE: body clientId / totalPrice / discount are deliberately ignored.

    // Validate required fields
    if (!serviceId) {
      return NextResponse.json({ error: 'Service non sélectionné' }, { status: 400 });
    }
    if (!address) {
      return NextResponse.json({ error: 'Adresse requise' }, { status: 400 });
    }

    // Verify client exists (from the session)
    const client = await db.user.findUnique({
      where: { id: clientId },
    });

    if (!client) {
      return NextResponse.json({ error: 'Utilisateur non trouvé. Veuillez vous reconnecter.' }, { status: 401 });
    }

    // Verify service exists
    const service = await db.service.findUnique({
      where: { id: serviceId },
    });

    if (!service) {
      return NextResponse.json({ error: 'Service non trouvé' }, { status: 400 });
    }

    // -----------------------------------------------------------------
    // BUG-004 : une commande « En station » DOIT cibler une station
    // partenaire éligible (inscrite, active, propriétaire validé par
    // l'administration). Le stationId vient maintenant du parcours client ;
    // toute commande sans station valide est rejetée côté serveur.
    // -----------------------------------------------------------------
    let station: Awaited<ReturnType<typeof db.station.findFirst>> = null;
    if (isHomeService === false) {
      if (!stationId) {
        return NextResponse.json(
          { error: 'Choisissez une station partenaire pour un lavage en station.' },
          { status: 400 }
        );
      }
      station = await db.station.findFirst({
        where: {
          id: stationId,
          isActive: true,
          owner: { washer: { isVerified: true } },
        },
      });
      if (!station) {
        return NextResponse.json(
          { error: 'Cette station n\'est pas disponible. Choisissez une station partenaire SOCLINE.' },
          { status: 400 }
        );
      }
      // Cohérence service ↔ station : un service créé par une station ne peut
      // être réservé que dans cette station.
      if (service.source === 'STATION' && service.stationId !== station.id) {
        return NextResponse.json(
          { error: 'Ce service n\'est pas proposé par cette station.' },
          { status: 400 }
        );
      }
    }

    // -----------------------------------------------------------------
    // BUG-010 : réservation auprès d'un LAVEUR PRÉCIS (sélectionné par le
    // client dans « Laveurs disponibles »). La commande naît attribuée :
    // seul ce laveur est notifié (« Demande envoyée au laveur »), jamais de
    // diffusion au bassin complet.
    // -----------------------------------------------------------------
    let requestedWasherId: string | null = null;
    if (washerId) {
      if (isHomeService === false) {
        return NextResponse.json(
          { error: "La sélection d'un laveur ne s'applique qu'au lavage à domicile." },
          { status: 400 }
        );
      }
      const requestedWasher = await db.washer.findUnique({
        where: { id: washerId },
        include: { user: { select: { isActive: true } } },
      });
      if (!requestedWasher || !requestedWasher.isVerified || requestedWasher.user?.isActive === false) {
        return NextResponse.json(
          { error: "Ce laveur n'est pas disponible actuellement. Choisissez-en un autre." },
          { status: 400 }
        );
      }
      if (!requestedWasher.isAvailable) {
        return NextResponse.json(
          { error: 'Ce laveur est hors ligne actuellement. Lancez une recherche générale ou choisissez-en un autre.' },
          { status: 400 }
        );
      }
      if (requestedWasher.cashDebt > 0) {
        return NextResponse.json(
          { error: 'Ce laveur doit régulariser sa commission avant de recevoir de nouvelles demandes.' },
          { status: 400 }
        );
      }
      requestedWasherId = requestedWasher.id;
    }

    // -----------------------------------------------------------------
    // ÉVOLUTION-002 : mode de remise du véhicule pour un lavage EN STATION.
    //   SELF   → le client conduit lui-même son véhicule à la station ;
    //   PICKUP → un chauffeur identifié récupère le véhicule chez le client
    //            et le convoye jusqu'à la station (frais éventuels).
    // Le montant des frais est décidé par le SERVEUR (settings `pickup_fee`,
    // défaut 0 = offert) — le client ne fixe JAMAIS le prix.
    // -----------------------------------------------------------------
    let pickupFeeAmount = 0;
    if (isHomeService === false && station) {
      if (deliveryMode && !['SELF', 'PICKUP'].includes(deliveryMode)) {
        return NextResponse.json(
          { error: 'Mode de remise du véhicule invalide.' },
          { status: 400 }
        );
      }
      if (deliveryMode === 'PICKUP') {
        const feeSetting = await db.setting.findUnique({ where: { key: 'pickup_fee' } });
        const parsedFee = Number(feeSetting?.value);
        pickupFeeAmount =
          Number.isFinite(parsedFee) && parsedFee > 0 ? Math.min(50000, Math.round(parsedFee)) : 0;
      }
    }

    // Optional vehicle: must exist AND belong to the session client —
    // the washer will rely on it to recognize the car on arrival.
    let verifiedCarId: string | null = null;
    if (carId) {
      const car = await db.car.findUnique({ where: { id: carId } });
      if (!car || car.userId !== clientId) {
        return NextResponse.json({ error: 'Véhicule non trouvé' }, { status: 400 });
      }
      verifiedCarId = car.id;
    }

    // -----------------------------------------------------------------
    // OFFRE SOCLINE ENTREPRISES — voiture de service : le lavage est payé
    // par l'entreprise (forfait mensuel), dans la limite du quota du mois.
    // Le conducteur ne paie rien ; la formule est celle du contrat.
    // -----------------------------------------------------------------
    let companyQuota: Awaited<ReturnType<typeof getVehicleQuota>> = null;
    if (verifiedCarId) {
      const fleetVehicle = await db.fleetVehicle.findUnique({ where: { carId: verifiedCarId }, select: { id: true } });
      if (fleetVehicle) {
        companyQuota = await getVehicleQuota(fleetVehicle.id);
        if (!companyQuota || !companyQuota.active) {
          return NextResponse.json({
            error: `Cette voiture de service n'est plus prise en charge${companyQuota ? ` par ${companyQuota.companyName}` : ''}. Contactez votre gestionnaire.`,
          }, { status: 400 });
        }
        if (companyQuota.serviceId !== serviceId) {
          return NextResponse.json({
            error: `Le contrat de ${companyQuota.companyName} couvre la formule « ${companyQuota.serviceName} ». Choisissez cette formule pour cette voiture.`,
          }, { status: 400 });
        }
        if (companyQuota.remaining <= 0) {
          return NextResponse.json({
            error: `Quota du mois atteint pour cette voiture (${companyQuota.included} lavage${companyQuota.included > 1 ? 's' : ''} inclus par ${companyQuota.companyName}). Il sera renouvelé le 1er du mois.`,
          }, { status: 400 });
        }
      }
    }
    const isCompanyOrder = companyQuota !== null;
    if (isCompanyOrder && useSubscription) {
      return NextResponse.json({
        error: "Cette voiture est déjà prise en charge par votre entreprise : inutile d'utiliser votre abonnement.",
      }, { status: 400 });
    }

    // Check subscription if useSubscription is true
    let subscription = null;
    if (useSubscription) {
      subscription = await db.userSubscription.findFirst({
        where: {
          userId: clientId,
          isActive: true,
          isExpired: false,
          endDate: { gte: new Date() },
          remainingWashes: { gt: 0 },
        },
        include: {
          plan: { include: { service: true } },
        },
      });

      if (!subscription) {
        return NextResponse.json({ 
          error: 'Aucun abonnement actif trouvé. Veuillez souscrire à un abonnement ou payer normalement.' 
        }, { status: 400 });
      }

      // Verify service matches subscription's service
      if (subscription.plan.serviceId !== serviceId) {
        return NextResponse.json({ 
          error: `Cet abonnement est valable pour le service "${subscription.plan.service?.name || 'Non spécifié'}", pas pour "${service.name}".` 
        }, { status: 400 });
      }

      // Garde-fou surconsommation : les séances ne sont décomptées qu'à la
      // validation (fin du lavage). Sans ce comptage des séances ENGAGÉES
      // (commandes en attente/actives), un client pourrait réserver plus de
      // lavages qu'il n'en reste sur son abonnement.
      const pendingUsages = await db.subscriptionUsage.count({
        where: { subscriptionId: subscription.id, status: 'PENDING' },
      });
      if (subscription.remainingWashes - pendingUsages <= 0) {
        return NextResponse.json({
          error: pendingUsages > 0
            ? `Vous avez déjà ${pendingUsages} séance${pendingUsages > 1 ? 's' : ''} en attente sur votre abonnement. Terminez-la avant d'en réserver une nouvelle, ou payez normalement.`
            : 'Plus de séances disponibles sur votre abonnement. Veuillez payer normalement.',
        }, { status: 400 });
      }
    }

    // -----------------------------------------------------------------
    // SERVER-SIDE PRICING — the client never decides what it pays.
    // -----------------------------------------------------------------
    const basePrice = service.price;
    let discount = 0;
    let normalizedPromoCode: string | null = null;

    if (!useSubscription && !isCompanyOrder) {
      // Recompute the promo discount server-side (validity, usage limits,
      // per-user limit, min amount) — the client-sent discount is ignored.
      if (promoCode) {
        const promoResult = await validatePromotionCode(promoCode, clientId, basePrice);
        if (!promoResult.valid) {
          return NextResponse.json({ error: promoResult.error }, { status: 400 });
        }
        discount = promoResult.discountAmount;
        normalizedPromoCode = promoResult.promotion.code;
      }
    }

    // Final amount the client has to pay (subscription washes are free).
    // Prépayé (abonnement ou entreprise) : rien à payer pour le client.
    const isPrepaidOrder = Boolean(useSubscription) || isCompanyOrder;
    const totalPrice = isPrepaidOrder ? 0 : Math.max(0, basePrice - discount);

    // Generate order number
    const orderNumber = `WG${Date.now().toString().slice(-8)}`;

    // Create order with subscription info if applicable
    const order = await db.order.create({
      data: {
        orderNumber,
        clientId,
        serviceId,
        carId: verifiedCarId,
        isHomeService: isHomeService ?? true,
        // Station validée ci-dessus (BUG-004) — jamais une station brute du body.
        stationId: station?.id ?? null,
        address,
        latitude,
        longitude,
        basePrice,
        discount: isPrepaidOrder ? service.price : discount, // Full discount for subscription / company
        promoCode: isPrepaidOrder ? null : normalizedPromoCode,
        // ÉVOLUTION-002 : frais de convoyage ajoutés au total (serveur seul maître du montant)
        totalPrice: totalPrice + pickupFeeAmount,
        commission: useSubscription
          ? 0
          // Default commission at level 1 (Contrat de Partenariat, Article 5 :
          // part du Partenaire 70 %). Recalculated at ACCEPTED based on the
          // washer's actual level (see PATCH below).
          : commissionForLevel(DEFAULT_PARTNER_LEVEL, isCompanyOrder ? basePrice : totalPrice),
        washerId: requestedWasherId,
        ...(isHomeService === false && station
          ? { deliveryMode: deliveryMode === 'PICKUP' ? 'PICKUP' : 'SELF', pickupFee: pickupFeeAmount }
          : {}),
        status: 'PENDING',
        scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
        isSubscriptionOrder: useSubscription || false,
        subscriptionId: subscription?.id || null,
        isCompanyOrder,
        companyId: companyQuota?.companyId ?? null,
        fleetVehicleId: companyQuota?.fleetVehicleId ?? null,
      },
      include: {
        client: { select: { id: true, name: true, phone: true } },
        service: true,
        car: true,
        company: { select: { id: true, name: true } },
        station: true,
        ...(requestedWasherId
          ? { washer: { include: { user: { select: { name: true, phone: true } } } } }
          : {}),
      },
    });

    // Create subscription usage record if using subscription
    if (useSubscription && subscription) {
      await db.subscriptionUsage.create({
        data: {
          subscriptionId: subscription.id,
          orderId: order.id,
          serviceName: service.name,
          washType: 'standard',
          address: address,
          status: 'PENDING',
        },
      });
    }

    // Increment promo code usage if applied (only for non-subscription orders)
    if (!useSubscription && normalizedPromoCode) {
      await db.promotion.updateMany({
        where: { code: normalizedPromoCode },
        data: { currentUses: { increment: 1 } },
      });
    }

    // -----------------------------------------------------------------
    // Alert the ONLINE washers about the new job (in-app notification
    // + best-effort realtime push to their rooms).
    // Only genuinely available washers are notified — availability is
    // persisted (PATCH /api/washers/[userId]).
    // -----------------------------------------------------------------
    try {
      // BUG-010 : demande adressée à UN laveur précis → lui seul est notifié.
      if (order.washerId) {
        const target = await db.washer.findUnique({
          where: { id: order.washerId },
          select: { userId: true },
        });
        if (target) {
          await db.notification
            .create({
              data: {
                userId: target.userId,
                title: 'Demande de prestation',
                message: `${client.name || 'Un client'} vous demande une prestation : ${service.name} — ${address}`,
                type: 'NEW_ORDER',
                data: JSON.stringify({ orderId: order.id, orderNumber }),
              },
            })
            .catch(() => undefined);
          emitRealtime([`user:${target.userId}`], 'order:new', order);
        }
      } else if (order.stationId) {
        // -----------------------------------------------------------------
        // BUG-015 : commande EN STATION → notifiée UNIQUEMENT au
        // propriétaire de la station concernée (jamais diffusée au bassin
        // des laveurs indépendants).
        // -----------------------------------------------------------------
        const stationOwner = await db.station.findUnique({
          where: { id: order.stationId },
          select: { ownerId: true, name: true },
        });
        if (stationOwner?.ownerId) {
          await db.notification
            .create({
              data: {
                userId: stationOwner.ownerId,
                title: 'Nouvelle demande pour votre station',
                message: `${service.name} — ${address}`,
                type: 'NEW_ORDER',
                data: JSON.stringify({ orderId: order.id, orderNumber }),
              },
            })
            .catch(() => undefined);
          emitRealtime([`user:${stationOwner.ownerId}`], 'order:new', order);
        }
      } else {
      // BUG-015 : commande INDIVIDUELLE → diffusée UNIQUEMENT aux laveurs
      // INDÉPENDANTS en ligne (les stations ne reçoivent jamais les
      // commandes destinées aux laveurs).
      const onlineWashers = await db.washer.findMany({
        where: {
          isAvailable: true,
          isVerified: true,
          washerType: 'INDEPENDENT',
          user: { isActive: true, role: 'WASHER' },
        },
        select: { userId: true },
      });

      if (onlineWashers.length > 0) {
        const notifTitle = 'Nouvelle commande';
        const notifMessage = `${service.name} — ${address}`;
        const notifData = JSON.stringify({ orderId: order.id, orderNumber });
        await Promise.all(
          onlineWashers.map((w) =>
            db.notification.create({
              data: {
                userId: w.userId,
                title: notifTitle,
                message: notifMessage,
                type: 'NEW_ORDER',
                data: notifData,
              },
            }).catch(() => undefined)
          )
        );

        emitRealtime(
          onlineWashers.map((w) => `user:${w.userId}`),
          'order:new',
          order
        );
      }
      } // fin diffusion générale (pas de laveur présélectionné)
    } catch (notifyError) {
      // Notifications are best-effort — the order must not fail because of them.
      console.error('New-order notification error:', notifyError);
    }

    return NextResponse.json({ 
      success: true, 
      order,
      isSubscriptionOrder: useSubscription,
      subscriptionInfo: subscription ? {
        planName: subscription.plan.displayName,
        remainingWashes: subscription.remainingWashes,
      } : null,
    });
  } catch (error) {
    console.error('Create order error:', error);
    return NextResponse.json({ error: 'Erreur lors de la création de la commande' }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// Order status state machine (shared rules with PATCH /api/orders/[id]).
// ---------------------------------------------------------------------------
const ORDER_TRANSITIONS: Record<string, string[]> = {
  PENDING: ['ACCEPTED', 'CANCELLED'],
  // Espace station « sur place » : le client DÉPOSE son véhicule à la
  // station — ACCEPTED → ARRIVED sans passage par EN_ROUTE (déplacement).
  ACCEPTED: ['EN_ROUTE', 'ARRIVED', 'CANCELLED'],
  EN_ROUTE: ['ARRIVED', 'CANCELLED'],
  // BUG-005 (cas D/E) : l'annulation reste possible après l'arrivée du laveur
  // et après le début du lavage — les frais éventuels sont calculés côté
  // serveur par applyCancellationFinancials (settings `cancellation_fee`,
  // défaut 0 = remboursement intégral tant que la politique n'est pas validée).
  ARRIVED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [], // terminal
  CANCELLED: [], // terminal
};

const VALID_ORDER_STATUSES = Object.keys(ORDER_TRANSITIONS);

// PATCH /api/orders - Update order status (accept, progress, cancel)
// SECURITY + STATE MACHINE:
//   - Identity always comes from the signed session cookie.
//   - WASHER: may ACCEPT a PENDING order (self-assignment) and move orders
//     already assigned to them forward; may cancel their own orders while
//     ACCEPTED/EN_ROUTE.
//   - CLIENT: may only CANCEL their own order, and only while PENDING/ACCEPTED.
//   - ADMIN: any (valid) transition on any order.
//   - Repeat PATCH with the SAME status is idempotent (no side effects).
export async function PATCH(request: NextRequest) {
  try {
    const auth = await requireAuth(request);
    if (!auth.authorized || !auth.user) {
      return auth.response!;
    }
    const session = auth.user;

    const body = await request.json();
    const { orderId, status, washerId, cancelReason } = body;

    if (!orderId) {
      return NextResponse.json({ error: 'orderId requis' }, { status: 400 });
    }
    if (!status || !VALID_ORDER_STATUSES.includes(status)) {
      return NextResponse.json({ error: 'Statut invalide' }, { status: 400 });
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
      return NextResponse.json({ error: 'Commande non trouvée' }, { status: 404 });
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
        return NextResponse.json({ error: 'Accès non autorisé' }, { status: 403 });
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

      // Availability is enforced SERVER-SIDE: an offline washer cannot grab
      // jobs from the pool (the toggle is persisted via PATCH /api/washers/[userId]).
      // Une STATION n'a pas de mode « en ligne » : son ouverture est
      // station.isActive, contrôlée à la création de la commande.
      if (isSelfAssign && !washer.isAvailable && washer.washerType !== 'STATION_OWNER') {
        return NextResponse.json(
          { error: 'Vous êtes hors ligne. Passez « En ligne » pour accepter des commandes.' },
          { status: 403 }
        );
      }

      // BUG-001 : un laveur non validé par l'administration ne peut pas
      // accepter de prestations (cohérent avec le pool de notification des
      // nouvelles commandes, déjà filtré sur isVerified).
      if (isSelfAssign && !washer.isVerified) {
        return NextResponse.json(
          { error: 'Votre compte laveur est en cours de validation. Vous pourrez accepter des prestations une fois validé par SOCLINE.' },
          { status: 403 }
        );
      }

      // BUG-007 : commission espèces impayée → les NOUVELLES acceptations sont
      // bloquées (les retraits le sont déjà). Le laveur doit régulariser depuis
      // son portefeuille avant de reprendre l'activité.
      if (isSelfAssign && washer.cashDebt > 0) {
        return NextResponse.json(
          {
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
                error:
                  "Cette commande est destinée à la station partenaire sélectionnée — elle s'accepte depuis l'espace de cette station.",
              },
              { status: 403 }
            );
          }
        } else if (washer.washerType === 'STATION_OWNER') {
          return NextResponse.json(
            {
              error:
                "Cette commande est destinée aux laveurs indépendants — elle n'apparaît pas dans votre espace station.",
            },
            { status: 403 }
          );
        }
      }

      if (isSelfAssign) {
        // The washer accepts a PENDING order → assign themselves.
        // Any body washerId is IGNORED (only admins may reassign).
        assignWasherId = washer.id;
      } else if (!isOwnOrder && !isOwnCancel) {
        return NextResponse.json({ error: 'Accès non autorisé' }, { status: 403 });
      }

      if (status === 'CANCELLED') {
        if (!isOwnCancel) {
          return NextResponse.json({ error: 'Accès non autorisé' }, { status: 403 });
        }
        // BUG-005 §5.2 : motif OBLIGATOIRE — conservé dans l'historique de la
        // commande (cancelReason) et consultable par l'administration.
        const washerReason = typeof cancelReason === 'string' ? cancelReason.trim() : '';
        if (!washerReason) {
          return NextResponse.json(
            { error: 'Motif d\'annulation obligatoire (panne, urgence, indisponibilité…).' },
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
        return NextResponse.json({ error: 'Accès non autorisé' }, { status: 403 });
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
      return NextResponse.json({ error: 'Transition de statut invalide' }, { status: 400 });
    }

    // -----------------------------------------------------------------
    // Verification photos (washers only): a wash cannot START without a
    // BEFORE photo and cannot be marked COMPLETED without an AFTER photo.
    // This is the proof-of-service used by the client and the admin to
    // verify the wash really happened.
    // -----------------------------------------------------------------
    if (session.role === 'WASHER') {
      if (status === 'IN_PROGRESS' && !existingOrder.beforePhotoUrl) {
        return NextResponse.json(
          { error: 'PHOTO_REQUIRED:BEFORE', message: 'Prenez une photo de la voiture avant de commencer le lavage.' },
          { status: 400 }
        );
      }
      if (status === 'COMPLETED' && !existingOrder.afterPhotoUrl) {
        return NextResponse.json(
          { error: 'PHOTO_REQUIRED:AFTER', message: 'Prenez une photo de la voiture propre avant de terminer.' },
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
        return NextResponse.json({ error: 'Laveur non trouvé' }, { status: 400 });
      }
      updateData.washerId = washerRecord.id;
    }

    // Contrat de Partenariat SOCLINE, Article 5 : when the order is accepted,
    // freeze the commission according to the accepting washer's progressive
    // level (70 % -> 80 % partner share). The rate applied at ACCEPTED is the
    // one kept for the whole order ("Le taux n'est jamais modifié pour les
    // prestations déjà réalisées").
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
      // Commande abonnement : le total à 0 n'est PAS la valeur de la
      // prestation — le client l'a réglée en amont via son abonnement.
      // La commission est calculée sur le prix du service (basePrice).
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
    const totalPrice = existingOrder.totalPrice ?? 0;
    // -----------------------------------------------------------------
    // ABONNEMENT — la séance est validée ICI, dans la même transaction que
    // la complétion (usage VALIDATED + décompte des séances). La valeur de
    // la prestation est le prix du service (basePrice) : le laveur perçoit
    // sa part partenaire sur cette valeur, jamais 0. La plateforme détient
    // déjà l'argent de l'abonnement → jamais d'encaissement espèces.
    // -----------------------------------------------------------------
    const isSubscriptionOrder = existingOrder.isSubscriptionOrder ?? false;
    const validateSession = isCompletion && isSubscriptionOrder && !existingOrder.subscriptionValidated;
    // Commande entreprise : comme un abonnement, la valeur de la prestation est
    // le prix du service — l'entreprise la règle via son forfait mensuel.
    const isCompanyOrder = existingOrder.isCompanyOrder ?? false;
    const isPrepaid = isSubscriptionOrder || isCompanyOrder;
    const washValue = isPrepaid ? (existingOrder.basePrice ?? 0) : totalPrice;
    // Commission frozen at ACCEPTED (Contrat Article 5), clamped >= 0.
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
        data: {
          ...updateData,
          // Séance abonnement : validée automatiquement à la complétion.
          ...(validateSession
            ? { subscriptionValidated: true, subscriptionValidatedAt: new Date() }
            : {}),
        },
        include: {
          client: { select: { id: true, name: true, phone: true } },
          service: true,
          payment: true,
          washer: { include: { user: { select: { name: true, phone: true } } } },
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

      // Validation de la séance abonnement — même transaction que la
      // complétion (remplace l'ancien appel dédié /api/subscriptions/validate
      // qui contournait crédit laveur, completedJobs, notification et realtime).
      if (validateSession && updatedOrder.subscriptionId) {
        const usage = await tx.subscriptionUsage.findFirst({
          where: { orderId: updatedOrder.id },
        });
        if (usage && usage.status === 'PENDING') {
          await tx.subscriptionUsage.update({
            where: { id: usage.id },
            data: {
              status: 'VALIDATED',
              validatedAt: new Date(),
              validatedBy: updatedOrder.washerId,
            },
          });
        }
        const subscription = await tx.userSubscription.findUnique({
          where: { id: updatedOrder.subscriptionId },
        });
        if (subscription && subscription.remainingWashes > 0) {
          await tx.userSubscription.update({
            where: { id: subscription.id },
            data: {
              usedWashes: { increment: 1 },
              remainingWashes: { decrement: 1 },
            },
          });
        }
      }

      // Commande annulée : la séance engagée n'est plus due — l'usage PENDING
      // est annulé (sinon il pollue les « validations en attente » admin et
      // compte à tort dans le garde-fou de surconsommation).
      if (status === 'CANCELLED') {
        const pendingUsage = await tx.subscriptionUsage.findFirst({
          where: { orderId, status: 'PENDING' },
        });
        if (pendingUsage) {
          await tx.subscriptionUsage.update({
            where: { id: pendingUsage.id },
            data: { status: 'CANCELLED', adminNotes: 'Commande annulée' },
          });
        }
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
              // BUG-007 : échéance de régularisation (1 à 3 h) affichée
              // dans le portefeuille ; expiration → réattribution
              // automatique (scheduler commission-deadline-scheduler).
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
        // portefeuille CLIENT (sans toucher au solde — l'argent n'est jamais
        // passé par le portefeuille). Anti-doublon par recherche existante.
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
        ? washValue
        : creditResult?.washerAmount || creditResult?.stationAmount || 0
      : 0;

    // Create conversation if order is accepted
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
      isSubscriptionOrder,
      ...(isCompletion
        ? {
            washerAmount: notifiedAmount,
            paymentMethod: isCash ? 'CASH' as const : 'WALLET' as const,
            commissionAmount: creditResult?.cashDebtIncrement ?? 0,
          }
        : {}),
    });

    return NextResponse.json({ success: true, order });
  } catch (error) {
    console.error('Update order error:', error);
    return NextResponse.json({ error: 'Erreur lors de la mise à jour' }, { status: 500 });
  }
}
