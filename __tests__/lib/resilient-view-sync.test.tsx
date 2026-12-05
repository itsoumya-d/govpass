import React from 'react';
import { Text } from 'react-native';
import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen } from '@testing-library/react-native';
import AsyncRecoveryView from '@/components/AsyncRecoveryView';
import { IdempotentRecoveryQueue, ResilientSyncError, fetchWithRecoveryState } from '@/lib/resilient-view-sync';

interface FeedItem { id: string; label: string }

function parseItem(raw: unknown): FeedItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { id, label } = raw as { id?: unknown; label?: unknown };
  return typeof id === 'string' && id.trim() && typeof label === 'string' && label.trim() ? { id, label } : null;
}

describe('Resilient async view states and offline recovery', () => {
  it('normal: resolves validated payload into ready state', async () => {
    const state = await fetchWithRecoveryState({
      key: 'wardrobe-feed',
      fetcher: async () => [{ id: 'item-1', label: 'Canvas Jacket' }],
      validateItem: parseItem,
      isOnline: async () => true,
    });
    expect(state).toMatchObject({ phase: 'ready', attempts: 1, data: [{ id: 'item-1', label: 'Canvas Jacket' }] });
  });

  it('empty: transitions empty array payload to explicit empty recovery state', async () => {
    const state = await fetchWithRecoveryState({
      key: 'saved-items',
      fetcher: async () => [],
      validateItem: parseItem,
      isOnline: async () => true,
      emptyMessage: 'Add your first item to begin.',
    });
    expect(state).toEqual({ phase: 'empty', data: [], stale: false, queuedCount: 0, message: 'Add your first item to begin.' });
  });

  it('malformed: rejects non-array or corrupt items and preserves prior cached items', async () => {
    const prev: FeedItem[] = [{ id: 'cached-1', label: 'Cached Entry' }];
    await expect(fetchWithRecoveryState({ key: '  ', fetcher: async () => [], validateItem: parseItem, isOnline: async () => true })).rejects.toThrow(ResilientSyncError);
    const state = await fetchWithRecoveryState({
      key: 'saved-items',
      fetcher: async () => [{ id: '', label: 42 }],
      validateItem: parseItem,
      isOnline: async () => true,
      previousData: prev,
    });
    expect(state.phase).toBe('error');
    if (state.phase === 'error') {
      expect(state.error.code).toBe('MALFORMED_PAYLOAD');
      expect(state.error.retryable).toBe(false);
      expect(state.data).toEqual(prev);
    }
  });

  it('boundary: deduplicates idempotency keys offline and drains cleanly on reconnect', async () => {
    const queue = new IdempotentRecoveryQueue<{ action: string }>();
    expect(queue.enqueue('op-1', { action: 'pin' })).toBe(true);
    expect(queue.enqueue('op-1', { action: 'pin' })).toBe(false);
    expect(await queue.flush(async () => undefined, async () => false)).toEqual({ synced: 0, deferred: 1, deadLettered: 0 });
    const delivered: string[] = [];
    expect(await queue.flush(async (op) => { delivered.push(op.idempotencyKey); }, async () => true)).toEqual({ synced: 1, deferred: 0, deadLettered: 0 });
    expect(delivered).toEqual(['op-1']);
    expect(queue.enqueue('op-1', { action: 'pin' })).toBe(false);
  });

  it('failure: recovers from transient backend 503 after retry budget and renders recovery UI', async () => {
    let calls = 0;
    const recovered = await fetchWithRecoveryState({
      key: 'sync-profile',
      fetcher: async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
        return [{ id: 'p-1', label: 'Synced Record' }];
      },
      validateItem: parseItem,
      isOnline: async () => true,
      maxRetries: 2,
    });
    expect(recovered.phase).toBe('ready');
    expect(calls).toBe(3);

    const onRetry = jest.fn();
    render(
      <AsyncRecoveryView
        state={{ phase: 'offline', data: [], stale: false, queuedCount: 2, reason: 'No internet connection', retryable: true }}
        onRetry={onRetry}
        renderReady={(items) => <Text>{items.length}</Text>}
      />,
    );
    fireEvent.press(screen.getByText('Retry Sync'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('invariant: conserves every unique mutation and recovers 200/200 flaky requests vs 120/200 unqueued', async () => {
    const queue = new IdempotentRecoveryQueue<{ n: number }>();
    const total = 200;
    let baselineSucceeded = 0;
    for (let i = 0; i < total; i += 1) {
      const transient = i % 5 < 2; // 40% injected transient 503/offline fault
      if (!transient) baselineSucceeded += 1;
      queue.enqueue(`req-${i}`, { n: i });
    }
    let round = 0;
    const committed: string[] = [];
    await queue.flush(async (item) => {
      if (round === 0 && item.payload.n % 5 < 2) throw Object.assign(new Error('timeout'), { status: 503 });
      committed.push(item.idempotencyKey);
    }, async () => true, 3);
    round = 1;
    await queue.flush(async (item) => { committed.push(item.idempotencyKey); }, async () => true, 3);
    const snap = queue.snapshot();
    expect(baselineSucceeded).toBe(120);
    expect(snap.syncedKeys.length).toBe(200);
    expect(snap.pending.length + snap.syncedKeys.length + snap.deadLetter.length).toBe(total);
    expect(new Set(committed).size).toBe(total);
  });
});
