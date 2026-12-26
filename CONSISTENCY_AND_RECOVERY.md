# Consistency and recovery

## Business invariants

1. A product reservation succeeds only when `available >= quantity`; failure does not modify counters.
2. Reservation quantity is a strictly positive safe integer and product/user/reservation identifiers are validated.
3. `initial = available + reserved + sold` for every product while Redis data is intact (holds across both **Sync Saga** and **Async Fast-Path** modes).
4. A reservation has one terminal outcome. Release/expiry cannot follow commit, and commit cannot follow release/expiry.
5. Repeating reserve, confirm, release, or fast-path purchase with the same `(userId, Idempotency-Key)` does not repeat its inventory mutation.
6. One authenticated user and idempotency key identify one logical order payload; payload mismatches return `409 IDEMPOTENCY_CONFLICT`.
7. In Sync Saga mode, stock is never touched before the MongoDB order intent exists.
8. Flash Sale rules (`startsAt`, `endsAt`, `maxPerUser`, `queueRequired`) are enforced atomically in both Sync Saga and Async Fast-Path Lua scripts.
9. Cancelled or expired holds restore per-user purchase counts atomically so buyers do not permanently lose quota.

## Failure windows

| Failure | Resolution |
|---|---|
| Sync: Mongo intent insert fails | No Redis call occurs. Client receives an error. |
| Sync: Redis unavailable before reservation | Order remains `pending`; bounded-backoff recovery retries. |
| Sync: Reservation succeeds, response lost | Retry uses the same reservation/key; Redis returns the existing hold. |
| Sync: Process dies after reservation | Lease expires; another worker reclaims the Mongo order and resumes idempotently. |
| Sync: Redis commits, Mongo final update fails | Mongo remains `reserved`; recovery's confirm retry observes `COMMITTED` and persists `confirmed`. |
| Sync: Confirmation races cancellation | Redis serializes both. Commit winner yields `confirmed`; release winner yields `cancelled`. |
| Sync: Worker loses lease | Redis rejects transitions with `STALE_LEASE`; Mongo rejects stale-token updates. |
| Fast-Path: `order-service` restarts mid-burst | Unacknowledged entries stay in `ff:events:fast-orders` PEL; `XAUTOCLAIM` reclaims entries idle >30 s and `Order.bulkWrite` upserts with `$setOnInsert` idempotently. |
| Fast-Path: Stream spike evicts unread payment events | Separated `ff:events:orders` / `ff:events:payments` streams (`MAXLEN 200k`) + `recoverStrandedPendingPayments` MongoDB safety sweep guarantee `paymentsPending -> 0`. |

## Expiration & durability trade-offs

- **Sync Saga** guarantees MongoDB durability *before* returning HTTP `201`.
- **Async Fast-Path** guarantees atomic Redis AOF commit (`appendfsync everysec`) before returning HTTP `202`, followed by batched MongoDB `bulkWrite` persistence (~100 ms intervals, 500 items/batch). On catastrophic host power loss before fsync, `everysec` AOF can lose up to ~1 second of fast-path acks; deployments requiring zero-loss `202` acks should enable `appendfsync always`, Redis Sentinel/Cluster quorum, or use Sync Saga mode.
- Reservations have a configurable TTL (`RESERVATION_TTL_MS=120000`). Both the sweeper and `CONFIRM_SCRIPT` enforce the exact expiry deadline (`now >= expiresAt`).

## Redis restart and data loss

Local Compose and Kubernetes configure Redis AOF with `appendfsync everysec` and persistent volumes. Verified recovery in `scripts/chaos-test.js`: Redis restart restores exact inventory accounting cleanly.

If an inventory key is missing, reservations fail closed with `404`/`409 PRODUCT_NOT_FOUND`:

1. Pause purchase traffic for the affected product.
2. Determine the original total inventory from the external catalog.
3. Call `POST /api/v1/stock/products/:productId/reconcile` as an administrator with `totalQuantity` (or use the **Advanced Admin Tools** drawer in the Control Plane Dashboard `:8080`).
4. The gateway queries MongoDB itself for durable confirmed quantity; callers cannot spoof the sold count.
5. Stock service creates the missing key only (`available = total - confirmed`, `reserved = 0`, `sold = confirmed`).

Reconciliation refuses to overwrite an existing inventory key (`409 INVENTORY_EXISTS`).

## Demo reset guard & operational tooling

- An admin-gated Operator Control Plane Dashboard is included (`http://localhost:8080`) for live telemetry, Dual-Mode switching, Sale Rules, Virtual Waiting Room management, Reconciliation, Event Streams, and native `k6` simulations.
- Destructive reset (`POST /api/v1/orders/admin/reset`, wired to the Dashboard `Reset 0` button) drops orders/outbox, recreates unique indexes, and flushes Redis — **strictly disabled unless `ENABLE_DEMO_RESET=true`** (default `false` in `.env.example` and `docker-compose.yml`).
- Local `dashboard` mints temporary HS256 buyer JWTs solely for 40k-user load testing; never supply `ACCESS_TOKEN_SECRET` to a UI container in production.
