# Changelog

## Unreleased — reservation engine upgrade

### Inventory correctness

- Replaced the hardcoded single-item decrement/rollback path with per-product atomic Lua reservations.
- Added reservation IDs, user-scoped idempotency, TTL expiry, commit, release, terminal-state retention, and exact counter accounting.
- Added fencing deadlines to reject inventory mutations from expired order workers.
- Added Redis-backed global/per-user admission control.
- Added a fail-closed, administrator-only missing-inventory reconciliation operation.

### Order durability

- Persisted MongoDB order intents before inventory reservation.
- Added unique `(userId, idempotencyKey)` and reservation indexes.
- Added pending/reserved/confirmed/rejected/cancel-pending/cancelled states and order status/list/cancel APIs.
- Added bounded-backoff recovery with atomic leases, unique lease tokens, stale-worker protection, and idempotent stock retries.
- Added durable reconciliation aggregation for confirmed product quantities.

### Security

- Added JWT issuer/audience/role checks and administrator bootstrap.
- Removed fallback user identities and stripped forged identity/service headers.
- Added distinct gateway/order credentials with route-level service authorization.
- Protected inventory administration, limited request bodies/quantities, bounded upstream timeouts, and safe errors.
- Removed direct internal service ingress and hardcoded Kubernetes credentials.

### Infrastructure and documentation

- Kept only the gateway published in Compose; enabled Redis AOF and health-gated startup.
- Added container non-root users, graceful shutdown, probes, resource limits, persistent Redis storage, and NetworkPolicies.
- Replaced unsupported scalability/fairness/benchmark claims with implementation-specific architecture, consistency, security, API, test, and performance documentation.
- Added real-Redis deterministic concurrency tests.

### Integration review fixes

- Guarded the stock expiry sweeper against spinning forever when due reservations reference a missing inventory key (track `removed` count, prevent overlapping ticks, cap batches per tick).
- Prevented `order-saga.service.js` from overwriting `cancel_pending` back to `reserved` when cancellation races an in-flight lease, and added a defensive check on reservation state plus retry handling when an already-`reserved` order sees `PRODUCT_NOT_FOUND` after Redis loss.
- Mapped `STALE_LEASE` (`409`) and `INVALID_QUANTITY` (`400`) properly in `stock-service` `/reservations` (preventing stale-lease responses from being returned as HTTP `200`).
- Fixed `order-service` `cancelOrder` to return `409` when a racing commit confirms the order and `200` when the order is already rejected.
- Forwarded `Retry-After` from `stock-service` admission control through `api-gateway` on `429`, hardened case-insensitive `Bearer` parsing, trimmed multi-origin `CORS_ORIGIN`, validated reconciliation totals, and switched `api-gateway` to native `fetch`.
- Added constant-time dummy bcrypt verification on unknown-email login, enforced bcrypt's 72-byte max password length, and ensured `User.init()` runs before admin bootstrap.
- Switched `order-service` unique `reservationId` and `(userId, idempotencyKey)` indexes to partial unique indexes (`$type: "string"`) so upgrades against pre-existing MongoDB data do not crash on legacy documents; replaced deprecated Mongoose `{ new: true }` with `{ returnDocument: "after" }`.
- Upgraded Docker base images to `node:24-alpine` and `redis:8-alpine` (keeping `mongo:7.0` for data-volume compatibility), removed unused `cors`/`node-fetch`/`cookie-parser` dependencies, upgraded `express` (`5.3.0`), `mongoose` (`9.13.6`), `dotenv` (`18.0.10`), `ioredis` (`5.11.1`), and patched all transitive lockfile advisories to 0 vulnerabilities.
- Replaced deprecated `kubernetes.io/ingress.class` annotation with `spec.ingressClassName: nginx`, and added explicit `runAsUser: 999` / `runAsGroup: 999` to `K8s/mongodb.yaml` and `K8s/redis.yaml` so `runAsNonRoot: true` works cleanly.
- Updated `scripts/e2e-test.js` and `scripts/stress-test.js` to accept HTTP `200` on already-confirmed duplicate requests and to retry `429` admission responses honoring `Retry-After` in E2E.

### Flagship observability, async outbox, dashboard & CI/CD

- Added end-to-end `X-Request-Id` and W3C `traceparent` propagation, structured JSON request logs, optional OTLP/HTTP span export, and Prometheus `/metrics` (`prom-client`) across all four services.
- Added MongoDB Transactional Outbox (`OutboxEvent`), Redis Streams publisher (`ff:events:orders`), and an async `XREADGROUP` payment capture consumer (`paymentStatus`: `pending` -> `captured`/`failed`, `paymentReference`, `payment.captured` stream events, plus admin `GET /api/v1/orders/events/stream`).
- Built the zero-dependency live Control Plane Dashboard (`dashboard/`, port `8080`) with cluster health, live Prometheus KPI counters, inventory inspector/initializer, multi-buyer Flash Sale & Duplicate Storm simulators, durable MongoDB reconciliation panel, and live Redis Streams event feed.
- Provisioned Prometheus (`:9090`) and Grafana (`:3005`) with a pre-built FlashFlow overview dashboard in `docker-compose.yml` and added Prometheus scrape annotations + Redis Streams network policy in `K8s/`.
- Added GitHub Actions CI/CD (`.github/workflows/ci.yml`) running syntax checks, production `npm audit`, real-Redis concurrency tests, Docker Compose E2E + chaos drills (`scripts/chaos-test.js`), and Trivy container image scanning.
- Upgraded `scripts/stress-test.js` to multi-buyer mode (`BUYERS=20`) with run-unique idempotency keys and recorded live benchmark & chaos recovery numbers in `PERFORMANCE_REPORT.md` and `TEST_REPORT.md`.

