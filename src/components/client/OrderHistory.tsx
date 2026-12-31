'use client';

import { useState, useEffect } from 'react';
import { useAuthStore } from '@/store';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { VisuallyHidden } from '@/components/ui/visually-hidden';
import {
  Clock, CheckCircle, X, ChevronRight, Star, Zap, Droplets, Sparkles, Crown,
  MapPin, User, Car, Calendar, CreditCard, Phone, MessageCircle, RefreshCw,
  Loader2, ArrowLeft, Copy, ExternalLink
} from 'lucide-react';
import type { Order, OrderStatus } from '@/types';
import { formatScheduledShort } from '@/lib/scheduled';
import { formatPrice } from '@/lib/service-coverage';
import { toast } from 'sonner';
import { parseJsonResponse } from '@/lib/json-helper';

const STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING: 'En attente',
  ACCEPTED: 'Acceptée',
  EN_ROUTE: 'En route',
  ARRIVED: 'Arrivé',
  IN_PROGRESS: 'En cours',
  COMPLETED: 'Terminée',
  CANCELLED: 'Annulée',
};

const STATUS_COLORS: Record<OrderStatus, string> = {
  PENDING: 'bg-yellow-100 text-yellow-800',
  ACCEPTED: 'bg-blue-100 text-blue-800',
  EN_ROUTE: 'bg-blue-100 text-blue-800',
  ARRIVED: 'bg-green-100 text-green-800',
  IN_PROGRESS: 'bg-purple-100 text-purple-800',
  COMPLETED: 'bg-green-100 text-green-800',
  CANCELLED: 'bg-red-100 text-red-800',
};

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  WALLET: 'Portefeuille',
  CASH: 'Espèces',
};

const PAYMENT_STATUS_COLORS: Record<string, string> = {
  PENDING: 'text-yellow-600',
  COMPLETED: 'text-green-600',
  FAILED: 'text-red-600',
  REFUNDED: 'text-blue-600',
};

