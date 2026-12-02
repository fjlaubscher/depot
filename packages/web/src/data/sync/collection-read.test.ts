import { expect, it, vi } from 'vitest';
import { readCollectionPage, readRemoteCollection } from './collection-read';
const document = {
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  revision: '12345678-1234-4123-8123-123456789abc',
  collection: {
    id: 'r',
    name: 'R',
    factionId: 'SM',
    items: [],
    points: { current: 0 }
  }
};
const session = (response: Response) => ({
  signal: new AbortController().signal,
  requireConnection: vi.fn((): never => {
    throw Error('connection_required');
  }),
  listCollections: vi.fn().mockResolvedValue(response),
  getCollection: vi.fn().mockResolvedValue(response),
  listRosters: vi.fn(),
  getRoster: vi.fn(),
  putRoster: vi.fn(),
  putCollection: vi.fn()
});
it('reads_valid_pages_documents_and_explicit_absence', async () => {
  expect(await readRemoteCollection(session(Response.json(document)), 'r')).toEqual({
    status: 'found',
    document
  });
  expect(
    await readRemoteCollection(session(Response.json({ error: 'not_found' }, { status: 404 })), 'r')
  ).toEqual({ status: 'missing' });
  expect(
    await readCollectionPage(session(Response.json({ ids: [], nextCursor: 'next' })), null)
  ).toEqual({ ids: [], nextCursor: 'next' });
  await expect(
    readCollectionPage(session(Response.json({ ids: [], nextCursor: 'next' })), 'next')
  ).rejects.toMatchObject({ code: 'invalid_response' });
});
it('rejects_invalid_and_excessive_responses_without_empty_fallback', async () => {
  for (const response of [
    new Response('<html/>'),
    Response.json({ ...document, collection: { ...document.collection, id: 'other' } }),
    Response.json({ ...document, extra: true }),
    new Response('x'.repeat(262145)),
    new Response('é'.repeat(131073), { headers: { 'content-length': '1' } }),
    Response.json({}, { status: 404 })
  ])
    await expect(readRemoteCollection(session(response), 'r')).rejects.toMatchObject({
      code: 'invalid_response'
    });
  for (const [status, code] of [
    [409, 'unsupported_schema'],
    [409, 'incompatible_edition'],
    [422, 'invalid_remote_document'],
    [503, 'unavailable']
  ] as const)
    await expect(
      readRemoteCollection(session(Response.json({ error: code }, { status })), 'r')
    ).rejects.toMatchObject({ code });
  const s = session(Response.json({ error: 'unauthorized' }, { status: 401 }));
  await expect(readRemoteCollection(s, 'r')).rejects.toThrow('connection_required');
  expect(s.requireConnection).toHaveBeenCalledOnce();
  await expect(
    readRemoteCollection(session(Response.json({ ...document, schemaVersion: 2 })), 'r')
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
  const pending = readRemoteCollection(s, 'r');
  const rejected = expect(pending).rejects.toBeDefined();
  await Promise.resolve();
  await Promise.resolve();
  controller.abort();
  await rejected;
  expect(cancelled).toBe(true);
});

it('carries validated ETags from collection listings and documents', async () => {
  const page = { ids: ['r'], nextCursor: null, etags: { r: '"revision"' } };
  expect(await readCollectionPage(session(Response.json(page)), null)).toEqual(page);
  expect(
    await readRemoteCollection(
      session(
        Response.json(document, {
          headers: { ETag: '"revision"' }
        })
      ),
      'r'
    )
  ).toEqual({ status: 'found', document, etag: '"revision"' });
  await expect(
    readCollectionPage(
      session(
        Response.json({
          ...page,
          etags: { extra: '"revision"' }
        })
      ),
      null
    )
  ).rejects.toMatchObject({ code: 'invalid_response' });
});
