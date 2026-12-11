import { describe, expect, it } from 'vitest';
import { hashOrderRequest, normalizeItems } from '../../src/services/idempotency.service';

describe('order request idempotency helpers', () => {
  it('combines duplicate product lines and sorts product IDs', () => {
    expect(normalizeItems([
      { productId: 'b', quantity: 1 },
      { productId: 'a', quantity: 2 },
      { productId: 'b', quantity: 3 },
    ])).toEqual([
      { productId: 'a', quantity: 2 },
      { productId: 'b', quantity: 4 },
    ]);
  });

  it('hashes semantically equivalent item orderings identically', () => {
    const first = hashOrderRequest('customer-1', [
      { productId: 'b', quantity: 1 },
      { productId: 'a', quantity: 2 },
    ]);
    const second = hashOrderRequest('customer-1', [
      { productId: 'a', quantity: 2 },
      { productId: 'b', quantity: 1 },
    ]);

    expect(first.equals(second)).toBe(true);
    expect(first).toHaveLength(32);
  });

  it('produces a different hash when the user or quantity changes', () => {
    const original = hashOrderRequest('customer-1', [{ productId: 'a', quantity: 1 }]);

    expect(hashOrderRequest('customer-2', [{ productId: 'a', quantity: 1 }]).equals(original)).toBe(false);
    expect(hashOrderRequest('customer-1', [{ productId: 'a', quantity: 2 }]).equals(original)).toBe(false);
  });
});
