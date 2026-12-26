export type FormFieldType = 'text' | 'number' | 'email' | 'password' | 'select' | 'checkbox' | 'textarea' | 'button';

export interface FormFieldDescriptor {
  id: string;
  type: FormFieldType;
  label?: string;
  ariaLabel?: string;
  touchTargetPx: number;
  invalid?: boolean;
  errorMessage?: string;
  errorLinkedById?: boolean;
  liveRegion?: 'polite' | 'assertive' | 'none';
  sensitive?: boolean;
}

export interface ContrastPair {
  name: string;
  foregroundHex: string;
  backgroundHex: string;
  largeText?: boolean;
}

export interface FormSurfaceDescriptor {
  formId: string;
  viewportWidthPx: number;
  contentWidthPx: number;
  statesCovered: {
    loading: boolean;
    empty: boolean;
    error: boolean;
    permissionDenied: boolean;
  };
  fields: FormFieldDescriptor[];
  contrastPairs: ContrastPair[];
  telemetryKeys: string[];
}

export interface AccessibilityPolicy {
  minTouchTargetPx: number;
  minNormalContrast: number;
  minLargeContrast: number;
  requireAllStates: boolean;
  forbiddenTelemetryPattern: RegExp;
}

export type AuditSeverity = 'critical' | 'high' | 'medium';

export interface AuditFinding {
  ruleId: string;
  severity: AuditSeverity;
  fieldId?: string;
  message: string;
}

export interface AccessibleFormAuditReport {
  formId: string;
  passed: boolean;
  minMeasuredContrast: number | null;
  findings: AuditFinding[];
}

export class AccessibleFormAuditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessibleFormAuditError';
  }
}

export const DEFAULT_A11Y_POLICY: AccessibilityPolicy = {
  minTouchTargetPx: 44,
  minNormalContrast: 4.5,
  minLargeContrast: 3.0,
  requireAllStates: true,
  forbiddenTelemetryPattern: /(patient|diagnosis|medical|ssn|dob|birth|email|phone|token|password|secret|health)/i,
};

const HEX_RE = /^#([0-9a-fA-F]{6})$/;

