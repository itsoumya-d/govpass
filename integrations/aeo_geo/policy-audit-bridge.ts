// Adapter integrating GovPass intake reconciliation with aeo_geo public search/crawl HTTP APIs.

import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationOptions,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '@/lib/intake-reconciliation';

export type AeoGeoErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_INPUT'
  | 'API_ERROR'
  | 'MALFORMED_RESPONSE';

export class AeoGeoBridgeError extends Error {
  readonly code: AeoGeoErrorCode;

  constructor(code: AeoGeoErrorCode, message: string) {
    super(message);
    this.name = 'AeoGeoBridgeError';
    this.code = code;
  }
}

export interface AeoGeoDiscoveredPage {
  url: string;
  type: string;
  status: string;
}

export interface AeoGeoScrapedPage {
  url: string;
  markdown: string;
  metadata: Record<string, unknown>;
}

export interface AeoGeoVisibilityQuery {
  query: string;
  domain: string;
  platform?: string;
}

export interface AeoGeoVisibilityResult {
  platform: string;
  rank: number;
  citationFound: boolean;
  sentiment: number;
}

export interface AeoGeoPublicClient {
  discoverPages(websiteUrl: string): Promise<AeoGeoDiscoveredPage[]>;
  scrapePage(url: string): Promise<{ markdown: string; metadata: Record<string, unknown> }>;
  checkVisibilityBatch(checks: AeoGeoVisibilityQuery[]): Promise<AeoGeoVisibilityResult[]>;
}

export interface PortalAuditOptions {
  maxPages?: number;
  programKeywords?: string[];
  platform?: string;
  reconciliationOptions?: ReconciliationOptions;
}

export interface PortalAuditResult {
  reconciliation: ReconciliationResult;
  discoveredPages: AeoGeoDiscoveredPage[];
  scrapedPages: AeoGeoScrapedPage[];
  queriesChecked: AeoGeoVisibilityQuery[];
  visibilityResults: AeoGeoVisibilityResult[];
  guidanceCoverageScore: number;
  averageSentiment: number;
}

const MAX_VISIBILITY_BATCH = 12;

const FIELD_QUERY_MAP: Record<string, string> = {
  annualIncome: 'income tolerance variance',
  state: 'state residency verification',
  taxYear: 'tax year documentation',
  evidenceList: 'missing applicant documents',
};

function cleanDomain(input: string): string {
  const normalized = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  return new URL(normalized).hostname.replace(/^www\./, '');
}

/**
 * Create a client calling aeo_geo's public REST API (`/api/ai-audit` and `/api/crawl-site`)
 * without copying aeo_geo parsing or inference logic into GovPass.
 */
