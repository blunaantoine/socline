'use client';

import { useState, useEffect, useRef } from 'react';
import { ContentCarousel } from '@/components/client/ContentCarousel';
import { useServicesStore, useOrdersStore, useAppStore, useAuthStore } from '@/store';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ArrowLeft, MapPin, Clock, CreditCard, Wallet, ChevronRight,
  CheckCircle, AlertCircle, Loader2,
  Zap, Crown, Calendar, Car, Building2, Droplets
} from 'lucide-react';
import { toast } from 'sonner';
import { MediaCarousel } from './MediaCarousel';
import { CarPhoto } from '@/components/shared/CarPhoto';
import type { Service, Order, Car as CarType } from '@/types';
import { parseJsonResponse } from '@/lib/json-helper';
import { getPrecisePosition, formatAccuracy, GeoError, GEO_ERROR_MESSAGES } from '@/lib/geolocation';
import { DynamicLeafletMap } from '@/components/map/DynamicLeafletMap';
import { COVERAGE_LONG_LABEL, getServiceCoverage, formatPrice } from '@/lib/service-coverage';
import { ServiceRowCard } from '@/components/design/ServiceRowCard';
import { EmptyState } from '@/components/design/EmptyState';
import { BTN_PRIMARY_CLASSES, CARD_CLASSES } from '@/lib/design-system';

interface ClientOrderFlowProps {
  presetWasher?: { id: string; name: string } | null; // BUG-010 : laveur présélectionné depuis l'accueil
  onBack: () => void;
  onOrderComplete?: () => void;
  // Ouvre la vue Abonnements (fusionnée dans l'onglet Réserver) — si fournie,
  // la bannière « Voir les abonnements » est affichée à l'étape Service.
  onShowSubscriptions?: () => void;
  // Presets from ClientApp when the user clicks a specific service (e.g. a station service)
  presetIsHomeService?: boolean;
  presetStationId?: string | null;
  presetAddress?: string;
}

type StepType = 'service' | 'location' | 'schedule' | 'payment';

// Libellés d'adresse posés automatiquement (pas tapés par le client) : ils sont
// remplacés dès qu'une vraie position est connue.
const AUTO_ADDRESS_LABELS = new Set(['Lomé, Togo', 'Ma position', 'Position actuelle', 'Position sur la carte']);

/** Pastille radio réutilisable (cercle fin + point orange si coché). */
function RadioDot({ checked }: { checked: boolean }) {
  return (
    <span
      className={`w-5 h-5 rounded-full border-2 grid place-items-center flex-shrink-0 transition-colors ${
        checked ? 'border-brand' : 'border-line'
      }`}
      aria-hidden="true"
    >
      {checked && <span className="w-2.5 h-2.5 rounded-full bg-brand" />}
    </span>
  );
}

/** Skeleton d'une carte formule (chargement étape Service). */
function ServiceSkeleton() {
  return (
    <div className="bg-surface rounded-card border border-line overflow-hidden animate-pulse">
      <div className="h-[92px] bg-line/60" />
      <div className="px-3 pt-2.5 pb-3 space-y-2">
        <div className="h-4 w-2/3 rounded bg-line" />
        <div className="h-3 w-1/2 rounded bg-line/70" />
      </div>
    </div>
  );
}

const STEPS: { id: StepType; label: string; icon: typeof Droplets }[] = [
  { id: 'service', label: 'Service', icon: Droplets },
  { id: 'location', label: 'Adresse', icon: MapPin },
  { id: 'schedule', label: 'Planifier', icon: Clock },
  { id: 'payment', label: 'Paiement', icon: Wallet },
];

const STEP_TITLE: Record<StepType, string> = {
  service: 'Choisir un service',
  location: 'Adresse de service',
  schedule: 'Planification',
  payment: 'Paiement',
};

