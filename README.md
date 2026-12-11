# OrderFlow

OrderFlow is a multi-tenant order and payment backend for small storefronts. It
uses PostgreSQL transactions to reserve stock, request idempotency keys to
deduplicate retries, a transactional outbox to publish events, and SQS
dead-letter queues to retain messages that repeatedly fail.

## Architecture

```text
Storefront / Admin
       |
       +--> Order Service :3001 -- PostgreSQL
       |                             |
       |                         outbox_events
       |                             |
       |                       Outbox Worker
       |                             |
       +--> Payment Service :3002 <--+--> SQS payment queue --> Razorpay
       |        |                                          webhook
       |        +--> expiry / reconciliation jobs             |
       |                                                       v
       +--> Notification Service :3003 <-- SQS notification queue
                  |                           |
                SMTP                    DLQ queues
```

`services/order-service/src/openapi.ts` defines the OpenAPI 3 document. The
Swagger UI is at `http://localhost:3001/api-docs`, and the JSON document is at
`http://localhost:3001/openapi.json`.

## Run locally

Requirements: Docker Desktop with the Linux container engine enabled.

```powershell
Copy-Item .env.example .env
docker compose up --build -d
docker compose ps
```

Compose starts PostgreSQL, LocalStack SQS, the database migration runner, all
three APIs, the outbox worker, both React apps, Prometheus, and Grafana. The migrations are tracked in
`schema_migrations`, so `002_payment_and_consumers.sql` runs on existing local
database volumes as well as fresh databases.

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

The demo storefront and admin dashboard both have a **Connect** panel. Run the
tenant command below, create at least one product in Swagger, then paste the
returned key into the app. The storefront lets you submit a single-item order
without building a cart; its local payment button only simulates a successful
test payment and does not charge a card. The admin app shows tenant orders and
inventory and lets you adjust stock.

Create a tenant API key; it is only displayed once:

```powershell
docker compose exec order-service node dist/scripts/create-tenant.js "Demo Store"
```

Use the returned key as `X-API-Key`. Create products with `POST /products`,
then create an order with `POST /orders` and an `Idempotency-Key` header.
Prices and totals are integer minor units (paise for INR).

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

## Build and tests

Install dependencies and build each TypeScript service:

```powershell
npm --prefix services/order-service ci
npm --prefix services/payment-service ci
npm --prefix services/notification-service ci
npm --prefix services/outbox-worker ci
npm --prefix apps/admin-dashboard ci
npm --prefix apps/demo-storefront ci
npm run build
npm test
```

`npm run build` builds all four services and both React apps. The manual
deployment workflow is plan-only by default and requires an approved production
environment, an AWS OIDC role, an existing S3/DynamoDB Terraform state backend,
ACM/Route 53 settings, and immutable images for all four backend services.
Terraform provisions ECS services for Order, Payment, Notification, and Outbox,
routes `/payments` through the HTTPS load balancer, and configures PostgreSQL,
SQS with DLQs, CloudWatch logs, and S3. Order Service containers run the
versioned database migrations under a PostgreSQL advisory lock before starting
the API, so concurrent task starts do not apply the same migration twice.

To enable Razorpay, set the GitHub environment variable `PAYMENT_PROVIDER` to
`razorpay` and `PAYMENT_SECRETS_ARN` to a Secrets Manager JSON secret containing
`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`. Set
`NOTIFICATION_SECRETS_ARN` to a JSON secret containing `SMTP_URL` and `MAIL_FROM`
to enable email delivery. Without these optional integration secrets,
notifications are explicitly skipped and the default payment provider is mock;
configure real test-mode credentials before accepting real gateway payments.

The Order Service integration tests require a running local PostgreSQL database:

```powershell
$env:DATABASE_URL = "postgres://orderflow:orderflow@localhost:5432/orderflow"
cd services/order-service
npm run db:migrate
npm test
```

Phase 5 includes Prometheus/Grafana configuration and k6 workload scripts.
The k6 files define measurable assertions; their thresholds are not a claim of
load-test results until run against a provisioned test environment.

## AWS infrastructure and CI

`infra/terraform` contains the AWS deployment resources, and
`.github/workflows` contains CI/deployment workflows. Review and supply the
required GitHub/AWS secrets before enabling deployment. Terraform configuration
is not applied by local Compose.

## Scope and limitations

This is a portfolio reference implementation, not a production-ready hosted
payment platform. Production deployment still needs secret management, key
rotation, TLS, backups and restore drills, rate limiting, alert routing, a
security review, and load tests against representative infrastructure. SMTP
delivery uses at-least-once queue processing; a process crash after a provider
accepts an email but before the database commit can result in a duplicate email.
