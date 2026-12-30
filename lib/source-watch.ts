/**
 * Runtime freshness check comparing local rule update dates against `watch/latest.json`.
 * Never auto-edits rules; emits a structured warning for human review when rules lag.
 */

export interface WatchSourceRecord {
  topic: string;
  url: string;
  hash: string;
  changed_at: string;
}

export interface WatchCountryState {
  latest_change_at: string;
  sources: Record<string, WatchSourceRecord>;
}

export interface WatchLatestManifest {
  schema_version: number;
  countries: Record<string, WatchCountryState>;
}

export interface FreshnessInput {
  /** Country code configured in app settings (default: "US"). */
  country?: string;
  /** IANA time zone from app settings (default: system time zone). */
  timeZone?: string;
  /** ISO date string (YYYY-MM-DD or full ISO timestamp) when bundled rules were last updated. */
  rulesUpdatedAt: string;
  /** Parsed `watch/latest.json` manifest (null/undefined if unavailable). */
  manifest?: WatchLatestManifest | null;
}

export interface FreshnessResult {
  country: string;
  timeZone: string;
  stale: boolean;
  latestChangeAt: string | null;
  latestChangeLocal: string | null;
  changedSourceIds: string[];
  warning: string | null;
}

/** Resolve explicit IANA time zone or fall back to the runtime system time zone. */
export function resolveTimeZone(timeZone?: string): string {
  const candidate = timeZone?.trim();
  if (candidate) {
    return candidate;
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function formatInTimeZone(isoDate: string, timeZone: string): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) {
    return isoDate;
  }
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(0, 10);
  }
}

function toTimestamp(value: string): number | null {
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? `${value.trim()}T00:00:00Z` : value;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Compare bundled rule freshness against the latest official-source watch snapshot
 * for the configured country and format any warning in the configured time zone.
 */
export function checkSourceFreshness(input: FreshnessInput): FreshnessResult {
  const country = (input.country?.trim() || 'US').toUpperCase();
  const timeZone = resolveTimeZone(input.timeZone);
  const manifest = input.manifest;

  const countryState = manifest?.countries?.[country];
  if (!countryState || !countryState.latest_change_at) {
    return {
      country,
      timeZone,
      stale: false,
      latestChangeAt: null,
      latestChangeLocal: null,
      changedSourceIds: [],
      warning: null,
    };
  }

  const rulesMs = toTimestamp(input.rulesUpdatedAt);
  const changeMs = toTimestamp(countryState.latest_change_at);
  if (rulesMs === null || changeMs === null || rulesMs >= changeMs) {
    return {
      country,
      timeZone,
      stale: false,
      latestChangeAt: countryState.latest_change_at,
      latestChangeLocal: formatInTimeZone(countryState.latest_change_at, timeZone),
      changedSourceIds: [],
      warning: null,
    };
  }

  const changedSourceIds = Object.entries(countryState.sources || {})
    .filter(([, meta]) => {
      const ts = toTimestamp(meta.changed_at);
      return ts !== null && ts > rulesMs;
    })
    .map(([id]) => id)
    .sort();

  const localDate = formatInTimeZone(countryState.latest_change_at, timeZone);
  const listText = changedSourceIds.length > 0 ? changedSourceIds.join(', ') : country;
  return {
    country,
    timeZone,
    stale: true,
    latestChangeAt: countryState.latest_change_at,
    latestChangeLocal: localDate,
    changedSourceIds,
    warning: `Rules for ${country} predate official source changes on ${localDate} (${timeZone}): ${listText}. Human review required.`,
  };
}
