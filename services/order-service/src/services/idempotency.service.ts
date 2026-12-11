import { createHash } from 'node:crypto';

export interface RequestedItem {
  productId: string;
  quantity: number;
}

export function normalizeItems(items: RequestedItem[]): RequestedItem[] {
  const quantities = new Map<string, number>();

  for (const item of items) {
    quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
  }

  return Array.from(quantities, ([productId, quantity]) => ({ productId, quantity }))
    .sort((left, right) => left.productId.localeCompare(right.productId));
}

export function hashOrderRequest(
  userId: string,
  items: RequestedItem[],
  customerEmail?: string,
): Buffer {
  const canonicalRequest = JSON.stringify({
    userId,
    customerEmail: customerEmail ?? null,
    items: normalizeItems(items),
  });
  return createHash('sha256').update(canonicalRequest).digest();
}