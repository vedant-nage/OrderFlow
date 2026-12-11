import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '../src/services/payment-events';
import { paymentStatusForTerminalStatus } from '../src/services/order-state';

describe('payment status for terminal orders', () => {
  it('maps expiry to CANCELLED and failure to FAILED', () => {
    expect(paymentStatusForTerminalStatus('EXPIRED')).toBe('CANCELLED');
    expect(paymentStatusForTerminalStatus('FAILED')).toBe('FAILED');
  });
});

describe('Razorpay webhook signature verification', () => {
  afterEach(() => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
  });

  it('accepts a signature for the exact raw body', () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'test-secret';
    const body = Buffer.from('{"event":"payment.captured"}');
    const signature = createHmac('sha256', 'test-secret').update(body).digest('hex');

    expect(verifyWebhookSignature(body, signature)).toBe(true);
    expect(verifyWebhookSignature(Buffer.from('{"event":"payment.failed"}'), signature)).toBe(false);
  });

  it('rejects invalid signatures and fails closed if no secret is configured', () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'test-secret';
    expect(verifyWebhookSignature(Buffer.from('{}'), 'bad-signature')).toBe(false);
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    expect(() => verifyWebhookSignature(Buffer.from('{}'), 'signature')).toThrow(
      'RAZORPAY_WEBHOOK_SECRET is required',
    );
  });
});
