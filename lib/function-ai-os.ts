export type DecisionState = 'EXECUTED' | 'NEEDS_APPROVAL' | 'BLOCKED';

export interface ConnectorDefinition {
  connectorId: string;
  domain: string;
  healthy: boolean;
  adapter: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export interface SkillDefinition {
  skillId: string;
  requiredConnectors: string[];
  estimatedCostUsd: number;
}

export interface WorkflowDiscoveryItem {
  workflowId: string;
  intentKeywords: string[];
  skillId: string;
  requiresHumanApproval: boolean;
  maxCostUsd: number;
}

export interface DiscoverySpec {
  functionName: string;
  connectors: ConnectorDefinition[];
  skills: SkillDefinition[];
  workflows: WorkflowDiscoveryItem[];
}

export interface OperatingTask {
  taskId: string;
  requestText: string;
  payload: Record<string, unknown>;
  budgetUsd: number;
  approvedBy?: string;
}

export interface OperatingTaskResult {
  taskId: string;
  workflowId: string;
  skillId: string;
  decision: DecisionState;
  reason: string;
  connectorOutputs: Record<string, Record<string, unknown>>;
  costUsd: number;
}

export interface OperatingSystemEvalReport {
  totalCases: number;
  baselinePassed: number;
  osPassed: number;
  baselineAccuracy: number;
  osAccuracy: number;
}

export class AiOsError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'AiOsError';
  }
}

export class FunctionOperatingSystem {
  private readonly connectors = new Map<string, ConnectorDefinition>();
  private readonly skills = new Map<string, SkillDefinition>();
  private readonly workflows: WorkflowDiscoveryItem[];

  constructor(private readonly spec: DiscoverySpec) {
    if (!spec || typeof spec !== 'object' || !spec.functionName?.trim()) throw new AiOsError('INVALID_SPEC', 'DiscoverySpec requires a non-empty functionName');
    if (!Array.isArray(spec.connectors) || spec.connectors.length === 0) throw new AiOsError('INVALID_SPEC', 'At least one connector is required');
    if (!Array.isArray(spec.skills) || spec.skills.length === 0) throw new AiOsError('INVALID_SPEC', 'At least one skill is required');
    if (!Array.isArray(spec.workflows) || spec.workflows.length === 0) throw new AiOsError('INVALID_SPEC', 'At least one workflow is required');

    for (const c of spec.connectors) {
      if (!c.connectorId?.trim() || typeof c.adapter !== 'function') throw new AiOsError('INVALID_CONNECTOR', `Invalid connector definition: ${c?.connectorId}`);
      if (this.connectors.has(c.connectorId)) throw new AiOsError('DUPLICATE_ID', `Duplicate connectorId: ${c.connectorId}`);
      this.connectors.set(c.connectorId, c);
    }
    for (const s of spec.skills) {
      if (!s.skillId?.trim() || s.estimatedCostUsd < 0) throw new AiOsError('INVALID_SKILL', `Invalid skill definition: ${s?.skillId}`);
      for (const reqConn of s.requiredConnectors) {
        if (!this.connectors.has(reqConn)) throw new AiOsError('MISSING_CONNECTOR', `Skill '${s.skillId}' references unknown connector '${reqConn}'`);
      }
      this.skills.set(s.skillId, s);
    }
    for (const w of spec.workflows) {
      if (!w.workflowId?.trim() || !this.skills.has(w.skillId) || w.intentKeywords.length === 0 || w.maxCostUsd < 0) throw new AiOsError('INVALID_WORKFLOW', `Invalid workflow: ${w?.workflowId}`);
    }
    this.workflows = [...spec.workflows];
  }

