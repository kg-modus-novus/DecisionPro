# ADR-002 Warehouse load authority and recovery

Accepted by Director decision D9 on November 23, 2026. This record applies to Efficiency Analysis warehouse loads and screens. The DecisionPro API follows ADR-001.

## Topology and authority

T1 designates one warehouse transaction monitor. A1 gives the active owner authority over the source or method slice it holds. Other readers use the most recently completed successful REAL load for that slice, breaking equal completion times by load history ID. A later failed attempt leaves the previous successful snapshot eligible. A slice without a successful load carries a Gap and its unblock path.

## Representative lock

L1 assigns one representative enqueue lock per source request or screen method. A PostgreSQL session advisory lock on that key covers every staged row in the slice for the lifetime of the owner operation. Independent operator invocations must acquire the same lock before changing the slice. A live holder precludes stale-run recovery. Session termination releases the lock.

## Recovery and retry

R1 uses the durable load history. After gaining the representative lock, the owner can mark interrupted RUNNING attempts for that key FAILED. Retained PSA bytes remain attributable to their original attempt. An explicit rerun creates a new attempt. Source rows and their successful completion commit together. Screens replace one method slice transactionally.

D9 accepts an HTTP Retry-After wait of up to 120 seconds. A publisher request for a longer delay fails the attempt to a governed Gap. Shared OFR callers use the same ceiling. The warehouse retains the published source dates and the history of failed attempts for operators.
