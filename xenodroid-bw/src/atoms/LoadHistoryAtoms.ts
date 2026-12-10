import crypto from 'node:crypto';
import type pg from 'pg';

export function newId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

export async function InsertLoadHistory(
  client: pg.PoolClient,
  row: {
    load_history_id: string;
    data_request_id: string;
    started_at: Date;
    source_uri: string;
    load_class: 'TEST' | 'REAL';
    status?: string;
  },
) {
  await client.query(
    `INSERT INTO bw_ctl.load_history
      (load_history_id, data_request_id, started_at, source_uri, status, load_class)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      row.load_history_id,
      row.data_request_id,
      row.started_at.toISOString(),
      row.source_uri,
      row.status ?? 'RUNNING',
      row.load_class,
    ],
  );
}

export async function CompleteLoadHistory(
  client: pg.PoolClient,
  load_history_id: string,
  patch: {
    status: 'SUCCEEDED' | 'FAILED' | 'PURGED';
    row_count?: number;
    content_hash?: string;
    as_of_date?: string | null;
    notes?: string;
  },
  expectedStatus?: 'RUNNING',
) {
  const result = await client.query(
    `UPDATE bw_ctl.load_history
     SET completed_at = NOW(),
         status = $2,
         row_count = COALESCE($3, row_count),
         content_hash = COALESCE($4, content_hash),
         as_of_date = COALESCE($5::date, as_of_date),
         notes = COALESCE($6, notes)
     WHERE load_history_id = $1 AND ($7::text IS NULL OR status = $7)`,
    [
      load_history_id,
      patch.status,
      patch.row_count ?? null,
      patch.content_hash ?? null,
      patch.as_of_date ?? null,
      patch.notes ?? null,
      expectedStatus ?? null,
    ],
  );
  if (expectedStatus && result.rowCount !== 1) {
    throw new Error('The Efficiency load history was no longer RUNNING when completion was recorded.');
  }
}

/** Recover an abandoned attempt only while holding the same source or method key. */
async function FailInterruptedEfficiencyLoads(client: pg.PoolClient, requestId: string) {
  // architecture-record: T1 A1 L1 R1 ADR-002
  await client.query(
    `UPDATE bw_ctl.load_history
        SET status = 'FAILED', completed_at = NOW(),
            notes = 'Previous warehouse execution ended before it committed. Review retained evidence and rerun the complete slice.'
      WHERE data_request_id = $1 AND status = 'RUNNING' AND load_class = 'REAL'`,
    [requestId],
  );
}

/** The callback keeps the operation on the checked-out lock-holding session. */
export async function WithEfficiencyLoadHistoryLock<T>(
  client: pg.PoolClient,
  requestId: string,
  run: () => Promise<T>,
): Promise<T> {
  // architecture-record: T1 A1 L1 R1 ADR-002
  const result = await client.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS acquired",
    [`decisionpro-bw:efficiency:${requestId}`],
  );
  if (result.rows[0]?.acquired !== true) {
    throw new Error(`A warehouse execution already holds the Efficiency slice for ${requestId}.`);
  }
  try {
    await FailInterruptedEfficiencyLoads(client, requestId);
    return await run();
  } finally {
    // architecture-record: T1 A1 L1 R1 ADR-002
    await client.query(
      "SELECT pg_advisory_unlock(hashtextextended($1::text, 0)) AS released",
      [`decisionpro-bw:efficiency:${requestId}`],
    );
  }
}
