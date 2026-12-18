# Kubernetes Runtime Admission Guard Adapter

Together, `govpass` and `k8s-runtime-admission-guard` enforce Pod security and country-specific compliance (such as India CERT-In and DPDP controls via `python3 scripts/guard.py validate`) before committing reconciled applicant intake determinations (`6/12` intake-only baseline -> `12/12` combined gate on the fixed eval fixture).

Run: `K8S_ADMISSION_GUARD_REPO=/path/to/k8s-runtime-admission-guard node integrations/k8s-runtime-admission-guard/example.mjs` (or `npx jest --watchman=false __tests__/integrations/k8s-runtime-admission-guard.test.ts`).

Limits: Jest tests invoke a local stub `scripts/guard.py` CLI matching its public contract; `example.mjs` requires a local checkout of `k8s-runtime-admission-guard`.
