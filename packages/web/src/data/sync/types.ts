import type { depot, SyncStoredRoster, RosterRemoteState } from '@depot/core';
import type { PersonalScope } from '../offline-storage';
export type SyncTransferRecord = {
  revision: string | null;
  pending: { operationId: string; body: string } | null;
  blocked: boolean;
};
export type RosterSyncChange =
  { kind: 'upsert'; roster: SyncStoredRoster } | { kind: 'delete'; updatedAt: string | null };
export type RosterSyncRecord = SyncTransferRecord & {
  deletion?: { revision: string; updatedAt: string | null };
  remote?: { etag: string; revision: string };
  conflict?: RosterRemoteState;
  queued: RosterSyncChange | null;
  rejection: 'operation_reused' | null;
  refused?: true;
};
export type RosterTransferSettlement = SyncTransferSettlement | { kind: 'operation_reused' };
export type SyncAvailability = {
  transferGeneration: number;
  remaining: number;
  nextAllowedAt: number;
};
export type RosterSyncProgress = {
  cursor: string | null;
  visitedCursors: string[];
  lastExchangeAt: number | null;
  lastCycle: 'active' | 'incomplete' | 'error' | 'complete' | null;
};
export type SyncTransferAttempt = {
  scope: PersonalScope;
  transferGeneration: number;
  id: string;
  operationId: string;
  body: string;
};
export type SyncTransferSettlement =
  { kind: 'confirmed'; revision: string } | { kind: 'rejected' } | { kind: 'conflict' };
export class SyncTransferError extends Error {
  constructor(public code: 'storage' | 'scope' | 'disabled' | 'limit' | 'conflict' | 'stale_base') {
    super(code);
  }
}
export type SyncReadAuthorization = {
  kind: 'read';
  scope: PersonalScope;
  transferGeneration: number;
};

export type CollectionTransferAttempt = SyncTransferAttempt & { kind: 'collection-write' };
export type CollectionTransferRecord = SyncTransferRecord;
export type CollectionTransferSettlement = SyncTransferSettlement;

export type DisconnectPermit = {
  scope: PersonalScope;
  transitionId: string;
  signal: AbortSignal;
};
export type SyncCycleAuthorization = SyncReadAuthorization & {
  cycleId: string;
  signal: AbortSignal;
};

export type RosterReceptionResult = 'applied' | 'unchanged' | 'conflict' | 'unbased' | 'uncertain';

export type RosterConflictSnapshot = {
  scope: PersonalScope;
  id: string;
  local: depot.StoredRoster | null;
  record: RosterSyncRecord;
};
export type RosterConflictChoice =
  { kind: 'server' } | { kind: 'local' } | { kind: 'both'; copyName: string };
export type RosterConflictResolution =
  | { kind: 'resolved'; copyId: string | null; queued: boolean }
  | { kind: 'stale' | 'clarification_required' | 'anomaly' };
