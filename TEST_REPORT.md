# Test report

Date: 2026-12-26  
Branch: `feat/reservation-saga-upgrade`  
Base commit: `c62b9f7` (`main`, incorporating and hardening `flashflow-reservation-engine` `9a2edbb`)

## Executed in this environment

| Command / Check | Scope | Result |
|---|---|---|
| `node --check` across 67 JS files (`api-gateway`, `auth-service`, `order-service`, `stock-service`, `test`, `dashboard`, `scripts`) | Static syntax check | Passed (67/67) |
| `npm audit --omit=dev` across all 4 services | Production dependency security audit (`express@5.3.0`, `mongoose@9.13.6`, `dotenv@18.0.10`, `ioredis@5.11.1`, `prom-client@15.1.3`, `bcrypt@6.0.0`, `jsonwebtoken@9.0.3`, native `fetch`) | Passed (0 vulnerabilities in all 4 services) |
| `docker compose up --build -d --wait` | Full 9-container Compose stack (`node:24-alpine` v24.24.0, `redis:8-alpine` v8.12.2, `mongo:7.0` v7.0.50, `dashboard`, `prometheus`, `grafana`) + healthchecks | Passed (all 9 up/healthy; zero errors/warnings in logs) |
| `stock-service` `npm test` (real `redis-server` inside rebuilt Node 24 container) | 100/10, 1,000/100, multi-SKU, duplicate idempotency & conflict, invalid qty, expiry, confirm/cancel race, repeated confirm, repeated release, expired-lease fencing | 10 passed, 0 failed (355 ms) |
| `node scripts/e2e-test.js` (against live stack on `:3000`) | Admin login, registration, forged header `401`, unauthorized init `403`, 10 parallel duplicate orders, second order, sold-out rejection, cross-user `404`, inventory accounting `{ initial: 2, available: 0, reserved: 0, sold: 2 }` | Passed |
| `node scripts/chaos-test.js` (against live stack on `:3000`) | End-to-end `X-Request-Id`/`X-Trace-Id`, Outbox -> Redis Streams -> async `payment.captured`, Redis AOF restart (`1,477 ms`), Order Service restart (`917 ms`), missing Redis key fail-closed `409` -> admin reconciliation from MongoDB -> post-reconcile order | Passed (4/4 drills) |
| `k6 run -e BUYERS=20 -e STOCK=100 -e VUS=50 -e ITERATIONS=600 scripts/stress-test.js` | Multi-user flash-sale benchmark | Passed (`100%` checks, `0` unexpected, `0.00%` failed, `100` confirmed, `332` rejected, `166` rate-limited, `2` pending, `p95=391.76ms`, zero oversell) |
| Dashboard, Prometheus & Grafana live checks | `:8080` UI + `/dashboard/telemetry`, `:3000/metrics`, `:9090/api/v1/targets` (4/4 UP), `:3005` Grafana provisioned `FlashFlow — Distributed Reservation Engine` dashboard | Passed |
| `docker run --rm --user 999:999` on `redis:8-alpine` and `mongo:7.0` | Verify non-root UID 999 compatibility for K8s `runAsNonRoot` | Passed |

## Not executed here

These checks remain unexecuted in this local workstation environment:

- Live Kubernetes cluster manifest apply/rollout and NetworkPolicy enforcement.
- Multi-replica Order Service / HA MongoDB replica-set failover tests.
- External OpenTelemetry OTLP collector ingestion (verified header propagation & `/metrics`; OTLP export activates when `OTEL_EXPORTER_OTLP_ENDPOINT` is configured).

## Maintainer validation commands

```bash
cd stock-service && npm ci && npm test

cp .env.example .env
# Replace sample values.
docker compose config
docker compose up --build -d
docker compose ps

# Run E2E against the running stack:
# BASE_URL=http://localhost:3000/api/v1 ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/e2e-test.js

k6 run scripts/stress-test.js
docker compose down
```
