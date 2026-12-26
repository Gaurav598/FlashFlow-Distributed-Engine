# Performance report

Date: 2026-12-26  
Branch: `feat/reservation-saga-upgrade`

## Test environment

- **Host:** AMD Ryzen 7 7840HS (16 logical cores), 15.3 GB RAM, Windows 11 (`win32 10.0.26300`) + Docker Desktop
- **Topology:** Local single-node Docker Compose — 1 replica each of `api-gateway`, `auth-service`, `order-service`, `stock-service`, `dashboard`, `mongodb` (`mongo:7.0`), `redis` (`redis:8-alpine` AOF `appendfsync everysec`), `prometheus`, `grafana`
- **Admission limits:** `ADMISSION_GLOBAL_LIMIT=500/s`, `ADMISSION_USER_LIMIT=10/s`

## Benchmark 1 — Multi-user flash sale (`scripts/stress-test.js`)

Command:

```bash
k6 run -e ADMIN_EMAIL=admin@flashflow.local -e ADMIN_PASSWORD=<admin-pass> \
  -e BUYERS=20 -e STOCK=100 -e VUS=50 -e ITERATIONS=600 scripts/stress-test.js
```

| Metric | Measured Result |
|---|---|
| Virtual users / iterations | 50 VUs / 600 shared iterations (20 distinct buyer accounts) |
| Active purchase window | 2.3 s (4.4 s total including `setup()` & `teardown()`) |
| HTTP requests / throughput | 643 total requests — **147.2 req/s** overall (~260 req/s during active purchase wave) |
| Latency (`avg` / `p50` / `p90` / `p95` / `max`) | 181.15 ms / 169.91 ms / 301.24 ms / **391.76 ms** / 1.06 s |
| `orders_confirmed` | **100** |
| `orders_rejected` (`409` sold out) | **332** |
| `orders_rate_limited` (`429` admission) | **166** |
| `orders_pending` (`202` settled asynchronously) | **2** |
| `orders_unexpected` | **0** |
| `http_req_failed` | **0.00%** (0 / 643) |
| Final Redis inventory | `initial: 100, available: 0, reserved: 0, sold: 100` (**Zero overselling**) |

## Benchmark 2 — Redis Lua concurrency (`stock-service/test/inventory.concurrency.test.js`)

- **100 concurrent buyers for 10 units:** 10 sold, 0 oversell, 46.6 ms
- **1,000 concurrent buyers for 100 units:** 100 sold, 0 oversell, 39.1 ms
- **50 simultaneous confirm vs cancel races:** 100% consistent single winner, 46.7 ms

## Chaos & recovery measurements (`scripts/chaos-test.js`)

| Drill | Recovery Time | Outcome |
|---|---|---|
| Trace propagation + Outbox -> Redis Streams -> Async Payment Capture | < 1 s | Passed (`paymentStatus: captured`, `pay_*` reference, events in `ff:events:orders`) |
| Redis container restart with AOF (`appendfsync everysec`) | **1,477 ms** | Passed (`initial: 10, available: 7, reserved: 0, sold: 3` intact) |
| Order Service container restart & recovery | **917 ms** | Passed (post-restart order confirmed + payment captured) |
| Missing Redis inventory key -> fail-closed -> Admin Reconciliation | Immediate | Passed (`404` / `409 PRODUCT_NOT_FOUND` -> reconciled `available: 5, sold: 5` -> resumed orders) |

## Boundaries & honest limits

- These numbers are from a single developer workstation running single-instance MongoDB and Redis containers, not a multi-node production cluster.
- Strict global first-come-first-served queue ordering and unlimited horizontal scaling remain unclaimed; production throughput scales with replica counts, MongoDB/Redis HA sizing, and configured admission limits.
