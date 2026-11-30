import { describe, it, expect } from '@jest/globals';
import {
  SupportIncidentAnalyzer,
  IncidentAnalysisError,
  SupportIncidentPayload,
} from '@/lib/support-incident-analyzer';

describe('SupportIncidentAnalyzer tests', () => {
  const analyzer = new SupportIncidentAnalyzer();

  it('1. normal case: diagnoses container OOM crash and computes lifecycle timeline and mitigation', () => {
    const payload: SupportIncidentPayload = {
      incidentId: 'inc-9901',
      severity: 'p1_outage',
      affectedService: 'identity-verification-worker',
      environment: 'production',
      logTrace: 'FATAL: container died with exit code 137, cgroup out of memory, oomkilled by linux kernel',
      packageContext: {
        packageName: 'verification-daemon',
        installedVersion: '2.4.1',
        targetVersion: '2.4.2',
        lifecycleStage: 'qa_verification',
      },
      reportedAtMs: Date.now() - 3600000, // 1 hour ago
      slaTargetHours: 4,
    };

    const res = analyzer.analyzeIncident(payload);

    expect(res.incidentId).toBe('inc-9901');
    expect(res.rootCause).toBe('container_runtime_fault');
    expect(res.confidenceScore).toBe(0.95);
    expect(res.lifecycleStage).toBe('qa_verification');
    expect(res.slaStatus).toBe('on_track');
    expect(res.hoursRemainingOnSla).toBeCloseTo(3.0, 1);
    expect(res.mitigation.immediateWorkaround).toContain('Scale container memory limit');
    expect(res.mitigation.requiresDowntime).toBe(false);
    expect(res.customerSummary.headline).toContain('container runtime fault');
    expect(res.customerSummary.estimatedFixWindowDays).toEqual({ minDays: 2, maxDays: 5 });
  });

  it('2. empty input: empty payload throws IncidentAnalysisError with code EMPTY_INCIDENT', () => {
    expect(() => {
      // @ts-expect-error testing runtime validation
      analyzer.analyzeIncident(null);
    }).toThrow(IncidentAnalysisError);

    try {
      // @ts-expect-error testing runtime validation
      analyzer.analyzeIncident(undefined);
    } catch (err) {
      expect(err instanceof IncidentAnalysisError).toBe(true);
      expect((err as IncidentAnalysisError).code).toBe('EMPTY_INCIDENT');
    }
  });

  it('3. malformed input: missing logTrace or invalid severity throws INVALID_INPUT', () => {
    expect(() => {
      // @ts-expect-error testing invalid severity
      analyzer.analyzeIncident({
        incidentId: 'inc-invalid',
        severity: 'p5_none',
        affectedService: 'gateway',
        environment: 'staging',
        logTrace: 'some logs',
        reportedAtMs: Date.now(),
      });
    }).toThrow(IncidentAnalysisError);

    expect(() => {
      analyzer.analyzeIncident({
        incidentId: 'inc-empty-logs',
        severity: 'p2_degraded',
        affectedService: 'gateway',
        environment: 'staging',
        logTrace: '   ',
        reportedAtMs: Date.now(),
      });
    }).toThrow(IncidentAnalysisError);
  });

  it('4. boundary value: incident exceeding SLA boundary marks status as breached with 0 hours remaining', () => {
    const payload: SupportIncidentPayload = {
      incidentId: 'inc-breached',
      severity: 'p1_outage',
      affectedService: 'payment-router',
      environment: 'production',
      logTrace: 'dpkg: error processing package verification-core (--configure): unmet dependencies breaks: core-daemon',
      reportedAtMs: Date.now() - 5 * 3600000, // 5 hours ago for a 4 hour SLA
      slaTargetHours: 4,
    };

    const res = analyzer.analyzeIncident(payload);

    expect(res.slaStatus).toBe('breached');
    expect(res.hoursRemainingOnSla).toBe(0);
    expect(res.rootCause).toBe('package_dependency_conflict');
    expect(res.mitigation.requiresDowntime).toBe(true);
    expect(res.mitigation.rollbackCommand).toContain('apt-mark hold');
  });

  it('5. dependent failure: handles missing or unmapped package lifecycle stage with fallback triage stage', () => {
    const payload: SupportIncidentPayload = {
      incidentId: 'inc-fallback',
      severity: 'p3_minor',
      affectedService: 'notification-worker',
      environment: 'development',
      logTrace: 'connection timed out after 30000ms: dial tcp 10.0.4.15:443 etimedout',
      reportedAtMs: Date.now(),
    };

    const res = analyzer.analyzeIncident(payload);

    expect(res.rootCause).toBe('network_timeout');
    expect(res.lifecycleStage).toBe('triaged');
    expect(res.customerSummary.estimatedFixWindowDays).toEqual({ minDays: 7, maxDays: 14 });
    expect(res.internalHandoffNotes).toContain('triaged');
  });

  it('6. invariant property: timeline max days >= min days, and SLA hours remaining is non-negative', () => {
    const testCases: SupportIncidentPayload[] = [
      {
        incidentId: 'tc-1',
        severity: 'p1_outage',
        affectedService: 'db',
        environment: 'production',
        logTrace: 'kernel panic: general protection fault in vmlinuz',
        reportedAtMs: Date.now() - 10000,
      },
      {
        incidentId: 'tc-2',
        severity: 'p4_inquiry',
        affectedService: 'web',
        environment: 'staging',
        logTrace: 'apparmor="denied" permission denied for profile usr.bin.daemon',
        packageContext: {
          packageName: 'daemon',
          installedVersion: '1.0.0',
          lifecycleStage: 'proposed_staging',
        },
        reportedAtMs: Date.now() - 7200000,
        slaTargetHours: 48,
      },
    ];

    for (const tc of testCases) {
      const res = analyzer.analyzeIncident(tc);
      expect(res.customerSummary.estimatedFixWindowDays.maxDays).toBeGreaterThanOrEqual(
        res.customerSummary.estimatedFixWindowDays.minDays
      );
      expect(res.hoursRemainingOnSla).toBeGreaterThanOrEqual(0);
      expect(res.confidenceScore).toBeGreaterThan(0);
      expect(res.confidenceScore).toBeLessThanOrEqual(1);
    }
  });
});
