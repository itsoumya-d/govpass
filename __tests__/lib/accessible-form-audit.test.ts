import {
  AccessibleFormAuditError,
  auditAccessibleForm,
  auditRemoteFormSchema,
  contrastRatio,
  runAccessibleFormEvalSuite,
  type FormSurfaceDescriptor,
} from '@/lib/accessible-form-audit';

function makeSurface(overrides: Partial<FormSurfaceDescriptor> = {}): FormSurfaceDescriptor {
  return {
    formId: 'session-intake',
    viewportWidthPx: 390,
    contentWidthPx: 390,
    statesCovered: { loading: true, empty: true, error: true, permissionDenied: true },
    fields: [{ id: 'notes', type: 'textarea', label: 'Notes', touchTargetPx: 48 }],
    contrastPairs: [{ name: 'body', foregroundHex: '#111111', backgroundHex: '#ffffff' }],
    telemetryKeys: ['view_load_ms'],
    ...overrides,
  };
}

describe('accessible-form-audit', () => {
  it('normal case: accessible multi-state form passes with zero violations', () => {
    const report = auditAccessibleForm(
      makeSurface({
        fields: [
          {
            id: 'painScore',
            type: 'number',
            label: 'Pain score',
            touchTargetPx: 48,
            invalid: true,
            errorMessage: 'Enter a number between 0 and 10',
            errorLinkedById: true,
            liveRegion: 'assertive',
          },
        ],
      }),
    );
    expect(report.passed).toBe(true);
    expect(report.findings).toHaveLength(0);
    expect(report.minMeasuredContrast).toBeGreaterThan(18);
  });

  it('empty input: rejects blank formId and empty fields list', () => {
    expect(() => auditAccessibleForm(makeSurface({ formId: '   ' }))).toThrow(AccessibleFormAuditError);
    expect(() => auditAccessibleForm(makeSurface({ fields: [] }))).toThrow(AccessibleFormAuditError);
  });

  it('malformed input: rejects invalid hex, negative touch target, and non-finite viewport', () => {
    expect(() =>
      auditAccessibleForm(makeSurface({ contrastPairs: [{ name: 'bad', foregroundHex: 'black', backgroundHex: '#ffffff' }] })),
    ).toThrow(AccessibleFormAuditError);
    expect(() =>
      auditAccessibleForm(makeSurface({ fields: [{ id: 'a', type: 'button', label: 'Go', touchTargetPx: -1 }] })),
    ).toThrow(AccessibleFormAuditError);
    expect(() => auditAccessibleForm(makeSurface({ viewportWidthPx: Number.NaN }))).toThrow(AccessibleFormAuditError);
  });

  it('boundary values: exact 44px target and WCAG 4.5:1 contrast flip accurately', () => {
    expect(auditAccessibleForm(makeSurface({ fields: [{ id: 'ok', type: 'button', label: 'OK', touchTargetPx: 44 }] })).passed).toBe(true);
    expect(auditAccessibleForm(makeSurface({ fields: [{ id: 'ok', type: 'button', label: 'OK', touchTargetPx: 43.9 }] })).passed).toBe(false);

    // #767676 on #ffffff is ~4.54:1 (passes AA normal), #777777 is ~4.48:1 (fails AA normal)
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(4.5);
    expect(auditAccessibleForm(makeSurface({ contrastPairs: [{ name: 'aa', foregroundHex: '#767676', backgroundHex: '#ffffff' }] })).passed).toBe(true);
    expect(auditAccessibleForm(makeSurface({ contrastPairs: [{ name: 'aa', foregroundHex: '#777777', backgroundHex: '#ffffff' }] })).passed).toBe(false);
  });

  it('dependency failure: remote schema timeout and malformed payload throw clear errors', async () => {
    await expect(
      auditRemoteFormSchema('intake', async () => {
        throw new Error('request timed out');
      }),
    ).rejects.toThrow(/timed out/i);

    await expect(
      auditRemoteFormSchema('intake', async () => ({ bad: true } as unknown as FormSurfaceDescriptor)),
    ).rejects.toThrow(AccessibleFormAuditError);
  });

  it('invariant: sensitive health or PII fields in telemetryKeys always fail audit', () => {
    for (const key of ['patient_id', 'diagnosisCode', 'medical_history', 'email', 'accessToken']) {
      const r = auditAccessibleForm(makeSurface({ telemetryKeys: [key] }));
      expect(r.passed).toBe(false);
      expect(r.findings.some((f) => f.ruleId === 'sensitive_telemetry_leak')).toBe(true);
    }
  });

  it('fixed 12-case eval suite improves accuracy from baseline to 12/12', () => {
    const summary = runAccessibleFormEvalSuite();
    expect(summary.total).toBe(12);
    expect(summary.baselineCorrect).toBeLessThan(summary.guardCorrect);
    expect(summary.guardCorrect).toBe(12);
  });
});
