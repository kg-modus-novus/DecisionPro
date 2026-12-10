import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { FloridaBudgetComparisonOwner } from './FloridaBudgetComparisonOwner.js';

test('reads the verified publisher evidence and reproduces its rounded-rate comparison', () => {
  const owner = new FloridaBudgetComparisonOwner();
  owner.ReadFloridaBudgetComparison();
  assert.equal(owner.Status, 'SUCCEEDED');
  assert.match(owner.BudgetComparison.sourceName, /printed page 4 \(PDF page 6\)/);
  assert.match(owner.BudgetComparison.publisherComparison, /self-reported \$126\.69 billion/);
  assert.match(owner.BudgetComparison.reproducedComparison, /\$126\.73 billion, about \$40 million above/);
  assert.match(owner.BudgetComparison.coverage, /statewide budget illustration/);
});

test('an unverified transcription cannot contribute a Florida comparison', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'florida-budget-evidence-'));
  try {
    const evidencePath = path.join(temp, 'altered.json');
    await fs.writeFile(evidencePath, '{"startingBudgetBillions": 93}');
    const owner = new FloridaBudgetComparisonOwner(pathToFileURL(evidencePath));
    owner.ReadFloridaBudgetComparison();
    assert.equal(owner.Status, 'FAILED');
    assert.equal(owner.BudgetComparison.publisherComparison, '');
    assert.match(owner.ErrorMessage, /verified evidence hash/);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
