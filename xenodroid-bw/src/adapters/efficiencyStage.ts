import type { GovernedHttpClient } from '../atoms/GovernedHttpClient.js';

import type { EfficiencyRuleParameters } from './efficiencyStageRules.js';

export interface EfficiencyStageContext {
  client: GovernedHttpClient;
  archive: (sourceUri: string, bytes: Buffer) => Promise<string>;
}

export interface EfficiencyStage {
  rows: Record<string, Record<string, unknown>[]>;
  reconciled: boolean;
  ruleParameters?: EfficiencyRuleParameters;
  reason: string;
  unblock: string;
  asOfDate: string;
}
