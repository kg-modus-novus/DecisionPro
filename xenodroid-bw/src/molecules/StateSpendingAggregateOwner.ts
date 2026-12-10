// CodeXen-Container: v1 kind=object container=StateSpendingAggregateOwner owns=state-spending-aggregate
import type pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { EFFICIENCY_STAGE_RULES } from '../adapters/efficiencyStageRules.js';
import { GovernedHttpClient, RedactCredentialedUri } from '../atoms/GovernedHttpClient.js';
import { CompleteLoadHistory, InsertLoadHistory, newId } from '../atoms/LoadHistoryAtoms.js';
import { EFFICIENCY_SOURCE_DEFINITIONS } from '../adapters/efficiencySources.js';
import type { EfficiencyStateCode } from '../adapters/efficiencySources.js';
import type { EfficiencyStage } from '../adapters/efficiencyStage.js';
import { stageKentuckySpending } from '../adapters/kentuckyEfficiency.js';
import { stageFloridaSpending } from '../adapters/floridaEfficiency.js';
import { stageWestVirginiaSpending } from '../adapters/westVirginiaEfficiencySpending.js';
import {
  createEfficiencySourceArchive, indexEfficiencySourceGap, insertEfficiencyRows, registerEfficiencySource,
  normalizeEfficiencyStageWithheldValues, WITHHELD_SOURCE_VALUE,
} from '../lib/efficiencySourceLoadPersistence.js';
import type { EfficiencySourceDefinition, EfficiencyTable } from '../lib/efficiencySourceLoadPersistence.js';

const SPENDING_MONTH_TABLE = {
  name: 'dso_state_spending_month',
  columns: { state_code: 'text', agency_code: 'text', fiscal_year: 'integer', fiscal_month: 'integer',
    object_class: 'text', amount: 'numeric', payment_count: 'bigint', last_week_amount: 'numeric',
    last_week_payment_count: 'bigint' },
} satisfies EfficiencyTable;

const PAYMENT_BAND_TABLE = {
  name: 'dso_state_payment_band_year',
  columns: { state_code: 'text', agency_code: 'text', fiscal_year: 'integer', band_lower: 'numeric',
    band_upper: 'numeric', payment_count: 'bigint' },
} satisfies EfficiencyTable;
const sourceStageReaders = {
  KY: stageKentuckySpending,
  FL: stageFloridaSpending,
  WV: stageWestVirginiaSpending,
};

const INITIAL_STAGE = { rows: {}, reconciled: false, reason: '', unblock: '', asOfDate: '' } satisfies EfficiencyStage;

/** Each molecule publishes one complete state snapshot under one load history.
 * The P2 warehouse plan uses the latest successful snapshot as its read authority.
 */
export class StateSpendingAggregateOwner {
  Status: 'INITIAL' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  StateCode: EfficiencyStateCode | '' = '';
  LoadHistoryId = '';
  SourceObjectIds: string[] = [];
  SourceStage: EfficiencyStage = INITIAL_STAGE;
  StagedRows: EfficiencyStage['rows'] = {};
  StagedRowCount = 0;
  SourceIsReconciled = false;
  SliceCount = 0;
  PaymentBandCount = 0;
  ReplacedPaymentBandCount = 0;
  ReplacedRowCount = 0;
  LoadErrors: string[] = [];
  ReconciliationErrors: string[] = [];
  SourceDefinition: EfficiencySourceDefinition | 'INITIAL' = 'INITIAL';
  private SourceArchive: ReturnType<typeof createEfficiencySourceArchive> | 'INITIAL' = 'INITIAL';
  private ManifestHash = '';
  private ManifestWriteCount = 0;
  private LoadHistoryIsOpen = false;
  private TransactionIsOpen = false;

