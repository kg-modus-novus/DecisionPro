/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App.jsx';
import { efficiencyPackHref } from '../workspaceLinks.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(async () => {
  await import('../../components/EfficiencyPackPage.jsx');
});

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  document.body.innerHTML = '';
});

describe('Efficiency Analysis workspace entry', () => {
  it.each([
    ['KY', 'Kentucky'],
    ['FL', 'Florida'],
    ['WV', 'West Virginia'],
  ])('renders the %s pack through its share link', async (stateCode, stateName) => {
    window.history.replaceState(null, '', efficiencyPackHref(stateCode));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<App />));
      const pack = host.querySelector(`.efficiency-pack[data-product-state="${stateCode}"]`);
      expect(pack).toBeTruthy();
      expect(pack.querySelector('h2').textContent).toBe(`${stateName} sample pack`);
      expect(pack.querySelector('[aria-current="page"]').textContent).toBe(stateName);
      expect(pack.querySelectorAll('nav a')).toHaveLength(3);
      expect(pack.querySelectorAll('section.efficiency-section')).toHaveLength(6);
      expect(pack.textContent).not.toMatch(/doge/i);
      expect(pack.closest('.app-shell')).not.toBeNull();
      expect(host.querySelector('.topbar').textContent).toContain('DecisionPro ' + stateName);
      expect(host.querySelector('.footer').textContent).toContain('A product of XenoDroid Inc.');
      expect(pack.querySelectorAll('.efficiency-coverage-table tbody tr')).toHaveLength(6);
      expect(pack.textContent).toContain('Not run: inputs not reconciled');

      const summaries = Array.from(pack.querySelectorAll('summary'));
      const gap = summaries.find((summary) => summary.textContent === 'What would unblock this').parentElement;
      const ledger = summaries.find((summary) => summary.textContent === 'Claim ledger').parentElement;
      await act(async () => {
        for (const details of [gap, ledger]) {
          details.open = true;
          details.dispatchEvent(new Event('toggle'));
        }
      });
      expect(gap.querySelector('.efficiency-gap').textContent).toBeTruthy();
      expect(ledger.querySelector('.efficiency-claim').textContent).toContain('Open for review');
      expect(ledger.textContent).not.toMatch(/Input loads|LH-EFFICIENCY|Source archive objects|\.raw|manifest\.json|Grade reviewer/i);
      expect(Boolean(pack.querySelector('#efficiency-calibration-title'))).toBe(stateCode === 'FL');
      if (stateCode === 'FL') expect(pack.querySelector('.efficiency-calibration').textContent).toContain('Self-reported budget comparison');
      if (stateCode === 'WV') {
        expect(host.querySelector('.left-nav').textContent).toContain('Efficiency Analysis');
        expect(host.querySelector('.left-nav').textContent).not.toMatch(/Operational intelligence|Legislative Analysis|Evidence Rooms/);
      }
    } finally {
      act(() => root.unmount());
    }
  });
});
