import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  apiRequest,
  ApiError,
  checkApiHealth,
  formatMoney,
  prometheusQuery,
  readSettings,
  type AdminOverview,
  type ApiSettings,
  type Order,
  type OrderSummary,
  type Product,
} from './api';

type Section = 'overview' | 'orders' | 'inventory' | 'operations';
type ConnectionStatus = 'setup' | 'checking' | 'connected' | 'offline' | 'invalid-key';
const PAGE_SIZE = 8;

const navigation: Array<{ id: Section; label: string; icon: string }> = [
  { id: 'overview', label: 'Overview', icon: '01' },
  { id: 'orders', label: 'Orders', icon: '02' },
  { id: 'inventory', label: 'Inventory', icon: '03' },
  { id: 'operations', label: 'Operations', icon: '04' },
];

function App() {
  const [settings, setSettings] = useState<ApiSettings>(readSettings);
  const [draft, setDraft] = useState<ApiSettings>(settings);
  const [section, setSection] = useState<Section>('overview');
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(
    settings.apiKey.trim() ? 'checking' : 'setup',
  );
  const [products, setProducts] = useState<Product[]>([]);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [productsError, setProductsError] = useState('');
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [recentOrders, setRecentOrders] = useState<OrderSummary[]>([]);
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [ordersOffset, setOrdersOffset] = useState(0);
  const [ordersHasNext, setOrdersHasNext] = useState(false);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState('');
  const [dashboardError, setDashboardError] = useState('');
  const [deadLetterCount, setDeadLetterCount] = useState<number | null>(null);
  const [orderId, setOrderId] = useState('');
  const [order, setOrder] = useState<Order | null>(null);
  const [orderLoading, setOrderLoading] = useState(false);
  const [orderError, setOrderError] = useState('');
  const [stockDrafts, setStockDrafts] = useState<Record<string, string>>({});
  const [savingStock, setSavingStock] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const loadProducts = useCallback(async () => {
    if (!settings.apiKey.trim()) {
      setProducts([]);
      setProductsError('');
      setLoadingProducts(false);
      return;
    }
    setLoadingProducts(true);
    setProductsError('');
    try {
      const result = await apiRequest<{ products: Product[] }>(settings, '/products');
      setProducts(result.products);
      setConnectionStatus('connected');
    } catch (error) {
      setProductsError(error instanceof Error ? error.message : 'Could not load products.');
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        setConnectionStatus('invalid-key');
      }
    } finally {
      setLoadingProducts(false);
    }
  }, [settings]);

  useEffect(() => {
    void loadProducts();
  }, [loadProducts]);

  const loadDashboard = useCallback(async () => {
    if (!settings.apiKey.trim()) return;
    setDashboardError('');
    let overviewResult: AdminOverview;
    let orderResult: { orders: OrderSummary[] };
    try {
      [overviewResult, orderResult] = await Promise.all([
        apiRequest<AdminOverview>(settings, '/admin/overview'),
        apiRequest<{ orders: OrderSummary[] }>(settings, `/orders?limit=${PAGE_SIZE}`),
      ]);
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        setConnectionStatus('invalid-key');
      }
      throw error;
    }
    setConnectionStatus('connected');
    setOverview(overviewResult);
    setRecentOrders(orderResult.orders);
    try {
      setDeadLetterCount(await prometheusQuery('sum(orderflow_dlq_visible_messages)'));
    } catch (error) {
      setDeadLetterCount(null);
      setDashboardError(error instanceof Error ? error.message : 'Operational metrics are unavailable.');
    }
  }, [settings]);

  const loadOrders = useCallback(async (offset: number) => {
    if (!settings.apiKey.trim()) {
      setOrders([]);
      setOrdersHasNext(false);
      return;
    }
    setOrdersLoading(true);
    setOrdersError('');
    try {
      const result = await apiRequest<{ orders: OrderSummary[] }>(
        settings,
        `/orders?limit=${PAGE_SIZE + 1}&offset=${offset}`,
      );
      setOrders(result.orders.slice(0, PAGE_SIZE));
      setOrdersHasNext(result.orders.length > PAGE_SIZE);
    } catch (error) {
      setOrdersError(error instanceof Error ? error.message : 'Could not load orders.');
      setOrders([]);
    } finally {
      setOrdersLoading(false);
    }
  }, [settings]);

  useEffect(() => {
    let active = true;
    if (!settings.apiKey.trim()) {
      setConnectionStatus('setup');
      return () => { active = false; };
    }
    setConnectionStatus('checking');
    void checkApiHealth(settings).then(() => {
      if (active) setConnectionStatus('connected');
    }).catch(() => {
      if (active) setConnectionStatus('offline');
    });
    return () => { active = false; };
  }, [settings]);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void loadDashboard().catch((error: unknown) => {
        if (active) setDashboardError(error instanceof Error ? error.message : 'Could not load dashboard data.');
      });
    };
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [loadDashboard]);

  useEffect(() => {
    if (section === 'orders') void loadOrders(ordersOffset);
  }, [section, ordersOffset, loadOrders]);

  const lowStock = useMemo(() => products.filter((product) => product.stock <= 5).length, [products]);

  function saveSettings(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = {
      baseUrl: draft.baseUrl.trim().replace(/\/+$/, ''),
      apiKey: draft.apiKey.trim(),
    };
    localStorage.setItem('orderflow-admin-settings', JSON.stringify(cleaned));
    setSettings(cleaned);
    setOrdersOffset(0);
    setOrders([]);
    setRecentOrders([]);
    setOverview(null);
    setDeadLetterCount(null);
    setNotice('Connection settings saved in this browser.');
    window.setTimeout(() => setNotice(''), 3500);
  }

  async function loadOrderById(id: string) {
    setOrderLoading(true);
    setOrderError('');
    setOrder(null);
    try {
      setOrder(await apiRequest<Order>(settings, `/orders/${encodeURIComponent(id.trim())}`));
    } catch (error) {
      setOrderError(error instanceof Error ? error.message : 'Could not retrieve that order.');
    } finally {
      setOrderLoading(false);
    }
  }

  async function findOrder(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await loadOrderById(orderId);
  }

  async function copyTenantCommand() {
    const command = 'docker compose exec order-service node dist/scripts/create-tenant.js "My Store"';
    try {
      await navigator.clipboard.writeText(command);
      setNotice('Tenant setup command copied.');
    } catch {
      setNotice('Copy unavailable here. Select and copy the command from the setup guide.');
    }
    window.setTimeout(() => setNotice(''), 3500);
  }

  async function updateStock(product: Product) {
    const value = Number(stockDrafts[product.id]);
    if (!Number.isSafeInteger(value) || value < 0) {
      setNotice('Stock must be a non-negative whole number.');
      return;
    }
    setSavingStock(product.id);
    setNotice('');
    try {
      await apiRequest(settings, `/products/${product.id}/stock`, {
        method: 'PUT',
        body: JSON.stringify({ stock: value }),
      });
      setStockDrafts((current) => ({ ...current, [product.id]: '' }));
      setNotice(`${product.name} stock updated.`);
      await loadProducts();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not update stock.');
    } finally {
      setSavingStock(null);
    }
  }

  const title = navigation.find((item) => item.id === section)?.label ?? 'Overview';
  const dataConnected = connectionStatus === 'connected';
  const connectionLabel = {
    setup: 'Needs setup',
    checking: 'Checking API',
    connected: 'Service online',
    offline: 'API offline',
    'invalid-key': 'Key not accepted',
  }[connectionStatus];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">of</div>
          <div><strong>orderflow</strong><span>MERCHANT CONSOLE</span></div>
        </div>
        <div className="workspace-label">WORKSPACE</div>
        <div className="tenant-card">
          <div className="tenant-avatar">↗</div>
          <div className="tenant-info"><strong>Tenant workspace</strong><span>Isolated API data</span></div>
        </div>
        <nav className="side-nav" aria-label="Main navigation">
          {navigation.map((item) => (
            <button
              className={`nav-item ${section === item.id ? 'active' : ''}`}
              key={item.id}
              onClick={() => setSection(item.id)}
              aria-current={section === item.id ? 'page' : undefined}
            >
              <span className="nav-icon">{item.icon}</span><span>{item.label}</span>
              {item.id === 'inventory' && lowStock > 0 && <span className="nav-count">{lowStock}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-note"><span className="note-icon">i</span><div><strong>Private by tenant</strong><p>Requests use your tenant API key. It stays in this browser.</p></div></div>
          <div className="profile"><div className="profile-avatar">API</div><div><strong>API key access</strong><span>No user account required</span></div></div>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <div className="breadcrumbs"><span>Workspace</span><span className="crumb-slash">/</span><strong>{title}</strong></div>
          <div className="top-actions">
            <span className={`connection-pill ${connectionStatus}`}><i />{connectionLabel}</span>
            <button className="icon-button" title="Refresh dashboard data" onClick={() => { void loadProducts(); void loadDashboard(); }}>↻</button>
            <div className="top-avatar">OF</div>
          </div>
        </header>

        <div className="page-content">
          <section className="settings-card">
            <div className="settings-copy">
              <span className="eyebrow">CONNECTION</span>
              <h2>{dataConnected ? 'Connected to OrderFlow' : 'Connect your OrderFlow API'}</h2>
              <p>Use the local proxy for development or enter your API URL. Your key is stored only in this browser.</p>
            </div>
            <form className="settings-form" onSubmit={saveSettings}>
              <label htmlFor="api-base-url">API URL<input id="api-base-url" value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} placeholder="/api" autoComplete="url" /></label>
              <label htmlFor="tenant-api-key">Tenant API key<input id="tenant-api-key" value={draft.apiKey} onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })} type="password" autoComplete="off" placeholder="Paste key once" /></label>
              <button className="button button-dark" type="submit">{connectionStatus === 'connected' ? 'Update connection' : 'Connect'}</button>
            </form>
          </section>

          {notice && <div className="toast" role="status">{notice}</div>}
          {connectionStatus === 'offline' && <div className="alert" role="alert"><strong>OrderFlow API isn’t reachable.</strong> Check that the Order Service is running and the URL is correct. Local development uses <code>/api</code>.</div>}
          {productsError && settings.apiKey && <div className="alert" role="alert"><strong>Catalog request failed.</strong> {productsError} Check the tenant key and API URL.</div>}
          {!settings.apiKey.trim() && <section className="setup-guide" aria-labelledby="setup-title">
            <div className="setup-guide-heading"><div><span className="eyebrow">FIRST TIME HERE?</span><h2 id="setup-title">Get your workspace ready</h2><p>Three short steps. Your data and API key stay on your machine.</p></div><span className="setup-guide-mark">Start here</span></div>
            <ol className="setup-steps">
              <li><span>1</span><div><strong>Create a tenant key</strong><p>Run this once in your project terminal. Save the key somewhere safe; it is shown only once.</p><code>docker compose exec order-service node dist/scripts/create-tenant.js "My Store"</code><button className="text-button copy-command" type="button" onClick={() => void copyTenantCommand()}>Copy command</button></div></li>
              <li><span>2</span><div><strong>Add a product</strong><p>Open the API docs and use <code>POST /products</code> with your key to add a name, SKU, price, and stock.</p><a className="text-button" href="http://localhost:3001/api-docs" target="_blank" rel="noreferrer">Open API docs ↗</a></div></li>
              <li><span>3</span><div><strong>Connect this dashboard</strong><p>Paste the one-time tenant key above and select <b>Connect</b>. Orders and stock will appear here.</p></div></li>
            </ol>
          </section>}

          {section === 'overview' && (
            <>
              <div className="page-heading">
                <div><span className="eyebrow">YOUR STORE AT A GLANCE</span><h1>Overview</h1><p>Order activity, stock, and payment health for this tenant.</p></div>
                <button className="button button-light" onClick={() => { void loadProducts(); void loadDashboard(); }}>↻ &nbsp;Refresh data</button>
              </div>
              <div className="metric-grid">
                <MetricCard label="Products" value={loadingProducts ? '…' : dataConnected ? String(products.length) : '—'} icon="P" tone="blue" caption="In this tenant catalog" />
                <MetricCard label="Low stock" value={loadingProducts ? '…' : dataConnected ? String(lowStock) : '—'} icon="!" tone="orange" caption="Five units or fewer" />
                <MetricCard label="Orders per second" value={overview ? overview.ordersPerSecond.toFixed(2) : '—'} icon="↗" tone="purple" caption="Average over the last minute" />
                <MetricCard label="Failed payments" value={overview ? String(overview.failedPayments.length) : '—'} icon="×" tone="rose" caption="Latest failed records" />
              </div>
              {dashboardError && <div className="alert" role="alert">{dashboardError}</div>}
              <div className="content-grid">
                <section className="panel product-panel">
                  <div className="panel-heading"><div><h2>Recent orders</h2><p>Latest activity · refreshes every 15 seconds</p></div><button className="text-button" onClick={() => setSection('orders')}>All orders <span>→</span></button></div>
                  {recentOrders.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th>ORDER</th><th>STATUS</th><th>TOTAL</th><th>CREATED</th></tr></thead><tbody>{recentOrders.slice(0, 5).map((item) => <tr key={item.id}><td><button className="text-button" onClick={() => { setOrderId(item.id); setSection('orders'); void loadOrderById(item.id); }}>{item.id.slice(0, 8)}…</button></td><td><StatusBadge status={item.status} /></td><td>{formatMoney(item.totalCents, item.currency)}</td><td>{new Date(item.createdAt).toLocaleString()}</td></tr>)}</tbody></table></div> : <EmptyState loading={Boolean(!dashboardError && dataConnected && !overview)} error={dashboardError || (!dataConnected ? 'Connect a tenant API key to load orders.' : '')} title="No orders yet" body="Orders created by this tenant will appear here." />}
                </section>
                <section className="panel product-panel">
                  <div className="panel-heading"><div><h2>Inventory snapshot</h2><p>Current product levels from the API</p></div><button className="text-button" onClick={() => setSection('inventory')}>Manage stock <span>→</span></button></div>
                  {products.length ? <ProductTable products={products.slice(0, 5)} /> : <EmptyState loading={loadingProducts} error={productsError} title="No products to show" body="Connect your API or add products through the OrderFlow API." />}
                </section>
                <section className="panel health-panel">
                  <div className="panel-heading"><div><h2>Platform health</h2><p>Tenant-scoped service indicators</p></div><span className="health-mark">✳</span></div>
                  <div className="health-row"><span className={`health-dot ${connectionStatus === 'connected' ? 'good' : 'muted'}`} /><div><strong>Order Service</strong><span>Health check</span></div><b>{connectionLabel}</b></div>
                  <div className="health-row"><span className="health-dot neutral" /><div><strong>Order API</strong><span>Recent orders in 5 minutes</span></div><b>{overview?.recentOrders ?? '—'}</b></div>
                  <div className="health-row"><span className="health-dot muted" /><div><strong>Order failure rate</strong><span>Rolling 5-minute window</span></div><b>{overview ? `${(overview.failureRate * 100).toFixed(1)}%` : '—'}</b></div>
                  <div className="api-footnote">Metrics refresh every 15 seconds. DLQ totals are global infrastructure metrics; avoid sharing them across tenants.</div>
                </section>
                {Boolean(overview?.failedPayments.length) && <section className="panel full-panel"><div className="panel-heading"><div><h2>Failed payments</h2><p>Recent failures for this tenant</p></div></div><div className="table-scroll"><table className="data-table"><thead><tr><th>ORDER</th><th>STATUS</th><th>AMOUNT</th><th>REASON</th><th>UPDATED</th></tr></thead><tbody>{overview?.failedPayments.map((payment) => <tr key={payment.orderId}><td>{payment.orderId.slice(0, 8)}…</td><td><StatusBadge status={payment.status} /></td><td>{formatMoney(payment.amountCents, payment.currency)}</td><td>{payment.reason || '—'}</td><td>{new Date(payment.updatedAt).toLocaleString()}</td></tr>)}</tbody></table></div></section>}
              </div>
            </>
          )}

          {section === 'orders' && (
            <section className="view-section">
              <div className="page-heading"><div><span className="eyebrow">ORDER MANAGEMENT</span><h1>Orders</h1><p>Select an order to review its items, total, and expiry.</p></div><button className="button button-light" onClick={() => void loadOrders(ordersOffset)} disabled={ordersLoading}>↻ &nbsp;Refresh</button></div>
              <div className="panel full-panel"><div className="panel-heading"><div><h2>Order history</h2><p>{ordersLoading ? 'Loading orders…' : `${orders.length} orders on this page`}</p></div></div>{orders.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th>ORDER ID</th><th>CUSTOMER</th><th>STATUS</th><th>TOTAL</th><th>CREATED</th></tr></thead><tbody>{orders.map((item) => <tr key={item.id}><td><button className="text-button" onClick={() => { setOrderId(item.id); void loadOrderById(item.id); }}>{item.id.slice(0, 8)}…</button></td><td>{item.userId}</td><td><StatusBadge status={item.status} /></td><td>{formatMoney(item.totalCents, item.currency)}</td><td>{new Date(item.createdAt).toLocaleString()}</td></tr>)}</tbody></table></div> : <div className="table-empty"><strong>{ordersError ? 'Orders could not be loaded' : ordersLoading ? 'Loading orders…' : 'No orders yet'}</strong><p>{ordersError || (dataConnected ? 'Orders created by this tenant will appear here.' : 'Connect an API key above to see this tenant’s orders.')}</p></div>}
                <div className="table-pagination"><span>{ordersOffset + (orders.length ? 1 : 0)}–{ordersOffset + orders.length}</span><div><button className="button button-light" onClick={() => setOrdersOffset(Math.max(0, ordersOffset - PAGE_SIZE))} disabled={ordersOffset === 0 || ordersLoading}>Previous</button><button className="button button-light" onClick={() => setOrdersOffset(ordersOffset + PAGE_SIZE)} disabled={!ordersHasNext || ordersLoading}>Next</button></div></div>
              </div>
              <form className="lookup-form" onSubmit={findOrder}>
                <label htmlFor="order-id">Find a specific order</label><div className="lookup-controls"><input id="order-id" value={orderId} onChange={(event) => setOrderId(event.target.value)} placeholder="Paste an order ID" required /><button className="button button-dark" disabled={orderLoading}>{orderLoading ? 'Looking up…' : 'Find order →'}</button></div>
              </form>
              {orderError && <div className="alert" role="alert">{orderError}</div>}
              {order && <OrderDetails order={order} />}
              {!order && !orderError && <div className="empty-panel"><div className="empty-icon">↳</div><h3>Choose an order</h3><p>Select a row above, or paste an order ID to view its details.</p></div>}
            </section>
          )}

          {section === 'inventory' && (
            <section className="view-section">
              <div className="page-heading"><div><span className="eyebrow">CATALOG MANAGEMENT</span><h1>Inventory</h1><p>Review product levels and adjust stock through the REST API.</p></div><button className="button button-light" onClick={() => void loadProducts()}>↻ &nbsp;Refresh</button></div>
              <div className="panel full-panel">
                <div className="panel-heading"><div><h2>Products <span className="subtle-count">{products.length}</span></h2><p>Stock updates are applied immediately.</p></div></div>
                {products.length ? (
                  <div className="table-scroll"><table className="data-table inventory-table"><thead><tr><th>PRODUCT</th><th>SKU</th><th>PRICE</th><th>ON HAND</th><th>UPDATE STOCK</th></tr></thead><tbody>
                    {products.map((product) => <tr key={product.id}>
                      <td><div className="product-cell"><div className="product-initial">{product.name.slice(0, 1).toUpperCase()}</div><div><strong>{product.name}</strong><span>{product.description || product.id}</span></div></div></td>
                      <td><code>{product.sku}</code></td><td>{formatMoney(product.priceCents, product.currency)}</td>
                      <td><span className={`stock-badge ${product.stock <= 5 ? 'stock-low' : 'stock-ok'}`}><i />{product.stock} units</span></td>
                      <td><div className="stock-edit"><input aria-label={`New stock for ${product.name}`} type="number" min="0" step="1" value={stockDrafts[product.id] ?? ''} onChange={(event) => setStockDrafts({ ...stockDrafts, [product.id]: event.target.value })} placeholder={String(product.stock)} /><button className="button button-small" disabled={savingStock === product.id || stockDrafts[product.id] === undefined || stockDrafts[product.id] === ''} onClick={() => void updateStock(product)}>{savingStock === product.id ? 'Saving' : 'Save'}</button></div></td>
                    </tr>)}
                  </tbody></table></div>
                ) : <EmptyState loading={loadingProducts} error={productsError} title="No products found" body="Products created for this tenant will appear here." />}
              </div>
            </section>
          )}

          {section === 'operations' && (
            <section className="view-section">
              <div className="page-heading"><div><span className="eyebrow">SYSTEM STATUS</span><h1>Operations</h1><p>API capabilities and operational visibility.</p></div></div>
              <div className="metric-grid">
                <MetricCard label="Orders / sec" value={overview ? overview.ordersPerSecond.toFixed(2) : '—'} icon="▤" tone="purple" caption="Tenant last-minute rate" />
                <MetricCard label="Failure rate" value={overview ? `${(overview.failureRate * 100).toFixed(1)}%` : '—'} icon="↗" tone="rose" caption={`${overview?.failedOrders ?? 0} failed orders in window`} />
                <MetricCard label="DLQ messages" value={deadLetterCount === null ? '—' : String(deadLetterCount)} icon="⌁" tone="orange" caption="Global approximate visible count" />
                <MetricCard label="Recent orders" value={overview ? String(overview.recentOrders) : '—'} icon="▦" tone="blue" caption="Last 5 minutes" />
              </div>
              {dashboardError && <div className="alert" role="alert">{dashboardError}</div>}
              <div className="panel capability-panel"><h2>Operational visibility</h2><div className="endpoint-list"><div><span className="method get">GET</span><code>/admin/overview</code><span>Tenant order and payment metrics</span></div><div><span className="method get">GET</span><code>/orders?limit=8</code><span>Tenant order list</span></div><div><span className="method get">PROM</span><code>orderflow_dlq_visible_messages</code><span>Global DLQ visible-message gauge</span></div></div><p className="capability-footnote">DLQ counts are infrastructure-wide and do not expose message contents. <a href="http://localhost:3000/d/orderflow-business/orderflow-business" target="_blank" rel="noreferrer">Open Grafana dashboard</a>.</p></div>
            </section>
          )}
          <footer className="page-footer"><span>OrderFlow Control Center</span><span>Tenant API data · auto-refresh every 15 seconds</span></footer>
        </div>
      </main>
    </div>
  );
}

