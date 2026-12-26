# Test Report

Date: 2026-12-26  
Branch: `feat/reservation-saga-upgrade`  

## Executed in This Environment

| Command / Check | Scope | Result |
|---|---|---|
| `node --check` across 71 JS files (`api-gateway`, `auth-service`, `order-service`, `stock-service`, `test`, `dashboard`, `scripts`) | Static syntax verification | Passed (71/71) |
| `npm audit --omit=dev` across all 4 services | Production dependency security audit (`express@5.3.0`, `mongoose@9.13.6`, `dotenv@18.0.10`, `ioredis@5.11.1`, `prom-client@15.1.3`, `bcrypt@6.0.0`, `jsonwebtoken@9.0.3`, native `fetch`) | Passed (**0 vulnerabilities** in all 4 services) |
| `docker compose up --build -d --wait` | Full 16-container Compose stack (`nginx:alpine`, 6× `api-gateway`, `auth-service`, `stock-service`, `order-service`, `dashboard`, `mongodb:7.0`, `redis:8-alpine`, `jaeger:1.60`, `prometheus`, `grafana`) | Passed (all containers healthy) |
| `stock-service` `npm test` (real `redis-server` in `node:24-alpine`) | 100/10, 1,000/100, multi-SKU, duplicate idempotency & conflict, invalid qty, expiry, confirm/cancel race, repeated confirm, repeated release, expired-lease fencing | Passed (10/10) |
| `node scripts/e2e-test.js` (via Nginx `:3000`) | Admin login, registration, forged header `401`, unauthorized init `403`, 10 parallel duplicate orders, second order, sold-out rejection, cross-user `404`, inventory accounting `{ initial: 2, available: 0, reserved: 0, sold: 2 }` | Passed |
| `node scripts/chaos-test.js` (via Nginx `:3000`) | 5 drills: Trace + Outbox + Async Payment Capture, Redis AOF restart (`3,602 ms`), Order Service restart (`4,340 ms`), Missing Redis key → Reconciliation, Fast-Path + `bulkWrite` + Sale Rules (`maxPerUser`) + Virtual Waiting Room (`join`/`admit`) + Circuit Breakers | Passed (5/5 drills) |
| `k6` Windows host Fast-Path benchmark (`VUS=150`, `STOCK=25000`, `20s`) | Through Docker Desktop WSL2 host proxy | Passed (**2,804 req/s**, `p95=90.68ms`, `0.00%` failed, `25,000/25,000` sold, 0 oversell) |
| `grafana/k6` In-Docker 600k Fast-Path Showcase (`VUS=200`, `STOCK=50000`, `ITERATIONS=600000`) | Full 600,000-request burst against `http://load-balancer/api/v1` + post-run MongoDB reconciliation | Passed (**15,377 req/s**, `37.9s`, `p95=24.42ms`, `0.00%` failed, `50,000` confirmed, `550,000` rejected, `50,000/50,000` durable in MongoDB, 0 oversell) |
| Observability & Dashboard live checks | Prometheus `:9090` (9/9 targets UP incl. all 6 `api-gateway` replicas via DNS SD), Jaeger `:16686` (`api-gateway`, `auth-service`, `order-service`, `stock-service` registered), Grafana `:3005`, Dashboard `:8080` (`401` unauthenticated, `200` authenticated with `ordersConfirmed === paymentsCaptured` and `paymentsPending === 0`) | Passed |
| `docker run --rm --user 999:999` on `redis:8-alpine` and `mongo:7.0` | Non-root UID 999 verification for K8s `runAsNonRoot` | Passed |

## Not Executed Here

- Live Kubernetes cluster manifest apply/rollout and NetworkPolicy enforcement.
- Multi-node MongoDB Replica Set / Redis Cluster HA failover tests.
