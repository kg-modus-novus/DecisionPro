// CodeXen-Container: v1 kind=object container=StateFunctionAggregateOwner owns=state-function-aggregate
import type pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { EFFICIENCY_STAGE_RULES } from '../adapters/efficiencyStageRules.js';
import { federalUris, stageFunctionSurvey } from '../adapters/federalEfficiency.js';
import { stageAspepPayroll, stageAspepFte } from '../adapters/aspepEfficiency.js';
import type { EfficiencyStage, EfficiencyStageContext } from '../adapters/efficiencyStage.js';
import { GovernedHttpClient, RedactCredentialedUri } from '../atoms/GovernedHttpClient.js';
import { CompleteLoadHistory, InsertLoadHistory, newId } from '../atoms/LoadHistoryAtoms.js';
import {
  createEfficiencySourceArchive, registerEfficiencySource, insertEfficiencyRows, indexEfficiencySourceGap,
} from '../lib/efficiencySourceLoadPersistence.js';
import type { EfficiencySourceDefinition, EfficiencyTable } from '../lib/efficiencySourceLoadPersistence.js';

const STATE_FUNCTION_YEAR: EfficiencyTable = {
  name: 'dso_state_function_year', columns: { state_code: 'text', function_code: 'text', year: 'integer', measure: 'text', amount: 'numeric' },
};

export const SOURCES = {
  'asfin': {
    requestId: 'efficiency-load-asfin', systemId: 'efficiency-asfin',
    uri: federalUris.asfin, publisher: 'U.S. Census Bureau', title: 'Federal asfin source',
    unblock: 'Verify the published source layout and controls for this period, resolve differences, then rerun the complete source.',
  },
  'aspep-payroll': {
    requestId: 'efficiency-load-aspep-payroll', systemId: 'efficiency-aspep-payroll',
    uri: federalUris.aspep, publisher: 'U.S. Census Bureau', title: 'Federal aspep-payroll source',
    unblock: 'Verify the published source layout and controls for this period, resolve differences, then rerun the complete source.',
  },
  'aspep-fte': {
    requestId: 'efficiency-load-aspep-fte', systemId: 'efficiency-aspep-fte',
    uri: federalUris.aspep, publisher: 'U.S. Census Bureau', title: 'Federal aspep-fte source',
    unblock: 'Verify the published source layout and controls for this period, resolve differences, then rerun the complete source.',
  },
} as const satisfies Record<string, EfficiencySourceDefinition>;

const stageReaders = {
  Asfin: stageFunctionSurvey,
  AspepPayroll: stageAspepPayroll,
  AspepFte: stageAspepFte,
} satisfies Record<string, (context: EfficiencyStageContext) => Promise<EfficiencyStage>>;

const INITIAL_STAGE: EfficiencyStage = { rows: {}, reconciled: false, reason: '', unblock: '', asOfDate: '' };

export class StateFunctionAggregateOwner {
  Status: 'INITIAL' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  LoadHistoryId = '';
  SourceIsReconciled = false;
  ReplacedRowCount = 0;
  StagedRowCount = 0;
  LoadError = '';
  SourceStage = INITIAL_STAGE;
  private Definition: EfficiencySourceDefinition | 'INITIAL' = 'INITIAL';
  private Archive: ReturnType<typeof createEfficiencySourceArchive> | 'INITIAL' = 'INITIAL';
  private Table: EfficiencyTable | 'INITIAL' = 'INITIAL';
  private Measure = '';
  private StagedRows: Record<string, unknown>[] = [];
  private ManifestHash = '';
  private ManifestWriteCount = 0;
  private TransactionIsOpen = false;
  private LoadHistoryIsOpen = false;
  private readonly Http = new GovernedHttpClient();

  // The injected staging readers isolate each owner/test instance.
  constructor(
    private readonly Client: pg.PoolClient,
    private readonly StageReaders = stageReaders,
  ) {}

