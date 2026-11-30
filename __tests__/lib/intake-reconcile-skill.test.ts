import { describe, it, expect } from '@jest/globals';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

describe('Intake Reconciliation Skill CLI', () => {
  const rootDir = path.resolve(__dirname, '../..');
  const cliPath = path.join(rootDir, 'scripts/reconcile-cli.js');
  const fixturesDir = path.join(rootDir, 'skills/intake-reconcile/fixtures');
  const profilePath = path.join(fixturesDir, 'sample_profile.json');
  const documentsPath = path.join(fixturesDir, 'sample_documents.json');

  it('test_skill_validate_profile_success: validates declared profile schema with valid state and income', () => {
    const stdout = execSync(`node "${cliPath}" validate --profile "${profilePath}"`, {
      encoding: 'utf-8',
      cwd: rootDir,
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.valid).toBe(true);
    expect(parsed.applicantId).toBe('app-9872');
    expect(parsed.state).toBe('CA');
    expect(parsed.annualIncome).toBe(42000);
  });

  it('test_skill_reconcile_within_tolerance: reconciles evidence matching profile within 5% tolerance', () => {
    const stdout = execSync(
      `node "${cliPath}" reconcile --profile "${profilePath}" --documents "${documentsPath}" --tolerance 5`,
      { encoding: 'utf-8', cwd: rootDir }
    );
    const parsed = JSON.parse(stdout);
    expect(parsed.status).toBe('APPROVED');
    expect(parsed.eligibleForAutoSubmission).toBe(true);
    expect(parsed.confidenceScore).toBe(1.0);
    expect(parsed.discrepancies).toHaveLength(0);
  });

  it('test_skill_gate_blocks_excessive_variance: blocks auto-submission when document income diverges', () => {
    const tempDocsPath = path.join(fixturesDir, 'temp_divergent_docs.json');
    const divergentDocs = [
      {
        documentId: 'doc-w2-divergent',
        documentType: 'tax_return',
        extractedIncome: 55000, // 30% higher than declared $42,000
        extractedTaxYear: '2024',
        confidence: 'high',
      },
      {
        documentId: 'doc-dl',
        documentType: 'id_card',
        extractedState: 'CA',
        confidence: 'high',
      },
    ];
    fs.writeFileSync(tempDocsPath, JSON.stringify(divergentDocs), 'utf-8');

    try {
      const stdout = execSync(
        `node "${cliPath}" gate --profile "${profilePath}" --documents "${tempDocsPath}"`,
        { encoding: 'utf-8', cwd: rootDir }
      );
      const parsed = JSON.parse(stdout);
      expect(['REJECTED', 'FLAGGED_MANUAL_REVIEW']).toContain(parsed.status);
      expect(parsed.eligibleForAutoSubmission).toBe(false);
      expect(parsed.blockingCount).toBeGreaterThan(0);
    } finally {
      if (fs.existsSync(tempDocsPath)) {
        fs.unlinkSync(tempDocsPath);
      }
    }
  });

  it('test_skill_rejects_missing_profile_file: exits with code 1 when profile file does not exist', () => {
    expect(() => {
      execSync(`node "${cliPath}" validate --profile "/tmp/nonexistent_profile_12345.json"`, {
        encoding: 'utf-8',
        cwd: rootDir,
        stdio: 'pipe',
      });
    }).toThrow();
  });

  it('test_skill_export_requires_explicit_output_flag: fails export when --output flag is omitted', () => {
    expect(() => {
      execSync(`node "${cliPath}" export --profile "${profilePath}" --documents "${documentsPath}"`, {
        encoding: 'utf-8',
        cwd: rootDir,
        stdio: 'pipe',
      });
    }).toThrow();
  });

  it('test_skill_end_to_end_pipeline_execution: executes all 5 skill steps sequentially producing receipt', () => {
    const exportPath = path.join(fixturesDir, 'temp_skill_e2e_receipt.json');

    try {
      // Step 1: validate
      const step1 = execSync(`node "${cliPath}" validate --profile "${profilePath}"`, {
        encoding: 'utf-8',
        cwd: rootDir,
      });
      expect(JSON.parse(step1).valid).toBe(true);

      // Step 2: inspect-evidence
      const step2 = execSync(`node "${cliPath}" inspect-evidence --documents "${documentsPath}"`, {
        encoding: 'utf-8',
        cwd: rootDir,
      });
      expect(JSON.parse(step2).documentCount).toBe(2);

      // Step 3: reconcile
      const step3 = execSync(
        `node "${cliPath}" reconcile --profile "${profilePath}" --documents "${documentsPath}" --tolerance 5`,
        { encoding: 'utf-8', cwd: rootDir }
      );
      expect(JSON.parse(step3).status).toBe('APPROVED');

      // Step 4: gate
      const step4 = execSync(
        `node "${cliPath}" gate --profile "${profilePath}" --documents "${documentsPath}"`,
        { encoding: 'utf-8', cwd: rootDir }
      );
      expect(JSON.parse(step4).eligibleForAutoSubmission).toBe(true);

      // Step 5: export
      const step5 = execSync(
        `node "${cliPath}" export --profile "${profilePath}" --documents "${documentsPath}" --output "${exportPath}"`,
        { encoding: 'utf-8', cwd: rootDir }
      );
      const exportMeta = JSON.parse(step5);
      expect(exportMeta.exported).toBe(true);
      expect(fs.existsSync(exportPath)).toBe(true);

      const receiptContent = JSON.parse(fs.readFileSync(exportPath, 'utf-8'));
      expect(receiptContent.sha256).toBeDefined();
      expect(receiptContent.status).toBe('APPROVED');
    } finally {
      if (fs.existsSync(exportPath)) {
        fs.unlinkSync(exportPath);
      }
    }
  });
});
