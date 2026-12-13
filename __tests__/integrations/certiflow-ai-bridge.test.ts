import { describe, it, expect } from '@jest/globals';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  CertiFlowBridgeError,
  CertiFlowClient,
  ControlVerifyRequest,
  createHttpCertiFlowClient,
  evaluateGovernedRelease,
  runCertiFlowGovernanceEval,
  GovernedEvalCase,
} from '@/integrations/certiflow-ai/adapter';
import { DeclaredProfile, ExtractedEvidence } from '@/lib/intake-reconciliation';
import { DeviceCompatibilitySample, MobileQASpec, ReleaseDefectReport } from '@/lib/mobile-qa-release-gate';

interface BundleFixture {
  frameworkId: string;
  minComplianceScore: number;
  cleanCandidate: {
    profile: DeclaredProfile;
    evidence: ExtractedEvidence[];
    qaSpec: MobileQASpec;
    devices: DeviceCompatibilitySample[];
    defects: ReleaseDefectReport[];
    controls: ControlVerifyRequest[];
  };
  judgedCases: GovernedEvalCase[];
}

function makeStubCertiFlowFetch(opts: {
  verifyStatuses?: Array<'pass' | 'fail'>;
  exportScore?: number;
  healthy?: boolean;
  httpStatus?: number;
  malformedBody?: boolean;
}): typeof fetch {
  let verifyIdx = 0;
  return async (input) => {
    if (opts.httpStatus && opts.httpStatus >= 400) {
      return new Response(JSON.stringify({ error: 'upstream error' }), { status: opts.httpStatus });
    }
    if (opts.malformedBody) {
      return new Response('not-json', { status: 200 });
    }
    const url = String(input);
    if (url.endsWith('/api/health')) {
      return new Response(
        JSON.stringify({
          status: opts.healthy === false ? 'degraded' : 'healthy',
          version: '1.0.0-mvp',
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/verify')) {
      const statuses = opts.verifyStatuses ?? ['pass', 'pass'];
      const status = statuses[verifyIdx % statuses.length] ?? 'pass';
      verifyIdx += 1;
      return new Response(
        JSON.stringify({
          controlId: `CC6.${verifyIdx}`,
          controlName: 'Verified Control',
          verificationMethod: 'computer-use',
          status,
          confidence: 0.96,
          timestamp: '2026-12-13T12:00:00.000Z',
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/export')) {
      const score = opts.exportScore ?? 92;
      return new Response(
        JSON.stringify({
          generatedAt: '2026-12-13T12:00:00.000Z',
          complianceSummary: {
            overallScore: score,
            totalControls: 10,
            passingControls: Math.round(score / 10),
            failingControls: Math.max(0, 10 - Math.round(score / 10)),
            pendingControls: 0,
          },
          frameworks: [{ id: 'soc2', name: 'SOC 2', complianceScore: score }],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };
}

function startStubCertiFlowServer(verifyStatuses: Array<'pass' | 'fail'> = ['pass', 'pass'], exportScore = 92): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  let verifyIdx = 0;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'healthy', version: '1.0.0-mvp' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/verify') {
        let raw = '';
        req.on('data', (chunk) => {
          raw += chunk;
        });
        req.on('end', () => {
          const body = JSON.parse(raw || '{}');
          const status = verifyStatuses[verifyIdx % verifyStatuses.length] ?? 'pass';
          verifyIdx += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              controlId: body.controlId,
              controlName: body.controlName,
              verificationMethod: body.workflowType ? 'computer-use' : 'demo',
              status,
              confidence: 0.95,
              timestamp: '2026-12-13T12:00:00.000Z',
            }),
          );
        });
        return;
      }
      if (req.method === 'GET' && (req.url || '').startsWith('/api/export')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            generatedAt: '2026-12-13T12:00:00.000Z',
            complianceSummary: {
              overallScore: exportScore,
              totalControls: 10,
              passingControls: Math.round(exportScore / 10),
              failingControls: Math.max(0, 10 - Math.round(exportScore / 10)),
              pendingControls: 0,
            },
            frameworks: [{ id: 'soc2', name: 'SOC 2', complianceScore: exportScore }],
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe('GovPass + certiflow-ai compliance & release governance bridge', () => {
  const fixturePath = path.resolve(__dirname, '../../integrations/certiflow-ai/fixtures/compliance-release-bundle.json');
  const fixture: BundleFixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  it('normal_approved_governed_release: approves when intake, mobile QA (60fps), and certiflow-ai controls + export pass', async () => {
    const client = createHttpCertiFlowClient('http://127.0.0.1:3000', {
      fetchFn: makeStubCertiFlowFetch({ verifyStatuses: ['pass', 'pass'], exportScore: 92 }),
    });
    const report = await evaluateGovernedRelease(
      {
        frameworkId: fixture.frameworkId,
        minComplianceScore: fixture.minComplianceScore,
        ...fixture.cleanCandidate,
      },
      client,
    );
    expect(report.allowed).toBe(true);
    expect(report.verdict).toBe('GO');
    expect(report.reconciliation.eligibleForAutoSubmission).toBe(true);
    expect(report.qaGate.approved).toBe(true);
    expect(report.frameworkScore).toBe(92);
    expect(report.blockers).toHaveLength(0);
  });

  it('failing_certiflow_control_blocks_approved_intake: blocks approved intake if /api/verify fails or export score < threshold', async () => {
    const failControlClient = createHttpCertiFlowClient('http://127.0.0.1:3000', {
      fetchFn: makeStubCertiFlowFetch({ verifyStatuses: ['fail', 'pass'], exportScore: 92 }),
    });
    const blockedControl = await evaluateGovernedRelease(
      {
        frameworkId: fixture.frameworkId,
        minComplianceScore: fixture.minComplianceScore,
        ...fixture.cleanCandidate,
      },
      failControlClient,
    );
    expect(blockedControl.reconciliation.eligibleForAutoSubmission).toBe(true);
    expect(blockedControl.allowed).toBe(false);
    expect(blockedControl.verdict).toBe('BLOCKED');
    expect(blockedControl.blockers.some((b) => b.includes('CC6.1'))).toBe(true);

    const lowScoreClient = createHttpCertiFlowClient('http://127.0.0.1:3000', {
      fetchFn: makeStubCertiFlowFetch({ verifyStatuses: ['pass', 'pass'], exportScore: 65 }),
    });
    const blockedScore = await evaluateGovernedRelease(
      {
        frameworkId: fixture.frameworkId,
        minComplianceScore: fixture.minComplianceScore,
        ...fixture.cleanCandidate,
      },
      lowScoreClient,
    );
    expect(blockedScore.allowed).toBe(false);
    expect(blockedScore.verdict).toBe('BLOCKED');
  });

  it('mobile_frame_jank_blocks_compliant_backend: 45 FPS low-end Android sample blocks release despite green certiflow-ai', async () => {
    const client = createHttpCertiFlowClient('http://127.0.0.1:3000', {
      fetchFn: makeStubCertiFlowFetch({ verifyStatuses: ['pass', 'pass'], exportScore: 95 }),
    });
    const jankyDevices = fixture.cleanCandidate.devices.map((d) =>
      d.platform === 'android' ? { ...d, observedFps: 45 } : d,
    );
    const report = await evaluateGovernedRelease(
      {
        frameworkId: fixture.frameworkId,
        minComplianceScore: fixture.minComplianceScore,
        ...fixture.cleanCandidate,
        devices: jankyDevices,
      },
      client,
    );
    expect(report.qaGate.approved).toBe(false);
    expect(report.allowed).toBe(false);
    expect(report.verdict).toBe('BLOCKED');
  });

  it('invalid_inputs_and_missing_config: rejects blank baseUrl, bad timeout, empty controls, missing controlId', async () => {
    expect(() => createHttpCertiFlowClient('   ')).toThrow(CertiFlowBridgeError);
    expect(() => createHttpCertiFlowClient('http://127.0.0.1:3000', { timeoutMs: 0 })).toThrow(CertiFlowBridgeError);

    const client = createHttpCertiFlowClient('http://127.0.0.1:3000', {
      fetchFn: makeStubCertiFlowFetch({}),
    });
    await expect(client.verifyControl({ controlId: '', controlName: 'Access' })).rejects.toThrow(CertiFlowBridgeError);
    await expect(
      evaluateGovernedRelease(
        {
          frameworkId: fixture.frameworkId,
          minComplianceScore: fixture.minComplianceScore,
          ...fixture.cleanCandidate,
          controls: [],
        },
        client,
      ),
    ).rejects.toThrow(CertiFlowBridgeError);
  });

  it('http_errors_and_malformed_json: surfaces upstream 500/400 errors and non-JSON payloads cleanly', async () => {
    const errClient = createHttpCertiFlowClient('http://127.0.0.1:3000', {
      fetchFn: makeStubCertiFlowFetch({ httpStatus: 500 }),
    });
    await expect(
      errClient.verifyControl({ controlId: 'CC6.1', controlName: 'Access' }),
    ).rejects.toThrow(CertiFlowBridgeError);

    const badJsonClient: CertiFlowClient = createHttpCertiFlowClient('http://127.0.0.1:3000', {
      fetchFn: makeStubCertiFlowFetch({ malformedBody: true }),
    });
    await expect(badJsonClient.fetchExportReport('soc2')).rejects.toThrow(CertiFlowBridgeError);
  });

  it('twelve_case_eval_and_live_example_subprocess: proves 5/12 baseline -> 12/12 governed and runs example.mjs', async () => {
    const evalResult = await runCertiFlowGovernanceEval(
      fixture.judgedCases,
      fixture.minComplianceScore,
      fixture.cleanCandidate,
      (c) =>
        createHttpCertiFlowClient('http://127.0.0.1:3000', {
          fetchFn: makeStubCertiFlowFetch({ verifyStatuses: c.verifyStatuses, exportScore: c.exportScore }),
        }),
    );
    expect(evalResult.totalCases).toBe(12);
    expect(evalResult.baselineCorrect).toBe(5);
    expect(evalResult.governedCorrect).toBe(12);
    expect(evalResult.accuracy).toBe(1);

    const { server, baseUrl } = await startStubCertiFlowServer(['pass', 'pass'], 92);
    const execFileAsync = promisify(execFile);
    try {
      const examplePath = path.resolve(__dirname, '../../integrations/certiflow-ai/example.mjs');
      const { stdout } = await execFileAsync(process.execPath, [examplePath], {
        env: { ...process.env, CERTIFLOW_URL: baseUrl },
        encoding: 'utf8',
      });
      const parsed = JSON.parse(stdout);
      expect(parsed.healthStatus).toBe('healthy');
      expect(parsed.frameworkScore).toBe(92);
      expect(parsed.verifiedControls).toBe(2);
      expect(parsed.allowed).toBe(true);
    } finally {
      server.close();
    }
  });
});
