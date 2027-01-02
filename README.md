# GovPass

**AI-powered benefits eligibility and document reconciliation engine.**

GovPass automates eligibility verification for assistance programs and reconciles applicant declarations against verified document evidence (W-2s, paystubs, tax returns, state IDs) with deterministic tolerance checks, schema-validated LLM workflows, and tamper-evident review gates.

## Key results (measured in CI)

All figures come from the repository's own Jest suites (latest `CI` on `main`: **47/47 suites, 308/308 tests passing**):

| Check | Baseline | GovPass | Verify |
|---|---|---|---|
| Structured LLM workflow routing (12-case eval) | 4/12 (`JSON.parse`) | **12/12** | `npm test -- __tests__/lib/structured-llm-workflow.test.ts` |
| Multimodal + A/B experiment rollout gate (12-case eval) | 5/12 (0.4167, unguarded) | **12/12 (1.0000)** | `npx jest __tests__/lib/multimodal-product-eval.test.ts` |
| Resilient view sync (200 requests, 40% injected 503/offline faults) | 120/200 (single-shot) | **200/200, 0 duplicates** | `npm test -- __tests__/lib/resilient-view-sync.test.tsx` |

## Quick start

```bash
npm ci
npm test      # run all 47 Jest suites (308 tests)
npm start     # start the Expo app (or: npm run ios | android | web)
```

---

## Structured LLM Workflow Runner

`lib/structured-llm-workflow.ts` runs typed, schema-validated LLM extraction and risk-triage workflows (`runStructuredWorkflow`, `validateStructuredPayload`) with bounded retry/repair feedback and deterministic escalation to human review (`AUTO_ROUTE`, `NEEDS_REVIEW`, `REJECTED`).

- **Fixed 12-case eval (`npm test -- __tests__/lib/structured-llm-workflow.test.ts`)**: naive `JSON.parse` matched **4/12** expected routing decisions; `runStructuredWorkflow` matched **12/12**.

```typescript
import { runStructuredWorkflow } from '@/lib/structured-llm-workflow';

const result = await runStructuredWorkflow(
  {
    workflowId: 'wf-101',
    sourceText: 'Standard vendor renewal for $4,500.',
    schema: {
      name: 'case_intake',
      allowExtraKeys: false,
      fields: [
        { name: 'summary', type: 'string', maxLength: 120 },
        { name: 'priority', type: 'enum', values: ['low', 'medium', 'high'], highRiskValues: ['high'] },
        { name: 'amountUsd', type: 'number', min: 0, max: 100000 },
        { name: 'requiresApproval', type: 'boolean' },
      ],
    },
    confidenceThreshold: 0.8,
  },
  myModelAdapter,
);
```

**Limits**: Does not yet support nested object/array schemas, streaming token output, or live provider HTTP clients (adapters are injected for deterministic testing).

---

## Multi-Tenant Approval & Audit Gate

`lib/tenant-approval-audit.ts` enforces strict tenant isolation, role-based approval routing (`manager` and `finance` thresholds in integer cents), separation of duties, idempotent transition deduplication, fail-closed audit-sink writes, and a deterministic hash chain (`verifyAuditChain`) across every state change.

- **Fixed 12-case eval (`npm test -- __tests__/lib/tenant-approval-audit.test.ts`)**: naive baseline matched **4/12** cases; `applyApprovalTransition` matched **12/12** (`8/8` Jest tests passing).

```typescript
import { applyApprovalTransition, verifyAuditChain } from '@/lib/tenant-approval-audit';

const res = await applyApprovalTransition(
  {
    requestId: 'req-100',
    tenantId: 'tenant-alpha',
    requesterId: 'user-req',
    amountCents: 250_000,
    currency: 'SGD',
    state: 'draft',
    seenIdempotencyKeys: [],
  },
  {
    tenantId: 'tenant-alpha',
    requestId: 'req-100',
    actorId: 'user-req',
    actorRole: 'requester',
    verb: 'submit',
    idempotencyKey: 'k1',
    timestampIso: '2026-12-31T00:00:00Z',
  },
);
verifyAuditChain(res.auditEntry ? [res.auditEntry] : []); // true
```

**Limits**: Uses a lightweight pure-TS 64-bit digest (not SHA-256 or HMAC) so it runs identically on Node, Web, and React Native without `node:crypto`; database row-level locking and persistent audit storage are delegated to the caller's injected `auditSink`.

---

## Intake Reconciliation Pipeline

The `Intake Reconciliation Pipeline` (`lib/intake-reconciliation.ts`) provides automated discrepancy detection, tolerance-based income reconciliation, and structured remediation plans for forward-deployed enterprise and government client integrations.

### Capabilities

- **Multi-Source Reconciliation**: Compares applicant self-declarations (annual income, household size, state jurisdiction) with OCR-extracted document records (W-2, 1040, paystubs, state IDs).
- **Tolerance & Variance Scoring**: Applies configurable percentage and absolute dollar variance thresholds (default: 5% or \$600) to account for withholding variances.
- **Audit Logging & Remediation**: Emits typed discrepancy items with severity (`blocking`, `warning`, `info`) and deterministic remediation actions.
- **Auto-Submission Gate**: Evaluates `eligibleForAutoSubmission` to safeguard submission workflows against fraudulent or invalid records.

### Runnable Example

```typescript
import {
  reconcileIntakeRecord,
  DeclaredProfile,
  ExtractedEvidence,
} from '@/lib/intake-reconciliation';

const applicant: DeclaredProfile = {
  applicantId: 'app-9872',
  householdSize: 3,
  annualIncome: 42000,
  state: 'CA',
  taxYear: '2024',
};

const documents: ExtractedEvidence[] = [
  {
    documentId: 'doc-w2-2024',
    documentType: 'tax_return',
    extractedIncome: 42450,
    extractedTaxYear: '2024',
    confidence: 'high',
  },
  {
    documentId: 'doc-ca-dl',
    documentType: 'id_card',
    extractedState: 'CA',
    confidence: 'high',
  },
];

const result = reconcileIntakeRecord(applicant, documents, {
  incomeTolerancePct: 5,
  maxAbsoluteIncomeVariance: 600,
});

console.log(result.status); // 'APPROVED'
console.log(result.eligibleForAutoSubmission); // true
console.log(result.confidenceScore); // 1.0
```

### Limits and Not Covered Yet

- Complex multi-state apportionment for remote workers filing non-resident state returns is not yet modeled.
- Biometric facial matching between ID photos and applicant selfies is delegated to external identity verification providers.

---

## Cross-Language Request Trace Evaluation Engine

The `Cross-Language Request Trace Evaluation Engine` (`lib/request-trace-evaluator.ts`) traces, measures, and audits distributed requests across client browsers, API gateways, microservices, and databases running on TypeScript, Go, Python, and Node runtimes.

### Capabilities

- **Cross-Language Trace Auditing**: Tracks request spans across frontend browsers and backend microservices, recording cross-language execution hops.
- **Latency & Bottleneck Detection**: Identifies services exceeding SLA latency thresholds or consuming disproportionate processing budgets.
- **Error Propagation Tracking**: Extracts downstream error states and timeout failures with span IDs and service names.
- **Compliance & Health Status**: Assigns deterministic audit ratings (`PASS`, `WARN`, `FAIL`) to incoming distributed transactions.

### Runnable Example

```typescript
import {
  evaluateRequestTrace,
  TracePipeline,
} from '@/lib/request-trace-evaluator';

const pipeline: TracePipeline = {
  traceId: 'trace-8841',
  spans: [
    {
      spanId: 'span-client-1',
      serviceName: 'browser_client',
      runtime: 'typescript',
      durationMs: 45,
      status: 'ok',
    },
    {
      spanId: 'span-gw-1',
      parentSpanId: 'span-client-1',
      serviceName: 'api_gateway',
      runtime: 'go',
      durationMs: 25,
      status: 'ok',
    },
    {
      spanId: 'span-recon-1',
      parentSpanId: 'span-gw-1',
      serviceName: 'reconciliation_service',
      runtime: 'python',
      durationMs: 180,
      status: 'ok',
    },
    {
      spanId: 'span-db-1',
      parentSpanId: 'span-recon-1',
      serviceName: 'database_store',
      runtime: 'node',
      durationMs: 60,
      status: 'ok',
    },
  ],
  startTimeMs: 1000,
  endTimeMs: 1350,
};

const result = evaluateRequestTrace(pipeline, { slaThresholdMs: 2000 });
console.log(result.isValid); // true
console.log(result.crossLanguageHops); // 3
console.log(result.complianceAuditStatus); // 'PASS'
```

