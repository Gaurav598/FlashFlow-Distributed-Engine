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
- Prevented `order-saga.service.js` from overwriting `cancel_pending` back to `reserved` when cancellation races an in-flight lease.
- Added explicit `runAsUser: 999` / `runAsGroup: 999` to `K8s/mongodb.yaml` and `K8s/redis.yaml` so `runAsNonRoot: true` works with images whose default metadata user is root.
- Updated `scripts/e2e-test.js` and `scripts/stress-test.js` to accept HTTP `200` on already-confirmed duplicate requests and to retry `429` admission responses honoring `Retry-After` in E2E.
