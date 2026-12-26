# FlashFlow — High-Throughput Distributed Flash-Sale Engine

FlashFlow is a production-grade distributed flash-sale inventory & order engine offering a **Dual-Mode Execution Architecture**:
- **Sync Reservation Saga** (`ORDER_ENGINE_MODE=sync`): strict immediate MongoDB intent + atomic Redis reservation + lease-fenced commit for immediate durable confirmation.
- **Async Redis-First Fast Path** (`ORDER_ENGINE_MODE=fast` or `X-Engine-Mode: fast`): single-RTT atomic Redis Lua (`EVALSHA`) + Redis Streams (`ff:events:fast-orders`) + batched MongoDB `bulkWrite` persistence (**15,377 RPS — 600,000 requests in 37.9s, p95 = 24.42 ms, 0.00% errors, 0 overselling**).

## Live Control Plane & Observability

![FlashFlow Control Plane — 300k Requests / 40k Unique Users / 36k Stock](docs/screenshots/dashboard-300k-live.png)

<details>
<summary><strong>More Screenshots — Login Gate, Jaeger Tracing &amp; Grafana Overview</strong></summary>

| Admin Sign-In Gate | Distributed Tracing (Jaeger) |
|---|---|
| ![FlashFlow Admin Login](docs/screenshots/dashboard-login.png) | ![Jaeger Traces](docs/screenshots/jaeger-traces.png) |

**Grafana Auto-Provisioned Overview (`:3005`)**

![Grafana Overview](docs/screenshots/grafana-overview.png)

</details>

## Before vs. After Benchmark Proof

Measured on the same workstation (AMD Ryzen 7 7840HS, Docker Compose, 200 VUs, 50,000 stock, zero overselling):

| Engine Mode | Topology | Requests | Duration | Sustained RPS | p95 Latency | Error Rate | Oversell | Durable MongoDB |
|---|---|---|---|---|---|---|---|---|
| **Sync Saga** (Before) | 1× `api-gateway` + Mongo write/order | 43,963 / 300k | 2m 00s | **362 req/s** | 655.55 ms | 0.78% | **0** | 100% immediate |
| **Async Fast-Path** (Windows `k6` → WSL2 proxy) | Nginx + 6× `api-gateway` + Redis Lua | 61,010 (25k stock) | 20.0 s | **2,804 req/s** | 90.68 ms | **0.00%** | **0** | 25,000 / 25,000 |
| **Async Fast-Path** (Dashboard `k6` · 40k unique users) | Nginx + 6× `api-gateway` + Redis Lua + `bulkWrite` | **300,000** (36k stock) | **26.8 s** | **11,541 req/s** | **28.63 ms** | **0.00%** | **0** | **36,000 / 36,000** |
| **Async Fast-Path** (In-Docker `k6` → Nginx) | Nginx + 6× `api-gateway` + Redis Lua + `bulkWrite` | **600,000** (50k stock) | **37.9 s** | **15,377 req/s** | **24.42 ms** | **0.00%** | **0** | **50,000 / 50,000** |

> **Honest Scope & Production Notes:** Benchmarks above ran on a single local workstation (AMD Ryzen 7 7840HS, single-node Redis `appendfsync everysec`, in-Docker `k6`). In production, cross-AZ latency, Redis Cluster/Sentinel quorum (`appendfsync always` if strict zero-loss on `202` acks is required), and MongoDB Replica Set sizing determine throughput. The local `dashboard` container receives `ACCESS_TOKEN_SECRET` solely so its bundled `k6` load generator can mint 40,000+ buyer JWTs without bcrypt CPU contention — **do not deploy `dashboard` with signing keys in production.** Destructive `Reset 0` (`POST /api/v1/orders/admin/reset`) is gated behind `ENABLE_DEMO_RESET=true` (disabled by default).

## Flagship Features Implemented

- **Dual-Mode Engine Switch (`sync` ↔ `fast`):** Toggle cluster-wide via `PUT /api/v1/system/engine-mode`, per-request via `X-Engine-Mode: fast|sync`, directly via `POST /api/v1/orders/fast`, or live from the Control Dashboard. Both modes share the exact same Redis inventory and idempotency keyspace (`initial = available + reserved + sold`).
- **Atomic Redis Lua Core & Zero-Oversell Accounting:** Single-RTT `EVALSHA` enforces idempotency, sale windows, per-user caps, waiting-room passes, atomic `available → sold` transitions, and `XADD` stream durability.
- **Batched MongoDB Persister (`Order.bulkWrite`):** Background `order-service` consumer group (`mongo-persisters`) drains `ff:events:fast-orders` in 500-order batches into MongoDB with idempotent upserts and zero stranded payments.
- **Flash Sale Scheduler & Rules:** `PUT/GET /api/v1/stock/products/:productId/sale` enforces `startsAt`, `endsAt`, `maxPerUser`, and `queueRequired` atomically across both Sync and Fast paths.
- **Ticketmaster-Style Virtual Waiting Room (FIFO Queue):** `POST /api/v1/queue/:productId/join`, `GET /api/v1/queue/:productId/status`, and admin `POST /api/v1/queue/:productId/admit` issue TTL-bounded checkout passes in strict FIFO order.
- **3-State Circuit Breaker (`closed` / `half_open` / `open`):** Protects `auth-service`, `order-service`, and `stock-service` calls in `api-gateway`, exported to Prometheus (`flashflow_circuit_breaker_state`) and `/api/v1/system/health`.
- **Horizontal Scaling via Nginx Load Balancer:** `nginx:alpine` (`:3000`) distributes traffic with `least_conn` and persistent upstream keepalive pools across 6 `api-gateway` replicas (configurable via `GATEWAY_REPLICAS`).
- **Full Observability Stack:** End-to-end `X-Request-Id` & W3C `traceparent` propagation with batched OTLP export to **Jaeger UI (`:16686`)**, **Prometheus (`:9090`)** auto-discovering all gateway replicas via DNS SD, and auto-provisioned **Grafana (`:3005`)**.
- **Locked-Down Obsidian Control Plane Dashboard (`:8080`):** Admin-gated live telemetry, Dual-Mode toggle, Circuit Breaker badges, server-side Flash Sale & Duplicate Storm simulators, Sale Rules & Waiting Room controls, Durable Reconciliation, and live Redis Streams feed.
- **Recoverable Sync Saga, Outbox & Security:** Lease-fenced recovery, MongoDB Transactional Outbox → Redis Streams (`ff:events:orders` + `ff:events:payments`), Redis AOF + MongoDB reconciliation, stateless JWT with bounded verified-token cache, zero `npm audit` vulnerabilities, and GitHub Actions CI + Trivy scanning.

