interface SettledPayment {
  status: string;
}

export function selectSettledPayment<T extends SettledPayment>(payments: T[]): T | undefined {
  return payments.find((payment) => payment.status === 'captured')
    ?? payments.find((payment) => payment.status === 'failed');
}
