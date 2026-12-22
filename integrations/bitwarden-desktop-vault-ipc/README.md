# bitwarden-desktop-vault-ipc integration

Together, `govpass` and [`bitwarden-desktop-vault-ipc`](https://github.com/itsoumya-d/bitwarden-desktop-vault-ipc) gate desktop vault IPC sessions on regional compliance policy (`evaluateVaultPolicy`), top-frame/origin/replay authorization (`DesktopIpcBroker`), and secret-key redaction (`redactForLog`) through `integrations/bitwarden-desktop-vault-ipc/adapter.ts`.
Run end to end (set `VAULT_IPC_REPO_PATH` for live `dist/index.js` mode): `node integrations/bitwarden-desktop-vault-ipc/example.mjs`
Measured on `fixtures/vault-ipc-cases.json`: `0 / 6 -> 6 / 6` expected decisions matched (`2` approved, `4` blocked, zero new dependencies).