### Flagship 15k+ RPS Dual-Mode Engine, Virtual Waiting Room, Sale Rules, Circuit Breakers & Jaeger

- **Dual-Mode Execution Engine (`sync` ↔ `fast`):** Added single-RTT atomic Redis Lua (`EVALSHA`) Fast Path in `api-gateway` (`POST /api/v1/orders` with `X-Engine-Mode: fast` or global toggle `PUT /api/v1/system/engine-mode`, plus `POST /api/v1/orders/fast`) writing confirmed orders onto `ff:events:fast-orders` and returning `202 Accepted` in ~10 ms median.
- **Batched MongoDB Persister (`Order.bulkWrite`):** Added `mongo-persisters` Redis Streams consumer group in `order-service` draining `ff:events:fast-orders` in 500-item batches with idempotent `$setOnInsert` upserts and zero stranded payments.
- **Horizontal Scaling & Hot-Path Tuning:** Added Nginx reverse proxy (`nginx/nginx.conf`, `:3000`, `least_conn`, `keepalive 512`) fronting 6 `api-gateway` replicas (`GATEWAY_REPLICAS=6`), bounded verified-JWT cache, BSON-spec zero-syscall ObjectId generator, and 5xx-only structured request logging (`LOG_REQUESTS=error`). Verified **15,377 RPS (600,000 requests in 37.9s, p95 = 24.42 ms, 0.00% errors, 0 overselling, 50,000/50,000 durable in MongoDB)**.
- **Flash Sale Scheduler & Virtual Waiting Room:** Added `PUT/GET /api/v1/stock/products/:productId/sale` (`startsAt`, `endsAt`, `maxPerUser`, `queueRequired`) enforced atomically in both Sync and Fast paths, plus Ticketmaster-style FIFO queue endpoints (`/api/v1/queue/:productId/{join,status,admit}`).
- **3-State Circuit Breakers & Jaeger Tracing UI:** Wrapped downstream `auth`/`order`/`stock` calls in `api-gateway` circuit breakers (`closed`/`half_open`/`open`, Prometheus gauge `flashflow_circuit_breaker_state`), added `jaegertracing/all-in-one:1.60` (`:16686`, OTLP HTTP `:4318`) with W3C head-based sampled batched span export, and configured Prometheus DNS SD to scrape all gateway replicas.
- **Control Plane Dashboard Upgrades:** Added Dual-Mode toggle, Circuit Breaker health badges, Jaeger `:16686` link, Flash Sale Rules & Virtual Waiting Room admin panel, Fast-Path simulator mode (up to 25k buyers / timed waves), and strict input validation.

### Native k6 40k-User Dashboard Engine, Reset Guard, Live Screenshots & 8/8 Green CI

- **Bundled Native `k6` Simulator (`dashboard/Dockerfile`, `dashboard/sim-k6.js`):** Replaced Node `fetch()` loop with native multi-core `k6` directly inside the Dashboard container, minting 40,000+ unique HS256 buyer JWTs in ~230 ms (documented as demo-only load gen) and driving **11,541 RPS** (`300,000` requests, `36,000` stock, `0` errors, `0` oversell, `36,000/36,000` MongoDB durable).
- **Clean Dashboard Redesign & Instant `Reset 0`:** Replaced manual Inventory Calculator with real-time **Live Race Monitor** (hero RPS, request progress bar, live Redis stock drain bar), moved pro controls into a collapsed **Advanced Admin Tools** drawer, and added **`Reset 0`** (`POST /api/v1/orders/admin/reset`, 37 ms collection drop + index recreate + `FLUSHDB ASYNC`).
- **Production Safety Guard (`ENABLE_DEMO_RESET`):** Gated destructive reset strictly behind `ENABLE_DEMO_RESET=true` (defaults to `false` in `.env.example` and `docker-compose.yml`).
- **Live Screenshots in `README.md`:** Captured and embedded crisp `dashboard-300k-live.png`, `dashboard-login.png`, `jaeger-traces.png`, and `grafana-overview.png` under `docs/screenshots/`.
- **Supply-Chain & Container Security Hardening (8/8 CI Green):** Replaced broken `aquasecurity/trivy-action@0.28.0` with official **`aquasec/trivy:0.77.0`** container image + failure CVE annotations in `.github/workflows/ci.yml`; hardened all 5 `node:24-alpine` Dockerfiles (`apk upgrade --no-cache` + stripped `npm`/`corepack`/`yarn`); moved Dashboard `k6` stage to patched `grafana/k6:master` (`golang.org/x/net v0.65.0`). Verified 5/5 Trivy scans passing with **0 CRITICAL / 0 HIGH** on GitHub Actions run `51924909442`.
