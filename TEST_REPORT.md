# Test report

Date: 2026-12-26  
Branch: `feat/reservation-saga-upgrade`  
Base commit: `c62b9f7` (`main`, incorporating and hardening `flashflow-reservation-engine` `9a2edbb`)

## Executed in this environment

| Command / Check | Scope | Result |
|---|---|---|
| `node --check` across 53 JS files (`api-gateway`, `auth-service`, `order-service`, `stock-service`, `test`, `scripts`) | Static syntax check | Passed (53/53) |
| `git diff --check` | Patch whitespace/integrity check | Passed |
| `docker compose -p flashflow-verify ... config --quiet` & `up --build -d --wait` | Full 6-container Compose build (`node:22-alpine`, `mongo:7.0`, `redis:7.4-alpine`) and healthchecks | Passed (all 6 healthy; zero errors in service logs) |
| `stock-service` `npm test` (real `redis-server` inside Docker) | 100/10, 1,000/100, multi-SKU, duplicate idempotency & conflict, invalid qty, expiry, confirm/cancel race, repeated confirm, repeated release, expired-lease fencing | 10 passed, 0 failed (373 ms) |
| `node scripts/e2e-test.js` (against isolated stack on `:3100`) | Admin login, registration, forged header `401`, unauthorized init `403`, 10 parallel duplicate orders, second order, sold-out rejection, cross-user `404`, inventory accounting `{ initial: 2, available: 0, reserved: 0, sold: 2 }` | Passed |
| Extra integration & security drill (against isolated stack on `:3100`) | Self-assigned admin role ignored, duplicate username `409`, short password `400`, malformed JSON `400` JSON, forged `x-user-role` `403`, missing product fail-closed `409`, invalid quantities `0/-2/1.5/101` `400`, `/orders/create` alias `201`, duplicate same payload `200`, duplicate conflict `409`, stock shrink below sold `409`, cancel confirmed `409`, `GET /orders` `200`, reconcile existing key `409`, missing Redis key `404` -> reconcile `{ initial: 5, available: 3, reserved: 0, sold: 2 }` | Passed |
| Expiry sweeper missing-inventory probe | `inventory.expireDue(100)` with due reservation whose inventory key is missing | Returned `{"expired":{},"removed":0,"processed":1,"code":"OK"}` (no infinite loop) |
| `docker run --rm --user 999:999` on `redis:7.4-alpine` and `mongo:7.0` | Verify non-root UID 999 compatibility for K8s `runAsNonRoot` | Passed |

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
