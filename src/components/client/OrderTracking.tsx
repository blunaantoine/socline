'use client';

import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { ContentCarousel } from '@/components/client/ContentCarousel';
import { MediaCarousel } from '@/components/client/MediaCarousel';
import { useOrdersStore, useAuthStore } from '@/store';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { DynamicLeafletMap } from '@/components/map/DynamicLeafletMap';
import { ChatView } from '@/components/chat/ChatView';
import { CarPhoto } from '@/components/shared/CarPhoto';
import { formatScheduledLong } from '@/lib/scheduled';
import { formatPrice } from '@/lib/service-coverage';
import { openWhatsApp } from '@/lib/contact';
import {
  MapPin, Phone, MessageCircle, MessageSquare, Clock, Star, Heart,
  CheckCircle, Navigation, AlertCircle, X, ArrowLeft, Home, Loader2, Camera,
  CalendarCheck
} from 'lucide-react';
import type { Order, OrderStatus, TrackingEvent, Conversation } from '@/types';
import { isRealtimeEnabled } from '@/lib/realtime-flag';
import type { Socket } from 'socket.io-client';
import { toast } from 'sonner';

interface OrderTrackingProps {
  order: Order;
  onBack?: () => void;
}

const STATUS_CONFIG: Record<OrderStatus, { label: string; color: string; icon: typeof CheckCircle; progress: number }> = {
  PENDING: { label: 'En attente', color: 'bg-yellow-100 text-yellow-800', icon: Clock, progress: 10 },
  ACCEPTED: { label: 'Acceptée', color: 'bg-blue-100 text-blue-800', icon: CheckCircle, progress: 25 },
  EN_ROUTE: { label: 'En route', color: 'bg-blue-100 text-blue-800', icon: Navigation, progress: 50 },
  ARRIVED: { label: 'Arrivé', color: 'bg-green-100 text-green-800', icon: MapPin, progress: 75 },
  IN_PROGRESS: { label: 'En cours', color: 'bg-purple-100 text-purple-800', icon: CheckCircle, progress: 90 },
  COMPLETED: { label: 'Terminée', color: 'bg-green-100 text-green-800', icon: CheckCircle, progress: 100 },
  CANCELLED: { label: 'Annulée', color: 'bg-red-100 text-red-800', icon: X, progress: 0 },
};

// Haversine distance in kilometers between two (lat, lng) points.
function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371; // Earth radius in km
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Average city driving speed used for the ETA estimate (km/h).
const WASHER_SPEED_KMH = 25;

// Default map center (Lomé, Togo) — used when neither the order nor the
// washer has coordinates yet.
const DEFAULT_MAP_CENTER: [number, number] = [6.1725, 1.2314];

// Human-readable distance ("850 m" / "1,2 km") between the washer and the
// service location. Returns null when either position is missing.
function formatDistanceKm(km: number | null): string | null {
  if (km == null || !isFinite(km)) return null;
  if (km < 1) return `${Math.max(10, Math.round(km * 1000 / 10) * 10)} m`;
  return `${km.toFixed(1).replace('.', ',')} km`;
}

// Format a timestamp as HH:MM (fr-FR).
function formatTime(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

// Initials from a full name (e.g. "Mamadou Diop" → "MD").
function initials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .map(part => part.charAt(0).toUpperCase())
    .slice(0, 2)
    .join('') || '?';
}

