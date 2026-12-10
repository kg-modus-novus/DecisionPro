# Efficiency loader repair plan

## Perspective and architecture record

The Director's November 21 scope includes published state spending, contracts, audit findings and budget comparisons. ADR-002 implements D9 under T1, A1, L1 and R1. Source writes and successful completion share one transaction. Readers select the last successful REAL snapshot.

## Applicability and business actions

The five existing object containers publish their respective source snapshots. Each named source has a parameterless load molecule. Adapters have responsibility for staging and record the rules used before an owner accepts a snapshot. The FloridaBudgetComparisonOwner reads the retained, cited publisher comparison and reproduces the arithmetic. HTTP and PostgreSQL coordination are technical.

## Business objects, owners and dispositions

The five source objects retain their registered owners and absent-to-loaded or loaded-to-superseding-loaded arrows. The retained Florida comparison is D1 because the pack cites it and the owner controls how it is reproduced and superseded. Load history, Gap records tied to warehouse execution, PSA indexing and advisory locks serve ADR-002 as technical mechanisms. Failed or interrupted executions never supersede authoritative data.

## Container fields and molecule sequence

Each source owner initializes per-run identity, counts, stage, expected rules, archive, error, and transaction state. The molecule selects its source definition, opens history, prepares the archive, reads one stage, counts rows and checks evidence and rule agreement, indexes evidence, and guards the transaction on reconciliation. It adds its own rows, checks counts, completes the successful history, and commits. On failure it rolls back, retains any available provenance, marks the execution failed through LoadHistoryAtoms and records a source Gap. The Florida owner loads its pinned transcription, validates provenance and values, reproduces the indexed baseline, and presents the result in the owner field.

## Coordination mechanisms and exceptions

Each CLI invocation holds a PostgreSQL session lock for one source request, including its recovery and transaction. The acquisition owner detects abandoned RUNNING history for that key and marks it FAILED under R1. The callback only isolates the held connection and release under failures. The guarded HTTP cap is 120 seconds under R1. Existing JSON and text callers retain their status and decode retry behavior. Constructors accept optional isolated stage readers for owner tests, avoiding a global mutable staging or network dependency. Technical persistence helpers keep parameterized queries and connection rounding at their I/O boundary.

## Boundaries and scope changes

Staged values normalize into owner-governed fields and nullable published columns serialize as SQL NULL. Unit tests use fake clients and temporary PSA roots. Neither failed stages nor bytes with person-level detail enter the DSO. The scope registers each staging adapter and the budget comparison owner. Its verified immutable evidence can be superseded through the same read and recompute path.

## Screen history and citation verification

The method attempt opens after it acquires the representative lock and before it reads any warehouse input. The screen owner records successful completion in the candidate, claim and Gap transaction. If that transaction fails, it rolls back before the owner marks the open attempt failed. If the session ends before it can record failure, the next holder of that method key recovers the attempt under ADR-002 R1. The previously committed successful slice remains eligible. An opt-in isolated PostgreSQL test terminates the test backend before its read and verifies the next holder's recovery and rollback against a retained candidate and claim.

Method notes retain the authoritative input load IDs attached to the rows the method reads, including when the method returns zero eligible candidates. The candidate's own claim continues to cite the inputs used to reproduce its result. A price-source adapter renders the two query-free publisher series links for the exact registered historical FRED graph URL. The quality gate still rejects ambiguous, credential-bearing or unapproved query URLs and requires dates, row controls and archived SHA-256 hashes. When the gate withholds results, the coverage detail reports the withheld results rather than an evaluated zero.

Stage adapters can express publisher nulls at their boundary. Spending and contract owners normalize those nulls to the typed withheld sentinel before applying disclosure. The SQL JSON boundary serializes that sentinel as null. The Kentucky contract owner withholds every vendor label, including labels with an organization marker.