## Request Paths

```text
Sync Saga Mode (strict immediate MongoDB commit):
client -> Nginx (:3000) -> api-gateway (6x) -> order-service (Mongo intent)
                                            -> stock-service (Redis reserve + confirm)
                                            -> MongoDB Outbox -> Redis Streams -> Async Payment Worker

Async Fast-Path Mode (15,377 RPS):
client -> Nginx (:3000) -> api-gateway (6x) -> Single Redis Lua EVALSHA (idempotency + rules + queue + stock + XADD)
                                            -> 202 Accepted (~10 ms median)
                                            -> order-service consumer group (500-item Order.bulkWrite -> MongoDB)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) and [CONSISTENCY_AND_RECOVERY.md](CONSISTENCY_AND_RECOVERY.md).

## Local Demo

Requirements: Docker Compose.

```bash
cp .env.example .env
# Change the sample secrets and bootstrap administrator password.
docker compose up --build -d --wait
```

### Live UIs

- **FlashFlow Control Dashboard:** http://localhost:8080
- **Jaeger Distributed Tracing UI:** http://localhost:16686
- **Grafana (auto-provisioned overview):** http://localhost:3005
- **Prometheus Targets & Metrics:** http://localhost:9090
- **API Gateway (via Nginx LB):** http://localhost:3000/api/v1

### Quick API Walkthrough

```bash
# 1. Login as bootstrap administrator & initialize product stock
ADMIN_TOKEN=$(curl -sS http://localhost:3000/api/v1/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"admin@flashflow.local","password":"change-this-admin-password"}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.accessToken')

curl -sS -X PUT http://localhost:3000/api/v1/stock/products/phone-1 \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"quantity":10}'

# 2. Optional: configure Flash Sale rules (maxPerUser + Waiting Room)
curl -sS -X PUT http://localhost:3000/api/v1/stock/products/phone-1/sale \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"maxPerUser":2,"startsAt":0,"endsAt":0,"queueRequired":false}'

# 3. Purchase in Sync Saga (default) or Async Fast-Path (X-Engine-Mode: fast)
curl -sS -X POST http://localhost:3000/api/v1/orders \
  -H "authorization: Bearer $USER_TOKEN" \
  -H 'content-type: application/json' \
  -H 'idempotency-key: demo-order-0001' \
  -H 'x-engine-mode: fast' \
  -d '{"productId":"phone-1","quantity":1}'
```

## Tests, Chaos Drills & 600k Benchmark

```bash
# Real-Redis inventory concurrency suite (10/10 tests)
cd stock-service && npm ci && npm test

# Live E2E + 5 Chaos Drills (Redis restart, Order restart, Reconciliation, Fast-Path + Rules + Queue)
node scripts/e2e-test.js
node scripts/chaos-test.js

# 600,000-request Async Fast-Path benchmark (in-Docker k6 -> Nginx, 15,000+ RPS)
docker run --rm --network flashflow-distributed-engine_flash-sale-net \
  -v "${PWD}/scripts:/scripts:ro" \
  -e BASE_URL=http://load-balancer/api/v1 \
  -e ADMIN_EMAIL=admin@flashflow.local \
  -e ADMIN_PASSWORD=<password> \
  -e ENGINE_MODE=fast -e BUYERS=20 -e STOCK=50000 -e VUS=200 -e ITERATIONS=600000 -e MAX_DURATION=2m \
  grafana/k6:latest run /scripts/stress-test.js
```

## Kubernetes

```bash
cp K8s/secrets.example.env K8s/secrets.env
# Replace every value.
kubectl apply -f K8s/namespace.yaml
kubectl -n flashflow-ns create secret generic flashflow-secrets \
  --from-env-file=K8s/secrets.env
kubectl apply -f K8s/
```

## Documentation

- [Architecture](ARCHITECTURE.md)
- [Consistency and recovery](CONSISTENCY_AND_RECOVERY.md)
- [Security review](SECURITY_REVIEW.md)
- [API reference](docs/06-API-Documentation.md)
- [Test report](TEST_REPORT.md)
- [Performance report](PERFORMANCE_REPORT.md)
- [Changelog](CHANGELOG.md)
