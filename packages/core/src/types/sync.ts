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
export type RosterDeletionRequest = {
  schemaVersion: 1;
  kind: 'roster';
  edition: 'wh40k11ed';
  operationId: string;
  expectedRevision: string | null;
  id: string;
  deleted: true;
  updatedAt: string | null;
};
export type RosterDeletionDocument = Omit<
  RosterDeletionRequest,
  'operationId' | 'expectedRevision'
> & {
  revision: string;
};
export type RosterWriteRequest = RosterBackupRequest | RosterDeletionRequest;
export type RosterRemoteState = RosterBackupDocument | RosterDeletionDocument;
export type RosterBackupErrorCode =
  | 'invalid_request'
  | 'unsupported_media_type'
  | 'unauthorized'
  | 'operation_reused'
  | 'revision_conflict'
  | 'too_large'
  | 'unavailable';
export type RosterListPage = {
  ids: string[];
  nextCursor: string | null;
  etags?: Record<string, string>;
};
export type RosterReadErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'not_found'
  | 'unsupported_schema'
  | 'incompatible_edition'
  | 'invalid_remote_document'
  | 'unavailable';

export type SyncStoredCollection = Omit<import('./depot.js').StoredCollection, 'faction'>;
export type CollectionBackupRequest = {
  schemaVersion: 1;
  kind: 'collection';
  edition: 'wh40k11ed';
  operationId: string;
  expectedRevision: string | null;
  collection: SyncStoredCollection;
};
export type CollectionBackupDocument = {
  schemaVersion: 1;
  kind: 'collection';
  edition: 'wh40k11ed';
  revision: string;
  collection: SyncStoredCollection;
};
export type CollectionDeletionRequest = Omit<RosterDeletionRequest, 'kind'> & {
  kind: 'collection';
};
export type CollectionDeletionDocument = Omit<RosterDeletionDocument, 'kind'> & {
  kind: 'collection';
};
export type CollectionWriteRequest = CollectionBackupRequest | CollectionDeletionRequest;
export type CollectionRemoteState = CollectionBackupDocument | CollectionDeletionDocument;
export type CollectionBackupAck = { id: string; operationId: string; revision: string };
export type CollectionBackupErrorCode =
  | 'invalid_request'
  | 'unsupported_media_type'
  | 'unauthorized'
  | 'operation_reused'
  | 'revision_conflict'
  | 'too_large'
  | 'unavailable';
export type CollectionListPage = RosterListPage;
export type CollectionReadErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'not_found'
  | 'unsupported_schema'
  | 'incompatible_edition'
  | 'invalid_remote_document'
  | 'unavailable';
