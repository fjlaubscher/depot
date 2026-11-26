import { AwsClient } from 'aws4fetch';
import { expect, it } from 'vitest';
import { createS3Store } from './s3.js';

it.skipIf(process.env.SYNC_S3_CONTRACT !== 'true')(
  'concurrent_create_and_replace_have_one_winner',
  async () => {
    const required = (name: string) => {
      const value = process.env[`SYNC_S3_${name}`];
      if (!value) throw new Error(`Missing SYNC_S3_${name}`);
      return value;
    };
    const config = {
      endpoint: required('ENDPOINT'),
      region: required('REGION'),
      bucket: required('BUCKET'),
      accessKeyId: required('ACCESS_KEY_ID'),
      secretAccessKey: required('SECRET_ACCESS_KEY'),
      allowLocalHttp: process.env.SYNC_S3_ALLOW_LOCAL_HTTP === 'true'
    };
    const store = createS3Store(config);
    const other = createS3Store(config);
    const client = new AwsClient({ ...config, service: 's3', retries: 0 });
    const bucketUrl = `${config.endpoint.replace(/\/$/, '')}/${config.bucket}`;
    const key = `contract-${crypto.randomUUID()}/roster.json`;
    const url = `${bucketUrl}/${key}`;
    const signed = (target: string, method = 'GET') =>
      client.fetch(target, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(10000)
      });
    // Explicit opt-in initializes only the dedicated local development bucket.
    if (process.env.SYNC_S3_INIT_LOCAL === 'true') {
      if (config.endpoint !== 'http://localhost:8333' || config.bucket !== 'muster-dev')
        throw new Error('Not the local development bucket');
      const response = await signed(bucketUrl, 'PUT');
      expect([200, 409]).toContain(response.status);
    }
    const versioning = await signed(`${bucketUrl}?versioning`);
    expect(versioning.ok).toBe(true);
    expect(await versioning.text()).not.toMatch(/<Status>\s*(Enabled|Suspended)\s*<\/Status>/);
    const listPrefix = `contract-${crypto.randomUUID()}/`;
    const listKeys = Array.from({ length: 21 }, (_, i) => `${listPrefix}${i}.json`);
    try {
      for (const item of listKeys) expect(await store.put(item, '{}', null)).toBe('written');
      const first = await store.list(listPrefix);
      expect(first.keys).toHaveLength(20);
      expect(first.nextCursor).not.toBeNull();
      const second = await store.list(listPrefix, first.nextCursor!);
      expect(second.nextCursor).toBeNull();
      expect(new Set([...first.keys, ...second.keys])).toEqual(new Set(listKeys));
      const listed = (await store.get(second.keys[0]))!;
      expect(listed.body).toBe('{}');
      expect(second.etags?.[second.keys[0]]).toBe(listed.etag);
      expect(await store.get(key)).toBeNull();
      const created = await Promise.all([
        store.put(key, 'first', null),
        other.put(key, 'second', null)
      ]);
      expect([...created].sort()).toEqual(['precondition_failed', 'written']);
      const initial = (await store.get(key))!;
      expect(initial.body).toBe(created[0] === 'written' ? 'first' : 'second');
      expect((await store.list(key.slice(0, key.lastIndexOf('/') + 1))).etags?.[key]).toBe(
        initial.etag
      );
      const replaced = await Promise.all([
        store.put(key, 'third', initial.etag),
        other.put(key, 'fourth', initial.etag)
      ]);
      expect([...replaced].sort()).toEqual(['precondition_failed', 'written']);
      const current = (await store.get(key))!;
      expect(current.body).toBe(replaced[0] === 'written' ? 'third' : 'fourth');
      expect(current.etag).not.toBe(initial.etag);
      expect((await store.list(key.slice(0, key.lastIndexOf('/') + 1))).etags?.[key]).toBe(
        current.etag
      );
      expect(await store.put(key, 'stale', initial.etag)).toBe('precondition_failed');
      expect(await store.put(key, 'exists', null)).toBe('precondition_failed');
      expect(await store.get(key)).toEqual(current);
      expect(await store.put(`${key}-absent`, 'missing', current.etag)).toBe('precondition_failed');
      const rosterDocument = JSON.stringify({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: '12345678-1234-4123-8123-123456789abc',
        roster: { id: 'r', name: 'Private content' }
      });
      expect(await store.put(key, rosterDocument, current.etag)).toBe('written');
      const full = (await store.get(key))!;
      const marker = JSON.stringify({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: '12345678-1234-4123-8123-123456789abd',
        id: 'r',
        deleted: true,
        updatedAt: null
      });
      const deletionRace = await Promise.all([
        store.put(key, marker, full.etag),
        other.put(key, rosterDocument + ' ', full.etag)
      ]);
      expect([...deletionRace].sort()).toEqual(['precondition_failed', 'written']);
      const winner = (await store.get(key))!;
      if (deletionRace[0] !== 'written')
        expect(await store.put(key, marker, winner.etag)).toBe('written');
      const deleted = (await store.get(key))!;
      expect(deleted.body).toBe(marker);
      expect(deleted.etag).not.toBe(full.etag);
      expect((await store.list(key.slice(0, key.lastIndexOf('/') + 1))).etags?.[key]).toBe(
        deleted.etag
      );
      expect((await store.list(key.slice(0, key.lastIndexOf('/') + 1))).keys).toContain(key);
      const versions = await signed(`${bucketUrl}?versions&prefix=${encodeURIComponent(key)}`);
      expect(versions.ok).toBe(true);
      const xml = await versions.text();
      expect(xml).not.toMatch(/<IsLatest>\s*false\s*<\/IsLatest>/);
      expect((xml.match(/<Version>/g) ?? []).length).toBeLessThanOrEqual(1);
      const anonymous = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10000)
      });
      expect([401, 403]).toContain(anonymous.status);
    } finally {
      for (const target of [
        url,
        `${url}-absent`,
        ...listKeys.map((item) => `${bucketUrl}/${item}`)
      ])
        expect((await signed(target, 'DELETE')).ok).toBe(true);
    }
  },
  60000
);
