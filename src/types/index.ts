// User types
export type UserRole = 'CLIENT' | 'WASHER' | 'ADMIN' | 'COMPANY';

export interface Vehicle {
  plateNumber: string;
  color: string;
  model?: string;
}

export interface User {
  id: string;
  phone: string;
  email?: string;
  name?: string;
  avatar?: string;
  role: UserRole;
  isActive: boolean;
  vehicle?: Vehicle;
  plateNumber?: string;
  carColor?: string;
  pin?: string;
  createdAt: string;
  updatedAt: string;
}

// Washer types - INDEPENDENT uses app-defined services, STATION_OWNER manages their own station
export type WasherType = 'INDEPENDENT' | 'STATION_OWNER';

export interface Washer {
  id: string;
  userId: string;
  user: User;
  washerType: WasherType;
  isAvailable: boolean;
  isVerified: boolean;
  rating: number;
  totalRatings: number;
  totalEarnings: number;
  completedJobs: number;
  /** Commission espèces due à Socline (champ Prisma Washer.cashDebt, défaut 0). */
  cashDebt?: number;
  /** Échéance de régularisation de la commission espèces (BUG-007), ISO string. */
  commissionDueAt?: string | null;
  // Computed/aggregated stats (optional - returned by some endpoints, not the Prisma model)
  todayEarnings?: number;
  todayJobs?: number;
  latitude?: number;
  longitude?: number;
  address?: string;
  idDocument?: string;
  vehiclePlate?: string;
  vehicleModel?: string;
  bankName?: string;
  bankAccount?: string;
  stationId?: string;
  station?: Station;
  createdAt: string;
  updatedAt: string;
}