### Limits and Not Covered Yet

- Kernel-level eBPF network packet tracing is not supported; spans must be instrumented at the application or gateway layer.
- Trace sampling policies across extremely high-volume streams (>100k requests/sec) require external OpenTelemetry collector aggregation.

---

## Verify-and-Repair Quality Loop

The `IntakeResultVerifier` and `IntakeRepairLoop` (`lib/verify-repair.ts`) review intake reconciliation records against a declarative quality rubric, remediate mechanical defects across iterative passes, maintain an append-only JSONL audit ledger, and flag non-mechanical faults for human review.

### Quality Scoring Rubric

The verifier scores intake outputs across four checks defined in `lib/rubric.json`:

| Check ID | Description | Weight | Passing Criteria |
|---|---|---|---|
| `schema_integrity` | Payload completeness | 25 | `applicantId`, `status`, `confidenceScore`, `discrepancies`, and `auditLog` exist and match types |
| `status_consistency` | State machine & safety invariants | 30 | Status matches valid enum (`APPROVED`, `FLAGGED`, `REJECTED`, `INCOMPLETE`); auto-submission disabled if blocking discrepancies exist |
| `confidence_bounds` | Confidence score range | 20 | `confidenceScore` is a valid number bounded between 0.0 and 1.0 |
| `audit_completeness` | Audit log integrity | 25 | Valid ISO timestamp, non-negative `rulesEvaluated`, and non-empty `verdict` |

Minimum passing score: **80 / 100**.

### Before & After Repair Example

#### Input (Defective Payload)
```typescript
const defectiveIntakeResult = {
  applicantId: 'app-9872',
  status: ' approved ', // unnormalized casing
  eligibleForAutoSubmission: true, // unsafe: blocking discrepancy present
  confidenceScore: 1.45, // out of range > 1.0
  discrepancies: [
    {
      field: 'incomeVariance',
      severity: 'blocking',
      declaredValue: 20000,
      evidenceValue: 45000,
      reason: 'Blocking disparity',
      remediationAction: 'Provide updated W-2',
    },
  ],
  auditLog: {
    timestamp: '', // missing timestamp
    rulesEvaluated: -1, // invalid count
    verdict: 'Initial intake',
  },
};

// Initial verification score: 55 / 100 (FAIL)
```

#### Output (After Repair Loop)
```typescript
import { repairIntakeResult } from '@/lib/verify-repair';

const outcome = repairIntakeResult(defectiveIntakeResult);

console.log(outcome.passed); // true
console.log(outcome.score);  // 100 / 100
console.log(outcome.rounds); // 1
console.log(outcome.result.status); // 'FLAGGED' (safely downgraded)
console.log(outcome.result.eligibleForAutoSubmission); // false
console.log(outcome.result.confidenceScore); // 1.0 (clamped)
console.log(outcome.ledger);
// ["{\"round\":1,\"timestamp\":\"2026-11-29T...\",\"scoreBefore\":55,\"scoreAfter\":100,\"passed\":true,\"fixesApplied\":[...]}"]
```

### Non-Mechanical Fault Handling
Non-mechanical defects (such as missing applicant IDs or unparseable corrupted statuses) are never fabricated or guessed. These entries are preserved as-is and emitted in `reportedIssues` for human review.

## Cloud Support Incident Diagnostics & Release Lifecycle Timeline Engine

`SupportIncidentAnalyzer` evaluates infrastructure failure traces (container OOM crashes, package dependency conflicts, kernel regressions, configuration drift), maps upstream release lifecycle stages, and generates customer-facing communications and operational mitigations:

```typescript
import { SupportIncidentAnalyzer } from '@/lib/support-incident-analyzer';

const analyzer = new SupportIncidentAnalyzer();

const result = analyzer.analyzeIncident({
  incidentId: 'inc-9901',
  severity: 'p1_outage',
  affectedService: 'identity-verification-worker',
  environment: 'production',
  logTrace: 'FATAL: container died with exit code 137, cgroup out of memory, oomkilled by linux kernel',
  packageContext: {
    packageName: 'verification-daemon',
    installedVersion: '2.4.1',
    lifecycleStage: 'qa_verification',
  },
  reportedAtMs: Date.now() - 3600000,
  slaTargetHours: 4,
});

console.log(result.rootCause); // 'container_runtime_fault'
console.log(result.slaStatus); // 'on_track'
console.log(result.customerSummary.estimatedFixWindowDays); // { minDays: 2, maxDays: 5 }
console.log(result.mitigation.immediateWorkaround);
// 'Scale container memory limit ceiling and restart pods with increased cgroup limit'
```

### Limits and Coverage
- Incident log analysis covers common container runtime exits, dpkg/apt package conflicts, kernel panics, and security policy denials.
- Custom proprietary hardware kernel drivers require manual vendor diagnostic review.

## Telemetry Stream Verifier & Metering Event Reconciliation Engine

`verifyTelemetryBatch` and `batchReconcileStreams` validate, reorder, and aggregate high-throughput distributed event streams (meter readings, transit/energy voucher consumption, device voltage/current telemetry) into verified Charge Detail Records (CDR) with dynamic tariff pricing and anomaly detection:

```typescript
import {
  verifyTelemetryBatch,
  TelemetryReading,
  TariffRateConfig,
} from '@/lib/telemetry-stream-verifier';

const readings: TelemetryReading[] = [
  {
    sessionId: 'sess-alpha-101',
    meterId: 'meter-grid-01',
    timestamp: '2026-11-30T10:00:00.000Z',
    meterValueKwh: 120.0,
    voltageV: 230,
    currentA: 16,
  },
  {
    sessionId: 'sess-alpha-101',
    meterId: 'meter-grid-01',
    timestamp: '2026-11-30T10:30:00.000Z',
    meterValueKwh: 135.5,
    voltageV: 231,
    currentA: 16,
  },
];

const tariff: TariffRateConfig = {
  baseRatePerKwh: 0.35,
  peakRatePerKwh: 0.50,
  peakHoursUtc: [17, 18, 19, 20],
  currency: 'EUR',
};

const cdr = await verifyTelemetryBatch(readings, tariff);
console.log(cdr.status);          // 'COMPLETED'
console.log(cdr.totalKwh);        // 15.5
console.log(cdr.totalCost);       // 5.43 EUR
console.log(cdr.auditChecksum);   // 64-character SHA-256 hash
```

### Key Capabilities
- **Out-of-Order Stream Ingestion:** Automatically sorts incoming event batches chronologically and handles identical timestamp intervals.
- **Protocol Anomaly Detection:** Detects negative initial values, meter rollbacks (`METER_ROLLBACK`), voltage threshold violations (`VOLTAGE_OUT_OF_BOUNDS`), and current spikes (`CURRENT_OVERLOAD`).
- **Dynamic Tariff Rating:** Segregates peak versus off-peak consumption windows according to configurable UTC schedules.
- **Deterministic Cryptographic Audit Hash:** Computes a canonical SHA-256 audit digest across immutable session parameters.

### Limitations
- In-memory aggregation operates per batch session; multi-day long-running sessions spanning gigabytes of telemetry should stream into partitioned cloud storage.
- Real-time hardware meter clock synchronization drift beyond ±1 hour should be calibrated via NTP before ingestion.

## Deterministic Solution Verifier & Reproducible Task Environment

The `Deterministic Solution Verifier` (`lib/deterministic-solution-verifier.ts`) evaluates candidate software solutions across reproducible development and evaluation harnesses. It enforces operational bounds, validates invariant rules, and deterministically identifies and rejects incomplete or hard-coded approaches.

### Capabilities
- **Anti-Hardcoding Detection**: Evaluates candidate source code for static value returns without conditional branching and identifies test output mirroring.
- **Completeness Verification**: Ensures 100% test passing rates and verifies assertion counts meet configured safety thresholds.
- **Resource Boundary Enforcement**: Audits execution duration and memory allocation against strict ceiling limits.
- **Deterministic Cryptographic Signature**: Generates a 64-bit reproducible hexadecimal digest over the evaluation trace.

