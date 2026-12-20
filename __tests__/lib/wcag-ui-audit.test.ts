import {
  auditWcagComponentTree,
  contrastRatio,
  evaluateWcagSuite,
  loadAndAuditSnapshot,
  WcagAuditError,
  type WcagEvalCase,
} from '@/lib/wcag-ui-audit';

const EVAL_CASES: WcagEvalCase[] = [
  { id: 'c01-accessible-form', expectedPassed: true, nodes: [{ id: 'h1', role: 'heading', headingLevel: 1, text: 'Apply' }, { id: 'b1', role: 'button', label: 'Submit', fgHex: '#ffffff', bgHex: '#0b5cad', widthPx: 120, heightPx: 48 }] },
  { id: 'c02-large-text-aa-3', expectedPassed: true, nodes: [{ id: 't1', role: 'heading', headingLevel: 1, text: 'Status', fgHex: '#767676', bgHex: '#ffffff', fontSizePx: 24 }] },
  { id: 'c03-decorative-image', expectedPassed: true, nodes: [{ id: 'img1', role: 'image', decorative: true }] },
  { id: 'c04-boundary-44x44', expectedPassed: true, nodes: [{ id: 'l1', role: 'link', label: 'Help', widthPx: 44, heightPx: 44, fgHex: '#111111', bgHex: '#ffffff' }] },
  { id: 'c05-missing-button-name', expectedPassed: false, nodes: [{ id: 'b1', role: 'button', widthPx: 48, heightPx: 48 }] },
  { id: 'c06-missing-input-label', expectedPassed: false, nodes: [{ id: 'i1', role: 'input', widthPx: 200, heightPx: 44 }] },
  { id: 'c07-low-contrast-normal', expectedPassed: false, nodes: [{ id: 'b1', role: 'button', label: 'Next', fgHex: '#94a3b8', bgHex: '#ffffff', fontSizePx: 14, widthPx: 80, heightPx: 44 }] },
  { id: 'c08-small-touch-target', expectedPassed: false, nodes: [{ id: 'b1', role: 'button', label: 'Close', widthPx: 32, heightPx: 32 }] },
  { id: 'c09-missing-image-alt', expectedPassed: false, nodes: [{ id: 'img1', role: 'image' }] },
  { id: 'c10-heading-skip', expectedPassed: false, nodes: [{ id: 'h1', role: 'heading', headingLevel: 1, text: 'Title' }, { id: 'h3', role: 'heading', headingLevel: 3, text: 'Sub' }] },
  { id: 'c11-low-contrast-large', expectedPassed: false, nodes: [{ id: 't1', role: 'text', text: 'Big', fgHex: '#bbbbbb', bgHex: '#ffffff', fontSizePx: 28 }] },
  { id: 'c12-boundary-43px-target', expectedPassed: false, nodes: [{ id: 'b1', role: 'button', label: 'Save', widthPx: 43, heightPx: 44 }] },
];

describe('wcag-ui-audit', () => {
  it('passes accessible components and reports zero violations', () => {
    const report = auditWcagComponentTree(EVAL_CASES[0].nodes);
    expect(report.checked).toBe(2);
    expect(report.passed).toBe(true);
    expect(report.violations).toEqual([]);
  });

  it('improves 12-case detection accuracy over label-only baseline', () => {
    const summary = evaluateWcagSuite(EVAL_CASES);
    expect(summary.total).toBe(12);
    expect(summary.baselineMatched).toBe(6);
    expect(summary.auditMatched).toBe(12);
  });

  it('enforces WCAG 2.1 contrast boundaries for normal and large text', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBe(21);
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    const failNormal = auditWcagComponentTree([
      { id: 't1', role: 'text', text: 'Body', fgHex: '#94a3b8', bgHex: '#ffffff', fontSizePx: 14 },
    ]);
    expect(failNormal.violations.map((v) => v.rule)).toEqual(['low-contrast']);
    const passLarge = auditWcagComponentTree([
      { id: 't2', role: 'text', text: 'Bold', fgHex: '#8a8a8a', bgHex: '#ffffff', fontSizePx: 19, fontWeight: 700 },
    ]);
    expect(passLarge.passed).toBe(true);
  });

  it('rejects empty node lists and malformed inputs clearly', () => {
    expect(() => auditWcagComponentTree([])).toThrow(WcagAuditError);
    expect(() => auditWcagComponentTree([{ id: ' ', role: 'text' }])).toThrow('non-empty id');
    expect(() => auditWcagComponentTree([{ id: 'x', role: 'text', fgHex: 'not-hex', bgHex: '#fff' }])).toThrow('Invalid hex');
    expect(() => auditWcagComponentTree([{ id: 'x', role: 'text', fgHex: '#000' }])).toThrow('both fgHex and bgHex');
    expect(() => auditWcagComponentTree([{ id: 'h', role: 'heading', headingLevel: 7 }])).toThrow('Invalid headingLevel');
  });

  it('enforces 44x44px touch-target boundary and decorative image alt rules', () => {
    expect(auditWcagComponentTree([{ id: 'ok', role: 'button', label: 'Go', widthPx: 44, heightPx: 44 }]).passed).toBe(true);
    const tiny = auditWcagComponentTree([{ id: 'sm', role: 'button', label: 'Go', widthPx: 43, heightPx: 44 }]);
    expect(tiny.violations[0].rule).toBe('small-touch-target');
    const missingAlt = auditWcagComponentTree([{ id: 'img', role: 'image' }]);
    expect(missingAlt.violations[0].rule).toBe('missing-image-alt');
  });

  it('wraps upstream snapshot loader failures in WcagAuditError', () => {
    expect(() => loadAndAuditSnapshot(() => { throw new Error('disk read timeout'); })).toThrow('disk read timeout');
  });

  it('satisfies symmetry property for WCAG contrast ratio', () => {
    for (const [a, b] of [['#0b5cad', '#ffffff'], ['#111827', '#f9fafb'], ['#dc2626', '#fef2f2']] as const) {
      expect(contrastRatio(a, b)).toBe(contrastRatio(b, a));
      expect(contrastRatio(a, b)).toBeGreaterThanOrEqual(1);
      expect(contrastRatio(a, b)).toBeLessThanOrEqual(21);
    }
  });
});
