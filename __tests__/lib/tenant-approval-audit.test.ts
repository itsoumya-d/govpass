import {
  DEFAULT_APPROVAL_POLICY,
  GENESIS_HASH,
  TenantApprovalError,
  applyApprovalTransition,
  evaluateApprovalBatch,
  verifyAuditChain,
  type ApprovalEvalCase,
  type ApprovalRequest,
  type AuditEntry,
  type ApprovalAction,
} from '@/lib/tenant-approval-audit';

const ts = '2026-12-31T00:00:00Z';
const mkReq = (o: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  requestId: 'req-100', tenantId: 'tenant-alpha', requesterId: 'user-req',
  amountCents: 250_000, currency: 'SGD', state: 'draft', seenIdempotencyKeys: [], ...o,
});
const mkAct = (o: Partial<ApprovalAction> = {}): ApprovalAction => ({
  tenantId: 'tenant-alpha', requestId: 'req-100', actorId: 'user-req',
  actorRole: 'requester', verb: 'submit', idempotencyKey: 'k1', timestampIso: ts, ...o,
});

describe('tenant-approval-audit', () => {
  test('normal multi-step approval emits valid hash-chained audit entries', async () => {
    const log: AuditEntry[] = [];
    const sink = (e: AuditEntry) => { log.push(e); };
    const s1 = await applyApprovalTransition(mkReq({ amountCents: 1_500_000 }), mkAct({ idempotencyKey: 'k1' }), { seq: 1, prevHash: GENESIS_HASH, auditSink: sink });
    const s2 = await applyApprovalTransition(s1.request, mkAct({ actorId: 'user-mgr', actorRole: 'manager', verb: 'approve', idempotencyKey: 'k2' }), { seq: 2, prevHash: s1.auditEntry?.hash, auditSink: sink });
    const s3 = await applyApprovalTransition(s2.request, mkAct({ actorId: 'user-fin', actorRole: 'finance', verb: 'approve', idempotencyKey: 'k3' }), { seq: 3, prevHash: s2.auditEntry?.hash, auditSink: sink });
    expect([s1.request.state, s2.request.state, s3.request.state]).toEqual(['pending_manager', 'pending_finance', 'approved']);
    expect(log).toHaveLength(3);
    expect(verifyAuditChain(log)).toBe(true);
  });

  test('empty batch throws TenantApprovalError with INVALID_INPUT', async () => {
    await expect(evaluateApprovalBatch([])).rejects.toMatchObject({ name: 'TenantApprovalError', code: 'INVALID_INPUT' });
  });

  test('malformed input and floating-point money amounts are rejected', async () => {
    const res = await applyApprovalTransition(mkReq({ amountCents: 199.95 }), mkAct({ idempotencyKey: 'bad' }));
    expect(res).toMatchObject({ allowed: false, code: 'INVALID_INPUT' });
  });

  test('boundary values at manager threshold route accurately', async () => {
    const below = await applyApprovalTransition(mkReq({ amountCents: DEFAULT_APPROVAL_POLICY.managerApprovalCents - 1 }), mkAct({ idempotencyKey: 'b1' }));
    const exact = await applyApprovalTransition(mkReq({ amountCents: DEFAULT_APPROVAL_POLICY.managerApprovalCents }), mkAct({ idempotencyKey: 'b2' }));
    expect([below.request.state, exact.request.state]).toEqual(['approved', 'pending_manager']);
  });

  test('injected audit sink failure fails closed with clear error', async () => {
    await expect(applyApprovalTransition(mkReq(), mkAct({ idempotencyKey: 'sf' }), {
      auditSink: async () => { throw new Error('database write timeout'); },
    })).rejects.toBeInstanceOf(TenantApprovalError);
  });

  test('property: replaying same idempotency key never duplicates entries or mutates state', async () => {
    const first = await applyApprovalTransition(mkReq(), mkAct({ idempotencyKey: 'dup' }));
    const replay = await applyApprovalTransition(first.request, mkAct({ idempotencyKey: 'dup' }));
    expect(replay.code).toBe('DEDUPLICATED');
    expect(replay.auditEntry).toBeUndefined();
    expect(replay.request.seenIdempotencyKeys).toEqual(['dup']);
  });

  test('property: tampering with any audit entry breaks chain verification', async () => {
    const s1 = await applyApprovalTransition(mkReq(), mkAct({ idempotencyKey: 't1' }));
    const entry = s1.auditEntry as AuditEntry;
    expect(verifyAuditChain([entry])).toBe(true);
    expect(verifyAuditChain([{ ...entry, amountCents: entry.amountCents + 1 }])).toBe(false);
  });

  test('12-case eval: baseline vs tenant approval gate', async () => {
    const cases: ApprovalEvalCase[] = [
      { id: 'c1', request: mkReq({ amountCents: 50_000 }), action: mkAct({ idempotencyKey: 'e1' }), expectedAllowed: true, expectedCode: 'OK' },
      { id: 'c2', request: mkReq({ state: 'pending_manager' }), action: mkAct({ actorId: 'm', actorRole: 'manager', verb: 'approve', idempotencyKey: 'e2' }), expectedAllowed: true, expectedCode: 'OK' },
      { id: 'c3', request: mkReq({ state: 'pending_finance', amountCents: 2_000_000 }), action: mkAct({ actorId: 'f', actorRole: 'finance', verb: 'approve', idempotencyKey: 'e3' }), expectedAllowed: true, expectedCode: 'OK' },
      { id: 'c4', request: mkReq({ state: 'pending_manager' }), action: mkAct({ actorId: 'm', actorRole: 'manager', verb: 'reject', idempotencyKey: 'e4' }), expectedAllowed: true, expectedCode: 'OK' },
      { id: 'c5', request: mkReq({ seenIdempotencyKeys: ['e5'] }), action: mkAct({ idempotencyKey: 'e5' }), expectedAllowed: true, expectedCode: 'DEDUPLICATED' },
      { id: 'c6', request: mkReq({ state: 'pending_manager' }), action: mkAct({ tenantId: 'tenant-beta', actorId: 'm', actorRole: 'manager', verb: 'approve', idempotencyKey: 'e6' }), expectedAllowed: false, expectedCode: 'CROSS_TENANT_ACCESS' },
      { id: 'c7', request: mkReq({ state: 'pending_manager' }), action: mkAct({ actorId: 'user-req', actorRole: 'manager', verb: 'approve', idempotencyKey: 'e7' }), expectedAllowed: false, expectedCode: 'SELF_APPROVAL_BLOCKED' },
      { id: 'c8', request: mkReq({ state: 'pending_finance' }), action: mkAct({ actorId: 'm', actorRole: 'manager', verb: 'approve', idempotencyKey: 'e8' }), expectedAllowed: false, expectedCode: 'ROLE_FORBIDDEN' },
      { id: 'c9', request: mkReq({ state: 'rejected' }), action: mkAct({ actorId: 'm', actorRole: 'manager', verb: 'approve', idempotencyKey: 'e9' }), expectedAllowed: false, expectedCode: 'INVALID_TRANSITION' },
      { id: 'c10', request: mkReq({ amountCents: -500 }), action: mkAct({ idempotencyKey: 'e10' }), expectedAllowed: false, expectedCode: 'INVALID_INPUT' },
      { id: 'c11', request: mkReq({ amountCents: 12.5 }), action: mkAct({ idempotencyKey: 'e11' }), expectedAllowed: false, expectedCode: 'INVALID_INPUT' },
      { id: 'c12', request: mkReq({ tenantId: '' }), action: mkAct({ tenantId: '', idempotencyKey: 'e12' }), expectedAllowed: false, expectedCode: 'INVALID_INPUT' },
    ];
    expect(await evaluateApprovalBatch(cases)).toEqual({ total: 12, baselineMatched: 4, gateMatched: 12 });
  });
});
