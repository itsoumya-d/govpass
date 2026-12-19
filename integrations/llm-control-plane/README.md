# LLM Control Plane Integration Adapter

Together, `govpass` and [`llm-control-plane`](https://github.com/itsoumya-d/llm-control-plane) verify both applicant intake reconciliation and AI assurance/cluster readiness (`POST /v1/assurance/evaluate`) before auto-submitting an application (`6/12` intake-only baseline -> `12/12` combined gate on the fixed eval fixture).

Run: `node integrations/llm-control-plane/example.mjs` (or set `LLM_CONTROL_PLANE_URL=http://127.0.0.1:8000` for a live server, and `npx jest --watchman=false __tests__/integrations/llm-control-plane-bridge.test.ts`).

Limits: Runs against `llm-control-plane`'s HTTP `/v1/assurance/evaluate` interface with an in-process stub when `LLM_CONTROL_PLANE_URL` is unset rather than invoking Python internals directly.