export interface Station {
  id: string;
  name: string;
  description?: string;
  address: string;
  latitude: number;
  longitude: number;
  phone?: string;
  email?: string;
  images?: string[];
  rating: number;
  totalRatings: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// Service source - APP (for independent washers) or STATION (custom station services)
export type ServiceSource = 'APP' | 'STATION';

export interface Service {
  id: string;
  name: string;
  description?: string;
  price: number;
  duration: number; // in minutes
  image?: string;
  category: string;
  // EXTERIOR = outside only | FULL = complete wash (exterior + interior)
  coverage?: 'EXTERIOR' | 'FULL';
  isActive: boolean;
  source?: ServiceSource;
  stationId?: string;
  station?: Station;
  createdAt: string;
  updatedAt: string;
}

export type OrderStatus = 'PENDING' | 'ACCEPTED' | 'EN_ROUTE' | 'ARRIVED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
export type PaymentStatus = 'PENDING' | 'COMPLETED' | 'FAILED' | 'REFUNDED';
export type PaymentMethod = 'WALLET' | 'CASH';

export interface Order {
  id: string;
  orderNumber: string;
  clientId: string;
  client: User;
  washerId?: string;
  washer?: Washer;
  // ÉVOLUTION-002 / BUG-009 : remise du véhicule en station + auteur d'annulation
  deliveryMode?: string;
  pickupFee?: number;
  cancelledBy?: string;
  // RÈGLE 2026-12 : remboursement après annulation — validation admin.
  // null = rien à rembourser (espèces/prépayé) ; PENDING/APPROVED/REJECTED.
  refundAmount?: number;
  cancellationFee?: number;
  refundStatus?: string | null;
  serviceId: string;
  service: Service;
  stationId?: string;
  station?: Station;
  isHomeService: boolean;
  address: string;
  latitude?: number;
  longitude?: number;
  // Vehicle being washed — lets the washer recognize the client's car
  carId?: string;
  car?: Car | null;
  // Verification photos (data URLs) taken by the washer — BEFORE proves the
  // car state at arrival, AFTER proves the result. Used by client + admin.
  beforePhotoUrl?: string;
  afterPhotoUrl?: string;
  basePrice: number;
  discount: number;
  promoCode?: string;
  totalPrice: number;
  commission: number;
  status: OrderStatus;
  scheduledAt?: string;
  estimatedArrival?: string;
  acceptedAt?: string;
  startedAt?: string;
  arrivedAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  createdAt: string;
  updatedAt: string;
  // Distance washer↔order in km — computed server-side for the PENDING job
  // pool (sorted closest first). Not stored in the database.
  distanceKm?: number | null;
  // Abonnement — la commande consomme une séance d'un abonnement client :
  // totalPrice vaut 0, la valeur de la prestation reste basePrice, et la
  // séance n'est décomptée qu'à la validation (fin du lavage).
  isSubscriptionOrder?: boolean;
  // Offre Entreprises : voiture de service, lavage payé par l'entreprise.
  isCompanyOrder?: boolean;
  companyId?: string | null;
  company?: { id: string; name: string } | null;
  subscriptionValidated?: boolean;
  subscriptionValidatedAt?: string;
  subscriptionUsage?: {
    id: string;
    status: 'PENDING' | 'VALIDATED' | 'CANCELLED';
    washType: string;
  } | null;
  payment?: Payment;
  review?: Review;
  // Tracking history (WASHER_LOCATION points + status events) — returned by
  // GET /api/orders/[id]; used to hydrate the last known washer position.
  tracking?: TrackingEvent[];
}

// Client vehicle — the washer relies on it (photo, plate, color) to
// recognize the car when he arrives at the service address.
export interface Car {
  id: string;
  userId: string;
  nickname?: string;
  plateNumber: string;
  brand?: string;
  model?: string;
  color: string;
  year?: number;
  photo?: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  /** Voiture de service (offre Entreprises) : entreprise et quota du mois. */
  company?: CarCompanyQuota | null;
}

/** Quota d'une voiture de service — renvoyé par GET /api/cars. */
export interface CarCompanyQuota {
  fleetVehicleId: string;
  companyId: string;
  companyName: string;
  active: boolean;
  serviceId: string | null;
  serviceName: string | null;
  included: number;
  used: number;
  remaining: number;
}

export interface Payment {
  id: string;
  orderId: string;
  order: Order;
  userId: string;
  user: User;
  amount: number;
  method: PaymentMethod;
  status: PaymentStatus;
  transactionId?: string;
  phoneNumber?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Review {
  id: string;
  orderId: string;
  order: Order;
  clientId: string;
  client: User;
  washerId?: string;
  stationId?: string;
  rating: number;
  comment?: string;
  beforePhotos?: string[];
  afterPhotos?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TrackingEvent {
  id: string;
  orderId: string;
  event: string;
  latitude?: number;
  longitude?: number;
  message?: string;
  createdAt: string;
}

export type PromotionType = 'GLOBAL' | 'TARGETED' | 'PROMO_CODE';

export interface Promotion {
  id: string;
  name: string;
  description?: string;
  type: PromotionType;
  discountType: 'PERCENTAGE' | 'FIXED';
  discountValue: number;
  code?: string;
  startDate: string;
  endDate: string;
  maxUses?: number;
  currentUses: number;
  maxUsesPerUser: number;
  targetUserIds?: string[];
  minOrderAmount?: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Notification {
  id: string;
  userId: string;
  user: User;
  title: string;
  message: string;
  type: string;
  data?: Record<string, unknown>;
  isRead: boolean;
  createdAt: string;
}

// API Response types
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

// Dashboard stats
export interface DashboardStats {
  totalOrders: number;
  totalRevenue: number;
  totalClients: number;
  totalWashers: number;
  activeOrders: number;
  pendingOrders: number;
  completedOrders: number;
  todayRevenue: number;
  todayOrders: number;
}

// Location types
export interface Location {
  latitude: number;
  longitude: number;
  address: string;
  /** Précision du point GPS en mètres (absente si inconnue). */
  accuracy?: number;
  /** true = position de repli (centre de Lomé), à ne JAMAIS envoyer comme adresse de lavage. */
  isFallback?: boolean;
}

// Marker types for map
export interface MapMarker {
  id: string;
  type: 'USER' | 'WASHER' | 'STATION';
  latitude: number;
  longitude: number;
  label?: string;
  data?: Washer | Station;
}

// Message types
export type MessageType = 'TEXT' | 'IMAGE' | 'LOCATION' | 'QUICK_MESSAGE' | 'SYSTEM';

export interface Message {
  id: string;
  conversationId: string;
  senderId: string;
  sender: User;
  receiverId: string;
  receiver: User;
  type: MessageType;
  content: string;
  imageUrl?: string;
  latitude?: number;
  longitude?: number;
  quickType?: string; // "ARRIVING", "ON_SITE", "DELAY"
  isRead: boolean;
  readAt?: string;
  createdAt: string;
}

export interface Conversation {
  id: string;
  orderId: string;
  order: Order;
  clientId: string;
  washerId?: string;
  isActive: boolean;
  isLocked: boolean;
  lastMessage?: string;
  lastMessageAt?: string;
  messages?: Message[];
  createdAt: string;
  updatedAt: string;
}

// Chat store types
export interface ChatState {
  conversations: Conversation[];
  currentConversation: Conversation | null;
  messages: Message[];
  setConversations: (conversations: Conversation[]) => void;
  setCurrentConversation: (conversation: Conversation | null) => void;
  addMessage: (message: Message) => void;
  setMessages: (messages: Message[]) => void;
}
