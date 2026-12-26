# Test report

Date: 2026-12-26  
Branch: `feat/reservation-saga-upgrade`  
Base commit: `c62b9f7` (`main`, incorporating and hardening `flashflow-reservation-engine` `9a2edbb`)

## Executed in this environment

| Command / Check | Scope | Result |
|---|---|---|
| `node --check` across 53 JS files (`api-gateway`, `auth-service`, `order-service`, `stock-service`, `test`, `scripts`) | Static syntax check | Passed (53/53) |
| `npm audit --omit=dev` across all 4 services | Production dependency security audit (`express@5.3.0`, `mongoose@9.13.6`, `dotenv@18.0.10`, `ioredis@5.11.1`, `bcrypt@6.0.0`, `jsonwebtoken@9.0.3`, native `fetch`) | Passed (0 vulnerabilities in all 4 services) |
| `docker compose up --build -d --wait` | Full 6-container Compose build (`node:24-alpine` v24.24.0, `redis:8-alpine` v8.12.2, `mongo:7.0` v7.0.50) against existing volumes + healthchecks | Passed (all 6 healthy; zero errors/warnings in logs) |
| `stock-service` `npm test` (real `redis-server` inside rebuilt Node 24 container) | 100/10, 1,000/100, multi-SKU, duplicate idempotency & conflict, invalid qty, expiry, confirm/cancel race, repeated confirm, repeated release, expired-lease fencing | 10 passed, 0 failed (360 ms) |
| `node scripts/e2e-test.js` (against live stack on `:3000`) | Admin login, registration, forged header `401`, unauthorized init `403`, 10 parallel duplicate orders, second order, sold-out rejection, cross-user `404`, inventory accounting `{ initial: 2, available: 0, reserved: 0, sold: 2 }` | Passed |
| Full regression & security drill (against live stack on `:3000`) | Password >72B `400`, self-assigned admin role ignored, unknown email & wrong password `401`, lowercase `bearer` auth `200`, non-Bearer auth `401`, malformed JSON `400`, `STALE_LEASE` `409` (internal `stock-service`), `/orders/create` `201`, duplicate same payload `200`, cancel confirmed `409`, `429` `Retry-After` forwarded by gateway, missing Redis key `404` -> admin reconcile `{ initial, available, reserved: 0, sold }` | Passed |
| `docker run --rm --user 999:999` on `redis:8-alpine` and `mongo:7.0` | Verify non-root UID 999 compatibility for K8s `runAsNonRoot` | Passed |

## Not executed here

These checks remain unexecuted and are not claimed as verified:

- Live Kubernetes manifest apply/rollout and NetworkPolicy enforcement.
- k6 HTTP load benchmark (`scripts/stress-test.js`).
- Multi-replica Order Service crash-kill and MongoDB/Redis restart drills.
- End-to-end Redis AOF persistence restart drill.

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
