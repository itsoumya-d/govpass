# Intake Reconciliation Skill

Use this skill when auditing benefits applicant declarations against OCR document evidence, computing tolerance-based income variances, validating state eligibility boundaries, and emitting structured remediation plans for automated benefits onboarding pipelines.

## Steps

1. **Validate Applicant Profile Schema**
   Validate applicant self-declarations for required ID, valid two-letter state code, non-negative annual income, and household size.
   Command: `node scripts/reconcile-cli.js validate --profile skills/intake-reconcile/fixtures/sample_profile.json`
   Expected result: JSON output showing `{"valid": true, "applicantId": "app-9872"}` and exit code 0.

2. **Inspect Extracted Document Evidence**
   Verify parsed OCR documents for supported document types (`tax_return`, `id_card`, `paystub`), confidence scores, and required fields.
   Command: `node scripts/reconcile-cli.js inspect-evidence --documents skills/intake-reconcile/fixtures/sample_documents.json`
   Expected result: JSON output listing document counts, verified types, and high-confidence extraction markers.

3. **Execute Tolerance-Based Reconciliation**
   Compare declared annual income and state jurisdiction against document evidence using tolerance thresholds (default: 5% or $600 variance).
   Command: `node scripts/reconcile-cli.js reconcile --profile skills/intake-reconcile/fixtures/sample_profile.json --documents skills/intake-reconcile/fixtures/sample_documents.json --tolerance 5`
   Expected result: Reconciliation payload showing status `APPROVED` or `FLAGGED_MANUAL_REVIEW`, confidence score, and discrepancy items.

4. **Verify Auto-Submission Gate**
   Check whether the reconciled case meets automated intake submission criteria or requires manual caseworker review.
   Command: `node scripts/reconcile-cli.js gate --profile skills/intake-reconcile/fixtures/sample_profile.json --documents skills/intake-reconcile/fixtures/sample_documents.json`
   Expected result: JSON summary with `eligibleForAutoSubmission: true` and zero blocking discrepancy tags.

5. **Export Structured Audit Receipt**
   Export the cryptographic verification receipt and intake audit manifest for upstream system dispatch.
   Command: `node scripts/reconcile-cli.js export --profile skills/intake-reconcile/fixtures/sample_profile.json --documents skills/intake-reconcile/fixtures/sample_documents.json --output /tmp/reconciliation_receipt.json`
   Expected result: File written to designated path with SHA-256 integrity hash and approval confirmation receipt.
