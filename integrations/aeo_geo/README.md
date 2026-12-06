# GovPass + aeo_geo Policy & Citation Audit Bridge

GovPass reconciles applicant declarations against verified evidence and calls `aeo_geo`'s public `/api/ai-audit` and `/api/crawl-site` REST APIs to discover, scrape, and verify citation readiness for public benefits guidance pages.

```bash
AEO_GEO_URL=http://127.0.0.1:4100 node integrations/aeo_geo/example.mjs
npx jest --watchman=false __tests__/integrations/aeo-geo-bridge.test.ts
```

Limits: evaluates discrete scraped markdown pages and injected/local HTTP endpoints; live Gemini API latency and external crawl blocking remain environment-dependent.