### Runnable Example
```typescript
import {
  verifyCandidateSolution,
  CandidateArtifact,
  VerifierConfig,
} from './lib/deterministic-solution-verifier';

const config: VerifierConfig = {
  maxDurationMs: 3000,
  maxMemoryBytes: 64 * 1024 * 1024,
  minAssertionsCount: 5,
  forbidLiteralHardcoding: true,
};

const candidate: CandidateArtifact = {
  solutionId: 'eval-opt-104',
  taskCategory: 'performance_optimization',
  diffOrSource: `
    export function batchFilter(items: number[]): number[] {
      return items.filter((x) => x % 2 === 0);
    }
  `,
  runtimeDurationMs: 145,
  runtimeMemoryBytes: 8 * 1024 * 1024,
  testResults: [
    { testId: 't-1', name: 'filters odd numbers', passed: true, durationMs: 20, assertionsCount: 3 },
    { testId: 't-2', name: 'handles empty input', passed: true, durationMs: 15, assertionsCount: 2 },
  ],
};

const report = verifyCandidateSolution(candidate, config);
console.log(report.verdict);                 // 'ACCEPTED'
console.log(report.confidenceScore);         // 1.0
console.log(report.deterministicSignature);  // '3a7f8b91c02e5d41'
```

### Limitations
- Static analysis heuristics identify common non-procedural shortcuts; full formal semantic verification requires symbolic execution or model checking.
- Resource profiling metrics rely on runtime harness reporters and should be isolated within containerized sandboxes for untrusted code execution.

## Mobile QA & Live-Ops Release Gate

`lib/mobile-qa-release-gate.ts` provides `evaluateMobileQARelease()` to validate cross-platform mobile builds (`ios`, `android`) across prototype-to-live-ops release stages against FPS floors, crash-free SLAs, locale coverage, and open defect severity with reproduction step enforcement.

### Runnable Example

```typescript
import { evaluateMobileQARelease } from './lib/mobile-qa-release-gate';

const report = evaluateMobileQARelease(
  { buildId: 'rc-101', stage: 'release_candidate', targetPlatforms: ['ios', 'android'], requiredLocales: ['en'], minFps: 55, minCrashFreeRate: 0.995 },
  [
    { deviceId: 'iphone-15', platform: 'ios', osVersion: '18.1', observedFps: 60, crashFreeRate: 0.999, smokePassed: true, verifiedLocales: ['en'] },
    { deviceId: 'pixel-8', platform: 'android', osVersion: '15', observedFps: 58, crashFreeRate: 0.998, smokePassed: true, verifiedLocales: ['en'] },
  ],
  [],
);
console.log(report.verdict, report.releaseDigest); // 'GO'
```

### Limits and Not Covered Yet

- Automated device-farm video capture and binary profiling remain delegated to external test runners (Appium / Maestro).

## Use it from an agent

To use GovPass benefits intake reconciliation and eligibility verification from Claude Code, Codex, or Cursor:
1. Install or copy the skill: `cp -r skills/intake-reconcile ~/.claude/skills/`
2. Run automated intake verification: "Reconcile applicant app-9872 against W-2 and state ID documents using govpass"

## Scalable LLM API Workflow Gateway

`lib/llm-workflow-gateway.ts` provides `LlmWorkflowGateway` to mediate backend LLM integrations (`chat`, `summarization`, `workflow_automation`, `recommendation`) with role/feature RBAC, sliding-window rate limits, idempotent TTL response caching, primary/fallback provider routing, and deterministic audit digests.

### Runnable Example
```typescript
import { LlmWorkflowGateway } from './lib/llm-workflow-gateway';

const gateway = new LlmWorkflowGateway(
  {
    allowedRoles: ['engineer'],
    allowedFeatures: ['summarization', 'workflow_automation'],
    maxPromptChars: 2000,
    maxTokensCeiling: 1000,
    rateLimitPerMinute: 30,
  },
  async () => ({ model: 'primary-v1', content: 'Incident summary ready.', tokensUsed: 64 }),
);

const res = await gateway.execute({
  requestId: 'req-101',
  userId: 'user-7',
  role: 'engineer',
  feature: 'summarization',
  prompt: 'Summarize deployment latency changes.',
  maxTokens: 256,
});
console.log(res.cacheHit, res.auditHash);
```

### Limits
- Caches responses and tracks sliding rate-limit windows in memory for single-instance runtimes; multi-replica clusters should plug a distributed store such as Redis ahead of the adapter.
- Evaluates request/response invariants around injected async provider adapters rather than shipping hard-coded vendor SDK credentials.

## Platform Release & Documentation Parity Gate

`lib/platform-release-check.ts` provides `evaluatePlatformRelease` to verify full-stack service releases across CI stage pass/coverage thresholds, security scans, non-destructive DB migration rules, and endpoint documentation parity.

### Runnable Example
```typescript
import { evaluatePlatformRelease } from './lib/platform-release-check';

const decision = await evaluatePlatformRelease({
  serviceName: 'internal-portal-api',
  version: '1.4.0',
  changedEndpoints: ['POST /api/enrollments'],
  documentedEndpoints: ['POST /api/enrollments'],
  ciStages: [{ name: 'unit-tests', passed: true, coveragePct: 90 }],
  migrations: [],
  securityScanPassed: true,
});
console.log(decision.ready, decision.releaseDigest);
```

### Limits
- Checks declared CI/migration manifests and an optional async documentation probe rather than running live container builds or cloud deployments directly.

## Combined with GhostSearch (`integrations/ghostsearch/`)

