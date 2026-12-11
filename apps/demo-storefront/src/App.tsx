import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  apiRequest,
  ApiError,
  DEFAULT_SETTINGS,
  formatMoney,
  paymentRequest,
  readSettings,
  type ApiSettings,
  type Order,
  type Payment,
  type Product,
} from './api';
import './payment.css';

declare global {
  interface Window {
    Razorpay?: new (options: {
      key: string;
      amount: number;
      currency: string;
      name: string;
      order_id: string;
      handler: () => void;
      modal: { ondismiss: () => void };
    }) => { open: () => void };
  }
}

function App() {
  const [settings, setSettings] = useState<ApiSettings>(readSettings);
  const [draft, setDraft] = useState<ApiSettings>(settings);
  const [showSettings, setShowSettings] = useState(false);
  const [products, setProducts] = useState<Product[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [userId, setUserId] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');
  const [order, setOrder] = useState<Order | null>(null);
  const [payment, setPayment] = useState<Payment | null>(null);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [paymentError, setPaymentError] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [orderLookupId, setOrderLookupId] = useState('');
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [notice, setNotice] = useState('');

  const loadProducts = useCallback(async () => {
    if (!settings.apiKey.trim()) {
      setProducts([]);
      setLoadError('');
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError('');
    try {
      const { data } = await apiRequest<{ products: Product[] }>(settings, '/products');
      setProducts(data.products);
      setSelectedId((current) => data.products.some((product) => product.id === current) ? current : data.products[0]?.id ?? '');
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not load the catalog.');
    } finally {
      setLoading(false);
    }
  }, [settings]);

  useEffect(() => {
    void loadProducts();
  }, [loadProducts]);

  const selectedProduct = useMemo(() => products.find((product) => product.id === selectedId), [products, selectedId]);
  const total = (selectedProduct?.priceCents ?? 0) * quantity;

  function saveSettings(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = {
      baseUrl: draft.baseUrl.trim().replace(/\/+$/, ''),
      paymentBaseUrl: draft.paymentBaseUrl.trim().replace(/\/+$/, ''),
      apiKey: draft.apiKey.trim(),
    };
    localStorage.setItem('orderflow-store-settings', JSON.stringify(cleaned));
    setSettings(cleaned);
    setShowSettings(false);
    setNotice('API connection saved in this browser.');
    window.setTimeout(() => setNotice(''), 3500);
  }

  async function checkout(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedProduct) return;
    if (quantity < 1 || quantity > selectedProduct.stock) {
      setCheckoutError(`Choose a quantity between 1 and ${selectedProduct.stock}.`);
      return;
    }
    setSubmitting(true);
    setCheckoutError('');
    const key = idempotencyKey || makeIdempotencyKey();
    setIdempotencyKey(key);
    try {
      const result = await apiRequest<Order>(settings, '/orders', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({
          userId: userId.trim(),
          ...(customerEmail.trim() ? { customerEmail: customerEmail.trim() } : {}),
          items: [{ productId: selectedProduct.id, quantity }],
        }),
      });
      setOrder(result.data);
      setPayment(null);
      setPaymentError('');
      setOrderLookupId(result.data.id);
      setIdempotencyKey('');
      setNotice(result.response.headers.get('Idempotency-Replayed') === 'true' ? 'Existing order returned safely for this idempotency key.' : 'Your order has been created.');
      void loadProducts();
      void trackPayment(result.data.id);
      document.getElementById('order-status')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      setCheckoutError(error instanceof Error ? error.message : 'Order could not be created.');
    } finally {
      setSubmitting(false);
    }
  }

  async function lookupOrder(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatusLoading(true);
    setStatusError('');
    try {
      const { data } = await apiRequest<Order>(settings, `/orders/${encodeURIComponent(orderLookupId.trim())}`);
      setOrder(data);
      setPayment(null);
      setPaymentError('');
      void trackPayment(data.id);
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : 'Could not retrieve the order.');
    } finally {
      setStatusLoading(false);
    }
  }

  async function trackPayment(orderId: string, waitForResult = false) {
    setPaymentBusy(true);
    setPaymentError('');
    try {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          const [paymentResult, orderResult] = await Promise.all([
            paymentRequest<Payment>(settings, `/payments/${encodeURIComponent(orderId)}`),
            apiRequest<Order>(settings, `/orders/${encodeURIComponent(orderId)}`),
          ]);
          setPayment(paymentResult.data);
          setOrder(orderResult.data);
          if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED'].includes(paymentResult.data.status)) return;
          if (orderResult.data.status === 'CONFIRMED') return;
          if (!waitForResult) return;
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
      }
      setPaymentError('Payment setup is taking longer than expected. Refresh the order status to try again.');
    } catch (error) {
      setPaymentError(error instanceof Error ? error.message : 'Could not retrieve payment status.');
    } finally {
      setPaymentBusy(false);
    }
  }

  async function completeMockPayment() {
    if (!order || payment?.gateway !== 'mock') return;
    setPaymentBusy(true);
    setPaymentError('');
    try {
      await paymentRequest(settings, `/payments/${encodeURIComponent(order.id)}/mock-complete`, { method: 'POST' });
      setNotice('Test payment submitted. Waiting for the order confirmation…');
      await trackPayment(order.id, true);
    } catch (error) {
      setPaymentError(error instanceof Error ? error.message : 'Could not complete the local test payment.');
      setPaymentBusy(false);
    }
  }

  async function startRazorpayCheckout() {
    if (!order || payment?.gateway !== 'razorpay' || !payment.keyId || !payment.gatewayOrderId) {
      setPaymentError('Razorpay checkout details are not ready for this order.');
      return;
    }
    setPaymentBusy(true);
    setPaymentError('');
    try {
      if (!window.Razorpay) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement('script');
          script.src = 'https://checkout.razorpay.com/v1/checkout.js';
          script.onload = () => resolve();
          script.onerror = () => reject(new Error('Could not load Razorpay Checkout.'));
          document.head.appendChild(script);
        });
      }
      if (!window.Razorpay) throw new Error('Razorpay Checkout did not initialize.');
      const checkout = new window.Razorpay({
        key: payment.keyId,
        amount: payment.amountCents,
        currency: payment.currency,
        name: 'Field & Form',
        order_id: payment.gatewayOrderId,
        handler: () => {
          setNotice('Payment submitted. Waiting for the signed gateway webhook…');
          void trackPayment(order.id, true);
        },
        modal: { ondismiss: () => setPaymentBusy(false) },
      });
      checkout.open();
    } catch (error) {
      setPaymentError(error instanceof Error ? error.message : 'Could not open Razorpay Checkout.');
      setPaymentBusy(false);
    }
  }

  async function refreshOrderStatus() {
    if (!order) return;
    setStatusLoading(true);
    setStatusError('');
    setPaymentError('');
    try {
      const { data } = await apiRequest<Order>(settings, `/orders/${encodeURIComponent(order.id)}`);
      setOrder(data);
      await trackPayment(data.id, true);
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : 'Could not refresh order status.');
    } finally {
      setStatusLoading(false);
    }
  }

  async function copyOrderId() {
    if (!order) return;
    try {
      await navigator.clipboard.writeText(order.id);
      setNotice('Order ID copied.');
    } catch {
      setNotice('Copy is unavailable in this browser.');
    }
    window.setTimeout(() => setNotice(''), 3500);
  }

  async function copyTenantCommand() {
    const command = 'docker compose exec order-service node dist/scripts/create-tenant.js "My Store"';
    try {
      await navigator.clipboard.writeText(command);
      setNotice('Tenant setup command copied.');
    } catch {
      setNotice('Copy is unavailable. Select the command from the setup guide.');
    }
    window.setTimeout(() => setNotice(''), 3500);
  }

  return (
    <div className="store-app">
      <header className="store-header">
        <a className="store-brand" href="#top" aria-label="Field and Form home"><span className="brand-symbol">f.</span><span>FIELD<br />&amp; FORM</span></a>
        <nav className="store-nav" aria-label="Store navigation"><a href="#collection">Shop</a><a href="#our-story">Our story</a><a href="#order-status">Track order</a></nav>
        <div className="header-right"><span className={`store-connection ${settings.apiKey ? 'configured' : ''}`}>{settings.apiKey ? 'Tenant key saved' : 'Preview store'}</span><button className="settings-toggle" onClick={() => { setDraft(settings); setShowSettings((value) => !value); }} aria-expanded={showSettings}>Connect store</button></div>
      </header>

      {showSettings && <div className="settings-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowSettings(false); }}>
        <form className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title" onSubmit={saveSettings}>
          <button type="button" className="dialog-close" aria-label="Close settings" onClick={() => setShowSettings(false)}>×</button>
          <span className="section-label">STORE CONNECTION</span><h2 id="settings-title">Connect your store</h2><p>Use your tenant key to load products and take orders. The key stays in this browser.</p>
          <label>Order API base URL<input value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} placeholder={DEFAULT_SETTINGS.baseUrl} /></label>
          <label>Payment API base URL<input value={draft.paymentBaseUrl} onChange={(event) => setDraft({ ...draft, paymentBaseUrl: event.target.value })} placeholder={DEFAULT_SETTINGS.paymentBaseUrl} /></label>
          <label>Tenant API key<input type="password" autoComplete="off" value={draft.apiKey} onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })} placeholder="Paste tenant key" /></label>
          <button className="dark-button" type="submit">Save settings</button>
          <small>For local development, keep the default API URLs. Only use a tenant key you trust on this device.</small>
        </form>
      </div>}

      <main id="top">
        {!settings.apiKey.trim() && <section className="store-setup" aria-labelledby="store-setup-title">
          <div><span className="section-label">DEMO SETUP</span><h2 id="store-setup-title">Connect a catalog to try checkout</h2><p>This storefront uses your OrderFlow API; it doesn’t invent sample products or orders.</p></div>
          <ol><li><span>1</span>Create a tenant key and add a product in Swagger.</li><li><span>2</span>Paste the key using <b>Connect store</b> above.</li><li><span>3</span>Choose an item, place an order, then complete the local test payment.</li></ol>
          <div className="setup-actions"><code>docker compose exec order-service node dist/scripts/create-tenant.js "My Store"</code><button type="button" className="text-button" onClick={() => void copyTenantCommand()}>Copy command</button><a href="http://localhost:3001/api-docs" target="_blank" rel="noreferrer">Open API docs ↗</a></div>
        </section>}

        <section className="hero">
          <img src="https://images.unsplash.com/photo-1494438639946-1ebd1d20bf85?auto=format&fit=crop&w=1800&q=85" alt="A bright, lived-in home with everyday objects" onError={(event) => { event.currentTarget.style.display = 'none'; }} />
          <div className="hero-overlay" />
          <div className="hero-content"><span className="hero-kicker">FIELD &amp; FORM · THE HOME EDIT</span><h1>Useful things.<br /><em>Well chosen.</em></h1><p>A small collection for slower mornings<br />and the everyday in between.</p><a className="light-button" href="#collection">Browse the collection <span>↘</span></a></div>
          <div className="hero-index">THE EDIT&nbsp; / &nbsp;01</div>
          <div className="hero-caption">A SIMPLE DEMO STORE · POWERED BY ORDERFLOW</div>
        </section>

        <section className="intro-band" id="our-story"><span>FIELD NOTES&nbsp; / &nbsp;01</span><p>Considered essentials.<br /><em>Made to stay.</em></p><span>ORDER DIRECT. NO CART.</span></section>

        <section className="collection" id="collection">
          <div className="collection-heading"><div><span className="section-label">THE CURRENT EDIT</span><h2>Objects for everyday life.</h2><p>Choose an item to see its price, availability, and checkout details.</p></div><button className="catalog-refresh" onClick={() => void loadProducts()} disabled={loading}>↻ &nbsp;{loading ? 'Updating…' : 'Refresh catalog'}</button></div>
          {loadError && <div className="catalog-alert" role="alert"><strong>We couldn’t load this catalog.</strong> {loadError} Check the connection details above.</div>}
          {loading && products.length === 0 && <div className="catalog-state">Finding the good things…</div>}
          {!loading && products.length === 0 && <div className="catalog-state">{loadError ? 'Your catalog will appear here once connected.' : 'No products in this tenant yet.'}</div>}
          {products.length > 0 && <div className="product-grid">
            {products.map((product, index) => <article className={`product-card ${selectedId === product.id ? 'selected' : ''}`} key={product.id}>
              <button className="product-visual" onClick={() => { setSelectedId(product.id); setQuantity(1); setIdempotencyKey(''); setCheckoutError(''); }} aria-label={`Choose ${product.name}`} aria-pressed={selectedId === product.id}>
                <div className={`product-art art-${index % 4}`}><span className="art-shape" aria-hidden="true">{product.name.trim().slice(0, 1).toUpperCase()}</span><span className="art-caption">{product.sku}</span></div>
                <span className={`product-tag ${product.stock === 0 ? 'sold-out' : ''}`}>{product.stock > 0 ? `${product.stock} IN STOCK` : 'SOLD OUT'}</span>
                <span className="select-indicator">{selectedId === product.id ? 'Selected' : 'Choose'}</span>
              </button>
              <div className="product-copy"><div><h3>{product.name}</h3><span>{product.sku}</span></div><strong>{formatMoney(product.priceCents, product.currency)}</strong></div>
              <p className="product-description">{product.description || 'A considered essential for everyday living.'}</p>
            </article>)}
          </div>}
        </section>

        <section className="buy-section" aria-label="Checkout">
          <div className="buy-story"><span className="section-label">HOW CHECKOUT WORKS</span><h2>Three steps.<br /><em>No surprises.</em></h2><p>Stock is reserved when your order is created. Payment status updates only after the payment service confirms it.</p><ol className="buy-points"><li><span>01</span><b>Choose an available item</b></li><li><span>02</span><b>Enter your order details</b></li><li><span>03</span><b>Pay and follow the status below</b></li></ol></div>
          <form className="checkout-card" onSubmit={checkout}>
            <span className="section-label">YOUR ORDER</span><h3>{selectedProduct?.name || 'Choose an item above'}</h3>
            <p>{selectedProduct ? (selectedProduct.description || 'No description supplied for this product.') : 'Select a product in the collection to see its price and availability.'}</p>
            {selectedProduct && <>
              <div className="checkout-field"><label htmlFor="customer-id">Name or order reference</label><input id="customer-id" value={userId} onChange={(event) => { setUserId(event.target.value); setIdempotencyKey(''); }} placeholder="e.g. Alex" required maxLength={255} autoComplete="name" /></div>
              <div className="checkout-field"><label htmlFor="customer-email">Email for order updates <span>(optional)</span></label><input id="customer-email" type="email" value={customerEmail} onChange={(event) => { setCustomerEmail(event.target.value); setIdempotencyKey(''); }} placeholder="you@example.com" maxLength={320} autoComplete="email" /></div>
              <div className="checkout-quantity"><label htmlFor="quantity">Quantity</label><div><button type="button" aria-label="Decrease quantity" disabled={quantity <= 1} onClick={() => { setQuantity((number) => Math.max(1, number - 1)); setIdempotencyKey(''); }}>−</button><input id="quantity" type="number" min="1" max={selectedProduct.stock} value={quantity} onChange={(event) => { setQuantity(Number(event.target.value)); setIdempotencyKey(''); }} /><button type="button" aria-label="Increase quantity" disabled={quantity >= selectedProduct.stock} onClick={() => { setQuantity((number) => Math.min(selectedProduct.stock, number + 1)); setIdempotencyKey(''); }}>+</button></div></div>
              <div className="checkout-total"><span>Total</span><strong>{formatMoney(total, selectedProduct.currency)}</strong></div>
              <button className="dark-button checkout-button" type="submit" disabled={submitting || selectedProduct.stock <= 0}>{submitting ? 'Placing order…' : selectedProduct.stock <= 0 ? 'Out of stock' : 'Continue to payment'} <span>↗</span></button>
              <small className="secure-copy">Stock is reserved before payment. You can safely retry if the request times out.</small>
            </>}
            {checkoutError && <div className="form-error" role="alert">{checkoutError}</div>}
          </form>
        </section>

        <section className="order-status-section" id="order-status">
          <div className="status-intro"><span className="section-label">ORDER UPDATES</span><h2>Know where<br /><em>things stand.</em></h2><p>After checkout, we’ll show the current payment and order status here. Save your order ID to check later.</p></div>
          <div className="status-panel">
            <form className="status-search" onSubmit={lookupOrder}><label htmlFor="order-lookup">Check an existing order</label><div><input id="order-lookup" value={orderLookupId} onChange={(event) => setOrderLookupId(event.target.value)} placeholder="Paste your order ID" required /><button type="submit" disabled={statusLoading}>{statusLoading ? 'Checking…' : 'Find order'}</button></div></form>
            {statusError && <div className="form-error" role="alert">{statusError}</div>}
            {order ? <div className="order-card">
              <div className="order-card-top"><div><span className="section-label">ORDER</span><strong>{order.id}</strong><button className="text-button" type="button" onClick={() => void copyOrderId()}>Copy ID</button></div><span className={`order-status ${order.status.toLowerCase()}`}>{order.status.replace('_', ' ')}</span></div>
              <div className="status-track"><div className="track-step complete"><span>✓</span><b>Order placed</b></div><div className={`track-line ${order.status === 'CONFIRMED' ? 'done' : ''}`} /><div className={`track-step ${order.status === 'CONFIRMED' ? 'complete' : ''}`}><span>{order.status === 'CONFIRMED' ? '✓' : '2'}</span><b>{order.status === 'FAILED' ? 'Order failed' : order.status === 'EXPIRED' ? 'Order expired' : order.status === 'CONFIRMED' ? 'Confirmed' : 'Awaiting update'}</b></div></div>
              <div className="order-card-bottom"><span>{order.items.map((item) => `${item.name} × ${item.quantity}`).join(', ')}</span><strong>{formatMoney(order.totalCents, order.currency)}</strong></div>
              {payment && <div className="payment-status"><div><span>Payment status</span><strong>{payment.status.replace('_', ' ')}</strong></div>{payment.status === 'PENDING' && payment.gateway === 'mock' && <div className="payment-action"><p>This local demo does not charge a card.</p><button type="button" className="dark-button" onClick={() => void completeMockPayment()} disabled={paymentBusy}>{paymentBusy ? 'Confirming…' : 'Simulate successful payment'}</button></div>}{payment.status === 'PENDING' && payment.gateway === 'razorpay' && <button type="button" className="dark-button" onClick={() => void startRazorpayCheckout()} disabled={paymentBusy}>{paymentBusy ? 'Opening checkout…' : 'Continue to secure payment'}</button>}{['SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED'].includes(payment.status) && <p className="payment-result">{payment.status === 'SUCCEEDED' ? 'Payment received. Your order is confirmed.' : `Payment ${payment.status.toLowerCase()}. Check your order status for next steps.`}</p>}</div>}
              {paymentBusy && <p className="payment-hint">Checking for a payment update. This can take a few seconds.</p>}
              {paymentError && <div className="form-error" role="alert">{paymentError}</div>}
              <button type="button" className="text-button refresh-order" onClick={() => void refreshOrderStatus()} disabled={statusLoading || paymentBusy}>{statusLoading || paymentBusy ? 'Checking…' : 'Refresh order status'}</button>
            </div> : <div className="status-empty"><span>↗</span><p>Your order details and status will appear here.</p></div>}
          </div>
        </section>
      </main>
      <footer className="store-footer"><a className="store-brand" href="#"><span className="brand-symbol">o.</span><span>FIELD<br />&amp; FORM</span></a><span>MADE WITH INTENTION. BUILT FOR EVERYDAY.</span><span>© 2026 FIELD &amp; FORM</span></footer>
      {notice && <div className="store-toast" role="status">{notice}</div>}
    </div>
  );
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `orderflow-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default App;
