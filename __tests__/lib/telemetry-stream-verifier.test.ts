import {
  verifyTelemetryBatch,
  batchReconcileStreams,
  computeAuditChecksum,
  TelemetryReading,
  TariffRateConfig,
} from '../../lib/telemetry-stream-verifier';

describe('TelemetryStreamVerifier', () => {
  const sampleTariff: TariffRateConfig = {
    baseRatePerKwh: 0.35,
    peakRatePerKwh: 0.50,
    peakHoursUtc: [17, 18, 19, 20],
    currency: 'EUR',
  };

  it('processes and aggregates valid continuous telemetry batch into charge detail record', async () => {
    const readings: TelemetryReading[] = [
      {
        sessionId: 'sess-001',
        meterId: 'meter-alpha',
        timestamp: '2026-11-30T10:00:00.000Z',
        meterValueKwh: 100.0,
        voltageV: 230,
        currentA: 16,
      },
      {
        sessionId: 'sess-001',
        meterId: 'meter-alpha',
        timestamp: '2026-11-30T10:15:00.000Z',
        meterValueKwh: 105.5,
        voltageV: 231,
        currentA: 16,
      },
      {
        sessionId: 'sess-001',
        meterId: 'meter-alpha',
        timestamp: '2026-11-30T10:30:00.000Z',
        meterValueKwh: 112.0,
        voltageV: 229,
        currentA: 16,
      },
    ];

    const result = await verifyTelemetryBatch(readings, sampleTariff);

    expect(result.sessionId).toBe('sess-001');
    expect(result.meterId).toBe('meter-alpha');
    expect(result.durationSeconds).toBe(1800);
    expect(result.totalKwh).toBe(12.0);
    expect(result.offPeakKwh).toBe(12.0);
    expect(result.peakKwh).toBe(0);
    expect(result.totalCost).toBe(4.2);
    expect(result.status).toBe('COMPLETED');
    expect(result.anomaliesDetected).toHaveLength(0);
    expect(result.auditChecksum).toBeDefined();
    expect(typeof result.auditChecksum).toBe('string');
  });

  it('handles empty telemetry stream batch gracefully with empty summary', async () => {
    const result = await verifyTelemetryBatch([], sampleTariff);

    expect(result.status).toBe('INVALID');
    expect(result.readingCount).toBe(0);
    expect(result.totalKwh).toBe(0);
    expect(result.durationSeconds).toBe(0);
    expect(result.auditChecksum).toBeDefined();
  });

  it('detects and flags malformed telemetry records with invalid meter readings', async () => {
    const malformedReadings: TelemetryReading[] = [
      {
        sessionId: 'sess-malformed',
        meterId: 'meter-beta',
        timestamp: '2026-11-30T12:00:00.000Z',
        meterValueKwh: -15.0, // Invalid negative consumption
      },
    ];

    await expect(
      verifyTelemetryBatch(malformedReadings, sampleTariff)
    ).rejects.toThrow(/Invalid meter reading value/i);
  });

  it('handles boundary timestamp and zero consumption intervals correctly', async () => {
    const boundaryReadings: TelemetryReading[] = [
      {
        sessionId: 'sess-bound',
        meterId: 'meter-gamma',
        timestamp: '2026-11-30T18:00:00.000Z', // Peak hour
        meterValueKwh: 50.0,
      },
      {
        sessionId: 'sess-bound',
        meterId: 'meter-gamma',
        timestamp: '2026-11-30T18:00:00.000Z', // Identical boundary timestamp
        meterValueKwh: 50.0, // Zero delta
      },
      {
        sessionId: 'sess-bound',
        meterId: 'meter-gamma',
        timestamp: '2026-11-30T18:30:00.000Z',
        meterValueKwh: 55.0, // 5 kWh during peak
      },
    ];

    const result = await verifyTelemetryBatch(boundaryReadings, sampleTariff);

    expect(result.totalKwh).toBe(5.0);
    expect(result.peakKwh).toBe(5.0);
    expect(result.offPeakKwh).toBe(0);
    expect(result.totalCost).toBe(2.5); // 5.0 * 0.50
    expect(result.status).toBe('COMPLETED');
  });

  it('detects critical meter rollback anomaly and marks status invalid', async () => {
    const rollbackReadings: TelemetryReading[] = [
      {
        sessionId: 'sess-anomaly',
        meterId: 'meter-delta',
        timestamp: '2026-11-30T14:00:00.000Z',
        meterValueKwh: 100.0,
      },
      {
        sessionId: 'sess-anomaly',
        meterId: 'meter-delta',
        timestamp: '2026-11-30T14:10:00.000Z',
        meterValueKwh: 90.0, // Tampered / rolled back reading
      },
    ];

    const result = await verifyTelemetryBatch(rollbackReadings, sampleTariff);

    expect(result.status).toBe('INVALID');
    expect(result.anomaliesDetected.some((a) => a.code === 'METER_ROLLBACK')).toBe(true);
    expect(result.anomaliesDetected[0].severity).toBe('CRITICAL');
  });

  it('rejects processing when abort signal times out or is cancelled', async () => {
    const controller = new AbortController();
    controller.abort('timeout exceeded');

    const readings: TelemetryReading[] = [
      {
        sessionId: 'sess-timeout',
        meterId: 'meter-timeout',
        timestamp: '2026-11-30T09:00:00.000Z',
        meterValueKwh: 10.0,
      },
    ];

    await expect(
      verifyTelemetryBatch(readings, sampleTariff, { signal: controller.signal })
    ).rejects.toThrow(/aborted/i);
  });

  it('detects voltage and current limit overflow anomalies', async () => {
    const overloadReadings: TelemetryReading[] = [
      {
        sessionId: 'sess-overload',
        meterId: 'meter-eps',
        timestamp: '2026-11-30T08:00:00.000Z',
        meterValueKwh: 10.0,
        voltageV: 550, // Exceeds 500V limit
        currentA: 150, // Exceeds 125A limit
      },
      {
        sessionId: 'sess-overload',
        meterId: 'meter-eps',
        timestamp: '2026-11-30T08:10:00.000Z',
        meterValueKwh: 12.0,
        voltageV: 230,
        currentA: 16,
      },
    ];

    const result = await verifyTelemetryBatch(overloadReadings, sampleTariff);

    expect(result.status).toBe('FLAGGED');
    expect(result.anomaliesDetected.some((a) => a.code === 'VOLTAGE_OUT_OF_BOUNDS')).toBe(true);
    expect(result.anomaliesDetected.some((a) => a.code === 'CURRENT_OVERLOAD')).toBe(true);
  });

  it('maintains deterministic cryptographic audit hash invariance across identical telemetry sequences', async () => {
    const streamA: TelemetryReading[] = [
      { sessionId: 'sess-hash', meterId: 'm1', timestamp: '2026-11-30T10:00:00.000Z', meterValueKwh: 10 },
      { sessionId: 'sess-hash', meterId: 'm1', timestamp: '2026-11-30T10:10:00.000Z', meterValueKwh: 15 },
    ];
    // Out of order arrival of the same readings
    const streamB: TelemetryReading[] = [
      { sessionId: 'sess-hash', meterId: 'm1', timestamp: '2026-11-30T10:10:00.000Z', meterValueKwh: 15 },
      { sessionId: 'sess-hash', meterId: 'm1', timestamp: '2026-11-30T10:00:00.000Z', meterValueKwh: 10 },
    ];

    const resA = await verifyTelemetryBatch(streamA, sampleTariff);
    const resB = await verifyTelemetryBatch(streamB, sampleTariff);

    expect(resA.auditChecksum).toBe(resB.auditChecksum);
    expect(resA.totalKwh).toBe(resB.totalKwh);
    expect(resA.totalCost).toBe(resB.totalCost);

    const batchSummary = await batchReconcileStreams([streamA, streamB], sampleTariff);
    expect(batchSummary).toHaveLength(2);
    expect(batchSummary[0].auditChecksum).toBe(batchSummary[1].auditChecksum);
  });
});