export function OrderHistory() {
  const { user } = useAuthStore();
  const [activeTab, setActiveTab] = useState('all');
  const [orders, setOrders] = useState<Order[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [showDetails, setShowDetails] = useState(false);

  // Fetch orders from API
  useEffect(() => {
    const fetchOrders = async () => {
      if (!user?.id) return;
      
      setIsLoading(true);
      try {
        const res = await fetch(`/api/orders?userId=${user.id}&role=CLIENT`);
        const data = await parseJsonResponse<any>(res);
        if (!data) return;

        if (data.success && data.orders) {
          setOrders(data.orders);
        }
      } catch (error) {
        console.error('Error fetching orders:', error);
      } finally {
        setIsLoading(false);
      }
    };

    fetchOrders();
  }, [user?.id]);

  const filteredOrders = orders.filter((order) => {
    if (activeTab === 'all') return true;
    if (activeTab === 'active') return ['PENDING', 'ACCEPTED', 'EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(order.status);
    if (activeTab === 'completed') return order.status === 'COMPLETED';
    return true;
  });

  const handleViewDetails = (order: Order) => {
    setSelectedOrder(order);
    setShowDetails(true);
  };

  return (
    <div className="flex flex-col h-full bg-[#FAFAFA]">
      {/* Header */}
      <div className="bg-white px-4 py-4 border-b border-[#E0E0E0] flex-shrink-0">
        <h1 className="text-xl font-bold text-[#212121]">Historique</h1>
        <p className="text-sm text-[#757575]">Vos commandes passées</p>
      </div>

      {/* Tabs */}
      <div className="bg-white px-4 py-2 flex gap-2 border-b border-[#E0E0E0] flex-shrink-0">
        {[
          { id: 'all', label: 'Tous' },
          { id: 'active', label: 'En cours' },
          { id: 'completed', label: 'Terminés' },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${
              activeTab === tab.id
                ? 'bg-[#C2410C] text-white'
                : 'bg-[#F5F5F5] text-[#757575]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Orders List */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3 pb-28">
        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-8 h-8 animate-spin text-[#C2410C]" />
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="text-center py-12">
            <Clock className="w-12 h-12 text-[#BDBDBD] mx-auto mb-3" />
            <p className="text-[#757575]">Aucune commande</p>
            <p className="text-sm text-[#9E9E9E] mt-1">Vos commandes apparaîtront ici</p>
          </div>
        ) : (
          filteredOrders.map((order) => (
            <OrderCard 
              key={order.id} 
              order={order} 
              onViewDetails={() => handleViewDetails(order)}
            />
          ))
        )}
      </div>

      {/* Order Details Modal */}
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto p-0">
          <VisuallyHidden>
            <DialogTitle>Détails de la commande</DialogTitle>
          </VisuallyHidden>
          {selectedOrder && (
            <OrderDetails 
              order={selectedOrder} 
              onClose={() => setShowDetails(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function OrderCard({ order, onViewDetails }: { order: Order; onViewDetails: () => void }) {
  return (
    <Card className="overflow-hidden shadow-sm border-0">
      <CardContent className="p-0">
        <button
          onClick={onViewDetails}
          className="w-full flex items-center gap-4 p-4 text-left"
        >
          {/* Service Icon */}
          <div className="w-14 h-14 bg-[#FFF3E0] rounded-lg flex items-center justify-center flex-shrink-0">
            {order.service.category === 'basic' && <Zap className="w-6 h-6 text-[#C2410C]" />}
            {order.service.category === 'standard' && <Droplets className="w-6 h-6 text-[#C2410C]" />}
            {order.service.category === 'premium' && <Sparkles className="w-6 h-6 text-[#C2410C]" />}
            {order.service.category === 'deluxe' && <Crown className="w-6 h-6 text-[#C2410C]" />}
          </div>

          {/* Details */}
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <h3 className="font-semibold text-[#212121] truncate">{order.service.name}</h3>
              <Badge className={STATUS_COLORS[order.status]}>
                {STATUS_LABELS[order.status]}
              </Badge>
            </div>
            <p className="text-sm text-[#757575] truncate">{order.address}</p>
            <div className="flex items-center gap-2 mt-1 flex-wrap">
              <span className="text-xs text-[#9E9E9E]">
                {new Date(order.createdAt).toLocaleDateString('fr-FR', {
                  day: 'numeric',
                  month: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
              {order.scheduledAt && (
                <span className="text-[11px] font-semibold text-[#E65100] bg-[#FFF3E0] px-1.5 py-0.5 rounded">
                  Planifié : {formatScheduledShort(order.scheduledAt)}
                </span>
              )}
              {order.status === 'COMPLETED' && order.review && (
                <div className="flex items-center gap-1">
                  <Star className="w-3 h-3 text-[#FFC107] fill-[#FFC107]" />
                  <span className="text-xs text-[#757575]">{order.review.rating}</span>
                </div>
              )}
            </div>
          </div>

          {/* Price */}
          <div className="text-right flex-shrink-0">
            {order.isCompanyOrder ? (
              <div className="text-xs font-bold text-[#1B5E20] bg-[#E8F5E9] rounded-full px-2 py-0.5">
                🏢 Entreprise
              </div>
            ) : order.isSubscriptionOrder ? (
              <div className="text-xs font-bold text-purple-700 bg-purple-100 rounded-full px-2 py-0.5">
                👑 Abonnement
              </div>
            ) : (
              <div className="font-bold text-[#C2410C]">
                {formatPrice(order.totalPrice)}
              </div>
            )}
            {order.discount > 0 && (
              <div className="text-xs text-green-600">
                -{formatPrice(order.discount)}
              </div>
            )}
          </div>

          <ChevronRight className="w-5 h-5 text-[#BDBDBD] flex-shrink-0" />
        </button>

        {order.status === 'COMPLETED' && !order.review && (
          <div className="px-4 pb-4">
            {/* BUG-009 : le bouton ouvre le détail, qui contient désormais le
                formulaire de notation (étoiles + commentaire + envoi). */}
            <Button variant="outline" className="w-full border-[#FF9800] text-[#C2410C]" onClick={onViewDetails}>
              <Star className="w-4 h-4 mr-2" />
              Laisser un avis
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * BUG-009 — Formulaire de notation réutilisable : le client peut noter une
 * prestation terminée depuis l'historique (l'écran de fin de prestation reste
 * inchangé). Même API que cet écran : POST /api/orders/[id]/review
 * (validations serveur : seul le client de la commande, statut COMPLETED,
 * un seul avis par commande).
 */
function ReviewForm({ order, onReviewed }: { order: Order; onReviewed: (review: any) => void }) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (rating < 1) {
      setError('Choisissez une note de 1 à 5 étoiles');
      return;
    }
    setIsSubmitting(true);
    setError('');
    try {
      const res = await fetch(`/api/orders/${order.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rating, comment }),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.success) {
        toast.success('Merci ! Votre avis a été enregistré.');
        onReviewed(data.review);
      } else {
        setError(data?.error || 'Impossible d\'enregistrer votre avis.');
      }
    } catch {
      setError('Erreur de connexion. Réessayez.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="bg-white border border-[#E0E0E0] rounded-lg p-4 space-y-3">
      <h4 className="font-semibold text-[#212121]">Notez votre expérience</h4>
      <div className="flex items-center gap-1">
        {[1, 2, 3, 4, 5].map((star) => (
          <button
            key={star}
            type="button"
            aria-label={`${star} étoile${star > 1 ? 's' : ''}`}
            onClick={() => setRating(star)}
          >
            <Star className={`w-7 h-7 ${star <= rating ? 'text-[#FFC107] fill-[#FFC107]' : 'text-[#E0E0E0]'}`} />
          </button>
        ))}
      </div>
      <textarea
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder="Votre commentaire (facultatif)"
        className="w-full min-h-[80px] p-3 border border-[#E0E0E0] rounded-lg text-sm focus:outline-none focus:border-[#C2410C]"
      />
      {error && <p className="text-xs text-red-600" role="alert">{error}</p>}
      <Button className="w-full bg-[#C2410C] hover:bg-[#9A3412]" onClick={submit} disabled={isSubmitting}>
        {isSubmitting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Star className="w-4 h-4 mr-2" />}
        Envoyer mon avis
      </Button>
    </div>
  );
}

export function OrderDetails({ order, onClose }: { order: Order; onClose: () => void }) {
  // BUG-009 : avis local — mis à jour après soumission pour afficher la
  // confirmation sans dépendre du rafraîchissement du parent.
  const [currentReview, setCurrentReview] = useState<any>(order.review ?? null);
  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString('fr-FR', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const copyOrderNumber = () => {
    navigator.clipboard.writeText(order.orderNumber);
    toast.success('Numéro copié !');
  };

  return (
    <div className="flex flex-col">
      {/* Header */}
      <div className="bg-gradient-to-r from-[#C2410C] to-[#9A3412] p-4 text-white">
        <div className="flex items-center justify-between mb-2">
          <span className="text-sm opacity-80">Commande</span>
          <Badge className="bg-white/20 text-white">
            {STATUS_LABELS[order.status]}
          </Badge>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xl font-bold">{order.orderNumber}</span>
          <button onClick={copyOrderNumber} className="p-1 hover:bg-white/20 rounded">
            <Copy className="w-4 h-4" />
          </button>
        </div>
        <div className="mt-2 text-sm opacity-80">
          {formatDate(order.createdAt)}
        </div>
      </div>

      {/* Content */}
      <div className="p-4 space-y-4">
        {/* Service */}
        <div className="bg-[#FFF8F0] rounded-lg p-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 bg-[#FF9800] rounded-lg flex items-center justify-center">
              {order.service.category === 'basic' && <Zap className="w-6 h-6 text-white" />}
              {order.service.category === 'standard' && <Droplets className="w-6 h-6 text-white" />}
              {order.service.category === 'premium' && <Sparkles className="w-6 h-6 text-white" />}
              {order.service.category === 'deluxe' && <Crown className="w-6 h-6 text-white" />}
            </div>
            <div className="flex-1">
              <h3 className="font-semibold text-[#212121]">{order.service.name}</h3>
              <p className="text-sm text-[#757575]">{order.service.duration} min</p>
            </div>
            <div className="text-right">
              {order.isCompanyOrder ? (
                <div className="text-sm font-bold text-[#1B5E20] bg-[#E8F5E9] rounded-full px-2.5 py-0.5">
                  🏢 {order.company?.name || 'Entreprise'}
                </div>
              ) : order.isSubscriptionOrder ? (
                <div className="text-sm font-bold text-purple-700 bg-purple-100 rounded-full px-2.5 py-0.5">
                  👑 Abonnement
                </div>
              ) : (
                <div className="font-bold text-[#C2410C] text-lg">
                  {formatPrice(order.totalPrice)}
                </div>
              )}
              {order.discount > 0 && (
                <div className="text-xs text-green-600">
                  Réduction : -{formatPrice(order.discount)}
                </div>
              )}
            </div>
          </div>
          {order.service.description && (
            <p className="text-sm text-[#757575] mt-2">{order.service.description}</p>
          )}
        </div>

        {/* Location */}
        <div className="bg-white border border-[#E0E0E0] rounded-lg p-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 bg-[#E3F2FD] rounded-full flex items-center justify-center flex-shrink-0">
              <MapPin className="w-5 h-5 text-[#2196F3]" />
            </div>
            <div className="flex-1">
              <p className="text-sm text-[#757575]">Adresse</p>
              <p className="font-medium text-[#212121]">{order.address}</p>
              <div className="flex items-center gap-2 mt-1">
                <span className={`text-xs px-2 py-0.5 rounded ${
                  order.isHomeService 
                    ? 'bg-purple-100 text-purple-700' 
                    : 'bg-blue-100 text-blue-700'
                }`}>
                  {order.isHomeService ? 'À domicile' : 'En station'}
                </span>
              </div>
            </div>
            {order.latitude && order.longitude && (
              <a
                href={`https://www.google.com/maps/search/?api=1&query=${order.latitude},${order.longitude}`}
                target="_blank"
                rel="noopener noreferrer"
                className="p-2 bg-[#F5F5F5] rounded-lg"
              >
                <ExternalLink className="w-5 h-5 text-[#757575]" />
              </a>
            )}
          </div>
        </div>

        {/* Washer */}
        {order.washer && (
          <div className="bg-white border border-[#E0E0E0] rounded-lg p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-[#E8F5E9] rounded-full flex items-center justify-center flex-shrink-0">
                <User className="w-5 h-5 text-[#4CAF50]" />
              </div>
              <div className="flex-1">
                <p className="text-sm text-[#757575]">Laveur</p>
                <p className="font-medium text-[#212121]">{order.washer.user.name || 'Non assigné'}</p>
                {order.washer.rating > 0 && (
                  <div className="flex items-center gap-1 mt-1">
                    <Star className="w-3 h-3 text-[#FFC107] fill-[#FFC107]" />
                    <span className="text-xs text-[#757575]">{order.washer.rating.toFixed(1)}</span>
                  </div>
                )}
              </div>
              <a
                href={`tel:${order.washer.user.phone}`}
                className="p-2 bg-[#FFF3E0] rounded-lg"
              >
                <Phone className="w-5 h-5 text-[#C2410C]" />
              </a>
            </div>
          </div>
        )}

        {/* Vehicle — la commande référence la voiture du client (relation Car) */}
        {order.car && (
          <div className="bg-white border border-[#E0E0E0] rounded-lg p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-[#FCE4EC] rounded-full flex items-center justify-center flex-shrink-0">
                <Car className="w-5 h-5 text-[#E91E63]" />
              </div>
              <div className="flex-1">
                <p className="text-sm text-[#757575]">Véhicule</p>
                <div className="flex items-center gap-2">
                  {order.car.plateNumber && (
                    <span className="font-medium text-[#212121]">{order.car.plateNumber}</span>
                  )}
                  {order.car.brand && (
                    <span className="text-sm text-[#757575]">• {order.car.brand}</span>
                  )}
                  {order.car.color && (
                    <span className="text-sm text-[#757575]">• {order.car.color}</span>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Payment */}
        {order.payment && (
          <div className="bg-white border border-[#E0E0E0] rounded-lg p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-[#FFF8E1] rounded-full flex items-center justify-center flex-shrink-0">
                <CreditCard className="w-5 h-5 text-[#FFC107]" />
              </div>
              <div className="flex-1">
                <p className="text-sm text-[#757575]">Paiement</p>
                <p className="font-medium text-[#212121]">
                  {PAYMENT_METHOD_LABELS[order.payment.method] || order.payment.method}
                </p>
                {order.payment.transactionId && (
                  <p className="text-xs text-[#9E9E9E]">ID: {order.payment.transactionId}</p>
                )}
              </div>
              <span className={`text-sm font-medium ${PAYMENT_STATUS_COLORS[order.payment.status]}`}>
                {order.payment.status === 'COMPLETED' ? 'Payé' : order.payment.status}
              </span>
            </div>
          </div>
        )}

        {/* Promo Code */}
        {order.promoCode && (
          <div className="bg-green-50 border border-green-200 rounded-lg p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center flex-shrink-0">
                <Star className="w-5 h-5 text-green-600" />
              </div>
              <div className="flex-1">
                <p className="text-sm text-green-600">Code promo utilisé</p>
                <p className="font-bold text-green-700">{order.promoCode}</p>
              </div>
              <span className="text-green-600 font-medium">
                -{formatPrice(order.discount)}
              </span>
            </div>
          </div>
        )}

        {/* Timeline */}
        <div className="bg-white border border-[#E0E0E0] rounded-lg p-4">
          <h4 className="font-semibold text-[#212121] mb-3">Chronologie</h4>
          <div className="space-y-3">
            <TimelineItem
              label="Commande créée"
              date={order.createdAt}
              completed
            />
            {order.acceptedAt && (
              <TimelineItem
                label="Acceptée par le laveur"
                date={order.acceptedAt}
                completed
              />
            )}
            {order.arrivedAt && (
              <TimelineItem
                label="Laveur arrivé"
                date={order.arrivedAt}
                completed
              />
            )}
            {order.startedAt && (
              <TimelineItem
                label="Lavage commencé"
                date={order.startedAt}
                completed
              />
            )}
            {order.completedAt && (
              <TimelineItem
                label="Lavage terminé"
                date={order.completedAt}
                completed
              />
            )}
            {order.cancelledAt && (
              <TimelineItem
                label="Commande annulée"
                date={order.cancelledAt}
                completed
                isCancel
                cancelReason={order.cancelReason}
              />
            )}
          </div>
        </div>

        {/* RÈGLE 2026-12 : statut du remboursement (commande annulée payée
            par portefeuille) — crédit uniquement après validation admin. */}
        {order.status === 'CANCELLED' && (order as any).refundAmount > 0 && (
          <div
            className={`rounded-lg p-4 border ${
              (order as any).refundStatus === 'APPROVED'
                ? 'bg-green-50 border-green-200'
                : (order as any).refundStatus === 'REJECTED'
                ? 'bg-red-50 border-red-200'
                : 'bg-blue-50 border-blue-200'
            }`}
          >
            <p
              className={`text-sm font-semibold ${
                (order as any).refundStatus === 'APPROVED'
                  ? 'text-green-800'
                  : (order as any).refundStatus === 'REJECTED'
                  ? 'text-red-800'
                  : 'text-blue-800'
              }`}
            >
              {(order as any).refundStatus === 'APPROVED'
                ? 'Remboursement validé'
                : (order as any).refundStatus === 'REJECTED'
                ? 'Remboursement non validé'
                : 'Remboursement en attente de validation'}
            </p>
            <p
              className={`text-xs mt-1 ${
                (order as any).refundStatus === 'APPROVED'
                  ? 'text-green-700'
                  : (order as any).refundStatus === 'REJECTED'
                  ? 'text-red-700'
                  : 'text-blue-700'
              }`}
            >
              {(order as any).refundStatus === 'APPROVED'
                ? `${Math.round((order as any).refundAmount).toLocaleString('fr-FR')} XOF ont été crédités sur votre portefeuille.`
                : (order as any).refundStatus === 'REJECTED'
                ? `Votre demande de ${Math.round((order as any).refundAmount).toLocaleString('fr-FR')} XOF n'a pas été validée par l'administration. Contactez le support pour toute question.`
                : `${Math.round((order as any).refundAmount).toLocaleString('fr-FR')} XOF seront crédités sur votre portefeuille après validation par l'administration SOCLINE.`}
            </p>
          </div>
        )}

        {/* Review — BUG-009 : formulaire de notation disponible depuis
            l'historique, même après avoir quitté l'écran de fin de prestation. */}
        {currentReview ? (
          <div className="bg-white border border-[#E0E0E0] rounded-lg p-4">
            <h4 className="font-semibold text-[#212121] mb-2">Votre avis</h4>
            <div className="flex items-center gap-1 mb-2">
              {[1, 2, 3, 4, 5].map((star) => (
                <Star
                  key={star}
                  className={`w-5 h-5 ${
                    star <= currentReview.rating
                      ? 'text-[#FFC107] fill-[#FFC107]'
                      : 'text-[#E0E0E0]'
                  }`}
                />
              ))}
            </div>
            {currentReview.comment && (
              <p className="text-sm text-[#757575] italic">"{currentReview.comment}"</p>
            )}
          </div>
        ) : order.status === 'COMPLETED' ? (
          <ReviewForm order={order} onReviewed={setCurrentReview} />
        ) : null}

        {/* Price Summary */}
        <div className="bg-[#FAFAFA] rounded-lg p-4 space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-[#757575]">Sous-total</span>
            <span className="text-[#212121]">{formatPrice(order.basePrice)}</span>
          </div>
          {order.discount > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-green-600">Réduction</span>
              <span className="text-green-600">-{formatPrice(order.discount)}</span>
            </div>
          )}
          <div className="flex justify-between font-bold pt-2 border-t border-[#E0E0E0]">
            <span className="text-[#212121]">Total</span>
            {order.isCompanyOrder ? (
              <span className="text-[#1B5E20]">🏢 Payé par {order.company?.name || 'Entreprise'}</span>
            ) : order.isSubscriptionOrder ? (
              <span className="text-purple-700">👑 Séance abonnement</span>
            ) : (
              <span className="text-[#C2410C]">{formatPrice(order.totalPrice)}</span>
            )}
          </div>
        </div>
      </div>

      {/* Actions */}
      <div className="p-4 border-t border-[#E0E0E0] space-y-2">
        <Button variant="outline" className="w-full" onClick={onClose}>
          Fermer
        </Button>
      </div>
    </div>
  );
}

function TimelineItem({ 
  label, 
  date, 
  completed, 
  isCancel,
  cancelReason 
}: { 
  label: string; 
  date: string; 
  completed: boolean;
  isCancel?: boolean;
  cancelReason?: string;
}) {
  return (
    <div className="flex items-start gap-3">
      <div className="flex flex-col items-center">
        <div className={`w-3 h-3 rounded-full ${
          isCancel 
            ? 'bg-red-500' 
            : completed 
              ? 'bg-green-500' 
              : 'bg-[#BDBDBD]'
        }`} />
        <div className="w-0.5 h-6 bg-[#E0E0E0]" />
      </div>
      <div className="flex-1 pb-2">
        <p className={`text-sm font-medium ${isCancel ? 'text-red-600' : 'text-[#212121]'}`}>
          {label}
        </p>
        <p className="text-xs text-[#757575]">
          {new Date(date).toLocaleDateString('fr-FR', {
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
          })}
        </p>
        {cancelReason && (
          <p className="text-xs text-red-500 mt-1">{cancelReason}</p>
        )}
      </div>
    </div>
  );
}
