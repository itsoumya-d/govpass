#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iamArg = process.argv.find((a) => a.startsWith('--iam-dir='))?.split('=')[1];
const iamDir = path.resolve(process.env.IAM_CORE_DIR || iamArg || path.resolve(__dirname, '../../../enterprise-iam-scim-core'));
const csproj = path.join(iamDir, 'src', 'IamCore', 'IamCore.csproj');
if (!fs.existsSync(csproj)) {
  console.error(`Set IAM_CORE_DIR or pass --iam-dir=<path/to/enterprise-iam-scim-core> (missing: ${csproj})`);
  process.exit(1);
}

const batch = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'identity-intake-batch.json'), 'utf8'));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'govpass-iam-example-'));
try {
  fs.writeFileSync(path.join(tmpDir, 'Example.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup><ItemGroup><ProjectReference Include="${csproj}" /></ItemGroup></Project>`);
  fs.writeFileSync(path.join(tmpDir, 'Program.cs'), `using System.Text.Json;\nusing IamCore;\nvar smoke = IamQuickstartRunner.RunBaselineSmoke();\nConsole.WriteLine(JsonSerializer.Serialize(new { smoke.ActiveScopedUsers, smoke.PkceVerified, smoke.ReplayRevokedSession, smoke.HardenedPreflightReady }));`);
  const iamOut = JSON.parse(execFileSync('dotnet', ['run', '--project', tmpDir], { encoding: 'utf8', timeout: 60000 }).trim());
  console.log(JSON.stringify({ batchSize: batch.records.length, iamOut, deploymentReady: iamOut.HardenedPreflightReady }, null, 2));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
