import { expect, test, type Page } from '@playwright/test';

test.skip(
  !process.env.WEB_BASE_URL || process.env.SYNC_AUTH_E2E !== '1',
  'Requires local Pages and Keycloak'
);
test.use({ trace: 'off', video: 'off', screenshot: 'off', locale: 'en-GB' });
const connected = (page: Page) =>
  expect(page.getByTestId('sync-status')).toHaveText(
    'Connected. Data transfer is not available yet.'
  );
async function login(page: Page) {
  await page.getByRole('button', { name: 'Connect', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.locator('#username').fill('alice');
  await page.locator('#password').fill('alice-dev-only');
  await page.locator('#rememberMe').check();
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL('http://localhost:8788/settings');
  await connected(page);
}
async function settings(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('depot-offline');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject();
    });
    const values = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const read = db.transaction('settings').objectStore('settings').get('settings');
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject();
    });
    db.close();
    return values;
  });
}

test('guest, login, Remember Me, expiry, manual reconnect, logout and offline use preserve guest data', async ({
  browser
}) => {
  test.setTimeout(120_000);
  const options = {
    baseURL: process.env.WEB_BASE_URL,
    locale: 'en-GB',
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'allow' as const
  };
  let context = await browser.newContext(options);
  let page = await context.newPage();
  const privateRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.port === '8080' || url.pathname.startsWith('/api/sync'))
      privateRequests.push(url.pathname);
  });
  await page.goto('/settings');
  await expect(page.getByTestId('sync-status')).toHaveText('Account connection is disabled.');
  expect(privateRequests).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open('depot-offline');
      open.onsuccess = () => resolve(open.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction('userData', 'readwrite');
      tx.objectStore('userData').put([{ id: 'guest-marker', name: 'Guest bookmark' }], 'bookmarks');
      tx.oncomplete = () => resolve();
    });
    db.close();
  });
  await login(page);
  expect((await settings(page)).syncEnabled).toBe(true);
  const assertPrivateStorage = async () => {
    expect(
      await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const open = indexedDB.open('depot-offline');
          open.onsuccess = () => resolve(open.result);
        });
        const result = await new Promise<unknown>((resolve) => {
          const r = db.transaction('userData').objectStore('userData').get('bookmarks');
          r.onsuccess = () => resolve(r.result);
        });
        db.close();
        return result;
      })
    ).toEqual([{ id: 'guest-marker', name: 'Guest bookmark' }]);
    expect(
      await page.evaluate(() =>
        [localStorage, sessionStorage].every((storage) =>
          Object.values(storage).every((value) => !/eyJ[\w-]+\.[\w-]+\.[\w-]+/.test(value))
        )
      )
    ).toBe(true);
    expect(
      await page.evaluate(async () => {
        const urls = (
          await Promise.all(
            (await caches.keys()).map(async (key) => (await caches.open(key)).keys())
          )
        ).flat();
        return urls.some((entry) =>
          /\/api\/sync|[?#].*(code|access_token|id_token)=/.test(entry.url)
        );
      })
    ).toBe(false);
  };
  await assertPrivateStorage();
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  // Only cookies cross browser contexts. The confirmed preference models the durable local database.
  const cookies = await context.cookies();
  await context.close();
  context = await browser.newContext(options);
  await context.addCookies(cookies);
  page = await context.newPage();
  await page.clock.install();
  await page.goto('/settings');
  await expect(page.getByTestId('sync-status')).toHaveText('Account connection is disabled.');
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open('depot-offline');
      open.onsuccess = () => resolve(open.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction(['settings', 'userData'], 'readwrite');
      tx.objectStore('userData').put([{ id: 'guest-marker', name: 'Guest bookmark' }], 'bookmarks');
      tx.objectStore('settings').put({ syncEnabled: true }, 'settings');
      tx.oncomplete = () => resolve();
    });
    db.close();
  });
  await page.reload();
  await connected(page);
  // Invalidate the real server session through Keycloak's account console logout.
  const provider = await context.newPage();
  await provider.goto(
    'http://localhost:8080/realms/muster-dev/protocol/openid-connect/logout?client_id=muster-web&post_logout_redirect_uri=http%3A%2F%2Flocalhost%3A8788%2Fsettings'
  );
  await provider.getByRole('button', { name: /logout|log out/i }).click();
  await provider.close();
  await page.clock.fastForward(310_000);
  await expect(page.getByTestId('sync-status')).toHaveText('Connection required.');
  await login(page);
  await page.getByRole('button', { name: 'Disable', exact: true }).click();
  await expect(page.getByTestId('sync-status')).toHaveText('Account connection is disabled.');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await connected(page);
  await Promise.all([
    page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame() }),
    page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  ]);
  const confirm = page.getByRole('button', { name: /logout|log out/i });
  if (await confirm.isVisible()) await confirm.click();
  await expect(page).toHaveURL('http://localhost:8788/settings');
  await expect(page.getByTestId('sync-status')).toHaveText('Account connection is disabled.');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByTestId('sync-status')).toHaveText('Account connection is disabled.');
  await assertPrivateStorage();
  await context.close();
});
