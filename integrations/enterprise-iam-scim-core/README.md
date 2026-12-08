# GovPass + enterprise-iam-scim-core

Gates GovPass applicant intake auto-submission on `enterprise-iam-scim-core` sovereign deployment preflight, SCIM active user status, and OIDC PKCE/replay checks through its public .NET 10 interface.

## Run

```bash
node integrations/enterprise-iam-scim-core/example.mjs --iam-dir=/path/to/enterprise-iam-scim-core
npx jest __tests__/integrations/enterprise-iam-scim-core.test.ts
```

## Limits

- Integration Jest suite injects a typed `IamIdentityClient` so Node-only CI runs without requiring a .NET 10 SDK, while `createDotnetIamClient` and `example.mjs` shell out to `dotnet run` when `.NET 10` is installed.
