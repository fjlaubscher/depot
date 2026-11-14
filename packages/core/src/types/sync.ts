export type SyncIdentity = { accountId: string };

export type SyncStoredRoster = Omit<import('./depot.js').StoredRoster, 'faction' | 'detachment'>;
export type RosterBackupRequest = {
  schemaVersion: 1;
  kind: 'roster';
  edition: 'wh40k11ed';
  operationId: string;
  expectedRevision: string | null;
  roster: SyncStoredRoster;
};
export type RosterBackupDocument = {
  schemaVersion: 1;
  kind: 'roster';
  edition: 'wh40k11ed';
  revision: string;
  roster: SyncStoredRoster;
};
export type RosterBackupAck = { id: string; operationId: string; revision: string };
export type RosterBackupErrorCode =
  | 'invalid_request'
  | 'unsupported_media_type'
  | 'unauthorized'
  | 'operation_reused'
  | 'revision_conflict'
  | 'too_large'
  | 'unavailable';
