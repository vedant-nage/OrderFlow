export type Product = {
  id: string;
  sku: string;
  name: string;
  description?: string | null;
  priceCents: number;
  currency: string;
  stock: number;
  version?: number;
};

export type Order = {
  id: string;
  status: string;
  currency: string;
  subtotalCents: number;
  totalCents: number;
  expiresAt: string;
  items: Array<{
    productId: string;
    sku: string;
    name: string;
    quantity: number;
    unitPriceCents: number;
    lineTotalCents: number;
  }>;
};

export type OrderSummary = {
  id: string;
  userId: string;
  status: string;
  currency: string;
  totalCents: number;
  expiresAt: string;
  createdAt: string;
};

export type AdminOverview = {
  windowSeconds: number;
  ordersPerSecond: number;
  failureRate: number;
  recentOrders: number;
  failedOrders: number;
  lowStockProducts: Array<Pick<Product, 'id' | 'sku' | 'name' | 'stock' | 'version'>>;
  failedPayments: Array<{
    orderId: string;
    status: string;
    amountCents: number;
    currency: string;
    reason: string | null;
    updatedAt: string;
  }>;
};

export type ApiSettings = { baseUrl: string; apiKey: string };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

export const DEFAULT_SETTINGS: ApiSettings = {
  baseUrl: '/api',
  apiKey: '',
};

export async function checkApiHealth(settings: ApiSettings): Promise<void> {
  const baseUrl = settings.baseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error('Enter an OrderFlow API URL.');
  const response = await fetch(`${baseUrl}/health`, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Order Service health check failed (${response.status}).`);
  const body: unknown = await response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('status' in body) ||
    body.status !== 'ok' ||
    !('service' in body) ||
    body.service !== 'order-service'
  ) {
    throw new Error('The URL responded, but it is not a ready OrderFlow Order Service.');
  }
}

export function readSettings(): ApiSettings {
  try {
    const saved = localStorage.getItem('orderflow-admin-settings');
    return saved ? { ...DEFAULT_SETTINGS, ...JSON.parse(saved) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function apiRequest<T>(
  settings: ApiSettings,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const baseUrl = settings.baseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error('Enter an API base URL in connection settings.');
  if (!settings.apiKey.trim()) throw new Error('Enter your tenant API key in connection settings.');

  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-api-key': settings.apiKey.trim(),
      ...init.headers,
    },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      typeof body === 'object' && body !== null && 'error' in body
        ? String(body.error)
        : typeof body === 'object' && body !== null && 'message' in body
          ? String(body.message)
          : `Request failed (${response.status})`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}

export async function prometheusQuery(query: string): Promise<number | null> {
  const response = await fetch(`/prom/api/v1/query?query=${encodeURIComponent(query)}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`Prometheus query failed (${response.status})`);
  const result = await response.json() as {
    status?: string;
    data?: { result?: Array<{ value?: [number, string] }> };
  };
  if (result.status !== 'success') throw new Error('Prometheus returned an unsuccessful query.');
  const value = result.data?.result?.[0]?.value?.[1];
  if (value === undefined) return null;
  const parsedValue = Number(value);
  if (!Number.isFinite(parsedValue)) throw new Error('Prometheus returned an invalid metric value.');
  return parsedValue;
}

export function formatMoney(cents: number, currency = 'INR'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
}
