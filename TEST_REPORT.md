# Test Report

Date: 2026-12-26  
Branch: `feat/reservation-saga-upgrade` (latest verified CI commit: `fc20f24`)

## Automated GitHub Actions CI — 8/8 Checks Passing

Run: [`51924909442`](https://github.com/Gaurav598/FlashFlow-Distributed-Engine/actions/runs/51924909442) (`status: completed`, `conclusion: success`)

| CI Job | Scope | Result |
|---|---|---|
| Syntax Check & Dependency Audit | `node --check` across all JS files + production `npm audit --omit=dev --audit-level=high` (4 services) | **PASS** (0 vulnerabilities) |
| Real-Redis Inventory Concurrency Suite | `stock-service` `npm test` against real `redis-server` (100/10, 1,000/100, multi-SKU, duplicate idempotency/conflict, expiry, confirm/cancel race, fencing) | **PASS** (10/10) |
| Docker Compose E2E & Chaos Drills | Full Compose stack (`load-balancer`, 2× `api-gateway`, `auth`/`stock`/`order`, `mongodb`, `redis`, `jaeger`, `dashboard`) + `e2e-test.js` + 5-drill `chaos-test.js` + Dashboard `401`/`200` auth gate + Prometheus `/metrics` + Jaeger `/api/services` | **PASS** |
| Trivy Container Vulnerability Scan (`api-gateway`) | Official `aquasec/trivy:0.77.0` (`CRITICAL,HIGH`, `--ignore-unfixed`, `--exit-code 1`) | **PASS** (0 HIGH/CRITICAL) |
| Trivy Container Vulnerability Scan (`auth-service`) | Hardened `node:24-alpine` (`apk upgrade` + stripped `npm`/`corepack`/`yarn`) | **PASS** (0 HIGH/CRITICAL) |
| Trivy Container Vulnerability Scan (`order-service`) | Hardened `node:24-alpine` (`apk upgrade` + stripped `npm`/`corepack`/`yarn`) | **PASS** (0 HIGH/CRITICAL) |
| Trivy Container Vulnerability Scan (`stock-service`) | Hardened `node:24-alpine` (`apk upgrade` + stripped `npm`/`corepack`/`yarn`) | **PASS** (0 HIGH/CRITICAL) |
| Trivy Container Vulnerability Scan (`dashboard`) | Hardened `node:24-alpine` + patched `grafana/k6:master` (`golang.org/x/net v0.65.0`) | **PASS** (0 HIGH/CRITICAL) |

## Local Live Verification & Benchmarks

| Check / Benchmark | Measured Result |
|---|---|
| `node --check` across 71 JS files | **PASS** (71/71) |
| `npm audit --omit=dev` (all 4 services) | **PASS** (0 vulnerabilities) |
| `stock-service` real-Redis concurrency suite | **PASS** (10/10) |
| `scripts/e2e-test.js` (via Nginx `:3000`) | **PASS** (`initial: 2, available: 0, reserved: 0, sold: 2`, 10 duplicates → 1 order) |
| `scripts/chaos-test.js` (5 drills via Nginx `:3000`) | **PASS** (Trace + Outbox + Async Payment, Redis AOF restart, Order restart, Missing-key Reconciliation, Fast-Path + `bulkWrite` + Sale Rules + Waiting Room + Circuit Breakers) |
| `Reset 0` (`POST /dashboard/reset`, `ENABLE_DEMO_RESET=true`) | **PASS** (`37 ms` collection drop + index recreate + `FLUSHDB ASYNC`, verified `0/0/0/0`) |
| Windows Host `k6` Fast-Path (`VUS=150`, `STOCK=25000`, `20s`) | **2,804 req/s**, `p95=90.68 ms`, `0.00%` failed, `25,000/25,000` sold, **0 oversell** |
| **Dashboard Native `k6` (`300k` req · `40k` unique users · `36k` stock)** | **11,541.1 req/s**, `26.8 s`, `p50=15.64 ms`, `p95=28.63 ms`, `0` unexpected, `36,000/36,000` durable in MongoDB, `paymentsPending: 0`, **0 oversell** |
| **In-Docker `k6` 600k Showcase (`600k` req · `50k` stock · `VUS=200`)** | **15,377.2 req/s**, `37.9 s`, `p50=10.24 ms`, `p95=24.42 ms`, `0.00%` failed, `50,000/50,000` durable in MongoDB, **0 oversell** |
| Observability checks (`:9090`, `:16686`, `:3005`, `:8080`) | Prometheus 9/9 targets UP (incl. all 6 `api-gateway` replicas via DNS SD), Jaeger 4 services traced, Grafana live, Dashboard auth-gated (`401`/`200`) |

## Not Executed Here

- Live Kubernetes cluster manifest apply/rollout and NetworkPolicy enforcement.
- Multi-node MongoDB Replica Set / Redis Cluster HA failover tests.
