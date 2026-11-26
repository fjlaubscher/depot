import { AwsClient } from 'aws4fetch';
import { parseS3ListPage } from './s3-list.js';
export type S3ListPage = {
  keys: string[];
  nextCursor: string | null;
  etags?: Record<string, string>;
};

export type S3Config = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  allowLocalHttp?: boolean;
};
export type S3Object = { body: string; etag: string };
export type S3Store = {
  list(prefix: string, cursor?: string, signal?: AbortSignal): Promise<S3ListPage>;
  get(key: string, signal?: AbortSignal): Promise<S3Object | null>;
  put(
    key: string,
    body: string,
    expectedEtag: string | null,
    signal?: AbortSignal
  ): Promise<'written' | 'precondition_failed'>;
};
const strongEtag = (value: string | null): value is string =>
  !!value && /^"[^"\x00-\x20\x7f]+"$/.test(value);

export function createS3Store(config: S3Config): S3Store {
  const endpoint = new URL(config.endpoint);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.protocol !== 'https:' &&
      !(endpoint.protocol === 'http:' && config.allowLocalHttp && local)) ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket) ||
    !config.region ||
    !config.accessKeyId ||
    !config.secretAccessKey
  )
    throw new Error('Invalid storage configuration');
  const client = new AwsClient({ ...config, service: 's3', retries: 0 });
  async function run<T>(
    key: string,
    signal: AbortSignal | undefined,
    work: (url: string, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 10000);
    try {
      if (key && key.split('/').some((part) => !part || part === '.' || part === '..'))
        throw new Error();
      const url = `${endpoint.href.replace(/\/$/, '')}/${config.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
      const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      combined.throwIfAborted();
      return await work(url, combined);
    } catch {
      throw new Error('Storage unavailable');
    } finally {
      clearTimeout(timer);
    }
  }
  async function read(response: Response, signal: AbortSignal): Promise<string> {
    if (Number(response.headers.get('content-length')) > 262144) {
      await response.body?.cancel();
      throw new Error();
    }
    const reader = response.body?.getReader();
    if (!reader) return '';
    let size = 0;
    let body = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 262144) {
          await reader.cancel();
          throw new Error();
        }
        body += decoder.decode(chunk.value, { stream: true });
      }
      return body + decoder.decode();
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }
  return {
    list: (prefix, cursor, signal) =>
      run('', signal, async (url, signal) => {
        if (
          !prefix.endsWith('/') ||
          prefix
            .slice(0, -1)
            .split('/')
            .some((part) => !part || part === '.' || part === '..')
        )
          throw new Error();
        const target = new URL(url);
        target.searchParams.set('list-type', '2');
        target.searchParams.set('max-keys', '20');
        target.searchParams.set('prefix', prefix);
        if (cursor !== undefined) target.searchParams.set('continuation-token', cursor);
        const response = await client.fetch(target, {
          signal,
          redirect: 'manual',
          cache: 'no-store'
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error();
        }
        return parseS3ListPage(await read(response, signal), prefix, cursor);
      }),
    get: (key, signal) =>
      run(key, signal, async (url, signal) => {
        const response = await client.fetch(url, { signal, redirect: 'manual', cache: 'no-store' });
        if (response.status === 404) {
          const body = await read(response, signal);
          if (/<Code>\s*NoSuchKey\s*<\/Code>/.test(body)) return null;
          throw new Error();
        }
        const etag = response.headers.get('etag');
        if (!response.ok || !strongEtag(etag)) {
          await response.body?.cancel();
          throw new Error();
        }
        return { body: await read(response, signal), etag };
      }),
    put: (key, body, expectedEtag, signal) =>
      run(key, signal, async (url, signal) => {
        if (expectedEtag !== null && !strongEtag(expectedEtag)) throw new Error();
        const response = await client.fetch(url, {
          method: 'PUT',
          body,
          signal,
          redirect: 'manual',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            ...(expectedEtag === null ? { 'If-None-Match': '*' } : { 'If-Match': expectedEtag })
          }
        });
        await response.body?.cancel();
        if (response.status === 412 || (response.status === 404 && expectedEtag !== null))
          return 'precondition_failed';
        if (!response.ok) throw new Error();
        return 'written';
      })
  };
}
