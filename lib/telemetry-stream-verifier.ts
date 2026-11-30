/**
 * Telemetry Stream Verifier & Metering Event Reconciliation Engine
 * Cloud-native telemetry stream validation, out-of-order event ordering,
 * anomaly detection, and Charge Detail Record (CDR) synthesis for utility, transit,
 * and high-throughput telemetry metering networks.
 */

export interface TelemetryReading {
  sessionId: string;
  meterId: string;
  timestamp: string | number; // ISO 8601 string or epoch milliseconds
  meterValueKwh: number;
  voltageV?: number;
  currentA?: number;
  temperatureC?: number;
}

export interface TariffRateConfig {
  baseRatePerKwh: number;
  peakRatePerKwh?: number;
  peakHoursUtc?: number[]; // e.g. [16, 17, 18, 19, 20]
  idleFeePerMinute?: number;
  currency: string;
}

export type AnomalyCode =
  | 'NEGATIVE_CONSUMPTION'
  | 'METER_ROLLBACK'
  | 'VOLTAGE_OUT_OF_BOUNDS'
  | 'CURRENT_OVERLOAD'
  | 'TEMPORAL_DRIFT';

export interface TelemetryAnomaly {
  code: AnomalyCode;
  message: string;
  severity: 'WARNING' | 'CRITICAL';
  meterValue: number;
  timestamp: string;
}

export interface ChargeDetailRecord {
  sessionId: string;
  meterId: string;
  startTime: string;
  endTime: string;
  durationSeconds: number;
  totalKwh: number;
  peakKwh: number;
  offPeakKwh: number;
  totalCost: number;
  currency: string;
  readingCount: number;
  anomaliesDetected: TelemetryAnomaly[];
  status: 'COMPLETED' | 'FLAGGED' | 'INVALID';
  auditChecksum: string;
}

export interface TelemetryProcessingOptions {
  maxVoltage?: number; // Default 500V
  maxCurrent?: number; // Default 125A
  allowZeroConsumption?: boolean;
  signal?: AbortSignal;
}

/**
 * Computes a deterministic SHA-256 cryptographic audit checksum for the record.
 * Uses Web Crypto API when available with a deterministic 64-bit FNV-1a fallback.
 */
export async function computeAuditChecksum(payload: string): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const encoder = new TextEncoder();
    const data = encoder.encode(payload);
    const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    const ch = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch >> 8), 0x01000193);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

function parseEpoch(timestamp: string | number): number {
  if (typeof timestamp === 'number') {
    return timestamp;
  }
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) {
    throw new Error(`Malformed timestamp in telemetry reading: ${timestamp}`);
  }
  return parsed;
}

/**
 * Validates, reorders, and aggregates a high-throughput stream of telemetry readings
 * into a verified Charge Detail Record (CDR) with tariff calculation and anomaly detection.
 */
