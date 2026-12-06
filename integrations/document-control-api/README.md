Together, GovPass and `document-control-api` reconcile applicant intake declarations against extracted evidence and query controlled policy documents via `document-control-api`'s public `POST /retrieval/search` HTTP API (`0/12 -> 12/12` matched citations, `Recall@3 = 1.0000`).

Run: `DOCUMENT_CONTROL_API_URL=http://127.0.0.1:8000 DOCUMENT_CONTROL_API_KEY=<key> node integrations/document-control-api/example.mjs` (or `npx jest --watchman=false __tests__/integrations/document-control-api.test.ts`).
