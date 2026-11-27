import type { CollectionRemoteState, CollectionListPage } from '@depot/core';
import {
  parseCollectionRemoteState,
  parseCollectionListPage,
  parseSyncEtag
} from '@depot/core/utils/sync';
import type { PrivateSyncSession } from '@/auth/keycloak';

export class CollectionReadError extends Error {
  constructor(
    public code:
      | 'invalid_response'
      | 'unsupported_schema'
      | 'incompatible_edition'
      | 'invalid_remote_document'
      | 'unavailable'
  ) {
    super(code);
  }
}
async function read(response: Response, session: PrivateSyncSession): Promise<unknown> {
  const invalid = () => new CollectionReadError('invalid_response');
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  session.signal.addEventListener('abort', cancel, { once: true });
  let value: unknown;
  try {
    let size = 0,
      body = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    while (true) {
      session.signal.throwIfAborted();
      const chunk = await reader.read();
      session.signal.throwIfAborted();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 262144) {
        await reader.cancel();
        throw invalid();
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    value = JSON.parse(body + decoder.decode());
  } catch {
    session.signal.throwIfAborted();
    throw invalid();
  } finally {
    session.signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  if (response.status === 200) return value;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !('error' in value)
  )
    throw invalid();
  if (response.status === 401 && value.error === 'unauthorized') session.requireConnection();
  if (response.status === 404 && value.error === 'not_found') return value;
  if (
    (response.status === 409 &&
      (value.error === 'unsupported_schema' || value.error === 'incompatible_edition')) ||
    (response.status === 422 && value.error === 'invalid_remote_document') ||
    (response.status === 503 && value.error === 'unavailable')
  )
    throw new CollectionReadError(value.error);
  throw invalid();
}
export async function readCollectionPage(
  session: PrivateSyncSession,
  cursor: string | null
): Promise<CollectionListPage> {
  const response = await session.listCollections(cursor);
  const value = await read(response, session);
  try {
    if (response.status !== 200) throw Error();
    const page = parseCollectionListPage(value);
    if (cursor !== null && page.nextCursor === cursor) throw Error();
    return page;
  } catch {
    throw new CollectionReadError('invalid_response');
  }
}
export async function readRemoteCollection(
  session: PrivateSyncSession,
  id: string
): Promise<
  { status: 'found'; document: CollectionRemoteState; etag?: string } | { status: 'missing' }
> {
  const response = await session.getCollection(id);
  const value = await read(response, session);
  if (response.status === 404) return { status: 'missing' };
  if (
    value &&
    typeof value === 'object' &&
    'kind' in value &&
    value.kind === 'collection' &&
    'schemaVersion' in value &&
    'edition' in value
  ) {
    if (value.schemaVersion !== 1) throw new CollectionReadError('unsupported_schema');
    if (value.edition !== 'wh40k11ed') throw new CollectionReadError('incompatible_edition');
  }
  try {
    const document = parseCollectionRemoteState(value);
    if (('collection' in document ? document.collection.id : document.id) !== id) throw Error();
    const etag = response.headers.get('ETag');
    return { status: 'found', document, ...(etag === null ? {} : { etag: parseSyncEtag(etag) }) };
  } catch {
    throw new CollectionReadError('invalid_response');
  }
}
