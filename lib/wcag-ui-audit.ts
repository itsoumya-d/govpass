export interface UiNode {
  id: string;
  role: 'button' | 'link' | 'input' | 'image' | 'text' | 'heading' | 'container';
  label?: string;
  text?: string;
  fgHex?: string;
  bgHex?: string;
  fontSizePx?: number;
  fontWeight?: number;
  widthPx?: number;
  heightPx?: number;
  decorative?: boolean;
  headingLevel?: number;
}

export interface WcagViolation {
  nodeId: string;
  rule: 'missing-accessible-name' | 'low-contrast' | 'small-touch-target' | 'missing-image-alt' | 'heading-level-skip';
  detail: string;
  sourceUrl: string;
}

export interface WcagAuditReport {
  checked: number;
  passed: boolean;
  violations: WcagViolation[];
}

export interface WcagEvalCase {
  id: string;
  expectedPassed: boolean;
  nodes: UiNode[];
}

export class WcagAuditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WcagAuditError';
  }
}

const CONTRAST_URL = 'https://www.w3.org/TR/WCAG21/#contrast-minimum';
const NAME_URL = 'https://www.w3.org/TR/WCAG21/#name-role-value';
const TARGET_URL = 'https://www.w3.org/TR/WCAG21/#target-size';
const ALT_URL = 'https://www.w3.org/TR/WCAG21/#non-text-content';
const HEADING_URL = 'https://www.w3.org/TR/WCAG21/#info-and-relationships';

const HEX_RE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

function parseHexRgb(raw: string): [number, number, number] {
  const match = HEX_RE.exec(raw.trim());
  if (!match) {
    throw new WcagAuditError(`Invalid hex color: ${raw}`);
  }
  const hex = match[1].length === 3
    ? match[1].split('').map((c) => c + c).join('')
    : match[1];
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function channelLuminance(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** W3C WCAG 2.1 contrast ratio in [1, 21]. */
export function contrastRatio(fgHex: string, bgHex: string): number {
  const [r1, g1, b1] = parseHexRgb(fgHex);
  const [r2, g2, b2] = parseHexRgb(bgHex);
  const l1 = 0.2126 * channelLuminance(r1) + 0.7152 * channelLuminance(g1) + 0.0722 * channelLuminance(b1);
  const l2 = 0.2126 * channelLuminance(r2) + 0.7152 * channelLuminance(g2) + 0.0722 * channelLuminance(b2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

function isLargeText(fontSizePx = 16, fontWeight = 400): boolean {
  return fontSizePx >= 24 || (fontWeight >= 700 && fontSizePx >= 18.66);
}

export function auditWcagComponentTree(nodes: UiNode[]): WcagAuditReport {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new WcagAuditError('Component node list must be non-empty');
  }

  const violations: WcagViolation[] = [];
  let prevHeading = 0;

  for (const node of nodes) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) {
      throw new WcagAuditError('Each UI node must include a non-empty id');
    }
    const name = `${node.label ?? ''} ${node.text ?? ''}`.trim();

    if (node.role === 'button' || node.role === 'link' || node.role === 'input') {
      if (!name) {
        violations.push({
          nodeId: node.id,
          rule: 'missing-accessible-name',
          detail: `${node.role} has no label or visible text`,
          sourceUrl: NAME_URL,
        });
      }
      if (node.widthPx !== undefined || node.heightPx !== undefined) {
        const w = node.widthPx ?? 0;
        const h = node.heightPx ?? 0;
        if (!Number.isFinite(w) || !Number.isFinite(h) || w < 44 || h < 44) {
          violations.push({
            nodeId: node.id,
            rule: 'small-touch-target',
            detail: `${w}x${h}px is below 44x44px minimum target`,
            sourceUrl: TARGET_URL,
          });
        }
      }
    }

    if (node.role === 'image' && !node.decorative && !(node.label ?? '').trim()) {
      violations.push({
        nodeId: node.id,
        rule: 'missing-image-alt',
        detail: 'non-decorative image is missing alt label',
        sourceUrl: ALT_URL,
      });
    }

    if (node.role === 'heading') {
      const level = node.headingLevel;
      if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 6) {
        throw new WcagAuditError(`Invalid headingLevel on ${node.id}: ${String(level)}`);
      }
      if (prevHeading > 0 && level > prevHeading + 1) {
        violations.push({
          nodeId: node.id,
          rule: 'heading-level-skip',
          detail: `heading jumped from h${prevHeading} to h${level}`,
          sourceUrl: HEADING_URL,
        });
      }
      prevHeading = level;
    }

    if (node.fgHex !== undefined || node.bgHex !== undefined) {
      if (!node.fgHex || !node.bgHex) {
        throw new WcagAuditError(`Node ${node.id} must supply both fgHex and bgHex`);
      }
      const ratio = contrastRatio(node.fgHex, node.bgHex);
      const minRatio = isLargeText(node.fontSizePx, node.fontWeight) ? 3.0 : 4.5;
      if (ratio < minRatio) {
        violations.push({
          nodeId: node.id,
          rule: 'low-contrast',
          detail: `contrast ${ratio}:1 below WCAG AA ${minRatio}:1`,
          sourceUrl: CONTRAST_URL,
        });
      }
    }
  }

  return {
    checked: nodes.length,
    passed: violations.length === 0,
    violations,
  };
}

export function loadAndAuditSnapshot(loader: () => UiNode[]): WcagAuditReport {
  let nodes: UiNode[];
  try {
    nodes = loader();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new WcagAuditError(`Failed to load UI snapshot: ${msg}`);
  }
  return auditWcagComponentTree(nodes);
}

/** Evaluates a fixed suite against a naive label-only baseline vs full WCAG audit. */
export function evaluateWcagSuite(cases: WcagEvalCase[]): {
  total: number;
  baselineMatched: number;
  auditMatched: number;
} {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new WcagAuditError('Evaluation cases must be non-empty');
  }
  let baselineMatched = 0;
  let auditMatched = 0;
  for (const item of cases) {
    const naivePassed = item.nodes.every((n) => {
      if (n.role === 'button' || n.role === 'link' || n.role === 'input') {
        return Boolean(`${n.label ?? ''} ${n.text ?? ''}`.trim());
      }
      return true;
    });
    const full = auditWcagComponentTree(item.nodes);
    if (naivePassed === item.expectedPassed) baselineMatched += 1;
    if (full.passed === item.expectedPassed) auditMatched += 1;
  }
  return { total: cases.length, baselineMatched, auditMatched };
}
