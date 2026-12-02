import type { SyncIdentity } from '@depot/core';
import {
  parseCollectionRemoteState,
  parseCollectionListPage,
  parseSyncEtag
} from '@depot/core/utils/sync';
import { reply } from './roster-backup.js';
import type { S3Store } from './s3.js';

export async function handleCollectionRead(
  request: Request,
  identity: SyncIdentity,
  id: string | null,
  store: S3Store
): Promise<Response> {
  const error = (error: string, status: number) => reply({ error }, status);
  const params = new URL(request.url).searchParams;
  const cursor = params.get('cursor');
  try {
    if (
      [...params.keys()].some((key) => key !== 'cursor' || id !== null) ||
      params.getAll('cursor').length > 1
    )
      throw Error();
    parseCollectionListPage({ ids: id === null ? [] : [id], nextCursor: cursor });
  } catch {
    return error('invalid_request', 400);
  }
  const prefix = `accounts/${identity.accountId}/collections/`;
  let body: string;
  let etag: string;
  try {
    if (id === null) {
      const page = await store.list(prefix, cursor ?? undefined, request.signal);
      const ids = page.keys.map((key) => {
        if (!key.startsWith(prefix) || !key.endsWith('.json')) throw Error();
        return key.slice(prefix.length, -5);
      });
      const result = parseCollectionListPage({
        ids,
        nextCursor: page.nextCursor,
        ...(page.etags
          ? {
              etags: Object.fromEntries(
                page.keys.flatMap((key, i) =>
                  Object.hasOwn(page.etags!, key) ? [[ids[i], page.etags![key]]] : []
                )
              )
            }
          : {})
      });
      if (cursor !== null && cursor === result.nextCursor) throw Error();
      return reply(result, 200);
    }
    const object = await store.get(`${prefix}${id}.json`, request.signal);
    if (!object) return error('not_found', 404);
    body = object.body;
    etag = parseSyncEtag(object.etag);
    if (new TextEncoder().encode(body).byteLength > 262144) throw Error();
  } catch {
    return error('unavailable', 503);
  }
  try {
    const value: unknown = JSON.parse(body);
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      'schemaVersion' in value &&
      'edition' in value &&
      'kind' in value &&
      value.kind === 'collection'
    ) {
      if (value.schemaVersion !== 1) return error('unsupported_schema', 409);
      if (value.edition !== 'wh40k11ed') return error('incompatible_edition', 409);
    }
    const document = parseCollectionRemoteState(value);
    if (('collection' in document ? document.collection.id : document.id) !== id) throw Error();
    const response = reply(document, 200);
    response.headers.set('ETag', etag);
    return response;
  } catch {
    return error('invalid_remote_document', 422);
  }
}
