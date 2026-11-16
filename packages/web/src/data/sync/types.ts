import type { PersonalScope } from '../offline-storage';
export type ManualBackupRecord = {
  revision: string | null;
  pending: { operationId: string; body: string } | null;
  blocked: boolean;
};
export type SyncAvailability = {
  transferGeneration: number;
  remaining: number;
  nextAllowedAt: number;
};
export type ManualBackupAttempt = {
  scope: PersonalScope;
  transferGeneration: number;
  id: string;
  operationId: string;
  body: string;
};
export type ManualBackupSettlement =
  { kind: 'confirmed'; revision: string } | { kind: 'rejected' } | { kind: 'conflict' };
export class ManualBackupError extends Error {
  constructor(public code: 'storage' | 'scope' | 'disabled' | 'limit' | 'conflict' | 'stale_base') {
    super(code);
  }
}
export type SyncReadAuthorization = {
  kind: 'read';
  scope: PersonalScope;
  transferGeneration: number;
};

export type CollectionTransferAttempt = ManualBackupAttempt & { kind: 'collection-write' };
export type CollectionTransferRecord = ManualBackupRecord;
export type CollectionTransferSettlement = ManualBackupSettlement;
