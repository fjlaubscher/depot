import { expect, it, vi } from 'vitest';
import { readRosterPage, readRemoteRoster } from './roster-read';
const document = {
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  revision: '12345678-1234-4123-8123-123456789abc',
  roster: {
    id: 'r',
    name: 'R',
    factionId: 'SM',
    units: [],
    detachments: [],
    enhancements: [],
    points: { current: 0, max: 2000 }
  }
};
const session = (response: Response) => ({
  signal: new AbortController().signal,
  requireConnection: vi.fn((): never => {
    throw Error('connection_required');
  }),
  listRosters: vi.fn().mockResolvedValue(response),
  getRoster: vi.fn().mockResolvedValue(response),
  listCollections: vi.fn(),
  getCollection: vi.fn(),
  putCollection: vi.fn(),
  putRoster: vi.fn()
});
it('readsDeletionAsFoundWithoutApplyingIt', async () => {
  const { roster: _, ...envelope } = document;
  const marker = { ...envelope, id: 'r', deleted: true, updatedAt: null };
  expect(await readRemoteRoster(session(Response.json(marker)), 'r')).toEqual({
    status: 'found',
    document: marker,
    etag: null
  });
});
it('reads_valid_pages_documents_and_explicit_absence', async () => {
  expect(await readRemoteRoster(session(Response.json(document)), 'r')).toEqual({
    status: 'found',
    document,
    etag: null
  });
  expect(
    await readRemoteRoster(session(Response.json({ error: 'not_found' }, { status: 404 })), 'r')
  ).toEqual({ status: 'missing' });
  expect(
    await readRosterPage(session(Response.json({ ids: [], nextCursor: 'next' })), null)
  ).toEqual({ ids: [], nextCursor: 'next' });
  await expect(
    readRosterPage(session(Response.json({ ids: [], nextCursor: 'next' })), 'next')
  ).rejects.toMatchObject({ code: 'invalid_response' });
});
it('rejects_invalid_and_excessive_responses_without_empty_fallback', async () => {
  for (const response of [
    new Response('<html/>'),
    Response.json({ ...document, roster: { ...document.roster, id: 'other' } }),
    Response.json({ ...document, extra: true }),
    new Response('x'.repeat(262145)),
    new Response('é'.repeat(131073), { headers: { 'content-length': '1' } }),
    Response.json({}, { status: 404 })
  ])
    await expect(readRemoteRoster(session(response), 'r')).rejects.toMatchObject({
      code: 'invalid_response'
    });
  for (const [status, code] of [
    [409, 'unsupported_schema'],
    [409, 'incompatible_edition'],
    [422, 'invalid_remote_document'],
    [503, 'unavailable']
  ] as const)
    await expect(
      readRemoteRoster(session(Response.json({ error: code }, { status })), 'r')
    ).rejects.toMatchObject({ code });
  const s = session(Response.json({ error: 'unauthorized' }, { status: 401 }));
  await expect(readRemoteRoster(s, 'r')).rejects.toThrow('connection_required');
  expect(s.requireConnection).toHaveBeenCalledOnce();
  await expect(
    readRemoteRoster(session(Response.json({ ...document, schemaVersion: 2 })), 'r')
  ).rejects.toMatchObject({ code: 'unsupported_schema' });
});
it('cancels_response_consumption', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const s = session(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        }
      })
    )
  );
  s.signal = controller.signal;
  const pending = readRemoteRoster(s, 'r');
  const rejected = expect(pending).rejects.toBeDefined();
  await Promise.resolve();
  await Promise.resolve();
  controller.abort();
  await rejected;
  expect(cancelled).toBe(true);
});

it('uses only the GET validator and rejects malformed validators', async () => {
  expect(
    await readRemoteRoster(session(Response.json(document, { headers: { ETag: '"get"' } })), 'r')
  ).toEqual({ status: 'found', document, etag: '"get"' });
  await expect(
    readRemoteRoster(session(Response.json(document, { headers: { ETag: 'W/"weak"' } })), 'r')
  ).rejects.toMatchObject({ code: 'invalid_response' });
});
