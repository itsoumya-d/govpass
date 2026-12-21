export type FieldType = 'string' | 'number' | 'boolean' | 'enum';

export interface FieldSpec {
  name: string;
  type: FieldType;
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  values?: string[];
  highRiskValues?: string[];
}

export interface StructuredSchema { name: string; fields: FieldSpec[]; allowExtraKeys?: boolean }
export interface ModelCallRequest {
  workflowId: string; sourceText: string; schema: StructuredSchema; attempt: number; previousErrors: string[];
}
export interface ModelCallResponse { rawJson: string; confidence: number }
export type WorkflowModelAdapter = (req: ModelCallRequest) => Promise<ModelCallResponse>;
export type WorkflowStatus = 'AUTO_ROUTE' | 'NEEDS_REVIEW' | 'REJECTED';
export interface WorkflowStepTrace {
  attempt: number; stage: 'extract_and_validate' | 'triage'; valid: boolean; confidence: number; errors: string[];
}
export interface StructuredWorkflowInput {
  workflowId: string; sourceText: string; schema: StructuredSchema; confidenceThreshold?: number; maxAttempts?: number;
}
export interface StructuredWorkflowResult {
  workflowId: string; schemaName: string; status: WorkflowStatus; data: Record<string, unknown> | null;
  confidence: number; riskReasons: string[]; validationErrors: string[]; attempts: number; trace: WorkflowStepTrace[];
}
export type WorkflowErrorCode = 'INVALID_INPUT' | 'ADAPTER_FAILED';

export class StructuredWorkflowError extends Error {
  constructor(public readonly code: WorkflowErrorCode, message: string) {
    super(message);
    this.name = 'StructuredWorkflowError';
  }
}

export function validateStructuredPayload(
  payload: unknown,
  schema: StructuredSchema,
): { valid: boolean; errors: string[]; normalized: Record<string, unknown> } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['payload must be a JSON object'], normalized: {} };
  }
  const src = payload as Record<string, unknown>;
  const errors: string[] = [];
  const normalized: Record<string, unknown> = {};
  if (schema.allowExtraKeys === false) {
    const allowed = new Set(schema.fields.map((f) => f.name));
    for (const k of Object.keys(src)) if (!allowed.has(k)) errors.push(`unexpected field: ${k}`);
  }
  for (const f of schema.fields) {
    const val = src[f.name];
    if (val === undefined || val === null || val === '') {
      if (f.required !== false) errors.push(`missing required field: ${f.name}`);
      continue;
    }
    if (f.type === 'string') {
      if (typeof val !== 'string') errors.push(`${f.name} must be a string`);
      else if (f.maxLength !== undefined && val.length > f.maxLength) errors.push(`${f.name} exceeds maxLength ${f.maxLength}`);
      else normalized[f.name] = val.trim();
    } else if (f.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) errors.push(`${f.name} must be a finite number`);
      else if (f.min !== undefined && val < f.min) errors.push(`${f.name} below min ${f.min}`);
      else if (f.max !== undefined && val > f.max) errors.push(`${f.name} above max ${f.max}`);
      else normalized[f.name] = val;
    } else if (f.type === 'boolean') {
      if (typeof val !== 'boolean') errors.push(`${f.name} must be a boolean`);
      else normalized[f.name] = val;
    } else if (typeof val !== 'string' || !f.values?.includes(val)) {
      errors.push(`${f.name} must be one of [${(f.values ?? []).join(', ')}]`);
    } else {
      normalized[f.name] = val;
    }
  }
  return { valid: errors.length === 0, errors, normalized };
}

function assertValidConfig(input: StructuredWorkflowInput, adapter: WorkflowModelAdapter) {
  if (!input.workflowId?.trim()) throw new StructuredWorkflowError('INVALID_INPUT', 'workflowId is required');
  if (!input.sourceText?.trim()) throw new StructuredWorkflowError('INVALID_INPUT', 'sourceText must be non-empty');
  if (!input.schema?.name?.trim() || !Array.isArray(input.schema.fields) || input.schema.fields.length === 0)
    throw new StructuredWorkflowError('INVALID_INPUT', 'schema with at least one field is required');
  if (typeof adapter !== 'function') throw new StructuredWorkflowError('INVALID_INPUT', 'adapter function is required');
  const threshold = input.confidenceThreshold ?? 0.8;
  const maxAttempts = input.maxAttempts ?? 2;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new StructuredWorkflowError('INVALID_INPUT', 'confidenceThreshold must be between 0 and 1');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5)
    throw new StructuredWorkflowError('INVALID_INPUT', 'maxAttempts must be an integer between 1 and 5');
  return { threshold, maxAttempts };
}

export async function runStructuredWorkflow(
  input: StructuredWorkflowInput,
  adapter: WorkflowModelAdapter,
): Promise<StructuredWorkflowResult> {
  const { threshold, maxAttempts } = assertValidConfig(input, adapter);
  const trace: WorkflowStepTrace[] = [];
  let previousErrors: string[] = [];
  let lastConfidence = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response: ModelCallResponse;
    try {
      response = await adapter({
        workflowId: input.workflowId, sourceText: input.sourceText, schema: input.schema, attempt, previousErrors: [...previousErrors],
      });
    } catch (err) {
      throw new StructuredWorkflowError('ADAPTER_FAILED', `Model adapter failed on attempt ${attempt}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response || typeof response.rawJson !== 'string' || !Number.isFinite(response.confidence)) {
      previousErrors = ['adapter returned malformed response shape'];
      lastConfidence = 0;
      trace.push({ attempt, stage: 'extract_and_validate', valid: false, confidence: 0, errors: [...previousErrors] });
      continue;
    }
    lastConfidence = Math.max(0, Math.min(1, response.confidence));
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.rawJson);
    } catch {
      previousErrors = ['model output is not valid JSON'];
      trace.push({ attempt, stage: 'extract_and_validate', valid: false, confidence: lastConfidence, errors: [...previousErrors] });
      continue;
    }
    const checked = validateStructuredPayload(parsed, input.schema);
    trace.push({ attempt, stage: 'extract_and_validate', valid: checked.valid, confidence: lastConfidence, errors: [...checked.errors] });
    if (checked.valid) {
      const riskReasons: string[] = [];
      for (const f of input.schema.fields) {
        const val = checked.normalized[f.name];
        if (f.highRiskValues && typeof val === 'string' && f.highRiskValues.includes(val)) riskReasons.push(`${f.name}=${val}`);
      }
      if (lastConfidence < threshold) riskReasons.push(`confidence ${lastConfidence.toFixed(2)} < ${threshold.toFixed(2)}`);
      const status: WorkflowStatus = riskReasons.length === 0 ? 'AUTO_ROUTE' : 'NEEDS_REVIEW';
      trace.push({ attempt, stage: 'triage', valid: true, confidence: lastConfidence, errors: [...riskReasons] });
      return {
        workflowId: input.workflowId, schemaName: input.schema.name, status, data: checked.normalized,
        confidence: lastConfidence, riskReasons, validationErrors: [], attempts: attempt, trace,
      };
    }
    previousErrors = checked.errors;
  }
  return {
    workflowId: input.workflowId, schemaName: input.schema.name, status: 'REJECTED', data: null,
    confidence: lastConfidence, riskReasons: ['schema_validation_exhausted'], validationErrors: previousErrors, attempts: maxAttempts, trace,
  };
}
