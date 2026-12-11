import { describe, expect, it } from 'vitest';
import { selectSettledPayment } from '../src/services/payment-selection';

describe('selectSettledPayment', () => {
  it('prefers a captured attempt when the order has failed and captured attempts', () => {
    const captured = { id: 'captured', status: 'captured' };
    const failed = { id: 'failed', status: 'failed' };

    expect(selectSettledPayment([failed, captured])).toBe(captured);
  });

  it('uses a failed attempt only when no attempt was captured', () => {
    const failed = { id: 'failed', status: 'failed' };

    expect(selectSettledPayment([failed])).toBe(failed);
    expect(selectSettledPayment([{ id: 'created', status: 'created' }])).toBeUndefined();
  });
});