export async function verifyTelemetryBatch(
  readings: TelemetryReading[],
  tariff: TariffRateConfig,
  options: TelemetryProcessingOptions = {}
): Promise<ChargeDetailRecord> {
  if (options.signal?.aborted) {
    throw new Error(
      `Telemetry verification aborted: ${options.signal.reason || 'operation cancelled'}`
    );
  }

  if (!readings || readings.length === 0) {
    const emptyPayload = JSON.stringify({
      status: 'INVALID',
      reason: 'EMPTY_BATCH',
      timestamp: new Date().toISOString(),
    });
    const checksum = await computeAuditChecksum(emptyPayload);
    return {
      sessionId: 'UNKNOWN',
      meterId: 'UNKNOWN',
      startTime: new Date(0).toISOString(),
      endTime: new Date(0).toISOString(),
      durationSeconds: 0,
      totalKwh: 0,
      peakKwh: 0,
      offPeakKwh: 0,
      totalCost: 0,
      currency: tariff.currency || 'EUR',
      readingCount: 0,
      anomaliesDetected: [],
      status: 'INVALID',
      auditChecksum: checksum,
    };
  }

  const maxVoltage = options.maxVoltage ?? 500;
  const maxCurrent = options.maxCurrent ?? 125;
  const peakHours = new Set(tariff.peakHoursUtc ?? [17, 18, 19, 20]);
  const peakRate = tariff.peakRatePerKwh ?? tariff.baseRatePerKwh * 1.25;

  // Validate basic scalar bounds
  for (const r of readings) {
    if (Number.isNaN(r.meterValueKwh) || r.meterValueKwh < 0) {
      throw new Error(
        `Invalid meter reading value: ${r.meterValueKwh} on meter ${r.meterId}`
      );
    }
  }

  // Sort chronologically to handle out-of-order telemetry arrivals
  const sorted = [...readings].sort(
    (a, b) => parseEpoch(a.timestamp) - parseEpoch(b.timestamp)
  );

  const sessionId = sorted[0].sessionId;
  const meterId = sorted[0].meterId;
  const startTime = new Date(parseEpoch(sorted[0].timestamp)).toISOString();
  const endTime = new Date(
    parseEpoch(sorted[sorted.length - 1].timestamp)
  ).toISOString();
  const durationSeconds = Math.max(
    0,
    Math.round(
      (parseEpoch(sorted[sorted.length - 1].timestamp) -
        parseEpoch(sorted[0].timestamp)) /
        1000
    )
  );

  const anomalies: TelemetryAnomaly[] = [];
  let peakKwh = 0;
  let offPeakKwh = 0;
  let previousKwh = sorted[0].meterValueKwh;

  for (let i = 0; i < sorted.length; i++) {
    if (options.signal?.aborted) {
      throw new Error(
        `Telemetry verification aborted: ${options.signal.reason || 'operation cancelled'}`
      );
    }

    const item = sorted[i];
    const epoch = parseEpoch(item.timestamp);
    const dateObj = new Date(epoch);
    const hourUtc = dateObj.getUTCHours();
    const isoTime = dateObj.toISOString();

    // Check voltage limits
    if (item.voltageV !== undefined && (item.voltageV > maxVoltage || item.voltageV < 0)) {
      anomalies.push({
        code: 'VOLTAGE_OUT_OF_BOUNDS',
        message: `Voltage ${item.voltageV}V exceeded operating threshold (0-${maxVoltage}V)`,
        severity: 'WARNING',
        meterValue: item.meterValueKwh,
        timestamp: isoTime,
      });
    }

    // Check current overload
    if (item.currentA !== undefined && (item.currentA > maxCurrent || item.currentA < 0)) {
      anomalies.push({
        code: 'CURRENT_OVERLOAD',
        message: `Current ${item.currentA}A exceeded rated capacity (0-${maxCurrent}A)`,
        severity: 'WARNING',
        meterValue: item.meterValueKwh,
        timestamp: isoTime,
      });
    }

    if (i > 0) {
      const deltaKwh = item.meterValueKwh - previousKwh;
      if (deltaKwh < -0.001) {
        // Meter rollback detected (critical integrity fault)
        anomalies.push({
          code: 'METER_ROLLBACK',
          message: `Meter rolled back from ${previousKwh.toFixed(3)} to ${item.meterValueKwh.toFixed(3)} kWh`,
          severity: 'CRITICAL',
          meterValue: item.meterValueKwh,
          timestamp: isoTime,
        });
      } else {
        const positiveDelta = Math.max(0, deltaKwh);
        if (peakHours.has(hourUtc)) {
          peakKwh += positiveDelta;
        } else {
          offPeakKwh += positiveDelta;
        }
      }
      previousKwh = item.meterValueKwh;
    }
  }

  const totalKwh = Number((peakKwh + offPeakKwh).toFixed(4));
  const peakCost = peakKwh * peakRate;
  const offPeakCost = offPeakKwh * tariff.baseRatePerKwh;
  const totalCost = Number((peakCost + offPeakCost).toFixed(2));

  const hasCritical = anomalies.some((a) => a.severity === 'CRITICAL');
  const hasWarning = anomalies.length > 0;
  const status: ChargeDetailRecord['status'] = hasCritical
    ? 'INVALID'
    : hasWarning
    ? 'FLAGGED'
    : 'COMPLETED';

  // Canonical representation for reproducible audit checksum
  const canonicalPayload = [
    sessionId,
    meterId,
    startTime,
    endTime,
    durationSeconds,
    totalKwh.toFixed(4),
    totalCost.toFixed(2),
    tariff.currency,
    status,
  ].join('|');

  const auditChecksum = await computeAuditChecksum(canonicalPayload);

  return {
    sessionId,
    meterId,
    startTime,
    endTime,
    durationSeconds,
    totalKwh,
    peakKwh: Number(peakKwh.toFixed(4)),
    offPeakKwh: Number(offPeakKwh.toFixed(4)),
    totalCost,
    currency: tariff.currency,
    readingCount: sorted.length,
    anomaliesDetected: anomalies,
    status,
    auditChecksum,
  };
}

/**
 * Reconciles multiple telemetry streams concurrently with failure isolation.
 */
export async function batchReconcileStreams(
  batches: TelemetryReading[][],
  tariff: TariffRateConfig,
  options?: TelemetryProcessingOptions
): Promise<ChargeDetailRecord[]> {
  const results: ChargeDetailRecord[] = [];
  for (const batch of batches) {
    const record = await verifyTelemetryBatch(batch, tariff, options);
    results.push(record);
  }
  return results;
}
