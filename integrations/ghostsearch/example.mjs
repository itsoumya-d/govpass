#!/usr/bin/env node
// End-to-end fixture runner combining GovPass reconciliation with GhostSearch public API.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);

const docsPath = path.join(__dirname, 'fixtures', 'policy-docs.json');
const docs = JSON.parse(fs.readFileSync(docsPath, 'utf8'));

const gsEntryArg = process.argv.find((a) => a.startsWith('--ghostsearch='))?.split('=')[1];
const gsEntry = process.env.GHOSTSEARCH_ENTRY || gsEntryArg || path.resolve(ROOT, '..', 'ghostsearch', 'dist', 'index.js');

if (!fs.existsSync(gsEntry)) {
  console.error(`Error: set GHOSTSEARCH_ENTRY or pass --ghostsearch=<path/to/ghostsearch/dist/index.js> (not found: ${gsEntry})`);
  process.exit(1);
}

const { GhostSearch } = require(path.resolve(gsEntry));
const searchEngine = new GhostSearch({ fields: ['title', 'content'] });
searchEngine.addDocuments(docs);

const sampleQuery = 'income tolerance variance';
const result = searchEngine.search(sampleQuery, { limit: 2 });
console.log(JSON.stringify({
  fixtureDocs: docs.length,
  query: sampleQuery,
  totalHits: result.totalHits,
  topTitles: result.hits.map((h) => h.document.title),
}, null, 2));
