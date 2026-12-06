#!/usr/bin/env node
// End-to-end fixture runner calling aeo_geo's public REST API alongside GovPass intake fixtures.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, 'fixtures', 'portal-audit-fixture.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const urlArg = process.argv.find((a) => a.startsWith('--aeo-geo='))?.split('=')[1];
const baseUrl = (process.env.AEO_GEO_URL || urlArg || '').trim().replace(/\/+$/, '');

if (!baseUrl) {
  console.error('Error: set AEO_GEO_URL=http://127.0.0.1:<port> or pass --aeo-geo=<url> to run the public aeo_geo HTTP bridge.');
  process.exit(1);
}

async function postJson(route, body) {
  const resp = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`aeo_geo ${route} returned HTTP ${resp.status}`);
  }
  return resp.json();
}

const discovered = await postJson('/api/ai-audit', {
  action: 'DISCOVER',
  payload: { url: fixture.websiteUrl },
});

const scraped = [];
for (const page of discovered.slice(0, 2)) {
  const res = await postJson('/api/crawl-site', { action: 'SCRAPE', url: page.url });
  scraped.push({ url: page.url, bytes: (res.data?.markdown || '').length });
}

const checks = fixture.programKeywords.slice(0, 12).map((query) => ({
  query,
  domain: fixture.domain,
  platform: 'Gemini',
}));
const visibility = await postJson('/api/ai-audit', {
  action: 'CHECK_VISIBILITY_BATCH',
  payload: { checks },
});

console.log(JSON.stringify({
  applicantId: fixture.profile.applicantId,
  discoveredCount: discovered.length,
  scrapedCount: scraped.length,
  visibilityCitations: visibility.filter((v) => v.citationFound).length,
}, null, 2));
