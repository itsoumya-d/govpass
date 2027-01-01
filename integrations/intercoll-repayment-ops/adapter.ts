export type HardshipStatus = 'None' | 'BreathingSpace' | 'FinancialHardship' | 'Vulnerability';
export type BridgeDecisionCode =
  | 'ELIGIBLE_FAST_TRACK'
  | 'HOLD_DISPUTE_REVIEW'
  | 'HOLD_STALE_RULES'
  | 'STANDARD_REVIEW';

export interface RepaymentAccount {
  id: string;
  balance: number;
  arrears: number;
  weeklyIncome: number;
  essentialSpend: number;
  hardship: HardshipStatus;
  disputed: boolean;
}

export interface RepaymentSnapshot {
  freshnessWarnings: string[];
  accounts: RepaymentAccount[];
}

export interface BenefitIntake {
  applicationId: string;
  accountId: string;
  requestedBenefit: string;
}

export interface BridgeDecision {
  applicationId: string;
  accountId: string;
  code: BridgeDecisionCode;
  weeklySurplus: number | null;
  reasons: string[];
}

export interface BridgeBatchReport {
  totalIn: number;
  fastTracked: number;
  held: number;
  standard: number;
  decisions: BridgeDecision[];
  fingerprint: string;
}

export type HttpFetcher = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export class RepaymentOpsBridgeError extends Error {
  constructor(
    public readonly code: 'INVALID_INPUT' | 'UPSTREAM_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'RepaymentOpsBridgeError';
  }
}

function fnv1aHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function computeFingerprint(decisions: BridgeDecision[]): string {
  const ordered = [...decisions]
    .sort((a, b) => a.applicationId.localeCompare(b.applicationId))
    .map((d) => `${d.applicationId}:${d.accountId}:${d.code}:${d.weeklySurplus ?? 'null'}`)
    .join('|');
  return `${fnv1aHex(ordered)}${fnv1aHex(`v2:${ordered}`)}`;
}

/**
 * Fetch a live snapshot from intercoll-repayment-ops's public HTTP API
 * (`GET /health`, `GET /api/accounts`, `GET /api/freshness`).
 */
export async function fetchRepaymentSnapshot(
  baseUrl: string,
  fetcher: HttpFetcher,
): Promise<RepaymentSnapshot> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  if (!cleanBase || !/^https?:\/\//.test(cleanBase)) {
    throw new RepaymentOpsBridgeError('INVALID_INPUT', `invalid baseUrl: ${baseUrl}`);
  }
  try {
    const health = await fetcher(`${cleanBase}/health`);
    if (!health.ok) {
      throw new RepaymentOpsBridgeError('UPSTREAM_ERROR', `/health returned HTTP ${health.status}`);
    }
    const accountsRes = await fetcher(`${cleanBase}/api/accounts`);
    if (!accountsRes.ok) {
      throw new RepaymentOpsBridgeError('UPSTREAM_ERROR', `/api/accounts returned HTTP ${accountsRes.status}`);
    }
    const freshRes = await fetcher(`${cleanBase}/api/freshness`);
    if (!freshRes.ok) {
      throw new RepaymentOpsBridgeError('UPSTREAM_ERROR', `/api/freshness returned HTTP ${freshRes.status}`);
    }
    const accountsData = (await accountsRes.json()) as RepaymentAccount[];
    const freshData = (await freshRes.json()) as { warnings?: string[] };
    if (!Array.isArray(accountsData)) {
      throw new RepaymentOpsBridgeError('UPSTREAM_ERROR', '/api/accounts response must be an array');
    }
    return {
      accounts: accountsData,
      freshnessWarnings: Array.isArray(freshData?.warnings) ? freshData.warnings : [],
    };
  } catch (err) {
    if (err instanceof RepaymentOpsBridgeError) throw err;
    throw new RepaymentOpsBridgeError(
      'UPSTREAM_ERROR',
      `failed calling intercoll-repayment-ops at ${cleanBase}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Screen govpass benefit applications against intercoll-repayment-ops account state
 * and rule-pack freshness warnings with strict conservation accounting.
 */
export function evaluateRepaymentBridgeBatch(
  applications: BenefitIntake[],
  snapshot: RepaymentSnapshot,
): BridgeBatchReport {
  if (!Array.isArray(applications)) {
    throw new RepaymentOpsBridgeError('INVALID_INPUT', 'applications must be an array');
  }
  if (!snapshot || !Array.isArray(snapshot.accounts) || !Array.isArray(snapshot.freshnessWarnings)) {
    throw new RepaymentOpsBridgeError('INVALID_INPUT', 'snapshot must define accounts and freshnessWarnings arrays');
  }

  const accountById = new Map<string, RepaymentAccount>();
  for (const acc of snapshot.accounts) {
    accountById.set(acc.id, acc);
  }

  const hasStaleRules = snapshot.freshnessWarnings.length > 0;
  const decisions: BridgeDecision[] = [];
  let fastTracked = 0;
  let held = 0;
  let standard = 0;

  for (const app of applications) {
    if (!app || typeof app.applicationId !== 'string' || !app.applicationId.trim()) {
      throw new RepaymentOpsBridgeError('INVALID_INPUT', 'applicationId must be non-empty');
    }
    if (typeof app.accountId !== 'string' || !app.accountId.trim()) {
      throw new RepaymentOpsBridgeError('INVALID_INPUT', `${app.applicationId}: accountId must be non-empty`);
    }

    const account = accountById.get(app.accountId);
    if (!account) {
      standard += 1;
      decisions.push({
        applicationId: app.applicationId,
        accountId: app.accountId,
        code: 'STANDARD_REVIEW',
        weeklySurplus: null,
        reasons: ['no linked repayment account found'],
      });
      continue;
    }

    const surplus = Number((account.weeklyIncome - account.essentialSpend).toFixed(2));
    if (hasStaleRules) {
      held += 1;
      decisions.push({
        applicationId: app.applicationId,
        accountId: app.accountId,
        code: 'HOLD_STALE_RULES',
        weeklySurplus: surplus,
        reasons: [...snapshot.freshnessWarnings],
      });
      continue;
    }

    if (account.disputed) {
      held += 1;
      decisions.push({
        applicationId: app.applicationId,
        accountId: app.accountId,
        code: 'HOLD_DISPUTE_REVIEW',
        weeklySurplus: surplus,
        reasons: ['account is under active dispute'],
      });
      continue;
    }

    const hardshipFlag =
      account.hardship === 'BreathingSpace' ||
      account.hardship === 'FinancialHardship' ||
      account.hardship === 'Vulnerability';

    if (hardshipFlag || surplus <= 0) {
      fastTracked += 1;
      decisions.push({
        applicationId: app.applicationId,
        accountId: app.accountId,
        code: 'ELIGIBLE_FAST_TRACK',
        weeklySurplus: surplus,
        reasons: [
          hardshipFlag
            ? `verified hardship status: ${account.hardship}`
            : `zero or negative weekly surplus (${surplus})`,
        ],
      });
    } else {
      standard += 1;
      decisions.push({
        applicationId: app.applicationId,
        accountId: app.accountId,
        code: 'STANDARD_REVIEW',
        weeklySurplus: surplus,
        reasons: ['no active dispute or hardship indicator'],
      });
    }
  }

  return {
    totalIn: applications.length,
    fastTracked,
    held,
    standard,
    decisions,
    fingerprint: computeFingerprint(decisions),
  };
}
