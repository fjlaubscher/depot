import { useSyncExternalStore } from 'react';
import { getRosterSyncSnapshot, subscribeRosterSync } from '@/data/sync/roster-sync-engine';

export function useRosterSync() {
  return useSyncExternalStore(subscribeRosterSync, getRosterSyncSnapshot);
}
