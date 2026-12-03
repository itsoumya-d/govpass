import {
  applyReviewDecision,
  CreativeBriefInput,
  runProductionWorkflow,
  StageRunnerMap,
  WorkflowPipelineError,
} from '../../lib/durable-workflow-pipeline';

describe('DurableWorkflowPipeline', () => {
  const baseBrief: CreativeBriefInput = {
    briefId: 'brief-101',
    title: 'Scene 4 Previs Package',
    rawText: 'Interior night hangar, crane push toward cockpit, cool tungsten rim light.',
    maxBudgetUsd: 5.0,
    minQualityScore: 75,
  };

  const makeRunners = (overrides: Partial<StageRunnerMap> = {}): StageRunnerMap => ({
    brief_parse: async () => ({
      artifact: { scenes: 1, location: 'hangar', mood: 'noir' },
      costUsd: 1.0,
      latencyMs: 120,
      model: 'planner-v1',
    }),
    planning: async (_brief, parsed) => ({
      artifact: { shotList: ['wide-crane', 'cockpit-cu'], sourceLocation: parsed.location },
      costUsd: 1.5,
      latencyMs: 180,
      model: 'planner-v1',
    }),
    visual_spec: async (_brief, plan) => ({
      artifact: { storyboardFrames: 2, shots: plan.shotList },
      costUsd: 2.0,
      latencyMs: 240,
      model: 'visual-v1',
    }),
    ...overrides,
  });

  it('1. normal case: runs brief_parse -> planning -> visual_spec and approves via review gate', async () => {
    const state = await runProductionWorkflow(baseBrief, makeRunners(), { runId: 'run-1' });
    expect(state.status).toBe('pending_review');
    expect(state.completedStages.map((s) => s.stage)).toEqual([
      'brief_parse',
      'planning',
      'visual_spec',
    ]);

    const approved = applyReviewDecision(state, {
      reviewerId: 'lead-1',
      action: 'approve',
      comment: 'Shot list matches scene constraints.',
      timestampMs: 1_700_000_000_000,
    });
    expect(approved.status).toBe('approved');
    expect(approved.reviewHistory).toHaveLength(1);
    expect(approved.auditDigest).not.toBe(state.auditDigest);
  });

  it('2. empty input: rejects blank brief fields and empty revise/reject rationale', async () => {
    const runners = makeRunners();
    await expect(runProductionWorkflow({ ...baseBrief, briefId: '  ' }, runners)).rejects.toThrow(
      WorkflowPipelineError,
    );
    await expect(runProductionWorkflow({ ...baseBrief, rawText: '' }, runners)).rejects.toThrow(
      WorkflowPipelineError,
    );

    const state = await runProductionWorkflow(baseBrief, runners);
    expect(() =>
      applyReviewDecision(state, { reviewerId: 'lead-1', action: 'revise', comment: '   ' }),
    ).toThrow(/rationale/i);
  });

  it('3. malformed input: rejects missing stage runners, negative budget, or invalid score threshold', async () => {
    await expect(
      runProductionWorkflow({ ...baseBrief, maxBudgetUsd: -1 }, makeRunners()),
    ).rejects.toThrow(WorkflowPipelineError);

    await expect(
      runProductionWorkflow({ ...baseBrief, minQualityScore: 105 }, makeRunners()),
    ).rejects.toThrow(WorkflowPipelineError);

    const badRunners = { ...makeRunners(), planning: null as unknown as StageRunnerMap['planning'] };
    await expect(runProductionWorkflow(baseBrief, badRunners)).rejects.toThrow(
      WorkflowPipelineError,
    );
  });

  it('4. boundary value: allows exact budget cap and score threshold, rejects just outside limits', async () => {
    const exactState = await runProductionWorkflow(
      { ...baseBrief, maxBudgetUsd: 4.5, minQualityScore: 80 },
      makeRunners(),
      { evaluator: (stage) => ({ stage, score: 80, passed: true, reasons: [] }) },
    );
    expect(exactState.totalCostUsd).toBe(4.5);

    await expect(
      runProductionWorkflow({ ...baseBrief, maxBudgetUsd: 4.49 }, makeRunners()),
    ).rejects.toThrow(/budget/i);

    await expect(
      runProductionWorkflow({ ...baseBrief, minQualityScore: 81 }, makeRunners(), {
        evaluator: (stage) => ({ stage, score: 80, passed: false, reasons: ['Below threshold'] }),
      }),
    ).rejects.toThrow(/evaluation/i);
  });

  it('5. dependency failure and checkpoint resume: surfaces stage error cleanly and resumes without re-running prior stages', async () => {
    let parseCalls = 0;
    let planCalls = 0;
    const partialState = await runProductionWorkflow(
      baseBrief,
      makeRunners({
        brief_parse: async () => {
          parseCalls += 1;
          return { artifact: { scenes: 1 }, costUsd: 1.0, latencyMs: 50, model: 'p1' };
        },
        planning: async () => {
          planCalls += 1;
          throw new Error('Upstream planner timeout');
        },
      }),
    ).catch((err: unknown) => {
      expect(err).toBeInstanceOf(WorkflowPipelineError);
      expect((err as Error).message).toContain('Upstream planner timeout');
      return null;
    });
    expect(partialState).toBeNull();

    const checkpoint = {
      runId: 'run-resume',
      briefId: baseBrief.briefId,
      status: 'failed' as const,
      completedStages: [
        {
          stage: 'brief_parse' as const,
          attempt: 1,
          model: 'p1',
          costUsd: 1.0,
          latencyMs: 50,
          artifact: { scenes: 1 },
          evaluation: { stage: 'brief_parse' as const, score: 90, passed: true, reasons: [] },
        },
      ],
      totalCostUsd: 1.0,
      reviewHistory: [],
      auditDigest: 'prior',
    };

    const resumed = await runProductionWorkflow(
      baseBrief,
      makeRunners({
        brief_parse: async () => {
          parseCalls += 1;
          return { artifact: { scenes: 1 }, costUsd: 1.0, latencyMs: 50, model: 'p1' };
        },
        planning: async () => {
          planCalls += 1;
          return { artifact: { shotList: ['shot-1'] }, costUsd: 1.5, latencyMs: 90, model: 'p1' };
        },
      }),
      { resumeFrom: checkpoint },
    );

    expect(parseCalls).toBe(1);
    expect(planCalls).toBe(2);
    expect(resumed.completedStages).toHaveLength(3);
  });

  it('6. review transition guard: prevents approving or revising a rejected run', async () => {
    const state = await runProductionWorkflow(baseBrief, makeRunners());
    const rejected = applyReviewDecision(state, {
      reviewerId: 'lead-1',
      action: 'reject',
      comment: 'Missing key scene constraints.',
    });
    expect(rejected.status).toBe('rejected');
    expect(() =>
      applyReviewDecision(rejected, { reviewerId: 'lead-1', action: 'approve' }),
    ).toThrow(WorkflowPipelineError);
  });

  it('7. invariant property: totalCostUsd equals sum of completed stage costs across all completed stages', async () => {
    const state = await runProductionWorkflow(baseBrief, makeRunners());
    const summed = Number(
      state.completedStages.reduce((acc, item) => acc + item.costUsd, 0).toFixed(6),
    );
    expect(state.totalCostUsd).toBe(summed);
    expect(state.auditDigest).toMatch(/^[0-9a-f]{16}$/);
  });
});
