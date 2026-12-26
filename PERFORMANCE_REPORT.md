# Performance Report

Date: 2026-12-26  
Branch: `feat/reservation-saga-upgrade`

## Test Environment

- **Host:** AMD Ryzen 7 7840HS (16 logical cores), 15.3 GB RAM, Windows 11 + Docker Desktop
- **Topology:** Docker Compose — Nginx (`load-balancer:80` → host `:3000`, `least_conn`, `keepalive 512`), **6× `api-gateway`** (`node:24-alpine`), `auth-service`, `order-service` (with 500-item `Order.bulkWrite` fast-order consumer group), `stock-service`, `dashboard`, `mongodb` (`mongo:7.0`), `redis` (`redis:8-alpine`, AOF `appendfsync everysec`), `jaeger` (`1.60`, OTLP `OTEL_SAMPLE_RATE=0.05`), `prometheus`, `grafana`
- **Logging / Admission:** `LOG_REQUESTS=error` (5xx only), `ADMISSION_ENABLED=false`

## Before vs. After Summary

| Benchmark | Mode & Topology | Requests | Stock | Duration | Sustained RPS | p50 / p95 / max Latency | Failed | Oversell | MongoDB Durable |
|---|---|---|---|---|---|---|---|---|---|
| **Baseline Sync Saga** | `sync`, 1× `api-gateway` | 43,963 | 50,000 | 2m 00s | **362.4 req/s** | 514 ms / 655.55 ms / 3.43 s | 0.78% | **0** | 43,963 |
| **Fast-Path (Windows Host k6)** | `fast`, Nginx + 6× `api-gateway` (via WSL2 proxy) | 61,053 | 25,000 | 20.0 s | **2,804.1 req/s** | 42.61 ms / 90.68 ms / 716 ms | **0.00%** | **0** | 25,000 / 25,000 |
| **Fast-Path 200k (In-Docker k6)** | `fast`, Nginx + 6× `api-gateway` | 200,043 | 25,000 | 13.7 s | **13,514.6 req/s** | 10.82 ms / 28.01 ms / 113.7 ms | **0.00%** | **0** | 25,000 / 25,000 |
| **Dashboard 300k · 40k Unique Users** | `fast`, bundled `k6` in Dashboard → Nginx + 6× `api-gateway` | **300,000** (40k unique JWTs) | **36,000** | **26.8 s** | **11,541.1 req/s** | **15.64 ms / 28.63 ms / 322.8 ms** | **0.00%** | **0** | **36,000 / 36,000** |
| **Fast-Path 600k Showcase (In-Docker k6)** | `fast`, Nginx + 6× `api-gateway` + `bulkWrite` | **600,043** | **50,000** | **37.9 s** | **15,377.2 req/s** | **10.24 ms / 24.42 ms / 130.5 ms** | **0.00%** | **0** | **50,000 / 50,000** |

## Official 600,000-Request Fast-Path Showcase

Command:

```bash
docker run --rm --network flashflow-distributed-engine_flash-sale-net \
  -v "${PWD}/scripts:/scripts:ro" \
  -e BASE_URL=http://load-balancer/api/v1 \
  -e ADMIN_EMAIL=admin@flashflow.local \
  -e ADMIN_PASSWORD=<admin-pass> \
  -e ENGINE_MODE=fast -e BUYERS=20 -e STOCK=50000 -e VUS=200 -e ITERATIONS=600000 -e MAX_DURATION=2m \
  grafana/k6:latest run /scripts/stress-test.js
```

| Metric | Measured Result |
|---|---|
| Virtual users / iterations | 200 VUs / 600,000 shared iterations (20 distinct buyer accounts) |
| Active execution time | **37.9 s** (39.0 s total including `setup()` & `teardown()`) |
| HTTP requests / throughput | 600,043 total requests — **15,377.18 req/s** (**42.4× faster** than Sync Saga) |
| Latency (`avg` / `p50` / `p90` / `p95` / `max`) | 11.85 ms / 10.24 ms / 19.39 ms / **24.42 ms** / 130.51 ms |
| `orders_confirmed` (`202` fast commit) | **50,000** |
| `orders_rejected` (`409` sold out) | **550,000** |
| `orders_unexpected` | **0** |
| `http_req_failed` | **0.00%** (0 / 600,043) |
| Final Redis inventory | `initial: 50000, available: 0, reserved: 0, sold: 50000` (**Zero overselling**) |
| Post-run MongoDB reconciliation | `confirmedSoldQuantity: 50000` (`50,000` durable orders persisted via `bulkWrite`, `paymentsPending: 0`) |

## Redis Lua Concurrency (`stock-service/test/inventory.concurrency.test.js`)

- **100 concurrent buyers for 10 units:** 10 sold, 0 oversell
- **1,000 concurrent buyers for 100 units:** 100 sold, 0 oversell
- **50 simultaneous confirm vs cancel races:** 100% consistent single winner

## Chaos & Recovery Measurements (`scripts/chaos-test.js`)

| Drill | Recovery Time | Outcome |
|---|---|---|
| Trace propagation + Outbox → Redis Streams → Async Payment Capture | < 1 s | Passed (`paymentStatus: captured`, `pay_*` reference) |
| Redis container restart with AOF (`appendfsync everysec`) | **3,602 ms** | Passed (`initial: 10, available: 7, reserved: 0, sold: 3` intact) |
| Order Service container restart & recovery | **4,340 ms** | Passed (post-restart order confirmed + payment captured) |
| Missing Redis inventory key → fail-closed → Admin Reconciliation | Immediate | Passed (`404` / `409 PRODUCT_NOT_FOUND` → reconciled `available: 5, sold: 5`) |
| Fast-Path + `bulkWrite` + Sale Rules (`maxPerUser`) + Waiting Room (`join` → `admit`) + Circuit Breakers | < 1 s | Passed (`429 QUEUE_REQUIRED` → `202` → MongoDB persisted → `409 USER_LIMIT_EXCEEDED`, CB `closed`) |

## Honest Boundaries

- Numbers above were measured on a single local developer workstation running single-instance Redis (`appendfsync everysec`) and MongoDB containers; a multi-node production deployment must size Redis Cluster / Sentinel and MongoDB Replica Sets appropriately.
- In Fast-Path mode, `202 Accepted` commits atomically to Redis AOF immediately while MongoDB durability follows asynchronously (~100 ms `bulkWrite` batches). Use `ORDER_ENGINE_MODE=sync` when strict synchronous MongoDB persistence before HTTP response is required.
