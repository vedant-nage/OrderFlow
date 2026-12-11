ALTER TABLE payments
    ADD COLUMN IF NOT EXISTS gateway_order_ref VARCHAR(255),
    ADD COLUMN IF NOT EXISTS gateway_payment_ref VARCHAR(255),
    ADD COLUMN IF NOT EXISTS failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS payments_gateway_order_ref_unique
    ON payments (gateway, gateway_order_ref)
    WHERE gateway_order_ref IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS payments_gateway_payment_ref_unique
    ON payments (gateway, gateway_payment_ref)
    WHERE gateway_payment_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS payments_pending_reconciliation_idx
    ON payments (reconciled_at, updated_at)
    WHERE status IN ('CREATED', 'PENDING', 'CANCELLED');

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS customer_email VARCHAR(320);

CREATE TABLE IF NOT EXISTS webhook_events (
    gateway VARCHAR(32) NOT NULL,
    event_id VARCHAR(255) NOT NULL,
    payload_hash BYTEA NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (gateway, event_id),
    CONSTRAINT webhook_events_hash_length CHECK (octet_length(payload_hash) = 32)
);

CREATE TABLE IF NOT EXISTS consumer_events (
    consumer_name VARCHAR(100) NOT NULL,
    event_id UUID NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (consumer_name, event_id)
);

CREATE TABLE IF NOT EXISTS notification_deliveries (
    event_id UUID PRIMARY KEY,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    order_id UUID NOT NULL,
    recipient VARCHAR(320),
    status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT notification_status_valid CHECK (status IN ('PENDING', 'SENT', 'SKIPPED')),
    CONSTRAINT notification_attempts_nonnegative CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS notification_deliveries_tenant_created_idx
    ON notification_deliveries (tenant_id, created_at DESC);