  async LoadAsfinSnapshot() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeSourceLoad();
    this.SelectAsfinSource();
    try {
      await this.RegisterSource();
      await this.OpenLoadHistory();
      this.PrepareSourceArchive();
      await this.ReadAsfinStage();
      this.CountStagedRows();
      this.IsSourceReconciled();
      await this.IndexManifest();
      await this.BeginTransaction();
      await this.InsertSourceSnapshot();
      await this.CompleteSourceLoad();
      await this.CommitTransaction();
      this.MarkLoadSucceeded();
    } catch (error) {
      this.RecordLoadError(error);
    } finally {
      await this.CloseFailedLoad();
    }
  }

  async LoadAspepPayrollSnapshot() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeSourceLoad();
    this.SelectAspepPayrollSource();
    try {
      await this.RegisterSource();
      await this.OpenLoadHistory();
      this.PrepareSourceArchive();
      await this.ReadAspepPayrollStage();
      this.CountStagedRows();
      this.IsSourceReconciled();
      await this.IndexManifest();
      await this.BeginTransaction();
      await this.InsertSourceSnapshot();
      await this.CompleteSourceLoad();
      await this.CommitTransaction();
      this.MarkLoadSucceeded();
    } catch (error) {
      this.RecordLoadError(error);
    } finally {
      await this.CloseFailedLoad();
    }
  }

  async LoadAspepFteSnapshot() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeSourceLoad();
    this.SelectAspepFteSource();
    try {
      await this.RegisterSource();
      await this.OpenLoadHistory();
      this.PrepareSourceArchive();
      await this.ReadAspepFteStage();
      this.CountStagedRows();
      this.IsSourceReconciled();
      await this.IndexManifest();
      await this.BeginTransaction();
      await this.InsertSourceSnapshot();
      await this.CompleteSourceLoad();
      await this.CommitTransaction();
      this.MarkLoadSucceeded();
    } catch (error) {
      this.RecordLoadError(error);
    } finally {
      await this.CloseFailedLoad();
    }
  }

  private InitializeSourceLoad() {
    this.Status = 'RUNNING';
    this.LoadHistoryId = newId('LH-EFFICIENCY');
    this.SourceIsReconciled = false;
    this.ReplacedRowCount = 0;
    this.StagedRowCount = 0;
    this.LoadError = '';
    this.SourceStage = INITIAL_STAGE;
    this.Definition = 'INITIAL';
    this.Archive = 'INITIAL';
    this.Table = 'INITIAL';
    this.Measure = '';
    this.StagedRows = [];
    this.ManifestHash = '';
    this.ManifestWriteCount = 0;
    this.TransactionIsOpen = false;
    this.LoadHistoryIsOpen = false;
  }

  private SelectAsfinSource() {
    this.Definition = SOURCES['asfin'];
    this.Table = STATE_FUNCTION_YEAR;
    this.Measure = 'expenditure';
  }

  private async ReadAsfinStage() {
    if (this.Archive === 'INITIAL') return;
    this.SourceStage = await this.StageReaders.Asfin(this.Archive.context);
  }

  private SelectAspepPayrollSource() {
    this.Definition = SOURCES['aspep-payroll'];
    this.Table = STATE_FUNCTION_YEAR;
    this.Measure = 'payroll';
  }

  private async ReadAspepPayrollStage() {
    if (this.Archive === 'INITIAL') return;
    this.SourceStage = await this.StageReaders.AspepPayroll(this.Archive.context);
  }

  private SelectAspepFteSource() {
    this.Definition = SOURCES['aspep-fte'];
    this.Table = STATE_FUNCTION_YEAR;
    this.Measure = 'fte';
  }

  private async ReadAspepFteStage() {
    if (this.Archive === 'INITIAL') return;
    this.SourceStage = await this.StageReaders.AspepFte(this.Archive.context);
  }

  private async RegisterSource() {
    if (this.Definition === 'INITIAL' || this.Status !== 'RUNNING') return;
    await registerEfficiencySource(this.Client, this.Definition);
  }

  private async OpenLoadHistory() {
    if (this.Definition === 'INITIAL' || this.LoadHistoryIsOpen) return;
    // architecture-record: T1 L1 R1 ADR-002
    await InsertLoadHistory(this.Client, {
      load_history_id: this.LoadHistoryId, data_request_id: this.Definition.requestId, source_uri: this.Definition.uri,
      started_at: new Date(), load_class: 'REAL',
    });
    this.LoadHistoryIsOpen = true;
  }

  private PrepareSourceArchive() {
    if (this.Definition === 'INITIAL' || !this.LoadHistoryIsOpen) return;
    this.Archive = createEfficiencySourceArchive(this.Client, this.Definition, this.LoadHistoryId, this.Http);
  }

  private CountStagedRows() {
    if (this.Table === 'INITIAL') return;
    this.StagedRows = this.SourceStage.rows[this.Table.name] ?? [];
    this.StagedRowCount = this.StagedRows.length;
  }

  private IsSourceReconciled() {
    if (this.Archive === 'INITIAL' || this.Table === 'INITIAL' || this.Definition === 'INITIAL') return;
    if (!this.SourceStage.reconciled) {
      this.LoadError = this.SourceStage.reason || 'Federal source reconciliation failed.';
      return;
    }
    if (!isDeepStrictEqual(this.SourceStage.ruleParameters, EFFICIENCY_STAGE_RULES[this.Definition.requestId])) {
      this.LoadError = 'The stage rule parameters differ from the owner’s published rules.';
      return;
    }
    if (this.StagedRowCount === 0 || this.Archive.objects.length === 0 ||
        !/^\d{4}-\d{2}-\d{2}$/.test(this.SourceStage.asOfDate) ||
        Object.keys(this.SourceStage.rows).some(name => name !== (this.Table as EfficiencyTable).name)) {
      this.LoadError = 'The stage does not contain a complete dated source slice of the expected table.';
      return;
    }
    if (this.StagedRows.some(row => row.measure !== this.Measure)) this.LoadError = 'The stage has an unexpected source measure.';
    this.SourceIsReconciled = !this.LoadError;
  }

  private async IndexManifest() {
    if (this.Archive === 'INITIAL' || this.Archive.objects.length === 0 || this.ManifestHash || this.ManifestWriteCount > 0) return;
    this.ManifestWriteCount += 1;
    this.ManifestHash = (await this.Archive.writeManifest(this.SourceStage.ruleParameters)).contentHash;
  }

  private async BeginTransaction() {
    if (!this.SourceIsReconciled || this.LoadError || this.TransactionIsOpen) return;
    // architecture-record: T1 A1 L1 ADR-002
    await this.Client.query('BEGIN');
    this.TransactionIsOpen = true;
  }

  private async InsertSourceSnapshot() {
    if (!this.TransactionIsOpen || this.Table === 'INITIAL') return;
    this.ReplacedRowCount = await insertEfficiencyRows(this.Client, this.Table, this.LoadHistoryId, this.StagedRows);
    if (this.ReplacedRowCount !== this.StagedRowCount) {
      this.LoadError = 'The inserted row count differs from the reconciled staging count.';
    }
  }

  private async CompleteSourceLoad() {
    if (this.LoadError || !this.TransactionIsOpen || !this.LoadHistoryIsOpen) return;
    // architecture-record: T1 A1 R1 ADR-002
    await CompleteLoadHistory(this.Client, this.LoadHistoryId, {
      status: 'SUCCEEDED', row_count: this.ReplacedRowCount, content_hash: this.ManifestHash,
      as_of_date: this.SourceStage.asOfDate, notes: this.SourceStage.reason,
    }, 'RUNNING');
  }

  private async CommitTransaction() {
    if (this.LoadError || !this.TransactionIsOpen) return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.Client.query('COMMIT');
    this.TransactionIsOpen = false;
  }

  private MarkLoadSucceeded() {
    if (!this.SourceIsReconciled || this.LoadError || this.TransactionIsOpen || !this.LoadHistoryIsOpen) return;
    this.Status = 'SUCCEEDED';
    this.LoadHistoryIsOpen = false;
  }

  private RecordLoadError(error: unknown) {
    this.LoadError = RedactCredentialedUri(error instanceof Error ? error.message : String(error));
  }

  private async CloseFailedLoad() {
    if (this.Status !== 'RUNNING' || !this.LoadError) return;
    await this.RollBackTransaction();
    try {
      await this.IndexManifest();
    } catch {
      this.LoadError += ' The source archive manifest could not be retained and indexed.';
    }
    await this.FailSourceLoad();
    this.Status = 'FAILED';
    await this.RecordSourceGap();
  }

  private async RollBackTransaction() {
    if (!this.TransactionIsOpen) return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.Client.query('ROLLBACK');
    this.TransactionIsOpen = false;
    this.ReplacedRowCount = 0;
  }

  private async FailSourceLoad() {
    if (!this.LoadHistoryIsOpen) return;
    // architecture-record: T1 R1 ADR-002
    await CompleteLoadHistory(this.Client, this.LoadHistoryId, {
      status: 'FAILED', row_count: 0, notes: this.LoadError,
      ...(this.SourceStage.asOfDate ? { as_of_date: this.SourceStage.asOfDate } : {}),
      ...(this.ManifestHash ? { content_hash: this.ManifestHash } : {}),
    }, 'RUNNING');
  }

  private async RecordSourceGap() {
    if (!this.LoadHistoryIsOpen || this.Definition === 'INITIAL') return;
    await indexEfficiencySourceGap(
      this.Client, this.Definition, this.LoadHistoryId, this.LoadError, this.SourceStage.unblock || this.Definition.unblock,
    );
    this.LoadHistoryIsOpen = false;
  }
}