function MetricCard({ label, value, icon, tone, caption }: { label: string; value: string; icon: string; tone: string; caption: string }) {
  return <article className="metric-card"><div className={`metric-icon ${tone}`}>{icon}</div><span>{label}</span><strong>{value}</strong><small>{caption}</small></article>;
}

function ProductTable({ products }: { products: Product[] }) {
  return <div className="table-scroll"><table className="data-table"><thead><tr><th>PRODUCT</th><th>SKU</th><th>PRICE</th><th>STOCK</th></tr></thead><tbody>{products.map((product) => <tr key={product.id}><td><div className="product-cell"><div className="product-initial">{product.name.slice(0, 1).toUpperCase()}</div><div><strong>{product.name}</strong><span>{product.description || '—'}</span></div></div></td><td><code>{product.sku}</code></td><td>{formatMoney(product.priceCents, product.currency)}</td><td><span className={`stock-badge ${product.stock <= 5 ? 'stock-low' : 'stock-ok'}`}><i />{product.stock}</span></td></tr>)}</tbody></table></div>;
}

function EmptyState({ loading, error, title, body }: { loading: boolean; error: string; title: string; body: string }) {
  return <div className="table-empty"><div className="empty-icon">{loading ? '…' : '▦'}</div><strong>{loading ? 'Loading products…' : error ? 'Could not load API data' : title}</strong><p>{loading ? 'Fetching current tenant data.' : error || body}</p></div>;
}

function OrderDetails({ order }: { order: Order }) {
  return <div className="panel order-result">
    <div className="order-result-head"><div><span className="eyebrow">ORDER DETAILS</span><h2>{order.id}</h2></div><StatusBadge status={order.status} /></div>
    <div className="order-summary"><div><span>Total</span><strong>{formatMoney(order.totalCents, order.currency)}</strong></div><div><span>Subtotal</span><strong>{formatMoney(order.subtotalCents, order.currency)}</strong></div><div><span>Expires</span><strong>{new Date(order.expiresAt).toLocaleString()}</strong></div></div>
    <div className="order-items">{order.items.map((item) => <div key={item.productId}><div><strong>{item.name}</strong><span>{item.sku} · Qty {item.quantity}</span></div><strong>{formatMoney(item.lineTotalCents, order.currency)}</strong></div>)}</div>
  </div>;
}

function StatusBadge({ status }: { status: string }) {
  return <span className={`status-badge ${status.toLowerCase()}`}>{status.split('_').join(' ')}</span>;
}

export default App;