export function createHttpAeoGeoClient(
  baseUrl: string,
  options: { fetchFn?: typeof fetch; timeoutMs?: number } = {}
): AeoGeoPublicClient {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  if (!trimmed) {
    throw new AeoGeoBridgeError('INVALID_CONFIG', 'baseUrl for aeo_geo service must be non-empty');
  }
  let origin: string;
  try {
    origin = new URL(trimmed).toString().replace(/\/+$/, '');
  } catch {
    throw new AeoGeoBridgeError('INVALID_CONFIG', `invalid aeo_geo baseUrl: '${baseUrl}'`);
  }

  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15000;

  async function postJson<T>(route: string, body: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let resp: Response;
    try {
      resp = await fetchImpl(`${origin}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AeoGeoBridgeError('API_ERROR', `aeo_geo request to ${route} failed: ${msg}`);
    } finally {
      clearTimeout(timer);
    }

    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      throw new AeoGeoBridgeError('API_ERROR', `aeo_geo ${route} returned HTTP ${resp.status}: ${detail}`);
    }
    try {
      return (await resp.json()) as T;
    } catch {
      throw new AeoGeoBridgeError('MALFORMED_RESPONSE', `aeo_geo ${route} returned invalid JSON`);
    }
  }

  return {
    async discoverPages(websiteUrl: string) {
      const data = await postJson<unknown>('/api/ai-audit', {
        action: 'DISCOVER',
        payload: { url: websiteUrl },
      });
      if (!Array.isArray(data)) {
        throw new AeoGeoBridgeError('MALFORMED_RESPONSE', 'aeo_geo DISCOVER must return a page array');
      }
      return data as AeoGeoDiscoveredPage[];
    },

    async scrapePage(url: string) {
      const payload = await postJson<{ success?: boolean; data?: { markdown?: string; metadata?: Record<string, unknown> } }>(
        '/api/crawl-site',
        { action: 'SCRAPE', url }
      );
      if (!payload || typeof payload.data !== 'object' || typeof payload.data?.markdown !== 'string') {
        throw new AeoGeoBridgeError('MALFORMED_RESPONSE', 'aeo_geo SCRAPE must return { data: { markdown } }');
      }
      return {
        markdown: payload.data.markdown,
        metadata: payload.data.metadata ?? {},
      };
    },

    async checkVisibilityBatch(checks: AeoGeoVisibilityQuery[]) {
      if (checks.length === 0) return [];
      const data = await postJson<unknown>('/api/ai-audit', {
        action: 'CHECK_VISIBILITY_BATCH',
        payload: { checks: checks.slice(0, MAX_VISIBILITY_BATCH) },
      });
      if (!Array.isArray(data)) {
        throw new AeoGeoBridgeError('MALFORMED_RESPONSE', 'aeo_geo CHECK_VISIBILITY_BATCH must return an array');
      }
      return data as AeoGeoVisibilityResult[];
    },
  };
}

/** Build deduplicated visibility queries capped at aeo_geo's 12-item CHECK_VISIBILITY_BATCH limit. */
export function buildPortalVerificationChecks(
  reconciliation: ReconciliationResult,
  domain: string,
  keywords: string[] = [],
  platform = 'Gemini'
): AeoGeoVisibilityQuery[] {
  const seen = new Set<string>();
  const rawTerms: string[] = [];

  for (const item of reconciliation.discrepancies) {
    const mapped = FIELD_QUERY_MAP[item.field] ?? item.field.trim();
    if (mapped) rawTerms.push(mapped);
  }
  for (const kw of keywords) {
    if (typeof kw === 'string' && kw.trim()) rawTerms.push(kw.trim());
  }
  if (rawTerms.length === 0) {
    rawTerms.push('eligibility verification guidance');
  }

  const queries: AeoGeoVisibilityQuery[] = [];
  for (const q of rawTerms) {
    const key = q.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push({ query: q, domain, platform });
    if (queries.length >= MAX_VISIBILITY_BATCH) break;
  }
  return queries;
}

/** Reconcile applicant intake and audit official portal document/citation coverage via aeo_geo. */
export async function reconcileAndAuditGuidanceWithAeoGeo(
  profile: DeclaredProfile,
  evidence: ExtractedEvidence[],
  websiteUrl: string,
  client: AeoGeoPublicClient,
  options: PortalAuditOptions = {}
): Promise<PortalAuditResult> {
  if (!profile || typeof profile.applicantId !== 'string' || !profile.applicantId.trim()) {
    throw new AeoGeoBridgeError('INVALID_INPUT', 'profile.applicantId must be a non-empty string');
  }
  if (!websiteUrl || typeof websiteUrl !== 'string' || !websiteUrl.trim()) {
    throw new AeoGeoBridgeError('INVALID_INPUT', 'websiteUrl must be non-empty');
  }
  if (
    !client ||
    typeof client.discoverPages !== 'function' ||
    typeof client.scrapePage !== 'function' ||
    typeof client.checkVisibilityBatch !== 'function'
  ) {
    throw new AeoGeoBridgeError(
      'INVALID_INPUT',
      'client must implement discoverPages, scrapePage, and checkVisibilityBatch'
    );
  }

  const maxPages = options.maxPages ?? 4;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new AeoGeoBridgeError('INVALID_INPUT', `maxPages must be a positive integer, got ${maxPages}`);
  }

  const reconciliation = reconcileIntakeRecord(profile, evidence, options.reconciliationOptions);
  const discoveredPages = await client.discoverPages(websiteUrl.trim());
  const selectedPages = discoveredPages.slice(0, maxPages);

  if (selectedPages.length === 0) {
    return {
      reconciliation,
      discoveredPages: [],
      scrapedPages: [],
      queriesChecked: [],
      visibilityResults: [],
      guidanceCoverageScore: 0,
      averageSentiment: 0,
    };
  }

  const scrapedPages: AeoGeoScrapedPage[] = [];
  for (const page of selectedPages) {
    const scraped = await client.scrapePage(page.url);
    scrapedPages.push({ url: page.url, markdown: scraped.markdown, metadata: scraped.metadata });
  }

  const domain = cleanDomain(websiteUrl.trim());
  const queriesChecked = buildPortalVerificationChecks(
    reconciliation,
    domain,
    options.programKeywords ?? [],
    options.platform ?? 'Gemini'
  );
  const visibilityResults = await client.checkVisibilityBatch(queriesChecked);

  const combinedText = scrapedPages.map((p) => p.markdown.toLowerCase()).join('\n');
  const coveredQueries = queriesChecked.filter((q) => combinedText.includes(q.query.toLowerCase())).length;
  const citedCount = visibilityResults.filter((v) => v.citationFound).length;
  const pageCoverage = queriesChecked.length > 0 ? coveredQueries / queriesChecked.length : 0;
  const citationCoverage = visibilityResults.length > 0 ? citedCount / visibilityResults.length : 0;
  const guidanceCoverageScore = Number(((pageCoverage + citationCoverage) / 2).toFixed(4));

  const sentiments = visibilityResults
    .map((v) => v.sentiment)
    .filter((s) => typeof s === 'number' && Number.isFinite(s));
  const averageSentiment = sentiments.length
    ? Number((sentiments.reduce((a, b) => a + b, 0) / sentiments.length).toFixed(2))
    : 0;

  return {
    reconciliation,
    discoveredPages,
    scrapedPages,
    queriesChecked,
    visibilityResults,
    guidanceCoverageScore,
    averageSentiment,
  };
}
