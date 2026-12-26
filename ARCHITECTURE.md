# Architecture

## Components and trust boundaries

```mermaid
flowchart LR
  C[Client / k6] -->|HTTP / JWT| LB["Nginx LB (:3000, least_conn)"]
  LB -->|keepalive 512| G["api-gateway (6x replicas)"]
  G -->|Fast Path: EVALSHA| R[(Redis 8 AOF)]
  G -->|Circuit Breaker + Gateway Secret| A[auth-service]
  G -->|Circuit Breaker + Verified User| O[order-service]
  G -->|Circuit Breaker + Gateway Secret| S[stock-service]
  O -->|Order Secret + Fenced Lease| S
  O -->|bulkWrite / Saga / Outbox| OM[(MongoDB order_db)]
  O -->|XREADGROUP / XADD| R
  A --> AM[(MongoDB auth_db)]
  S --> R
  G -.->|OTLP HTTP 5% sampled| J["Jaeger (:16686)"]
  P["Prometheus (:9090, DNS SD)"] -.->|scrape /metrics| G
  P -.->|scrape /metrics| A
  P -.->|scrape /metrics| O
  P -.->|scrape /metrics| S
  GR["Grafana (:3005)"] -.-> P
  D["Control Plane Dashboard (:8080)"] --> LB
```

Only the Nginx load balancer (`:3000`), Control Plane Dashboard (`:8080`), Prometheus (`:9090`), Grafana (`:3005`), and Jaeger (`:16686`) are published locally. MongoDB, Redis, and internal services stay on the private Docker / Kubernetes network.

The API Gateway strips caller-supplied `x-user-*` and `x-service-*` headers, verifies JWT signature, algorithm (`HS256`), issuer, audience, and expiry (with a bounded 65,536-entry verified-token cache for high-RPS throughput), and injects trusted identity headers. Separate 32+ character credentials protect gateway-to-service and order-to-stock calls.

## Dual-mode execution engine

FlashFlow supports switching live between two engines sharing the exact same Redis keyspace (`ff:inventory:<productId>`, `ff:reservation:<orderId>`, `ff:idempotency:<userId>:<key>`):

| Mode | Trigger | Hot Path | Throughput (Local Verified) | Durability |
|---|---|---|---|---|
| **Sync Reservation Saga** | `ORDER_ENGINE_MODE=sync` / `X-Engine-Mode: sync` | MongoDB intent → Redis `RESERVE` → Redis `COMMIT` → MongoDB confirm | **362 RPS** (1× gateway) | 100% MongoDB-durable before HTTP `201` |
| **Async Fast-Path** | `ORDER_ENGINE_MODE=fast` / `X-Engine-Mode: fast` / `POST /orders/fast` | Single-RTT Redis Lua `EVALSHA` (idempotency + sale rules + queue pass + decrement + `XADD ff:events:fast-orders`) | **11,541 RPS** (40k unique users) · **15,377 RPS** (600k burst) | Redis AOF immediately (`202 Accepted`); MongoDB `Order.bulkWrite` batches (500/tick, ~100 ms) |

## Data ownership

| Owner | Durable / operational data |
|---|---|
| `auth-service` | Users, bcrypt password hashes, roles in `auth_db` |
| `order-service` | Order intents, idempotency keys, reservation IDs, saga states, payment statuses, transactional outbox in `order_db`, plus `mongo-persisters` and `payment-processors` Redis Stream consumer groups |
| `stock-service` | Live per-product inventory hashes, reservations, expiry schedule, admission counters in Redis |
| `api-gateway` | Direct `EVALSHA` Fast-Path execution, Flash Sale rules (`ff:sale:<productId>`), Virtual Waiting Room (`ff:queue:<productId>`), and 3-state circuit breakers |

## Inventory state machine

```mermaid
stateDiagram-v2
  [*] --> RESERVED: Sync Saga atomic reserve
  [*] --> COMMITTED: Fast-Path single-RTT EVALSHA
  RESERVED --> COMMITTED: confirm before expiry
  RESERVED --> RELEASED: cancel
  RESERVED --> EXPIRED: deadline / sweeper
  COMMITTED --> COMMITTED: idempotent confirm / duplicate
  RELEASED --> RELEASED: idempotent release
  EXPIRED --> EXPIRED: idempotent release / expiry
```

Per product invariant enforced atomically inside Redis Lua:

```text
initial = available + reserved + sold
available >= 0, reserved >= 0, sold >= 0
```

## Flagship resilience & flash-sale controls

- **Flash Sale Scheduler & Rules (`ff:sale:<productId>`):** Enforces `startsAt`, `endsAt`, `maxPerUser`, and `queueRequired` atomically inside both Sync Saga `RESERVE_SCRIPT` and Fast-Path `FAST_ORDER_LUA`.
- **Virtual Waiting Room (FIFO Queue):** Sorted set `ff:queue:<productId>` + TTL-bounded checkout passes (`ff:queue:pass:<productId>:<userId>`) via `/api/v1/queue/:productId/{join,status,admit}`.
- **3-State Circuit Breakers:** Wraps downstream `auth`, `order`, and `stock` calls in `api-gateway` (`closed` → `open` → `half_open`), exposed on `/api/v1/system/health` and Prometheus (`flashflow_circuit_breaker_state`).
- **Transactional Outbox & Separated Redis Streams:**
  - `ff:events:orders` — Sync Saga outbox events (`order.confirmed`, `order.rejected`, `order.cancelled`), consumed by `payment-processors` group.
  - `ff:events:fast-orders` — Fast-Path commits, consumed by `mongo-persisters` group using idempotent `Order.bulkWrite(..., { ordered: false })`.
  - `ff:events:payments` — Payment capture events (`payment.captured`, `payment.failed`) for live Dashboard telemetry.
- **Observability:** End-to-end `X-Request-Id` / W3C `traceparent` propagation, head-based sampled batched OTLP span export (`OTEL_SAMPLE_RATE=0.05`, always capturing `5xx`), 5xx-only structured request logs (`LOG_REQUESTS=error`), Prometheus DNS SD auto-scraping all 6 gateway replicas, Grafana overview dashboard, and Jaeger UI.
- **Control Plane Dashboard (`:8080`):** Admin-gated UI with bundled native `k6` binary for 40,000-user / 300k–600k-request live simulations, Dual-Mode toggle, Circuit Breaker indicators, Live Race Monitor, Sale Rules & Waiting Room controls, Redis Reconciliation, and `ENABLE_DEMO_RESET`-gated `Reset 0`.

## Deliberate omissions

- **No Kafka:** Redis Streams (`ff:events:orders`, `ff:events:fast-orders`, `ff:events:payments`) + MongoDB Transactional Outbox cover current durability and throughput (`15,377 RPS`) without adding an extra broker cluster.
- **Single-node local databases:** Compose uses single MongoDB and Redis instances; production HA requires Redis Cluster/Sentinel and MongoDB Replica Sets.
