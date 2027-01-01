'use client';

import { useState, useEffect, useCallback } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { CoverageBadge } from '@/components/shared/ServiceCoverage';
import { HideableBalanceDark } from '@/components/ui/hideable-balance';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Plus,
  Edit,
  Trash2,
  Tag,
  DollarSign,
  Clock,
  MapPin,
  Phone,
  Star,
  Building2,
  ShoppingBag,
  LogOut,
  RefreshCw,
  Loader2,
  AlertCircle,
  Package,
  Image as ImageIcon,
  Calendar,
  User as UserIcon,
  LayoutDashboard,
  Wallet,
  CheckCircle2,
  XCircle,
  Camera,
  Inbox,
  TrendingUp,
  Percent,
  Banknote,
  History,
  ChevronRight,
  Car,
} from 'lucide-react';
import { toast } from 'sonner';
import { parseJsonResponse } from '@/lib/json-helper';
import { fileToCompressedDataUrl } from '@/lib/photo-compress';
import type { User, Washer, Station, Service, Order, OrderStatus } from '@/types';
import { useKeyboardOpen } from '@/hooks/useKeyboardOpen';

// ---------- Types ----------
interface StationDashboardProps {
  washer: Washer;
  user?: User | null;
  onLogout?: () => void;
}

interface StationFormValues {
  name: string;
  address: string;
  phone: string;
  description: string;
  email: string;
}

interface ServiceFormValues {
  name: string;
  description: string;
  price: string;
  duration: string;
  category: string;
  image: string;
  coverage: string;
}

// Portefeuille station — réponse de GET /api/stations/[id]/wallet
interface StationWallet {
  balance: number;
  totalEarnings: number;
  commissionTotal: number;
  cashDebt: number;
  pendingWithdrawals: number;
}

interface LedgerEntry {
  id: string;
  type: string;
  amount: number;
  balanceAfter: number;
  orderId?: string | null;
  paymentMethod?: string | null;
  description?: string | null;
  createdAt: string;
}

interface StationWithdrawalRow {
  id: string;
  amount: number;
  phoneNumber: string;
  operator: string;
  status: string;
  createdAt: string;
  adminNotes?: string | null;
}

interface OperatorRow {
  id: string;
  name: string;
  minAmount: number;
  maxAmount: number;
  isActive: boolean;
}

const SERVICE_CATEGORIES = [
  { value: 'basic', label: 'Basique' },
  { value: 'standard', label: 'Standard' },
  { value: 'premium', label: 'Premium' },
  { value: 'deluxe', label: 'Deluxe' },
  { value: 'express', label: 'Express' },
  { value: 'complete', label: 'Lavage complet' },
];

// What the wash covers — shown to clients as the extérieur vs complet difference
const SERVICE_COVERAGES = [
  { value: 'EXTERIOR', label: 'Extérieur seul (carrosserie)' },
  { value: 'FULL', label: 'Complet (extérieur + intérieur)' },
];

const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING: 'En attente',
  ACCEPTED: 'Acceptée',
  EN_ROUTE: 'En route',
  ARRIVED: 'Véhicule arrivé',
  IN_PROGRESS: 'Lavage en cours',
  COMPLETED: 'Terminée',
  CANCELLED: 'Annulée',
};

const ORDER_STATUS_COLORS: Record<OrderStatus, string> = {
  PENDING: 'bg-amber-100 text-amber-800',
  ACCEPTED: 'bg-blue-100 text-blue-800',
  EN_ROUTE: 'bg-yellow-100 text-yellow-800',
  ARRIVED: 'bg-purple-100 text-purple-800',
  IN_PROGRESS: 'bg-green-100 text-green-800',
  COMPLETED: 'bg-emerald-100 text-emerald-800',
  CANCELLED: 'bg-red-100 text-red-800',
};

// Libellés du registre comptable (portefeuille station)
const LEDGER_TYPE_LABELS: Record<string, string> = {
  EARNING: 'Prestation',
  COMMISSION: 'Commission SOCLINE',
  CASH_COMMISSION_DEBT: 'Commission espèces due',
  DEBT_SETTLEMENT: 'Règlement de commission',
  WITHDRAWAL: 'Retrait',
  CANCEL_COMPENSATION: 'Compensation d\'annulation',
  REFUND_ADJUSTMENT: 'Ajustement remboursement',
  CORRECTION: 'Correction',
};

const WITHDRAWAL_STATUS_META: Record<string, { label: string; cls: string }> = {
  PENDING: { label: 'En attente', cls: 'bg-amber-100 text-amber-800' },
  APPROVED: { label: 'Approuvée', cls: 'bg-blue-100 text-blue-800' },
  PROCESSING: { label: 'En cours', cls: 'bg-blue-100 text-blue-800' },
  COMPLETED: { label: 'Payée', cls: 'bg-emerald-100 text-emerald-800' },
  REJECTED: { label: 'Refusée', cls: 'bg-red-100 text-red-800' },
};

const formatXof = (value: number | null | undefined) =>
  `${Math.round(value ?? 0).toLocaleString('fr-FR')} XOF`;

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

type OrderFilter = 'ALL' | 'PENDING' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
const ACTIVE_ORDER_STATUSES: OrderStatus[] = ['ACCEPTED', 'EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'];

