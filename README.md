# OrderFlow

[![CI](https://github.com/vedant-nage/OrderFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/vedant-nage/OrderFlow/actions/workflows/ci.yml)

OrderFlow is a multi-tenant order and payment backend for small storefronts. It
uses PostgreSQL transactions to reserve stock, request idempotency keys to
deduplicate retries, a transactional outbox to publish events, and SQS
dead-letter queues to retain messages that repeatedly fail.

## Architecture

![OrderFlow system architecture](./system-architecture.svg)

`services/order-service/src/openapi.ts` defines the OpenAPI 3 document. The
Swagger UI is at `http://localhost:3001/api-docs`, and the JSON document is at
`http://localhost:3001/openapi.json`.

## Quick start

Requirements: Docker Desktop with the Linux container engine enabled.

```powershell
Copy-Item .env.example .env
docker compose up --build -d
docker compose ps
```

Compose starts PostgreSQL, LocalStack SQS, database migrations, the three APIs,
the outbox worker, both React apps, Prometheus, and Grafana. Migrations are
tracked in `schema_migrations` and run on existing local database volumes as
well as fresh databases.

Local endpoints:

| Service | URL |
| --- | --- |
| Admin dashboard | http://localhost:5173 |
| Demo storefront | http://localhost:5174 |
| Order Service health | http://localhost:3001/health |
| OpenAPI UI | http://localhost:3001/api-docs |
| Prometheus metrics | http://localhost:3001/metrics |
| Payment Service health | http://localhost:3002/health |
| Notification Service health | http://localhost:3003/health |
| Outbox Worker health | http://localhost:3004/health |
| Prometheus | http://localhost:9090 |
| Grafana dashboards | http://localhost:3000 |
| LocalStack | http://localhost:4566 |

Grafana's local default login is `admin` / `orderflow-local`; set
`GRAFANA_ADMIN_PASSWORD` in `.env` before exposing it beyond localhost. The
admin dashboard uses the tenant API key for order, inventory, and payment data;
the DLQ count is an infrastructure-wide Prometheus metric and never exposes
message contents.

Create a tenant API key; it is only displayed once:

```powershell
docker compose exec order-service node dist/scripts/create-tenant.js "Demo Store"
```

Copy the returned key into the **Connect** panel in either app or send it as
`X-API-Key`. Create products with `POST /products` in Swagger, then use the
storefront to place a single-item order. Its local payment button simulates a
test payment and does not charge a card. The admin dashboard shows tenant
orders and inventory and lets you adjust stock.

For a direct API order, include an `Idempotency-Key` header. Prices and totals
are integer minor units (paise for INR).

```powershell
$headers = @{
  "X-API-Key" = "<tenant-api-key>"
  "Idempotency-Key" = "checkout-001"
}
$body = @{
  userId = "customer-123"
  customerEmail = "customer@example.test"
  items = @(@{ productId = "<product-uuid>"; quantity = 1 })
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri http://localhost:3001/orders `
  -Headers $headers -ContentType "application/json" -Body $body
```

The local payment provider defaults to `mock`. Get payment details from
`GET http://localhost:3002/payments/<order-id>` using the tenant key; finish a
local checkout with `POST http://localhost:3002/payments/<order-id>/mock-complete`.
The storefront exposes this as a local test-payment button after order
creation. The mock-complete route is disabled in production. To use Razorpay test mode,
set `PAYMENT_PROVIDER=razorpay`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and
`RAZORPAY_WEBHOOK_SECRET` in `.env`, then restart the stack. Configure the
Razorpay webhook URL as `http://<reachable-host>:3002/payments/webhook` and
subscribe to `payment.captured` and `payment.failed`.

Set `SMTP_URL` and `MAIL_FROM` to deliver order status email. If SMTP or a
customer email is not configured, notification deliveries are explicitly marked
`SKIPPED` rather than reported as sent.

## Design decisions

- **Transactional outbox:** order changes and their events commit together, so
  a process crash cannot lose the event before it reaches SQS.
- **Idempotency keys:** a tenant-scoped key and request hash make safe retries
  return the original order instead of creating another one.
- **Stock row locking:** PostgreSQL locks products while reserving stock, so
  concurrent orders cannot reserve more than is available.
- **Integer minor units:** prices avoid floating-point rounding in payment
  amounts and order totals.
- **Payment retries and expiry:** failed attempts leave an order pending for a
  retry; expiry releases reserved stock, while a late capture requests a refund.

## API

All tenant APIs require `X-API-Key`. Tenant keys are generated from high-entropy
random bytes, and only SHA-256 hashes are stored. Order creation requires
`Idempotency-Key`.

| Service | Method | Path | Purpose |
| --- | --- | --- | --- |
| Order | `GET` | `/health` | Readiness check |
| Order | `GET` | `/metrics` | Prometheus metrics |
| Order | `GET` | `/products` | Tenant product list |
| Order | `POST` | `/products` | Create tenant product |
| Order | `PUT` | `/products/:id/stock` | Set tenant product stock |
| Order | `GET` | `/orders` | Tenant order list; `limit` and `offset` |
| Order | `POST` | `/orders` | Create order and reserve stock |
| Order | `GET` | `/orders/:id` | Read tenant-owned order |
| Order | `GET` | `/admin/overview` | Tenant-scoped metrics, low stock and failed payments |
| Payment | `GET` | `/payments` | Tenant payment list; optional `status` |
| Payment | `GET` | `/payments/:orderId` | Payment/gateway order details |
| Payment | `POST` | `/payments/webhook` | Signature-verified Razorpay webhook |
| Payment | `POST` | `/payments/:orderId/mock-complete` | Local mock checkout only |
| Notification | `GET` | `/health` | Readiness check |

## Reliability behavior

- Order rows, order items, stock changes, the idempotency response, and
  `ORDER_CREATED` outbox event commit in one transaction. Product rows are
  locked in stable ID order; stock is checked and decremented transactionally.
- A retry with the same tenant, key, and canonical request returns the stored
  response. Reusing the key with a different request returns `409`.
- The outbox worker claims rows with `FOR UPDATE SKIP LOCKED` and retries queue
  publish errors with capped exponential delay. If it crashes after publishing
  but before marking the event, consumers are designed to handle redelivery.
- LocalStack creates payment and notification queues with five-receive DLQ
  policies. Consumers use visibility-timeout backoff and only delete messages
  after successful processing.
- Payment webhooks are HMAC-verified against the exact raw body and deduplicated
  by webhook event ID. A successful capture confirms a pending order; a failed
  payment attempt is recorded while the order remains pending for retry. Late
  captures after expiry enqueue a refund request.
- Pending orders expire after 15 minutes. A scheduled payment-service job
  expires orders and restores stock transactionally.
- Razorpay pending payments are checked periodically against the gateway.
- Tenant-scoped order and payment queries prevent cross-tenant record access.

## Testing

Install dependencies, then build all four services and both React apps from the
repository root:

```powershell
npm ci --prefix services/order-service
npm ci --prefix services/payment-service
npm ci --prefix services/notification-service
npm ci --prefix services/outbox-worker
npm ci --prefix apps/admin-dashboard
npm ci --prefix apps/demo-storefront
npm run build
npm run lint
```

The order and payment unit tests run with `npm test`. Their database-backed
integration tests run when `DATABASE_URL` is set. Start PostgreSQL and apply
migrations before those tests:

```powershell
docker compose up -d postgres
$env:DATABASE_URL = "postgres://orderflow:orderflow@localhost:5432/orderflow"
npm run build:order
npm --prefix services/order-service run db:migrate
npm test
```

To enable Razorpay, set the GitHub environment variable `PAYMENT_PROVIDER` to
`razorpay` and `PAYMENT_SECRETS_ARN` to a Secrets Manager JSON secret containing
`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`. Set
`NOTIFICATION_SECRETS_ARN` to a JSON secret containing `SMTP_URL` and `MAIL_FROM`
to enable email delivery. Without these optional integration secrets,
notifications are explicitly skipped and the default payment provider is mock;
configure real test-mode credentials before accepting real gateway payments.

The k6 scripts exercise health checks, order creation/idempotent replays, and
stock contention. Start the stack and set a tenant key and an existing product
ID for order tests:

```powershell
k6 run load-tests/health.js
$env:API_KEY = "<tenant-api-key>"
$env:PRODUCT_ID = "<product-uuid>"
k6 run load-tests/order-flow.js
```

`load-tests/stock-concurrency.js` is destructive: use an isolated product with
stock exactly equal to `VUS * ITERATIONS_PER_VU * QUANTITY`. For example:

```powershell
$env:VUS = "50"
$env:ITERATIONS_PER_VU = "1"
k6 run load-tests/stock-concurrency.js
```

These scripts define checks and latency thresholds; they do not represent
completed benchmark results.

## AWS infrastructure and CI

`infra/terraform` contains the AWS deployment resources, and
`.github/workflows` contains CI/deployment workflows. Review and supply the
required GitHub/AWS secrets before enabling deployment. Terraform configuration
is not applied by local Compose.

The manual deployment workflow is plan-only by default and requires an approved
production environment, an AWS OIDC role, an existing S3/DynamoDB Terraform
state backend, ACM/Route 53 settings, and immutable images for all four backend
services. Terraform provisions ECS services for Order, Payment, Notification,
and Outbox, routes `/payments` through the HTTPS load balancer, and configures
PostgreSQL, SQS with DLQs, CloudWatch logs, and S3. Order Service containers
run versioned database migrations under a PostgreSQL advisory lock before
starting the API, so concurrent task starts do not apply the same migration
twice.

## Scope and limitations

This is a portfolio reference implementation, not a production-ready hosted
payment platform. Production deployment still needs secret management, key
rotation, TLS, backups and restore drills, rate limiting, alert routing, a
security review, and load tests against representative infrastructure. SMTP
delivery uses at-least-once queue processing; a process crash after a provider
accepts an email but before the database commit can result in a duplicate email.
