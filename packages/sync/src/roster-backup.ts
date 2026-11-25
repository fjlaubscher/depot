import type { SyncIdentity, RosterWriteRequest } from '@depot/core';
import { parseRosterWriteRequest, parseRosterRemoteState } from '@depot/core/utils/sync';
import type { S3Store } from './s3.js';

export const reply = (body: object, status: number, headers = {}) =>
  Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers }
  });
export async function handleRosterBackup(
  request: Request,
  identity: SyncIdentity,
  id: string,
  store: S3Store
): Promise<Response> {
  const error = (error: string, status: number) => reply({ error }, status);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return error('invalid_request', 400);
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
      request.headers.get('content-type') ?? ''
    ) ||
    request.headers.has('content-encoding')
  )
    return error('unsupported_media_type', 415);
  if (Number(request.headers.get('content-length')) > 262144) {
    await request.body?.cancel();
    return error('too_large', 413);
  }
  let input: RosterWriteRequest;
  const reader = request.body?.getReader();
  if (!reader) return error('invalid_request', 400);
  try {
    let body = '';
    let size = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 262144) {
        await reader.cancel();
        return error('too_large', 413);
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    input = parseRosterWriteRequest(JSON.parse(body + decoder.decode()));
    if (('roster' in input ? input.roster.id : input.id) !== id)
      return error('invalid_request', 400);
  } catch {
    return error('invalid_request', 400);
  } finally {
    reader.releaseLock();
  }
  try {
    const key = `accounts/${identity.accountId}/rosters/${id}.json`;
    const object = await store.get(key, request.signal);
    const current = object ? parseRosterRemoteState(JSON.parse(object.body)) : null;
    if (current && ('roster' in current ? current.roster.id : current.id) !== id)
      return error('unavailable', 503);
    const document = parseRosterRemoteState({
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: input.operationId,
      ...('roster' in input
        ? { roster: input.roster }
        : { id: input.id, deleted: true, updatedAt: input.updatedAt })
    });
    const ack = () =>
      reply({ id, operationId: input.operationId, revision: input.operationId }, 200);
    if (current?.revision === input.operationId)
      return JSON.stringify(current) === JSON.stringify(document)
        ? ack()
        : error('operation_reused', 409);
    if (
      input.expectedRevision === null
        ? current !== null
        : !current || current.revision !== input.expectedRevision
    )
      return error('revision_conflict', 412);
    const outcome = await store.put(
      key,
      JSON.stringify(document),
      object?.etag ?? null,
      request.signal
    );
    return outcome === 'written' ? ack() : error('revision_conflict', 412);
  } catch {
    return error('unavailable', 503);
  }
}
