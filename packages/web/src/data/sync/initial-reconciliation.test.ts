import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyInitialDocument, scanInitialInventory } from './initial-reconciliation';
import type { InitialLocalState, InitialRemoteState } from './types';

const absent = { kind: 'absent' } as const;
const marker = { kind: 'marker', updatedAt: null } as const;
const collection = (updatedAt?: string): InitialLocalState => ({
  kind: 'document',
  collection: {
    id: 'same-id',
    name: 'Collection',
    factionId: 'SM',
    factionSlug: 'space-marines',
    dataVersion: null,
    points: { current: 0 },
    items: [],
    ...(updatedAt ? { updatedAt } : {})
  }
});
const remote = (value: InitialLocalState): InitialRemoteState => ({
  ...value,
  revision: 'revision'
});

describe('initial document comparison', () => {
  it('compares canonical documents including dates', () => {
    const date = '2026-11-27T12:00:00.000Z';
    expect(classifyInitialDocument(collection(), remote(collection()))).toBe('base');
    expect(classifyInitialDocument(collection(), remote(collection(date)))).toBe('choice');
    expect(classifyInitialDocument(collection(date), remote(collection(date)))).toBe('base');
    const changed = collection(date);
    if ('collection' in changed) changed.collection.name = 'Different';
    expect(classifyInitialDocument(collection(date), remote(changed))).toBe('choice');
  });

  it('distinguishes absence, deletion and content', () => {
    expect(classifyInitialDocument(absent, remote(absent))).toBe('ignore');
    expect(classifyInitialDocument(marker, remote(absent))).toBe('ignore');
    expect(classifyInitialDocument(absent, remote(marker))).toBe('base');
    expect(classifyInitialDocument(marker, remote(marker))).toBe('base');
    expect(classifyInitialDocument(collection(), remote(absent))).toBe('upload');
    expect(classifyInitialDocument(absent, remote(collection()))).toBe('download');
    expect(classifyInitialDocument(marker, remote(collection()))).toBe('choice');
    expect(classifyInitialDocument(collection(), remote(marker))).toBe('choice');
  });
});

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  getInitialInventory: vi.fn(),
  getInitialDocument: vi.fn(),
  saveInitialDocument: vi.fn(),
  advanceInitialInventory: vi.fn(),
  resetInitialInventory: vi.fn()
}));

vi.mock('@/auth', () => ({ withSyncSession: mocks.session }));
vi.mock('../offline-storage', () => ({ offlineStorage: mocks }));

describe('initial inventory', () => {
  const scope = { accountId: 'attached', generation: 1 };
  const controller = new AbortController();
  const cycle = {
    kind: 'read',
    cycleId: 'cycle',
    scope,
    transferGeneration: 0,
    signal: controller.signal
  } as const;
  const empty = { cursor: null, visited: [], done: false };
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getInitialInventory.mockResolvedValue(empty);
    mocks.session.mockImplementation(async (_cycle, work, signal) => {
      return work({
        signal,
        listRosters: async () => Response.json({ ids: ['r'], nextCursor: null }),
        getRoster: async () => Response.json({ error: 'not_found' }, { status: 404 }),
        listCollections: async () => Response.json({ ids: [], nextCursor: null })
      });
    });
  });

  it('does not turn a listed 404 into absence', async () => {
    await expect(scanInitialInventory(cycle, cycle.signal)).rejects.toMatchObject({
      code: 'invalid_remote_document'
    });
    expect(mocks.saveInitialDocument).not.toHaveBeenCalled();
    expect(mocks.advanceInitialInventory).not.toHaveBeenCalled();
  });

  it('restarts a repeated cursor and leaves the inventory incomplete', async () => {
    mocks.getInitialInventory.mockResolvedValue({
      cursor: 'next',
      visited: ['loop', 'next'],
      done: false
    });
    mocks.session.mockImplementation(async (_cycle, work, signal) =>
      work({
        signal,
        listRosters: async () => Response.json({ ids: [], nextCursor: 'loop' })
      })
    );
    await expect(scanInitialInventory(cycle, cycle.signal)).rejects.toMatchObject({
      code: 'invalid_response'
    });
    expect(mocks.resetInitialInventory).toHaveBeenCalledWith(cycle, 'roster', cycle.signal);
    expect(mocks.advanceInitialInventory).not.toHaveBeenCalled();
  });

  it('persists the validated GET revision and ETag when the listing ETag changed', async () => {
    const document = {
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: '12345678-1234-4123-8123-123456789abc',
      id: 'r',
      deleted: true,
      updatedAt: null
    };
    mocks.session.mockImplementation(async (_cycle, work, signal) =>
      work({
        signal,
        listRosters: async () =>
          Response.json({ ids: ['r'], nextCursor: null, etags: { r: '"old"' } }),
        getRoster: async () => Response.json(document, { headers: { ETag: '"new"' } }),
        listCollections: async () => Response.json({ ids: [], nextCursor: null })
      })
    );
    await expect(scanInitialInventory(cycle, cycle.signal)).resolves.toBe('complete');
    expect(mocks.saveInitialDocument).toHaveBeenCalledWith(
      cycle,
      {
        kind: 'roster',
        id: 'r',
        etag: '"new"',
        remote: { kind: 'marker', revision: document.revision, updatedAt: null }
      },
      cycle.signal
    );
    expect(mocks.advanceInitialInventory.mock.calls.map(([, kind]) => kind)).toEqual([
      'roster',
      'collection'
    ]);
  });
});
