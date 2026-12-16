# Database Operations Sentinel Adapter

Together, `govpass` and `database-operations-sentinel` verify datastore RPO/RTO bounds and human approval via `python3 -m sentinel.recovery_workflow` before committing reconciled applicant intake determinations (`baseline=6/12 -> combined=12/12` on the fixed 12-case eval fixture).

Run: `SENTINEL_REPO_PATH=/path/to/database-operations-sentinel node integrations/database-operations-sentinel/example.mjs` (or `npx jest --watchman=false __tests__/integrations/database-operations-sentinel.test.ts`).

Limits: Jest integration tests execute a temporary `sentinel.recovery_workflow` Python CLI stub; `example.mjs` requires a local checkout of `database-operations-sentinel`.