export function ClientOrderFlow({
  onBack,
  onOrderComplete,
  onShowSubscriptions,
  presetIsHomeService = true,
  presetStationId = null,
  presetAddress = '',
  presetWasher = null,
}: ClientOrderFlowProps) {
  const { services, selectedService, selectService, setServices } = useServicesStore();
  const { setCurrentOrder, addOrder } = useOrdersStore();
  const { userLocation } = useAppStore();
  const { user, logout } = useAuthStore();
  // If a service was preselected (e.g. from a station service click), skip the service step
  const [step, setStep] = useState<StepType>(selectedService ? 'location' : 'service');
  const [isHomeService, setIsHomeService] = useState(presetIsHomeService);
  const [address, setAddress] = useState(presetAddress || userLocation?.address || '');
  // Station ID when ordering from a station service (isHomeService = false). Preset from ClientApp.
  const [stationId, setStationId] = useState<string | null>(presetStationId);
  // BUG-010 : laveur présélectionné (liste « Laveurs disponibles » de l'accueil)
  const [preselectedWasher] = useState<{ id: string; name: string } | null>(presetWasher);
  // ÉVOLUTION-002 : mode de remise du véhicule (lavage en station)
  const [deliveryMode, setDeliveryMode] = useState<'SELF' | 'PICKUP'>('SELF');
  const [pickupFeeInfo, setPickupFeeInfo] = useState<number | null>(null);
  useEffect(() => {
    if (!stationId) return;
    fetch('/api/config/pickup-fee')
      .then((r) => r.json())
      .then((d) => { if (d?.success && typeof d.pickupFee === 'number') setPickupFeeInfo(d.pickupFee); })
      .catch(() => {});
  }, [stationId]);
  const [scheduledTime, setScheduledTime] = useState<'now' | 'later'>('now');
  const [scheduledDate, setScheduledDate] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'wallet' | 'cash'>('cash');
  const [walletBalance, setWalletBalance] = useState(0);
  const [promoCode, setPromoCode] = useState('');
  const [appliedPromo, setAppliedPromo] = useState<any>(null);
  const [promoError, setPromoError] = useState('');
  const [isValidatingPromo, setIsValidatingPromo] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isLoadingServices, setIsLoadingServices] = useState(true);
  const [activeSubscription, setActiveSubscription] = useState<any>(null);
  const [useSubscription, setUseSubscription] = useState(false);
  // "Utiliser ma position actuelle" (étape adresse)
  const [isGettingLocation, setIsGettingLocation] = useState(false);
  // Point de départ : la position GPS déjà trouvée sur l'accueil si elle est précise (≤ 50 m)
  const initialPrecise =
    userLocation && !userLocation.isFallback && userLocation.accuracy !== undefined && userLocation.accuracy <= 50
      ? userLocation
      : null;
  const [coords, setCoords] = useState<{ latitude: number; longitude: number } | null>(
    initialPrecise ? { latitude: initialPrecise.latitude, longitude: initialPrecise.longitude } : null
  );
  // Précision (m) du point GPS retenu ; null = point posé à la main sur la carte (exact)
  const [coordsAccuracy, setCoordsAccuracy] = useState<number | null>(initialPrecise?.accuracy ?? null);
  const autoLocateTriedRef = useRef(false);
  // Dernier échec de localisation (affiché dans un encart avec « Réessayer »)
  const [geoError, setGeoError] = useState<string | null>(null);
  // Vehicle selection (étape adresse) — the washer relies on it to
  // recognize the car. Defaults to the client's default car.
  const [cars, setCars] = useState<CarType[]>([]);
  const [selectedCarId, setSelectedCarId] = useState<string | null>(null);
  // Détail d'un service (pastille info de l'étape 1) — affichage pur
  const [infoService, setInfoService] = useState<Service | null>(null);

  // Fetch services on mount
  useEffect(() => {
    const loadServices = async () => {
      try {
        // Base vide en DÉVELOPPEMENT uniquement : en production, /api/seed est
        // réservé à deploy.sh (l'appel répondait « Non authentifié »).
        if (process.env.NODE_ENV !== 'production') {
          const seedCheck = await fetch('/api/seed');
          const seedData = await parseJsonResponse<any>(seedCheck);
          if (!seedData || !seedData.seeded || seedData.servicesCount === 0) {
            await fetch('/api/seed', { method: 'POST' });
          }
        }

        const res = await fetch('/api/services');
        const data = await parseJsonResponse<any>(res);
        if (!data) return;
        
        if (data.success && data.services) {
          setServices(data.services);
        }
      } catch (error) {
        console.error('Error loading services:', error);
      } finally {
        setIsLoadingServices(false);
      }
    };

    loadServices();
  }, [setServices]);

  // Fetch the client's cars (vehicle recognition for the washer)
  useEffect(() => {
    const loadCars = async () => {
      try {
        const res = await fetch('/api/cars');
        const data = await parseJsonResponse<any>(res);
        if (data?.success && Array.isArray(data.cars)) {
          setCars(data.cars);
          const preferred = data.cars.find((c: CarType) => c.isDefault) || data.cars[0];
          if (preferred) setSelectedCarId(preferred.id);
        }
      } catch {
        // Cars are optional — the order can still be created without one.
      }
    };
    loadCars();
  }, []);

  // BUG-004 : stations partenaires RÉELLES (inscrites sur SOCLINE + validées
  // par l'administration + actives + services/tarifs configurés — filtres
  // appliqués côté serveur par /api/stations). Remplace la liste fictive
  // « Auto Shine Lomé / Car Wash Bè » qui affichait des établissements non
  // partenaires.
  const [partnerStations, setPartnerStations] = useState<any[]>([]);
  useEffect(() => {
    const loadPartnerStations = async () => {
      try {
        const res = await fetch('/api/stations');
        const data = await parseJsonResponse<any>(res);
        if (data?.success && Array.isArray(data.stations)) {
          setPartnerStations(data.stations);
        }
      } catch {
        // best-effort — état vide affiché en cas d'échec
      }
    };
    loadPartnerStations();
  }, []);

  // Fetch wallet balance
  useEffect(() => {
    const fetchWallet = async () => {
      if (!user?.id) return;
      try {
        const res = await fetch(`/api/wallet?userId=${user.id}`);
        const data = await parseJsonResponse<any>(res);
        if (!data) return;
        if (data.success && data.wallet) {
          setWalletBalance(data.wallet.balance);
        }
      } catch (error) {
        console.error('Error fetching wallet:', error);
      }
    };
    fetchWallet();
  }, [user?.id]);

  // Fetch active subscription for current service
  useEffect(() => {
    const fetchSubscription = async () => {
      if (!user?.id || !selectedService) return;
      try {
        const res = await fetch(`/api/subscriptions/user?userId=${user.id}`);
        const data = await parseJsonResponse<any>(res);
        if (!data) return;
        if (data.success && data.subscriptions) {
          // Find active subscription for this service
          const active = data.subscriptions.find((sub: any) => 
            sub.isActive && 
            !sub.isExpired && 
            sub.remainingWashes > 0 &&
            sub.plan?.serviceId === selectedService.id
          );
          setActiveSubscription(active || null);
          setUseSubscription(!!active);
        }
      } catch (error) {
        console.error('Error fetching subscription:', error);
      }
    };
    fetchSubscription();
  }, [user?.id, selectedService]);

  // -----------------------------------------------------------------
  // Offre Entreprises : voiture de service sélectionnée → lavage pris en
  // charge par l'entreprise (lavage à domicile, formule du contrat, dans la
  // limite du quota du mois). Le serveur revérifie tout.
  // -----------------------------------------------------------------
  const selectedCar = cars.find((c) => c.id === selectedCarId) || null;
  const companyCar = selectedCar?.company && selectedCar.company.active && isHomeService && !stationId
    ? selectedCar.company
    : null;
  const coveredByCompany = Boolean(companyCar && companyCar.remaining > 0);
  const contractServiceId = companyCar?.serviceId ?? null;
  useEffect(() => {
    if (!contractServiceId || !coveredByCompany || selectedService?.id === contractServiceId) return;
    const contractService = services.find((sv) => sv.id === contractServiceId);
    if (contractService) {
      selectService(contractService);
      toast.info(`Formule « ${contractService.name} » appliquée : c'est celle du contrat de votre entreprise.`);
    }
  }, [contractServiceId, coveredByCompany, selectedService?.id, services, selectService]);

  const goToStep = (newStep: StepType) => {
    setStep(newStep);
  };

  const handleServiceSelect = (service: Service) => {
    selectService(service);
    goToStep('location');
  };

  const handleLocationSubmit = () => {
    if (!address) return;
    // À domicile : un point précis est obligatoire (GPS ou carte) — jamais de position approximative
    if (isHomeService && !stationId && !coords) {
      toast.error('Indiquez votre position : « Utiliser ma position actuelle » ou touchez la carte.');
      return;
    }
    goToStep('schedule');
  };

  const handleScheduleSubmit = () => {
    goToStep('payment');
  };

  // Localisation PRÉCISE : on écoute le GPS jusqu'à ~10 s et on garde le
  // meilleur point (src/lib/geolocation.ts) au lieu d'un premier point grossier.
  const handleUseCurrentLocation = async (silent = false) => {
    setIsGettingLocation(true);
    try {
      const pos = await getPrecisePosition({ maxWaitMs: 10000, goodAccuracy: 25 });
      setGeoError(null);
      setCoords({ latitude: pos.latitude, longitude: pos.longitude });
      setCoordsAccuracy(pos.accuracy);
      // Remplace un libellé automatique (« Lomé, Togo », « Ma position »…) ; garde une adresse tapée
      setAddress((prev) => (prev && !AUTO_ADDRESS_LABELS.has(prev) ? prev : 'Position actuelle'));
    } catch (error) {
      const message = error instanceof GeoError ? error.message : GEO_ERROR_MESSAGES.unavailable;
      setGeoError(message);
      if (!silent) toast.error(message);
    } finally {
      setIsGettingLocation(false);
    }
  };

  // Arrivée sur l'étape Adresse (à domicile) sans point : on localise
  // automatiquement, une seule fois (asynchrone, hors du rendu).
  useEffect(() => {
    if (step !== 'location' || !isHomeService || coords || autoLocateTriedRef.current) return;
    // Le marqueur n'est posé qu'au démarrage réel : si l'effet est annulé avant
    // (double exécution de React, re-rendu), la localisation sera relancée.
    const t = setTimeout(() => {
      if (autoLocateTriedRef.current) return;
      autoLocateTriedRef.current = true;
      handleUseCurrentLocation(true);
    }, 0);
    return () => clearTimeout(t);
  }, [step, isHomeService, coords]);

  // Retour dans l'app (ex. le client vient d'activer la localisation dans les
  // réglages) : si l'étape Adresse n'a toujours pas de point, on relance.
  useEffect(() => {
    if (step !== 'location' || !isHomeService || coords) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') handleUseCurrentLocation(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [step, isHomeService, coords]);

  const handleApplyPromo = async () => {
    if (!promoCode || !selectedService) return;
    
    setIsValidatingPromo(true);
    setPromoError('');
    
    try {
      const res = await fetch('/api/promotions/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: promoCode,
          userId: user?.id,
          orderAmount: selectedService.price,
        }),
      });
      
      const data = await parseJsonResponse<any>(res);
      if (!data) return;
      
      if (data.success) {
        setAppliedPromo(data.promotion);
        setPromoError('');
      } else {
        setPromoError(data.error || 'Code promo invalide');
        setAppliedPromo(null);
      }
    } catch (error) {
      setPromoError('Erreur lors de la validation');
      setAppliedPromo(null);
    } finally {
      setIsValidatingPromo(false);
    }
  };

  const handleRemovePromo = () => {
    setAppliedPromo(null);
    setPromoCode('');
    setPromoError('');
  };

  const getFinalPrice = () => {
    if (!selectedService) return 0;
    // Voiture de service : payée par l'entreprise
    if (coveredByCompany) return 0;
    // If using subscription, price is 0
    if (useSubscription && activeSubscription) {
      return 0;
    }
    const basePrice = selectedService.price;
    if (appliedPromo) {
      return Math.max(0, basePrice - appliedPromo.discountAmount);
    }
    return basePrice;
  };

  const handlePaymentSubmit = async () => {
    if (!selectedService) return;
    
    const clientId = user?.id;
    
    if (!clientId) {
      toast.error('Session expirée. Veuillez vous reconnecter.');
      return;
    }

    // ÉVOLUTION-002 : frais de convoyage inclus dans le montant réglé
    const finalPrice =
      getFinalPrice() + (!isHomeService && deliveryMode === 'PICKUP' ? (pickupFeeInfo ?? 0) : 0);
    if (!coveredByCompany && paymentMethod === 'wallet' && walletBalance < finalPrice) {
      toast.error('Solde insuffisant dans votre portefeuille.');
      return;
    }

    setIsProcessing(true);
    
    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId,
          serviceId: selectedService.id,
          isHomeService,
          stationId: stationId || null,
          washerId: preselectedWasher?.id || null,
          deliveryMode: !isHomeService && stationId ? deliveryMode : undefined,
          carId: selectedCarId || null,
          address,
          // Jamais la position de repli (centre de Lomé) : seulement un point réel
          latitude: coords?.latitude ?? (userLocation && !userLocation.isFallback ? userLocation.latitude : undefined),
          longitude: coords?.longitude ?? (userLocation && !userLocation.isFallback ? userLocation.longitude : undefined),
          totalPrice: finalPrice,
          promoCode: appliedPromo?.code || null,
          discount: appliedPromo?.discountAmount || 0,
          scheduledAt: scheduledTime === 'later' ? scheduledDate : null,
          useSubscription: !coveredByCompany && useSubscription && activeSubscription,
        }),
      });

      // Session refusée par le serveur (compte supprimé ou modifié, session
      // trop ancienne) : message clair + retour à l'écran de connexion, au lieu
      // du message brut « Non authentifié ».
      if (res.status === 401) {
        toast.error('Votre session a expiré. Reconnectez-vous pour commander.');
        logout();
        return;
      }

      const data = await parseJsonResponse<any>(res);
      if (!data) return;

      if (data.success && data.order) {
        if (!coveredByCompany && paymentMethod === 'wallet') {
          const walletRes = await fetch('/api/wallet', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              userId: clientId,
              orderId: data.order.id,
              amount: finalPrice,
            }),
          });
          
          const walletData = await parseJsonResponse<any>(walletRes);
          if (!walletData || !walletData.success) {
            toast.error('Erreur lors du paiement par portefeuille.');
          }
        }

        await fetch('/api/orders/' + data.order.id + '/payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: clientId,
            amount: finalPrice,
            // Séance abonnement : rien à encaisser sur place — la prestation
            // est déjà réglée via l'abonnement (la route force aussi WALLET).
            method: coveredByCompany || (useSubscription && activeSubscription)
              ? 'WALLET'
              : paymentMethod === 'wallet' ? 'WALLET' : 'CASH',
          }),
        });

        const order: Order = {
          id: data.order.id,
          orderNumber: data.order.orderNumber,
          clientId: data.order.clientId,
          client: data.order.client,
          serviceId: data.order.serviceId,
          service: data.order.service,
          isHomeService: data.order.isHomeService,
          stationId: data.order.stationId,
          station: data.order.station,
          washerId: data.order.washerId,
          washer: data.order.washer,
          deliveryMode: data.order.deliveryMode,
          pickupFee: data.order.pickupFee,
          address: data.order.address,
          latitude: data.order.latitude,
          longitude: data.order.longitude,
          carId: data.order.carId,
          car: data.order.car,
          basePrice: data.order.basePrice,
          discount: appliedPromo?.discountAmount || 0,
          totalPrice: data.order.totalPrice,
          commission: data.order.commission,
          status: data.order.status,
          scheduledAt: data.order.scheduledAt,
          createdAt: data.order.createdAt,
          updatedAt: data.order.updatedAt,
        };

        setCurrentOrder(order);
        addOrder(order);
        
        if (onOrderComplete) {
          onOrderComplete();
        }
      } else {
        if (data.error?.includes('reconnecter')) {
          toast.error('Session expirée. Veuillez vous reconnecter.');
          window.location.reload();
          return;
        }
        toast.error(data.error || 'Erreur lors de la création de la commande');
      }
    } catch (error) {
      console.error('Order error:', error);
      toast.error('Erreur de connexion. Réessayez.');
    } finally {
      setIsProcessing(false);
    }
  };

  const goBack = () => {
    if (step === 'service') {
      onBack();
    } else if (step === 'location') {
      goToStep('service');
    } else if (step === 'schedule') {
      goToStep('location');
    } else if (step === 'payment') {
      goToStep('schedule');
    }
  };

  if (isLoadingServices) {
    return (
      <div className="flex-1 flex flex-col bg-app">
        <div className="bg-surface border-b border-line px-4 py-3 pt-[calc(0.75rem+max(env(safe-area-inset-top),var(--safe-area-inset-top,0px)))] flex-shrink-0">
          <div className="h-5 w-44 rounded bg-line animate-pulse" />
        </div>
        <div className="flex-1 p-4">
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <ServiceSkeleton key={i} />
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col bg-app">
      {/* Header : retour + titre de l'étape + service choisi */}
      <div className="bg-surface border-b border-line px-4 py-3 flex-shrink-0 sticky top-0 z-40 pt-[calc(0.75rem+max(env(safe-area-inset-top),var(--safe-area-inset-top,0px)))]">
        <div className="flex items-center gap-3">
          <button
            onClick={goBack}
            aria-label="Retour"
            className="w-10 h-10 rounded-btn border border-line grid place-items-center flex-shrink-0 active:scale-95 transition-transform"
          >
            <ArrowLeft className="w-5 h-5 text-ink" strokeWidth={2.2} />
          </button>
          <div className="min-w-0">
            <h1 className="text-section text-ink leading-tight">{STEP_TITLE[step]}</h1>
            {selectedService && step !== 'service' && (
              <p className="text-detail text-soft truncate">
                {selectedService.name} · {formatPrice(selectedService.price)}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Progress Steps */}
      <div className="bg-surface px-4 py-2.5 border-b border-line flex-shrink-0 sticky top-[calc(4rem+max(env(safe-area-inset-top),var(--safe-area-inset-top,0px)))] z-30">
        <div className="flex items-center justify-between">
          {STEPS.map((item, index) => {
            const isActive = step === item.id;
            const stepIndex = STEPS.findIndex(s => s.id === step);
            const isPast = index < stepIndex;
            
            return (
              <div key={item.id} className="flex items-center flex-1">
                <div className="flex flex-col items-center">
                  <div
                    className={`w-8 h-8 rounded-full grid place-items-center transition-colors ${
                      isActive
                        ? 'bg-brand-ink text-white'
                        : isPast
                        ? 'bg-success text-white'
                        : 'bg-line text-soft'
                    }`}
                  >
                    {isPast ? (
                      <CheckCircle className="w-4 h-4" />
                    ) : (
                      <item.icon className="w-4 h-4" strokeWidth={2.2} />
                    )}
                  </div>
                  <span className={`text-micro mt-1 ${
                    isActive ? 'text-brand-ink' : isPast ? 'text-success' : 'text-soft'
                  }`}>
                    {item.label}
                  </span>
                </div>
                {index < STEPS.length - 1 && (
                  <div className={`flex-1 h-0.5 mx-1 rounded-full ${isPast ? 'bg-success' : 'bg-line'}`} />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Content - Only render current step */}
      <div className="flex-1 overflow-y-auto p-4 pb-[calc(1.5rem+max(env(safe-area-inset-bottom),var(--safe-area-inset-bottom,0px)))]">
        {/* Étape 1 : choisir une formule — rangées horizontales (maquette) */}
        {step === 'service' && (
          <div className="space-y-4">
            {/* Abonnements — fusion Réservation + Abonnements : entrée visible en haut
                de l'étape Service, au-dessus de la liste des formules */}
            {onShowSubscriptions && (
              <button
                onClick={onShowSubscriptions}
                className="w-full flex items-center gap-3 p-3.5 rounded-card border border-brand/30 bg-brand-wash text-left active:scale-[0.99] transition-transform"
              >
                <span className="w-11 h-11 rounded-btn bg-brand grid place-items-center flex-shrink-0">
                  <Crown className="w-5 h-5 text-white" strokeWidth={2.2} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-body font-bold text-ink block">Voir les abonnements</span>
                  <span className="text-detail text-soft block">Lavez plus, payez moins — formules flexibles</span>
                </span>
                <ChevronRight className="w-5 h-5 text-brand-ink flex-shrink-0" />
              </button>
            )}
            {services.length === 0 ? (
              <EmptyState icon={AlertCircle} message="Aucun service disponible pour le moment" />
            ) : (
              <div className="space-y-3">
                {services.map((service, index) => (
                  <ServiceRowCard
                    key={service.id}
                    service={service}
                    index={index}
                    onClick={() => handleServiceSelect(service)}
                    onInfo={() => setInfoService(service)}
                  />
                ))}
              </div>
            )}

            {/* Carrousel média (images + vidéos) en bas de l'étape de choix du service */}
            <MediaCarousel />

            {/* Modale info : description complète du service (au toucher) */}
            <Dialog open={!!infoService} onOpenChange={(open) => !open && setInfoService(null)}>
              <DialogContent className="max-w-md">
                <DialogHeader>
                  <DialogTitle className="text-title text-ink">{infoService?.name}</DialogTitle>
                </DialogHeader>
                {infoService && (
                  <div className="space-y-4">
                    <p className="text-body text-soft leading-relaxed">{infoService.description}</p>
                    <div className="flex flex-wrap gap-2">
                      <span className="text-micro font-semibold rounded-pill bg-brand-soft text-brand-deep px-2.5 py-1">
                        {infoService.duration} min
                      </span>
                    </div>
                    <div className="flex justify-between items-baseline bg-brand-wash rounded-btn p-3.5">
                      <span className="text-body text-soft">Prix</span>
                      <span className="font-extrabold text-lg text-ink">
                        {infoService.price.toLocaleString('fr-FR')} <span className="text-brand-ink text-sm">F</span>
                      </span>
                    </div>
                    <Button
                      className={`w-full h-12 ${BTN_PRIMARY_CLASSES} font-bold`}
                      onClick={() => {
                        const s = infoService;
                        setInfoService(null);
                        if (s) handleServiceSelect(s);
                      }}
                    >
                      Choisir ce service
                    </Button>
                  </div>
                )}
              </DialogContent>
            </Dialog>
          </div>
        )}

        {/* Étape 2 : adresse / station / véhicule */}
        {step === 'location' && selectedService && (
          <div className="space-y-4">
            <div className={`p-4 ${CARD_CLASSES}`}>
              <Label className="text-section text-ink mb-3 block">Type de service</Label>
              <div className="grid grid-cols-2 gap-3">
                <button
                  className={`p-4 rounded-btn border text-center transition-all active:scale-[0.98] ${
                    isHomeService ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                  } ${stationId ? 'opacity-50 cursor-not-allowed' : ''}`}
                  onClick={() => !stationId && setIsHomeService(true)}
                >
                  <MapPin className={`w-6 h-6 mx-auto mb-2 ${isHomeService ? 'text-brand-ink' : 'text-soft'}`} strokeWidth={2} />
                  <span className="text-body font-bold text-ink block">À domicile</span>
                  <span className="text-detail text-soft mt-0.5 block">Le laveur vient chez vous</span>
                </button>
                <button
                  className={`p-4 rounded-btn border text-center transition-all active:scale-[0.98] ${
                    !isHomeService ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                  } ${stationId ? 'opacity-50 cursor-not-allowed' : ''}`}
                  onClick={() => !stationId && setIsHomeService(false)}
                >
                  <Building2 className={`w-6 h-6 mx-auto mb-2 ${!isHomeService ? 'text-brand-ink' : 'text-soft'}`} strokeWidth={2} />
                  <span className="text-body font-bold text-ink block">En station</span>
                  <span className="text-detail text-soft mt-0.5 block">Vous allez à la station</span>
                </button>
              </div>
            </div>

            <div className={`p-4 ${CARD_CLASSES}`}>
              <Label className="text-section text-ink mb-3 block">
                {isHomeService ? 'Adresse de service' : 'Station de lavage'}
              </Label>
              {isHomeService ? (
                <div className="space-y-3">
                  <Input
                    placeholder="Entrez votre adresse"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    className="h-12 rounded-btn border-line focus-visible:border-brand focus-visible:ring-brand/30"
                  />
                  <button
                    type="button"
                    onClick={() => handleUseCurrentLocation()}
                    disabled={isGettingLocation}
                    className="inline-flex items-center gap-2 text-detail font-semibold text-brand-ink bg-brand-soft rounded-pill px-3 py-2 disabled:opacity-60 active:scale-95 transition-transform"
                  >
                    {isGettingLocation ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : address === 'Position actuelle' ? (
                      <CheckCircle className="w-4 h-4" />
                    ) : (
                      <MapPin className="w-4 h-4" />
                    )}
                    <span>
                      {isGettingLocation
                        ? 'Localisation…'
                        : address === 'Position actuelle'
                        ? 'Position actuelle'
                        : 'Utiliser ma position actuelle'}
                    </span>
                  </button>

                  {/* Échec de localisation : explication + Réessayer (au lieu d'une
                      carte silencieusement centrée sur Lomé) */}
                  {!coords && !isGettingLocation && geoError && (
                    <div role="alert" className="rounded-btn border border-brand/40 bg-brand-wash p-3 flex items-start gap-2.5">
                      <AlertCircle className="w-5 h-5 text-brand-ink flex-shrink-0 mt-0.5" />
                      <div className="flex-1 min-w-0">
                        <p className="text-body font-semibold text-ink">Activez la localisation pour utiliser votre position actuelle</p>
                        <p className="text-detail text-soft mt-0.5">{geoError}</p>
                        <p className="text-detail text-soft mt-0.5">Ou touchez la carte sur votre maison.</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleUseCurrentLocation()}
                        className="flex-shrink-0 rounded-pill bg-brand-ink text-white text-detail font-bold px-3 py-2 active:scale-95 transition-transform"
                      >
                        Réessayer
                      </button>
                    </div>
                  )}

                  {/* Map picker — tap to drop/adjust the service pin. Guarantees
                      GPS coordinates even when the text address is typed manually. */}
                  <div className="rounded-card overflow-hidden border border-line">
                    <DynamicLeafletMap
                      // Position actuelle du client d'abord ; Lomé seulement si aucune position connue
                      center={
                        coords
                          ? [coords.latitude, coords.longitude]
                          : userLocation && !userLocation.isFallback
                          ? [userLocation.latitude, userLocation.longitude]
                          : [6.1725, 1.2314]
                      }
                      zoom={coords ? 16 : userLocation && !userLocation.isFallback ? 15 : 13}
                      height="220px"
                      onMapClick={(lat, lng) => {
                        setCoords({ latitude: lat, longitude: lng });
                        setCoordsAccuracy(null); // point posé à la main : exact
                        setAddress((prev) => (prev && !AUTO_ADDRESS_LABELS.has(prev) ? prev : 'Position sur la carte'));
                      }}
                      selectedPosition={coords ? [coords.latitude, coords.longitude] : null}
                    />
                  </div>
                  <p className={`text-detail flex items-center gap-1.5 ${coords && coordsAccuracy !== null && coordsAccuracy > 50 ? 'text-brand-ink font-semibold' : 'text-soft'}`}>
                    <MapPin className="w-3.5 h-3.5 flex-shrink-0 text-brand-ink" />
                    {coords
                      ? coordsAccuracy !== null && coordsAccuracy > 50
                        ? `Position approximative (${formatAccuracy(coordsAccuracy)}) — touchez la carte sur votre maison pour la préciser`
                        : coordsAccuracy !== null
                        ? `Position GPS précise (${formatAccuracy(coordsAccuracy)}) — touchez la carte pour l\u2019ajuster`
                        : 'Position choisie sur la carte — touchez à nouveau pour l\u2019ajuster'
                      : isGettingLocation
                      ? 'Recherche de votre position GPS…'
                      : 'Touchez la carte pour définir votre position exacte'}
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {stationId && presetAddress ? (
                    <div className="w-full p-3.5 rounded-btn border border-brand bg-brand-wash text-left">
                      <div className="text-body font-bold text-ink flex items-center gap-2">
                        <MapPin className="w-4 h-4 text-brand-ink" />
                        Station sélectionnée
                      </div>
                      <div className="text-body text-soft mt-1">{presetAddress}</div>
                      <div className="text-detail text-brand-ink mt-1">Station prédéfinie lors de la sélection du service</div>
                    </div>
                  ) : partnerStations.length === 0 ? (
                    <div className="p-3.5 rounded-btn border border-line bg-surface text-detail text-soft">
                      Aucune station partenaire disponible pour le moment. Seules les stations SOCLINE
                      validées par l'administration vous seront proposées — vous pouvez aussi choisir
                      un lavage à domicile.
                    </div>
                  ) : (
                    partnerStations.map((station) => (
                      <button
                        key={station.id}
                        className={`w-full p-3.5 rounded-btn border text-left transition-all active:scale-[0.99] ${
                          stationId === station.id ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                        }`}
                        onClick={() => {
                          // Sélection réelle de la station partenaire (id + adresse) —
                          // la commande partira avec ce stationId validé côté serveur.
                          setStationId(station.id);
                          setAddress(station.address);
                        }}
                      >
                        <div className="text-body font-bold text-ink">{station.name}</div>
                        <div className="text-detail text-soft">{station.address}</div>
                        {typeof station.distance === 'number' && (
                          <div className="text-detail text-brand-ink font-semibold">
                            à {(Math.round(station.distance * 10) / 10).toLocaleString('fr-FR')} km
                          </div>
                        )}
                        {Array.isArray(station.services) && station.services.length > 0 && (
                          <div className="text-detail text-soft mt-1">
                            {station.services.length} service{station.services.length > 1 ? 's' : ''} · dès{' '}
                            {Math.min(...station.services.map((s: any) => s.price)).toLocaleString('fr-FR')} F
                          </div>
                        )}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

            {/* Vehicle selection — the washer will use it to recognize the car */}
            {cars.length > 0 && (
              <div className={`p-4 ${CARD_CLASSES}`}>
                <Label className="text-section text-ink mb-3 block">
                  Quel véhicule laver ?
                </Label>
                <div className="space-y-2">
                  {cars.map((car) => {
                    const isSelected = selectedCarId === car.id;
                    return (
                      <button
                        key={car.id}
                        type="button"
                        onClick={() => setSelectedCarId(car.id)}
                        className={`w-full p-3 rounded-btn border text-left transition-all flex items-center gap-3 ${
                          isSelected ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                        }`}
                      >
                        {car.photo ? (
                          <img
                            src={car.photo}
                            alt={`Voiture ${car.plateNumber}`}
                            className="w-12 h-12 rounded-btn object-cover border border-line flex-shrink-0"
                          />
                        ) : (
                          <CarPhoto
                            alt={`Photo du véhicule ${car.plateNumber}`}
                            className="w-12 h-12 rounded-btn border border-line"
                          />
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="text-body font-bold text-ink">
                            {[car.brand, car.model].filter(Boolean).join(' ') || 'Véhicule'}
                            {car.nickname ? <span className="text-detail font-normal text-soft"> — {car.nickname}</span> : null}
                          </div>
                          <div className="text-detail text-soft">
                            {car.color}{car.year ? ` • ${car.year}` : ''}
                          </div>
                          <Badge variant="outline" className="mt-0.5 font-mono text-micro border-line text-soft">
                            {car.plateNumber}
                          </Badge>
                          {car.company && (
                            <div className={`mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-micro font-semibold ${
                              car.company.active && car.company.remaining > 0
                                ? 'bg-success/10 text-success'
                                : 'bg-danger/10 text-danger'
                            }`}>
                              <Building2 className="w-3 h-3" aria-hidden="true" />
                              {car.company.companyName} ·{' '}
                              {!car.company.active
                                ? 'non prise en charge'
                                : car.company.remaining > 0
                                  ? `${car.company.remaining}/${car.company.included} lavage${car.company.included > 1 ? 's' : ''} ce mois`
                                  : 'quota du mois atteint'}
                            </div>
                          )}
                        </div>
                        {isSelected && <CheckCircle className="w-5 h-5 text-brand-ink flex-shrink-0" />}
                      </button>
                    );
                  })}
                </div>
                <p className="text-detail text-soft mt-2.5 flex items-center gap-1.5">
                  <Car className="w-3.5 h-3.5 flex-shrink-0 text-brand-ink" />
                  Le laveur verra cette fiche pour reconnaître votre voiture (photo, plaque, couleur).
                </p>
                {selectedCar?.company && !coveredByCompany && (
                  <p className="text-detail text-danger mt-2" role="status">
                    {!isHomeService || stationId
                      ? `Les lavages de ${selectedCar.company.companyName} sont pris en charge uniquement à domicile.`
                      : !selectedCar.company.active
                        ? `Cette voiture n'est plus prise en charge par ${selectedCar.company.companyName}. Contactez votre gestionnaire.`
                        : `Quota du mois atteint pour cette voiture. Il sera renouvelé le 1er du mois.`}
                  </p>
                )}
              </div>
            )}

            <Button 
              className={`w-full h-12 ${BTN_PRIMARY_CLASSES} font-bold`}
              onClick={handleLocationSubmit}
              disabled={
                !address ||
                (isHomeService && !coords) ||
                // BUG-004 : en station, une station partenaire doit être sélectionnée.
                (!isHomeService && !stationId)
              }
            >
              Continuer
            </Button>
          </div>
        )}

        {/* Étape 3 : planification */}
        {step === 'schedule' && selectedService && (
          <div className="space-y-4">
            <div className={`p-4 ${CARD_CLASSES}`}>
              <Label className="text-section text-ink mb-3 block">Quand voulez-vous le lavage ?</Label>
              <div className="space-y-3">
                <button
                  className={`w-full p-4 rounded-btn border text-left transition-all active:scale-[0.99] ${
                    scheduledTime === 'now' ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                  }`}
                  onClick={() => setScheduledTime('now')}
                >
                  <div className="flex items-center gap-3">
                    <div className={`w-10 h-10 rounded-btn grid place-items-center flex-shrink-0 ${scheduledTime === 'now' ? 'bg-brand-soft' : 'bg-app'}`}>
                      <Zap className={`w-5 h-5 ${scheduledTime === 'now' ? 'text-brand-ink' : 'text-soft'}`} strokeWidth={2.2} />
                    </div>
                    <div className="flex-1">
                      <span className="text-body font-bold text-ink">Maintenant</span>
                      <p className="text-detail text-soft">Un laveur sera disponible dans ~15 min</p>
                    </div>
                    <RadioDot checked={scheduledTime === 'now'} />
                  </div>
                </button>
                <button
                  className={`w-full p-4 rounded-btn border text-left transition-all active:scale-[0.99] ${
                    scheduledTime === 'later' ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                  }`}
                  onClick={() => setScheduledTime('later')}
                >
                  <div className="flex items-center gap-3">
                    <div className={`w-10 h-10 rounded-btn grid place-items-center flex-shrink-0 ${scheduledTime === 'later' ? 'bg-brand-soft' : 'bg-app'}`}>
                      <Calendar className={`w-5 h-5 ${scheduledTime === 'later' ? 'text-brand-ink' : 'text-soft'}`} strokeWidth={2.2} />
                    </div>
                    <div className="flex-1">
                      <span className="text-body font-bold text-ink">Planifier</span>
                      <p className="text-detail text-soft">Choisissez une date et heure</p>
                    </div>
                    <RadioDot checked={scheduledTime === 'later'} />
                  </div>
                </button>
              </div>

              {scheduledTime === 'later' && (
                <div className="mt-4 space-y-4">
                  {/* Date picker */}
                  <div className="space-y-1.5">
                    <Label className="text-body font-bold text-ink flex items-center gap-2">
                      <Calendar className="w-4 h-4 text-brand-ink" />
                      Date
                    </Label>
                    <Input
                      type="date"
                      value={scheduledDate.split('T')[0] || ''}
                      min={new Date().toISOString().split('T')[0]}
                      onChange={(e) => {
                        const datePart = e.target.value;
                        const [, timePart] = scheduledDate.split('T');
                        const time = timePart ? timePart : '10:00:00';
                        setScheduledDate(`${datePart}T${time}`);
                      }}
                      className="h-12 rounded-btn border-line focus-visible:border-brand focus-visible:ring-brand/30"
                    />
                  </div>

                  {/* Time picker */}
                  <div className="space-y-1.5">
                    <Label className="text-body font-bold text-ink flex items-center gap-2">
                      <Clock className="w-4 h-4 text-brand-ink" />
                      Heure
                    </Label>
                    <Input
                      type="time"
                      value={scheduledDate.split('T')[1]?.slice(0, 5) || ''}
                      min="07:00"
                      max="20:00"
                      onChange={(e) => {
                        const [datePart] = scheduledDate.split('T');
                        const safeDate = datePart || new Date().toISOString().split('T')[0];
                        setScheduledDate(`${safeDate}T${e.target.value}:00`);
                      }}
                      className="h-12 rounded-btn border-line focus-visible:border-brand focus-visible:ring-brand/30"
                    />
                    <p className="text-detail text-soft">Heures d'ouverture : 07h00 - 20h00</p>
                  </div>

                  {/* Selected date/time preview */}
                  {scheduledDate && scheduledDate.split('T')[0] && scheduledDate.split('T')[1] && (
                    <div className="bg-brand-soft border border-brand/30 rounded-btn p-3 flex items-center gap-3">
                      <div className="w-10 h-10 bg-surface rounded-full grid place-items-center flex-shrink-0">
                        <Calendar className="w-5 h-5 text-brand-ink" />
                      </div>
                      <div>
                        <p className="text-detail text-soft">Rendez-vous prévu</p>
                        <p className="text-body font-bold text-ink">
                          {new Date(scheduledDate).toLocaleDateString('fr-FR', {
                            weekday: 'long',
                            day: 'numeric',
                            month: 'long',
                          })}{' '}
                          à{' '}
                          {new Date(scheduledDate).toLocaleTimeString('fr-FR', {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <Button
              className={`w-full h-12 ${BTN_PRIMARY_CLASSES} font-bold`}
              disabled={scheduledTime === 'later' && (!scheduledDate || !scheduledDate.split('T')[0] || !scheduledDate.split('T')[1])}
              onClick={handleScheduleSubmit}
            >
              Continuer
            </Button>
          </div>
        )}

        {/* Étape 4 : paiement */}
        {step === 'payment' && selectedService && (
          <div className="space-y-4">
            {/* Abonnement actif : bandeau navy + couronne */}
            {coveredByCompany && companyCar && (
              <div className="bg-gradient-to-br from-ink to-ink-2 rounded-card p-4 text-white flex items-center gap-3">
                <div className="w-11 h-11 rounded-full bg-white/15 flex items-center justify-center flex-shrink-0">
                  <Building2 className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-body font-bold">Pris en charge par {companyCar.companyName}</h3>
                  <p className="text-detail text-white/75">
                    {companyCar.remaining} lavage{companyCar.remaining > 1 ? 's' : ''} restant{companyCar.remaining > 1 ? 's' : ''} ce mois pour cette voiture. Rien à payer.
                  </p>
                </div>
              </div>
            )}
            {activeSubscription && !coveredByCompany && (
              <div className="bg-gradient-to-br from-ink to-ink-2 rounded-card p-4 text-white">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 bg-white/10 rounded-full grid place-items-center flex-shrink-0">
                    <Crown className="w-5 h-5 text-star" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-body font-bold">{activeSubscription.plan?.displayName || 'Abonnement'}</h3>
                      <span className="text-micro bg-white/15 text-white rounded-pill px-2 py-0.5">Actif</span>
                    </div>
                    <p className="text-detail text-white/70 mt-0.5">
                      {activeSubscription.remainingWashes} séance{activeSubscription.remainingWashes > 1 ? 's' : ''} restante{activeSubscription.remainingWashes > 1 ? 's' : ''}
                    </p>
                    <div className="mt-3 flex items-center gap-2.5">
                      <button
                        onClick={() => setUseSubscription(!useSubscription)}
                        aria-label={useSubscription ? 'Utiliser mon abonnement' : 'Payer normalement'}
                        className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 ${
                          useSubscription ? 'bg-brand' : 'bg-white/25'
                        }`}
                      >
                        <div className={`absolute top-1 w-4 h-4 rounded-full transition-all ${
                          useSubscription ? 'left-7 bg-white' : 'left-1 bg-white'
                        }`} />
                      </button>
                      <span className="text-detail font-semibold">
                        {useSubscription ? 'Utiliser mon abonnement' : 'Payer normalement'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* ÉVOLUTION-002 : remise du véhicule (lavage en station) — les
                deux avertissements obligatoires (frais + responsabilité) sont
                présentés AVANT validation. */}
            {!isHomeService && stationId && (
              <div className={`p-4 ${CARD_CLASSES}`}>
                <h3 className="text-section text-ink mb-3">Remise du véhicule</h3>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setDeliveryMode('SELF')}
                    className={`p-3 rounded-card border text-left transition-colors ${
                      deliveryMode === 'SELF'
                        ? 'border-brand bg-brand-wash'
                        : 'border-line bg-surface'
                    }`}
                  >
                    <p className="text-body font-semibold text-ink">🚗 J&apos;y vais moi-même</p>
                    <p className="text-detail text-soft">Vous conduisez votre véhicule à la station.</p>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeliveryMode('PICKUP')}
                    className={`p-3 rounded-card border text-left transition-colors ${
                      deliveryMode === 'PICKUP'
                        ? 'border-brand bg-brand-wash'
                        : 'border-line bg-surface'
                    }`}
                  >
                    <p className="text-body font-semibold text-ink">🧑‍✈️ Récupération + convoyage</p>
                    <p className="text-detail text-soft">Un chauffeur vient chercher votre véhicule.</p>
                  </button>
                </div>
                {deliveryMode === 'PICKUP' && (
                  <div className="mt-3 space-y-2 text-detail text-[#6B6B6B] bg-[#FFF8F0] border border-[#FF9800]/40 rounded-card p-3">
                    <p>
                      💰 <b>Frais supplémentaires :</b>{' '}
                      {pickupFeeInfo && pickupFeeInfo > 0
                        ? `${pickupFeeInfo.toLocaleString('fr-FR')} XOF — ajoutés au total de la commande.`
                        : 'offerts pour cette station (0 XOF).'}
                    </p>
                    <p>
                      🛡️ <b>Responsabilité du véhicule :</b> la prise en charge est sécurisée — chauffeur
                      identifié, photos de l&apos;état du véhicule avant départ, état des lieux contradictoire,
                      confirmation de remise des clés et suivi du déplacement horodaté dans l&apos;application.
                      En cas de dommage constaté, contactez le support avec l&apos;historique de la prestation.
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* CORRECTION PUBLICITÉ 2027-01 : GRANDES bannières horizontales à
                l'étape de paiement (slot PAYMENT_STEP) — mêmes dimensions,
                comportement et responsive que l'accueil ; administrées depuis
                Plus → Contenus & Publicités ; invisible sans slide publiée. */}
            <MediaCarousel slot="PAYMENT_STEP" adminOnly />

            {/* Récapitulatif */}
            <div className={`p-4 ${CARD_CLASSES}`}>
              <h3 className="text-section text-ink mb-3">Récapitulatif</h3>
              <div className="space-y-2">
                <div className="flex justify-between text-body">
                  <span className="text-soft">Service</span>
                  <span className="font-semibold text-ink text-right">{selectedService.name}</span>
                </div>
                <div className="flex justify-between text-body">
                  <span className="text-soft">Prestation</span>
                  <span className="text-right text-ink">
                    {COVERAGE_LONG_LABEL[getServiceCoverage(selectedService)]}
                  </span>
                </div>
                <div className="flex justify-between text-body">
                  <span className="text-soft">Type</span>
                  <span className="text-ink flex items-center gap-1.5">
                    {isHomeService ? (
                      <><MapPin className="w-3.5 h-3.5 text-brand-ink" /> À domicile</>
                    ) : (
                      <><Building2 className="w-3.5 h-3.5 text-brand-ink" /> En station</>
                    )}
                  </span>
                </div>
                <div className="flex justify-between text-body">
                  <span className="text-soft">Adresse</span>
                  <span className="text-right text-ink max-w-[150px] truncate">{address}</span>
                </div>
                <div className="flex justify-between text-body">
                  <span className="text-soft">Quand</span>
                  <span className="text-ink">{scheduledTime === 'now' ? 'Maintenant' : new Date(scheduledDate).toLocaleString('fr-FR')}</span>
                </div>
                <div className="h-px bg-line my-2" />
                
                {coveredByCompany && companyCar ? (
                  <>
                    <div className="flex justify-between text-body">
                      <span className="text-soft">Prix de base</span>
                      <span className="text-soft line-through">{formatPrice(selectedService.price)}</span>
                    </div>
                    <div className="flex justify-between text-body font-semibold text-success">
                      <span>Entreprise</span>
                      <span className="truncate max-w-[170px]">{companyCar.companyName}</span>
                    </div>
                    <div className="flex justify-between text-title text-ink pt-1.5 items-baseline">
                      <span>Total</span>
                      <span className="text-success font-extrabold">0 F</span>
                    </div>
                  </>
                ) : useSubscription && activeSubscription ? (
                  <>
                    <div className="flex justify-between text-body">
                      <span className="text-soft">Prix de base</span>
                      <span className="text-soft line-through">{formatPrice(selectedService.price)}</span>
                    </div>
                    <div className="flex justify-between text-body font-semibold text-success">
                      <span>Abonnement</span>
                      <span>1 séance déduite</span>
                    </div>
                    <div className="flex justify-between text-title text-ink pt-1.5 items-baseline">
                      <span>Total</span>
                      <span className="text-success font-extrabold">GRATUIT</span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex justify-between text-body">
                      <span className="text-soft">Prix de base</span>
                      <span className="text-ink">{formatPrice(selectedService.price)}</span>
                    </div>
                    {appliedPromo && (
                      <div className="flex justify-between text-body font-semibold text-success">
                        <span>Réduction</span>
                        <span>-{formatPrice(appliedPromo.discountAmount)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-title text-ink pt-1.5 items-baseline">
                      <span>Total</span>
                      <span className="text-brand-ink font-extrabold">{formatPrice(getFinalPrice())}</span>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Code promo — masqué si abonnement utilisé */}
            {!useSubscription && !coveredByCompany && (
              <div className={`p-4 ${CARD_CLASSES}`}>
                <Label className="text-section text-ink mb-3 block">Code promo</Label>
                {appliedPromo ? (
                  <div className="flex items-center justify-between bg-success/10 border border-success/30 rounded-btn p-3">
                    <div className="flex items-center gap-2">
                      <CheckCircle className="w-5 h-5 text-success" />
                      <span className="font-bold text-success">{appliedPromo.code}</span>
                    </div>
                    <button onClick={handleRemovePromo} className="text-danger text-body font-semibold">
                      Supprimer
                    </button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <Input
                      placeholder="Entrez votre code"
                      value={promoCode}
                      onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                      className="h-11 rounded-btn border-line focus-visible:border-brand focus-visible:ring-brand/30"
                    />
                    <Button
                      variant="outline"
                      className="border-brand text-brand-ink rounded-btn font-semibold hover:bg-brand-soft"
                      onClick={handleApplyPromo}
                      disabled={!promoCode || isValidatingPromo}
                    >
                      {isValidatingPromo ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Appliquer'}
                    </Button>
                  </div>
                )}
                {promoError && <p className="text-detail text-danger mt-2">{promoError}</p>}
              </div>
            )}

            {/* Mode de paiement — masqué si abonnement utilisé */}
            {!useSubscription && !coveredByCompany && (
              <div className={`p-4 ${CARD_CLASSES}`}>
                <Label className="text-section text-ink mb-3 block">Mode de paiement</Label>
                <div className="space-y-3">
                {/* Portefeuille */}
                <button
                  className={`w-full p-4 rounded-btn border text-left transition-all ${
                    paymentMethod === 'wallet' ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                  } ${walletBalance < getFinalPrice() ? 'opacity-60' : ''}`}
                  onClick={() => walletBalance >= getFinalPrice() && setPaymentMethod('wallet')}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-full bg-brand grid place-items-center flex-shrink-0">
                        <Wallet className="w-5 h-5 text-white" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-body font-bold text-ink block">Portefeuille</span>
                        <p className="text-detail text-soft truncate">Solde : {formatPrice(walletBalance)}</p>
                      </div>
                    </div>
                    {walletBalance >= getFinalPrice() ? (
                      <RadioDot checked={paymentMethod === 'wallet'} />
                    ) : (
                      <span className="text-micro text-danger font-semibold">Insuffisant</span>
                    )}
                  </div>
                </button>

                {/* Espèces */}
                <button
                  className={`w-full p-4 rounded-btn border text-left transition-all ${
                    paymentMethod === 'cash' ? 'border-brand bg-brand-wash' : 'border-line bg-surface'
                  }`}
                  onClick={() => setPaymentMethod('cash')}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-full bg-success/15 grid place-items-center flex-shrink-0">
                        <CreditCard className="w-5 h-5 text-success" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-body font-bold text-ink block">Espèces</span>
                        <p className="text-detail text-soft">Payer au laveur</p>
                      </div>
                    </div>
                    <RadioDot checked={paymentMethod === 'cash'} />
                  </div>
                </button>
              </div>
            </div>
            )}

            <Button 
              className={`w-full h-14 ${BTN_PRIMARY_CLASSES} text-base font-bold`}
              onClick={handlePaymentSubmit}
              disabled={isProcessing}
            >
              {isProcessing ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : coveredByCompany ? (
                'Confirmer le lavage'
              ) : useSubscription && activeSubscription ? (
                'Confirmer avec mon abonnement'
              ) : (
                `Confirmer ${formatPrice(getFinalPrice())}`
              )}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
