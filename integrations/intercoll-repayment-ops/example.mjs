import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'batch.json'), 'utf8'));

console.log(
  JSON.stringify(
    {
      accounts: fixture.accounts.length,
      applications: fixture.applications.length,
      freshnessWarnings: fixture.freshnessWarnings.length,
    },
    null,
    2,
  ),
);
