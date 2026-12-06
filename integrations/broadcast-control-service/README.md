# GovPass + Broadcast Control Service Bridge

GovPass reconciles notice-holder records (`reconcileIntakeRecord`) and calls `broadcast-control-service`'s public compliance and channel reliability endpoints (`/channels/:id/compliance/evaluate`, `/channels/:id/reliability`) before clearing notices for broadcast.

```bash
BROADCAST_CONTROL_URL=http://localhost:3000 BROADCAST_CONTROL_API_KEY=$API_KEY node integrations/broadcast-control-service/example.mjs
npx jest __tests__/integrations/broadcast-control-bridge.test.ts
```

Limits: verifies in-memory intake batches against external `broadcast-control-service` HTTP or compliance-module interfaces; persistent PostgreSQL rundown storage remains in `broadcast-control-service`.
