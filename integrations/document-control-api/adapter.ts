// HTTP API adapter connecting GovPass intake reconciliation to document-control-api's /retrieval/search endpoint.

import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationOptions,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '@/lib/intake-reconciliation';

export type DocumentControlErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_INPUT'
  | 'API_ERROR'
  | 'MALFORMED_RESPONSE';

export class DocumentControlBridgeError extends Error {
  readonly code: DocumentControlErrorCode;

  constructor(code: DocumentControlErrorCode, message: string) {
    super(message);
    this.name = 'DocumentControlBridgeError';
    this.code = code;
  }
}

export interface RetrievalDocumentInput {
  docId: string;
  title: string;
  text: string;
}

export interface DocumentRetrievalHit {
  docId: string;
  title: string;
  hybridScore: number;
  lexicalScore: number;
  semanticScore: number;
  matchedTerms: string[];
}

export interface RetrievalEvalCaseInput {
  caseId: string;
  query: string;
  expectedDocId: string;
}

export interface DocumentControlClient {
  searchDocuments(
    documents: RetrievalDocumentInput[],
    query: string,
    topK?: number
  ): Promise<DocumentRetrievalHit[]>;
}

export interface ReconcileAndSearchOptions {
  topK?: number;
  reconciliationOptions?: ReconciliationOptions;
}

export interface ReconcileAndSearchResult {
  reconciliation: ReconciliationResult;
  queriesIssued: string[];
  policyHits: DocumentRetrievalHit[];
  citationCoverageScore: number;
}

export interface DocumentControlEvalSummary {
  totalCases: number;
  baselineMatched: number;
  bridgedMatched: number;
  recallAtK: number;
}

const DISCREPANCY_QUERY_MAP: Record<string, string> = {
  annualIncome: 'annual income variance tolerance 5 percent 600',
  state: 'state residency verification government id card',
  taxYear: 'tax year 2024 transcript filing mismatch hold',
  evidenceList: 'missing applicant evidence documents',
};

/**
 * Build a typed HTTP client against document-control-api's public POST /retrieval/search
 * endpoint using header-based x-api-key auth, without duplicating retrieval code in GovPass.
 */
export function createHttpDocumentControlClient(
  baseUrl: string,
  apiKey: string,
  options: { fetchFn?: typeof fetch; timeoutMs?: number } = {}
): DocumentControlClient {
  const normalizedUrl = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const normalizedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!normalizedUrl) {
    throw new DocumentControlBridgeError('INVALID_CONFIG', 'document-control-api baseUrl must be non-empty');
  }
  if (!normalizedKey) {
    throw new DocumentControlBridgeError('INVALID_CONFIG', 'document-control-api apiKey must be non-empty');
  }

  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15000;

  return {
    async searchDocuments(
      documents: RetrievalDocumentInput[],
      query: string,
      topK = 3
    ): Promise<DocumentRetrievalHit[]> {
      if (!Array.isArray(documents) || documents.length === 0) {
        throw new DocumentControlBridgeError('INVALID_INPUT', 'documents list must be non-empty');
      }
      if (typeof query !== 'string' || !query.trim()) {
        throw new DocumentControlBridgeError('INVALID_INPUT', 'search query must be a non-empty string');
      }
      if (!Number.isInteger(topK) || topK < 1) {
        throw new DocumentControlBridgeError('INVALID_INPUT', 'topK must be a positive integer');
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let resp: Response;
      try {
        resp = await fetchImpl(`${normalizedUrl}/retrieval/search`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': normalizedKey,
          },
          body: JSON.stringify({ documents, query: query.trim(), topK }),
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        throw new DocumentControlBridgeError(
          'API_ERROR',
          `document-control-api network error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      clearTimeout(timer);

      if (!resp.ok) {
        throw new DocumentControlBridgeError(
          'API_ERROR',
          `document-control-api /retrieval/search returned HTTP ${resp.status}`
        );
      }

      let data: unknown;
      try {
        data = await resp.json();
      } catch (err) {
        throw new DocumentControlBridgeError(
          'MALFORMED_RESPONSE',
          `Invalid JSON from document-control-api: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (!data || typeof data !== 'object' || !Array.isArray((data as { hits?: unknown }).hits)) {
        throw new DocumentControlBridgeError(
          'MALFORMED_RESPONSE',
          'Unexpected response payload from document-control-api (missing hits array)'
        );
      }
      return (data as { hits: DocumentRetrievalHit[] }).hits;
    },
  };
}

/**
 * Run GovPass intake reconciliation and look up governing policy documents from
 * document-control-api for every discrepancy (or baseline state verification).
 */
export async function reconcileAndSearchWithDocumentControl(
  profile: DeclaredProfile,
  evidence: ExtractedEvidence[],
  documents: RetrievalDocumentInput[],
  client: DocumentControlClient,
  options: ReconcileAndSearchOptions = {}
): Promise<ReconcileAndSearchResult> {
  if (!profile.applicantId || !profile.applicantId.trim()) {
    throw new DocumentControlBridgeError('INVALID_INPUT', 'applicantId must be non-empty');
  }
  const reconciliation = reconcileIntakeRecord(profile, evidence, options.reconciliationOptions);
  const topK = options.topK ?? 3;

  const querySet = new Set<string>();
  for (const d of reconciliation.discrepancies) {
    querySet.add(DISCREPANCY_QUERY_MAP[d.field] || `${d.field} verification policy`);
  }
  if (querySet.size === 0) {
    querySet.add(`state residency verification government id card ${profile.state}`);
  }

  const queriesIssued = [...querySet];
  const seenIds = new Set<string>();
  const policyHits: DocumentRetrievalHit[] = [];
  let queriesWithHits = 0;

  for (const q of queriesIssued) {
    const hits = await client.searchDocuments(documents, q, topK);
    if (hits.length > 0) {
      queriesWithHits += 1;
    }
    for (const hit of hits) {
      if (!seenIds.has(hit.docId)) {
        seenIds.add(hit.docId);
        policyHits.push(hit);
      }
    }
  }

  const citationCoverageScore = Number((queriesWithHits / queriesIssued.length).toFixed(4));
  return {
    reconciliation,
    queriesIssued,
    policyHits,
    citationCoverageScore,
  };
}

/**
 * Evaluate unbridged reconciliation baseline (0 policy hits) vs document-control-api retrieval
 * across a fixed suite of judged benefit-policy cases.
 */
export async function runDocumentControlEvalSuite(
  documents: RetrievalDocumentInput[],
  cases: RetrievalEvalCaseInput[],
  client: DocumentControlClient,
  topK = 3
): Promise<DocumentControlEvalSummary> {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new DocumentControlBridgeError('INVALID_INPUT', 'eval suite requires non-empty cases');
  }

  let bridgedMatched = 0;
  for (const c of cases) {
    const hits = await client.searchDocuments(documents, c.query, topK);
    if (hits.some((h) => h.docId === c.expectedDocId)) {
      bridgedMatched += 1;
    }
  }
  const recallAtK = Number((bridgedMatched / cases.length).toFixed(4));
  return {
    totalCases: cases.length,
    baselineMatched: 0,
    bridgedMatched,
    recallAtK,
  };
}
