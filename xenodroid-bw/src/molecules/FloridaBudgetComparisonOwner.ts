// CodeXen-Container: v1 kind=object container=FloridaBudgetComparisonOwner owns=florida-budget-comparison
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

interface PublishedBudgetEvidence {
  sourceUri: string;
  sourceName: string;
  printedPage: number;
  pdfPage: number;
  publisherDate: string;
  verifiedOn: string;
  publisherDocumentSha256: string;
  startingPeriod: string;
  comparisonPeriod: string;
  startingBudgetBillions: number;
  populationFactor: number;
  inflationFactor: number;
  publisherBaselineBillions: number;
  proposedBudgetBillions: number;
  publisherDifferenceBillions: number;
}

const INITIAL_EVIDENCE: PublishedBudgetEvidence = {
  sourceUri: '', sourceName: '', printedPage: 0, pdfPage: 0, publisherDate: '', verifiedOn: '',
  publisherDocumentSha256: '', startingPeriod: '', comparisonPeriod: '', startingBudgetBillions: 0,
  populationFactor: 0, inflationFactor: 0, publisherBaselineBillions: 0, proposedBudgetBillions: 0,
  publisherDifferenceBillions: 0,
};

const INITIAL_COMPARISON = {
  sourceName: '', sourceUri: '', period: '', asOfDate: '',
  publisherComparison: '', reproducedComparison: '', coverage: '', limits: [] as string[],
};

const RECORDED_EVIDENCE = new URL('../../evidence/florida-budget-comparison.json', import.meta.url);
const EVIDENCE_SHA256 = '0e7d840ae44a713a0b4b5a8dd3c1f133d0bbb60ca184a19d829e0178d8b8d774';

export class FloridaBudgetComparisonOwner {
  Status: 'INITIAL' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  BudgetComparison = INITIAL_COMPARISON;
  ErrorMessage = '';
  private EvidenceText = '';
  private EvidenceDigest = '';
  private Evidence = INITIAL_EVIDENCE;
  private ReproducedBaselineBillions = 0;
  private DifferenceMillions = 0;

  // The test path isolates altered evidence from the retained publisher transcription.
  constructor(private readonly EvidenceFile = RECORDED_EVIDENCE) {}

  ReadFloridaBudgetComparison() {
    this.InitializeRead();
    try {
      this.ReadRecordedEvidence();
      this.CalculateEvidenceDigest();
      this.ParseVerifiedEvidence();
      this.CalculateReproducedBaseline();
      this.FormatPublicComparison();
    } catch (error) {
      this.RecordReadError(error);
    } finally {
      this.RecordReadStatus();
    }
  }

  private InitializeRead() {
    this.Status = 'INITIAL';
    this.BudgetComparison = INITIAL_COMPARISON;
    this.ErrorMessage = '';
    this.EvidenceText = '';
    this.EvidenceDigest = '';
    this.Evidence = INITIAL_EVIDENCE;
    this.ReproducedBaselineBillions = 0;
    this.DifferenceMillions = 0;
  }

  private ReadRecordedEvidence() {
    if (!this.EvidenceFile) return;
    this.EvidenceText = readFileSync(this.EvidenceFile, 'utf8');
    if (!this.EvidenceText) this.ErrorMessage = 'The Florida budget comparison has no retained evidence.';
  }

  private CalculateEvidenceDigest() {
    if (!this.EvidenceText || this.ErrorMessage) return;
    // Canonical line endings let the same recorded evidence verify in Windows and CI checkouts.
    this.EvidenceDigest = createHash('sha256').update(this.EvidenceText.replace(/\r\n/g, '\n')).digest('hex');
  }

  private ParseVerifiedEvidence() {
    if (this.ErrorMessage) return;
    if (this.EvidenceDigest !== EVIDENCE_SHA256) {
      this.ErrorMessage = 'The recorded Florida budget comparison does not match its verified evidence hash.';
      return;
    }
    this.Evidence = JSON.parse(this.EvidenceText) as PublishedBudgetEvidence;
  }

  private CalculateReproducedBaseline() {
    if (this.ErrorMessage) return;
    this.ReproducedBaselineBillions =
      this.Evidence.startingBudgetBillions * this.Evidence.populationFactor * this.Evidence.inflationFactor;
    this.DifferenceMillions = Math.round((this.ReproducedBaselineBillions - this.Evidence.publisherBaselineBillions) * 1000);
  }

  private FormatPublicComparison() {
    if (this.ErrorMessage) return;
    this.BudgetComparison = {
      sourceName: `${this.Evidence.sourceName}, printed page ${this.Evidence.printedPage} (PDF page ${this.Evidence.pdfPage})`,
      sourceUri: this.Evidence.sourceUri,
      period: `${this.Evidence.startingPeriod} to ${this.Evidence.comparisonPeriod}`,
      asOfDate: this.Evidence.verifiedOn,
      publisherComparison: `Florida’s state efficiency office gives a self-reported $${this.Evidence.publisherBaselineBillions.toFixed(2)} billion indexed baseline and a $${this.Evidence.proposedBudgetBillions.toFixed(2)} billion proposed budget, a difference of $${this.Evidence.publisherDifferenceBillions.toFixed(2)} billion.`,
      reproducedComparison: `Applying the published rates gives $${this.Evidence.startingBudgetBillions.toFixed(2)} billion × ${this.Evidence.populationFactor} × ${this.Evidence.inflationFactor} = $${this.ReproducedBaselineBillions.toFixed(2)} billion, about $${this.DifferenceMillions} million above the published baseline.`,
      coverage: 'The arithmetic uses the statewide budget illustration in a report on local governments.',
      limits: [
        'The printed growth rates are rounded. Explaining the difference requires the underlying unrounded inputs.',
        'The report compares proposed budgets. The state-function screens use reported outlays. The illustration provides no case-level basis for evaluating those screens.',
      ],
    };
  }

  private RecordReadStatus() {
    this.Status = this.ErrorMessage ? 'FAILED' : 'SUCCEEDED';
  }

  private RecordReadError(error: unknown) {
    this.ErrorMessage = error instanceof SyntaxError
      ? 'The verified Florida budget comparison could not be parsed.'
      : 'The verified Florida budget comparison could not be read.';
  }
}
