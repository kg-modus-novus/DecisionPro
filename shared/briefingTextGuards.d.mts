export const PRODUCT_COMMENTARY_TERMS: readonly string[];
export const HEADLINE_JARGON_TERMS: readonly string[];
export const PROHIBITED_HEADLINE_TERMS: readonly string[];
export const EXTERNAL_PROHIBITED_TERMS: readonly string[];
export function containsAnyTextTerm(value: unknown, terms: readonly string[]): boolean;
