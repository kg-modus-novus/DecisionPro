# ADR-003 HCRIS facility evidence snapshot

Decision D9 recorded the Director's warehouse reference design. This record applies it to the one OFR HCRIS evidence writer that replaces the Kentucky and Florida hospital and nursing facility snapshot.

## Transaction monitor and authority

T1 assigns the PostgreSQL warehouse as the transaction monitor. A1 makes the latest succeeded HCRIS snapshot authoritative. A load selects one most recent comparable fiscal-period report per state, CMS certification number and facility type before writing the DSO. Its state metrics and publisher-label rollups use exactly that selected cohort, including the report's own total margin. The facility-cost evidence, state metrics and HCRIS group rollup commit together under one load history.

The retained CMS slices hold the complete publisher records. The snapshot load history names their four SHA-256 hashes, archived objects and selected fiscal-date ranges. An undated filing or conflicting most recent date blocks a current selection for that facility and contributes to a typed coverage gap. The archive preserves the excluded evidence.

## Representative lock and recovery

L1 uses one PostgreSQL transaction-scoped representative lock on the HCRIS request. It covers the current REAL HCRIS facility reports, rollups and summary metrics. R1 uses the load history entry as the durable commit record. A failure rolls back the staging transaction. Connection loss also rolls it back and releases the lock. An explicit rerun rebuilds from the retained hash-verified source slices. No background timer, retry loop or partial-time publication is involved.

The county access projection reads the same successful report and rollup cohort when verifying its grouped figures and Medicaid-day shares. Legacy snapshots lacking this selection record require an explicit retained-source rebuild before publication.

## Dependent ownership chain measures

The ownership owner reads the most recent succeeded HCRIS snapshot and the warehouse's two succeeded CMS ownership PUF slices, each linked to its retained hash. It matches chain members on state, certification number, and facility type. Chain bed totals sum published bed counts. Chain average margins use only reports with a usable HCRIS denominator. The chain-only rebuild uses the existing input snapshots. It leaves ownership interests and publisher-reported Care Compare chains in place.

A chain rebuild holds the ownership and HCRIS representative keys while committing the derived chain rows with both source version pointers. A normal ownership load holds those same keys. A missed lock or failed check leaves the preceding committed version available.

The live refresh and cached replay verify both ownership source slices against the pinned HCRIS facility universe before clearing the preceding warehouse rows. Both forms replace interests, chain rows, and metrics within one transaction under the same locks as the chain-only rebuild. A failed source read or warehouse write preserves the preceding successful snapshot. A source archived before a failed transaction has no succeeded index entry and cannot become input authority. Cached replay requires both retained files.
