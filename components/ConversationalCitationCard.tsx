import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ScoredChunk } from '@/lib/rag-hybrid-retriever';

export interface ConversationalCitationCardProps {
  answer: string;
  citations: ScoredChunk[];
  onSelectCitation?: (chunk: ScoredChunk) => void;
  error?: string;
  onRetry?: () => void;
}

export default function ConversationalCitationCard({
  answer,
  citations,
  onSelectCitation,
  error,
  onRetry,
}: ConversationalCitationCardProps) {
  if (error) {
    return (
      <View style={styles.card}>
        <Text style={styles.errorText}>{error}</Text>
        {onRetry ? (
          <Pressable accessibilityRole="button" onPress={onRetry} style={styles.retryBtn}>
            <Text style={styles.retryLabel}>Retry Retrieval</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <Text style={styles.answer}>{answer}</Text>
      {citations.length === 0 ? (
        <Text style={styles.emptyNotice}>No grounded source citations met confidence threshold.</Text>
      ) : (
        <View style={styles.chips}>
          {citations.map((item) => (
            <Pressable
              key={item.chunkId}
              accessibilityRole="button"
              onPress={() => onSelectCitation?.(item)}
              style={styles.chip}
            >
              <Text style={styles.chipText}>{`[${item.chunkId}] (${item.combinedScore.toFixed(2)})`}</Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderColor: '#E2E8F0', borderRadius: 12, padding: 14, backgroundColor: '#FFFFFF' },
  answer: { fontSize: 15, color: '#0F172A', lineHeight: 22 },
  emptyNotice: { marginTop: 8, fontSize: 13, color: '#B45309' },
  errorText: { fontSize: 14, color: '#B91C1C', fontWeight: '600' },
  retryBtn: { marginTop: 10, paddingVertical: 6, paddingHorizontal: 12, borderRadius: 8, backgroundColor: '#1D4ED8', alignSelf: 'flex-start' },
  retryLabel: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  chip: { paddingVertical: 4, paddingHorizontal: 10, borderRadius: 999, backgroundColor: '#EFF6FF', borderWidth: 1, borderColor: '#BFDBFE' },
  chipText: { fontSize: 12, color: '#1E40AF', fontWeight: '600' },
});
