import { afterEach, expect, it, vi } from 'vitest';
import { createS3Store } from './s3.js';

const config = {
  endpoint: 'https://s3.example',
  region: 'auto',
  bucket: 'test',
  accessKeyId: 'access-private',
  secretAccessKey: 'secret-private'
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('uses_strong_conditions_without_retry', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  const store = createS3Store(config);
  expect(await store.put('accounts/a/rosters/id.json', '{}', null)).toBe('written');
  expect(await store.put('accounts/a/rosters/id.json', '{}', '"abc"')).toBe('written');
  expect(fetch).toHaveBeenCalledTimes(2);
  const first = fetch.mock.calls[0][0] as Request;
  const second = fetch.mock.calls[1][0] as Request;
  expect(first.url).toBe('https://s3.example/test/accounts/a/rosters/id.json');
  expect(first.headers.get('if-none-match')).toBe('*');
  expect(second.headers.get('if-match')).toBe('"abc"');
  expect(first.redirect).toBe('manual');
  fetch.mockResolvedValue(new Response(null, { status: 503 }));
  await expect(store.put('key', '{}', null)).rejects.toThrow('Storage unavailable');
  expect(fetch).toHaveBeenCalledTimes(3);
  await expect(store.put('key', '{}', 'W/"weak"')).rejects.toThrow();
});
it('distinguishes_missing_keys_from_buckets_and_denials', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const store = createS3Store(config);
  fetch.mockResolvedValueOnce(
    new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
  );
  expect(await store.get('key')).toBeNull();
  for (const status of [403, 404, 500]) {
    fetch.mockResolvedValueOnce(
      new Response('<Error><Code>NoSuchBucket</Code></Error>', { status })
    );
    await expect(store.get('key')).rejects.toThrow('Storage unavailable');
  }
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await store.put('key', '{}', '"old"')).toBe('precondition_failed');
});
it('bounds_reads_and_requires_a_strong_etag', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const store = createS3Store(config);
  for (const etag of ['', 'W/"weak"', 'unquoted']) {
    fetch.mockResolvedValueOnce(new Response('{}', { headers: { etag } }));
    await expect(store.get('key')).rejects.toThrow();
  }
  fetch.mockResolvedValueOnce(new Response('é'.repeat(131073), { headers: { etag: '"ok"' } }));
  await expect(store.get('key')).rejects.toThrow();
  fetch.mockResolvedValueOnce(new Response('{}', { headers: { etag: '"ok"' } }));
  expect(await store.get('key')).toEqual({ body: '{}', etag: '"ok"' });
});
it('aborts_at_10000ms_and_on_caller_cancellation', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(
    async (request: Request) =>
      new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason));
      })
  );
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const attempt = createS3Store(config).get('key', controller.signal);
  const checked = expect(attempt).rejects.toThrow('Storage unavailable');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(10000);
  await checked;
  expect((fetch.mock.calls[0][0] as Request).signal.aborted).toBe(true);
  vi.useRealTimers();
  controller.abort();
  await expect(createS3Store(config).get('key', controller.signal)).rejects.toThrow();
});
it('rejects_redirects_and_hides_secrets', async () => {
  const fetch = vi.fn().mockRejectedValue(new Error('secret-private access-private'));
  vi.stubGlobal('fetch', fetch);
  await expect(createS3Store(config).get('key')).rejects.toThrow(/^Storage unavailable$/);
  expect(fetch).toHaveBeenCalledTimes(1);
  for (const endpoint of [
    'http://s3.example',
    'https://user:pass@s3.example',
    'https://s3.example/?x=1',
    'https://s3.example/#x'
  ]) {
    expect(() => createS3Store({ ...config, endpoint, allowLocalHttp: true })).toThrow();
  }
  expect(() =>
    createS3Store({ ...config, endpoint: 'http://localhost:8333', allowLocalHttp: true })
  ).not.toThrow();
});
