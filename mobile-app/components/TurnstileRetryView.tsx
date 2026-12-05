import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

interface TurnstileRetryViewProps {
  onRetry: () => void;
}

export default function TurnstileRetryView({ onRetry }: TurnstileRetryViewProps) {
  return (
    <View style={styles.errorRow}>
      <Text style={styles.errorText}>Bot check failed to load.</Text>
      <Pressable accessibilityRole="button" onPress={onRetry} style={styles.retryButton}>
        <Text style={styles.retryText}>Retry</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  errorText: { color: '#f87171', fontSize: 12, textAlign: 'center', marginTop: 4 },
  errorRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10 },
  retryButton: { paddingHorizontal: 10, paddingVertical: 4 },
  retryText: { color: '#78dce8', fontSize: 12, fontWeight: '600' },
});
