// CodeXen-Container: v1 kind=object container=SingleAuditFindingOwner owns=single-audit-finding-aggregate
import type pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { EFFICIENCY_STAGE_RULES } from '../adapters/efficiencyStageRules.js';
import { FAC_BULK_CATALOGUE, FAC_BULK_UNBLOCK, stageFederalSingleAudits } from '../adapters/federalSingleAuditBulk.js';
import { GovernedHttpClient, RedactCredentialedUri } from '../atoms/GovernedHttpClient.js';
import { CompleteLoadHistory, InsertLoadHistory, newId } from '../atoms/LoadHistoryAtoms.js';
import {
  createEfficiencySourceArchive, indexEfficiencySourceGap, insertEfficiencyRows, registerEfficiencySource,
} from '../lib/efficiencySourceLoadPersistence.js';
import type { EfficiencySourceDefinition, EfficiencyTable } from '../lib/efficiencySourceLoadPersistence.js';

export const SINGLE_AUDIT_SOURCE: EfficiencySourceDefinition = {
  requestId: 'efficiency-load-fac-single-audits', systemId: 'FAC_SINGLE_AUDIT_BULK',
  publisher: 'Federal Audit Clearinghouse', title: 'Published statewide single audits',
  uri: FAC_BULK_CATALOGUE, unblock: FAC_BULK_UNBLOCK,
};
const FAC_RULES = EFFICIENCY_STAGE_RULES['efficiency-load-fac-single-audits'];
const INITIAL_STAGE: Awaited<ReturnType<typeof stageFederalSingleAudits>> = {
  auditees: [], findings: [], controls: [], ambiguousStateAuditYears: [],
  asOfDate: '', ruleParameters: { ...FAC_RULES, publishedDownloadYears: [] },
};
const AUDITEES: EfficiencyTable = {
  name: 'dso_single_audit_auditee',
  columns: { state_code: 'text', auditee_ein: 'text', audit_year: 'integer', organization_label: 'text', report_id: 'text' },
};
const FINDINGS: EfficiencyTable = {
  name: 'dso_single_audit_finding',
  columns: {
    state_code: 'text', auditee_ein: 'text', audit_year: 'integer', aln: 'text', finding_ref: 'text',
    repeat_flag: 'boolean', prior_finding_ref: 'text', report_id: 'text', requirement_code: 'text',
  },
};
type StagedAudit = Awaited<ReturnType<typeof stageFederalSingleAudits>>;

export class SingleAuditFindingOwner {
  private readonly Http = new GovernedHttpClient({ requestCeiling: 18 });
  private Archive: { state: 'initial' } | ({ state: 'open' } & ReturnType<typeof createEfficiencySourceArchive>) =
    { state: 'initial' };
  private StagedRows: StagedAudit = INITIAL_STAGE;
  private TransactionHandle: 'INITIAL' | 'OPEN' = 'INITIAL';
  private ManifestHash = '';
  private ManifestWriteCount = 0;
  private LoadHistoryIsOpen = false;
  private PublishedControlTotal = 0;
  private ComputedControlTotal = 0;
  private SourceIsReconciled = false;
  private ReplacedAuditeeCount = 0;
  private ReplacedFindingCount = 0;
  private ReconciliationErrors: string[] = [];
  private LoadErrors: string[] = [];
  // The four publisher download slices stated here cover closed audit
  // cohorts through 2025, using each row's actual audit-year field.
  readonly AuditYears: readonly number[] = FAC_RULES.publishedDownloadYears;
  LoadHistoryId = '';
  SourceObjectCount = 0;
  AuditeeCount = 0;
  FindingCount = 0;
  Status: 'INITIAL' | 'RUNNING' | 'SUCCEEDED' | 'GAP' = 'INITIAL';
  GapReason = '';
  GapUnblock = FAC_BULK_UNBLOCK;

  // Test readers isolate staged audit controls and archives per owner.
  constructor(
    private readonly Client: pg.PoolClient,
    private readonly StagePublishedAuditFiles = stageFederalSingleAudits,
  ) {}

