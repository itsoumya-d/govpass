export type TenantRole = 'requester' | 'manager' | 'finance' | 'admin';
export type ApprovalState = 'draft' | 'pending_manager' | 'pending_finance' | 'approved' | 'rejected';
export type ApprovalVerb = 'submit' | 'approve' | 'reject';
export type DecisionCode =
  | 'OK' | 'DEDUPLICATED' | 'CROSS_TENANT_ACCESS' | 'SELF_APPROVAL_BLOCKED'
  | 'ROLE_FORBIDDEN' | 'INVALID_TRANSITION' | 'INVALID_INPUT' | 'AUDIT_SINK_FAILURE';

export interface ApprovalRequest {
  requestId: string;
  tenantId: string;
  requesterId: string;
  amountCents: number;
  currency: string;
  state: ApprovalState;
  seenIdempotencyKeys: string[];
}

export interface ApprovalAction {
  tenantId: string;
  requestId: string;
  actorId: string;
  actorRole: TenantRole;
  verb: ApprovalVerb;
  idempotencyKey: string;
  timestampIso: string;
}

export interface ApprovalPolicy {
  managerApprovalCents: number;
  financeApprovalCents: number;
  maxBatchSize: number;
}

export interface AuditEntry {
  seq: number;
  tenantId: string;
  requestId: string;
  actorId: string;
  verb: ApprovalVerb;
  fromState: ApprovalState;
  toState: ApprovalState;
  amountCents: number;
  idempotencyKey: string;
  timestampIso: string;
  prevHash: string;
  hash: string;
}

export type AuditSink = (entry: AuditEntry) => Promise<void> | void;

export interface TransitionResult {
  allowed: boolean;
  code: DecisionCode;
  message: string;
  request: ApprovalRequest;
  auditEntry?: AuditEntry;
}

export interface ApprovalEvalCase {
  id: string;
  request: ApprovalRequest;
  action: ApprovalAction;
  expectedAllowed: boolean;
  expectedCode: DecisionCode;
}

export class TenantApprovalError extends Error {
  constructor(public readonly code: DecisionCode, message: string) {
    super(message);
    this.name = 'TenantApprovalError';
  }
}

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = {
  managerApprovalCents: 100_000,
  financeApprovalCents: 1_000_000,
  maxBatchSize: 500,
};
export const GENESIS_HASH = '0000000000000000';

/** Pure-TS 64-bit digest (no node:crypto) so it runs identically on Node, Web, and RN. */
export function computeChainHash(prevHash: string, payload: string): string {
  const input = `${prevHash}|${payload}`;
  let h1 = 0x811c9dc5, h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) << 1)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

const serialize = (e: Omit<AuditEntry, 'hash'>) =>
  [e.seq, e.tenantId, e.requestId, e.actorId, e.verb, e.fromState, e.toState, e.amountCents, e.idempotencyKey, e.timestampIso].join('|');

const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim().length > 0;

function validateInputs(req: ApprovalRequest, act: ApprovalAction): string | null {
  const strFields = [req?.requestId, req?.tenantId, req?.requesterId, req?.currency, act?.requestId, act?.tenantId, act?.actorId, act?.idempotencyKey, act?.timestampIso];
  if (strFields.some((v) => !nonEmpty(v))) return 'required string fields must be non-empty';
  if (!Number.isSafeInteger(req.amountCents) || req.amountCents < 0) return 'amountCents must be a non-negative safe integer';
  if (req.requestId !== act.requestId) return 'action.requestId mismatch';
  if (!['submit', 'approve', 'reject'].includes(act.verb)) return `unsupported verb: ${String(act.verb)}`;
  if (!['requester', 'manager', 'finance', 'admin'].includes(act.actorRole)) return `unsupported role: ${String(act.actorRole)}`;
  return null;
}

