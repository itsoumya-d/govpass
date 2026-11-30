#!/usr/bin/env node
/**
 * CLI runner for GovPass benefits intake reconciliation and eligibility verification.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load TypeScript modules via jiti
const jiti = require('jiti')(__filename);
const {
  reconcileIntakeRecord,
  validateDeclaredProfile,
  IntakeReconciliationError,
} = jiti('../lib/intake-reconciliation.ts');

function parseArgs(args) {
  const parsed = { command: args[0], flags: {} };
  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        parsed.flags[key] = next;
        i++;
      } else {
        parsed.flags[key] = true;
      }
    }
  }
  return parsed;
}

function readJsonFile(filePath, label) {
  if (!filePath) {
    throw new Error(`Missing required path parameter for ${label}`);
  }
  const resolved = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found at ${resolved}`);
  }
  try {
    const raw = fs.readFileSync(resolved, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse JSON file at ${resolved}: ${err.message}`);
  }
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (!command) {
    console.error('Usage: node scripts/reconcile-cli.js <validate|inspect-evidence|reconcile|gate|export> [options]');
    process.exit(1);
  }

  try {
    switch (command) {
      case 'validate': {
        const profile = readJsonFile(flags.profile, 'profile');
        validateDeclaredProfile(profile);
        const output = {
          valid: true,
          applicantId: profile.applicantId,
          householdSize: profile.householdSize,
          state: profile.state,
          annualIncome: profile.annualIncome,
        };
        console.log(JSON.stringify(output, null, 2));
        process.exit(0);
        break;
      }

      case 'inspect-evidence': {
        const documents = readJsonFile(flags.documents, 'documents');
        if (!Array.isArray(documents)) {
          throw new Error('Documents payload must be an array of evidence records');
        }
        const types = Array.from(new Set(documents.map(d => d.documentType)));
        const output = {
          documentCount: documents.length,
          types,
          highConfidenceCount: documents.filter(d => d.confidence === 'high').length,
          documents,
        };
        console.log(JSON.stringify(output, null, 2));
        process.exit(0);
        break;
      }

      case 'reconcile': {
        const profile = readJsonFile(flags.profile, 'profile');
        const documents = readJsonFile(flags.documents, 'documents');
        const tolerance = flags.tolerance ? parseFloat(flags.tolerance) : 5;
        const result = reconcileIntakeRecord(profile, documents, { incomeTolerancePct: tolerance });
        console.log(JSON.stringify(result, null, 2));
        process.exit(0);
        break;
      }

      case 'gate': {
        const profile = readJsonFile(flags.profile, 'profile');
        const documents = readJsonFile(flags.documents, 'documents');
        const result = reconcileIntakeRecord(profile, documents);
        const blocking = result.discrepancies.filter(d => d.severity === 'blocking');
        const output = {
          applicantId: profile.applicantId,
          status: result.status,
          eligibleForAutoSubmission: result.eligibleForAutoSubmission,
          confidenceScore: result.confidenceScore,
          blockingCount: blocking.length,
          blockingIssues: blocking.map(d => d.remediationAction),
        };
        console.log(JSON.stringify(output, null, 2));
        process.exit(0);
        break;
      }

      case 'export': {
        if (!flags.output) {
          throw new Error('Missing required --output parameter for export command');
        }
        const profile = readJsonFile(flags.profile, 'profile');
        const documents = readJsonFile(flags.documents, 'documents');
        const result = reconcileIntakeRecord(profile, documents);

        const timestamp = new Date().toISOString();
        const payloadString = JSON.stringify({ profile, documents, result });
        const receiptHash = crypto.createHash('sha256').update(payloadString).digest('hex');

        const exportReceipt = {
          receiptId: `rcpt-${receiptHash.slice(0, 12)}`,
          sha256: receiptHash,
          timestamp,
          applicantId: profile.applicantId,
          status: result.status,
          eligibleForAutoSubmission: result.eligibleForAutoSubmission,
          confidenceScore: result.confidenceScore,
          reconciliation: result,
        };

        const targetPath = path.resolve(process.cwd(), flags.output);
        fs.writeFileSync(targetPath, JSON.stringify(exportReceipt, null, 2), 'utf-8');
        console.log(JSON.stringify({ exported: true, path: targetPath, receiptId: exportReceipt.receiptId }, null, 2));
        process.exit(0);
        break;
      }

      default:
        console.error(`Unknown command: ${command}`);
        process.exit(1);
    }
  } catch (err) {
    console.error(JSON.stringify({ error: err.message, type: err.name }, null, 2));
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, parseArgs };
