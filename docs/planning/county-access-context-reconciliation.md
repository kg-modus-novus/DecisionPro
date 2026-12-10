# County access context reconciliation

The county access snapshot covers the 120 Kentucky and 67 Florida counties in the retained HRSA AHRF county file. The file supplies each identity and FIPS. Kentucky DMS membership and Florida AHCA eligibility county rosters must match that file uniquely. Statewide source totals retain their existing allowances for separate out-of-state, unknown, and no-county counts.

## Ownership and sequence

`BuildCountyAccessContext` owns the retained county snapshot. It reads the AHRF roster, reconciles each state PDF, reads the established CMS warehouse sources, groups source aliases by canonical county, validates facility, bed and review-count totals, and writes the reconciled snapshot. The loader uses the existing warehouse CLI and load-history authority convention. A complete REAL snapshot is eligible only after its load history succeeds. An interrupted or failed attempt leaves the preceding successful snapshot eligible. This repair adds no lock, timer, retry or background process.

The existing load history carries the snapshot's technical execution record and reconciliation checks. Row staging, source projections, and count accumulators belong to the loader invocation. The export serializes only the latest succeeded county snapshot and its recorded controls. An older snapshot without the current checks requires rebuilding. The explicit local rebuild remains `county-access-context`. The depot export uses the same checked read.

## Facility sources

The Florida labels DADE and MIAMI-DADE, LEE and LEE COUNTY, BAY and BAY COUNTY, and HILLSBOURGH and HILLSBOROUGH resolve to common AHRF identities. Counts of facilities, low-margin reports, certified beds, and low-rated facilities add across matched source groups. A publisher label without an authoritative match stays excluded. The current Florida HCRIS snapshot has five such labels.

Medicaid's share of all patient days uses the underlying HCRIS report numerator and denominator for the same report cohort. Each raw source group must match its rollup count, and each contributing report must contain a valid numerator and positive denominator. The export withholds incomplete shares. The access briefing reads the same canonical county rows and describes reporting facilities and point-in-time Medicaid counts.

## December 10, 2026 verification

The July 2026 Kentucky and Florida denominators and HRSA AHRF 2024–2025 file reconciled across all 187 county rows. Certification and rating controls reconciled to 267 Kentucky and 694 Florida nursing facility records. HCRIS matched 391 Kentucky and 970 Florida facility reports. An independent warehouse read verified facility counts, certified beds and rating counts in all 187 counties and the weighted Medicaid share in the 121 counties with complete day totals. The canonical rollup reports negative margins at all reporting facilities in six Kentucky and seven Florida counties. Four Kentucky counties had one reporting facility and 23,423 Medicaid members. Three Florida counties had one reporting facility and 11,562 Medicaid eligibles.
