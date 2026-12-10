import { useState } from 'react';
import { EfficiencyPackPresentation } from '../lib/efficiency/efficiencyPackProgram.js';
import { efficiencyPackHref } from '../lib/workspaceLinks.js';
import { PageTitleWithBack } from './ContentBackBar.jsx';
import './efficiencyPackPage.css';

function EvidenceValue({ value }) {
  if (Array.isArray(value)) {
    return value.length > 0 && <ul>{value.map((item, index) => <li key={index}><EvidenceValue value={item} /></li>)}</ul>;
  }
  if (value !== null && typeof value === 'object') {
    return <dl>{Object.entries(value).map(([label, item]) => (
      <div key={label}>
        <dt>{label.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ')}</dt>
        <dd><EvidenceValue value={item} /></dd>
      </div>
    ))}</dl>;
  }
  return String(value ?? '');
}

function EvidenceDetails({ title, children }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title}</summary>
      {open && children}
    </details>
  );
}

function Candidate({ candidate, featured = false }) {
  const { claim } = candidate;
  return (
    <article className={`efficiency-candidate${featured ? ' efficiency-feature' : ''}`}>
      <div className="efficiency-metadata">
        <span>{featured ? candidate.methodTitle : 'Review candidate'}</span>
        <span>{candidate.gradeLabel}</span>
        {candidate.benchmarkLabel && <span>{candidate.benchmarkLabel}</span>}
      </div>
      <h4>{candidate.headline}</h4>
      {candidate.rangeNote && <p>{candidate.rangeNote}</p>}
      {claim.limits.length > 0 && <ul className="efficiency-limits">{claim.limits.map((limit) => <li key={limit}>{limit}</li>)}</ul>}
      <dl className="efficiency-citations">
        <div><dt>Period</dt><dd>{candidate.period}</dd></div>
        <div><dt>As of</dt><dd><time dateTime={candidate.asOfDate}>{candidate.asOfDate}</time></dd></div>
        <div>
          <dt>Sources</dt>
          <dd>{candidate.sources.map(({ href, label }) => <a key={href} href={href}>{label}</a>)}</dd>
        </div>
      </dl>
      <EvidenceDetails title="Claim ledger">
        <dl className="efficiency-claim">
          <div><dt>Status</dt><dd>{candidate.statusLabel}</dd></div>
          {claim.formula && <div><dt>Formula</dt><dd>{claim.formula}</dd></div>}
          {claim.valueBasis && <div><dt>Value basis</dt><dd>{claim.valueBasis}</dd></div>}
          {claim.figure.length > 0 && (
            <div>
              <dt>Figure</dt>
              <dd><dl>{claim.figure.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></dd>
            </div>
          )}
          {claim.reconciliation.length > 0 && (
            <div><dt>Reconciliation</dt><dd><EvidenceValue value={claim.reconciliation} /></dd></div>
          )}
        </dl>
      </EvidenceDetails>
    </article>
  );
}

function PackSection({ section }) {
  return (
    <section className="efficiency-section" aria-labelledby={`efficiency-${section.methodCode}`}>
      <h3 id={`efficiency-${section.methodCode}`}>{section.title}</h3>
      {section.coverage && <p className="efficiency-coverage">{section.coverage}</p>}
      {section.additionalCandidates.length > 0 && (
        <EvidenceDetails title={section.additionalCandidatesLabel}>
          {section.additionalCandidates.map((candidate) => <Candidate key={candidate.id} candidate={candidate} />)}
        </EvidenceDetails>
      )}
      {section.gaps.length > 0 && (
        <EvidenceDetails title="What would unblock this">
          {section.gaps.map((gap) => (
            <div className="efficiency-gap" key={gap.gapCode}>
              <p>{gap.reason}</p>
              <p>{gap.unblockPath}</p>
            </div>
          ))}
        </EvidenceDetails>
      )}
      {section.emptyMessage && <p className="efficiency-coverage">{section.emptyMessage}</p>}
    </section>
  );
}

function CalibrationSection({ section }) {
  return (
    <section className="efficiency-pack-block" aria-labelledby="efficiency-calibration-title">
      <h3 id="efficiency-calibration-title">{section.title}</h3>
      <div className="efficiency-section efficiency-calibration">
        <p className="efficiency-coverage">{section.coverage}</p>
        <div className="efficiency-grid">
          <div>
            <h4>Self-reported budget comparison</h4>
            <p>{section.publisherComparison}</p>
          </div>
          <div>
            <h4>Reproduced from printed inputs</h4>
            <p>{section.reproducedComparison}</p>
          </div>
        </div>
        <ul className="efficiency-limits">{section.limits.map((limit) => <li key={limit}>{limit}</li>)}</ul>
        <dl className="efficiency-citations">
          <div><dt>Confidence</dt><dd>{section.gradeLabel}</dd></div>
          <div><dt>Period</dt><dd>{section.period}</dd></div>
          <div><dt>As of</dt><dd><time dateTime={section.asOfDate}>{section.asOfDate}</time></dd></div>
          <div><dt>Source</dt><dd><a href={section.sourceUri}>{section.sourceName}</a></dd></div>
        </dl>
      </div>
    </section>
  );
}

function CoverageTable({ rows }) {
  return (
    <section className="efficiency-pack-block" aria-labelledby="efficiency-coverage-title">
      <h3 id="efficiency-coverage-title">Coverage</h3>
      <div className="efficiency-coverage-table">
        <table aria-labelledby="efficiency-coverage-title">
          <thead><tr><th scope="col">Method</th><th scope="col">Evidence</th><th scope="col">Candidates</th></tr></thead>
          <tbody>{rows.map((row) => (
            <tr key={row.methodCode}>
              <th scope="row">{row.title}</th>
              <td>{row.status}{row.detail && <span>{row.detail}</span>}</td>
              <td>{row.candidateCount}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}

export default function EfficiencyPackPage({ stateCode, onBack = null }) {
  const pack = new EfficiencyPackPresentation(stateCode);
  pack.PresentEfficiencyPack();
  return (
    <main className="main efficiency-pack" data-product-state={stateCode}>
      <PageTitleWithBack onBack={onBack} backTitle={onBack ? 'Open state products' : null}>
        <p className="sap-alp-eyebrow">Efficiency Analysis</p>
        <h2>{pack.StateName} sample pack</h2>
        <p>Review candidates and evidence gaps for state government spending, staffing, contracts and audits.</p>
      </PageTitleWithBack>
      <nav className="efficiency-state-links" aria-label="Efficiency Analysis state packs">
        {pack.PackStates.map(({ code, name, active }) => (
          <a key={code} href={efficiencyPackHref(code)} aria-current={active ? 'page' : undefined}>{name}</a>
        ))}
      </nav>
      {pack.FeaturedCandidates.length > 0 && (
        <section className="efficiency-pack-block" aria-labelledby="efficiency-candidate-title">
          <h3 id="efficiency-candidate-title">Review candidates</h3>
          <div className="efficiency-grid">
            {pack.FeaturedCandidates.map((candidate) => <Candidate key={candidate.id} candidate={candidate} featured />)}
          </div>
        </section>
      )}
      <CoverageTable rows={pack.CoverageRows} />
      {pack.CalibrationSections.map((section) => <CalibrationSection key={section.title} section={section} />)}
      <section className="efficiency-pack-block" aria-labelledby="efficiency-method-title">
        <h3 id="efficiency-method-title">Methods and evidence</h3>
        <div className="efficiency-grid">
          {pack.PackSections.map((section) => <PackSection key={section.methodCode} section={section} />)}
        </div>
      </section>
    </main>
  );
}
