import React from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { AsyncViewState } from '@/lib/resilient-view-sync';

export interface AsyncRecoveryViewProps<T> {
  state: AsyncViewState<T>;
  onRetry: () => void;
  emptyTitle?: string;
  renderReady: (items: T[], stale: boolean) => React.ReactNode;
}

export default function AsyncRecoveryView<T>({ state, onRetry, emptyTitle = 'Nothing here yet', renderReady }: AsyncRecoveryViewProps<T>) {
  if (state.phase === 'loading') {
    return (
      <View style={s.box} accessibilityRole="progressbar" accessibilityLabel="Loading">
        <ActivityIndicator size="small" color="#2563EB" />
        <Text style={s.title}>Syncing latest state...</Text>
        {state.stale ? renderReady(state.data, true) : null}
      </View>
    );
  }
  if (state.phase === 'empty') {
    return (
      <View style={s.box}>
        <Text style={s.title}>{emptyTitle}</Text>
        <Text style={s.body}>{state.message}</Text>
        <TouchableOpacity style={s.btn} onPress={onRetry} accessibilityRole="button"><Text style={s.btnText}>Refresh</Text></TouchableOpacity>
      </View>
    );
  }
  if (state.phase === 'offline') {
    return (
      <View style={s.box} accessibilityRole="alert">
        <Text style={s.title}>Offline mode</Text>
        <Text style={s.body}>{state.reason}. {state.queuedCount} queued update(s) ready to sync.</Text>
        <TouchableOpacity style={s.btn} onPress={onRetry} accessibilityRole="button"><Text style={s.btnText}>Retry Sync</Text></TouchableOpacity>
        {state.stale ? renderReady(state.data, true) : null}
      </View>
    );
  }
  if (state.phase === 'error') {
    return (
      <View style={s.box} accessibilityRole="alert">
        <Text style={s.title}>Unable to load data</Text>
        <Text style={s.body}>{state.error.message}</Text>
        {state.error.retryable ? (
          <TouchableOpacity style={s.btn} onPress={onRetry} accessibilityRole="button"><Text style={s.btnText}>Try Again</Text></TouchableOpacity>
        ) : null}
      </View>
    );
  }
  return <>{renderReady(state.data, false)}</>;
}

const s = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center', padding: 20, gap: 8 },
  title: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  body: { fontSize: 13, color: '#475569', textAlign: 'center' },
  btn: { backgroundColor: '#1D4ED8', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 8 },
  btnText: { color: '#FFFFFF', fontWeight: '600', fontSize: 14 },
});
