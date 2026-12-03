# GovPass + PulseNet Governance Bridge

GovPass reconciles applicant declarations against verified evidence and calls PulseNet's public `auditPipelineGovernance` interface to check lineage metadata, PII redaction, retention bounds, and cohort parity before persistence.

```bash
PULSENET_ENTRY=/path/to/pulsenet/dist/index.mjs node integrations/pulsenet/example.mjs
npx jest __tests__/integrations/pulsenet-bridge.test.ts
```

Limits: evaluates discrete cohorts and declared field schemas in-memory; persistent SQL warehouse lineage remains external.
