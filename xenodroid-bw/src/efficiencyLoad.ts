import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { config } from './config.js';
import { closePool, withClient } from './db/pool.js';
import { WithEfficiencyLoadHistoryLock } from './atoms/LoadHistoryAtoms.js';
import { EFFICIENCY_SOURCE_DEFINITIONS } from './adapters/efficiencySources.js';
import { StateSpendingAggregateOwner } from './molecules/StateSpendingAggregateOwner.js';
import { StateContractRecordOwner } from './molecules/StateContractRecordOwner.js';

export function AssertLocalEfficiencyLoad() {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(config.databaseUrl).hostname)) {
    throw new Error('The Efficiency source load CLI requires a local warehouse connection.');
  }
}

export async function runEfficiencySourceLoad(client: pg.PoolClient, stateCode: string, sourceKind: string) {
  AssertLocalEfficiencyLoad();
  const state = stateCode.toUpperCase();
  const source = sourceKind.toLowerCase();
  if (!['KY', 'FL', 'WV'].includes(state) || !['spending', 'contracts'].includes(source)) {
    throw new Error('Usage: efficiency-load <KY|FL|WV> <spending|contracts>');
  }
  const definition = EFFICIENCY_SOURCE_DEFINITIONS[source as 'spending' | 'contracts'][state as 'KY' | 'FL' | 'WV'];
  const owner = source === 'spending'
    ? new StateSpendingAggregateOwner(client)
    : new StateContractRecordOwner(client);
  // architecture-record: T1 L1 R1 ADR-002
  await WithEfficiencyLoadHistoryLock(client, definition.requestId, async () => {
    if (owner instanceof StateSpendingAggregateOwner) {
      if (state === 'KY') await owner.LoadKentuckyStateSpendingAggregate();
      if (state === 'FL') await owner.LoadFloridaStateSpendingAggregate();
      if (state === 'WV') await owner.LoadWestVirginiaStateSpendingAggregate();
    } else {
      if (state === 'KY') await owner.LoadKentuckyStateContractRecords();
      if (state === 'FL') await owner.LoadFloridaStateContractRecords();
      if (state === 'WV') await owner.LoadWestVirginiaStateContractRecords();
    }
  });
  return {
    stateCode: state,
    sourceKind: source,
    loadHistoryId: owner.LoadHistoryId,
    status: owner.Status,
    rowCount: owner.Status === 'SUCCEEDED'
      ? owner.ReplacedRowCount + (owner instanceof StateSpendingAggregateOwner ? owner.ReplacedPaymentBandCount : 0)
      : 0,
    sourceObjectCount: owner.SourceObjectIds.length,
    reason: owner.LoadErrors.join(' | ') || owner.SourceStage.reason,
    unblock: owner.Status === 'FAILED' ? owner.SourceStage.unblock || definition.unblock : '',
    asOfDate: owner.SourceStage.asOfDate,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [, , state = '', source = ''] = process.argv;
    const result = await withClient((client) => runEfficiencySourceLoad(client, state, source));
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'SUCCEEDED') process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
