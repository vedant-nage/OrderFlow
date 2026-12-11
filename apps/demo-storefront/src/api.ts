export type Product = {
  id: string;
  sku: string;
  name: string;
  description?: string | null;
  priceCents: number;
  currency: string;
  stock: number;
};

export type Order = {
  id: string;
  status: string;
  currency: string;
  subtotalCents: number;
  totalCents: number;
  expiresAt: string;
  items: Array<{ productId: string; sku: string; name: string; quantity: number; lineTotalCents: number }>;
};

export type ApiSettings = { baseUrl: string; paymentBaseUrl: string; apiKey: string };
export const DEFAULT_SETTINGS: ApiSettings = { baseUrl: '/api', paymentBaseUrl: '/payments-api', apiKey: '' };

export type Payment = {
  orderId: string;
  status: string;
  gateway: 'mock' | 'razorpay' | string;
  gatewayOrderId: string | null;
  keyId?: string;
  amountCents: number;
  currency: string;
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

export function readSettings(): ApiSettings {
  try {
    const saved = localStorage.getItem('orderflow-store-settings');
    return saved ? { ...DEFAULT_SETTINGS, ...JSON.parse(saved) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function apiRequest<T>(
  settings: ApiSettings,
  path: string,
  init: RequestInit = {},
): Promise<{ data: T; response: Response }> {
  const baseUrl = settings.baseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error('Enter an API base URL in store settings.');
  if (!settings.apiKey.trim()) throw new Error('Enter your tenant API key in store settings.');
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-api-key': settings.apiKey.trim(),
      ...init.headers,
    },
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      typeof data === 'object' && data !== null && 'error' in data
        ? String(data.error)
        : typeof data === 'object' && data !== null && 'message' in data
          ? String(data.message)
          : `Request failed (${response.status})`;
    throw new ApiError(message, response.status);
  }
  return { data: data as T, response };
}

export function paymentRequest<T>(
  settings: ApiSettings,
  path: string,
  init: RequestInit = {},
): Promise<{ data: T; response: Response }> {
  return apiRequest<T>({ ...settings, baseUrl: settings.paymentBaseUrl }, path, init);
}

export function formatMoney(cents: number, currency = 'INR'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
}