  constructor(
    private readonly TransactionHandle: pg.PoolClient,
    private readonly http = new GovernedHttpClient({
      userAgent: 'DecisionPro-EfficiencyDataRequest/1.0 (+https://decisionpro.io/data-requests)',
    }),
    // The staged reader dependency is isolated per owner instance in tests.
    private readonly StageReaders = sourceStageReaders,
  ) {}

  async LoadKentuckyStateSpendingAggregate() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeSpendingLoad();
    this.SelectKentuckySource();
    try {
      await this.RegisterSource();
      await this.OpenLoadHistory();
      this.PrepareSourceArchive();
      await this.ReadKentuckyStagedRows();
      this.CountStagedRows();
      this.IsSourceReconciled();
      this.ApplyStagedRowDisclosureRules();
      await this.WriteSourceManifest();
      await this.BeginReplaceTransaction();
      await this.ReplaceStateSpendingAggregate();
      await this.ReplaceStatePaymentBands();
      await this.CompleteLoadHistory();
      await this.CommitReplaceTransaction();
      this.MarkLoadSucceeded();
    } catch (error) {
      this.RecordLoadError(error);
    } finally {
      await this.CloseFailedLoad();
    }
  }

  async LoadFloridaStateSpendingAggregate() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeSpendingLoad();
    this.SelectFloridaSource();
    try {
      await this.RegisterSource();
      await this.OpenLoadHistory();
      this.PrepareSourceArchive();
      await this.ReadFloridaStagedRows();
      this.CountStagedRows();
      this.IsSourceReconciled();
      this.ApplyStagedRowDisclosureRules();
      await this.WriteSourceManifest();
      await this.BeginReplaceTransaction();
      await this.ReplaceStateSpendingAggregate();
      await this.ReplaceStatePaymentBands();
      await this.CompleteLoadHistory();
      await this.CommitReplaceTransaction();
      this.MarkLoadSucceeded();
    } catch (error) {
      this.RecordLoadError(error);
    } finally {
      await this.CloseFailedLoad();
    }
  }

  async LoadWestVirginiaStateSpendingAggregate() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeSpendingLoad();
    this.SelectWestVirginiaSource();
    try {
      await this.RegisterSource();
      await this.OpenLoadHistory();
      this.PrepareSourceArchive();
      await this.ReadWestVirginiaStagedRows();
      this.CountStagedRows();
      this.IsSourceReconciled();
      this.ApplyStagedRowDisclosureRules();
      await this.WriteSourceManifest();
      await this.BeginReplaceTransaction();
      await this.ReplaceStateSpendingAggregate();
      await this.ReplaceStatePaymentBands();
      await this.CompleteLoadHistory();
      await this.CommitReplaceTransaction();
      this.MarkLoadSucceeded();
    } catch (error) {
      this.RecordLoadError(error);
    } finally {
      await this.CloseFailedLoad();
    }
  }

  /** PASSIVE. Initializes run state before the molecule opens its load history. */
  private InitializeSpendingLoad() {
    this.Status = 'RUNNING';
    this.StateCode = '';
    this.LoadHistoryId = newId('LH-EFFICIENCY-SPENDING');
    this.SourceObjectIds = [];
    this.SourceStage = INITIAL_STAGE;
    this.StagedRows = {};
    this.StagedRowCount = 0;
    this.SourceIsReconciled = false;
    this.SliceCount = 0;
    this.PaymentBandCount = 0;
    this.ReplacedPaymentBandCount = 0;
    this.ReplacedRowCount = 0;
    this.LoadErrors = [];
    this.ReconciliationErrors = [];
    this.SourceDefinition = 'INITIAL';
    this.SourceArchive = 'INITIAL';
    this.ManifestHash = '';
    this.ManifestWriteCount = 0;
    this.LoadHistoryIsOpen = false;
    this.TransactionIsOpen = false;
  }

  private SelectKentuckySource() {
    this.StateCode = 'KY';
    this.SourceDefinition = EFFICIENCY_SOURCE_DEFINITIONS.spending.KY;
  }

  /** ACTIVE. A single staged snapshot is built against the publisher's controls. */
  private async ReadKentuckyStagedRows() {
    if (this.SourceArchive === 'INITIAL') return;
    this.SourceStage = await this.StageReaders.KY(this.SourceArchive.context);
  }

  private SelectFloridaSource() {
    this.StateCode = 'FL';
    this.SourceDefinition = EFFICIENCY_SOURCE_DEFINITIONS.spending.FL;
  }

  /** ACTIVE. A single staged snapshot is built against the publisher's controls. */
  private async ReadFloridaStagedRows() {
    if (this.SourceArchive === 'INITIAL') return;
    this.SourceStage = await this.StageReaders.FL(this.SourceArchive.context);
  }

  private SelectWestVirginiaSource() {
    this.StateCode = 'WV';
    this.SourceDefinition = EFFICIENCY_SOURCE_DEFINITIONS.spending.WV;
  }

  /** ACTIVE. A single staged snapshot is built against the publisher's controls. */
  private async ReadWestVirginiaStagedRows() {
    if (this.SourceArchive === 'INITIAL') return;
    this.SourceStage = await this.StageReaders.WV(this.SourceArchive.context);
  }

  /** ACTIVE. Registers the technical warehouse source and data request. */
  private async RegisterSource() {
    if (this.SourceDefinition === 'INITIAL' || this.Status !== 'RUNNING') return;
    await registerEfficiencySource(this.TransactionHandle, this.SourceDefinition);
  }

  /** ACTIVE. Opens one load history for the whole source snapshot. */
  private async OpenLoadHistory() {
    if (this.SourceDefinition === 'INITIAL' || this.LoadHistoryIsOpen) return;
    // architecture-record: T1 L1 R1 ADR-002
    await InsertLoadHistory(this.TransactionHandle, {
      load_history_id: this.LoadHistoryId, data_request_id: this.SourceDefinition.requestId,
      source_uri: this.SourceDefinition.uri, started_at: new Date(), load_class: 'REAL',
    });
    this.LoadHistoryIsOpen = true;
  }

  /** PASSIVE. Provides the staging adapter its run-specific PSA landing context. */
  private PrepareSourceArchive() {
    if (this.SourceDefinition === 'INITIAL' || !this.LoadHistoryIsOpen) return;
    this.SourceArchive = createEfficiencySourceArchive(
      this.TransactionHandle, this.SourceDefinition, this.LoadHistoryId, this.http,
    );
  }

  /** PASSIVE. Counts the staged snapshot and the publisher responses retained in PSA. */
  private CountStagedRows() {
    this.StagedRows = normalizeEfficiencyStageWithheldValues(this.SourceStage.rows);
    this.StagedRowCount = this.StagedRows[SPENDING_MONTH_TABLE.name]?.length ?? 0;
    this.PaymentBandCount = this.StagedRows.dso_state_payment_band_year?.length ?? 0;
    this.SourceObjectIds = this.SourceArchive === 'INITIAL' ? [] : this.SourceArchive.objects.map((object) => object.objectKey);
    this.SliceCount = this.SourceObjectIds.length;
  }

  /** PASSIVE. Reconciles the staged snapshot before granting the DSO write. */
  private IsSourceReconciled() {
    if (this.SourceDefinition === 'INITIAL') return;
    if (this.SourceStage.reconciled &&
        !isDeepStrictEqual(this.SourceStage.ruleParameters, EFFICIENCY_STAGE_RULES[this.SourceDefinition.requestId])) {
      this.ReconciliationErrors.push('The stage rule parameters differ from the owner’s published rules.');
    }
    if (!this.SourceStage.reconciled) this.ReconciliationErrors.push(this.SourceStage.reason || 'The source did not reconcile.');
    if (this.SourceStage.reconciled && (!this.StagedRowCount || !this.SliceCount || !/^\d{4}-\d{2}-\d{2}$/.test(this.SourceStage.asOfDate))) {
      this.ReconciliationErrors.push('The stage is missing reconciled rows, dated evidence or retained publisher data.');
    }
    const stagedTables = Object.keys(this.StagedRows);
    const invalid = stagedTables.some((name) => name !== SPENDING_MONTH_TABLE.name && name !== PAYMENT_BAND_TABLE.name)
      || Object.values(this.StagedRows).flat().some((row) => row.state_code !== this.StateCode || typeof row.payment_count !== 'number' || !Number.isSafeInteger(row.payment_count) ||
        Number(row.payment_count) < EFFICIENCY_STAGE_RULES['efficiency-spending-ky'].minimumPaymentCount);
    if (invalid) this.ReconciliationErrors.push('The spending slice has an unexpected state, staged table or unsuppressed small group.');
    this.SourceIsReconciled = this.ReconciliationErrors.length === 0;
    if (!this.SourceIsReconciled) this.LoadErrors.push(RedactCredentialedUri(this.ReconciliationErrors.join(' | ')));
  }

  /** PASSIVE. Applies the owner’s disclosure rule to every staged row. */
  private ApplyStagedRowDisclosureRules() {
    if (!this.SourceIsReconciled) return;
    const { minimumPaymentCount, finalWeekFiscalMonth } = EFFICIENCY_STAGE_RULES['efficiency-spending-ky'];
    for (const row of this.StagedRows.dso_state_spending_month ?? []) {
      const lastWeekCount = row.last_week_payment_count;
      const otherCount = typeof lastWeekCount === 'number' ? Number(row.payment_count) - lastWeekCount : 0;
      const isSafe = Number(row.fiscal_month) === finalWeekFiscalMonth &&
        typeof lastWeekCount === 'number' && Number.isSafeInteger(lastWeekCount) &&
        (lastWeekCount === 0 || lastWeekCount >= minimumPaymentCount) &&
        (otherCount === 0 || otherCount >= minimumPaymentCount);
      if (!isSafe || row.last_week_amount === WITHHELD_SOURCE_VALUE) {
        row.last_week_amount = WITHHELD_SOURCE_VALUE;
        row.last_week_payment_count = WITHHELD_SOURCE_VALUE;
      }
    }
  }

  /** ACTIVE. Completes the byte-level provenance of the archived source responses. */
  private async WriteSourceManifest() {
    if (this.SourceArchive === 'INITIAL' || this.ManifestHash || this.ManifestWriteCount > 0 || this.SourceArchive.objects.length === 0) return;
    this.ManifestWriteCount += 1;
    this.ManifestHash = (await this.SourceArchive.writeManifest(this.SourceStage.ruleParameters)).contentHash;
  }

  /** ACTIVE. Starts the transaction for snapshot publication and history completion. */
  private async BeginReplaceTransaction() {
    if (!this.SourceIsReconciled || this.TransactionIsOpen) return;
    // architecture-record: T1 A1 L1 ADR-002
    await this.TransactionHandle.query('BEGIN');
    this.TransactionIsOpen = true;
  }

  /** ACTIVE. Moves the source slice from absent or loaded to a new loaded snapshot. */
  private async ReplaceStateSpendingAggregate() {
    if (!this.TransactionIsOpen || !this.SourceIsReconciled) return;
    this.ReplacedRowCount = await insertEfficiencyRows(this.TransactionHandle, SPENDING_MONTH_TABLE,
      this.LoadHistoryId, this.StagedRows[SPENDING_MONTH_TABLE.name]);
    if (this.ReplacedRowCount !== this.StagedRowCount) {
      this.LoadErrors.push('The inserted row count differs from the reconciled staging count.');
    }
  }

  /** ACTIVE. Inserts only the optional amount-band rows in this state snapshot. */
  private async ReplaceStatePaymentBands() {
    if (this.LoadErrors.length > 0 || !this.TransactionIsOpen || !this.SourceIsReconciled || !this.PaymentBandCount) return;
    this.ReplacedPaymentBandCount = await insertEfficiencyRows(this.TransactionHandle, PAYMENT_BAND_TABLE,
      this.LoadHistoryId, this.StagedRows[PAYMENT_BAND_TABLE.name]);
    if (this.ReplacedPaymentBandCount !== this.PaymentBandCount) {
      this.LoadErrors.push('The inserted payment band count differs from the reconciled staging count.');
    }
  }

  /** ACTIVE. Records success in the same transaction as the DSO snapshot. */
  private async CompleteLoadHistory() {
    if (this.LoadErrors.length > 0 || !this.TransactionIsOpen || !this.LoadHistoryIsOpen) return;
    // architecture-record: T1 A1 R1 ADR-002
    await CompleteLoadHistory(this.TransactionHandle, this.LoadHistoryId, {
      status: 'SUCCEEDED',
      row_count: this.ReplacedRowCount + this.ReplacedPaymentBandCount,
      content_hash: this.ManifestHash,
      as_of_date: this.SourceStage.asOfDate,
      notes: this.SourceStage.reason,
    }, 'RUNNING');
  }

  /** ACTIVE. Publishes the reconciled source snapshot in one commit. */
  private async CommitReplaceTransaction() {
    if (this.LoadErrors.length > 0 || !this.TransactionIsOpen) return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.TransactionHandle.query('COMMIT');
    this.TransactionIsOpen = false;
  }

  /** PASSIVE. A confirmed commit is the only successful outcome. */
  private MarkLoadSucceeded() {
    if (!this.SourceIsReconciled || this.LoadErrors.length > 0 || this.TransactionIsOpen || !this.LoadHistoryIsOpen) return;
    this.Status = 'SUCCEEDED';
    this.LoadHistoryIsOpen = false;
  }

  private RecordLoadError(error: unknown) {
    this.LoadErrors.push(RedactCredentialedUri(error instanceof Error ? error.message : String(error)));
  }

  private async CloseFailedLoad() {
    if (this.Status !== 'RUNNING' || this.LoadErrors.length === 0) return;
    await this.RollBackReplaceTransaction();
    try {
      await this.WriteSourceManifest();
    } catch {
      this.LoadErrors.push('The source archive manifest could not be retained and indexed.');
    }
    await this.FailLoadHistory();
    this.Status = 'FAILED';
    await this.RecordSourceGap();
  }

  /** ACTIVE. Restores the prior committed snapshot on the error path. */
  private async RollBackReplaceTransaction() {
    if (!this.TransactionIsOpen) return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.TransactionHandle.query('ROLLBACK');
    this.TransactionIsOpen = false;
  }

  /** ACTIVE. Gives an unreconciled or interrupted load its specific unblock path. */
  private async RecordSourceGap() {
    if (!this.LoadHistoryIsOpen || this.SourceDefinition === 'INITIAL') return;
    await indexEfficiencySourceGap(this.TransactionHandle, this.SourceDefinition, this.LoadHistoryId,
      this.LoadErrors.join(' | '), this.SourceStage.unblock || this.SourceDefinition.unblock);
    this.LoadHistoryIsOpen = false;
  }

  /** ACTIVE. Marks the failed load history outside its rolled-back write transaction. */
  private async FailLoadHistory() {
    if (!this.LoadHistoryIsOpen) return;
    // architecture-record: T1 A1 R1 ADR-002
    await CompleteLoadHistory(this.TransactionHandle, this.LoadHistoryId, {
      status: 'FAILED', row_count: 0, notes: this.LoadErrors.join(' | '),
      ...(this.SourceStage.asOfDate ? { as_of_date: this.SourceStage.asOfDate } : {}),
      ...(this.ManifestHash ? { content_hash: this.ManifestHash } : {}),
    }, 'RUNNING');
  }
}
