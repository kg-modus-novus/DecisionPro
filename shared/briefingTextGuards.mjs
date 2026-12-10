export const PRODUCT_COMMENTARY_TERMS = ['decisionpro', 'the goal page', 'the product', 'now carries', 'now join', 'export', 'the room', 'dashboard', 'we built', 'this release'];
export const HEADLINE_JARGON_TERMS = ['edge', 'node', 'grain', 'cube', 'join', 'schema', 'identity-resolved', 'exact-derived', 'crosswalk', 'puf', 'rollup', 'record', 'listing'];
export const PROHIBITED_HEADLINE_TERMS = [
  'waste', 'fraud', 'breach', 'distress', 'improper', 'misconduct', 'violation', 'savings', 'abuse', 'negligen',
  'duplicat', 'excess', 'bloat', 'unnecessar', 'inefficien',
];
export const EXTERNAL_PROHIBITED_TERMS = ['doge', 'department of government efficiency'];

export function containsAnyTextTerm(value, terms) {
  if (typeof value === 'string') return terms.some((term) => value.toLowerCase().includes(term));
  return value !== null && typeof value === 'object' && Object.entries(value)
    .some(([key, child]) => containsAnyTextTerm(key, terms) || containsAnyTextTerm(child, terms));
}
