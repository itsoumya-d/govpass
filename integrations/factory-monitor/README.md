# factory-monitor integration

Connects `govpass` to [`factory-monitor`](https://github.com/itsoumya-d/factory-monitor)'s public `GET /api/v1/zones/{zone_id}/counts?from=...&to=...` JSON contract (`AggregatedCounts`) and gates zone snapshots on confidence, occlusion ratio, and non-negative net counts.

Run offline with recorded fixtures (or set `FACTORY_MONITOR_URL` for live mode): `node integrations/factory-monitor/example.mjs`.
