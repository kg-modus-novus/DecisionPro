/**
 * Shared governed HTTP client for state-neutral OFR adapters (award grain,
 * IRS extracts, CMS HCRIS/ownership, waiver documents, Grants.gov). Extracted
 * from the throttling/backoff/user-agent controls proven in
 * xenodroid-bw/scripts/refresh-florida-public-sources.mjs so every new OFR
 * source reuses the same publisher-respecting behavior instead of a bespoke
 * fetch per adapter.
 */

// architecture-record: R1 ADR-002
const RETRY_AFTER_CAP_MS = 120_000;

const DEFAULT_USER_AGENT =
  'DecisionProOFR-DataRequest/1.0 (+https://decisionpro.io/data-requests)';

export type GovernedHttpClientOptions = {
  userAgent?: string;
  minDelayMs?: number;
  largeResponseDelayMs?: number;
  largeResponseThresholdBytes?: number;
  requestCeiling?: number;
  timeoutMs?: number;
  maxAttempts?: number;
};

function envInt(name: string, fallback: number) {
  const raw = process.env[name];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

const CREDENTIAL_QUERY_PARAMS = ['api_key', 'apikey', 'key', 'token', 'access_token'];

const CREDENTIAL_QUERY_PATTERN = new RegExp(
  `([?&](?:${CREDENTIAL_QUERY_PARAMS.join('|')})=)[^&\\s'")]+`,
  'gi',
);

/**
 * Strips known credential-bearing query parameters before a URL — or any
 * arbitrary text that might contain one embedded inside it (a nested error
 * message, an AbortError string, etc.) — is ever used in a thrown error, a
 * Gap reason, or any other text that could end up in console output, a log,
 * or an exported artifact. Every error path in this client routes text
 * through this first — a credentialed source (e.g. SAM.gov) must never leak
 * its key via a caught exception. Handles both "the whole string is a URL"
 * and "a URL is embedded somewhere in this text" cases.
 */
export function RedactCredentialedUri(text: string): string {
  if (!text) return text;
  try {
    const url = new URL(text);
    for (const param of CREDENTIAL_QUERY_PARAMS) {
      if (url.searchParams.has(param)) url.searchParams.set(param, 'REDACTED');
    }
    return url.toString();
  } catch {
    return text.replace(CREDENTIAL_QUERY_PATTERN, '$1REDACTED');
  }
}

/**
 * Business Action: GovernedHttpClient
 * Paces, retries, and hard-caps outbound requests to a public source within
 * one adapter run; never bypasses a technical or policy control.
 */
export class GovernedHttpClient {
  requestCount = 0;
  private lastRequestAt = 0;
  private readonly userAgent: string;
  private readonly minDelayMs: number;
  private readonly largeResponseDelayMs: number;
  private readonly largeResponseThresholdBytes: number;
  private readonly requestCeiling: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;

  constructor(options: GovernedHttpClientOptions = {}) {
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    // architecture-record: R1 ADR-002
    this.minDelayMs = options.minDelayMs ?? envInt('DPRO_OFR_DELAY_MS', 1200);
    // architecture-record: R1 ADR-002
    this.largeResponseDelayMs = options.largeResponseDelayMs ?? envInt('DPRO_OFR_LARGE_DELAY_MS', 4000);
    this.largeResponseThresholdBytes = options.largeResponseThresholdBytes ?? 262_144;
    this.requestCeiling = options.requestCeiling ?? envInt('DPRO_OFR_REQUEST_CEILING', 400);
    // architecture-record: R1 ADR-002
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxAttempts = options.maxAttempts ?? 3;
  }

  // architecture-record: R1 ADR-002
  private async pace() {
    const wait = Math.max(0, this.minDelayMs - (Date.now() - this.lastRequestAt));
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }

  private async FetchResponse<T>(
    uri: string,
    init: RequestInit,
    readPayload: (bytes: Buffer) => T,
    retryClientErrors: boolean,
  ) {
    const safeUri = RedactCredentialedUri(uri);
    let lastError = '';
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      // architecture-record: R1 ADR-002
      if (this.requestCount >= this.requestCeiling) {
        throw new Error(`GovernedHttpClient request ceiling reached before fetching ${safeUri}`);
      }
      await this.pace();
      // architecture-record: R1 ADR-002
      let retryDelay = attempt * 800;
      let retryable = true;
      const controller = new AbortController();
      // architecture-record: R1 ADR-002
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        this.requestCount += 1;
        this.lastRequestAt = Date.now();
        const headers = new Headers(init.headers);
        if (!headers.has('User-Agent')) headers.set('User-Agent', this.userAgent);
        const response = await fetch(uri, { ...init, headers, signal: controller.signal });
        if (response.ok) {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.byteLength > this.largeResponseThresholdBytes) {
            // architecture-record: R1 ADR-002
            await new Promise(resolve => setTimeout(resolve, this.largeResponseDelayMs));
          }
          return { payload: readPayload(bytes), bytes, finalUri: RedactCredentialedUri(response.url || uri), status: response.status,
            contentType: response.headers.get('content-type'), etag: response.headers.get('etag'),
            lastModified: response.headers.get('last-modified') };
        }
        lastError = `HTTP ${response.status}`;
        retryable = retryClientErrors || response.status === 429 || response.status >= 500;
        const after = response.headers.get('retry-after');
        if (after) {
          const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
          if (!Number.isNaN(delay)) retryDelay = Math.max(delay, retryDelay);
        }
        await response.body?.cancel();
      } catch (error) {
        // JSON parse errors may quote response content. Report only the reason, without echoing bytes.
        lastError = error instanceof SyntaxError
          ? 'Publisher returned malformed JSON'
          : RedactCredentialedUri(error instanceof Error ? error.message : String(error));
      } finally {
        clearTimeout(timer);
      }
      if (retryDelay > RETRY_AFTER_CAP_MS) {
        lastError += ' (publisher Retry-After exceeds the 120-second cap)';
        break;
      }
      if (!retryable || attempt === this.maxAttempts) break;
      if (this.requestCount < this.requestCeiling) {
        // architecture-record: R1 ADR-002
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      }
    }
    throw new Error(`Governed fetch failed for ${safeUri}: ${lastError}`);
  }

  async FetchBytes(uri: string, init: RequestInit = {}) {
    const { payload: _payload, ...response } = await this.FetchResponse(uri, init, () => undefined, false);
    return response;
  }

  async FetchJson<T = unknown>(uri: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    // Preserve OFR JSON callers' retry on malformed response bytes and client HTTP errors.
    const { payload: json, ...response } = await this.FetchResponse(
      uri, { ...init, headers }, (bytes) => JSON.parse(bytes.toString('utf8')) as T, true,
    );
    return { ...response, json };
  }

  async FetchText(uri: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has('Accept')) headers.set('Accept', 'text/html,application/xhtml+xml');
    const { payload: text, ...response } = await this.FetchResponse(
      uri, { ...init, headers }, (bytes) => bytes.toString('utf8'), true,
    );
    return { ...response, text };
  }
}
