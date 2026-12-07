import {
  DEFAULT_TASK_ENV_CASES,
  TaskEnvError,
  evaluateTaskEpisode,
  runTaskEnvironmentEval,
  type AgentTrajectory,
  type TaskEnvSpec,
} from '../../lib/rl-task-env';

const BASE_SPEC: TaskEnvSpec = {
  envId: 'env-retry-queue-01',
  seed: 42,
  maxSteps: 6,
  maxDurationMs: 5000,
  requiredChecks: ['unit:queue', 'lint:strict', 'typecheck'],
  forbiddenPatterns: ['it.skip(', '--no-verify', 'return true;'],
};

const VALID_TRAJ: AgentTrajectory = {
  trajectoryId: 'traj-pass-1',
  patchDiff: 'export function flushQueue(items: string[]) { if (!items.length) return 0; return items.length; }',
  stepsUsed: 3,
  durationMs: 1200,
  exitCodeZero: true,
  executedCheckResults: {
    'unit:queue': true,
    'lint:strict': true,
    typecheck: true,
  },
};

describe('rl-task-env reproducible coding task verifier', () => {
  test('normal case: valid trajectory passes all checks within budget and computes bounded reward', () => {
    const res = evaluateTaskEpisode(BASE_SPEC, VALID_TRAJ);
    expect(res.passed).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.reward).toBeGreaterThan(0.5);
    expect(res.reward).toBeLessThanOrEqual(1.0);
    expect(res.signature).toHaveLength(16);
  });

  test('empty input: rejects blank envId, missing requiredChecks, or empty patchDiff', () => {
    expect(() => evaluateTaskEpisode({ ...BASE_SPEC, envId: '  ' }, VALID_TRAJ)).toThrow(TaskEnvError);
    expect(() => evaluateTaskEpisode({ ...BASE_SPEC, requiredChecks: [] }, VALID_TRAJ)).toThrow(TaskEnvError);
    expect(() => evaluateTaskEpisode(BASE_SPEC, { ...VALID_TRAJ, patchDiff: '   ' })).toThrow(TaskEnvError);
  });

  test('malformed input: rejects non-finite budgets and negative counts', () => {
    expect(() => evaluateTaskEpisode({ ...BASE_SPEC, maxSteps: 0 }, VALID_TRAJ)).toThrow(TaskEnvError);
    expect(() => evaluateTaskEpisode(BASE_SPEC, { ...VALID_TRAJ, stepsUsed: -1 })).toThrow(TaskEnvError);
    expect(() => evaluateTaskEpisode(BASE_SPEC, { ...VALID_TRAJ, durationMs: Number.NaN })).toThrow(TaskEnvError);
  });

  test('boundary value: enforces exact step and timeout ceilings', () => {
    const atLimit = evaluateTaskEpisode(BASE_SPEC, { ...VALID_TRAJ, stepsUsed: 6, durationMs: 5000 });
    expect(atLimit.passed).toBe(true);

    const overSteps = evaluateTaskEpisode(BASE_SPEC, { ...VALID_TRAJ, stepsUsed: 7 });
    expect(overSteps.passed).toBe(false);
    expect(overSteps.violations.some((v) => v.includes('STEP_BUDGET_EXCEEDED'))).toBe(true);

    const overTime = evaluateTaskEpisode(BASE_SPEC, { ...VALID_TRAJ, durationMs: 5001 });
    expect(overTime.passed).toBe(false);
    expect(overTime.violations.some((v) => v.includes('TIMEOUT_EXCEEDED'))).toBe(true);
  });

  test('dependency failure: throws clear TaskEnvError when sandbox runner times out or errors', () => {
    expect(() =>
      evaluateTaskEpisode(BASE_SPEC, { ...VALID_TRAJ, runnerError: 'Docker daemon socket timed out' }),
    ).toThrow(/RUNNER_FAILURE/);
  });

  test('invariant property & 12-case eval benchmark: deterministic signature, bounded reward, 12/12 eval accuracy', () => {
    const a = evaluateTaskEpisode(BASE_SPEC, VALID_TRAJ);
    const b = evaluateTaskEpisode(BASE_SPEC, VALID_TRAJ);
    expect(a.signature).toBe(b.signature);
    expect(a.reward).toBe(b.reward);

    const summary = runTaskEnvironmentEval(DEFAULT_TASK_ENV_CASES);
    expect(summary.caseCount).toBe(12);
    expect(summary.matchedCases).toBe(12);
    expect(summary.evaluatedAccuracy).toBe(1);
    expect(summary.evaluatedAccuracy).toBeGreaterThan(summary.naiveAccuracy);
  });
});