function relativeLuminance(hex: string): number {
  const m = HEX_RE.exec(hex);
  if (!m) {
    throw new AccessibleFormAuditError(`Invalid hex color '${hex}': expected #RRGGBB.`);
  }
  const rgb = [0, 2, 4].map((i) => {
    const ch = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return ch <= 0.03928 ? ch / 12.92 : Math.pow((ch + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const light = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (light + 0.05) / (dark + 0.05);
}

function validatePolicy(policy: AccessibilityPolicy): void {
  if (!Number.isFinite(policy.minTouchTargetPx) || policy.minTouchTargetPx <= 0) {
    throw new AccessibleFormAuditError('policy.minTouchTargetPx must be a finite positive number.');
  }
  if (!Number.isFinite(policy.minNormalContrast) || policy.minNormalContrast < 1) {
    throw new AccessibleFormAuditError('policy.minNormalContrast must be >= 1.');
  }
  if (!Number.isFinite(policy.minLargeContrast) || policy.minLargeContrast < 1) {
    throw new AccessibleFormAuditError('policy.minLargeContrast must be >= 1.');
  }
}

function validateDescriptor(surface: FormSurfaceDescriptor): void {
  if (!surface || typeof surface !== 'object') {
    throw new AccessibleFormAuditError('Form surface descriptor must be an object.');
  }
  if (typeof surface.formId !== 'string' || !surface.formId.trim()) {
    throw new AccessibleFormAuditError('formId must be a non-empty string.');
  }
  if (!Number.isFinite(surface.viewportWidthPx) || surface.viewportWidthPx <= 0) {
    throw new AccessibleFormAuditError('viewportWidthPx must be a finite positive number.');
  }
  if (!Number.isFinite(surface.contentWidthPx) || surface.contentWidthPx < 0) {
    throw new AccessibleFormAuditError('contentWidthPx must be a finite non-negative number.');
  }
  if (!Array.isArray(surface.fields) || surface.fields.length === 0) {
    throw new AccessibleFormAuditError('fields must be a non-empty array.');
  }
  if (!Array.isArray(surface.contrastPairs) || !Array.isArray(surface.telemetryKeys)) {
    throw new AccessibleFormAuditError('contrastPairs and telemetryKeys must be arrays.');
  }
  for (const field of surface.fields) {
    if (!field || typeof field.id !== 'string' || !field.id.trim()) {
      throw new AccessibleFormAuditError('Each field requires a non-empty id.');
    }
    if (!Number.isFinite(field.touchTargetPx) || field.touchTargetPx < 0) {
      throw new AccessibleFormAuditError(`Field '${field.id}' touchTargetPx must be a non-negative finite number.`);
    }
  }
}

export function auditAccessibleForm(
  surface: FormSurfaceDescriptor,
  policy: AccessibilityPolicy = DEFAULT_A11Y_POLICY,
): AccessibleFormAuditReport {
  validatePolicy(policy);
  validateDescriptor(surface);

  const findings: AuditFinding[] = [];
  if (surface.contentWidthPx > surface.viewportWidthPx) {
    findings.push({
      ruleId: 'responsive_overflow',
      severity: 'high',
      message: `Content width ${surface.contentWidthPx}px exceeds viewport ${surface.viewportWidthPx}px.`,
    });
  }
  if (policy.requireAllStates) {
    for (const key of ['loading', 'empty', 'error', 'permissionDenied'] as const) {
      if (!surface.statesCovered?.[key]) {
        findings.push({
          ruleId: `missing_state:${key}`,
          severity: 'medium',
          message: `Required UI state '${key}' is not handled.`,
        });
      }
    }
  }

  const sensitiveIds = new Set<string>();
  for (const field of surface.fields) {
    if (field.sensitive) sensitiveIds.add(field.id.toLowerCase());
    if (!(field.label?.trim() || field.ariaLabel?.trim())) {
      findings.push({
        ruleId: 'missing_accessible_label',
        severity: 'high',
        fieldId: field.id,
        message: `Field '${field.id}' requires a visible label or ariaLabel.`,
      });
    }
    if (field.touchTargetPx < policy.minTouchTargetPx) {
      findings.push({
        ruleId: 'touch_target_too_small',
        severity: 'high',
        fieldId: field.id,
        message: `Field '${field.id}' touch target ${field.touchTargetPx}px < ${policy.minTouchTargetPx}px.`,
      });
    }
    if (field.invalid) {
      if (!field.errorMessage?.trim() || !field.errorLinkedById || !field.liveRegion || field.liveRegion === 'none') {
        findings.push({
          ruleId: 'inaccessible_error_message',
          severity: 'high',
          fieldId: field.id,
          message: `Invalid field '${field.id}' needs linked errorMessage and aria-live region.`,
        });
      }
    }
  }

  let minMeasuredContrast: number | null = null;
  for (const pair of surface.contrastPairs) {
    const ratio = contrastRatio(pair.foregroundHex, pair.backgroundHex);
    if (minMeasuredContrast === null || ratio < minMeasuredContrast) minMeasuredContrast = ratio;
    const minReq = pair.largeText ? policy.minLargeContrast : policy.minNormalContrast;
    if (ratio < minReq) {
      findings.push({
        ruleId: 'low_contrast',
        severity: 'high',
        message: `Contrast pair '${pair.name}' is ${ratio.toFixed(2)}:1 (< ${minReq.toFixed(1)}:1).`,
      });
    }
  }

  for (const key of surface.telemetryKeys) {
    if (policy.forbiddenTelemetryPattern.test(key) || sensitiveIds.has(key.toLowerCase())) {
      findings.push({
        ruleId: 'sensitive_telemetry_leak',
        severity: 'critical',
        message: `Telemetry key '${key}' may expose sensitive user or health data.`,
      });
    }
  }

  return {
    formId: surface.formId.trim(),
    passed: findings.length === 0,
    minMeasuredContrast: minMeasuredContrast === null ? null : Number(minMeasuredContrast.toFixed(2)),
    findings,
  };
}

export async function auditRemoteFormSchema(
  formId: string,
  loader: (id: string) => Promise<FormSurfaceDescriptor>,
  policy: AccessibilityPolicy = DEFAULT_A11Y_POLICY,
): Promise<AccessibleFormAuditReport> {
  if (!formId.trim()) throw new AccessibleFormAuditError('formId must be a non-empty string.');
  let loaded: FormSurfaceDescriptor;
  try {
    loaded = await loader(formId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AccessibleFormAuditError(`Failed to load form schema '${formId}': ${msg}`);
  }
  return auditAccessibleForm(loaded, policy);
}

export function runAccessibleFormEvalSuite(): { total: number; baselineCorrect: number; guardCorrect: number } {
  const base = (): FormSurfaceDescriptor => ({
    formId: 'intake-form',
    viewportWidthPx: 390,
    contentWidthPx: 390,
    statesCovered: { loading: true, empty: true, error: true, permissionDenied: true },
    fields: [{ id: 'fullName', type: 'text', label: 'Full name', touchTargetPx: 48 }],
    contrastPairs: [{ name: 'body', foregroundHex: '#111111', backgroundHex: '#ffffff' }],
    telemetryKeys: ['step_duration_ms'],
  });
  const cases: Array<{ surface: FormSurfaceDescriptor; expectedPass: boolean }> = [
    { surface: base(), expectedPass: true },
    { surface: { ...base(), fields: [{ id: 'save', type: 'button', ariaLabel: 'Save form', touchTargetPx: 44 }] }, expectedPass: true },
    { surface: { ...base(), contentWidthPx: 430 }, expectedPass: false },
    { surface: { ...base(), statesCovered: { loading: true, empty: false, error: true, permissionDenied: true } }, expectedPass: false },
    { surface: { ...base(), statesCovered: { loading: true, empty: true, error: true, permissionDenied: false } }, expectedPass: false },
    { surface: { ...base(), fields: [{ id: 'dob', type: 'text', touchTargetPx: 48 }] }, expectedPass: false },
    { surface: { ...base(), fields: [{ id: 'ok', type: 'button', label: 'OK', touchTargetPx: 32 }] }, expectedPass: false },
    { surface: { ...base(), fields: [{ id: 'code', type: 'text', label: 'Code', touchTargetPx: 48, invalid: true }] }, expectedPass: false },
    { surface: { ...base(), fields: [{ id: 'code', type: 'text', label: 'Code', touchTargetPx: 48, invalid: true, errorMessage: 'Required', errorLinkedById: false, liveRegion: 'assertive' }] }, expectedPass: false },
    { surface: { ...base(), contrastPairs: [{ name: 'hint', foregroundHex: '#9ca3af', backgroundHex: '#ffffff' }] }, expectedPass: false },
    { surface: { ...base(), telemetryKeys: ['patient_note'] }, expectedPass: false },
    { surface: { ...base(), fields: [{ id: 'customField', type: 'text', label: 'Note', touchTargetPx: 48, sensitive: true }], telemetryKeys: ['customField'] }, expectedPass: false },
  ];
  const baselineCorrect = cases.filter((c) => (c.surface.fields.every((f) => Boolean(f.id && f.type))) === c.expectedPass).length;
  const guardCorrect = cases.filter((c) => auditAccessibleForm(c.surface).passed === c.expectedPass).length;
  return { total: cases.length, baselineCorrect, guardCorrect };
}
