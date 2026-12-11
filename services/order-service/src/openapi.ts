export const openApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'OrderFlow API',
    version: '0.1.0',
    description: 'Multi-tenant product, stock, order, and payment API.',
  },
  servers: [
    { url: 'http://localhost:3001', description: 'Order Service' },
    { url: 'http://localhost:3002', description: 'Payment Service' },
  ],
  tags: [
    { name: 'Health' },
    { name: 'Products' },
    { name: 'Orders' },
    { name: 'Payments' },
    { name: 'Metrics' },
  ],
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Check the Order Service and PostgreSQL readiness',
        responses: {
          '200': {
            description: 'Service is healthy',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } },
          },
          '503': { description: 'Service or database unavailable' },
        },
      },
    },
    '/metrics': {
      get: {
        tags: ['Metrics'],
        summary: 'Prometheus metrics',
        responses: { '200': { description: 'Prometheus text exposition format' } },
      },
    },
    '/products': {
      get: {
        tags: ['Products'],
        security: [{ TenantApiKey: [] }],
        summary: 'List products belonging to the authenticated tenant',
        responses: {
          '200': {
            description: 'Tenant products',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['products'],
                  properties: {
                    products: { type: 'array', items: { $ref: '#/components/schemas/Product' } },
                  },
                },
              },
            },
          },
          '401': { description: 'Missing or invalid tenant API key' },
        },
      },
      post: {
        tags: ['Products'],
        security: [{ TenantApiKey: [] }],
        summary: 'Create a product',
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/CreateProduct' } },
          },
        },
        responses: {
          '201': {
            description: 'Product created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Product' } } },
          },
          '400': { description: 'Invalid product data' },
          '409': { description: 'SKU already exists for this tenant' },
        },
      },
    },
    '/products/{id}/stock': {
      put: {
        tags: ['Products'],
        security: [{ TenantApiKey: [] }],
        summary: 'Set stock for a tenant-owned product',
        parameters: [{
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/SetStock' } } },
        },
        responses: {
          '200': { description: 'Stock updated' },
          '404': { description: 'Product not found in this tenant' },
        },
      },
    },
    '/orders': {
      get: {
        tags: ['Orders'],
        security: [{ TenantApiKey: [] }],
        summary: 'List orders belonging to the authenticated tenant',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: { '200': { description: 'Paginated tenant order list' } },
      },
      post: {
        tags: ['Orders'],
        security: [{ TenantApiKey: [] }],
        summary: 'Create a pending order and reserve stock atomically',
        parameters: [{
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          schema: { type: 'string', maxLength: 255 },
        }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateOrder' } } },
        },
        responses: {
          '201': {
            description: 'Order created (or original response replayed)',
            headers: { 'Idempotency-Replayed': { schema: { type: 'string', enum: ['true', 'false'] } } },
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '400': { description: 'Invalid request' },
          '404': { description: 'Product not found in this tenant' },
          '409': { description: 'Insufficient stock or idempotency key conflict' },
        },
      },
    },
    '/orders/{id}': {
      get: {
        tags: ['Orders'],
        security: [{ TenantApiKey: [] }],
        summary: 'Read an order belonging to the authenticated tenant',
        parameters: [{
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }],
        responses: {
          '200': {
            description: 'Order',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '404': { description: 'Order not found in this tenant' },
        },
      },
      '/admin/overview': {
        get: {
          tags: ['Orders'],
          security: [{ TenantApiKey: [] }],
          summary: 'Get tenant-scoped traffic, failure, low-stock, and failed-payment metrics',
          responses: {
            '200': { description: 'Tenant operations overview; DLQ counts are intentionally not exposed to tenants' },
          },
        },
      },
    },
    '/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive a Razorpay webhook; signature is verified against the raw request body',
        parameters: [{
          name: 'X-Razorpay-Signature',
          in: 'header',
          required: true,
          schema: { type: 'string' },
        }, {
          name: 'X-Razorpay-Event-Id',
          in: 'header',
          required: false,
          schema: { type: 'string' },
        }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        responses: {
          '200': { description: 'Webhook accepted or duplicate acknowledged' },
          '401': { description: 'Invalid signature' },
          '503': { description: 'Payment webhook is not configured' },
        },
      },
      '/payments': {
        get: {
          tags: ['Payments'],
          security: [{ TenantApiKey: [] }],
          summary: 'List payments for the authenticated tenant',
          parameters: [{
            name: 'status',
            in: 'query',
            schema: { type: 'string', enum: ['CREATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED'] },
          }],
          responses: { '200': { description: 'Tenant payment list' } },
        },
      },
    },
    '/payments/{orderId}': {
      get: {
        tags: ['Payments'],
        security: [{ TenantApiKey: [] }],
        summary: 'Get payment details for an order, including gateway order reference',
        parameters: [{
          name: 'orderId',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }],
        responses: {
          '200': { description: 'Payment details' },
          '404': { description: 'Payment is not available yet' },
        },
      },
      '/payments/{orderId}/mock-complete': {
        post: {
          tags: ['Payments'],
          security: [{ TenantApiKey: [] }],
          summary: 'Complete a local mock payment (disabled in production)',
          parameters: [{
            name: 'orderId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          }],
          responses: {
            '200': { description: 'Mock payment captured and order confirmed' },
            '404': { description: 'Mock payment not found or mock mode is disabled' },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      TenantApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
    },
    schemas: {
      Health: {
        type: 'object',
        properties: { status: { type: 'string' }, service: { type: 'string' } },
      },
      Product: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          sku: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          priceCents: { type: 'integer', minimum: 0 },
          currency: { type: 'string', minLength: 3, maxLength: 3 },
          stock: { type: 'integer', minimum: 0 },
          version: { type: 'integer', minimum: 0 },
        },
      },
      CreateProduct: {
        type: 'object',
        required: ['sku', 'name', 'priceCents', 'stock'],
        properties: {
          sku: { type: 'string', maxLength: 128 },
          name: { type: 'string', maxLength: 255 },
          description: { type: 'string' },
          priceCents: { type: 'integer', minimum: 0 },
          currency: { type: 'string', pattern: '^[A-Z]{3}$', default: 'INR' },
          stock: { type: 'integer', minimum: 0 },
        },
      },
      SetStock: {
        type: 'object',
        required: ['stock'],
        properties: { stock: { type: 'integer', minimum: 0 } },
      },
      CreateOrder: {
        type: 'object',
        required: ['userId', 'items'],
        properties: {
          userId: { type: 'string', maxLength: 255 },
          customerEmail: { type: 'string', format: 'email', maxLength: 320 },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            items: {
              type: 'object',
              required: ['productId', 'quantity'],
              properties: {
                productId: { type: 'string', format: 'uuid' },
                quantity: { type: 'integer', minimum: 1, maximum: 1000000 },
              },
            },
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['PENDING', 'CONFIRMED', 'FAILED', 'EXPIRED'] },
          currency: { type: 'string' },
          subtotalCents: { type: 'integer' },
          totalCents: { type: 'integer' },
          expiresAt: { type: 'string', format: 'date-time' },
          items: { type: 'array', items: { type: 'object' } },
        },
      },
    },
  },
} as const;
