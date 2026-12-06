import { describe, it, expect } from '@jest/globals';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DocumentControlBridgeError,
  DocumentControlClient,
  createHttpDocumentControlClient,
  reconcileAndSearchWithDocumentControl,
  runDocumentControlEvalSuite,
} from '@/integrations/document-control-api/adapter';
import { DeclaredProfile, ExtractedEvidence } from '@/lib/intake-reconciliation';

interface DocFixture {
  profile: DeclaredProfile;
  evidence: ExtractedEvidence[];
  documents: Array<{ docId: string; title: string; text: string }>;
  judgedCases: Array<{ caseId: string; query: string; expectedDocId: string }>;
}

function scoreHits(
  documents: Array<{ docId: string; title: string; text: string }>,
  query: string,
  topK: number
) {
  const qTokens = new Set((query.toLowerCase().match(/[a-z0-9]+/g) || []));
  const scored = documents
    .map((doc) => {
      const hayTokens = new Set((`${doc.title} ${doc.text}`.toLowerCase().match(/[a-z0-9]+/g) || []));
      const matchedTerms = [...qTokens].filter((t) => hayTokens.has(t));
      const score = matchedTerms.length / Math.max(qTokens.size, 1);
      return {
        docId: doc.docId,
        title: doc.title,
        hybridScore: Number(score.toFixed(4)),
        lexicalScore: Number(score.toFixed(4)),
        semanticScore: 0,
        matchedTerms,
      };
    })
    .filter((h) => h.matchedTerms.length > 0)
    .sort((a, b) => b.hybridScore - a.hybridScore || a.docId.localeCompare(b.docId));
  return scored.slice(0, topK);
}

function startStubDocControlServer(expectedKey = 'doc-api-test-key'): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.headers['x-api-key'] !== expectedKey) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'missing or invalid API key' }));
        return;
      }
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        if (req.method === 'POST' && req.url === '/retrieval/search') {
          const hits = scoreHits(body.documents || [], String(body.query || ''), Number(body.topK || 3));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ hits }));
          return;
        }
        if (req.method === 'POST' && req.url === '/documents/verify') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ passed: true, score: 100 }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function createFixtureClient(overrideStatus = 200, expectedKey = 'doc-api-test-key'): DocumentControlClient {
  const mockFetch: typeof fetch = async (input, init) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    if (headers['x-api-key'] !== expectedKey) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    if (overrideStatus >= 400) {
      return new Response(JSON.stringify({ error: 'upstream error' }), { status: overrideStatus });
    }
    const url = String(input);
    const body = JSON.parse(String(init?.body || '{}'));
    if (url.endsWith('/retrieval/search')) {
      return new Response(
        JSON.stringify({ hits: scoreHits(body.documents || [], String(body.query || ''), Number(body.topK || 3)) }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ passed: true, score: 100 }), { status: 200 });
  };
  return createHttpDocumentControlClient('http://127.0.0.1:8000', expectedKey, { fetchFn: mockFetch });
}

describe('GovPass + document-control-api retrieval & evidence bridge', () => {
  const fixturePath = path.resolve(__dirname, '../../integrations/document-control-api/fixtures/benefit-policy-search.json');
  const fixture: DocFixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  it('normal case: reconciles intake discrepancies and retrieves governing policy docs via POST /retrieval/search', async () => {
    const client = createFixtureClient();
    const result = await reconcileAndSearchWithDocumentControl(
      fixture.profile,
      fixture.evidence,
      fixture.documents,
      client
    );
    expect(result.reconciliation.discrepancies.some((d) => d.field === 'annualIncome')).toBe(true);
    expect(result.policyHits.length).toBeGreaterThanOrEqual(1);
    expect(result.policyHits[0].docId).toBe('POL-INC-VAR-01');
    expect(result.citationCoverageScore).toBe(1);
  });

  it('12-query fixed eval suite measures 0/12 baseline vs 12/12 Recall@3=1.0 via bridge', async () => {
    const client = createFixtureClient();
    const evalRes = await runDocumentControlEvalSuite(fixture.documents, fixture.judgedCases, client, 3);
    expect(evalRes.totalCases).toBe(12);
    expect(evalRes.baselineMatched).toBe(0);
    expect(evalRes.bridgedMatched).toBe(12);
    expect(evalRes.recallAtK).toBe(1.0);
  });

  it('empty/invalid inputs: rejects empty documents, blank query, invalid topK, missing apiKey/baseUrl', async () => {
    expect(() => createHttpDocumentControlClient('  ', 'key')).toThrow(DocumentControlBridgeError);
    expect(() => createHttpDocumentControlClient('http://127.0.0.1:8000', ' ')).toThrow(DocumentControlBridgeError);
    const client = createFixtureClient();
    await expect(client.searchDocuments([], 'income', 3)).rejects.toThrow(DocumentControlBridgeError);
    await expect(client.searchDocuments(fixture.documents, '  ', 3)).rejects.toThrow(DocumentControlBridgeError);
    await expect(client.searchDocuments(fixture.documents, 'income', 0)).rejects.toThrow(DocumentControlBridgeError);
  });

  it('http 401 unauthorized, 500 upstream error, and malformed JSON fail with DocumentControlBridgeError', async () => {
    const badKeyClient = createHttpDocumentControlClient('http://127.0.0.1:8000', 'wrong-key', {
      fetchFn: async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    });
    await expect(badKeyClient.searchDocuments(fixture.documents, 'income', 3)).rejects.toThrow(DocumentControlBridgeError);

    const errClient = createFixtureClient(500);
    await expect(errClient.searchDocuments(fixture.documents, 'income', 3)).rejects.toThrow(DocumentControlBridgeError);

    const malformedClient = createHttpDocumentControlClient('http://127.0.0.1:8000', 'doc-api-test-key', {
      fetchFn: async () => new Response('not-json', { status: 200 }),
    });
    await expect(malformedClient.searchDocuments(fixture.documents, 'income', 3)).rejects.toThrow(
      DocumentControlBridgeError
    );
  });

  it('no discrepancies on clean compliant profile still retrieves jurisdictional baseline rule citation', async () => {
    const cleanProfile: DeclaredProfile = { ...fixture.profile, annualIncome: 53000 };
    const client = createFixtureClient();
    const res = await reconcileAndSearchWithDocumentControl(cleanProfile, fixture.evidence, fixture.documents, client);
    expect(res.reconciliation.status).toBe('APPROVED');
    expect(res.policyHits.length).toBeGreaterThanOrEqual(1);
    expect(res.citationCoverageScore).toBe(1);
  });

  it('end-to-end node example.mjs subprocess succeeds against local HTTP stub server', async () => {
    const { server, baseUrl } = await startStubDocControlServer('e2e-key');
    const execFileAsync = promisify(execFile);
    try {
      const examplePath = path.resolve(__dirname, '../../integrations/document-control-api/example.mjs');
      const { stdout } = await execFileAsync(process.execPath, [examplePath], {
        env: { ...process.env, DOCUMENT_CONTROL_API_URL: baseUrl, DOCUMENT_CONTROL_API_KEY: 'e2e-key' },
        encoding: 'utf8',
      });
      const parsed = JSON.parse(stdout);
      expect(parsed.applicantId).toBe('app-de-9041');
      expect(parsed.topPolicyDocId).toBe('POL-INC-VAR-01');
      expect(parsed.matchedCases).toBe(12);
    } finally {
      server.close();
    }
  });
});
