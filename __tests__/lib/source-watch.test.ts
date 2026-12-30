import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkSourceFreshness, resolveTimeZone, type WatchLatestManifest } from '@/lib/source-watch';

const WATCH_SCRIPT = path.resolve(__dirname, '../../scripts/watch.py');

function runWatchScript(lockPath: string, watchDir: string, fixturesDir: string, date: string) {
  const stdout = execFileSync(
    'python3',
    [WATCH_SCRIPT, '--lock', lockPath, '--watch-dir', watchDir, '--fixtures-dir', fixturesDir, '--date', date],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout);
}

describe('Daily source watch (offline fixtures)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'govpass-watch-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('one-line fixture change writes exactly one dated file and updates latest.json', () => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    const watchDir = path.join(tmpDir, 'watch');
    const lockPath = path.join(tmpDir, 'sources.lock.json');
    fs.mkdirSync(fixturesDir, { recursive: true });

    fs.writeFileSync(
      path.join(fixturesDir, 'us-benefits-snap.html'),
      '<html><body><p>SNAP monthly income limit: $2,000</p></body></html>',
    );
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schema_version: 1,
        sources: [
          {
            id: 'us-benefits-snap',
            country: 'US',
            topic: 'SNAP',
            source_url: 'https://www.benefits.gov/benefit/361',
            sha256: '',
            rules_updated_at: '2026-01-01',
          },
        ],
      }),
    );

    // First run seeds baseline snapshot
    const first = runWatchScript(lockPath, watchDir, fixturesDir, '2026-06-01');
    expect(first.changed).toEqual(['us-benefits-snap']);
    expect(first.errors).toEqual([]);

    // Unchanged run writes nothing new
    const unchanged = runWatchScript(lockPath, watchDir, fixturesDir, '2026-06-02');
    expect(unchanged.changed).toEqual([]);
    expect(unchanged.written_files).toEqual([]);
    expect(fs.existsSync(path.join(watchDir, 'US', '2026-06-02.json'))).toBe(false);

    // One-line change writes exactly one dated file
    fs.writeFileSync(
      path.join(fixturesDir, 'us-benefits-snap.html'),
      '<html><body><p>SNAP monthly income limit: $2,150</p></body></html>',
    );
    const updated = runWatchScript(lockPath, watchDir, fixturesDir, '2026-06-03');
    expect(updated.changed).toEqual(['us-benefits-snap']);
    expect(updated.written_files).toHaveLength(1);

    const dated = JSON.parse(fs.readFileSync(path.join(watchDir, 'US', '2026-06-03.json'), 'utf8'));
    expect(dated.changes).toHaveLength(1);
    expect(dated.changes[0].old_hash).not.toBe(dated.changes[0].new_hash);
    expect(dated.changes[0].changed_lines.join('\n')).toContain('2,150');
  });

  test('unreachable source fixture exits 0 and logs error without turning watch red', () => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    const watchDir = path.join(tmpDir, 'watch');
    const lockPath = path.join(tmpDir, 'sources.lock.json');
    fs.mkdirSync(fixturesDir, { recursive: true });
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schema_version: 1,
        sources: [
          {
            id: 'missing-source',
            country: 'US',
            topic: 'Missing',
            source_url: 'https://www.benefits.gov/missing',
            sha256: '',
            rules_updated_at: '2026-01-01',
          },
        ],
      }),
    );

    const result = runWatchScript(lockPath, watchDir, fixturesDir, '2026-06-04');
    expect(result.checked).toBe(1);
    expect(result.changed).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('missing-source');
  });
});

describe('checkSourceFreshness', () => {
  const sampleManifest: WatchLatestManifest = {
    schema_version: 1,
    countries: {
      US: {
        latest_change_at: '2026-06-15T00:00:00Z',
        sources: {
          'us-benefits-snap': {
            topic: 'SNAP',
            url: 'https://www.benefits.gov/benefit/361',
            hash: 'abc123',
            changed_at: '2026-06-15T00:00:00Z',
          },
        },
      },
    },
  };

  test('warns when bundled rules are older than latest source change', () => {
    const res = checkSourceFreshness({
      country: 'US',
      timeZone: 'Asia/Singapore',
      rulesUpdatedAt: '2026-01-01',
      manifest: sampleManifest,
    });
    expect(res.stale).toBe(true);
    expect(res.changedSourceIds).toEqual(['us-benefits-snap']);
    expect(res.warning).toContain('Asia/Singapore');
    expect(res.warning).toContain('us-benefits-snap');
  });

  test('returns no warning when rules are current or manifest is missing', () => {
    const current = checkSourceFreshness({
      country: 'US',
      rulesUpdatedAt: '2026-06-20',
      manifest: sampleManifest,
    });
    expect(current.stale).toBe(false);
    expect(current.warning).toBeNull();

    const missing = checkSourceFreshness({
      country: 'SG',
      rulesUpdatedAt: '2026-01-01',
      manifest: sampleManifest,
    });
    expect(missing.stale).toBe(false);
    expect(missing.warning).toBeNull();
  });

  test('resolveTimeZone defaults to system time zone and honors explicit override', () => {
    expect(resolveTimeZone('Asia/Singapore')).toBe('Asia/Singapore');
    expect(resolveTimeZone('')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  });
});
