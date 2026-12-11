import Razorpay from 'razorpay';

const keyId = process.env.RAZORPAY_KEY_ID;
const keySecret = process.env.RAZORPAY_KEY_SECRET;

export const razorpay = keyId && keySecret
  ? new Razorpay({ key_id: keyId, key_secret: keySecret })
  : undefined;

export const paymentProvider = process.env.PAYMENT_PROVIDER ?? (razorpay ? 'razorpay' : 'mock');

export async function createGatewayOrder(input: {
  paymentId: string;
  orderId: string;
  amountCents: number;
  currency: string;
  tenantId: string;
}): Promise<{ id: string }> {
  if (paymentProvider === 'mock') {
    return { id: `mock_${input.orderId}` };
  }
  if (!razorpay) {
    throw new Error('Razorpay credentials are required when PAYMENT_PROVIDER=razorpay');
  }

  const created = await razorpay.orders.create({
    amount: input.amountCents,
    currency: input.currency,
    receipt: input.paymentId,
    notes: { tenantId: input.tenantId, orderId: input.orderId },
  });
  return { id: created.id };
}

export async function refundPayment(paymentId: string): Promise<void> {
  if (paymentProvider === 'mock') {
    return;
  }
  if (!razorpay) {
    throw new Error('Razorpay credentials are required when PAYMENT_PROVIDER=razorpay');
  }
  await razorpay.payments.refund(paymentId, { notes: { reason: 'Order is no longer payable' } });
}
