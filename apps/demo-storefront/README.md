# OrderFlow Demo Storefront

## Run locally

```powershell
npm install
npm run dev
```

The local Vite proxies forward `/api` to `http://localhost:3001` and `/payments-api` to `http://localhost:3002`. Open **API settings** to enter a tenant key and, if needed, custom order and payment API URLs; these are saved in this browser's local storage. For remote APIs, configure CORS to allow the storefront origin.

The storefront reads `GET /products`, creates a single-product order with `POST /orders` and an `Idempotency-Key` header, then polls the payment and order APIs. Local mock mode provides a test-payment button; Razorpay mode opens Razorpay Checkout when configured and waits for the signed webhook to confirm the order. It intentionally does not implement a cart, reviews, search, or profiles.
