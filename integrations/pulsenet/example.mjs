#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const pnArg = process.argv.find((a) => a.startsWith('--pulsenet='))?.split('=')[1];
const pnEntry = process.env.PULSENET_ENTRY || pnArg || path.resolve(ROOT, '..', 'pulsenet', 'dist', 'index.mjs');

if (!fs.existsSync(pnEntry)) {
  console.error(`Set PULSENET_ENTRY or pass --pulsenet=<path/to/pulsenet/dist/index.mjs> (missing: ${pnEntry})`);
  process.exit(1);
}

const batch = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'intake-eval-batch.json'), 'utf8'));
const { auditPipelineGovernance } = await import(pathToFileURL(path.resolve(pnEntry)).href);
const rows = batch.records.map((r) => ({ cohort: r.cohort, approved: true }));
const report = await auditPipelineGovernance(rows, batch.lineage, {
  cohortField: 'cohort',
  outcomeField: 'approved',
  minParityRatio: 0.8,
  maxRetentionDays: 365,
});
console.log(JSON.stringify({ batchSize: rows.length, controlsPassed: report.controlsPassed, controlsTotal: report.controlsTotal, passed: report.passed }, null, 2));