Pairs GovPass intake reconciliation (`reconcileIntakeRecord`) with [GhostSearch](https://github.com/itsoumya-d/ghostsearch) client-side document retrieval to fetch cited policy guidance for discrepancies without duplicating search code:
```bash
node integrations/ghostsearch/example.mjs --ghostsearch=../ghostsearch/dist/index.js
```

## Combined with Survey Analytics Privacy Runtime (`integrations/survey-analytics-privacy-runtime/`)

Pairs GovPass intake reconciliation (`reconcileIntakeRecord`) with [survey-analytics-privacy-runtime](https://github.com/itsoumya-d/survey-analytics-privacy-runtime) (`PrivacyEnforcer`) to aggregate applicant cohort metrics while enforcing country k-anonymity thresholds:
```bash
node integrations/survey-analytics-privacy-runtime/example.mjs --runtime=../survey-analytics-privacy-runtime
```

## Durable AI Orchestration & Evaluation Pipeline

`lib/durable-workflow-pipeline.ts` adds `runProductionWorkflow` and `applyReviewDecision` to run multi-stage creative-to-planning pipelines (`brief_parse` -> `planning` -> `visual_spec`) with per-stage evaluation gates, cumulative USD budget ceilings, checkpoint resume across transient failures, and human-in-the-loop review transitions.

### Runnable Example
```typescript
import { applyReviewDecision, runProductionWorkflow } from './lib/durable-workflow-pipeline';

const state = await runProductionWorkflow(
  {
    briefId: 'brief-101',
    title: 'Scene 4 Previs Package',
    rawText: 'Interior night hangar, crane push toward cockpit.',
    maxBudgetUsd: 5.0,
    minQualityScore: 75,
  },
  {
    brief_parse: async () => ({ artifact: { scenes: 1 }, costUsd: 1.0, latencyMs: 120, model: 'planner-v1' }),
    planning: async (_b, parsed) => ({ artifact: { shots: ['wide'], parsed }, costUsd: 1.5, latencyMs: 180, model: 'planner-v1' }),
    visual_spec: async (_b, plan) => ({ artifact: { storyboardFrames: 2, plan }, costUsd: 2.0, latencyMs: 240, model: 'visual-v1' }),
  },
);
const approved = applyReviewDecision(state, { reviewerId: 'lead-1', action: 'approve', comment: 'Ready.' });
console.log(approved.status, approved.totalCostUsd, approved.auditDigest);
```

Measured with `npm test -- __tests__/lib/durable-workflow-pipeline.test.ts` on Node 20: 0 stage-gated resume/eval checks -> 7/7 passing assertions in 0.70 s (1 command).

### Limits and Not Covered Yet
- Persists stage checkpoints in returned `WorkflowRunState` objects rather than managing external database connections or background job queues directly.
- Evaluates deterministic stage artifact completeness and injected custom rubrics; multimodal visual pixel inspection remains delegated to external model providers.

## Interactive Multi-Modal Output & A/B Variant Gate

`lib/multimodal-product-eval.ts` adds `validateMultimodalResponse`, `evaluateExperimentVariant`, and `benchmarkMultimodalGate` to validate structured response blocks (`card`, `chart`, `quiz`, bounded `text`) with secret redaction and enforce retention-lift, sample-size, and latency gates on experiment rollouts.

Measured with `npx jest __tests__/lib/multimodal-product-eval.test.ts` on Node 20:
- Baseline unguarded rollout (ignores wall-of-text caps, schema bounds, sample thresholds, and latency regressions): **5/12 (`0.4167`)**.
- Governed multi-modal + A/B experiment gate: **12/12 (`1.0000`)**.

### Runnable Example
```typescript
import { validateMultimodalResponse, evaluateExperimentVariant } from './lib/multimodal-product-eval';

const audit = validateMultimodalResponse([{ type: 'quiz', title: 'Derivative check', options: ['2x', 'x'], correctIndex: 0 }]);
const gate = evaluateExperimentVariant(
  { variantId: 'ctrl', sampleSize: 1500, retentionPct: 40, medianLatencyMs: 200 },
  { variantId: 'cards-v2', sampleSize: 1500, retentionPct: 43, medianLatencyMs: 220 },
  { minSamples: 1000, minRetentionLiftPct: 1.5, maxLatencyDeltaMs: 50 },
);
console.log(audit.passed, gate.promote, gate.retentionLiftPct);
```

### Limits and Not Covered Yet
- Evaluates offline structured block payloads and aggregated variant metrics rather than streaming token-by-token SSE responses or running Bayesian multi-armed bandit traffic allocation live.

---

## Event-Driven Microservice & API Dispatch Engine

`lib/event-driven-dispatch.ts` adds `createEventDispatchPipeline`, `dispatchServiceEvent`, and `benchmarkEventDispatch` to process typed Node.js/TypeScript domain events with idempotency-key deduplication, secret-pattern and payload-byte guards, bounded retry recovery, and dead-letter routing (`dlq`).

Measured on the 12-case event dispatch eval (`npx jest --watchman=false __tests__/lib/event-driven-dispatch.test.ts` / `benchmarkEventDispatch()`):
- Before (unguarded single-shot handler without idempotency, retries, or secret/size checks): **3 / 12 (`0.25`)**.
- After (`createEventDispatchPipeline` + `dispatchServiceEvent`): **12 / 12 (`1.00`)** (`5 delivered, 2 deduped, 1 dlq, 4 rejected`).

### Runnable Example
```typescript
import { createEventDispatchPipeline, dispatchServiceEvent } from './lib/event-driven-dispatch';

const pipeline = createEventDispatchPipeline({
  serviceName: 'workflow-events',
  maxRetries: 2,
  maxPayloadBytes: 2048,
  handler: async (evt) => ({ accepted: evt.eventId }),
});
const receipt = await dispatchServiceEvent(pipeline, {
  eventId: 'evt-1',
  eventType: 'workflow.audit.requested',
  idempotencyKey: 'idem-1',
  correlationId: 'corr-1',
  payload: { step: 'verify' },
});
console.log(receipt.status, receipt.attempts);
```

### Limits and Not Covered Yet
- Uses an in-memory receipt cache and injected `idempotencyLookup` adapter rather than embedding an AWS SQS, SNS, or DynamoDB SDK client directly.

### Event Router for Serverless Integrations

`createEventRouter`, `dispatchRoutedEvent`, and `summarizeEventRouter` route each envelope to a typed handler by event type — exact match first, then the longest `prefix.*` wildcard, then a `*` catch-all or fallback handler. Every route gets its own dispatch pipeline above, so retries, idempotency deduplication, secret/size guards, and DLQ routing apply per route. Events with no route go to the router DLQ with `attempts: 0` and a `no route for event type ...` reason instead of being silently dropped, and `summarizeEventRouter` reports delivered/deduped/dlq counts per event type for monitoring.

Measured on the fixed 10-case routing eval (`benchmarkEventRouting()`):
- Before (single handler, no routing): **5 / 10 (`0.50`)**.
- After (`createEventRouter` + `dispatchRoutedEvent`): **10 / 10 (`1.00`)** (`6 delivered, 1 deduped, 1 dlq, 2 rejected`).

```typescript
import { createEventRouter, dispatchRoutedEvent, summarizeEventRouter } from './lib/event-driven-dispatch';

const router = createEventRouter({
  serviceName: 'intake-router',
  maxRetries: 2,
  maxPayloadBytes: 2048,
  routes: {
    'claim.created': async (evt) => ({ accepted: evt.eventId }),
    'claim.*': async (evt) => ({ accepted: evt.eventId }),
  },
  fallback: async (evt) => ({ accepted: evt.eventId }),
});
const receipt = await dispatchRoutedEvent(router, {
  eventId: 'evt-9', eventType: 'claim.updated', idempotencyKey: 'idem-9',
  correlationId: 'corr-9', payload: { step: 'verify' },
});
console.log(receipt.status, summarizeEventRouter(router).byEventType);
```

### Router Limits
- Pattern syntax is exact types, a single trailing `.*` wildcard, or `*` only; pipelines remain in-memory (inject `idempotencyLookup` for a DynamoDB-backed store) with no Lambda/SQS/Secrets Manager SDK wiring in this layer.

---

## GovPass + PulseNet Compliance & Governance Bridge

`integrations/pulsenet/governance-bridge.ts` combines GovPass (`reconcileIntakeRecord`) with PulseNet's public `auditPipelineGovernance` interface to enforce lineage completeness, raw PII redaction, retention bounds, and cohort parity (`6/6` Jest integration tests passing across the 12-record fixture batch vs `0/12` governance checks before wiring).

```bash
PULSENET_ENTRY=/path/to/pulsenet/dist/index.mjs node integrations/pulsenet/example.mjs
npx jest __tests__/integrations/pulsenet-bridge.test.ts
```

### Limits
- Runs in-memory against normalized intake batches and injected `PulseNetGovernanceClient` adapters; cross-region SQL warehouse lineage remains external.

---

## Resilient Async View States & Offline Recovery

`lib/resilient-view-sync.ts` (`fetchWithRecoveryState`, `IdempotentRecoveryQueue`) and `components/AsyncRecoveryView.tsx` separate `loading`, `empty`, `offline`, `error`, and `ready` UI recovery states while validating payloads element-by-element and draining deduplicated mutations without dropping retry counters.

On a fixed 200-request benchmark with 40% injected transient 503/offline faults (`__tests__/lib/resilient-view-sync.test.tsx`), recovery rate improved from `120 / 200` (single-shot unqueued baseline) to `200 / 200` unique requests committed with `0` duplicates.

```bash
npx jest __tests__/lib/resilient-view-sync.test.tsx
```

### Limits and Not Covered Yet
- Uses an in-memory `IdempotentRecoveryQueue` and injected `isOnline`/`fetcher` adapters rather than binding directly to `AsyncStorage` or background OS fetch tasks; scheduled retries are delegated to caller-triggered `flush()` calls.

---

## GovPass + Broadcast Control Service Bridge

`integrations/broadcast-control-service/governance-bridge.ts` combines GovPass (`reconcileIntakeRecord`) with `broadcast-control-service`'s public compliance and reliability API (`/channels/:id/compliance/evaluate`, `/channels/:id/reliability`) to block invalid notices, over-length commercial breaks (`>120s`), missing captions, and degraded channels (`0 / 6 -> 6 / 6` Jest checks passing; `rowsIn === rowsOut + rowsRejected` invariant across 10/10 fixture rows).

```bash
BROADCAST_CONTROL_URL=http://localhost:3000 BROADCAST_CONTROL_API_KEY=$API_KEY node integrations/broadcast-control-service/example.mjs
npx jest __tests__/integrations/broadcast-control-bridge.test.ts
```

### Limits and Not Covered Yet
- Evaluates discrete notice batches via `BroadcastControlClient` HTTP/module adapters in memory; database-backed rundown state and live Fastify server hosting stay in `broadcast-control-service`.

---

## GovPass + aeo_geo Policy & Citation Audit Bridge

`integrations/aeo_geo/policy-audit-bridge.ts` combines GovPass (`reconcileIntakeRecord`) with `aeo_geo`'s public `/api/ai-audit` and `/api/crawl-site` HTTP APIs to verify discovered public policy documents and answer-engine citations (`6/6` Jest integration tests passing on fixture HTTP server vs `0` automated policy citation checks before wiring).

```bash
AEO_GEO_URL=http://127.0.0.1:4100 node integrations/aeo_geo/example.mjs
npx jest --watchman=false __tests__/integrations/aeo-geo-bridge.test.ts
```

### Limits
- Runs against `aeo_geo` public HTTP endpoints (`DISCOVER`, `SCRAPE`, `CHECK_VISIBILITY_BATCH`) capped at 12 batch checks per run; external crawl rate limits depend on the upstream `aeo_geo` instance.

---

## GovPass + Document Control API Evidence & Retrieval Bridge

`integrations/document-control-api/adapter.ts` combines GovPass (`reconcileIntakeRecord`) with `document-control-api`'s public `POST /retrieval/search` HTTP API so discrepancy resolution cites controlled agency policies (`0 / 12` baseline citations -> `12 / 12` matched citations, `Recall@3 = 1.0000` across `6 / 6` Jest tests).

```bash
DOCUMENT_CONTROL_API_URL=http://127.0.0.1:8000 DOCUMENT_CONTROL_API_KEY=$API_KEY node integrations/document-control-api/example.mjs
npx jest --watchman=false __tests__/integrations/document-control-api.test.ts
```

---

## Reproducible Coding-Task RL Environment & Reward Verifier

`lib/rl-task-env.ts` adds `evaluateTaskEpisode` and `runTaskEnvironmentEval` to grade coding-agent trajectories against reproducible environment budgets (`maxSteps`, `maxDurationMs`), mandatory named verification checks (`requiredChecks`), forbidden bypass patterns (`forbiddenPatterns`), explicit runner failure classification (`TaskEnvError`), and deterministic 64-bit episode signatures.

Measured on the 12-case fixed environment benchmark (`npx jest __tests__/lib/rl-task-env.test.ts`):
- Naive exit-code-only baseline (`exitCodeZero`): **4 / 12 (`0.3333`)** (accepts skipped checks, `--no-verify`, static `return true;` hacks, and budget overruns)
- `evaluateTaskEpisode`: **12 / 12 (`1.0000`)** across `6 / 6` unit tests

### Runnable Example
```typescript
import { evaluateTaskEpisode } from './lib/rl-task-env';

const res = evaluateTaskEpisode(
  { envId: 'env-retry-01', seed: 42, maxSteps: 6, maxDurationMs: 5000, requiredChecks: ['unit:queue', 'typecheck'] },
  { trajectoryId: 'traj-1', patchDiff: 'export const ok = (n: number) => n > 0;', stepsUsed: 3, durationMs: 900, exitCodeZero: true, executedCheckResults: { 'unit:queue': true, typecheck: true } },
);
console.log(res.passed, res.reward, res.signature);
```

### Limits and Not Covered Yet
- Evaluates structured episode trajectories and patch diffs deterministically in memory rather than provisioning ephemeral Docker containers or executing untrusted shell scripts directly.

---

## Function AI Operating System & Skill Router

`lib/function-ai-os.ts` compiles a business function discovery specification (`FunctionOperatingSystem`) into a typed skill, workflow, and connector runtime with budget enforcement, connector health checks, human-in-the-loop approval gates, and failure wrapping (`AiOsError`).

Measured on the 12-case fixed discovery-routing evaluation (`npx jest __tests__/lib/function-ai-os.test.ts`):
- Uncalibrated keyword-only baseline: **6 / 12 (`0.5000`)**
- `FunctionOperatingSystem`: **12 / 12 (`1.0000`)** across `6 / 6` unit and invariant tests

### Runnable Example
```typescript
import { FunctionOperatingSystem } from './lib/function-ai-os';

const os = new FunctionOperatingSystem({
  functionName: 'finance-ops',
  connectors: [{ connectorId: 'erp', domain: 'finance', healthy: true, adapter: async () => ({ matched: true }) }],
  skills: [{ skillId: 'reconcile', requiredConnectors: ['erp'], estimatedCostUsd: 0.4 }],
  workflows: [{ workflowId: 'wf-reconcile', intentKeywords: ['invoice', 'reconcile'], skillId: 'reconcile', requiresHumanApproval: false, maxCostUsd: 1.0 }],
});
const res = await os.dispatch({ taskId: 't-1', requestText: 'reconcile invoice', payload: {}, budgetUsd: 1.0 });
console.log(res.decision, res.costUsd);
```

### Limits and Not Covered Yet
- Executes in-process TypeScript `ConnectorDefinition.adapter` callbacks rather than managing external OAuth token refreshes or persistent cross-process queues.

---

## Enterprise IAM & Sovereign Preflight Gate

Together, `govpass` and `enterprise-iam-scim-core` combine applicant intake document reconciliation with SCIM active directory status, OIDC PKCE/replay checks, and sovereign preflight rules via [`integrations/enterprise-iam-scim-core`](integrations/enterprise-iam-scim-core/README.md) so no income-approved claim auto-submits under an unsafe or replayed session (`baseline=2/6 -> gated=6/6`, `6/6` integration tests green).
Run: `node integrations/enterprise-iam-scim-core/example.mjs --iam-dir=/path/to/enterprise-iam-scim-core` (or `npx jest __tests__/integrations/enterprise-iam-scim-core.test.ts`).
Limits: Unit tests inject `IamIdentityClient` for Node-only CI, whereas `createDotnetIamClient` / `example.mjs` invoke `.NET 10` directly.

---

## Citation-Backed Review & Audit Gate

`lib/citation-review-gate.ts` adds `evaluateAndGateLlmOutput` to verify LLM-generated compliance claims against supplied source clauses (`docId`, `clauseRef`, verbatim excerpt normalization, and confidence thresholds) and gate release on an explicit human reviewer approval callback with a deterministic audit digest.

Measured on the 6-case compliance benchmark (`npx jest __tests__/lib/citation-review-gate.test.ts`):
- Unverified draft pass-through: **0 / 5 controls checked (`2 / 6` safe decisions)** (allows fabricated quotes and missing clauses)
- `evaluateAndGateLlmOutput`: **5 / 5 controls checked (`6 / 6` safe decisions)** across `7 / 7` unit tests

### Runnable Example

```typescript
import { evaluateAndGateLlmOutput } from './lib/citation-review-gate';

const result = await evaluateAndGateLlmOutput(
  { workflowId: 'wf-doc-audit', modelId: 'gpt-4o-compliance', requireHumanApproval: true, minReviewerConfidence: 0.8 },
  [{ docId: 'sop-1', clauseRef: 'Section 4.1', content: 'Outputs must retain a verbatim excerpt and reviewer sign-off.' }],
  {
    requestId: 'req-42',
    claims: [{ claimId: 'c1', text: 'Sign-off required.', citedDocId: 'sop-1', citedClauseRef: 'Section 4.1', quotedSpan: 'verbatim excerpt and reviewer sign-off', confidence: 0.93 }],
  },
  async () => ({ reviewerId: 'qa-1', decision: 'APPROVED' }),
);
console.log(result.status, result.controlsPassed, result.auditRecord.auditHash);
```

### Limits and Not Covered Yet

- Performs normalized substring matching against pre-chunked source clauses rather than cross-page OCR layout reconstruction or semantic entailment scoring.

---

## Architecture Blueprint & Traceability Validator

`lib/architecture-blueprint-validator.ts` (`validateArchitectureBlueprint`, `reviewArchitectureProposal`, `benchmarkArchitectureBlueprintReview`) validates acyclic software architecture blueprints, integration contracts (transport, auth mode, idempotency keys, event dead-letter topics), non-functional SLA bounds (availability and p99 latency), and requirement traceability matrices against system baselines.

Measured on the fixed 12-case architecture review suite (`npx jest __tests__/lib/architecture-blueprint-validator.test.ts`):
- Unguarded blueprint-name baseline: **3 / 12 (`0.25`)** -> governed `reviewArchitectureProposal`: **12 / 12 (`1.0`)** across `7 / 7` unit tests (`4 / 4` controls verified).

```typescript
import { reviewArchitectureProposal } from './lib/architecture-blueprint-validator';
const report = reviewArchitectureProposal(
  { proposalId: 'prop-101', targetBlueprintId: 'bp-core', summaryNotes: 'Adds idempotent API.', expectedAvailabilityPct: 99.95, expectedP99LatencyMs: 180, contracts: [{ contractId: 'c1', transport: 'REST', authMode: 'OAUTH2', schemaVersion: '1.0', isMutating: true, idempotencyKeyHeader: 'Idempotency-Key' }], traceabilityMatrix: [{ requirementId: 'REQ-1', componentId: 'api-gw', verificationTestId: 't-1', critical: true }] },
  { blueprintId: 'bp-core', revision: 'Rev-1', minAvailabilityPct: 99.9, maxP99LatencyMs: 250, components: [{ componentId: 'api-gw', ownerTeam: 'platform', dependencies: [], exposedInterfaces: ['/v1/orders'] }] },
);
console.log(report.verdict, report.traceabilityCoverage, report.blueprintDigest);
```

Limits: validates in-memory component graphs and injected registry probe callbacks rather than querying external CMDBs or executing live OpenTelemetry latency traces.

---

## Governance & Mobile Release Bridge (`certiflow-ai`)

Together, `govpass` and `certiflow-ai` gate intake auto-submission and iOS/Android release candidates (`>= 58 FPS`, `<= 16.6ms` frames) against `certiflow-ai`'s live `/api/verify`, `/api/health`, and `/api/export` HTTP endpoints via [`integrations/certiflow-ai`](integrations/certiflow-ai/README.md) (`baseline=5/12 -> governed=12/12` safe decisions across 12 compliance cases).
Run: `CERTIFLOW_URL=http://127.0.0.1:3000 node integrations/certiflow-ai/example.mjs` (or `npx jest --watchman=false __tests__/integrations/certiflow-ai-bridge.test.ts`).
Limits: Jest integration tests run an in-process HTTP server matching `certiflow-ai` schemas; `example.mjs` requires a live `certiflow-ai` URL.

---

## Enterprise Backend & RAG Workflow Eval Suite

`lib/enterprise-rag-eval.ts` (`evaluateRagWorkflowCase`, `runEnterpriseRagEvalSuite`) validates Python/Node/TypeScript/Go enterprise backend API probes alongside RAG citation grounding (`chunkId`), expected-fact recall, latency budgets, and tool-call ceilings, emitting deterministic digests for CI and stakeholder review.

Measured on the 12-case eval suite (`npx jest --watchman=false __tests__/lib/enterprise-rag-eval.test.ts`): naive non-empty answer checks score **6 / 12 (`0.5`)** -> governed `runEnterpriseRagEvalSuite` scores **12 / 12 (`1.0`)** across `6 / 6` tests.

```typescript
import { evaluateRagWorkflowCase } from './lib/enterprise-rag-eval';
const report = await evaluateRagWorkflowCase(
  { caseId: 'c1', query: 'Retention period?', retrievedChunks: [{ chunkId: 'ck-1', docId: 'd1', text: '7 years' }], answer: 'Retain 7 years [ck-1].', citations: ['ck-1'], expectedFacts: ['7 years'], toolCallsCount: 1, maxToolCalls: 3, latencyMs: 250 },
  { maxLatencyMs: 800, minFactRecall: 0.5, requireCitations: true },
);
console.log(report.passed, report.factRecall, report.reportDigest);
```

Limits: verifies retrieved `chunkId` grounding, normalized expected-fact recall, and injected `BackendProbeFn` HTTP callbacks rather than executing live embeddings or multi-turn agent sandboxes.

---

## Multi-Tenant Commerce Agent Action & Eval Gate

`lib/commerce-agent-action-gate.ts` (`evaluateCommerceAgentRun`, `runCommerceAgentEvalSuite`) isolates per-tenant e-commerce agent policies (`approvalThresholdCents`, `minAutoConfidence`, `allowedChannels`, `maxCostPerRunCents`), blocks disallowed channels or duplicate invoice IDs deterministically before invoking models, cross-checks integer-cent PO subtotals/tax/totals and line counts before moving money, redacts secrets in human-readable audit logs, and records downstream OMS/WMS dispatch failures.

Measured on the 12-case commerce benchmark (`npx jest --watchman=false __tests__/lib/commerce-agent-action-gate.test.ts`): confidence-only baseline matches **4 / 12** -> governed `runCommerceAgentEvalSuite` matches **12 / 12** (`6 / 6` tests passing).

```typescript
import { evaluateCommerceAgentRun } from '@/lib/commerce-agent-action-gate';
const res = await evaluateCommerceAgentRun(proposal, policy);
console.log(res.decision, res.discrepancies, res.auditSummary);
```

Limits: verifies declarative PO/invoice totals, line counts, idempotency lists, and async dispatch callbacks in memory without crawling live seller portals or running OCR models directly.

---

## Datastore Recovery Gate (`database-operations-sentinel`)

Together, `govpass` and `database-operations-sentinel` block intake auto-commit unless both applicant document reconciliation and datastore recovery preflight (`python3 -m sentinel.recovery_workflow`) report ready and human-approved (`baseline=6/12 -> combined=12/12` safe commit decisions via `npx jest --watchman=false __tests__/integrations/database-operations-sentinel.test.ts`).
Run: `node integrations/database-operations-sentinel/example.mjs --sentinel-repo=/path/to/database-operations-sentinel`.
Limits: `example.mjs` invokes `python3 -m sentinel.recovery_workflow` in a local `database-operations-sentinel` checkout; Jest suite uses an isolated Python CLI stub.

---

## Bounded Streaming Compliance & Release Contract Gate

`lib/streaming-compliance-aggregator.ts` (`aggregateLedgerStream`, `verifyFeatureReleaseContract`, `runComplianceRollupEvalSuite`) streams scope 1/2/3 ledger events into bounded integer-gram accumulators (enforcing `maxUniqueBuckets`, unit allowlists, non-negative integers, and bounded `eventId` deduplication), validates REST/GraphQL pagination caps (`<= 100`) and latency budgets with redacted health endpoints, and executes a fixed 12-case eval suite.

Measured on the 12-case rollup suite (`npx jest --watchman=false __tests__/lib/streaming-compliance-aggregator.test.ts`): naive non-empty stream checks match **4 / 12** -> governed `runComplianceRollupEvalSuite` matches **12 / 12** (`6 / 6` tests passing).

```typescript
import { verifyFeatureReleaseContract } from '@/lib/streaming-compliance-aggregator';
const outcome = await verifyFeatureReleaseContract(contract);
console.log(outcome.status, outcome.violations, outcome.redactedEndpoint);
```

Limits: aggregates in-memory `AsyncIterable` emission records and injected health probes offline without connecting directly to PostgreSQL/MongoDB or live cloud monitoring APIs.

---

## Trade Quote Extraction & Self-Improving Eval Gate

`lib/quote-extraction-eval.ts` (`computeCatalogQuote`, `buildRegressionCasesFromCorrections`, `evaluateQuoteReleaseGate`) validates catalog SKUs, prices quote lines in integer cents with basis-point VAT/tax calculation, promotes human edits and rejections into deterministic regression eval suites, and blocks releases when pass rates fall below `policy.minPassRate` or secret-redacted catalog probes fail.

```bash
npx jest --watchman=false __tests__/lib/quote-extraction-eval.test.ts
```

Measured on the 12-case quote benchmark (`npx jest --watchman=false __tests__/lib/quote-extraction-eval.test.ts`): unverified claimed-price baseline **`5 / 12` cases exact** -> catalog-verified eval gate **`12 / 12` cases exact** (`6 / 6` tests passing, zero input mutation).

### Limits and Not Covered Yet
- Resolves catalog SKUs and injected async pricing probes deterministically in memory rather than extracting speech-to-text audio transcripts or aerial CAD measurements directly.

## Runtime Admission Guard Integration (k8s-runtime-admission-guard)

`govpass` pairs with [`k8s-runtime-admission-guard`](https://github.com/itsoumya-d/k8s-runtime-admission-guard) to block automated applicant intake commits whenever the runtime workload fails Pod security or jurisdiction admission rules (`6/12` intake-only baseline -> `12/12` combined gate on the eval suite).

Run: `K8S_ADMISSION_GUARD_REPO=/path/to/k8s-runtime-admission-guard node integrations/k8s-runtime-admission-guard/example.mjs` (or `npx jest --watchman=false __tests__/integrations/k8s-runtime-admission-guard.test.ts`).

Limits: Jest suite runs against a temporary `scripts/guard.py` stub matching its public CLI contract; `example.mjs` expects a local checkout of `k8s-runtime-admission-guard`.

## Cloud Deployment Monitoring & Automated Remediation

`lib/deployment-remediation-guard.ts` evaluates production deployment snapshots (error rate, p99 latency, replica readiness, CPU saturation, and active health probe results) against explicit SLO thresholds and emits bounded, human-in-the-loop remediation plans (`NO_OP`, `SCALE_REPLICAS`, `RESTART_UNHEALTHY_PODS`, `ROLLBACK_DEPLOYMENT`, `PAGE_ON_CALL`) with typed `DeploymentRemediationError` codes (`EMPTY_INPUT`, `MALFORMED_INPUT`, `PROBE_FAILED`, `PROBE_TIMEOUT`).

Run: `npx jest --watchman=false __tests__/lib/deployment-remediation-guard.test.ts`

Measured on the 10-case SLO eval suite: **`5/10` (error-rate-only baseline) -> `10/10` (multi-signal remediation guard)**.

Limits: Evaluates injected health probes and telemetry snapshots in memory; live cluster webhook dispatch, Kubernetes API rollbacks, and PagerDuty routing remain external.

## Transactional State-Transition & Data Integrity Guard

`applyTransactionalTransition` (`lib/transactional-workflow-guard.ts`) enforces allowed domain transitions (`DRAFT -> SUBMITTED -> VERIFIED -> SETTLED | RECONCILE_HOLD`), monotonic optimistic-locking versions, SHA-256 idempotency conflict detection, integer minor-unit `debits === credits` accounting invariants, and credential-redacted persistence isolation (`WorkflowIntegrityError`).

```bash
npx jest --watchman=false __tests__/lib/transactional-workflow-guard.test.ts
```

Measured on the 12-case transition integrity suite (`evaluateWorkflowIntegritySuite`): naive state check **`5 / 12` (`0.4167`)** -> `applyTransactionalTransition` **`12 / 12` (`1.0000`, `6/6` Jest tests passing)**. Limits: enforces transition, version, balance, and idempotency contracts against caller-supplied `Map` stores and injected async `persistHook` functions rather than managing multi-node distributed database locks directly.

## LLM Control Plane Integration (llm-control-plane)

`govpass` pairs with [`llm-control-plane`](https://github.com/itsoumya-d/llm-control-plane) (`integrations/llm-control-plane/adapter.ts`) to gate automated applicant intake commits on AI assurance evaluations and cluster security checks (`POST /v1/assurance/evaluate`), lifting 12-case release gating accuracy from **`6/12` (`0.5000`)** to **`12/12` (`1.0000`)**.

Run: `node integrations/llm-control-plane/example.mjs` (or `npx jest --watchman=false __tests__/integrations/llm-control-plane-bridge.test.ts`). Limits: integration tests and `example.mjs` simulate `/v1/assurance/evaluate` over local HTTP unless `LLM_CONTROL_PLANE_URL` points to a running `llm-control-plane` API server.

## Offline/Online Mobile Sync Queue (`lib/offline-sync-queue.ts`)

`reconcileOfflineSyncBatch(mutations, serverState, config, transport?)` reconciles queued iOS/Android field mutations with idempotency deduplication, optimistic version checks, payload-byte limits, bounded retry dead-lettering, frame-budget breach tracking (`> 16 ms`), and deterministic conflict policies (`quarantine_manual`, `server_wins`, `client_wins`).

```bash
npx jest --watchman=false __tests__/lib/offline-sync-queue.test.ts
```

Measured via Jest (`7 / 7` tests passing): naive overwrite loses stale/duplicate/oversized/dead-lettered guards (`0` enforced) -> `reconcileOfflineSyncBatch` enforces all 5 guards with an order-independent 16-hex-char digest and exact `totalIn = applied + deduplicated + quarantined + deadLettered + oversized` conservation. Limits: in-memory state copy and injected async `transport` callback only; does not persist to SQLite or open live sockets.

## WCAG 2.1 AA UI Component Audit (`lib/wcag-ui-audit.ts`)

`auditWcagComponentTree(nodes)` and `contrastRatio(fgHex, bgHex)` validate normalized UI component snapshots against W3C WCAG 2.1 AA checks: accessible names on interactive controls, color contrast (`4.5:1` normal text, `3.0:1` large/bold text), `44x44px` minimum touch targets, non-decorative image alt text, and heading hierarchy order.

```bash
npx jest --watchman=false __tests__/lib/wcag-ui-audit.test.ts
```

Measured across the 12-case fixture (`7 / 7` tests passing): naive label-only check **`6 / 12`** -> `auditWcagComponentTree` **`12 / 12`**. Limits: validates declarative component snapshots offline without rendering live browser CSS cascades, pseudo-elements, or screen-reader focus traps.

## Cross-Repo Real-Time Zone Gate (`factory-monitor`)

`integrations/factory-monitor/adapter.ts` consumes [`factory-monitor`](https://github.com/itsoumya-d/factory-monitor)'s public `GET /api/v1/zones/{zone_id}/counts` JSON contract (`AggregatedCounts`) and gates zone snapshots on confidence, occlusion ratio, and non-negative net totals with exact `zonesIn = approved + flagged` conservation (`4 = 2 + 2` on the fixture).
Run end to end from a clean clone (`0` automated bridge before -> `1` command after): `node integrations/factory-monitor/example.mjs`.

## Phased Cutover & Upstream Integration Reconciliation Engine (`lib/cutover-integration-engine.ts`)

Evaluates phased legacy-to-target system cutover batches using integer basis-point caps (`canaryWeightBps`, `maxMismatchBps`), an injected partner-agency adapter (`UpstreamAgencyClient`) guarded by a consecutive-failure circuit breaker with error secret redaction, exact conservation (`totalRecords === matchedCount + mismatchedCount + fallbackCount`), and an order-independent 16-hex-char `auditDigest`.

```bash
npx jest --watchman=false __tests__/lib/cutover-integration-engine.test.ts
```

Measured via Jest (`6 / 6` tests passing) and a 1,000-record cutover batch on this host: naive unguarded rollover **`0 / 5`** failure guards enforced -> `evaluatePhasedCutover` **`5 / 5`** guards enforced (`10.283 ms` for 1,000 records, `10` bps mismatch). Limits: evaluates in-memory batch snapshots using an injected client callback; persistent distributed saga state and live HTTP retries belong to external transport workers.

## Cross-Repo Identity Conformance Gate (`gcp-workspace-identity-governor`)

`integrations/gcp-workspace-identity-governor/adapter.ts` validates [`gcp-workspace-identity-governor`](https://github.com/itsoumya-d/gcp-workspace-identity-governor)'s public `python3 -m governor.targets <cases.json>` JSON output (`checks_total`, `checks_passed`, `results[]`) and blocks agent/UI rollouts on partial conformance, missing cloud targets, unresolved drift, or un-downgraded privileged production roles (`6/12` baseline -> `12/12` in `0.933 ms` offline; `12/12` live CLI in `153.767 ms`).
Run end to end: `node integrations/gcp-workspace-identity-governor/example.mjs` (or with `--governor-dir ../gcp-workspace-identity-governor`).

## Hybrid RAG Chunking, Semantic Search & Citation Card (`lib/rag-hybrid-retriever.ts`)

`chunkDocument`, `retrieveGroundedChunks`, `evaluateHybridRetriever`, and `components/ConversationalCitationCard.tsx` provide sliding-window word chunking with overlap, metadata-filtered lexical + cosine-embedding hybrid retrieval, clickable React Native citation chips, and an inline retry CTA when embedding fails.

```bash
npx jest --watchman=false __tests__/lib/rag-hybrid-retriever.test.tsx
```

Measured across the 12-query judged benchmark (`evaluateHybridRetriever` at `topK = 1`): lexical-only baseline achieves **`0.8333` Recall@1 / `0.8333` MRR** (`10 / 12`) -> hybrid lexical + embedding retriever achieves **`1.0000` Recall@1 / `1.0000` MRR** (`12 / 12`, `6 / 6` tests passing). Limits: uses deterministic injected `EmbeddingProvider` callbacks in unit tests rather than querying live remote vector stores or hosted embedding APIs.

## ML Experiment & Preprocessing Evaluator (`lib/ml-experiment-evaluator.ts`)

`fitPreprocessor`, `transformRecords`, `scoreBinaryPredictions`, `evaluateModelExperiment`, `loadAndEvaluateExperiment`, and `runMlExperimentEvalSuite` provide leak-free train-only median imputation, numeric outlier clipping, categorical normalization, binary precision/recall/F1 evaluation, class-imbalance warnings, baseline promotion gating (`promote` / `hold` / `reject`), and typed error handling (`MlExperimentError`).

```bash
npx jest --watchman=false __tests__/lib/ml-experiment-evaluator.test.ts
```

Measured via the fixed 12-case eval suite (`runMlExperimentEvalSuite`): `0 / 12` baseline (no ML eval gate existed) -> `12 / 12` passing (`8 / 8` Jest tests). Limits: handles in-memory binary classification tables and precomputed probabilities; multi-class calibration and model training loops remain outside this module.

## Cross-Repo Vault IPC Compliance Gate (`bitwarden-desktop-vault-ipc`)

Together, `govpass` and [`bitwarden-desktop-vault-ipc`](https://github.com/itsoumya-d/bitwarden-desktop-vault-ipc) gate desktop vault IPC sessions on regional compliance policy (`evaluateVaultPolicy`), top-frame/origin/replay authorization (`DesktopIpcBroker`), and secret-key redaction (`redactForLog`) via `integrations/bitwarden-desktop-vault-ipc/adapter.ts`.
Run: `node integrations/bitwarden-desktop-vault-ipc/example.mjs` (set `VAULT_IPC_REPO_PATH` to execute live `dist/index.js`).
Measured on `integrations/bitwarden-desktop-vault-ipc/fixtures/vault-ipc-cases.json`: `0 / 6 -> 6 / 6` expected decisions matched (`2` approved, `4` blocked, `6 / 6` Jest tests passing).

## Edge Function AI Workflow Guard (`lib/edge-function-ai-guard.ts`)

`EdgeFunctionAiGuard` and `redactSensitiveText` guard Supabase-style Edge Function AI endpoints and React clients by denying unauthenticated/missing-tenant callers by default, enforcing `maxPromptChars` and `timeoutMs` bounds, redacting API keys/bearer tokens/emails/phone numbers before model calls and in audit logs, validating structured agent output against `requiredFields`, and emitting typed `viewState` (`ready` / `invalid` / `retry`) with exact count conservation (`total === allowed + blocked + failed`).

```bash
npx jest --watchman=false __tests__/lib/edge-function-ai-guard.test.ts
```

Measured on the 12-case eval suite (`evaluateEdgeGuardSuite`): unguarded passthrough baseline **`0 / 12`** -> `EdgeFunctionAiGuard` **`12 / 12`** (`conservationOk: true`, `leakedSecrets: 0`, `7 / 7` Jest tests passing). Limits: pure in-memory TypeScript guard using injected `invokeAgent` callbacks; rate limiting, persistent audit tables, and live provider retries run in the hosting runtime.

## Accessible Multi-State Form Auditor (`lib/accessible-form-audit.ts`)

`auditAccessibleForm`, `auditRemoteFormSchema`, `contrastRatio`, and `runAccessibleFormEvalSuite` validate React/TypeScript form descriptors for WCAG AA contrast (`4.5:1` normal, `3.0:1` large), `44px` minimum touch targets, accessible labels, linked `aria-live` error messages, horizontal viewport overflow, all four UI states (`loading`, `empty`, `error`, `permissionDenied`), and sensitive health/PII telemetry-key bans.

```bash
npx jest --watchman=false __tests__/lib/accessible-form-audit.test.ts
```

Measured on the 12-case deterministic suite (`runAccessibleFormEvalSuite`): naive field-id/type baseline **`2 / 12`** -> `auditAccessibleForm` **`12 / 12`** (`7 / 7` Jest tests passing in `1.23 s`). Limits: audits declarative form descriptors and injected async schema loaders offline; does not inspect live DOM focus order or screen-reader announcements in a browser.

## How it stays current

- **What is watched:** `sources.lock.json` tracks 5 official US federal benefit pages referenced by `lib/eligibility-engine.ts` (SNAP, Medicaid/CHIP, EITC, WIC, and SSI).
- **When it runs:** `.github/workflows/watch.yml` runs `python3 scripts/watch.py` daily at `06:00 UTC` (`cron: '0 6 * * *'`) and on manual `workflow_dispatch`.
- **Human approval required:** `scripts/watch.py` never edits an eligibility rule. When normalized page text changes, it writes a dated diff under `watch/<country>/<YYYY-MM-DD>.json`, updates `watch/latest.json`, and opens a GitHub issue (`Source changed: <ids>`) for human review. Upstream timeouts or HTTP failures are logged to the job summary and retried the next morning so the workflow exits `0`.
- **Runtime staleness warning:** `checkSourceFreshness` (`lib/source-watch.ts`) reads the configured `country` and `timeZone` (defaulting to the runtime system time zone) and warns when bundled rules predate the newest entry in `watch/latest.json`.

```bash
npx jest --watchman=false __tests__/lib/source-watch.test.ts
```

Limits: checks static HTML text only without executing JavaScript-rendered portals; does not connect to live notification webhooks.

## Native core (Go)

`go/scorebinarypredictions` is the Go version of `scoreBinaryPredictions` in `lib/ml-experiment-evaluator.ts`. It computes thresholded binary confusion-matrix counts, classification metrics rounded to four decimals, and class-imbalance warnings.

Why native: It runs without a Node or Python runtime, uses strict Go types and standard-library checks, and returns explicit errors on invalid inputs or integer overflow.

Run its tests: `cd go && go test -race ./...`

Parity: the Go code and the original give the same answer on all 16 cases of `fixtures/scorebinarypredictions.json`, which `scripts/native_fixtures.mjs` writes by running the original.

## Server-Driven Experiment Spec Validator (`lib/experiment-spec-validator.ts`)

`validateExperimentSpec` and `evaluateExperimentSpecs` validate server-driven UI experiment specs before rollout: unique variant IDs, weights summing to `100`, `rolloutPct` in `[0, 100]`, `minSampleSize` floors, allowlisted `componentKind` values, mandatory `fallbackId` on experimental components, non-empty guardrail metrics, and wrapped `specLoader` failures (`ExperimentSpecError`).

```bash
npx jest --watchman=false __tests__/lib/experiment-spec-validator.test.ts
# 0 / 7 spec checks before -> 7 / 7 passing (checksTotal === checksPassed + checksFailed)
```

Limits: pure TypeScript with zero `node:` imports (runs on Node, Web, and React Native); validates declarative spec objects rather than allocating live traffic buckets.

## Combined with `intercoll-repayment-ops` (`integrations/intercoll-repayment-ops/`)

`govpass` calls [`intercoll-repayment-ops`](https://github.com/itsoumya-d/intercoll-repayment-ops)'s public `/health`, `/api/accounts`, and `/api/freshness` contract (or exported JSON snapshots) to screen benefit applications for hardship fast-tracking, active disputes, and stale rule packs (`2 / 10` standard baseline -> `10 / 10` matched, `7 / 7` Jest specs passing).
Run tests: `npx jest --watchman=false __tests__/integrations/intercoll-repayment-ops.test.ts` (fixture summary: `node integrations/intercoll-repayment-ops/example.mjs`).

## Catalog Entity Reconciler (`lib/catalog-entity-reconciler.ts`)

After this, operators and full-stack engineers can reconcile incoming supplier catalog records against canonical items with structured discrepancy verdicts using `npx jest --watchman=false __tests__/lib/catalog-entity-reconciler.test.ts` (or `reconcileCatalogBatch(incoming, { canonical, priceToleranceBps })`).

Normalizes SKUs/units/ISO-4217 currencies, matches by exact SKU or deterministic token Jaccard similarity (integer basis points `0..10000`), enforces integer minor-unit pricing, flags `missing_sku`, `duplicate_entry`, `unit_mismatch`, `currency_mismatch`, `price_mismatch`, and `ambiguous_match`, and wraps `catalogLoader` failures as `CatalogReconcileError("SOURCE_ERROR")`.

Measured on the 8-case reconciliation batch: `0 / 8` before (`Cannot find module '../../lib/catalog-entity-reconciler'`) -> **`8 / 8` classified** (`1` auto-merge, `1` new item, `6` flagged for review; `6 / 6` tests passing, zero new dependencies). Limits: pure TypeScript with zero `node:` imports; evaluates caller-supplied batches without querying live ERP/procurement APIs or embedding vectors.
