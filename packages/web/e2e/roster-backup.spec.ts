import { expect, test, type Page } from '@playwright/test';
import { createS3Store } from '@depot/sync';
import { createRequire } from 'node:module';

// Explicit integration mode requires Pages, Keycloak and the dedicated S3 bucket.
test.use({
  trace: 'off',
  video: 'off',
  screenshot: 'off',
  locale: 'en-GB',
  viewport: { width: 390, height: 844 }
});
test('real Pages backup, replacement, interrupted response and identical replay stay private', async ({
  page,
  context
}) => {
  test.setTimeout(120000);
  if (!process.env.WEB_BASE_URL) throw Error('WEB_BASE_URL must point to Pages');
  const config = {
    endpoint: process.env.SYNC_S3_ENDPOINT ?? 'http://localhost:8333',
    region: process.env.SYNC_S3_REGION ?? 'us-east-1',
    bucket: process.env.SYNC_S3_BUCKET ?? 'muster-dev',
    accessKeyId: process.env.SYNC_S3_ACCESS_KEY_ID ?? 'muster-dev',
    secretAccessKey: process.env.SYNC_S3_SECRET_ACCESS_KEY ?? 'muster-dev-only',
    allowLocalHttp: process.env.SYNC_S3_ALLOW_LOCAL_HTTP === 'true' || !process.env.SYNC_S3_ENDPOINT
  };
  const store = createS3Store(config);
  const id = `e2e-${crypto.randomUUID()}`;
  const marker = `Private ${id}`;
  const errors: string[] = [];
  const watch = (page: Page) => page.on('pageerror', (error) => errors.push(error.message));
  watch(page);
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.locator('#username').fill('alice');
  await page.locator('#password').fill('alice-dev-only');
  await page.locator('#rememberMe').check();
  await page.locator('#kc-login').click();
  await expect(page.getByTestId('sync-status')).toContainText('Connected.');
  const accountId = await page.evaluate(
    async ({ id, marker }) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('depot-offline');
        r.onsuccess = () => resolve(r.result);
      });
      const accountId = await new Promise<string>((resolve) => {
        const r = db.transaction('personalState').objectStore('personalState').get('current');
        r.onsuccess = () => resolve(r.result.accountId);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction('rosters', 'readwrite');
        tx.objectStore('rosters').put({
          id,
          name: marker,
          factionId: 'SM',
          factionSlug: 'space-marines',
          detachments: [],
          units: [],
          enhancements: [],
          points: { current: 0, max: 2000 },
          createdAt: '2026-11-14T00:00:00.123Z'
        });
        tx.oncomplete = () => resolve();
      });
      db.close();
      return accountId;
    },
    { id, marker }
  );
  const key = `accounts/${accountId}/rosters/${id}.json`;
  const advance = async (page: Page, now: number) => {
    await page.clock.setFixedTime(now);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByTestId('backup-roster-button')).toBeEnabled();
  };
  const assertCaches = async (page: Page) =>
    expect(
      await page.evaluate(async (marker) => {
        for (const name of await caches.keys())
          for (const request of await (await caches.open(name)).keys()) {
            if (new URL(request.url).pathname.startsWith('/api/sync')) return false;
            const response = await (await caches.open(name)).match(request);
            if (response && (await response.text()).includes(marker)) return false;
          }
        return true;
      }, marker)
    ).toBe(true);
  const readPending = async (page: Page) =>
    page.evaluate(
      async ({ accountId, id }) => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const r = indexedDB.open('depot-offline');
          r.onsuccess = () => resolve(r.result);
        });
        const value = await new Promise<any>((resolve) => {
          const tx = db.transaction(['personalState', 'rosterSync']);
          const r = tx.objectStore('personalState').get('current');
          r.onsuccess = () => {
            const read = tx.objectStore('rosterSync').get([accountId, r.result.generation, id]);
            read.onsuccess = () => resolve(read.result);
          };
        });
        db.close();
        return value;
      },
      { accountId, id }
    );
  const now = Date.now();
  try {
    await page.goto(`/rosters/${id}`);
    const button = page.getByTestId('backup-roster-button');
    await expect(button).toBeEnabled();
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'The version sent' })).toBeVisible();
    const first = JSON.parse((await store.get(key))!.body);
    expect(first.roster.name).toBe(marker);
    expect(first.roster.createdAt).toBe('2026-11-14T00:00:00.123Z');
    expect(first.roster.updatedAt).toBeUndefined();
    await assertCaches(page);
    for (const theme of ['light', 'dark']) {
      await page.evaluate(
        (theme) => document.documentElement.classList.toggle('dark', theme === 'dark'),
        theme
      );
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
    }
    const download = page.waitForEvent('download');
    await page.getByTestId('export-button').click();
    expect((await download).suggestedFilename()).toContain(id);
    await page.evaluate(async (id) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('depot-offline');
        r.onsuccess = () => resolve(r.result);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction('rosters', 'readwrite');
        const s = tx.objectStore('rosters');
        const r = s.get(id);
        r.onsuccess = () => s.put({ ...r.result, name: r.result.name + ' edited' });
        tx.oncomplete = () => resolve();
      });
      db.close();
    }, id);
    await page.reload();
    await advance(page, now + 1201000);
    await button.click();
    await expect(page.getByRole('status').filter({ hasText: 'The version sent' })).toBeVisible();
    const second = JSON.parse((await store.get(key))!.body);
    expect(second.revision).not.toBe(first.revision);
    expect(second.roster.name).toBe(marker + ' edited');
    await advance(page, now + 2402000);
    let interruptedBody: string | null = null;
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().endsWith(`/api/sync/rosters/${id}`)) {
        interruptedBody = request.postData();
        void page.close();
      }
    });
    await button.click().catch(() => {});
    await expect.poll(() => page.isClosed()).toBe(true);
    expect(interruptedBody).not.toBeNull();
    page = await context.newPage();
    watch(page);
    await page.goto(`/rosters/${id}`);
    expect((await readPending(page)).pending.body).toBe(interruptedBody);
    await advance(page, now + 3603000);
    const sent: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PUT' && r.url().endsWith(`/api/sync/rosters/${id}`))
        sent.push(r.postData()!);
    });
    const clarification = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' && response.url().endsWith(`/api/sync/rosters/${id}`)
    );
    await page.getByTestId('backup-roster-button').click();
    const remote = await (await clarification).json();
    await expect(page.getByRole('status').filter({ hasText: 'The version sent' })).toBeVisible();
    expect(sent).toEqual(
      remote.revision === JSON.parse(interruptedBody!).operationId ? [] : [interruptedBody]
    );
    expect((await readPending(page)).pending).toBeNull();
    const final = JSON.parse((await store.get(key))!.body);
    expect(final.revision).toBe(JSON.parse(interruptedBody!).operationId);
    await assertCaches(page);
    const other = await context.newPage();
    await other.goto('/settings');
    await expect(other.getByTestId('sync-status')).toContainText('Connected.');
    await advance(page, now + 4804000);
    await page.reload();
    await expect(page.getByTestId('backup-roster-button')).toBeEnabled();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 1000,
      downloadThroughput: 1,
      uploadThroughput: 1048576,
      connectionType: 'cellular2g'
    });
    const started = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().endsWith(`/api/sync/rosters/${id}`)
    );
    await page.getByTestId('backup-roster-button').click();
    await started;
    expect((await readPending(page)).pending).not.toBeNull();
    await other.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(async (id) => {
          const db = await new Promise<IDBDatabase>((resolve) => {
            const r = indexedDB.open('depot-offline');
            r.onsuccess = () => resolve(r.result);
          });
          const state = await new Promise<any>((resolve) => {
            const r = db.transaction('personalState').objectStore('personalState').get('current');
            r.onsuccess = () => resolve(r.result);
          });
          const roster = await new Promise<any>((resolve) => {
            const r = db.transaction('rosters').objectStore('rosters').get(id);
            r.onsuccess = () => resolve(r.result);
          });
          const pending = await new Promise<any[]>((resolve) => {
            const r = db.transaction('rosterSync').objectStore('rosterSync').getAll();
            r.onsuccess = () => resolve(r.result);
          });
          db.close();
          return {
            accountId: state.accountId,
            transitionId: state.transitionId,
            rosterId: roster?.id,
            pending: pending.length
          };
        }, id)
      )
      .toEqual({ accountId: null, transitionId: null, rosterId: id, pending: 0 });
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1
    });
    expect((await page.request.get('/api/sync/me')).status()).toBe(401);
    expect(errors).toEqual([]);
  } finally {
    const { AwsClient } = createRequire(import.meta.resolve('@depot/sync'))('aws4fetch');
    const client = new AwsClient({ ...config, service: 's3', retries: 0 });
    const response = await client.fetch(`${config.endpoint}/${config.bucket}/${key}`, {
      method: 'DELETE',
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    expect(response.ok).toBe(true);
  }
});
