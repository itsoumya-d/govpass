#!/usr/bin/env node
// End-to-end fixture runner calling document-control-api's POST /retrieval/search HTTP API.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, 'fixtures', 'benefit-policy-search.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const urlArg = process.argv.find((a) => a.startsWith('--url='))?.split('=')[1];
const keyArg = process.argv.find((a) => a.startsWith('--key='))?.split('=')[1];
const baseUrl = (process.env.DOCUMENT_CONTROL_API_URL || urlArg || '').trim().replace(/\/+$/, '');
const apiKey = (process.env.DOCUMENT_CONTROL_API_KEY || keyArg || '').trim();

if (!baseUrl || !apiKey) {
  console.error(
    'Error: set DOCUMENT_CONTROL_API_URL and DOCUMENT_CONTROL_API_KEY (or pass --url=<url> --key=<key>).'
  );
  process.exit(1);
}

async function searchDocs(query, topK = 3) {
  const resp = await fetch(`${baseUrl}/retrieval/search`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
    },
    body: JSON.stringify({ documents: fixture.documents, query, topK }),
  });
  if (!resp.ok) {
    throw new Error(`document-control-api /retrieval/search returned HTTP ${resp.status}`);
  }
  return resp.json();
}

const primaryRes = await searchDocs('annual income variance tolerance 5 percent 600', 3);
let matchedCases = 0;
for (const c of fixture.judgedCases) {
  const res = await searchDocs(c.query, 3);
  if ((res.hits || []).some((h) => h.docId === c.expectedDocId)) {
    matchedCases += 1;
  }
}

console.log(
  JSON.stringify(
    {
      applicantId: fixture.profile.applicantId,
      topPolicyDocId: primaryRes.hits?.[0]?.docId || null,
      totalCases: fixture.judgedCases.length,
      matchedCases,
    },
    null,
    2
  )
);
