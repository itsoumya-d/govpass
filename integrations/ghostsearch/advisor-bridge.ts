// Copyright (c) 2024-2026 Soumya Debnath. All Rights Reserved.
// Adapter combining GovPass intake reconciliation with GhostSearch public document search.

import fs from 'node:fs';
import path from 'node:path';
import {
  DeclaredProfile,
  ExtractedEvidence,
  ReconciliationOptions,
  ReconciliationResult,
  reconcileIntakeRecord,
} from '@/lib/intake-reconciliation';

export interface PolicyDocFixture {
  id: string;
  title: string;
  content: string;
  category?: string;
}

export interface GhostSearchHit<T = PolicyDocFixture> {
  id: string;
  document: T;
  score: number;
}

export interface GhostSearchResponse<T = PolicyDocFixture> {
  hits: GhostSearchHit<T>[];
  totalHits: number;
  queryTimeMs: number;
}

export interface GhostSearchPublicEngine<T = PolicyDocFixture> {
  addDocuments(docs: T[]): void;
  search(query: string, options?: { limit?: number }): GhostSearchResponse<T>;
}

export interface EnrichedCitation {
  id: string;
  title: string;
  category: string;
  score: number;
}

export interface EnrichedReconciliationResult {
  reconciliation: ReconciliationResult;
  queriesExecuted: string[];
  citations: EnrichedCitation[];
  searchLatencyMs: number;
}

export interface EnrichOptions {
  limit?: number;
  programKeywords?: string[];
  reconciliationOptions?: ReconciliationOptions;
  now?: () => number;
}

export class GhostSearchBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GhostSearchBridgeError';
  }
}

/**
 * Load GhostSearch through its external public CommonJS entry (for example dist/index.js)
 * without copying internal indexing or scoring code into GovPass.
 */
export function loadGhostSearchEngine(
  entryPath: string,
  fields: string[] = ['title', 'content']
): GhostSearchPublicEngine<PolicyDocFixture> {
  if (!entryPath || typeof entryPath !== 'string' || !entryPath.trim()) {
    throw new GhostSearchBridgeError('entryPath to ghostsearch package/dist must be non-empty');
  }
  const resolved = path.resolve(entryPath.trim());
  if (!fs.existsSync(resolved)) {
    throw new GhostSearchBridgeError(`ghostsearch entry not found at '${resolved}'`);
  }
  let mod: Record<string, unknown>;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require(resolved) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new GhostSearchBridgeError(`failed loading ghostsearch module at '${resolved}': ${msg}`);
  }
  const GhostSearchCtor = mod?.GhostSearch as
    | (new (opts: { fields: string[] }) => GhostSearchPublicEngine<PolicyDocFixture>)
    | undefined;
  if (typeof GhostSearchCtor !== 'function') {
    throw new GhostSearchBridgeError(`module at '${resolved}' does not export GhostSearch`);
  }
  return new GhostSearchCtor({ fields });
}

/** Derive deterministic search queries from discrepancies and active program keywords. */
export function buildReconciliationGuidanceQueries(
  reconciliation: ReconciliationResult,
  programKeywords: string[] = []
): string[] {
  const terms: string[] = [];
  for (const item of reconciliation.discrepancies) {
    if (item.field === 'annualIncome') terms.push('income tolerance variance');
    else if (item.field === 'state') terms.push('state residency verification');
    else if (item.field === 'taxYear') terms.push('tax year documentation');
    else if (item.field === 'evidenceList') terms.push('missing applicant documents');
    else if (item.field.trim()) terms.push(item.field.trim());
  }
  for (const kw of programKeywords) {
    if (typeof kw === 'string' && kw.trim()) terms.push(kw.trim());
  }
  if (terms.length === 0) {
    terms.push(`${reconciliation.applicantId ? '' : ''}eligibility verification checklist`.trim());
  }
  return Array.from(new Set(terms));
}

/** Run GovPass intake reconciliation and retrieve cited policy snippets using GhostSearch. */
export function enrichIntakeWithGhostSearch(
  profile: DeclaredProfile,
  evidence: ExtractedEvidence[],
  policyDocs: PolicyDocFixture[],
  engine: GhostSearchPublicEngine<PolicyDocFixture>,
  options: EnrichOptions = {}
): EnrichedReconciliationResult {
  if (!engine || typeof engine.addDocuments !== 'function' || typeof engine.search !== 'function') {
    throw new GhostSearchBridgeError(
      'engine must implement public addDocuments(docs) and search(query, options) methods'
    );
  }
  if (!Array.isArray(policyDocs)) {
    throw new GhostSearchBridgeError('policyDocs must be an array');
  }
  const limit = options.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new GhostSearchBridgeError(`limit must be a positive integer, got ${limit}`);
  }

  const reconciliation = reconcileIntakeRecord(profile, evidence, options.reconciliationOptions);
  const queriesExecuted = buildReconciliationGuidanceQueries(
    reconciliation,
    options.programKeywords ?? []
  );

  if (policyDocs.length === 0) {
    return {
      reconciliation,
      queriesExecuted,
      citations: [],
      searchLatencyMs: 0,
    };
  }

  const now = options.now ?? (() => Date.now());
  const startMs = now();
  try {
    engine.addDocuments(policyDocs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new GhostSearchBridgeError(`ghostsearch addDocuments() failed: ${msg}`);
  }

  const bestById = new Map<string, EnrichedCitation>();
  for (const q of queriesExecuted) {
    let resp: GhostSearchResponse<PolicyDocFixture>;
    try {
      resp = engine.search(q, { limit });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new GhostSearchBridgeError(`ghostsearch search('${q}') failed: ${msg}`);
    }
    if (!resp || !Array.isArray(resp.hits)) {
      throw new GhostSearchBridgeError(`ghostsearch search('${q}') returned malformed response`);
    }
    for (const hit of resp.hits) {
      if (!hit || !hit.document || !hit.id) continue;
      const score = typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 1;
      const existing = bestById.get(hit.id);
      if (!existing || score > existing.score) {
        bestById.set(hit.id, {
          id: hit.id,
          title: hit.document.title || hit.id,
          category: hit.document.category || 'general',
          score,
        });
      }
    }
  }

  const citations = Array.from(bestById.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  const searchLatencyMs = Math.max(0, Number((now() - startMs).toFixed(4)));

  return {
    reconciliation,
    queriesExecuted,
    citations,
    searchLatencyMs,
  };
}
