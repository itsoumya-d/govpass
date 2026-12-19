import { describe, it, expect } from '@jest/globals';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ControlPlaneBridgeError,
  createHttpControlPlaneClient,
  evaluateControlPlaneBridgeSuite,
  reconcileWithAssuranceGate,
} from '@/integrations/llm-control-plane/adapter';

const execFileAsync = promisify(execFile);
const FIXTURE_PATH = path.resolve(__dirname, '../../integrations/llm-control-plane/fixtures/assurance-intake-fixture.json');
const EXAMPLE_PATH = path.resolve(__dirname, '../../integrations/llm-control-plane/example.mjs');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

function withStubAssuranceServer<T>(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, rawBody: string) => void,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  return new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  }).then((url) => fn(url).finally(() => server.close()));
}

describe('llm-control-plane integration bridge', () => {
  it('allows commit when intake reconciles and POST /v1/assurance/evaluate approves', () =>
    withStubAssuranceServer(
      (req, res) => {
        expect(req.url).toBe('/v1/assurance/evaluate');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            evaluation_id: 'eval-intake-8821',
            model_id: 'intake-extractor-v2',
            approved: true,
            aggregate_pass_rate: 0.94,
            min_robustness: 0.89,
            max_p95_latency_ms: 210,
            failed_checks: [],
          })
        );
      },
      async (baseUrl) => {
        const client = createHttpControlPlaneClient({ baseUrl });
        const result = await reconcileWithAssuranceGate(fixture.profile, fixture.evidence, fixture.assuranceRequest, client);
        expect(result.commitAllowed).toBe(true);
        expect(result.assuranceReport.approved).toBe(true);
        expect(result.blockedReasons).toEqual([]);
      }
    ));

  it('rejects empty config URL or malformed assurance requests with typed errors', async () => {
    expect(() => createHttpControlPlaneClient({ baseUrl: 'not-a-url' })).toThrow(ControlPlaneBridgeError);
    expect(() => createHttpControlPlaneClient({ baseUrl: 'http://127.0.0.1:8000', timeoutMs: -1 })).toThrow(ControlPlaneBridgeError);
    const client = createHttpControlPlaneClient({ baseUrl: 'http://127.0.0.1:8000' });
    await expect(
      reconcileWithAssuranceGate(fixture.profile, fixture.evidence, { ...fixture.assuranceRequest, suites: [] }, client)
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('raises MALFORMED_RESPONSE on bad JSON and HTTP_ERROR on HTTP 500 responses', async () => {
    await withStubAssuranceServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{bad-json');
      },
      async (baseUrl) => {
        await expect(
          reconcileWithAssuranceGate(fixture.profile, fixture.evidence, fixture.assuranceRequest, createHttpControlPlaneClient({ baseUrl }))
        ).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' });
      }
    );

    await withStubAssuranceServer(
      (_req, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'internal error' }));
      },
      async (baseUrl) => {
        await expect(
          reconcileWithAssuranceGate(fixture.profile, fixture.evidence, fixture.assuranceRequest, createHttpControlPlaneClient({ baseUrl }))
        ).rejects.toMatchObject({ code: 'HTTP_ERROR', statusCode: 500 });
      }
    );
  });

  it('blocks commit at boundary when intake passes but assurance gate returns approved=false', () =>
    withStubAssuranceServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            evaluation_id: 'eval-intake-8821',
            model_id: 'intake-extractor-v2',
            approved: false,
            aggregate_pass_rate: 0.94,
            min_robustness: 0.65,
            max_p95_latency_ms: 210,
            failed_checks: ['robustness<0.8', 'run_as_non_root_required'],
          })
        );
      },
      async (baseUrl) => {
        const result = await reconcileWithAssuranceGate(
          fixture.profile,
          fixture.evidence,
          fixture.assuranceRequest,
          createHttpControlPlaneClient({ baseUrl })
        );
        expect(result.reconciliation.eligibleForAutoSubmission).toBe(true);
        expect(result.commitAllowed).toBe(false);
        expect(result.blockedReasons[0]).toContain('ASSURANCE_DENIED:robustness<0.8');
      }
    ));

  it('raises TIMEOUT error when downstream HTTP server stalls beyond timeoutMs', () =>
    withStubAssuranceServer(
      (_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200).end('{}');
        }, 250);
      },
      async (baseUrl) => {
        await expect(
          reconcileWithAssuranceGate(
            fixture.profile,
            fixture.evidence,
            fixture.assuranceRequest,
            createHttpControlPlaneClient({ baseUrl, timeoutMs: 40 })
          )
        ).rejects.toMatchObject({ code: 'TIMEOUT' });
      }
    ));

  it('runs example.mjs end-to-end and lifts 12-case eval accuracy from 6/12 to 12/12', async () => {
    const { stdout } = await execFileAsync('node', [EXAMPLE_PATH], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    expect(parsed.commitAllowed).toBe(true);
    expect(parsed.evalSummary).toEqual({ totalCases: 12, baselinePassed: 6, combinedPassed: 12 });

    const suite = evaluateControlPlaneBridgeSuite(fixture.judgedCases);
    expect(suite).toEqual({ totalCases: 12, baselinePassed: 6, combinedPassed: 12, combinedAccuracy: 1 });
  });
});
