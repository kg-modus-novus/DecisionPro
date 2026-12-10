import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import { ResolveChainLabel } from '../atoms/ChainLabelAtoms.js';
import type { EfficiencyStage, EfficiencyStageContext } from './efficiencyStage.js';

const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-contracts-wv'];
const DIRECTORY = 'https://www.state.wv.us/admin/purchase/SWC/default.html';
const UNBLOCK = 'Confirm the statewide contract listing and change-order counts with the West Virginia Purchasing Division, then retry the directory load.';

const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'",
};

function readText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|nbsp|quot|apos|#\d+|#x[\da-f]+);/gi, (entity, key: string) => {
      if (key[0] !== '#') return HTML_ENTITIES[key.toLowerCase()] ?? entity;
      const code = key[1].toLowerCase() === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .replace(/\s+/g, ' ').trim();
}

function readTableRows(table: string): string[][] {
  return [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(([, row]) =>
    [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, cell]) => cell));
}

function readExpirationDates(cell: string, contracts: string[]): Map<string, string> {
  const datePattern = /(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s*\(([^)]*)\))?/g;
  const text = readText(cell);
  const matches = [...text.matchAll(datePattern)];
  if (!matches.length || text.replace(datePattern, '').trim()) {
    throw new Error('A statewide listing has an unrecognized expiration date.');
  }
  const expirations = new Map<string, string>();
  for (const [, month, day, year, annotation] of matches) {
    const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const timestamp = Date.parse(date);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) {
      throw new Error('A statewide listing has an invalid expiration date.');
    }
    const identifiedContracts = annotation?.match(/[A-Z0-9_]+/g) ?? [];
    const applicableContracts = identifiedContracts.length ? identifiedContracts : contracts;
    for (const contract of applicableContracts) {
      if (!contracts.includes(contract) || expirations.has(contract)) {
        throw new Error('A statewide listing has ambiguous contract expiration dates.');
      }
      expirations.set(contract, date);
    }
  }
  if (expirations.size !== contracts.length) {
    throw new Error('A statewide contract link has no matching expiration date.');
  }
  return expirations;
}

export function parseWestVirginiaContractDirectory(html: string) {
  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
    .map(([, table]) => ({ table, rows: readTableRows(table) }))
    .filter(({ rows }) => {
      const heading = rows[0]?.map(readText) ?? [];
      return heading[1] === 'Contract # and Change Orders'
        && heading[4] === 'Awarded Vendor'
        && heading[7] === 'Expiration Date'
        && heading[8] === 'Status (expiring within 90 days)';
    });
  if (tables.length !== 1) throw new Error('The statewide contracts directory table could not be identified uniquely.');
  const [{ table, rows: [, ...listings] }] = tables;
  // Count the publisher's labeled links independently of parsing the visible IDs.
  const publishedContractCount = [...table.matchAll(/\btitle=["']New Contract\b/gi)].length;
  const publishedChangeOrderCount = [...table.matchAll(/\btitle=["']Change Order\b/gi)].length;
  const loadedContracts = new Map<string, Record<string, unknown>>();
  let parsedChangeOrders = 0;
  for (const listing of listings) {
    if (listing.length !== 9) throw new Error('A statewide contract listing differs from the published column layout.');
    const contractOrders = new Map<string, Set<number>>();
    let currentContract = '';
    for (const [, attributes, body] of listing[1].matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const label = readText(body);
      const title = attributes.match(/\btitle=["']([^"']+)["']/i)?.[1] ?? '';
      if (/^New Contract\b/i.test(title) && /^[A-Z0-9][A-Z0-9_-]*$/.test(label)) {
        if (contractOrders.has(label) || loadedContracts.has(label)) {
          throw new Error('The statewide directory repeats a contract identifier.');
        }
        currentContract = label;
        contractOrders.set(label, new Set());
        continue;
      }
      const order = /^(Change Order (\d+))$/i.exec(label);
      const orders = contractOrders.get(currentContract);
      // The publisher groups order links under the owning contract. Verify the
      // link filename as a fallback for inconsistent accessibility title text.
      const href = attributes.match(/\bhref=["']([^"']+)["']/i)?.[1] ?? '';
      const linkFile = href.split('/').at(-1) ?? '';
      if (!order || !orders || !title.startsWith(order[1])
          || (!title.endsWith(currentContract) && !linkFile.startsWith(`${currentContract}_`))
          || orders.has(Number(order[2]))) {
        throw new Error('A change-order link does not reconcile to its contract.');
      }
      orders.add(Number(order[2]));
      parsedChangeOrders += 1;
    }
    const contractIds = [...contractOrders.keys()];
    if (!contractIds.length) throw new Error('A statewide listing is missing a contract link.');
    const expirations = readExpirationDates(listing[7], contractIds);
    const renewalReported = /^Contract Renewed$/i.test(readText(listing[8]));
    const vendorEntries = listing[4].split(/<br\b[^>]*>/i).map(readText).filter(Boolean);
    for (const [contract, orders] of contractOrders) {
      const vendorLabel = contractIds.length === ruleParameters.contractsPerVendorListing && vendorEntries.length === ruleParameters.vendorsPerListing
        ? ResolveChainLabel(contract, vendorEntries[0]).label
        : null;
      loadedContracts.set(contract, {
        state_code: 'WV',
        contract_id: contract,
        version: 'directory',
        agency_code: 'STATEWIDE',
        // The listing reports mandatory/permissive use and does not give an award method.
        procurement_method: null,
        amendment_number: orders.size,
        renewal_number: renewalReported ? 1 : null,
        original_value: null,
        current_value: null,
        start_date: null,
        end_date: expirations.get(contract),
        vendor_label: vendorLabel,
      });
    }
  }
  if (!publishedContractCount || Math.abs(loadedContracts.size - publishedContractCount) > ruleParameters.contractCountTolerance
      || Math.abs(parsedChangeOrders - publishedChangeOrderCount) > ruleParameters.changeOrderCountTolerance) {
    throw new Error('Staged statewide contracts or change orders differ from the published directory links.');
  }
  return {
    records: [...loadedContracts.values()],
    listingCount: listings.length,
    publishedContractCount,
    publishedChangeOrderCount,
  };
}

export async function stageWestVirginiaContracts(context: EfficiencyStageContext): Promise<EfficiencyStage> {
  let asOfDate = '';
  try {
    const response = await context.client.FetchText(DIRECTORY);
    await context.archive(response.finalUri, response.bytes);
    const updated = Date.parse(response.lastModified ?? '');
    if (!Number.isFinite(updated)) throw new Error('The directory response did not provide a last-modified date.');
    asOfDate = new Date(updated).toISOString().slice(0, 10);
    const { records, listingCount, publishedContractCount, publishedChangeOrderCount } =
      parseWestVirginiaContractDirectory(response.text);
    return {
      rows: { dso_state_contract_version: records },
      ruleParameters,
      reconciled: true,
      reason: `Matched ${publishedContractCount} contract links and ${publishedChangeOrderCount} change-order links in ${listingCount} statewide directory listings.`,
      unblock: '',
      asOfDate,
    };
  } catch (error) {
    return {
      rows: {},
      ruleParameters,
      reconciled: false,
      reason: error instanceof Error ? error.message : 'The statewide contract directory could not be staged.',
      unblock: UNBLOCK,
      asOfDate,
    };
  }
}