// ---------- Main component ----------
export function StationDashboard({ washer, user, onLogout }: StationDashboardProps) {
  const [activeTab, setActiveTab] = useState<'dashboard' | 'orders' | 'wallet' | 'services' | 'profile'>('dashboard');
  // Clavier virtuel ouvert → barre du bas masquée (sinon elle remonte collée au clavier)
  const keyboardOpen = useKeyboardOpen();

  // Station state
  const [station, setStation] = useState<Station | null>(washer.station || null);
  const [isLoadingStation, setIsLoadingStation] = useState(false);
  const [isStationDialogOpen, setIsStationDialogOpen] = useState(false);
  const [isSavingStation, setIsSavingStation] = useState(false);

  // Services state
  const [services, setServices] = useState<Service[]>([]);
  const [isLoadingServices, setIsLoadingServices] = useState(false);
  const [isServiceDialogOpen, setIsServiceDialogOpen] = useState(false);
  const [editingService, setEditingService] = useState<Service | null>(null);
  const [isSavingService, setIsSavingService] = useState(false);
  const [deletingServiceId, setDeletingServiceId] = useState<string | null>(null);

  // Orders state
  const [orders, setOrders] = useState<Order[]>([]);
  const [isLoadingOrders, setIsLoadingOrders] = useState(false);
  const [orderFilter, setOrderFilter] = useState<OrderFilter>('ALL');
  // Commande en cours de traitement (bouton) — désactive les actions de SA carte
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);

  // Wallet state
  const [wallet, setWallet] = useState<StationWallet | null>(null);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [withdrawals, setWithdrawals] = useState<StationWithdrawalRow[]>([]);
  const [isLoadingWallet, setIsLoadingWallet] = useState(false);

  // Refus de commande (motif obligatoire)
  const [refuseOrder, setRefuseOrder] = useState<Order | null>(null);
  const [refuseReason, setRefuseReason] = useState('');

  // Photos de preuve (BEFORE/AFTER) + transition automatique après envoi
  const [photoDialog, setPhotoDialog] = useState<{ order: Order; type: 'BEFORE' | 'AFTER' } | null>(null);
  const [pendingTransition, setPendingTransition] = useState<'IN_PROGRESS' | 'COMPLETED' | null>(null);
  const [photoPreview, setPhotoPreview] = useState('');
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);

  // Demande de retrait
  const [isWithdrawDialogOpen, setIsWithdrawDialogOpen] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawPhone, setWithdrawPhone] = useState('');
  const [withdrawOperatorId, setWithdrawOperatorId] = useState('');
  const [operators, setOperators] = useState<OperatorRow[]>([]);
  const [isRequestingWithdrawal, setIsRequestingWithdrawal] = useState(false);
  const [isSettlingDebt, setIsSettlingDebt] = useState(false);

  // Form state for station
  const [stationForm, setStationForm] = useState<StationFormValues>({
    name: '',
    address: '',
    phone: '',
    description: '',
    email: '',
  });

  // Form state for service
  const emptyServiceForm: ServiceFormValues = {
    name: '',
    description: '',
    price: '',
    duration: '',
    category: 'standard',
    image: '',
    coverage: 'FULL',
  };
  const [serviceForm, setServiceForm] = useState<ServiceFormValues>(emptyServiceForm);

  // ---------- Data fetching ----------
  const fetchStation = useCallback(async () => {
    if (!washer.stationId) return;
    setIsLoadingStation(true);
    try {
      const res = await fetch(`/api/stations/${washer.stationId}`);
      const data = await parseJsonResponse<{ success: boolean; station: Station }>(res);
      if (data && data.success && data.station) {
        setStation(data.station);
      }
    } catch (error) {
      console.error('Fetch station error:', error);
      toast.error('Erreur lors du chargement de la station');
    } finally {
      setIsLoadingStation(false);
    }
  }, [washer.stationId]);

  const fetchServices = useCallback(async () => {
    if (!washer.stationId) return;
    setIsLoadingServices(true);
    try {
      const res = await fetch(`/api/stations/${washer.stationId}/services`);
      const data = await parseJsonResponse<{ success: boolean; services: Service[] }>(res);
      if (data && data.success && Array.isArray(data.services)) {
        setServices(data.services);
      }
    } catch (error) {
      console.error('Fetch services error:', error);
      toast.error('Erreur lors du chargement des services');
    } finally {
      setIsLoadingServices(false);
    }
  }, [washer.stationId]);

  const fetchOrders = useCallback(async () => {
    if (!washer.stationId) return;
    setIsLoadingOrders(true);
    try {
      const res = await fetch(`/api/orders?stationId=${washer.stationId}`);
      const data = await parseJsonResponse<{ success: boolean; orders: Order[] }>(res);
      if (data && data.success && Array.isArray(data.orders)) {
        setOrders(data.orders);
      }
    } catch (error) {
      console.error('Fetch orders error:', error);
      toast.error('Erreur lors du chargement des commandes');
    } finally {
      setIsLoadingOrders(false);
    }
  }, [washer.stationId]);

  const fetchWallet = useCallback(async () => {
    if (!washer.stationId) return;
    setIsLoadingWallet(true);
    try {
      const res = await fetch(`/api/stations/${washer.stationId}/wallet`);
      const data = await parseJsonResponse<{
        success: boolean;
        wallet: StationWallet;
        ledger: LedgerEntry[];
        withdrawals: StationWithdrawalRow[];
      }>(res);
      if (data && data.success) {
        setWallet(data.wallet);
        setLedger(Array.isArray(data.ledger) ? data.ledger : []);
        setWithdrawals(Array.isArray(data.withdrawals) ? data.withdrawals : []);
      }
    } catch (error) {
      console.error('Fetch wallet error:', error);
      toast.error('Erreur lors du chargement du portefeuille');
    } finally {
      setIsLoadingWallet(false);
    }
  }, [washer.stationId]);

  const refreshAll = useCallback(() => {
    fetchStation();
    fetchServices();
    fetchOrders();
    fetchWallet();
  }, [fetchStation, fetchServices, fetchOrders, fetchWallet]);

  // Initial load
  useEffect(() => {
    fetchStation();
    fetchServices();
    fetchOrders();
    fetchWallet();
  }, [fetchStation, fetchServices, fetchOrders, fetchWallet]);

  // Auto-refresh léger : une nouvelle commande (ou une validation admin de
  // retrait) peut survenir à tout moment — 30 s + retour sur l'app.
  useEffect(() => {
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchOrders();
        fetchWallet();
      }
    }, 30000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        fetchOrders();
        fetchWallet();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fetchOrders, fetchWallet]);

  // ---------- Order lifecycle ----------
  const updateOrderInList = useCallback((updated: Order) => {
    setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
  }, []);

  const transitionOrder = useCallback(
    async (
      order: Order,
      status: OrderStatus,
      extra?: Record<string, unknown>,
      successMessage?: string
    ): Promise<boolean> => {
      setBusyOrderId(order.id);
      try {
        const res = await fetch('/api/orders', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: order.id, status, ...extra }),
        });
        const data = await parseJsonResponse<{ success?: boolean; order?: Order; error?: string; message?: string }>(res);
        if (!data) {
          toast.error('Erreur réseau — réessayez');
          return false;
        }
        if (!data.success || !data.order) {
          const err = data.error || data.message || 'Erreur lors de la mise à jour';
          // Garde photo côté serveur (normalement déjà gérée par l'interface)
          if (typeof err === 'string' && err.startsWith('PHOTO_REQUIRED:BEFORE')) {
            openPhotoDialog(order, 'BEFORE', 'IN_PROGRESS');
            return false;
          }
          if (typeof err === 'string' && err.startsWith('PHOTO_REQUIRED:AFTER')) {
            openPhotoDialog(order, 'AFTER', 'COMPLETED');
            return false;
          }
          toast.error(err);
          return false;
        }
        updateOrderInList(data.order);
        if (successMessage) toast.success(successMessage);
        if (status === 'COMPLETED') fetchWallet();
        return true;
      } catch (error) {
        console.error('Transition order error:', error);
        toast.error('Erreur lors de la mise à jour');
        return false;
      } finally {
        setBusyOrderId(null);
      }
    },
    [updateOrderInList, fetchWallet]
  );

  const handleAcceptOrder = (order: Order) =>
    transitionOrder(order, 'ACCEPTED', undefined, 'Commande acceptée — elle passe dans « En traitement ».');

  const handleRefuseOrder = async () => {
    if (!refuseOrder) return;
    const reason = refuseReason.trim();
    if (reason.length < 3) {
      toast.error('Précisez le motif du refus (minimum 3 caractères).');
      return;
    }
    const target = refuseOrder;
    setRefuseOrder(null);
    setRefuseReason('');
    await transitionOrder(
      target,
      'CANCELLED',
      { cancelReason: reason },
      'Demande refusée — le client est informé du motif.'
    );
  };

  // Démarrage du lavage : la photo AVANT est obligatoire (preuve client).
  const handleStartWash = (order: Order) => {
    if (!order.beforePhotoUrl) {
      openPhotoDialog(order, 'BEFORE', 'IN_PROGRESS');
      return;
    }
    transitionOrder(order, 'IN_PROGRESS', undefined, 'Lavage commencé.');
  };

  // Fin de prestation : la photo APRÈS est obligatoire — puis le revenu net
  // est crédité au portefeuille de la station (commission SOCLINE déduite).
  const handleCompleteOrder = (order: Order) => {
    if (!order.afterPhotoUrl) {
      openPhotoDialog(order, 'AFTER', 'COMPLETED');
      return;
    }
    transitionOrder(order, 'COMPLETED', undefined, 'Prestation terminée — revenu net crédité au portefeuille de la station.');
  };

  const openPhotoDialog = (
    order: Order,
    type: 'BEFORE' | 'AFTER',
    thenTransition?: 'IN_PROGRESS' | 'COMPLETED'
  ) => {
    setPhotoDialog({ order, type });
    setPendingTransition(thenTransition ?? null);
    setPhotoPreview('');
    setPhotoFile(null);
  };

  const handlePhotoSelected = async (file: File | null) => {
    if (!file) return;
    setPhotoFile(file);
    try {
      const compressed = await fileToCompressedDataUrl(file);
      setPhotoPreview(compressed);
    } catch {
      setPhotoPreview('');
      toast.error('Impossible de lire cette image — réessayez.');
    }
  };

  const handleUploadPhoto = async () => {
    if (!photoDialog || !photoFile || !photoPreview) return;
    const { order, type } = photoDialog;
    const transition = pendingTransition;
    setIsUploadingPhoto(true);
    try {
      const res = await fetch(`/api/orders/${order.id}/photos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, photo: photoPreview }),
      });
      const data = await parseJsonResponse<{ success?: boolean; order?: Order; error?: string }>(res);
      if (!data?.success || !data.order) {
        toast.error(data?.error || 'Échec de l\'envoi de la photo');
        return;
      }
      updateOrderInList(data.order);
      setPhotoDialog(null);
      setPhotoPreview('');
      setPhotoFile(null);

      if (transition && transition === 'IN_PROGRESS') {
        await transitionOrder(data.order, 'IN_PROGRESS', undefined, 'Lavage commencé.');
      } else if (transition && transition === 'COMPLETED') {
        await transitionOrder(
          data.order,
          'COMPLETED',
          undefined,
          'Prestation terminée — revenu net crédité au portefeuille de la station.'
        );
      } else {
        toast.success('Photo enregistrée.');
      }
      setPendingTransition(null);
    } catch (error) {
      console.error('Upload photo error:', error);
      toast.error('Échec de l\'envoi de la photo');
    } finally {
      setIsUploadingPhoto(false);
    }
  };

  // ---------- Wallet actions ----------
  const openWithdrawDialog = async () => {
    setWithdrawAmount('');
    setWithdrawPhone(user?.phone || washer.user?.phone || '');
    setWithdrawOperatorId('');
    setIsWithdrawDialogOpen(true);
    if (operators.length === 0) {
      try {
        const res = await fetch('/api/operators?activeOnly=true');
        const data = await parseJsonResponse<{ success: boolean; operators: OperatorRow[] }>(res);
        if (data?.success && Array.isArray(data.operators)) {
          setOperators(data.operators);
        }
      } catch {
        // Opérateurs indisponibles — le retrait sera de toute façon refusé
        toast.error('Opérateurs Mobile Money indisponibles — réessayez.');
      }
    }
  };

  const handleRequestWithdrawal = async () => {
    if (!washer.stationId || !wallet) return;
    const amount = Math.round(parseFloat(withdrawAmount));
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error('Montant invalide.');
      return;
    }
    const operator = operators.find((o) => o.id === withdrawOperatorId);
    if (!operator) {
      toast.error('Choisissez un opérateur Mobile Money.');
      return;
    }
    if (amount < operator.minAmount || amount > operator.maxAmount) {
      toast.error(
        `Montant hors limites pour ${operator.name} : entre ${operator.minAmount.toLocaleString('fr-FR')} et ${operator.maxAmount.toLocaleString('fr-FR')} XOF.`
      );
      return;
    }
    if (withdrawPhone.replace(/\D/g, '').length < 8) {
      toast.error('Numéro Mobile Money requis (8 chiffres minimum).');
      return;
    }
    if (amount > wallet.balance) {
      toast.error(`Solde insuffisant : ${formatXof(wallet.balance)} disponibles.`);
      return;
    }

    setIsRequestingWithdrawal(true);
    try {
      const res = await fetch(`/api/stations/${washer.stationId}/withdrawals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount,
          phoneNumber: withdrawPhone,
          operatorId: withdrawOperatorId,
        }),
      });
      const data = await parseJsonResponse<{ success?: boolean; message?: string; error?: string }>(res);
      if (!data?.success) {
        toast.error(data?.error || 'Erreur lors de la demande de retrait');
        return;
      }
      toast.success(data.message || 'Demande de retrait enregistrée — un administrateur la traitera.');
      setIsWithdrawDialogOpen(false);
      fetchWallet();
    } catch (error) {
      console.error('Withdrawal request error:', error);
      toast.error('Erreur lors de la demande de retrait');
    } finally {
      setIsRequestingWithdrawal(false);
    }
  };

  // Règlement de la commission espèces due (débloque retraits + acceptations)
  const handleSettleDebt = async () => {
    if (!washer.stationId || !wallet || wallet.cashDebt <= 0) return;
    if (
      !window.confirm(
        `Régler ${formatXof(wallet.cashDebt)} de commission espèces depuis le solde de la station ?`
      )
    ) {
      return;
    }
    setIsSettlingDebt(true);
    try {
      const res = await fetch(`/api/stations/${washer.stationId}/settle-commission`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await parseJsonResponse<{ success?: boolean; message?: string; error?: string }>(res);
      if (!data?.success) {
        toast.error(data?.error || 'Erreur lors du règlement');
        return;
      }
      toast.success(data.message || 'Commission réglée.');
      fetchWallet();
    } catch (error) {
      console.error('Settle debt error:', error);
      toast.error('Erreur lors du règlement');
    } finally {
      setIsSettlingDebt(false);
    }
  };

  // ---------- Station editing ----------
  const openStationDialog = () => {
    setStationForm({
      name: station?.name || '',
      address: station?.address || '',
      phone: station?.phone || '',
      description: station?.description || '',
      email: station?.email || '',
    });
    setIsStationDialogOpen(true);
  };

  const handleSaveStation = async () => {
    if (!washer.stationId) {
      toast.error('Aucune station associée à ce compte');
      return;
    }
    if (!stationForm.name.trim()) {
      toast.error('Le nom de la station est requis');
      return;
    }
    if (!stationForm.address.trim()) {
      toast.error('L\'adresse de la station est requise');
      return;
    }

    setIsSavingStation(true);
    try {
      const res = await fetch(`/api/stations/${washer.stationId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: stationForm.name.trim(),
          address: stationForm.address.trim(),
          phone: stationForm.phone.trim() || null,
          email: stationForm.email.trim() || null,
          description: stationForm.description.trim() || null,
        }),
      });
      const data = await parseJsonResponse<{ success: boolean; station: Station; error?: string }>(res);
      if (!data) {
        toast.error('Erreur lors de la mise à jour de la station');
        return;
      }
      if (!data.success) {
        toast.error(data.error || 'Erreur lors de la mise à jour de la station');
        return;
      }
      setStation(data.station);
      setIsStationDialogOpen(false);
      toast.success('Station mise à jour avec succès');
    } catch (error) {
      console.error('Save station error:', error);
      toast.error('Erreur lors de la mise à jour de la station');
    } finally {
      setIsSavingStation(false);
    }
  };

  // ---------- Service add/edit/delete ----------
  const openAddServiceDialog = () => {
    setEditingService(null);
    setServiceForm(emptyServiceForm);
    setIsServiceDialogOpen(true);
  };

  const openEditServiceDialog = (service: Service) => {
    setEditingService(service);
    setServiceForm({
      name: service.name || '',
      description: service.description || '',
      price: service.price !== undefined ? String(service.price) : '',
      duration: service.duration !== undefined ? String(service.duration) : '',
      category: service.category || 'standard',
      image: service.image || '',
      coverage: service.coverage === 'EXTERIOR' ? 'EXTERIOR' : 'FULL',
    });
    setIsServiceDialogOpen(true);
  };

  const handleSaveService = async () => {
    if (!washer.stationId) {
      toast.error('Aucune station associée à ce compte');
      return;
    }
    if (!serviceForm.name.trim()) {
      toast.error('Le nom du service est requis');
      return;
    }
    const numericPrice = parseFloat(serviceForm.price);
    if (isNaN(numericPrice) || numericPrice < 0) {
      toast.error('Prix invalide');
      return;
    }
    const numericDuration = parseInt(serviceForm.duration, 10);
    if (isNaN(numericDuration) || numericDuration <= 0) {
      toast.error('Durée invalide (en minutes)');
      return;
    }

    setIsSavingService(true);
    try {
      if (editingService) {
        // Update existing service
        const res = await fetch(`/api/services/${editingService.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: serviceForm.name.trim(),
            description: serviceForm.description.trim() || null,
            price: numericPrice,
            duration: numericDuration,
            category: serviceForm.category,
            image: serviceForm.image.trim() || null,
            coverage: serviceForm.coverage === 'EXTERIOR' ? 'EXTERIOR' : 'FULL',
          }),
        });
        const data = await parseJsonResponse<{ success: boolean; service: Service; error?: string }>(res);
        if (!data || !data.success) {
          toast.error(data?.error || 'Erreur lors de la mise à jour du service');
          return;
        }
        setServices(prev => prev.map(s => (s.id === editingService.id ? data.service : s)));
        toast.success('Service mis à jour avec succès');
      } else {
        // Create new service via the station-scoped endpoint
        const res = await fetch(`/api/stations/${washer.stationId}/services`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: serviceForm.name.trim(),
            description: serviceForm.description.trim() || null,
            price: numericPrice,
            duration: numericDuration,
            category: serviceForm.category,
            image: serviceForm.image.trim() || null,
            coverage: serviceForm.coverage === 'EXTERIOR' ? 'EXTERIOR' : 'FULL',
          }),
        });
        const data = await parseJsonResponse<{ success: boolean; service: Service; error?: string }>(res);
        if (!data || !data.success) {
          toast.error(data?.error || 'Erreur lors de la création du service');
          return;
        }
        setServices(prev => [...prev, data.service].sort((a, b) => a.price - b.price));
        toast.success('Service créé avec succès');
      }
      setIsServiceDialogOpen(false);
      setEditingService(null);
    } catch (error) {
      console.error('Save service error:', error);
      toast.error('Erreur lors de l\'enregistrement du service');
    } finally {
      setIsSavingService(false);
    }
  };

  const handleDeleteService = async (service: Service) => {
    if (!window.confirm(`Supprimer le service "${service.name}" ?`)) return;
    setDeletingServiceId(service.id);
    try {
      const res = await fetch(`/api/services/${service.id}`, { method: 'DELETE' });
      const data = await parseJsonResponse<{ success: boolean; error?: string }>(res);
      if (!data || !data.success) {
        toast.error(data?.error || 'Erreur lors de la suppression du service');
        return;
      }
      setServices(prev => prev.filter(s => s.id !== service.id));
      toast.success('Service supprimé');
    } catch (error) {
      console.error('Delete service error:', error);
      toast.error('Erreur lors de la suppression du service');
    } finally {
      setDeletingServiceId(null);
    }
  };

  // ---------- Derived data ----------
  const pendingOrders = orders.filter((o) => o.status === 'PENDING');
  const activeOrders = orders.filter((o) => ACTIVE_ORDER_STATUSES.includes(o.status));
  const completedOrders = orders.filter((o) => o.status === 'COMPLETED');
  const cancelledOrders = orders.filter((o) => o.status === 'CANCELLED');

  const filteredOrders =
    orderFilter === 'ALL'
      ? orders
      : orderFilter === 'PENDING'
        ? pendingOrders
        : orderFilter === 'ACTIVE'
          ? activeOrders
          : orderFilter === 'COMPLETED'
            ? completedOrders
            : cancelledOrders;

  // ---------- Render helpers ----------
  const displayName = user?.name || washer.user?.name || 'Propriétaire';

  const goOrders = (filter: OrderFilter) => {
    setOrderFilter(filter);
    setActiveTab('orders');
  };

  return (
    <div className="flex-1 flex flex-col bg-[#FAFAFA] overflow-hidden">
      {/* Android Status Bar — aperçu desktop uniquement */}
      <div className="h-6 bg-[#FF9800] hidden md:flex items-center justify-between px-4 flex-shrink-0 sticky top-0 z-50">
        <span className="text-white text-xs font-medium">
          {new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}
        </span>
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

      {/* Header — sur mobile il colle au haut (pas de barre factice) + safe-area */}
      <div className="bg-white border-b px-4 py-3 flex-shrink-0 sticky top-0 md:top-6 z-40 max-md:pt-[calc(0.75rem+max(env(safe-area-inset-top),var(--safe-area-inset-top,0px)))]">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 bg-gradient-to-br from-[#C2410C] to-[#9A3412] rounded-full flex items-center justify-center text-white">
              <Building2 className="w-6 h-6" />
            </div>
            <div>
              <div className="font-semibold text-[#212121]">{station?.name || displayName}</div>
              <div className="flex items-center gap-1">
                <span className="text-xs px-2 py-0.5 rounded-full bg-[#FFE0B2] text-[#E65100] font-medium">
                  Station partenaire
                </span>
                {station?.rating ? (
                  <>
                    <Star className="w-3.5 h-3.5 text-[#FFC107] fill-[#FFC107]" />
                    <span className="text-xs text-[#757575]">{station.rating.toFixed(1)}</span>
                  </>
                ) : null}
              </div>
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={refreshAll}
            className="text-[#C2410C] hover:bg-[#FFF3E0]"
            aria-label="Rafraîchir"
          >
            <RefreshCw className="w-5 h-5" />
          </Button>
        </div>
      </div>

      {/* Main content */}
      <div className="flex-1 overflow-y-auto pb-[calc(4.5rem+max(env(safe-area-inset-bottom),var(--safe-area-inset-bottom,0px)))]">
        {activeTab === 'dashboard' && (
          <DashboardSection
            station={station}
            displayName={displayName}
            pendingOrders={pendingOrders}
            activeCount={activeOrders.length}
            completedCount={completedOrders.length}
            wallet={wallet}
            isLoading={isLoadingOrders || isLoadingWallet}
            busyOrderId={busyOrderId}
            onAccept={handleAcceptOrder}
            onRefuse={(order) => {
              setRefuseReason('');
              setRefuseOrder(order);
            }}
            onSeeOrders={goOrders}
            onSeeWallet={() => setActiveTab('wallet')}
          />
        )}
        {activeTab === 'orders' && (
          <OrdersSection
            orders={filteredOrders}
            allOrders={orders}
            filter={orderFilter}
            onFilterChange={setOrderFilter}
            isLoading={isLoadingOrders}
            busyOrderId={busyOrderId}
            onRefresh={fetchOrders}
            onAccept={handleAcceptOrder}
            onRefuse={(order) => {
              setRefuseReason('');
              setRefuseOrder(order);
            }}
            onTransition={transitionOrder}
            onStartWash={handleStartWash}
            onComplete={handleCompleteOrder}
            onPhoto={openPhotoDialog}
          />
        )}
        {activeTab === 'wallet' && (
          <WalletSection
            wallet={wallet}
            ledger={ledger}
            withdrawals={withdrawals}
            isLoading={isLoadingWallet}
            onRequestWithdrawal={openWithdrawDialog}
            onSettleDebt={handleSettleDebt}
            isSettlingDebt={isSettlingDebt}
            onRefresh={fetchWallet}
          />
        )}
        {activeTab === 'services' && (
          <ServicesSection
            services={services}
            isLoading={isLoadingServices}
            onAdd={openAddServiceDialog}
            onEdit={openEditServiceDialog}
            onDelete={handleDeleteService}
            deletingServiceId={deletingServiceId}
          />
        )}
        {activeTab === 'profile' && (
          <div className="p-4 space-y-4">
            <StationInfoSection station={station} isLoading={isLoadingStation} onEdit={openStationDialog} />
            <AccountSection displayName={displayName} phone={user?.phone || washer.user?.phone || ''} onLogout={onLogout} />
          </div>
        )}
      </div>

      {/* Bottom navigation (safe-area iOS incluse) */}
      <nav className={`fixed bottom-0 left-0 right-0 bg-white border-t border-[#E0E0E0] flex justify-around items-stretch h-[calc(3.5rem+max(env(safe-area-inset-bottom),var(--safe-area-inset-bottom,0px)))] pb-[max(env(safe-area-inset-bottom),var(--safe-area-inset-bottom,0px))] z-50 shadow-[0_-2px_10px_rgba(0,0,0,0.1)]${keyboardOpen ? ' hidden' : ''}`}>
        {[
          { id: 'dashboard', icon: LayoutDashboard, label: 'Tableau de bord' },
          { id: 'orders', icon: ShoppingBag, label: 'Mes commandes' },
          { id: 'wallet', icon: Wallet, label: 'Portefeuille' },
          { id: 'services', icon: Tag, label: 'Services' },
          { id: 'profile', icon: Building2, label: 'Établissement' },
        ].map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as typeof activeTab)}
              className={`relative flex-1 flex flex-col items-center justify-center py-1 px-1 transition-all active:scale-95 active:bg-[#F5F5F5] ${
                isActive ? 'text-[#C2410C]' : 'text-[#757575]'
              }`}
              aria-label={tab.label}
            >
              <tab.icon className={`w-6 h-6 ${isActive ? 'fill-current' : ''}`} />
              <span className="text-[10px] font-medium mt-0.5">{tab.label}</span>
              {/* Pastille Nouvelles demandes */}
              {tab.id === 'orders' && pendingOrders.length > 0 && (
                <span className="absolute top-1 right-[18%] min-w-[18px] h-[18px] px-1 rounded-full bg-[#E53935] text-white text-[10px] font-bold flex items-center justify-center">
                  {pendingOrders.length}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Station edit dialog */}
      <Dialog open={isStationDialogOpen} onOpenChange={setIsStationDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Modifier la station</DialogTitle>
            <DialogDescription>
              Mettez à jour les informations de votre station de lavage.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="station-name">Nom de la station *</Label>
              <Input
                id="station-name"
                value={stationForm.name}
                onChange={(e) => setStationForm(prev => ({ ...prev, name: e.target.value }))}
                placeholder="Ex: Socline Premium Wash"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="station-address">Adresse *</Label>
              <Input
                id="station-address"
                value={stationForm.address}
                onChange={(e) => setStationForm(prev => ({ ...prev, address: e.target.value }))}
                placeholder="Ex: Boulevard du Mono, Lomé"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="station-phone">Téléphone</Label>
                <Input
                  id="station-phone"
                  value={stationForm.phone}
                  onChange={(e) => setStationForm(prev => ({ ...prev, phone: e.target.value }))}
                  placeholder="+228 90 00 00 00"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="station-email">Email</Label>
                <Input
                  id="station-email"
                  type="email"
                  value={stationForm.email}
                  onChange={(e) => setStationForm(prev => ({ ...prev, email: e.target.value }))}
                  placeholder="station@email.com"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="station-description">Description</Label>
              <Textarea
                id="station-description"
                value={stationForm.description}
                onChange={(e) => setStationForm(prev => ({ ...prev, description: e.target.value }))}
                placeholder="Décrivez votre station..."
                rows={3}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setIsStationDialogOpen(false)}
              disabled={isSavingStation}
            >
              Annuler
            </Button>
            <Button
              onClick={handleSaveStation}
              disabled={isSavingStation}
              className="bg-[#C2410C] hover:bg-[#9A3412] text-white"
            >
              {isSavingStation ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Enregistrement...
                </>
              ) : (
                'Enregistrer'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Service add/edit dialog */}
      <Dialog open={isServiceDialogOpen} onOpenChange={(open) => {
        setIsServiceDialogOpen(open);
        if (!open) setEditingService(null);
      }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{editingService ? 'Modifier le service' : 'Nouveau service'}</DialogTitle>
            <DialogDescription>
              {editingService
                ? 'Mettez à jour les informations de ce service.'
                : 'Ajoutez un nouveau service ou tarif à votre station.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="service-name">Nom du service *</Label>
              <Input
                id="service-name"
                value={serviceForm.name}
                onChange={(e) => setServiceForm(prev => ({ ...prev, name: e.target.value }))}
                placeholder="Ex: Lavage extérieur premium"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="service-description">Description</Label>
              <Textarea
                id="service-description"
                value={serviceForm.description}
                onChange={(e) => setServiceForm(prev => ({ ...prev, description: e.target.value }))}
                placeholder="Décrivez ce qui est inclus..."
                rows={3}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="service-price">Prix (XOF) *</Label>
                <Input
                  id="service-price"
                  type="number"
                  inputMode="decimal"
                  value={serviceForm.price}
                  onChange={(e) => setServiceForm(prev => ({ ...prev, price: e.target.value }))}
                  placeholder="5000"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="service-duration">Durée (min) *</Label>
                <Input
                  id="service-duration"
                  type="number"
                  inputMode="numeric"
                  value={serviceForm.duration}
                  onChange={(e) => setServiceForm(prev => ({ ...prev, duration: e.target.value }))}
                  placeholder="30"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="service-category">Catégorie</Label>
              <Select
                value={serviceForm.category}
                onValueChange={(value) => setServiceForm(prev => ({ ...prev, category: value }))}
              >
                <SelectTrigger id="service-category" className="w-full">
                  <SelectValue placeholder="Choisir une catégorie" />
                </SelectTrigger>
                <SelectContent>
                  {SERVICE_CATEGORIES.map((cat) => (
                    <SelectItem key={cat.value} value={cat.value}>
                      {cat.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="service-coverage">Prestation</Label>
              <Select
                value={serviceForm.coverage}
                onValueChange={(value) => setServiceForm(prev => ({ ...prev, coverage: value }))}
              >
                <SelectTrigger id="service-coverage" className="w-full">
                  <SelectValue placeholder="Choisir la prestation" />
                </SelectTrigger>
                <SelectContent>
                  {SERVICE_COVERAGES.map((cov) => (
                    <SelectItem key={cov.value} value={cov.value}>
                      {cov.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-[#757575]">
                « Extérieur seul » ne couvre que la carrosserie. « Complet » inclut aussi l&apos;intérieur.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="service-image">URL de l&apos;image</Label>
              <Input
                id="service-image"
                value={serviceForm.image}
                onChange={(e) => setServiceForm(prev => ({ ...prev, image: e.target.value }))}
                placeholder="https://..."
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setIsServiceDialogOpen(false);
                setEditingService(null);
              }}
              disabled={isSavingService}
            >
              Annuler
            </Button>
            <Button
              onClick={handleSaveService}
              disabled={isSavingService}
              className="bg-[#C2410C] hover:bg-[#9A3412] text-white"
            >
              {isSavingService ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Enregistrement...
                </>
              ) : (
                editingService ? 'Mettre à jour' : 'Créer le service'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Refuse dialog — motif obligatoire */}
      <Dialog open={!!refuseOrder} onOpenChange={(open) => {
        if (!open) {
          setRefuseOrder(null);
          setRefuseReason('');
        }
      }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Refuser la commande</DialogTitle>
            <DialogDescription>
              {refuseOrder
                ? `Commande ${refuseOrder.orderNumber} — « ${refuseOrder.service?.name || ''} ». Le motif sera transmis au client.`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="refuse-reason">Motif du refus *</Label>
            <Textarea
              id="refuse-reason"
              value={refuseReason}
              onChange={(e) => setRefuseReason(e.target.value)}
              placeholder="Ex: personnel complet, créneau indisponible, panne d'eau..."
              rows={3}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setRefuseOrder(null);
                setRefuseReason('');
              }}
            >
              Annuler
            </Button>
            <Button
              onClick={handleRefuseOrder}
              className="bg-[#E53935] hover:bg-[#C62828] text-white"
            >
              <XCircle className="w-4 h-4 mr-2" /> Refuser la commande
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Photo capture dialog (BEFORE / AFTER) */}
      <Dialog open={!!photoDialog} onOpenChange={(open) => {
        if (!open) {
          setPhotoDialog(null);
          setPendingTransition(null);
          setPhotoPreview('');
          setPhotoFile(null);
        }
      }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {photoDialog?.type === 'BEFORE' ? 'Photo avant lavage' : 'Photo après lavage'}
            </DialogTitle>
            <DialogDescription>
              {photoDialog?.type === 'BEFORE'
                ? 'Photographiez le véhicule tel qu\'il arrive — cette photo sert de preuve au client.'
                : 'Photographiez le résultat final — elle est obligatoire pour terminer la prestation.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <label className="block border-2 border-dashed border-[#E0E0E0] rounded-lg p-6 text-center cursor-pointer hover:border-[#C2410C] transition-colors">
              <Camera className="w-8 h-8 text-[#C2410C] mx-auto mb-2" />
              <span className="text-sm text-[#616161]">
                {photoFile ? 'Changer la photo' : 'Prendre / choisir une photo'}
              </span>
              <input
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(e) => handlePhotoSelected(e.target.files?.[0] ?? null)}
              />
            </label>
            {photoPreview ? (
               
              <img
                src={photoPreview}
                alt={photoDialog?.type === 'BEFORE' ? 'Photo avant lavage' : 'Photo après lavage'}
                className="w-full rounded-lg border border-[#E0E0E0]"
              />
            ) : null}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setPhotoDialog(null);
                setPendingTransition(null);
                setPhotoPreview('');
                setPhotoFile(null);
              }}
              disabled={isUploadingPhoto}
            >
              Annuler
            </Button>
            <Button
              onClick={handleUploadPhoto}
              disabled={!photoPreview || isUploadingPhoto}
              className="bg-[#C2410C] hover:bg-[#9A3412] text-white"
            >
              {isUploadingPhoto ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Envoi...
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4 mr-2" /> Enregistrer
                  {pendingTransition === 'IN_PROGRESS' ? ' et commencer' : pendingTransition === 'COMPLETED' ? ' et terminer' : ''}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Withdrawal request dialog */}
      <Dialog open={isWithdrawDialogOpen} onOpenChange={setIsWithdrawDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Demande de retrait</DialogTitle>
            <DialogDescription>
              Le retrait est validé par un administrateur SOCLINE avant versement Mobile Money.
              Solde disponible : {formatXof(wallet?.balance ?? 0)}.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="withdraw-amount">Montant (XOF) *</Label>
              <Input
                id="withdraw-amount"
                type="number"
                inputMode="numeric"
                value={withdrawAmount}
                onChange={(e) => setWithdrawAmount(e.target.value)}
                placeholder="5000"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="withdraw-operator">Opérateur Mobile Money *</Label>
              <Select value={withdrawOperatorId} onValueChange={setWithdrawOperatorId}>
                <SelectTrigger id="withdraw-operator" className="w-full">
                  <SelectValue placeholder="Choisir un opérateur" />
                </SelectTrigger>
                <SelectContent>
                  {operators.map((op) => (
                    <SelectItem key={op.id} value={op.id}>
                      {op.name} ({op.minAmount.toLocaleString('fr-FR')}–{op.maxAmount.toLocaleString('fr-FR')} XOF)
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="withdraw-phone">Numéro Mobile Money *</Label>
              <Input
                id="withdraw-phone"
                type="tel"
                value={withdrawPhone}
                onChange={(e) => setWithdrawPhone(e.target.value)}
                placeholder="90 00 00 00"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsWithdrawDialogOpen(false)} disabled={isRequestingWithdrawal}>
              Annuler
            </Button>
            <Button
              onClick={handleRequestWithdrawal}
              disabled={isRequestingWithdrawal || operators.length === 0}
              className="bg-[#C2410C] hover:bg-[#9A3412] text-white"
            >
              {isRequestingWithdrawal ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Envoi...
                </>
              ) : (
                'Envoyer la demande'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ---------- Sub-components ----------

// Stat card du tableau de bord
function StatCard({
  icon: Icon,
  label,
  value,
  tone,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  tone: 'amber' | 'blue' | 'green' | 'emerald';
  onClick?: () => void;
}) {
  const tones: Record<string, string> = {
    amber: 'bg-[#FFF3E0] text-[#E65100]',
    blue: 'bg-[#E3F2FD] text-[#1565C0]',
    green: 'bg-[#E8F5E9] text-[#2E7D32]',
    emerald: 'bg-[#E0F2F1] text-[#00695C]',
  };
  const content = (
    <>
      <div className={`w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 ${tones[tone]}`}>
        <Icon className="w-5 h-5" />
      </div>
      <div className="min-w-0">
        <p className="text-xs text-[#757575]">{label}</p>
        <p className="text-lg font-bold text-[#212121] truncate">{value}</p>
      </div>
    </>
  );
  if (onClick) {
    return (
      <button onClick={onClick} className="text-left active:scale-[0.98] transition-transform w-full">
        <Card className="border-0 shadow-sm">
          <CardContent className="p-4 flex items-center gap-3">{content}</CardContent>
        </Card>
      </button>
    );
  }
  return (
    <Card className="border-0 shadow-sm">
      <CardContent className="p-4 flex items-center gap-3">{content}</CardContent>
    </Card>
  );
}

function DashboardSection({
  station,
  displayName,
  pendingOrders,
  activeCount,
  completedCount,
  wallet,
  isLoading,
  busyOrderId,
  onAccept,
  onRefuse,
  onSeeOrders,
  onSeeWallet,
}: {
  station: Station | null;
  displayName: string;
  pendingOrders: Order[];
  activeCount: number;
  completedCount: number;
  wallet: StationWallet | null;
  isLoading: boolean;
  busyOrderId: string | null;
  onAccept: (order: Order) => void;
  onRefuse: (order: Order) => void;
  onSeeOrders: (filter: OrderFilter) => void;
  onSeeWallet: () => void;
}) {
  return (
    <div className="p-4 space-y-4">
      {/* Salutation */}
      <div>
        <h2 className="text-lg font-bold text-[#212121]">Bonjour {displayName}</h2>
        <p className="text-sm text-[#757575]">
          {station?.name
            ? `Voici l'activité de votre station ${station.name}.`
            : 'Voici l\'activité de votre station.'}
        </p>
      </div>

      {/* Stat cards */}
      <div className="grid grid-cols-2 gap-3">
        <StatCard
          icon={Inbox}
          label="Nouvelles demandes"
          value={isLoading ? '…' : String(pendingOrders.length).padStart(2, '0')}
          tone="amber"
          onClick={() => onSeeOrders('PENDING')}
        />
        <StatCard
          icon={Clock}
          label="En traitement"
          value={isLoading ? '…' : String(activeCount).padStart(2, '0')}
          tone="blue"
          onClick={() => onSeeOrders('ACTIVE')}
        />
        <StatCard
          icon={Wallet}
          label="Solde disponible"
          value={isLoading || !wallet ? '…' : formatXof(wallet.balance)}
          tone="green"
          onClick={onSeeWallet}
        />
        <StatCard
          icon={CheckCircle2}
          label="Prestations terminées"
          value={isLoading ? '…' : String(completedCount).padStart(2, '0')}
          tone="emerald"
          onClick={() => onSeeOrders('COMPLETED')}
        />
      </div>

      {/* Commission espèces à régler */}
      {wallet && wallet.cashDebt > 0 && (
        <button onClick={onSeeWallet} className="w-full text-left active:scale-[0.99] transition-transform">
          <Card className="border-0 shadow-sm border-l-4 border-l-[#FB8C00]">
            <CardContent className="p-4 flex items-center gap-3">
              <Banknote className="w-6 h-6 text-[#E65100] flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-[#212121]">Commission espèces à régler</p>
                <p className="text-xs text-[#757575]">
                  {formatXof(wallet.cashDebt)} dus à SOCLINE — règlement depuis le portefeuille.
                </p>
              </div>
              <ChevronRight className="w-5 h-5 text-[#9E9E9E]" />
            </CardContent>
          </Card>
        </button>
      )}

      {/* Nouvelles demandes */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h3 className="font-semibold text-[#212121]">Nouvelles demandes</h3>
          {pendingOrders.length > 0 && (
            <button
              onClick={() => onSeeOrders('PENDING')}
              className="text-sm text-[#C2410C] font-medium flex items-center"
            >
              Tout voir <ChevronRight className="w-4 h-4" />
            </button>
          )}
        </div>
        {isLoading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="w-8 h-8 text-[#C2410C] animate-spin" />
          </div>
        ) : pendingOrders.length === 0 ? (
          <Card className="border-0 shadow-sm">
            <CardContent className="p-6 text-center">
              <Inbox className="w-10 h-10 text-[#C2410C] mx-auto mb-2" />
              <p className="font-medium text-[#212121]">Aucune nouvelle demande</p>
              <p className="text-sm text-[#757575] mt-1">
                Les nouvelles commandes des clients apparaissent ici en temps réel.
              </p>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-3">
            {pendingOrders.slice(0, 3).map((order) => (
              <ActionableOrderCard
                key={order.id}
                order={order}
                busy={busyOrderId === order.id}
                onAccept={onAccept}
                onRefuse={onRefuse}
                onTransition={() => undefined}
                onStartWash={() => undefined}
                onComplete={() => undefined}
                onPhoto={() => undefined}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function OrdersSection({
  orders,
  allOrders,
  filter,
  onFilterChange,
  isLoading,
  busyOrderId,
  onRefresh,
  onAccept,
  onRefuse,
  onTransition,
  onStartWash,
  onComplete,
  onPhoto,
}: {
  orders: Order[];
  allOrders: Order[];
  filter: OrderFilter;
  onFilterChange: (filter: OrderFilter) => void;
  isLoading: boolean;
  busyOrderId: string | null;
  onRefresh: () => void;
  onAccept: (order: Order) => void;
  onRefuse: (order: Order) => void;
  onTransition: (order: Order, status: OrderStatus) => void;
  onStartWash: (order: Order) => void;
  onComplete: (order: Order) => void;
  onPhoto: (order: Order, type: 'BEFORE' | 'AFTER', then?: 'IN_PROGRESS' | 'COMPLETED') => void;
}) {
  const pendingCount = allOrders.filter((o) => o.status === 'PENDING').length;
  const activeCount = allOrders.filter((o) => ACTIVE_ORDER_STATUSES.includes(o.status)).length;
  const completedCount = allOrders.filter((o) => o.status === 'COMPLETED').length;
  const cancelledCount = allOrders.filter((o) => o.status === 'CANCELLED').length;

  const filters: { id: OrderFilter; label: string; count: number }[] = [
    { id: 'ALL', label: 'Toutes', count: allOrders.length },
    { id: 'PENDING', label: 'En attente', count: pendingCount },
    { id: 'ACTIVE', label: 'En traitement', count: activeCount },
    { id: 'COMPLETED', label: 'Terminées', count: completedCount },
    { id: 'CANCELLED', label: 'Annulées', count: cancelledCount },
  ];

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-semibold text-[#212121]">Mes commandes</h2>
          <p className="text-xs text-[#757575]">
            {allOrders.length} commande{allOrders.length !== 1 ? 's' : ''} au total
          </p>
        </div>
        <Button
          onClick={onRefresh}
          variant="ghost"
          size="sm"
          className="text-[#C2410C] hover:bg-[#FFF3E0]"
          aria-label="Rafraîchir"
        >
          <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {/* Filtres */}
      <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
        {filters.map((f) => (
          <button
            key={f.id}
            onClick={() => onFilterChange(f.id)}
            className={`flex-shrink-0 text-xs px-3 py-1.5 rounded-full border transition-colors ${
              filter === f.id
                ? 'bg-[#C2410C] text-white border-[#C2410C] font-medium'
                : 'bg-white text-[#616161] border-[#E0E0E0]'
            }`}
          >
            {f.label}
            {f.count > 0 && <span className="ml-1 font-semibold">{f.count}</span>}
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="w-8 h-8 text-[#C2410C] animate-spin" />
        </div>
      ) : orders.length === 0 ? (
        <Card className="border-0 shadow-sm">
          <CardContent className="p-8 text-center">
            <ShoppingBag className="w-12 h-12 text-[#C2410C] mx-auto mb-3" />
            <p className="font-medium text-[#212121]">
              {filter === 'PENDING'
                ? 'Aucune demande en attente'
                : filter === 'ACTIVE'
                  ? 'Aucune commande en traitement'
                  : filter === 'COMPLETED'
                    ? 'Aucune prestation terminée'
                    : filter === 'CANCELLED'
                      ? 'Aucune commande annulée'
                      : 'Aucune commande pour le moment'}
            </p>
            <p className="text-sm text-[#757575] mt-1">
              Les commandes passées par les clients apparaissent ici.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {orders.map((order) => (
            <ActionableOrderCard
              key={order.id}
              order={order}
              busy={busyOrderId === order.id}
              onAccept={onAccept}
              onRefuse={onRefuse}
              onTransition={onTransition}
              onStartWash={onStartWash}
              onComplete={onComplete}
              onPhoto={onPhoto}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// Badge du mode de paiement — la station doit savoir si elle encaisse.
function PaymentBadge({ order }: { order: Order }) {
  if (order.isSubscriptionOrder) {
    return (
      <span className="text-xs px-2 py-0.5 rounded-full bg-[#F3E5F5] text-[#6A1B9A] font-medium">
        Abonnement — séance
      </span>
    );
  }
  if (order.isCompanyOrder) {
    return (
      <span className="text-xs px-2 py-0.5 rounded-full bg-[#E3F2FD] text-[#1565C0] font-medium">
        {order.company?.name ? `Entreprise — ${order.company.name}` : 'Entreprise'}
      </span>
    );
  }
  const method = order.payment?.method;
  if (method === 'CASH') {
    return (
      <span className="text-xs px-2 py-0.5 rounded-full bg-[#FFF3E0] text-[#E65100] font-medium">
        Espèces — à encaisser
      </span>
    );
  }
  if (method === 'WALLET') {
    return (
      <span className="text-xs px-2 py-0.5 rounded-full bg-[#E8F5E9] text-[#2E7D32] font-medium">
        Portefeuille — réglé
      </span>
    );
  }
  return (
    <span className="text-xs px-2 py-0.5 rounded-full bg-[#EEEEEE] text-[#616161] font-medium">
      Paiement à confirmer
    </span>
  );
}

// Carte de commande ACTIONNABLE — le cœur de l'espace de travail station.
function ActionableOrderCard({
  order,
  busy,
  onAccept,
  onRefuse,
  onTransition,
  onStartWash,
  onComplete,
  onPhoto,
}: {
  order: Order;
  busy: boolean;
  onAccept: (order: Order) => void;
  onRefuse: (order: Order) => void;
  onTransition: (order: Order, status: OrderStatus) => void;
  onStartWash: (order: Order) => void;
  onComplete: (order: Order) => void;
  onPhoto: (order: Order, type: 'BEFORE' | 'AFTER', then?: 'IN_PROGRESS' | 'COMPLETED') => void;
}) {
  const statusLabel = ORDER_STATUS_LABELS[order.status] || order.status;
  const statusColor = ORDER_STATUS_COLORS[order.status] || 'bg-gray-100 text-gray-800';
  const car = order.car;

  return (
    <Card className="border-0 shadow-sm">
      <CardContent className="p-4">
        {/* En-tête : numéro, service, statut */}
        <div className="flex items-start justify-between gap-2 mb-2">
          <div className="min-w-0">
            <p className="text-xs text-[#6B6B6B] font-mono">#{order.orderNumber}</p>
            <p className="font-semibold text-[#212121] truncate">
              {order.service?.name || 'Service'}
            </p>
          </div>
          <span className={`text-xs px-2 py-0.5 rounded-full flex-shrink-0 ${statusColor}`}>
            {statusLabel}
          </span>
        </div>

        {/* Client */}
        <div className="space-y-1.5 text-sm">
          <div className="flex items-center gap-2 text-[#757575]">
            <UserIcon className="w-4 h-4 text-[#C2410C] flex-shrink-0" />
            <span className="truncate">{order.client?.name || 'Client'}</span>
            {order.client?.phone ? (
              <a
                href={`tel:${order.client.phone}`}
                className="text-xs text-[#1565C0] underline underline-offset-1 flex items-center gap-0.5"
              >
                <Phone className="w-3 h-3" /> {order.client.phone}
              </a>
            ) : null}
          </div>

          {/* Véhicule */}
          {car ? (
            <div className="flex items-center gap-2 text-[#757575]">
              <Car className="w-4 h-4 text-[#C2410C] flex-shrink-0" />
              <span className="truncate">
                {[car.brand, car.model].filter(Boolean).join(' ') || 'Véhicule'}
                {car.color ? ` · ${car.color}` : ''}
                {' · '}
                <span className="font-semibold text-[#424242]">{car.plateNumber}</span>
              </span>
            </div>
          ) : null}

          {/* Lieu */}
          <div className="flex items-center gap-2 text-[#757575]">
            <MapPin className="w-4 h-4 text-[#C2410C] flex-shrink-0" />
            <span className="truncate">
              {order.isHomeService ? `À domicile — ${order.address}` : 'Sur place — à la station'}
            </span>
          </div>

          {/* Date */}
          <div className="flex items-center gap-2 text-[#757575]">
            <Calendar className="w-4 h-4 text-[#C2410C] flex-shrink-0" />
            <span>{formatDate(order.createdAt)}</span>
          </div>
        </div>

        {/* Photos de preuve */}
        {(order.beforePhotoUrl || order.afterPhotoUrl) && (
          <div className="flex gap-2 mt-3">
            {order.beforePhotoUrl ? (
               
              <img
                src={order.beforePhotoUrl}
                alt="Photo avant lavage"
                className="w-16 h-16 object-cover rounded-lg border border-[#E0E0E0]"
              />
            ) : null}
            {order.afterPhotoUrl ? (
               
              <img
                src={order.afterPhotoUrl}
                alt="Photo après lavage"
                className="w-16 h-16 object-cover rounded-lg border border-[#E0E0E0]"
              />
            ) : null}
          </div>
        )}

        {/* Motif d'annulation */}
        {order.status === 'CANCELLED' && order.cancelReason ? (
          <p className="mt-3 text-xs text-[#C62828] bg-[#FFEBEE] rounded-lg px-3 py-2">
            {order.cancelReason}
          </p>
        ) : null}

        {/* Montant + paiement + commission */}
        <div className="mt-3 pt-3 border-t border-[#E0E0E0] space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <PaymentBadge order={order} />
            <span className="font-bold text-[#C2410C] flex-shrink-0">
              {order.isSubscriptionOrder ? 'Séance' : formatXof(order.totalPrice ?? 0)}
            </span>
          </div>
          {order.commission > 0 && !order.isSubscriptionOrder ? (
            <p className="text-[11px] text-[#9E9E9E]">
              Commission SOCLINE {formatXof(order.commission)} — net station{' '}
              {formatXof(Math.max(0, (order.totalPrice ?? 0) - order.commission))}
            </p>
          ) : null}
        </div>

        {/* Actions selon le statut */}
        <div className="mt-3">
          {order.status === 'PENDING' && (
            <div className="flex gap-2">
              <Button
                className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={() => onAccept(order)}
                disabled={busy}
              >
                {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-2" />}
                Accepter
              </Button>
              <Button
                variant="outline"
                className="flex-1 border-[#E53935] text-[#E53935] hover:bg-[#FFEBEE] hover:text-[#E53935]"
                onClick={() => onRefuse(order)}
                disabled={busy}
              >
                <XCircle className="w-4 h-4 mr-2" /> Refuser
              </Button>
            </div>
          )}

          {order.status === 'ACCEPTED' && (
            <div className="space-y-2">
              <div className="flex gap-2">
                {order.isHomeService ? (
                  <Button
                    className="flex-1 bg-[#C2410C] hover:bg-[#9A3412] text-white"
                    onClick={() => onTransition(order, 'EN_ROUTE')}
                    disabled={busy}
                  >
                    {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null} Prendre la route
                  </Button>
                ) : (
                  <Button
                    className="flex-1 bg-[#C2410C] hover:bg-[#9A3412] text-white"
                    onClick={() => onTransition(order, 'ARRIVED')}
                    disabled={busy}
                  >
                    {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null} Véhicule arrivé
                  </Button>
                )}
              </div>
              {!order.beforePhotoUrl && (
                <Button
                  variant="outline"
                  className="w-full border-[#C2410C] text-[#C2410C] hover:bg-[#FFF3E0]"
                  onClick={() => onPhoto(order, 'BEFORE')}
                  disabled={busy}
                >
                  <Camera className="w-4 h-4 mr-2" /> Photo avant lavage
                </Button>
              )}
              <button
                onClick={() => onRefuse(order)}
                className="w-full text-xs text-[#E53935] underline underline-offset-2 py-1"
                disabled={busy}
              >
                Annuler la commande (motif requis)
              </button>
            </div>
          )}

          {order.status === 'EN_ROUTE' && (
            <div className="space-y-2">
              <Button
                className="w-full bg-[#C2410C] hover:bg-[#9A3412] text-white"
                onClick={() => onTransition(order, 'ARRIVED')}
                disabled={busy}
              >
                {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null} Arrivé chez le client
              </Button>
              {!order.beforePhotoUrl && (
                <Button
                  variant="outline"
                  className="w-full border-[#C2410C] text-[#C2410C] hover:bg-[#FFF3E0]"
                  onClick={() => onPhoto(order, 'BEFORE')}
                  disabled={busy}
                >
                  <Camera className="w-4 h-4 mr-2" /> Photo avant lavage
                </Button>
              )}
              <button
                onClick={() => onRefuse(order)}
                className="w-full text-xs text-[#E53935] underline underline-offset-2 py-1"
                disabled={busy}
              >
                Annuler la commande (motif requis)
              </button>
            </div>
          )}

          {order.status === 'ARRIVED' && (
            <div className="space-y-2">
              <Button
                className="w-full bg-[#C2410C] hover:bg-[#9A3412] text-white"
                onClick={() => onStartWash(order)}
                disabled={busy}
              >
                {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
                {order.beforePhotoUrl ? 'Commencer le lavage' : 'Commencer le lavage (photo requise)'}
              </Button>
              {!order.beforePhotoUrl && (
                <Button
                  variant="outline"
                  className="w-full border-[#C2410C] text-[#C2410C] hover:bg-[#FFF3E0]"
                  onClick={() => onPhoto(order, 'BEFORE')}
                  disabled={busy}
                >
                  <Camera className="w-4 h-4 mr-2" /> Photo avant lavage
                </Button>
              )}
            </div>
          )}

          {order.status === 'IN_PROGRESS' && (
            <div className="space-y-2">
              <Button
                className="w-full bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={() => onComplete(order)}
                disabled={busy}
              >
                {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-2" />}
                {order.afterPhotoUrl ? 'Terminer la prestation' : 'Terminer (photo du résultat requise)'}
              </Button>
              {!order.afterPhotoUrl && (
                <Button
                  variant="outline"
                  className="w-full border-[#C2410C] text-[#C2410C] hover:bg-[#FFF3E0]"
                  onClick={() => onPhoto(order, 'AFTER')}
                  disabled={busy}
                >
                  <Camera className="w-4 h-4 mr-2" /> Photo après lavage
                </Button>
              )}
            </div>
          )}

          {order.status === 'COMPLETED' && (
            <p className="text-xs text-[#2E7D32] bg-[#E8F5E9] rounded-lg px-3 py-2 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
              Prestation terminée — revenu net crédité au portefeuille de la station.
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function WalletSection({
  wallet,
  ledger,
  withdrawals,
  isLoading,
  onRequestWithdrawal,
  onSettleDebt,
  isSettlingDebt,
  onRefresh,
}: {
  wallet: StationWallet | null;
  ledger: LedgerEntry[];
  withdrawals: StationWithdrawalRow[];
  isLoading: boolean;
  onRequestWithdrawal: () => void;
  onSettleDebt: () => void;
  isSettlingDebt: boolean;
  onRefresh: () => void;
}) {
  if (isLoading && !wallet) {
    return (
      <div className="p-4 flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 text-[#C2410C] animate-spin" />
      </div>
    );
  }

  const balance = wallet?.balance ?? 0;
  const withdrawBlocked =
    (wallet?.pendingWithdrawals ?? 0) > 0 || balance <= 0 || (wallet?.cashDebt ?? 0) > 0;

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-semibold text-[#212121]">Mon portefeuille</h2>
          <p className="text-xs text-[#757575]">Revenus de la station — commission SOCLINE déduite</p>
        </div>
        <Button
          onClick={onRefresh}
          variant="ghost"
          size="sm"
          className="text-[#C2410C] hover:bg-[#FFF3E0]"
          aria-label="Rafraîchir"
        >
          <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {/* Solde principal */}
      <Card className="border-0 shadow-sm overflow-hidden">
        <div className="bg-gradient-to-r from-[#C2410C] to-[#9A3412] p-5 text-white">
          <p className="text-sm opacity-90 mb-1">Solde disponible</p>
          <HideableBalanceDark
            balance={balance}
            size="xl"
            storageKey="hide-station-balance"
            className="mb-4"
          />
          <Button
            onClick={onRequestWithdrawal}
            disabled={withdrawBlocked}
            className="w-full bg-white text-[#C2410C] hover:bg-white/90"
          >
            <DollarSign className="w-4 h-4 mr-2" />
            Demander un retrait
          </Button>
          <p className="text-xs opacity-80 mt-2 text-center">
            {(wallet?.pendingWithdrawals ?? 0) > 0
              ? 'Une demande de retrait est déjà en attente de validation.'
              : (wallet?.cashDebt ?? 0) > 0
                ? 'Retraits bloqués : réglez d\'abord la commission espèces.'
                : balance <= 0
                  ? 'Aucun solde disponible pour le moment.'
                  : 'Versement Mobile Money après validation par un administrateur.'}
          </p>
        </div>
      </Card>

      {/* Commission espèces à régler */}
      {wallet && wallet.cashDebt > 0 && (
        <Card className="border-0 shadow-sm border-l-4 border-l-[#FB8C00]">
          <CardContent className="p-4 space-y-3">
            <div className="flex items-start gap-3">
              <Banknote className="w-6 h-6 text-[#E65100] flex-shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-[#212121]">
                  Commission espèces due : {formatXof(wallet.cashDebt)}
                </p>
                <p className="text-xs text-[#757575] mt-0.5">
                  Part SOCLINE des prestations encaissées en espèces sur place. Elle bloque vos
                  retraits et vos nouvelles acceptations.
                </p>
              </div>
            </div>
            <Button
              onClick={onSettleDebt}
              disabled={isSettlingDebt || balance < wallet.cashDebt}
              className="w-full bg-[#FB8C00] hover:bg-[#F57C00] text-white"
            >
              {isSettlingDebt ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Règlement...
                </>
              ) : (
                `Régler depuis le solde (${formatXof(wallet.cashDebt)})`
              )}
            </Button>
            {balance < wallet.cashDebt && (
              <p className="text-xs text-[#C62828]">
                Solde insuffisant pour couvrir la dette ({formatXof(balance)} disponibles) —
                contactez SOCLINE pour un règlement en main propre.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {/* Résumé comptable */}
      <div className="grid grid-cols-3 gap-3">
        <Card className="border-0 shadow-sm">
          <CardContent className="p-3">
            <div className="w-9 h-9 bg-[#E8F5E9] rounded-full flex items-center justify-center mb-2">
              <TrendingUp className="w-4 h-4 text-[#2E7D32]" />
            </div>
            <p className="text-[10px] text-[#757575]">Gains cumulés</p>
            <p className="text-sm font-bold text-[#212121] truncate">
              {formatXof(wallet?.totalEarnings ?? 0)}
            </p>
          </CardContent>
        </Card>
        <Card className="border-0 shadow-sm">
          <CardContent className="p-3">
            <div className="w-9 h-9 bg-[#FFEBEE] rounded-full flex items-center justify-center mb-2">
              <Percent className="w-4 h-4 text-[#C62828]" />
            </div>
            <p className="text-[10px] text-[#757575]">Commission SOCLINE</p>
            <p className="text-sm font-bold text-[#212121] truncate">
              {formatXof(wallet?.commissionTotal ?? 0)}
            </p>
          </CardContent>
        </Card>
        <Card className="border-0 shadow-sm">
          <CardContent className="p-3">
            <div className="w-9 h-9 bg-[#FFF3E0] rounded-full flex items-center justify-center mb-2">
              <Banknote className="w-4 h-4 text-[#E65100]" />
            </div>
            <p className="text-[10px] text-[#757575]">Espèces à régler</p>
            <p className="text-sm font-bold text-[#212121] truncate">
              {formatXof(wallet?.cashDebt ?? 0)}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Demandes de retrait */}
      <div>
        <h3 className="font-semibold text-[#212121] mb-2 flex items-center gap-2">
          <History className="w-4 h-4 text-[#C2410C]" /> Mes demandes de retrait
        </h3>
        {withdrawals.length === 0 ? (
          <Card className="border-0 shadow-sm">
            <CardContent className="p-4 text-center text-sm text-[#757575]">
              Aucune demande de retrait pour le moment.
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-2">
            {withdrawals.map((w) => {
              const meta = WITHDRAWAL_STATUS_META[w.status] || { label: w.status, cls: 'bg-gray-100 text-gray-800' };
              return (
                <Card key={w.id} className="border-0 shadow-sm">
                  <CardContent className="p-3 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#212121]">{formatXof(w.amount)}</p>
                      <p className="text-xs text-[#757575] truncate">
                        {w.operator} · {w.phoneNumber}
                      </p>
                      <p className="text-[10px] text-[#9E9E9E]">{formatDate(w.createdAt)}</p>
                    </div>
                    <span className={`text-xs px-2 py-0.5 rounded-full flex-shrink-0 ${meta.cls}`}>
                      {meta.label}
                    </span>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {/* Historique du registre comptable */}
      <div>
        <h3 className="font-semibold text-[#212121] mb-2">Historique du portefeuille</h3>
        {ledger.length === 0 ? (
          <Card className="border-0 shadow-sm">
            <CardContent className="p-4 text-center text-sm text-[#757575]">
              Aucun mouvement pour le moment — les revenus apparaissent à la fin de chaque prestation.
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-2">
            {ledger.map((entry) => {
              const isCredit = entry.amount > 0;
              const isDebit = entry.amount < 0;
              return (
                <Card key={entry.id} className="border-0 shadow-sm">
                  <CardContent className="p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#F5F5F5] text-[#616161] uppercase tracking-wide">
                            {LEDGER_TYPE_LABELS[entry.type] || entry.type}
                          </span>
                          <span className="text-[10px] text-[#9E9E9E]">{formatDate(entry.createdAt)}</span>
                        </div>
                        <p className="text-xs text-[#424242] mt-1 break-words">
                          {entry.description || LEDGER_TYPE_LABELS[entry.type] || entry.type}
                        </p>
                      </div>
                      <div className="text-right flex-shrink-0">
                        <p
                          className={`text-sm font-bold ${
                            isCredit ? 'text-emerald-600' : isDebit ? 'text-red-600' : 'text-[#9E9E9E]'
                          }`}
                        >
                          {isCredit ? '+' : ''}
                          {entry.amount === 0 ? '—' : formatXof(entry.amount)}
                        </p>
                        <p className="text-[10px] text-[#9E9E9E]">
                          Solde : {formatXof(entry.balanceAfter)}
                        </p>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function StationInfoSection({
  station,
  isLoading,
  onEdit,
}: {
  station: Station | null;
  isLoading: boolean;
  onEdit: () => void;
}) {
  if (isLoading && !station) {
    return (
      <div className="p-4 flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 text-[#C2410C] animate-spin" />
      </div>
    );
  }

  if (!station) {
    return (
      <Card className="border-0 shadow-sm">
        <CardContent className="p-6 text-center">
          <AlertCircle className="w-10 h-10 text-[#C2410C] mx-auto mb-3" />
          <p className="font-medium text-[#212121]">Aucune station associée</p>
          <p className="text-sm text-[#757575] mt-1">
            Votre compte n&apos;est pas encore lié à une station. Contactez le support.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      {/* Station hero card */}
      <Card className="border-0 shadow-sm overflow-hidden">
        <div className="bg-gradient-to-r from-[#C2410C] to-[#9A3412] p-5 text-white">
          <div className="flex items-start justify-between">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <Building2 className="w-5 h-5 flex-shrink-0" />
                <h2 className="text-lg font-bold truncate">{station.name}</h2>
              </div>
              {station.rating > 0 ? (
                <div className="flex items-center gap-1">
                  <Star className="w-4 h-4 fill-white text-white" />
                  <span className="text-sm">{station.rating.toFixed(1)}</span>
                  <span className="text-xs opacity-80">
                    ({station.totalRatings} avis)
                  </span>
                </div>
              ) : (
                <span className="text-xs opacity-80">Pas encore d&apos;avis</span>
              )}
            </div>
            <Button
              size="sm"
              onClick={onEdit}
              className="bg-white text-[#C2410C] hover:bg-white/90 flex-shrink-0"
            >
              <Edit className="w-4 h-4 mr-1" /> Modifier
            </Button>
          </div>
        </div>

        <CardContent className="p-4 space-y-3">
          <div className="flex items-start gap-3">
            <MapPin className="w-5 h-5 text-[#C2410C] flex-shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="text-xs text-[#757575]">Adresse</p>
              <p className="text-sm text-[#212121] break-words">{station.address}</p>
            </div>
          </div>
          {station.phone ? (
            <div className="flex items-start gap-3">
              <Phone className="w-5 h-5 text-[#C2410C] flex-shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-xs text-[#757575]">Téléphone</p>
                <p className="text-sm text-[#212121]">{station.phone}</p>
              </div>
            </div>
          ) : null}
          {station.description ? (
            <div className="pt-2 border-t border-[#E0E0E0]">
              <p className="text-xs text-[#757575] mb-1">Description</p>
              <p className="text-sm text-[#212121]">{station.description}</p>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Stats overview */}
      <div className="grid grid-cols-2 gap-3">
        <Card className="border-0 shadow-sm">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-[#FFF3E0] rounded-full flex items-center justify-center">
                <Star className="w-5 h-5 text-[#C2410C]" />
              </div>
              <div>
                <p className="text-xs text-[#757575]">Note</p>
                <p className="text-lg font-bold text-[#C2410C]">
                  {station.rating > 0 ? station.rating.toFixed(1) : '—'}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="border-0 shadow-sm">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-[#FFF3E0] rounded-full flex items-center justify-center">
                <Tag className="w-5 h-5 text-[#C2410C]" />
              </div>
              <div>
                <p className="text-xs text-[#757575]">Avis clients</p>
                <p className="text-lg font-bold text-[#C2410C]">{station.totalRatings || 0}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </>
  );
}

function AccountSection({
  displayName,
  phone,
  onLogout,
}: {
  displayName: string;
  phone: string;
  onLogout?: () => void;
}) {
  return (
    <>
      <Card className="border-0 shadow-sm">
        <CardContent className="p-5 text-center">
          <div className="w-20 h-20 mx-auto mb-3 bg-gradient-to-br from-[#C2410C] to-[#9A3412] rounded-full flex items-center justify-center text-white text-3xl font-bold">
            {displayName.charAt(0).toUpperCase()}
          </div>
          <h2 className="font-semibold text-[#212121]">{displayName}</h2>
          <p className="text-sm text-[#757575]">{phone}</p>
          <span className="inline-block mt-2 text-xs px-2 py-0.5 rounded-full bg-[#FFE0B2] text-[#E65100] font-medium">
            Propriétaire de station
          </span>
        </CardContent>
      </Card>

      {/* Données personnelles — politique de confidentialité (page publique) */}
      <a
        href="/confidentialite"
        className="flex items-center justify-center text-sm text-[#6B6B6B] underline underline-offset-2 min-h-[44px]"
      >
        Politique de confidentialité
      </a>

      <Button
        variant="outline"
        onClick={onLogout}
        className="w-full border-[#E53935] text-[#E53935] hover:bg-[#FFEBEE] hover:text-[#E53935]"
      >
        <LogOut className="w-4 h-4 mr-2" /> Se déconnecter
      </Button>
    </>
  );
}

function ServicesSection({
  services,
  isLoading,
  onAdd,
  onEdit,
  onDelete,
  deletingServiceId,
}: {
  services: Service[];
  isLoading: boolean;
  onAdd: () => void;
  onEdit: (service: Service) => void;
  onDelete: (service: Service) => void;
  deletingServiceId: string | null;
}) {
  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-semibold text-[#212121]">Services & tarifs</h2>
          <p className="text-xs text-[#757575]">
            {services.length} service{services.length !== 1 ? 's' : ''} proposé{services.length !== 1 ? 's' : ''}
          </p>
        </div>
        <Button
          onClick={onAdd}
          className="bg-[#C2410C] hover:bg-[#9A3412] text-white"
          size="sm"
        >
          <Plus className="w-4 h-4 mr-1" /> Ajouter
        </Button>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="w-8 h-8 text-[#C2410C] animate-spin" />
        </div>
      ) : services.length === 0 ? (
        <Card className="border-0 shadow-sm">
          <CardContent className="p-8 text-center">
            <Package className="w-12 h-12 text-[#C2410C] mx-auto mb-3" />
            <p className="font-medium text-[#212121]">Aucun service pour le moment</p>
            <p className="text-sm text-[#757575] mt-1 mb-4">
              Créez votre premier service ou tarif pour que les clients puissent réserver.
            </p>
            <Button
              onClick={onAdd}
              className="bg-[#C2410C] hover:bg-[#9A3412] text-white"
            >
              <Plus className="w-4 h-4 mr-1" /> Créer un service
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {services.map((service) => (
            <Card key={service.id} className="border-0 shadow-sm border-l-4 border-l-[#FF9800]">
              <CardContent className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <h3 className="font-semibold text-[#212121] truncate">{service.name}</h3>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#FFF3E0] text-[#E65100] uppercase tracking-wide">
                        {service.category}
                      </span>
                      <CoverageBadge service={service} short />
                    </div>
                    {service.description ? (
                      <p className="text-sm text-[#757575] line-clamp-2 mb-2">
                        {service.description}
                      </p>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-3 text-sm">
                      <span className="flex items-center gap-1 text-[#C2410C] font-semibold">
                        <DollarSign className="w-4 h-4" />
                        {service.price.toLocaleString('fr-FR')} XOF
                      </span>
                      <span className="flex items-center gap-1 text-[#757575]">
                        <Clock className="w-4 h-4" />
                        {service.duration} min
                      </span>
                      {service.image ? (
                        <span className="flex items-center gap-1 text-[#6B6B6B] text-xs">
                          <ImageIcon className="w-3.5 h-3.5" /> Image
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5 flex-shrink-0">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onEdit(service)}
                      className="h-8 w-8 p-0 text-[#C2410C] hover:bg-[#FFF3E0]"
                      aria-label="Modifier"
                    >
                      <Edit className="w-4 h-4" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onDelete(service)}
                      disabled={deletingServiceId === service.id}
                      className="h-8 w-8 p-0 text-[#E53935] hover:bg-[#FFEBEE]"
                      aria-label="Supprimer"
                    >
                      {deletingServiceId === service.id ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Trash2 className="w-4 h-4" />
                      )}
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

export default StationDashboard;