  async LoadSingleAuditFindingAggregate() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeSingleAuditLoad();
    try {
      await this.RegisterSingleAuditSource();
      await this.OpenSingleAuditLoadHistory();
      this.InitializeSingleAuditArchive();
      await this.ReadAndStagePublishedAuditFiles();
      this.IsSingleAuditSourceReconciled();
      await this.WriteSingleAuditArchiveManifest();
      this.CountRetainedSingleAuditSourceObjects();
      await this.BeginSingleAuditTransaction();
      await this.ReplaceSingleAuditAuditees();
      await this.ReplaceSingleAuditFindings();
      await this.IndexSingleAuditCoverageGap();
      await this.CompleteSingleAuditLoad();
      await this.CommitSingleAuditTransaction();
      this.MarkSingleAuditSucceeded();
    } catch (error) {
      this.RecordSingleAuditError(error);
    } finally {
      await this.RecordSingleAuditFailure();
    }
  }

  private InitializeSingleAuditLoad() {
    this.Archive = { state: 'initial' };
    this.StagedRows = INITIAL_STAGE;
    this.TransactionHandle = 'INITIAL';
    this.ManifestHash = '';
    this.ManifestWriteCount = 0;
    this.LoadHistoryIsOpen = false;
    this.PublishedControlTotal = 0;
    this.ComputedControlTotal = 0;
    this.SourceIsReconciled = false;
    this.ReplacedAuditeeCount = 0;
    this.ReplacedFindingCount = 0;
    this.ReconciliationErrors = [];
    this.LoadErrors = [];
    this.LoadHistoryId = newId(`efficiency-fac-audit-${new Date().toISOString().replace(/:/g, '')}`);
    this.SourceObjectCount = 0;
    this.AuditeeCount = 0;
    this.FindingCount = 0;
    this.Status = 'RUNNING';
    this.GapReason = '';
    this.GapUnblock = FAC_BULK_UNBLOCK;
  }

  private async RegisterSingleAuditSource() {
    if (this.Status !== 'RUNNING') return;
    await registerEfficiencySource(this.Client, SINGLE_AUDIT_SOURCE);
  }

  private async OpenSingleAuditLoadHistory() {
    if (this.Status !== 'RUNNING' || !this.LoadHistoryId) return;
    // architecture-record: T1 L1 R1 ADR-002
    await InsertLoadHistory(this.Client, {
      load_history_id: this.LoadHistoryId,
      data_request_id: SINGLE_AUDIT_SOURCE.requestId,
      started_at: new Date(),
      source_uri: SINGLE_AUDIT_SOURCE.uri,
      load_class: 'REAL',
    });
    this.LoadHistoryIsOpen = true;
  }

  private InitializeSingleAuditArchive() {
    if (this.Status !== 'RUNNING' || !this.LoadHistoryIsOpen) return;
    this.Archive = { state: 'open', ...createEfficiencySourceArchive(this.Client, SINGLE_AUDIT_SOURCE, this.LoadHistoryId, this.Http) };
  }

  private async ReadAndStagePublishedAuditFiles() {
    if (this.Archive.state !== 'open' || this.AuditYears.length === 0) return;
    this.StagedRows = await this.StagePublishedAuditFiles(this.Archive.context, this.AuditYears);
  }

  private IsSingleAuditSourceReconciled() {
    this.AuditeeCount = this.StagedRows.auditees.length;
    this.FindingCount = this.StagedRows.findings.length;
    this.PublishedControlTotal = this.StagedRows.controls.reduce((sum, control) => sum + control.publishedFindingCount, 0);
    this.ComputedControlTotal = this.StagedRows.controls.reduce((sum, control) => sum + control.parsedFindingCount, 0);
    this.SourceIsReconciled = this.Archive.state === 'open' &&
      isDeepStrictEqual(this.StagedRows.ruleParameters, FAC_RULES) &&
      isDeepStrictEqual(this.StagedRows.controls.map(control => control.year), this.AuditYears) &&
      /^\d{4}-\d{2}-\d{2}$/.test(this.StagedRows.asOfDate) &&
      this.Archive.objects.length === this.AuditYears.length * 3 && this.AuditeeCount > 0 &&
      this.ComputedControlTotal === this.PublishedControlTotal;
    if (!this.SourceIsReconciled) {
      this.ReconciliationErrors.push('FAC files, stage rules or findings did not reconcile to the published statewide award records.');
      this.GapReason = this.ReconciliationErrors.join(' ');
    }
  }

  private async WriteSingleAuditArchiveManifest() {
    if (this.Archive.state !== 'open' || !this.Archive.objects.length || this.ManifestHash || this.ManifestWriteCount > 0) return;
    this.ManifestWriteCount += 1;
    this.ManifestHash = (await this.Archive.writeManifest(this.StagedRows.ruleParameters)).contentHash;
    if (!/^[a-f\d]{64}$/i.test(this.ManifestHash)) {
      this.GapReason = 'The FAC archive manifest lacks a SHA-256 digest.';
    }
  }

  private CountRetainedSingleAuditSourceObjects() {
    this.SourceObjectCount = this.Archive.state === 'open' ? this.Archive.objects.length + (this.ManifestHash ? 1 : 0) : 0;
  }

  private async BeginSingleAuditTransaction() {
    if (!this.SourceIsReconciled || this.GapReason || this.TransactionHandle !== 'INITIAL') return;
    // architecture-record: T1 A1 L1 ADR-002
    await this.Client.query('BEGIN');
    this.TransactionHandle = 'OPEN';
  }

  private async ReplaceSingleAuditAuditees() {
    if (this.GapReason || this.TransactionHandle !== 'OPEN') return;
    this.ReplacedAuditeeCount = await insertEfficiencyRows(this.Client, AUDITEES, this.LoadHistoryId, this.StagedRows.auditees);
    if (this.ReplacedAuditeeCount !== this.AuditeeCount) this.GapReason = 'The staged and stored audit report counts differed.';
  }

  private async ReplaceSingleAuditFindings() {
    if (this.GapReason || this.TransactionHandle !== 'OPEN') return;
    this.ReplacedFindingCount = await insertEfficiencyRows(this.Client, FINDINGS, this.LoadHistoryId, this.StagedRows.findings);
    if (this.ReplacedFindingCount !== this.FindingCount) this.GapReason = 'The staged and stored single-audit result counts differed.';
  }

  private async CompleteSingleAuditLoad() {
    if (this.GapReason || this.TransactionHandle !== 'OPEN') return;
    // architecture-record: T1 A1 R1 ADR-002
    await CompleteLoadHistory(this.Client, this.LoadHistoryId, {
      status: 'SUCCEEDED', row_count: this.ReplacedAuditeeCount + this.ReplacedFindingCount,
      as_of_date: this.StagedRows.asOfDate, content_hash: this.ManifestHash, notes: JSON.stringify({
        controls: this.StagedRows.controls, ambiguousStateAuditYears: this.StagedRows.ambiguousStateAuditYears,
      }),
    }, 'RUNNING');
  }

  private async IndexSingleAuditCoverageGap() {
    if (this.GapReason || this.TransactionHandle !== 'OPEN' || this.StagedRows.ambiguousStateAuditYears.length === 0) return;
    await indexEfficiencySourceGap(this.Client, SINGLE_AUDIT_SOURCE, this.LoadHistoryId,
      'Some state audit years have competing accepted filings and were withheld from the series.',
      'Confirm the official statewide report ID or use the Clearinghouse’s confirmed resubmission links.');
  }

  private async CommitSingleAuditTransaction() {
    if (this.GapReason || this.TransactionHandle !== 'OPEN') return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.Client.query('COMMIT');
    this.TransactionHandle = 'INITIAL';
  }

  private async RollBackSingleAuditTransaction() {
    if (this.TransactionHandle !== 'OPEN') return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.Client.query('ROLLBACK');
    this.TransactionHandle = 'INITIAL';
  }

  private MarkSingleAuditSucceeded() {
    if (!this.SourceIsReconciled || this.GapReason || this.TransactionHandle !== 'INITIAL' || !this.LoadHistoryIsOpen) return;
    this.Status = 'SUCCEEDED';
    this.LoadHistoryIsOpen = false;
  }

  private RecordSingleAuditError(error: unknown) {
    this.LoadErrors.push(RedactCredentialedUri(error instanceof Error ? error.message : String(error)));
    this.GapReason = this.LoadErrors.join(' ');
  }

  private async RecordSingleAuditFailure() {
    if (this.Status !== 'RUNNING' || !this.GapReason) return;
    await this.RollBackSingleAuditTransaction();
    try {
      await this.WriteSingleAuditArchiveManifest();
    } catch {
      this.GapReason += ' The source archive manifest could not be retained and indexed.';
    }
    this.CountRetainedSingleAuditSourceObjects();
    await this.CloseFailedSingleAuditLoad();
    this.Status = 'GAP';
    await this.IndexFailedSingleAuditSource();
    this.AuditeeCount = 0;
    this.FindingCount = 0;
  }

  private async IndexFailedSingleAuditSource() {
    if (!this.LoadHistoryIsOpen || !this.GapReason) return;
    await indexEfficiencySourceGap(this.Client, SINGLE_AUDIT_SOURCE, this.LoadHistoryId, this.GapReason, this.GapUnblock);
    this.LoadHistoryIsOpen = false;
  }

  private async CloseFailedSingleAuditLoad() {
    if (!this.LoadHistoryIsOpen || !this.GapReason) return;
    // architecture-record: T1 A1 R1 ADR-002
    await CompleteLoadHistory(this.Client, this.LoadHistoryId, {
      status: 'FAILED', row_count: 0, notes: this.GapReason,
      ...(this.ManifestHash ? { content_hash: this.ManifestHash } : {}),
    }, 'RUNNING');
  }
}
