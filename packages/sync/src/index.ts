import { handleCollectionBackup } from './collection-backup.js';
import { handleCollectionRead } from './collection-read.js';
import { handleRosterRead } from './roster-read.js';
import { handleRosterBackup, reply } from './roster-backup.js';
import type { S3Store } from './s3.js';
export { createS3Store } from './s3.js';
export type { S3Config, S3Store } from './s3.js';
import { createIdentityVerifier } from './auth.js';
import type { SyncConfig } from './auth.js';
export type { SyncConfig } from './auth.js';

export function createSyncHandler(config: SyncConfig, store?: S3Store) {
  const verify = createIdentityVerifier(config);
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    const collection =
      path === '/api/sync/collections' || path.startsWith('/api/sync/collections/');
    const base = collection ? '/api/sync/collections' : '/api/sync/rosters';
    const rosterPath = path.startsWith(base + '/');
    const id = rosterPath ? path.slice(base.length + 1) : null;
    const listPath = path === base;
    if (path !== '/api/sync/me' && !rosterPath && !listPath)
      return reply({ error: 'not_found' }, 404);
    const method = rosterPath ? 'GET, PUT' : 'GET';
    if (!method.split(', ').includes(request.method))
      return reply({ error: 'method_not_allowed' }, 405, { Allow: method });
    const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
    try {
      const identity = token ? await verify(token) : null;
      if (!identity) return reply({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
      if (!rosterPath && !listPath) return reply(identity, 200);
      if (rosterPath && (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)))
        return reply({ error: 'invalid_request' }, 400);
      return store
        ? request.method === 'GET'
          ? (collection ? handleCollectionRead : handleRosterRead)(request, identity, id, store)
          : (collection ? handleCollectionBackup : handleRosterBackup)(
              request,
              identity,
              id!,
              store
            )
        : reply({ error: 'unavailable' }, 503);
    } catch {
      return reply({ error: 'unavailable' }, 503);
    }
  };
}
