# API Reference

Base URL: `http://localhost:3000/api/v1` (via Nginx load balancer fronting 6× `api-gateway` replicas). JSON request bodies are capped at 16 KiB.

Standard response envelope:

```json
{ "statusCode": 200, "data": {}, "message": "...", "success": true }
```

## Authentication

### `POST /auth/register`
Body: `email`, `username`, `password` (min 10 chars, max 72 bytes). Always assigns role `user`.

### `POST /auth/login`
Body: `email`, `password`. Returns HS256 JWT in `data.accessToken` and HTTP-only cookie. Pass `Authorization: Bearer <token>`.

## System & Engine Control

### `GET /system/health` — public
Returns gateway + downstream service readiness latency, **3-state circuit breaker snapshots** (`closed` / `half_open` / `open`), and active `engineMode` (`sync` | `fast`).

### `GET /system/admin-check` — admin
Zero-DB stateless JWT + `role === "admin"` check used by the Control Plane Dashboard.

### `GET /system/engine-mode` · `PUT /system/engine-mode` — admin
Reads or toggles cluster-wide default execution engine (`{ "mode": "fast" }` or `{ "mode": "sync" }`).

## Inventory & Flash Sale Scheduler

### `PUT /stock/products/:productId` — admin
Creates/updates total inventory (`{ "quantity": 100 }`). Cannot drop below `reserved + sold`.

### `GET /stock/products/:productId` — authenticated
Returns `initial`, `available`, `reserved`, and `sold` counters.

### `POST /stock/products/:productId/reconcile` — admin
Rebuilds a *missing* Redis inventory key after data loss (`{ "totalQuantity": 100 }`). Gateway pulls authoritative sold count from MongoDB. Returns `409 INVENTORY_EXISTS` if the key already exists.

### `PUT /stock/products/:productId/sale` (admin) · `GET /stock/products/:productId/sale` (authenticated)
Configures or inspects Flash Sale rules enforced atomically across both Sync and Fast paths:

```json
{ "startsAt": 0, "endsAt": 0, "maxPerUser": 2, "queueRequired": false }
```

## Virtual Waiting Room (FIFO Queue)

### `POST /queue/:productId/join` — authenticated
Enqueues the buyer in strict FIFO order (`ZADD NX`) or returns existing `admitted` pass status.

### `GET /queue/:productId/status` — authenticated
Returns `status` (`not_joined` | `waiting` | `admitted`), FIFO `position`, `queueSize`, `ttlMs`, and `estimatedWaitSec`.

### `POST /queue/:productId/admit` — admin
Admits the next N waiting buyers with temporary checkout passes:

```json
{ "count": 50, "passTtlSeconds": 120 }
```

## Orders (Dual-Mode: Sync Saga & Async Fast-Path)

### `POST /orders` — authenticated
Required header: `Idempotency-Key` (8–128 safe characters). Optional header: `X-Engine-Mode: fast|sync` (overrides cluster default).

Body:

```json
{ "productId": "phone-1", "quantity": 1 }
```

Responses:
- `200`: idempotent duplicate retry returning the existing order.
- `201`: Sync Saga order reached `confirmed` durably in MongoDB.
- `202`: Async Fast-Path atomic Redis commit (`mode: "fast"`, persisted via `Order.bulkWrite`) or recoverable Sync Saga state.
- `409`: terminal rejection (`OUT_OF_STOCK`, `PRODUCT_NOT_FOUND`, `SALE_NOT_STARTED`, `SALE_ENDED`, `USER_LIMIT_EXCEEDED`, `IDEMPOTENCY_CONFLICT`).
- `429`: `QUEUE_REQUIRED` (missing waiting-room pass) or admission limit reached (honor `Retry-After`).
- `503`: dependency unavailable or circuit breaker open.

Aliases: `POST /orders/create` (compatibility), `POST /orders/fast` (forces Fast-Path).

### `GET /orders/:orderId` · `GET /orders` — authenticated owner
Fetch authoritative order state (cross-user returns `404`) or up to 100 recent orders.

### `POST /orders/:orderId/cancel` — authenticated owner
Cancels pre-commit Sync Saga holds (`200`/`202`). Returns `409` if commit already won.

## Admin Streams & Demo Reset

### `GET /orders/events/stream` — admin
Returns MongoDB durable counts, Redis Stream lengths (`ff:events:orders`, `ff:events:payments`, `ff:events:fast-orders`), outbox state, and recent events.

### `GET /orders/reconciliation/:productId` — admin
Returns durable MongoDB confirmed quantity grouped by status.

### `POST /orders/admin/reset` — admin (`ENABLE_DEMO_RESET=true` only)
Drops orders/outbox collections, recreates unique indexes, and flushes Redis (`FLUSHDB ASYNC`). Returns `403` whenever `ENABLE_DEMO_RESET !== "true"`.