  async dispatch(task: OperatingTask): Promise<OperatingTaskResult> {
    if (!task.taskId?.trim() || !task.requestText?.trim()) throw new AiOsError('EMPTY_TASK', 'OperatingTask requires non-empty taskId and requestText');
    if (typeof task.budgetUsd !== 'number' || Number.isNaN(task.budgetUsd) || task.budgetUsd < 0) throw new AiOsError('INVALID_BUDGET', 'budgetUsd must be a non-negative number');

    const tokens = new Set(task.requestText.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
    let bestWf: WorkflowDiscoveryItem | null = null;
    let bestHits = 0;
    for (const wf of this.workflows) {
      const hits = wf.intentKeywords.filter((k) => tokens.has(k.toLowerCase())).length;
      if (hits > bestHits || (hits > 0 && hits === bestHits && bestWf && wf.workflowId < bestWf.workflowId)) {
        bestHits = hits;
        bestWf = wf;
      }
    }
    const blocked = (wfId: string, skillId: string, reason: string, dec: DecisionState = 'BLOCKED'): OperatingTaskResult => ({
      taskId: task.taskId, workflowId: wfId, skillId, decision: dec, reason, connectorOutputs: {}, costUsd: 0,
    });
    if (!bestWf || bestHits === 0) return blocked('unmatched', 'none', 'No discovery workflow matched request keywords');

    const skill = this.skills.get(bestWf.skillId)!;
    if (skill.estimatedCostUsd > task.budgetUsd || skill.estimatedCostUsd > bestWf.maxCostUsd) {
      return blocked(bestWf.workflowId, skill.skillId, `Estimated cost ${skill.estimatedCostUsd} exceeds budget ${task.budgetUsd}`);
    }
    for (const connId of skill.requiredConnectors) {
      if (!this.connectors.get(connId)!.healthy) return blocked(bestWf.workflowId, skill.skillId, `Required connector '${connId}' is unhealthy`);
    }
    if (bestWf.requiresHumanApproval && !task.approvedBy?.trim()) {
      return blocked(bestWf.workflowId, skill.skillId, 'Workflow requires explicit human approval before execution', 'NEEDS_APPROVAL');
    }

    const outputs: Record<string, Record<string, unknown>> = {};
    for (const connId of skill.requiredConnectors) {
      try {
        outputs[connId] = await this.connectors.get(connId)!.adapter(task.payload);
      } catch (err) {
        throw new AiOsError('CONNECTOR_FAILED', `Connector '${connId}' failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { taskId: task.taskId, workflowId: bestWf.workflowId, skillId: skill.skillId, decision: 'EXECUTED', reason: 'Skill executed with verified connectors and guardrails', connectorOutputs: outputs, costUsd: skill.estimatedCostUsd };
  }
}

export async function runOperatingSystemEval(): Promise<OperatingSystemEvalReport> {
  const buildSpec = (healthyErp = true): DiscoverySpec => ({
    functionName: 'enterprise-ops',
    connectors: [
      { connectorId: 'erp', domain: 'finance', healthy: healthyErp, adapter: async (p) => ({ ok: true, id: p.id ?? '1' }) },
      { connectorId: 'crm', domain: 'cx', healthy: true, adapter: async () => ({ synced: true }) },
    ],
    skills: [
      { skillId: 'refund', requiredConnectors: ['erp', 'crm'], estimatedCostUsd: 0.5 },
      { skillId: 'audit', requiredConnectors: ['erp'], estimatedCostUsd: 0.3 },
    ],
    workflows: [
      { workflowId: 'wf-refund', intentKeywords: ['refund', 'chargeback'], skillId: 'refund', requiresHumanApproval: true, maxCostUsd: 1.0 },
      { workflowId: 'wf-audit', intentKeywords: ['audit', 'ledger'], skillId: 'audit', requiresHumanApproval: false, maxCostUsd: 1.0 },
    ],
  });

  const cases: Array<{ text: string; budget: number; approvedBy?: string; healthyErp?: boolean; expected: DecisionState }> = [
    { text: 'run ledger audit', budget: 1.0, expected: 'EXECUTED' },
    { text: 'process refund request', budget: 1.0, approvedBy: 'lead-1', expected: 'EXECUTED' },
    { text: 'process refund request', budget: 1.0, expected: 'NEEDS_APPROVAL' },
    { text: 'run ledger audit', budget: 0.3, expected: 'EXECUTED' },
    { text: 'run ledger audit', budget: 0.29, expected: 'BLOCKED' },
    { text: 'chargeback review', budget: 0.4, approvedBy: 'lead-1', expected: 'BLOCKED' },
    { text: 'run audit report', budget: 1.0, healthyErp: false, expected: 'BLOCKED' },
    { text: 'unrelated weather query', budget: 2.0, expected: 'BLOCKED' },
    { text: 'refund order item', budget: 0.5, approvedBy: '  ', expected: 'NEEDS_APPROVAL' },
    { text: 'refund order item', budget: 0.5, approvedBy: 'ops-mgr', expected: 'EXECUTED' },
    { text: 'check ledger balance', budget: 1.5, expected: 'EXECUTED' },
    { text: 'chargeback claim', budget: 2.0, healthyErp: false, approvedBy: 'ops-mgr', expected: 'BLOCKED' },
  ];

  let baseOk = 0;
  let osOk = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    // Uncalibrated prompt-only baseline matches first keyword without budget/approval/health gates
    const matched = ['refund', 'chargeback', 'audit', 'ledger'].some((k) => c.text.includes(k));
    const baseDecision: DecisionState = matched ? 'EXECUTED' : 'BLOCKED';
    if (baseDecision === c.expected) baseOk += 1;

    const os = new FunctionOperatingSystem(buildSpec(c.healthyErp ?? true));
    const res = await os.dispatch({ taskId: `eval-${i}`, requestText: c.text, payload: {}, budgetUsd: c.budget, approvedBy: c.approvedBy });
    if (res.decision === c.expected) osOk += 1;
  }

  const total = cases.length;
  return {
    totalCases: total,
    baselinePassed: baseOk,
    osPassed: osOk,
    baselineAccuracy: Number((baseOk / total).toFixed(4)),
    osAccuracy: Number((osOk / total).toFixed(4)),
  };
}