export function OrderTracking({ order, onBack }: OrderTrackingProps) {
  const { updateOrder, setCurrentOrder } = useOrdersStore();
  const [washerLocation, setWasherLocation] = useState<{ lat: number; lng: number; at: string } | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  // Discussion de la commande : même conversation partagée que le laveur
  // (créée à la volée par GET /api/conversations?orderId pour les participants).
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [showChat, setShowChat] = useState(false);
  const [isOpeningChat, setIsOpeningChat] = useState(false);

  // Ouvre la discussion de la commande (identique au comportement laveur :
  // GET /api/conversations?orderId= crée la conversation si elle n'existe
  // pas encore — les deux côtés tombent donc sur la même conversation).
  const handleOpenChat = useCallback(async () => {
    if (isOpeningChat) return;
    setIsOpeningChat(true);
    try {
      const res = await fetch(`/api/conversations?orderId=${order.id}`);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.conversation) {
        setConversation(data.conversation);
        setShowChat(true);
      } else {
        toast.error(data?.error || 'Discussion indisponible pour cette commande');
      }
    } catch {
      toast.error('Erreur réseau — discussion indisponible');
    } finally {
      setIsOpeningChat(false);
    }
  }, [order.id, isOpeningChat]);

  // ---------------------------------------------------------------------
  // Realtime: socket connected to the authenticated mini-service.
  // The API emits 'order:updated' (status transitions) and the location
  // endpoint emits 'washer-location' (washer GPS) into the order room.
  // ---------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;

    const initSocket = async () => {
      // Serverless demo (Vercel): realtime disabled, polling fallbacks only.
      if (!isRealtimeEnabled()) return;

      const token = useAuthStore.getState().token;
      if (!token) {
        console.warn('[Tracking] No auth token — realtime disabled, polling only');
        return;
      }

      const { io } = await import('socket.io-client');
      if (cancelled) return;

      const socket = io('/?XTransformPort=3003', {
        transports: ['websocket'],
        reconnection: true,
        auth: { token },
      });
      socketRef.current = socket;

      socket.on('connect', () => {
        if (cancelled) return;
        socket.emit('join-order-tracking', order.id);
      });

      socket.on('order:updated', (payload: Order) => {
        if (cancelled || !payload || payload.id !== order.id) return;
        setCurrentOrder(payload);
        updateOrder(payload);
      });

      socket.on('washer-location', (payload: { orderId: string; latitude: number; longitude: number; timestamp: string }) => {
        if (cancelled || !payload || payload.orderId !== order.id) return;
        setWasherLocation({ lat: payload.latitude, lng: payload.longitude, at: payload.timestamp });
      });
    };

    initSocket();

    return () => {
      cancelled = true;
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, [order.id, setCurrentOrder, updateOrder]);

  // ---------------------------------------------------------------------
  // Fallback polling (safety net if the socket drops): light GET every 10 s
  // (same rhythm as the washer's GPS pushes) that reconciles the status AND
  // the washer position with the DB. Runs once immediately on mount so the
  // last known position shows without waiting for the first tick.
  // ---------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;

    const reconcile = async () => {
      try {
        const res = await fetch(`/api/orders/${order.id}`);
        if (!res.ok || cancelled) return;
        // The GET response carries the persisted tracking events (newest
        // first), so the washer position survives a page reload AND keeps
        // moving when the realtime socket is down (weak mobile network).
        const data = await res.json();
        if (cancelled) return;
        if (data?.success && data.order) {
          const events: TrackingEvent[] = Array.isArray(data.order.tracking)
            ? data.order.tracking
            : [];
          const lastLoc = events.find(
            (t) => t.event === 'WASHER_LOCATION' &&
              t.latitude != null && t.longitude != null
          );
          if (lastLoc && lastLoc.latitude != null && lastLoc.longitude != null) {
            const next = { lat: lastLoc.latitude, lng: lastLoc.longitude, at: lastLoc.createdAt };
            setWasherLocation((prev) => {
              // Keep whichever position is the most recent: a live socket
              // push is never overwritten by an older persisted one.
              if (prev && new Date(prev.at).getTime() >= new Date(next.at).getTime()) return prev;
              return next;
            });
          }
          if (data.order.status !== order.status) {
            setCurrentOrder(data.order);
            updateOrder(data.order);
          }
        }
      } catch {
        // Network hiccup — next tick will retry.
      }
    };

    reconcile();
    const interval = setInterval(reconcile, 10000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [order.id, order.status, setCurrentOrder, updateOrder]);

  const config = STATUS_CONFIG[order.status];
  const StatusIcon = config.icon;

  // ---------------------------------------------------------------------
  // Live map: client marker (service location) + washer marker (last known
  // GPS from the socket stream or hydrated tracking history).
  // ---------------------------------------------------------------------
  const orderCoords: [number, number] | null =
    order.latitude != null && order.longitude != null
      ? [order.latitude, order.longitude]
      : null;

  // BUG-005 : commande EN STATION — marqueur STATION (la carte le supporte
  // déjà) + centrage sur la station : le client se rend À la station, il
  // n'attend personne chez lui.
  const stationCoords: [number, number] | null =
    order.station?.latitude != null && order.station?.longitude != null
      ? [order.station.latitude, order.station.longitude]
      : null;
  const isStationOrder = Boolean(order.stationId) || order.isHomeService === false;

  const mapMarkers = useMemo(() => {
    const list: { id: string; type: 'CLIENT' | 'WASHER' | 'STATION'; position: [number, number]; label?: string }[] = [];
    if (orderCoords) {
      list.push({ id: 'client', type: 'CLIENT', position: orderCoords, label: isStationOrder ? 'Point de rendez-vous' : 'Adresse du lavage' });
    }
    if (stationCoords) {
      list.push({
        id: 'station',
        type: 'STATION',
        position: stationCoords,
        label: order.station?.name || 'Station partenaire',
      });
    }
    if (washerLocation) {
      list.push({
        id: 'washer',
        type: 'WASHER',
        position: [washerLocation.lat, washerLocation.lng],
        label: 'Laveur',
      });
    }
    return list;
  }, [orderCoords, stationCoords, washerLocation, isStationOrder, order.station?.name]);

  const mapCenter: [number, number] =
    stationCoords ??
    (orderCoords ?? (washerLocation ? [washerLocation.lat, washerLocation.lng] : DEFAULT_MAP_CENTER));

  // ETA: only with a real washer position AND order coordinates.
  const washerDistanceKm =
    washerLocation && orderCoords
      ? haversineKm(washerLocation.lat, washerLocation.lng, orderCoords[0], orderCoords[1])
      : null;
  const washerDistanceLabel = formatDistanceKm(washerDistanceKm);

  const etaMinutes =
    washerDistanceKm != null
      ? Math.max(1, Math.round((washerDistanceKm / WASHER_SPEED_KMH) * 60))
      : null;

  // Cancel the order (client, while PENDING/ACCEPTED).
  const handleCancel = async () => {
    if (isCancelling) return;
    setIsCancelling(true);
    try {
      const res = await fetch('/api/orders', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: order.id, status: 'CANCELLED' }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        toast.error(data?.error || 'Impossible d\u2019annuler la commande');
        return;
      }
      // The socket / polling reconciles the UI from the server response.
      if (data.order) {
        setCurrentOrder(data.order);
        updateOrder(data.order);
      }
    } catch {
      toast.error('Erreur réseau lors de l\u2019annulation');
    } finally {
      setIsCancelling(false);
      setConfirmCancel(false);
    }
  };

  if (order.status === 'COMPLETED') {
    return <OrderCompleted order={order} onBack={onBack} onGoHome={() => setCurrentOrder(null)} />;
  }

  const washer = order.washer;

  // ---------------------------------------------------------------------
  // BUG-005 / BUG-010 : messages distincts selon le parcours —
  //   commande en station   → informations de la station (jamais « Recherche
  //                           d'un laveur » alors que le client va à la station)
  //   laveur présélectionné → « Demande envoyée au laveur » (+ son nom)
  //   prestation planifiée  → « Prestation programmée »
  //   sinon                 → « Recherche d'un laveur »
  // ---------------------------------------------------------------------
  const pendingTitle = isStationOrder
    ? 'Votre rendez-vous en station'
    : order.washerId
      ? 'Demande envoyée au laveur'
      : order.scheduledAt
        ? 'Prestation programmée'
        : "Recherche d'un laveur";
  const pendingBody = isStationOrder
    ? order.deliveryMode === 'PICKUP'
      ? 'Un chauffeur identifié va récupérer votre véhicule pour le conduire à la station.'
      : `Présentez-vous à la station ${order.station?.name ?? 'sélectionnée'} — l'itinéraire est ci-dessous.`
    : order.washerId
      ? `${'Le laveur sélectionné'} a reçu votre demande — il doit l'accepter pour confirmer la prestation.`
      : order.scheduledAt
        ? `Prestation prévue ${formatScheduledLong(order.scheduledAt) || ''} — en attente d'un laveur.`
        : 'Nous recherchons un laveur disponible près de vous...';
  // ÉVOLUTION-005 : emplacement publicitaire adapté à l'étape du suivi.
  const trackingAdSlot =
    order.status === 'PENDING' || order.status === 'ACCEPTED'
      ? 'TRACKING_ACCEPTED'
      : order.status === 'EN_ROUTE' || order.status === 'ARRIVED'
        ? 'TRACKING_EN_ROUTE'
        : order.status === 'IN_PROGRESS'
          ? 'TRACKING_WASHING'
          : null;

  // Itinéraire vers la station (Google Maps — directions).
  const stationDirectionsUrl = stationCoords
    ? `https://www.google.com/maps/dir/?api=1&destination=${stationCoords[0]},${stationCoords[1]}`
    : order.station?.address
      ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(order.station.address)}`
      : null;

  return (
    <div className="flex-1 flex flex-col bg-[#FAFAFA] relative">
      {/* Android Status Bar */}
      <div className="h-6 bg-[#FF9800] hidden md:flex items-center justify-between px-4 flex-shrink-0 sticky top-0 z-50">
        <span className="text-white text-xs font-medium">9:41</span>
        <div className="flex items-center gap-1">
          <div className="flex items-end gap-0.5">
            <div className="w-1 h-1 bg-white rounded-sm"></div>
            <div className="w-1 h-2 bg-white rounded-sm"></div>
            <div className="w-1 h-3 bg-white rounded-sm"></div>
            <div className="w-1 h-4 bg-white rounded-sm"></div>
          </div>
          <div className="w-5 h-2.5 border border-white rounded-sm ml-1 relative">
            <div className="absolute inset-0.5 bg-white rounded-sm" style={{ width: '70%' }}></div>
          </div>
        </div>
      </div>

      {/* Header with Back Button */}
      <div className="bg-white border-b border-[#E0E0E0] px-4 py-3 flex items-center gap-3 flex-shrink-0 sticky top-0 md:top-6 z-40 max-md:pt-[calc(0.75rem+max(env(safe-area-inset-top),var(--safe-area-inset-top,0px)))]">
        <button onClick={onBack} className="p-1 -ml-1">
          <ArrowLeft className="w-5 h-5 text-[#212121]" />
        </button>
        <div className="flex-1">
          <h1 className="font-semibold text-[#212121]">Suivi de commande</h1>
          <p className="text-xs text-[#757575]">{order.orderNumber}</p>
        </div>
      </div>

      {/* Live map — real Leaflet map (client + washer markers) when the order
          or the washer has coordinates; graceful placeholder otherwise.
          GRANDE hauteur : le client doit pouvoir suivre le déplacement du
          laveur à l'œil nu. */}
      <div className="h-[45dvh] max-h-[420px] min-h-[280px] relative flex-shrink-0">
        {(orderCoords || washerLocation) ? (
          <DynamicLeafletMap
            center={mapCenter}
            zoom={14}
            height="100%"
            className="h-full"
            markers={mapMarkers}
            fitToMarkers
            // Haut : badge de statut + heures ; bas : encadrés distance / arrivée estimée
            fitPadding={{ top: 110, bottom: 170, side: 48 }}
          />
        ) : (
          <div className="h-full bg-gradient-to-br from-blue-100 to-green-100">
            <div className="absolute inset-0 flex items-center justify-center">
              <div className="text-center">
                <Navigation className="w-12 h-12 text-blue-600 mx-auto mb-2 animate-bounce" />
                <p className="text-gray-600">Carte en temps réel</p>
                <p className="text-xs text-gray-500 mt-1">Position indisponible pour cette commande</p>
              </div>
            </div>
          </div>
        )}

        {/* Status Badge — décalé à droite des boutons de zoom de la carte (+/−,
            en haut à gauche) qu'il recouvrait ; pointer-events-none pour que
            la carte reste déplaçable sous le bandeau. */}
        <div className="absolute top-4 left-[60px] right-4 z-[900] pointer-events-none">
          <Badge className={`${config.color} text-base px-4 py-2`}>
            <StatusIcon className="w-4 h-4 mr-2" />
            {config.label}
          </Badge>
          {/* Real order timestamps (subtle) */}
          {(order.acceptedAt || order.startedAt || order.completedAt) && (
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
              {order.acceptedAt && (
                <span className="text-[11px] bg-white/80 rounded-full px-2 py-0.5 text-[#616161]">
                  Acceptée à {formatTime(order.acceptedAt)}
                </span>
              )}
              {order.startedAt && (
                <span className="text-[11px] bg-white/80 rounded-full px-2 py-0.5 text-[#616161]">
                  Départ à {formatTime(order.startedAt)}
                </span>
              )}
              {order.completedAt && (
                <span className="text-[11px] bg-white/80 rounded-full px-2 py-0.5 text-[#616161]">
                  Terminée à {formatTime(order.completedAt)}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Panneaux d'information du laveur — empilés dans UN SEUL conteneur
            (jamais de superposition : distance, ETA et attente se rangent
            proprement les uns sous les autres). */}
        <div className="absolute bottom-4 left-4 right-4 z-[900] flex flex-col gap-2 pointer-events-none">
          {order.status === 'EN_ROUTE' && !washerLocation && (
            <div className="bg-white rounded-lg p-3 shadow-lg">
              <div className="flex items-center gap-2">
                <Loader2 className="w-4 h-4 text-blue-600 animate-spin flex-shrink-0" />
                <span className="text-sm text-[#616161]">En attente de la position du laveur…</span>
              </div>
            </div>
          )}

          {washerLocation && (
            <div className="bg-white rounded-lg p-3 shadow-lg">
              <div className="flex items-center gap-2">
                <MapPin className="w-4 h-4 text-green-600 flex-shrink-0" />
                <div className="text-sm">
                  <span className="font-medium text-[#212121]">
                    {washerDistanceLabel
                      ? `Le laveur est à ${washerDistanceLabel}${order.status === 'EN_ROUTE' ? ' de vous' : ''}`
                      : 'Position du laveur reçue'}
                  </span>
                  <span className="block text-xs text-[#757575]">
                    Mise à jour à {formatTime(washerLocation.at)}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Estimated arrival from the real washer position */}
          {order.status === 'EN_ROUTE' && etaMinutes !== null && (
            <div className="bg-white rounded-lg p-3 shadow-lg border border-blue-100">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Clock className="w-5 h-5 text-blue-600" />
                  <span className="font-medium">Arrivée estimée</span>
                </div>
                <span className="text-xl font-bold text-blue-600">~{etaMinutes} min</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Progress Steps - Android Stepper Style */}
      <div className="bg-white px-4 py-4 border-b border-[#E0E0E0]">
        <div className="flex items-center justify-between">
          {[
            { status: 'PENDING', label: 'Commande', icon: Clock },
            { status: 'ACCEPTED', label: 'Acceptée', icon: CheckCircle },
            { status: 'EN_ROUTE', label: 'En route', icon: Navigation },
            { status: 'ARRIVED', label: 'Arrivé', icon: MapPin },
            { status: 'IN_PROGRESS', label: 'En cours', icon: CheckCircle },
          ].map((item, index) => {
            const statusOrder = ['PENDING', 'ACCEPTED', 'EN_ROUTE', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED'];
            const currentIndex = statusOrder.indexOf(order.status);
            const itemIndex = statusOrder.indexOf(item.status);
            const isActive = order.status === item.status ||
              (order.status === 'COMPLETED' && item.status === 'IN_PROGRESS');
            const isPast = itemIndex < currentIndex || order.status === 'COMPLETED';
            const Icon = item.icon;

            return (
              <div key={item.status} className="flex items-center flex-1">
                <div className="flex flex-col items-center">
                  <div
                    className={`w-7 h-7 rounded-full flex items-center justify-center transition-all ${
                      isActive
                        ? 'bg-[#C2410C] text-white shadow-lg shadow-[#FF9800]/30'
                        : isPast
                        ? 'bg-[#4CAF50] text-white'
                        : 'bg-[#E0E0E0] text-[#9E9E9E]'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                  </div>
                  <span className={`text-[9px] mt-0.5 font-medium whitespace-nowrap ${
                    isActive ? 'text-[#C2410C]' : isPast ? 'text-[#4CAF50]' : 'text-[#9E9E9E]'
                  }`}>
                    {item.label}
                  </span>
                </div>
                {index < 4 && (
                  <div className={`flex-1 h-0.5 mx-0.5 transition-all ${
                    isPast ? 'bg-[#4CAF50]' : 'bg-[#E0E0E0]'
                  }`} />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Order Details */}
      <div className="flex-1 overflow-y-auto pb-[calc(7rem+max(env(safe-area-inset-bottom),var(--safe-area-inset-bottom,0px)))] p-4 space-y-4">
        {/* Service Info */}
        <Card>
          <CardContent className="p-4">
            <div className="flex justify-between items-center">
              <div>
                <h3 className="font-semibold">{order.service.name}</h3>
                <p className="text-sm text-gray-500">{order.address}</p>
              </div>
              {order.isCompanyOrder ? (
                <span className="text-sm font-bold text-[#1B5E20] bg-[#E8F5E9] rounded-full px-3 py-1">
                  🏢 {order.company?.name || 'Entreprise'}
                </span>
              ) : order.isSubscriptionOrder ? (
                <span className="text-sm font-bold text-purple-700 bg-purple-100 rounded-full px-3 py-1">
                  👑 Séance abonnement
                </span>
              ) : (
                <span className="text-xl font-bold text-blue-600">
                  {formatPrice(order.totalPrice)}
                </span>
              )}
            </div>
          </CardContent>
        </Card>

        {/* Vehicle being washed — matches what the washer sees */}
        {order.car && (
          <Card>
            <CardContent className="p-4">
              <div className="flex items-center gap-3">
                {order.car.photo ? (
                  <img
                    src={order.car.photo}
                    alt={`Voiture ${order.car.plateNumber}`}
                    className="w-14 h-14 rounded-xl object-cover border flex-shrink-0"
                  />
                ) : (
                  <CarPhoto
                    alt={`Photo du véhicule ${order.car.plateNumber}`}
                    className="w-14 h-14 rounded-xl border"
                  />
                )}
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-[#212121]">
                    {[order.car.brand, order.car.model].filter(Boolean).join(' ') || 'Votre véhicule'}
                  </p>
                  <p className="text-xs text-gray-500">{order.car.color}{order.car.year ? ` • ${order.car.year}` : ''}</p>
                  <Badge variant="outline" className="mt-0.5 font-mono text-xs">{order.car.plateNumber}</Badge>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Washer Info — real assigned washer (hidden while none assigned) */}
        {order.status !== 'PENDING' && washer && (
          <Card>
            <CardContent className="p-4">
              {/* Identité */}
              <div className="flex items-center gap-3">
                <Avatar className="w-12 h-12 flex-shrink-0">
                  <AvatarFallback className="bg-gradient-to-br from-blue-400 to-green-400 text-white text-lg">
                    {initials(washer.user?.name || 'Laveur')}
                  </AvatarFallback>
                </Avatar>
                <div className="flex-1 min-w-0">
                  <h3 className="font-semibold truncate">{washer.user?.name || 'Laveur Socline'}</h3>
                  <div className="flex items-center gap-1 min-w-0">
                    <Star className="w-4 h-4 text-yellow-400 fill-yellow-400 flex-shrink-0" />
                    <span className="text-sm">{washer.rating != null ? washer.rating.toFixed(1) : '—'}</span>
                    <span className="text-gray-300 mx-1">•</span>
                    <span className="text-sm text-gray-500 truncate">{washer.completedJobs ?? 0} lavages</span>
                  </div>
                </div>
              </div>
              {/* Actions de contact — grille pleine largeur : aucun débordement
                  même sur petits écrans (le trio en rangée serrée débordait). */}
              <div className="grid grid-cols-3 gap-2 mt-3">
                {/* Appel : ouvre le composeur du téléphone avec le numéro du laveur */}
                <Button
                  variant="outline"
                  className="h-10 text-xs font-semibold gap-1.5 px-2"
                  aria-label="Appeler le laveur"
                  disabled={!washer.user?.phone}
                  onClick={() => washer.user?.phone && window.open(`tel:${washer.user.phone}`, '_self')}
                >
                  <Phone className="w-4 h-4 flex-shrink-0" />
                  Appeler
                </Button>
                {/* WhatsApp : ouvre une discussion WhatsApp pré-remplie avec le
                    numéro du laveur (repli fiable si l'appel ne passe pas). */}
                <Button
                  variant="outline"
                  className="h-10 text-xs font-semibold gap-1.5 px-2 border-[#167D4A] text-[#167D4A] hover:bg-[#167D4A] hover:text-white"
                  aria-label="Contacter le laveur sur WhatsApp"
                  disabled={!washer.user?.phone}
                  onClick={() => openWhatsApp(
                    washer.user?.phone,
                    `Bonjour, je vous contacte au sujet de ma commande Socline ${order.orderNumber}.`
                  )}
                >
                  <MessageSquare className="w-4 h-4 flex-shrink-0" />
                  WhatsApp
                </Button>
                {/* Discussion : ouvre la conversation temps réel de la commande
                    (la même que celle du laveur). */}
                <Button
                  variant="outline"
                  className="h-10 text-xs font-semibold gap-1.5 px-2"
                  aria-label="Ouvrir la discussion"
                  onClick={handleOpenChat}
                  disabled={isOpeningChat}
                >
                  {isOpeningChat
                    ? <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" />
                    : <MessageCircle className="w-4 h-4 flex-shrink-0" />}
                  Message
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {/* BUG-005 : fiche station + itinéraire — visible à chaque étape */}
        {isStationOrder && order.station && (
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
            <div className="flex items-center gap-2 text-blue-800">
              <MapPin className="w-5 h-5" />
              <span className="font-medium">{order.station.name}</span>
            </div>
            <p className="text-sm text-blue-700 mt-1">{order.station.address}</p>
            {order.station.phone && (
              <p className="text-sm text-blue-700">☎ {order.station.phone}</p>
            )}
            {order.deliveryMode === 'PICKUP' ? (
              <p className="text-sm text-blue-700 mt-1">
                🧑‍✈️ Récupération à votre adresse
                {order.pickupFee ? ` — convoyage ${order.pickupFee.toLocaleString('fr-FR')} XOF` : ' — convoyage offert'}
              </p>
            ) : stationDirectionsUrl ? (
              <a
                href={stationDirectionsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 mt-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold px-4 py-2 rounded-lg"
              >
                <MapPin className="w-4 h-4" />
                Itinéraire vers la station →
              </a>
            ) : null}
          </div>
        )}

        {/* BUG-010 : laveur ayant refusé la demande — le client est informé
            et peut choisir une autre solution (rapport §BUG-010). */}
        {order.status === 'CANCELLED' && (order as any).cancelledBy === 'WASHER' && (
          <div className="bg-orange-50 border border-orange-200 rounded-lg p-4 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-orange-600 flex-shrink-0 mt-0.5" />
            <div>
              <p className="font-medium text-orange-800">Demande refusée par le laveur</p>
              <p className="text-sm text-orange-700">
                {washer?.user?.name || 'Le laveur'} n&apos;est pas disponible. Vous pouvez choisir un autre
                laveur ou lancer une recherche générale depuis l&apos;accueil.
              </p>
            </div>
          </div>
        )}

        {/* RÈGLE 2026-12 : statut du remboursement (commande annulée payée
            par portefeuille) — la demande est validée par l'administration
            avant d'être crédée. Espèces/prépayé → aucun bloc affiché. */}
        {order.status === 'CANCELLED' && (order as any).refundAmount > 0 && (
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 flex items-start gap-3">
            {((order as any).refundStatus ?? 'PENDING') === 'PENDING' ? (
              <>
                <Clock className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium text-blue-800">Remboursement en attente de validation</p>
                  <p className="text-sm text-blue-700">
                    {Math.round((order as any).refundAmount).toLocaleString('fr-FR')} XOF seront crédités sur
                    votre portefeuille dès que l&apos;administration SOCLINE aura validé la demande.
                  </p>
                </div>
              </>
            ) : (order as any).refundStatus === 'APPROVED' ? (
              <>
                <CheckCircle className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium text-green-800">Remboursement validé</p>
                  <p className="text-sm text-green-700">
                    {Math.round((order as any).refundAmount).toLocaleString('fr-FR')} XOF ont été crédités sur
                    votre portefeuille.
                  </p>
                </div>
              </>
            ) : (
              <>
                <AlertCircle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium text-red-800">Remboursement non validé</p>
                  <p className="text-sm text-red-700">
                    Votre demande de {Math.round((order as any).refundAmount).toLocaleString('fr-FR')} XOF
                    n&apos;a pas été validée par l&apos;administration. Contactez le support pour toute question.
                  </p>
                </div>
              </>
            )}
          </div>
        )}

        {/* Actions */}
        {order.status === 'PENDING' && (
          <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-yellow-600 flex-shrink-0 mt-0.5" />
            <div>
              <p className="font-medium text-yellow-800">{pendingTitle}</p>
              <p className="text-sm text-yellow-700">{pendingBody}</p>
            </div>
          </div>
        )}

        {/* CORRECTION PUBLICITÉ 2027-01 : GRANDES bannières horizontales
            (mêmes dimensions/comportement que l'accueil) administrées depuis
            Plus → Contenus & Publicités, selon l'étape du suivi. Composant
            invisible tant qu'aucune slide n'est publiée pour l'emplacement. */}
        {trackingAdSlot && <MediaCarousel slot={trackingAdSlot} adminOnly />}

        {/* Rendez-vous planifié confirmé par le laveur (option C) */}
        {order.status === 'ACCEPTED' && order.scheduledAt && (
          <div className="bg-green-50 border border-green-200 rounded-lg p-4 flex items-start gap-3">
            <CalendarCheck className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
            <div>
              <p className="font-medium text-green-800">Rendez-vous confirmé</p>
              <p className="text-sm text-green-700">
                {order.washer?.user?.name || 'Votre laveur'} passera {formatScheduledLong(order.scheduledAt) || ''} à : {order.address || 'adresse convenue'}.
              </p>
            </div>
          </div>
        )}

        {order.status === 'ARRIVED' && (
          <div className="bg-green-50 border border-green-200 rounded-lg p-4">
            <div className="flex items-center gap-2 text-green-800">
              <MapPin className="w-5 h-5" />
              <span className="font-medium">Le laveur est arrivé!</span>
            </div>
            <p className="text-sm text-green-700 mt-1">
              Il vous attend à l&apos;adresse indiquée.
            </p>
          </div>
        )}

        {order.status === 'IN_PROGRESS' && (
          <div className="bg-purple-50 border border-purple-200 rounded-lg p-4">
            <div className="flex items-center gap-2 text-purple-800">
              <CheckCircle className="w-5 h-5" />
              <span className="font-medium">Lavage en cours</span>
            </div>
            <p className="text-sm text-purple-700 mt-1">
              Durée estimée: ~{order.service.duration} minutes
            </p>
          </div>
        )}
      </div>

      {/* BUG-009 : annulation alignée sur l'API (PENDING → IN_PROGRESS) avec
          CONFIRMATION avant l'action — le bouton redevenait invisible dès
          EN_ROUTE alors que l'API l'autorise (frais selon avancement). */}
      {['PENDING', 'ACCEPTED', 'EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(order.status) && (
        <div className="px-4 pb-[calc(1rem+max(env(safe-area-inset-bottom),var(--safe-area-inset-bottom,0px)))]">
          {!confirmCancel ? (
            <Button
              variant="outline"
              className="w-full h-12 border-red-200 text-red-600 hover:bg-red-50"
              onClick={() => setConfirmCancel(true)}
              disabled={isCancelling}
            >
              {isCancelling && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              {isCancelling ? 'Annulation...' : 'Annuler la commande'}
            </Button>
          ) : (
            <div className="bg-red-50 border border-red-200 rounded-lg p-3 space-y-2">
              <p className="text-sm text-red-700">
                Confirmer l&apos;annulation ? Selon l&apos;avancement de la prestation, des frais de
                déplacement peuvent s&apos;appliquer ; le montant remboursé revient sur votre portefeuille.
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  className="flex-1 h-10"
                  onClick={() => setConfirmCancel(false)}
                  disabled={isCancelling}
                >
                  Non, garder ma commande
                </Button>
                <Button
                  className="flex-1 h-10 bg-red-600 hover:bg-red-700 text-white"
                  onClick={handleCancel}
                  disabled={isCancelling}
                >
                  {isCancelling ? 'Annulation...' : 'Oui, annuler'}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Discussion temps réel de la commande — plein écran par-dessus le suivi,
          même conversation partagée que le côté laveur. FIXED (et pas absolute) :
          le conteneur de suivi dépasse la hauteur de l'écran et scrolle — un
          overlay absolute suivait le scroll et laissait apparaître carte et
          étapes « mélangées » au chat. Fixed couvre le viewport, le header et
          l'input restent toujours visibles (même clavier Android ouvert).
          z-index > 1000 : au-dessus des panneaux de carte (z-900) et Leaflet. */}
      {showChat && conversation && (
        <div className="fixed inset-0 z-[1100] bg-[#FAFAFA] flex flex-col">
          <ChatView
            conversation={conversation}
            onBack={() => setShowChat(false)}
          />
        </div>
      )}
    </div>
  );
}

// Order Completed Component
function OrderCompleted({ order, onBack, onGoHome }: { order: Order; onBack?: () => void; onGoHome: () => void }) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [favorite, setFavorite] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmitReview = async () => {
    if (rating === 0 || isSubmitting) return;
    setIsSubmitting(true);
    try {
      const res = await fetch(`/api/orders/${order.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rating, comment: comment.trim() || undefined, favorite }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        toast.error(data?.error || "Impossible d'envoyer votre avis");
        return;
      }
      toast.success(
        favorite
          ? 'Merci ! Votre avis est enregistré et le laveur ajouté à vos favoris ❤️'
          : 'Merci pour votre avis ⭐'
      );
      setSubmitted(true);
    } catch {
      toast.error('Erreur réseau — avis non envoyé');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (submitted) {
    return (
      <div className="flex-1 flex flex-col bg-[#FAFAFA]">
        {/* Android Status Bar */}
        <div className="h-6 bg-[#FF9800] hidden md:flex items-center justify-between px-4 flex-shrink-0 sticky top-0 z-50">
          <span className="text-white text-xs font-medium">9:41</span>
          <div className="flex items-center gap-1">
            <div className="flex items-end gap-0.5">
              <div className="w-1 h-1 bg-white rounded-sm"></div>
              <div className="w-1 h-2 bg-white rounded-sm"></div>
              <div className="w-1 h-3 bg-white rounded-sm"></div>
              <div className="w-1 h-4 bg-white rounded-sm"></div>
            </div>
            <div className="w-5 h-2.5 border border-white rounded-sm ml-1 relative">
              <div className="absolute inset-0.5 bg-white rounded-sm" style={{ width: '70%' }}></div>
            </div>
          </div>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center p-4 gap-4">
          <Card className="max-w-md w-full text-center border-0 shadow-lg">
            <CardContent className="p-8">
              <div className="w-20 h-20 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <CheckCircle className="w-10 h-10 text-green-600" />
              </div>
              <h2 className="text-2xl font-bold mb-2 text-[#212121]">Merci!</h2>
              <p className="text-[#757575] mb-4">
                Votre avis a été enregistré. À bientôt sur Socline!
              </p>
              <Button onClick={onGoHome} className="w-full h-12 bg-[#C2410C] hover:bg-[#9A3412] rounded-xl">
                <Home className="w-4 h-4 mr-2" />
                Retour à l&apos;accueil
              </Button>
            </CardContent>
          </Card>
          {/* GRANDES bannières après confirmation/paiement (slot TRACKING_DONE). */}
          <div className="w-full max-w-md">
            <MediaCarousel slot="TRACKING_DONE" adminOnly />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col bg-[#FAFAFA]">
      {/* Android Status Bar */}
      <div className="h-6 bg-[#FF9800] hidden md:flex items-center justify-between px-4 flex-shrink-0 sticky top-0 z-50">
        <span className="text-white text-xs font-medium">9:41</span>
        <div className="flex items-center gap-1">
          <div className="flex items-end gap-0.5">
            <div className="w-1 h-1 bg-white rounded-sm"></div>
            <div className="w-1 h-2 bg-white rounded-sm"></div>
            <div className="w-1 h-3 bg-white rounded-sm"></div>
            <div className="w-1 h-4 bg-white rounded-sm"></div>
          </div>
          <div className="w-5 h-2.5 border border-white rounded-sm ml-1 relative">
            <div className="absolute inset-0.5 bg-white rounded-sm" style={{ width: '70%' }}></div>
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto pb-[calc(7rem+max(env(safe-area-inset-bottom),var(--safe-area-inset-bottom,0px)))] p-4">
        <div className="max-w-md mx-auto space-y-4">
          {/* Back Button */}
          {onBack && (
            <button onClick={onBack} className="flex items-center gap-2 text-[#757575] mb-2">
              <ArrowLeft className="w-5 h-5" />
              <span>Retour</span>
            </button>
          )}

          {/* Success Card */}
          <Card className="border-0 shadow-lg">
            <CardContent className="p-6 text-center">
              <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-3">
                <CheckCircle className="w-8 h-8 text-green-600" />
              </div>
              <h2 className="text-xl font-bold mb-1 text-[#212121]">Lavage terminé!</h2>
              <p className="text-[#757575] text-sm">
                Votre véhicule est propre et brillant.
              </p>
              <div className="mt-3 p-3 bg-[#F5F5F5] rounded-xl">
                <div className="text-xs text-[#757575]">
                  {order.isCompanyOrder
                    ? 'Lavage pris en charge par votre entreprise'
                    : order.isSubscriptionOrder
                    ? 'Prestation réglée via votre abonnement'
                    : order.payment?.method === 'CASH' ? 'À payer en espèces' : 'Total payé'}
                </div>
                {order.isCompanyOrder ? (
                  <div className="text-lg font-bold text-[#1B5E20]">
                    🏢 {order.company?.name || 'Entreprise'}
                  </div>
                ) : order.isSubscriptionOrder ? (
                  <div className="text-lg font-bold text-purple-700">
                    👑 Séance abonnement
                  </div>
                ) : (
                  <div className="text-xl font-bold text-[#C2410C]">
                    {formatPrice(order.totalPrice)}
                  </div>
                )}
                {order.payment?.method === 'CASH' && (
                  <p className="text-xs text-[#E65100] mt-1">💵 Réglez ce montant au laveur.</p>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Verification photos — proof of service (before/after) */}
          {(order.beforePhotoUrl || order.afterPhotoUrl) && (
            <Card className="border-0 shadow-lg">
              <CardContent className="p-4">
                <h3 className="font-semibold mb-3 text-[#212121] flex items-center gap-2">
                  <Camera className="w-4 h-4 text-[#C2410C]" />
                  Photos de vérification
                </h3>
                <div className="grid grid-cols-2 gap-3">
                  {order.beforePhotoUrl && (
                    <div>
                      <img
                        src={order.beforePhotoUrl}
                        alt="Voiture avant le lavage"
                        className="w-full h-28 object-cover rounded-lg border"
                      />
                      <p className="text-xs text-center text-[#757575] mt-1">Avant le lavage</p>
                    </div>
                  )}
                  {order.afterPhotoUrl && (
                    <div>
                      <img
                        src={order.afterPhotoUrl}
                        alt="Voiture après le lavage"
                        className="w-full h-28 object-cover rounded-lg border"
                      />
                      <p className="text-xs text-center text-[#757575] mt-1">Après le lavage</p>
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Rating Card */}
          {!order.review && (
            <Card className="border-0 shadow-lg">
              <CardContent className="p-4">
                <h3 className="font-semibold mb-3 text-center text-[#212121]">Notez votre expérience</h3>

                <div className="flex justify-center gap-2 mb-4">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      onClick={() => setRating(star)}
                      className="transition-transform hover:scale-110"
                      aria-label={`Noter ${star} étoile${star > 1 ? 's' : ''}`}
                    >
                      <Star
                        className={`w-8 h-8 ${
                          star <= rating
                            ? 'text-yellow-400 fill-yellow-400'
                            : 'text-gray-300'
                        }`}
                      />
                    </button>
                  ))}
                </div>

                <textarea
                  placeholder="Laissez un commentaire (optionnel)"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  className="w-full p-3 border border-[#E0E0E0] rounded-xl resize-none h-20 text-sm focus:outline-none focus:border-[#FF9800]"
                />

                {/* Favorite washer toggle */}
                {order.washer && (
                  <button
                    type="button"
                    onClick={() => setFavorite((v) => !v)}
                    className={`w-full mt-3 flex items-center justify-center gap-2 rounded-xl border-2 py-3 transition-all ${
                      favorite
                        ? 'border-red-300 bg-red-50 text-red-600'
                        : 'border-[#E0E0E0] bg-white text-[#757575]'
                    }`}
                    aria-pressed={favorite}
                  >
                    <Heart className={`w-5 h-5 ${favorite ? 'fill-red-500 text-red-500' : ''}`} />
                    <span className="text-sm font-medium">
                      {favorite
                        ? `${order.washer.user?.name || 'Ce laveur'} est dans vos favoris`
                        : `Ajouter ${order.washer.user?.name || 'ce laveur'} en favori`}
                    </span>
                  </button>
                )}

                <Button
                  className="w-full h-12 bg-[#C2410C] hover:bg-[#9A3412] rounded-xl mt-3"
                  onClick={handleSubmitReview}
                  disabled={rating === 0 || isSubmitting}
                >
                  {isSubmitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  {isSubmitting ? 'Envoi…' : 'Envoyer mon avis'}
                </Button>
              </CardContent>
            </Card>
          )}

          {/* CORRECTION PUBLICITÉ 2027-01 : GRANDES bannières horizontales
              APRÈS le paiement/la fin de la commande (slot TRACKING_DONE) —
              mêmes dimensions, comportement et responsive que l'accueil.
              Administrées depuis Plus → Contenus & Publicités ; invisible
              tant qu'aucune slide n'est publiée pour cet emplacement. */}
          <MediaCarousel slot="TRACKING_DONE" adminOnly />
        </div>
      </div>
    </div>
  );
}