function nextStateFor(req: ApprovalRequest, act: ApprovalAction, policy: ApprovalPolicy): { toState?: ApprovalState; code?: DecisionCode; message?: string } {
  if (act.verb === 'submit') {
    if (req.state !== 'draft') return { code: 'INVALID_TRANSITION', message: `cannot submit from ${req.state}` };
    if (act.actorRole !== 'requester' && act.actorRole !== 'admin') return { code: 'ROLE_FORBIDDEN', message: `role ${act.actorRole} cannot submit` };
    return { toState: req.amountCents < policy.managerApprovalCents ? 'approved' : 'pending_manager' };
  }
  if (req.state !== 'pending_manager' && req.state !== 'pending_finance') return { code: 'INVALID_TRANSITION', message: `cannot ${act.verb} from ${req.state}` };
  if (act.actorId === req.requesterId && act.actorRole !== 'admin') return { code: 'SELF_APPROVAL_BLOCKED', message: 'requester cannot decide own request' };
  if (req.state === 'pending_manager' && act.actorRole !== 'manager' && act.actorRole !== 'admin') return { code: 'ROLE_FORBIDDEN', message: `role ${act.actorRole} cannot decide pending_manager` };
  if (req.state === 'pending_finance' && act.actorRole !== 'finance' && act.actorRole !== 'admin') return { code: 'ROLE_FORBIDDEN', message: `role ${act.actorRole} cannot decide pending_finance` };
  if (act.verb === 'reject') return { toState: 'rejected' };
  return { toState: req.state === 'pending_manager' && req.amountCents >= policy.financeApprovalCents ? 'pending_finance' : 'approved' };
}

export async function applyApprovalTransition(
  request: ApprovalRequest,
  action: ApprovalAction,
  options: { policy?: ApprovalPolicy; prevHash?: string; seq?: number; auditSink?: AuditSink } = {},
): Promise<TransitionResult> {
  const policy = options.policy ?? DEFAULT_APPROVAL_POLICY;
  const err = validateInputs(request, action);
  if (err) return { allowed: false, code: 'INVALID_INPUT', message: err, request };
  if (action.tenantId !== request.tenantId) {
    return { allowed: false, code: 'CROSS_TENANT_ACCESS', message: `tenant ${action.tenantId} cannot modify ${request.tenantId}`, request };
  }
  if (request.seenIdempotencyKeys.includes(action.idempotencyKey)) {
    return { allowed: true, code: 'DEDUPLICATED', message: `key ${action.idempotencyKey} already applied`, request };
  }
  const next = nextStateFor(request, action, policy);
  if (!next.toState) return { allowed: false, code: next.code ?? 'INVALID_TRANSITION', message: next.message ?? 'invalid transition', request };

  const unsigned: Omit<AuditEntry, 'hash'> = {
    seq: options.seq ?? 1, tenantId: request.tenantId, requestId: request.requestId,
    actorId: action.actorId, verb: action.verb, fromState: request.state, toState: next.toState,
    amountCents: request.amountCents, idempotencyKey: action.idempotencyKey,
    timestampIso: action.timestampIso, prevHash: options.prevHash ?? GENESIS_HASH,
  };
  const auditEntry: AuditEntry = { ...unsigned, hash: computeChainHash(unsigned.prevHash, serialize(unsigned)) };
  if (options.auditSink) {
    try {
      await options.auditSink(auditEntry);
    } catch (sinkErr) {
      throw new TenantApprovalError('AUDIT_SINK_FAILURE', `audit sink failed: ${sinkErr instanceof Error ? sinkErr.message : String(sinkErr)}`);
    }
  }
  return {
    allowed: true, code: 'OK', message: `${request.state} -> ${next.toState}`,
    request: { ...request, state: next.toState, seenIdempotencyKeys: [...request.seenIdempotencyKeys, action.idempotencyKey] },
    auditEntry,
  };
}

export function verifyAuditChain(entries: AuditEntry[]): boolean {
  let prev = GENESIS_HASH;
  for (let i = 0; i < entries.length; i += 1) {
    const { hash, ...rest } = entries[i];
    if (rest.seq !== i + 1 || rest.prevHash !== prev || computeChainHash(prev, serialize(rest)) !== hash) return false;
    prev = hash;
  }
  return true;
}

export async function evaluateApprovalBatch(cases: ApprovalEvalCase[], policy: ApprovalPolicy = DEFAULT_APPROVAL_POLICY) {
  if (!Array.isArray(cases) || cases.length === 0) throw new TenantApprovalError('INVALID_INPUT', 'evaluation batch must not be empty');
  if (cases.length > policy.maxBatchSize) throw new TenantApprovalError('INVALID_INPUT', `batch size ${cases.length} exceeds ${policy.maxBatchSize}`);
  let baselineMatched = 0, gateMatched = 0;
  for (const item of cases) {
    if (item.expectedAllowed && item.expectedCode === 'OK') baselineMatched += 1;
    const res = await applyApprovalTransition(item.request, item.action, { policy });
    if (res.allowed === item.expectedAllowed && res.code === item.expectedCode) gateMatched += 1;
  }
  return { total: cases.length, baselineMatched, gateMatched };
}
