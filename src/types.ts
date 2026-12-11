/* Tipos compartidos por el bot de Discord y el cliente de Microsoft Store. */

export interface BillingAddress {
  country: string;
  region?: string;
}

export interface MicrosoftAccountInfo {
  country: string;
  region: string;
  email?: string;
  name?: string;
  locale?: string;
  addresses?: BillingAddress[];
}

export interface PaymentInstrument {
  id: string;
  type: string; // 'CreditCard', 'PayPal', etc.
  lastFour?: string;
  brand?: string; // 'Visa', 'MasterCard', etc.
  expirationMonth?: number;
  expirationYear?: number;
  isDefault: boolean;
  status?: string;
}

export interface StoreOffer {
  productId: string;
  skuId: string;
  availabilityId?: string;
  title: string;
  months: number;
  recurring: boolean;
  purchasable: boolean;
  price?: number;
  currency?: string;
}

export interface CartItem {
  sku: string;
  title: string;
  price: number;
  currency: string;
  quantity: number;
}

export interface CartState {
  cartId: string;
  appId: string;
  market: string;
  total: number;
  currency: string;
  items: CartItem[];
  eligibilityError?: string;
  ms_cv?: string;
}

export type CheckoutFailReason =
  | 'region'
  | 'akamai_423'
  | 'ui_error'
  | 'cvv'
  | 'payment_declined'
  | 'auth'
  | 'no_cta'
  | 'timeout'
  | 'unknown';

export interface CheckoutResult {
  ok: boolean;
  requiresCVE?: boolean;
  ms_cv?: string;
  error?: string;
  detail?: unknown;
  /** Código corto del fallo para Discord. */
  reason?: CheckoutFailReason;
  /** Explicación en español para el usuario. */
  hint?: string;
}

/* Operación de pago pendiente (espera CVE del usuario). */
export interface PendingCVE {
  userId: string;        // ID de Discord del usuario
  cartId: string;        // carrito de Microsoft Store
  action: 'prepareCheckout' | 'purchase';
  timestamp: number;
}

/* Sesión de usuario vinculada a su cuenta Microsoft (solo en memoria). */
export interface UserSession {
  discordId: string;
  wlidToken?: string;    // WLID1.0=... (solo memoria, nunca se imprime)
  refreshToken?: string;
  lastActivity: number;
}
