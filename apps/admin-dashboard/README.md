# OrderFlow Admin Dashboard

## Run locally

```powershell
npm install
npm run dev
```

The local Vite proxies forward `/api` to `http://localhost:3001` and `/prom` to `http://localhost:9090`. Enter a tenant API key in the connection panel; the key and API URL are saved in this browser's local storage. For a remote API, enter its full URL and configure that API to allow browser CORS requests from the dashboard origin.

The dashboard uses tenant-scoped `GET /products`, `PUT /products/:id/stock`, `GET /orders`, `GET /orders/:id`, and `GET /admin/overview`. It displays failed payments, order throughput, and failure rate from the tenant overview. A global visible-message count for SQS dead-letter queues comes from the `orderflow_dlq_visible_messages` Prometheus gauge; message contents are never exposed. Data refreshes every 15 seconds.
