CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE order_status AS ENUM ('PENDING', 'CONFIRMED', 'FAILED', 'EXPIRED');
CREATE TYPE payment_status AS ENUM ('CREATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED');
CREATE TYPE idempotency_status AS ENUM ('PROCESSING', 'COMPLETED');
CREATE TYPE outbox_status AS ENUM ('PENDING', 'PROCESSING', 'PUBLISHED');

CREATE TABLE tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    api_key_prefix VARCHAR(16) NOT NULL,
    api_key_hash BYTEA NOT NULL UNIQUE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT tenants_api_key_hash_length CHECK (octet_length(api_key_hash) = 32)
);

CREATE TABLE products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    sku VARCHAR(128) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    price_cents BIGINT NOT NULL,
    currency CHAR(3) NOT NULL DEFAULT 'INR',
    stock INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT products_tenant_id_unique UNIQUE (tenant_id, id),
    CONSTRAINT products_tenant_sku_unique UNIQUE (tenant_id, sku),
    CONSTRAINT products_price_nonnegative CHECK (price_cents >= 0),
    CONSTRAINT products_stock_nonnegative CHECK (stock >= 0),
    CONSTRAINT products_version_nonnegative CHECK (version >= 0)
);

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id VARCHAR(255) NOT NULL,
    status order_status NOT NULL DEFAULT 'PENDING',
    currency CHAR(3) NOT NULL DEFAULT 'INR',
    subtotal_cents BIGINT NOT NULL,
    total_cents BIGINT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT orders_tenant_id_unique UNIQUE (tenant_id, id),
    CONSTRAINT orders_amounts_nonnegative CHECK (subtotal_cents >= 0 AND total_cents >= 0),
    CONSTRAINT orders_total_matches_subtotal CHECK (total_cents = subtotal_cents)
);

CREATE TABLE order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL,
    order_id UUID NOT NULL,
    product_id UUID NOT NULL,
    product_sku VARCHAR(128) NOT NULL,
    product_name VARCHAR(255) NOT NULL,
    quantity INTEGER NOT NULL,
    unit_price_cents BIGINT NOT NULL,
    line_total_cents BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT order_items_order_tenant_fk FOREIGN KEY (tenant_id, order_id)
        REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT order_items_product_tenant_fk FOREIGN KEY (tenant_id, product_id)
        REFERENCES products (tenant_id, id),
    CONSTRAINT order_items_order_product_unique UNIQUE (order_id, product_id),
    CONSTRAINT order_items_quantity_positive CHECK (quantity > 0),
    CONSTRAINT order_items_unit_price_nonnegative CHECK (unit_price_cents >= 0),
    CONSTRAINT order_items_line_total_nonnegative CHECK (line_total_cents >= 0),
    CONSTRAINT order_items_line_total_matches CHECK (line_total_cents = quantity::BIGINT * unit_price_cents)
);

CREATE TABLE payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL,
    order_id UUID NOT NULL,
    attempt_number INTEGER NOT NULL DEFAULT 1,
    gateway VARCHAR(32) NOT NULL DEFAULT 'razorpay',
    gateway_ref VARCHAR(255),
    status payment_status NOT NULL DEFAULT 'CREATED',
    amount_cents BIGINT NOT NULL,
    currency CHAR(3) NOT NULL DEFAULT 'INR',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT payments_order_tenant_fk FOREIGN KEY (tenant_id, order_id)
        REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT payments_attempt_unique UNIQUE (tenant_id, order_id, attempt_number),
    CONSTRAINT payments_gateway_ref_unique UNIQUE (gateway, gateway_ref),
    CONSTRAINT payments_attempt_positive CHECK (attempt_number > 0),
    CONSTRAINT payments_amount_nonnegative CHECK (amount_cents >= 0)
);

CREATE TABLE idempotency_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    idempotency_key VARCHAR(255) NOT NULL,
    request_hash BYTEA NOT NULL,
    status idempotency_status NOT NULL DEFAULT 'PROCESSING',
    response_status INTEGER,
    response_body JSONB,
    resource_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT idempotency_keys_tenant_key_unique UNIQUE (tenant_id, idempotency_key),
    CONSTRAINT idempotency_request_hash_length CHECK (octet_length(request_hash) = 32),
    CONSTRAINT idempotency_response_status_valid CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
    CONSTRAINT idempotency_completed_has_response CHECK (
        status <> 'COMPLETED' OR (response_status IS NOT NULL AND response_body IS NOT NULL)
    )
);

CREATE TABLE outbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    event_key VARCHAR(255) NOT NULL UNIQUE,
    aggregate_type VARCHAR(64) NOT NULL,
    aggregate_id UUID NOT NULL,
    event_type VARCHAR(128) NOT NULL,
    payload JSONB NOT NULL,
    status outbox_status NOT NULL DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_at TIMESTAMPTZ,
    published_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT outbox_attempts_nonnegative CHECK (attempts >= 0),
    CONSTRAINT outbox_published_has_timestamp CHECK (status <> 'PUBLISHED' OR published_at IS NOT NULL)
);

CREATE INDEX orders_tenant_user_created_idx ON orders (tenant_id, user_id, created_at DESC);
CREATE INDEX orders_tenant_status_created_idx ON orders (tenant_id, status, created_at DESC);
CREATE INDEX orders_pending_expiry_idx ON orders (expires_at) WHERE status = 'PENDING';
CREATE INDEX order_items_tenant_order_idx ON order_items (tenant_id, order_id);
CREATE INDEX order_items_tenant_product_idx ON order_items (tenant_id, product_id);
CREATE INDEX products_tenant_stock_idx ON products (tenant_id, stock);
CREATE INDEX payments_gateway_ref_idx ON payments (gateway_ref) WHERE gateway_ref IS NOT NULL;
CREATE INDEX payments_tenant_order_created_idx ON payments (tenant_id, order_id, created_at DESC);
CREATE INDEX payments_tenant_status_created_idx ON payments (tenant_id, status, created_at DESC);
CREATE INDEX idempotency_keys_expiry_idx ON idempotency_keys (expires_at);
CREATE INDEX outbox_events_pending_available_idx ON outbox_events (available_at, created_at) WHERE status = 'PENDING';
CREATE INDEX outbox_events_aggregate_idx ON outbox_events (tenant_id, aggregate_type, aggregate_id);
