# `govpass` + `gcp-workspace-identity-governor`

Pairs `govpass` agent/UI rollout gating with [`gcp-workspace-identity-governor`](https://github.com/itsoumya-d/gcp-workspace-identity-governor)'s public `python3 -m governor.targets <cases.json>` CLI contract without copying Python code.

Run offline with fixtures: `node integrations/gcp-workspace-identity-governor/example.mjs`
Run live against a local checkout: `node integrations/gcp-workspace-identity-governor/example.mjs --governor-dir ../gcp-workspace-identity-governor`
