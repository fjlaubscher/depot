import { expect, test } from '@playwright/test';

test.skip(!process.env.WEB_BASE_URL, 'Nécessite le build servi par Pages');

test('sync navigation bypasses the app shell and private responses stay uncached', async ({
  page,
  context
}) => {
  await page.goto('/factions');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  const response = await page.goto('/api/sync/me');
  expect(response?.status()).toBe(401);
  expect(response?.headers()['content-type']).toContain('application/json');
  expect(await response?.json()).toEqual({ error: 'unauthorized' });
  const privateEntries = () =>
    page.evaluate(async () => {
      const entries = await Promise.all(
        (await caches.keys()).map(async (key) => (await caches.open(key)).keys())
      );
      return entries
        .flat()
        .filter((entry) => new URL(entry.url).pathname.startsWith('/api/sync'))
        .map((entry) => entry.url);
    });
  expect(await privateEntries()).toEqual([]);

  for (const url of ['/api/sync/collections', '/api/sync/collections/cache-check']) {
    const response = await page.goto(url);
    expect(response?.status()).toBe(401);
    expect(response?.headers()['cache-control']).toBe('no-store');
  }
  for (const resource of ['rosters', 'collections']) {
    const put = await page.evaluate(async (resource) => {
      const response = await fetch(`/api/sync/${resource}/cache-check`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'private-cache-marker' })
      });
      return { status: response.status, cache: response.headers.get('cache-control') };
    }, resource);
    expect(put).toEqual({ status: 401, cache: 'no-store' });
  }
  expect(
    await page.evaluate(async () => {
      for (const name of await caches.keys())
        for (const request of await (await caches.open(name)).keys()) {
          const response = await (await caches.open(name)).match(request);
          if (response && (await response.text()).includes('private-cache-marker')) return true;
        }
      return false;
    })
  ).toBe(false);
  expect(await privateEntries()).toEqual([]);
  await page.goto('/auth/callback#code=uncorrelated&state=invalid');
  await expect(page).toHaveURL(/\/settings$/);
  expect(
    await page.evaluate(async () => {
      const entries = (
        await Promise.all((await caches.keys()).map(async (key) => (await caches.open(key)).keys()))
      ).flat();
      return entries.some((entry) => /[?#].*(code|state|access_token|id_token)=/.test(entry.url));
    })
  ).toBe(false);
  await page.goto('/factions');
  await context.setOffline(true);
  expect((await page.reload())?.ok()).toBe(true);
  for (const url of [
    '/api/sync/me',
    '/api/sync/collections',
    '/api/sync/collections/cache-check'
  ]) {
    const offline = await page.evaluate(async (url) => {
      try {
        const response = await fetch(url);
        return { status: response.status, body: await response.text() };
      } catch {
        return null;
      }
    }, url);
    expect(offline).toBeNull();
  }
  expect(await privateEntries()).toEqual([]);
  await expect(page.goto('/api/sync/me')).rejects.toThrow();
  await expect(page.goto('/api/sync/collections/cache-check')).rejects.toThrow();
  await context.setOffline(false);
});
