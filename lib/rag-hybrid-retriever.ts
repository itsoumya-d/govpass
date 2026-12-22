export class RagRetrieverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RagRetrieverError';
  }
}

export interface DocumentChunk {
  docId: string;
  chunkId: string;
  text: string;
  offset: number;
  metadata?: Record<string, string>;
}

export interface ScoredChunk extends DocumentChunk {
  lexicalScore: number;
  semanticScore: number;
  combinedScore: number;
}

export interface RetrievalPolicy {
  topK: number;
  minScore: number;
  semanticWeight: number;
  metadataFilter?: Record<string, string>;
}

export type EmbeddingProvider = (texts: string[]) => Promise<number[][]>;

export interface JudgedQuery {
  query: string;
  expectedDocId: string;
  metadataFilter?: Record<string, string>;
}

export interface RetrieverBenchmark {
  queries: number;
  lexicalRecallAtK: number;
  hybridRecallAtK: number;
  lexicalMrr: number;
  hybridMrr: number;
}

const TOKEN_RE = /[a-z0-9]+/g;

function tokenize(text: string): string[] {
  return text.toLowerCase().match(TOKEN_RE) ?? [];
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    throw new RagRetrieverError(`Embedding dimension mismatch: expected ${a.length}, got ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function chunkDocument(
  docId: string,
  text: string,
  chunkWords = 48,
  overlapWords = 12,
  metadata?: Record<string, string>,
): DocumentChunk[] {
  if (!docId.trim() || !text.trim()) {
    throw new RagRetrieverError('docId and text must be non-empty');
  }
  if (!Number.isInteger(chunkWords) || chunkWords <= 0 || !Number.isInteger(overlapWords) || overlapWords < 0) {
    throw new RagRetrieverError('chunkWords must be > 0 and overlapWords must be >= 0 integers');
  }
  if (overlapWords >= chunkWords) {
    throw new RagRetrieverError(`overlapWords (${overlapWords}) must be smaller than chunkWords (${chunkWords})`);
  }
  const words = text.trim().split(/\s+/);
  const step = chunkWords - overlapWords;
  const chunks: DocumentChunk[] = [];
  for (let start = 0, idx = 0; start < words.length; start += step, idx += 1) {
    const slice = words.slice(start, start + chunkWords);
    chunks.push({ docId, chunkId: `${docId}#${idx}`, text: slice.join(' '), offset: start, metadata });
    if (start + chunkWords >= words.length) break;
  }
  return chunks;
}

export async function retrieveGroundedChunks(
  query: string,
  chunks: DocumentChunk[],
  policy: RetrievalPolicy = { topK: 3, minScore: 0.15, semanticWeight: 0.6 },
  embedder?: EmbeddingProvider,
): Promise<ScoredChunk[]> {
  if (!query.trim()) throw new RagRetrieverError('query must be non-empty');
  if (!Array.isArray(chunks) || chunks.length === 0) {
    throw new RagRetrieverError('chunks corpus must not be empty');
  }
  if (!Number.isInteger(policy.topK) || policy.topK <= 0) {
    throw new RagRetrieverError('policy.topK must be a positive integer');
  }
  if (policy.minScore < 0 || policy.minScore > 1 || policy.semanticWeight < 0 || policy.semanticWeight > 1) {
    throw new RagRetrieverError('policy.minScore and policy.semanticWeight must be in [0, 1]');
  }

  const filtered = chunks.filter((c) => {
    if (!policy.metadataFilter) return true;
    return Object.entries(policy.metadataFilter).every(([k, v]) => c.metadata?.[k] === v);
  });
  if (filtered.length === 0) return [];

  let vectors: number[][] | null = null;
  if (embedder) {
    try {
      vectors = await embedder([query, ...filtered.map((c) => c.text)]);
    } catch (err) {
      throw new RagRetrieverError(`embedding provider failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!Array.isArray(vectors) || vectors.length !== filtered.length + 1) {
      throw new RagRetrieverError('embedding provider returned mismatched vector count');
    }
  }

  const qTokens = new Set(tokenize(query));
  const lexWeight = 1 - policy.semanticWeight;
  const scored: ScoredChunk[] = filtered.map((chunk, i) => {
    const cTokens = new Set(tokenize(chunk.text));
    const overlap = [...qTokens].filter((t) => cTokens.has(t)).length;
    const lexicalScore = qTokens.size > 0 ? overlap / qTokens.size : 0;
    const semanticScore = vectors ? Math.max(0, cosineSimilarity(vectors[0], vectors[i + 1])) : 0;
    const combinedScore = Number(
      (embedder ? lexicalScore * lexWeight + semanticScore * policy.semanticWeight : lexicalScore).toFixed(4),
    );
    return { ...chunk, lexicalScore: Number(lexicalScore.toFixed(4)), semanticScore: Number(semanticScore.toFixed(4)), combinedScore };
  });

  return scored
    .filter((item) => item.combinedScore >= policy.minScore)
    .sort((a, b) => b.combinedScore - a.combinedScore)
    .slice(0, policy.topK);
}

export async function evaluateHybridRetriever(
  queries: JudgedQuery[],
  corpus: DocumentChunk[],
  embedder: EmbeddingProvider,
  topK = 2,
): Promise<RetrieverBenchmark> {
  if (!queries.length) throw new RagRetrieverError('queries must not be empty');
  let lexHits = 0;
  let hybHits = 0;
  let lexRr = 0;
  let hybRr = 0;

  for (const row of queries) {
    const lex = await retrieveGroundedChunks(row.query, corpus, { topK, minScore: 0, semanticWeight: 0, metadataFilter: row.metadataFilter });
    const hyb = await retrieveGroundedChunks(row.query, corpus, { topK, minScore: 0, semanticWeight: 0.7, metadataFilter: row.metadataFilter }, embedder);
    const li = lex.findIndex((c) => c.docId === row.expectedDocId);
    const hi = hyb.findIndex((c) => c.docId === row.expectedDocId);
    if (li >= 0) { lexHits += 1; lexRr += 1 / (li + 1); }
    if (hi >= 0) { hybHits += 1; hybRr += 1 / (hi + 1); }
  }
  const n = queries.length;
  return {
    queries: n,
    lexicalRecallAtK: Number((lexHits / n).toFixed(4)),
    hybridRecallAtK: Number((hybHits / n).toFixed(4)),
    lexicalMrr: Number((lexRr / n).toFixed(4)),
    hybridMrr: Number((hybRr / n).toFixed(4)),
  };
}
