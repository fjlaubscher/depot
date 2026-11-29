import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { offlineStorage } from './offline-storage';
import { mergeSettingsWithDefaults } from '@/constants/settings';
import type { depot } from '@depot/core';

it('rejects a remote deletion before opening a local application transaction', async () => {
  await expect(
    offlineStorage.applyRemoteRoster(
      {
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: '12345678-1234-4123-8123-123456789abc',
        id: 'r',
        deleted: true,
        updatedAt: null
      } as any,
      { kind: 'read', scope: { accountId: 'a', generation: 1 }, transferGeneration: 0 },
      new AbortController().signal
    )
  ).rejects.toThrow();
});

// Mock IndexedDB
const mockIndexedDB = {
  open: vi.fn(),
  deleteDatabase: vi.fn()
};

const mockDatabase = {
  createObjectStore: vi.fn(),
  deleteObjectStore: vi.fn(),
  transaction: vi.fn(),
  close: vi.fn(),
  objectStoreNames: {
    contains: vi.fn()
  }
};

const mockTransaction = {
  objectStore: vi.fn(),
  onerror: null,
  oncomplete: null as any,
  onabort: null as any,
  error: null as any,
  abort: vi.fn()
};

const mockObjectStore = {
  get: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  clear: vi.fn(),
  openCursor: vi.fn(),
  getAll: vi.fn()
};

const mockRequest = {
  onsuccess: null as any,
  onerror: null as any,
  onupgradeneeded: null as any,
  result: null as any,
  error: null as any
};

const mockCursor = {
  value: null,
  continue: vi.fn()
};

// Mock data
const mockFactionIndex: depot.Index[] = [
  {
    id: 'SM',
    slug: 'space-marines',
    name: 'Space Marines',
    path: '/data/factions/space-marines/faction.json'
  },
  {
    id: 'CSM',
    slug: 'chaos-space-marines',
    name: 'Chaos Space Marines',
    path: '/data/factions/chaos-space-marines/faction.json'
  }
];
const [mockSpaceMarinesIndex] = mockFactionIndex;

const mockFaction: depot.Faction = {
  id: 'SM',
  slug: 'space-marines',
  name: 'Space Marines',
  link: 'https://wahapedia.ru/wh40k10ed/factions/space-marines',
  datasheets: [
    {
      id: 'captain',
      slug: 'captain',
      name: 'Captain',
      factionId: 'SM',
      factionSlug: 'space-marines',
      sourceId: 'core',
      sourceName: 'Faction Pack: Space Marines',
      legend: '',
      isSupport: false,
      loadout: '',
      transport: '',
      virtual: false,
      leaderHead: '',
      leaderFooter: '',
      damagedW: '',
      damagedDescription: '',
      link: '',
      abilities: [],
      keywords: [],
      models: [],
      options: [],
      wargear: [],
      unitComposition: [],
      modelCosts: [],
      stratagemIds: [],
      leaders: [],
      isForgeWorld: false,
      isLegends: false
    }
  ],
  detachments: [
    {
      id: '000000100',
      slug: 'gladius-task-force',
      name: 'Gladius Task Force',
      legend: '',
      type: '',
      dp: '2',
      forceDisposition: 'Take and Hold',
      chapterDp: [],
      abilities: [],
      enhancements: [],
      stratagems: []
    }
  ]
};

const mockManifest: depot.FactionManifest = {
  id: mockFaction.id,
  slug: mockFaction.slug,
  name: mockFaction.name,
  link: mockFaction.link,
  datasheets: [
    {
      id: 'captain',
      slug: 'captain',
      name: 'Captain',
      factionId: mockFaction.id,
      factionSlug: mockFaction.slug,
      isSupport: false,
      path: '/data/factions/space-marines/datasheets/captain.json',
      supplementSlug: undefined,
      supplementName: undefined,
      link: '',
      isForgeWorld: false,
      isLegends: false
    }
  ],
  detachments: mockFaction.detachments,
  datasheetCount: 1,
  detachmentCount: 1
};

const mockSettings: depot.Settings = {
  showForgeWorld: false,
  showLegends: true,
  showUnaligned: false,
  includeWargearOnExport: true,
  useNativeShare: true
};

const mockCollection: depot.Collection = {
  id: 'collection-1',
  name: 'Test Collection',
  factionId: 'SM',
  factionSlug: 'space-marines',
  faction: mockSpaceMarinesIndex,
  items: [
    {
      id: 'unit-1',
      datasheet: { ...mockFaction.datasheets[0] },
      datasheetSlug: 'captain',
      modelCost: {
        datasheetId: 'captain',
        line: 'line-1',
        description: '1 model',
        cost: '100'
      },
      selectedWargear: [],
      selectedWargearAbilities: [],
      state: 'sprue'
    }
  ],
  points: { current: 0 }
};

describe('OfflineStorage', () => {
  beforeEach(() => {
    // Setup IndexedDB mock
    global.indexedDB = mockIndexedDB as any;

    // Reset all mocks
    vi.clearAllMocks();

    // Setup default mock behaviors
    mockIndexedDB.open.mockImplementation(() => {
      const request = { ...mockRequest };
      setTimeout(() => {
        if (request.onupgradeneeded) {
          mockDatabase.objectStoreNames.contains.mockReturnValue(false);
          request.result = mockDatabase;
          request.onupgradeneeded({ oldVersion: 12 });
          mockDatabase.objectStoreNames.contains.mockReturnValue(true);
        }
        if (request.onsuccess) {
          request.result = mockDatabase;
          request.onsuccess();
        }
      }, 0);
      return request;
    });

    mockDatabase.transaction.mockReturnValue(mockTransaction);
    mockTransaction.abort.mockImplementation(() => mockTransaction.onabort?.());
    mockTransaction.objectStore.mockImplementation((name: string) => {
      if (name !== 'personalState') return mockObjectStore;
      return {
        get: () => {
          const read: any = { result: undefined };
          setTimeout(() => {
            read.onsuccess?.();
            queueMicrotask(() => mockTransaction.oncomplete?.());
          }, 0);
          return read;
        }
      };
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('getFactionIndex', () => {
    it('should return faction index from IndexedDB', async () => {
      mockObjectStore.getAll.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = mockFactionIndex;
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getFactionIndex();

      expect(result).toEqual(mockFactionIndex);
      expect(mockObjectStore.getAll).toHaveBeenCalled();
    });

    it('should return null when no index exists', async () => {
      mockObjectStore.getAll.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = [];
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getFactionIndex();

      expect(result).toBeNull();
    });

    it('should return null on database error', async () => {
      mockIndexedDB.open.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.error = new Error('Database error');
          if (request.onerror) request.onerror();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getFactionIndex();

      expect(result).toBeNull();
    });
  });

  describe('setFactionIndex', () => {
    it('should store faction index in IndexedDB', async () => {
      mockObjectStore.clear.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(offlineStorage.setFactionIndex(mockFactionIndex)).resolves.toBeUndefined();

      expect(mockObjectStore.clear).toHaveBeenCalledTimes(1);
      expect(mockObjectStore.put).toHaveBeenCalledWith(mockFactionIndex[0]);
      expect(mockObjectStore.put).toHaveBeenCalledWith(mockFactionIndex[1]);
    });

    it('should throw error on storage failure', async () => {
      mockObjectStore.clear.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      let call = 0;
      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (call === 0) {
            request.error = new Error('Storage error');
            if (request.onerror) request.onerror();
          } else if (request.onsuccess) {
            request.onsuccess();
          }
          call += 1;
        }, 0);
        return request;
      });

      await expect(offlineStorage.setFactionIndex(mockFactionIndex)).rejects.toThrow();
    });
  });

  describe('getFactionManifest', () => {
    it('should return manifest from IndexedDB', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = mockManifest;
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getFactionManifest('space-marines');

      expect(result).toEqual(mockManifest);
      expect(mockObjectStore.get).toHaveBeenCalledWith('space-marines');
    });

    it('should return null when manifest does not exist', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = undefined;
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getFactionManifest('non-existent');

      expect(result).toBeNull();
    });
  });

  describe('setFactionManifest', () => {
    it('should store manifest in IndexedDB', async () => {
      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(
        offlineStorage.setFactionManifest('space-marines', mockManifest)
      ).resolves.toBeUndefined();

      expect(mockObjectStore.put).toHaveBeenCalledWith(mockManifest, 'space-marines');
    });
  });

  describe('datasheet operations', () => {
    it('should return datasheet from IndexedDB', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = mockFaction.datasheets[0];
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getDatasheet('captain');

      expect(result).toEqual(mockFaction.datasheets[0]);
      expect(mockObjectStore.get).toHaveBeenCalledWith('captain');
    });

    it('should store datasheet in IndexedDB', async () => {
      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(offlineStorage.setDatasheet(mockFaction.datasheets[0])).resolves.toBeUndefined();
      expect(mockObjectStore.put).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'captain' }),
        'captain'
      );
    });
  });

  describe('getAllCachedFactions', () => {
    it('should return list of cached factions', async () => {
      mockObjectStore.getAll
        .mockImplementationOnce(() => {
          const request = { ...mockRequest };
          setTimeout(() => {
            request.result = [mockManifest];
            if (request.onsuccess) request.onsuccess();
          }, 0);
          return request;
        })
        .mockImplementationOnce(() => {
          const request = { ...mockRequest };
          setTimeout(() => {
            request.result = mockFaction.datasheets;
            if (request.onsuccess) request.onsuccess();
          }, 0);
          return request;
        });

      const result = await offlineStorage.getAllCachedFactions();

      expect(result).toEqual([
        { id: 'SM', slug: 'space-marines', name: 'Space Marines', cachedDatasheets: 1 }
      ]);
    });
  });

  describe('getSettings', () => {
    it('should return settings from IndexedDB', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = mockSettings;
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getSettings();

      expect(result).toEqual(mergeSettingsWithDefaults(mockSettings));
      expect(mockObjectStore.get).toHaveBeenCalledWith('settings');
    });
  });

  describe('sync preference transactions', () => {
    let read: typeof mockRequest;
    let write: typeof mockRequest;
    beforeEach(() => {
      read = {
        ...mockRequest,
        result: { theme: 'dark', syncEnabled: true, syncProvider: 'google' }
      };
      write = { ...mockRequest };
      mockObjectStore.get.mockReturnValue(read);
      mockObjectStore.put.mockReturnValue(write);
    });
    it('preserves existing settings and waits for transaction commit', async () => {
      let settled = false;
      const pending = offlineStorage.setSyncEnabled(false).then(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
      read.onsuccess();
      await Promise.resolve();
      expect(mockObjectStore.put).toHaveBeenLastCalledWith(
        expect.objectContaining({ theme: 'dark', syncEnabled: false, syncProvider: 'google' }),
        'settings'
      );
      write.onsuccess?.();
      await Promise.resolve();
      expect(settled).toBe(false);
      mockTransaction.oncomplete();
      await pending;
      expect(settled).toBe(true);
    });
    it('commits activation and its provider together', async () => {
      read.result = { theme: 'dark', syncEnabled: false, syncProvider: 'keycloak' };
      const pending = offlineStorage.setSyncEnabled(true, 'google');
      await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
      read.onsuccess();
      expect(mockObjectStore.put).toHaveBeenLastCalledWith(
        expect.objectContaining({ syncEnabled: true, syncProvider: 'google' }),
        'settings'
      );
      mockTransaction.oncomplete();
      await pending;
    });
    it('rejects on abort after put success', async () => {
      const pending = offlineStorage.setSyncEnabled(true);
      const rejected = expect(pending).rejects.toBeDefined();
      await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
      read.onsuccess();
      write.onsuccess?.();
      mockTransaction.onabort();
      await rejected;
    });
    it('ordinary settings update preserves current syncEnabled', async () => {
      const pending = offlineStorage.setSettings({
        theme: 'light',
        syncEnabled: false,
        syncProvider: 'keycloak'
      });
      await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
      read.onsuccess();
      await Promise.resolve();
      expect(mockObjectStore.put).toHaveBeenLastCalledWith(
        expect.objectContaining({ theme: 'light', syncEnabled: true, syncProvider: 'google' }),
        'settings'
      );
      write.onsuccess?.();
      await pending;
    });
  });

  describe('setSettings', () => {
    it('should store settings in IndexedDB', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => request.onsuccess?.(), 0);
        return request;
      });
      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(offlineStorage.setSettings(mockSettings)).resolves.toBeUndefined();

      expect(mockObjectStore.put).toHaveBeenCalledWith(
        mergeSettingsWithDefaults(mockSettings),
        'settings'
      );
    });
  });

  describe('clearFactionData', () => {
    it('should clear cached factions from store', async () => {
      mockObjectStore.clear.mockClear();
      mockDatabase.transaction.mockClear();
      mockObjectStore.clear.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(offlineStorage.clearFactionData()).resolves.toBeUndefined();
      expect(mockDatabase.transaction).toHaveBeenCalledWith(
        ['factionIndex', 'factionManifests', 'datasheets'],
        'readwrite'
      );
      expect(mockObjectStore.clear).toHaveBeenCalledTimes(3);
    });
  });

  describe('data version operations', () => {
    it('should retrieve stored data version', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = 'legacy-version';
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const version = await offlineStorage.getDataVersion();

      expect(version).toBe('legacy-version');
      expect(mockObjectStore.get).toHaveBeenCalledWith('data-version');
    });

    it('should return null when data version is not set', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          request.result = undefined;
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const version = await offlineStorage.getDataVersion();

      expect(version).toBeNull();
    });

    it('should persist data version marker', async () => {
      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(offlineStorage.setDataVersion('next-version')).resolves.toBeUndefined();
      expect(mockObjectStore.put).toHaveBeenCalledWith('next-version', 'data-version');
    });

    it('should handle data version retrieval errors gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockTransaction.objectStore.mockImplementation(() => {
        throw new Error('Read failure');
      });

      const version = await offlineStorage.getDataVersion();
      expect(version).toBeNull();
      expect(consoleSpy).toHaveBeenCalledWith(
        'Failed to get data version from IndexedDB:',
        expect.any(Error)
      );

      consoleSpy.mockRestore();
      mockTransaction.objectStore.mockImplementation(() => mockObjectStore);
    });
  });

  describe('destroy', () => {
    it('should delete the database', async () => {
      mockIndexedDB.deleteDatabase.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(offlineStorage.destroy()).resolves.toBeUndefined();

      expect(mockDatabase.close).toHaveBeenCalled();
      expect(mockIndexedDB.deleteDatabase).toHaveBeenCalledWith('depot-offline');
    });
  });

  describe('Roster Operations', () => {
    const mockRoster: depot.Roster = {
      id: 'test-roster',
      name: 'Test Roster',
      factionId: 'SM',
      factionSlug: 'space-marines',
      faction: {
        id: 'SM',
        slug: 'space-marines',
        name: 'Space Marines',
        path: '/data/factions/space-marines/faction.json',
        datasheetCount: 50,
        detachmentCount: 4
      },
      dataVersion: null,
      detachments: [
        {
          id: 'test-detachment',
          slug: 'test-detachment',
          name: 'Test Detachment',
          legend: '',
          type: '',
          dp: '',
          forceDisposition: '',
          chapterDp: [],
          abilities: [],
          enhancements: [],
          stratagems: []
        }
      ],
      points: { current: 0, max: 2000 },
      warlordUnitId: null,
      units: [],
      enhancements: []
    };

    it('should save roster to IndexedDB', async () => {
      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(
        offlineStorage.saveRoster(mockRoster, { accountId: null, generation: 0 })
      ).resolves.toBeUndefined();
      expect(mockObjectStore.put).toHaveBeenCalledWith(
        expect.objectContaining({
          id: mockRoster.id,
          name: mockRoster.name,
          points: mockRoster.points,
          // Detachments are stored as references; the catalog copy is rehydrated.
          detachments: [
            { id: 'test-detachment', slug: 'test-detachment', name: 'Test Detachment' }
          ],
          createdAt: expect.any(String),
          updatedAt: expect.any(String)
        })
      );
    });

    it('stores unit ids and selections instead of the datasheet', async () => {
      mockObjectStore.put.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await offlineStorage.saveRoster(
        {
          ...mockRoster,
          units: [
            {
              id: 'unit-1',
              datasheet: mockFaction.datasheets[0],
              modelCost: { datasheetId: 'captain', line: '1', description: '1 model', cost: '80' },
              selectedWargear: []
            }
          ]
        },
        { accountId: null, generation: 0 }
      );

      const [saved] = mockObjectStore.put.mock.calls.at(-1) as [depot.StoredRoster];
      expect(saved.units[0].datasheet).toEqual({
        id: 'captain',
        slug: 'captain',
        name: 'Captain',
        factionSlug: 'space-marines'
      });
      expect(saved.units[0].modelCost.cost).toBe('80');
    });

    it('should get roster from IndexedDB', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest, result: mockRoster };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getRoster('test-roster');
      expect(result).toEqual(mockRoster);
      expect(mockObjectStore.get).toHaveBeenCalledWith('test-roster');
    });

    it('should return null when roster does not exist', async () => {
      mockObjectStore.get.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getRoster('non-existent');
      expect(result).toBeNull();
    });

    it('should get all rosters from IndexedDB', async () => {
      const mockRosters = [mockRoster, { ...mockRoster, id: 'roster-2' }];

      mockObjectStore.getAll.mockImplementation(() => {
        const request = { ...mockRequest, result: mockRosters };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getAllRosters();
      expect(result).toEqual(mockRosters);
    });

    it('should return empty array when no rosters exist', async () => {
      mockObjectStore.getAll.mockImplementation(() => {
        const request = { ...mockRequest, result: [] };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      const result = await offlineStorage.getAllRosters();
      expect(result).toEqual([]);
    });

    it('should delete roster from IndexedDB', async () => {
      mockObjectStore.delete.mockImplementation(() => {
        const request = { ...mockRequest };
        setTimeout(() => {
          if (request.onsuccess) request.onsuccess();
        }, 0);
        return request;
      });

      await expect(
        offlineStorage.deleteRoster('test-roster', { accountId: null, generation: 0 })
      ).resolves.toBeUndefined();
      expect(mockObjectStore.delete).toHaveBeenCalledWith('test-roster');
    });

    it('should handle roster save errors', async () => {
      mockObjectStore.put.mockImplementation(() => {
        throw new Error('Disk full');
      });

      await expect(
        offlineStorage.saveRoster(mockRoster, { accountId: null, generation: 0 })
      ).rejects.toThrow();
    });

    it('should handle roster retrieval errors gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // Mock a database transaction error
      mockTransaction.objectStore.mockImplementation(() => {
        throw new Error('DB Error');
      });

      const result = await offlineStorage.getRoster('error-roster');
      expect(result).toBeNull();
      expect(consoleSpy).toHaveBeenCalledWith(
        'Failed to get roster error-roster from IndexedDB:',
        expect.any(Error)
      );

      consoleSpy.mockRestore();
    });

    it('should handle getAllRosters errors gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // Mock a database transaction error
      mockTransaction.objectStore.mockImplementation(() => {
        throw new Error('DB Error');
      });

      const result = await offlineStorage.getAllRosters();
      expect(result).toEqual([]);
      expect(consoleSpy).toHaveBeenCalledWith(
        'Failed to get all rosters from IndexedDB:',
        expect.any(Error)
      );

      consoleSpy.mockRestore();
    });
  });
});

describe('personal state transactions', () => {
  let storage: typeof offlineStorage;
  let read: any;
  let tx: any;
  let put: ReturnType<typeof vi.fn>;
  const anonymous = { accountId: null, generation: 0 };
  beforeEach(async () => {
    vi.resetModules();
    storage = (await import('./offline-storage')).offlineStorage;
    read = {};
    put = vi.fn();
    tx = { objectStore: () => ({ get: () => read, put }), abort: vi.fn() };
    global.indexedDB = {
      open: vi.fn(() => {
        const request: any = {};
        queueMicrotask(() => {
          request.result = { transaction: () => tx };
          request.onsuccess();
        });
        return request;
      })
    } as any;
  });
  it('fails personal state reads instead of assuming anonymous', async () => {
    const pending = storage.getPersonalState();
    const rejected = expect(pending).rejects.toThrow('unavailable');
    await vi.waitFor(() => expect(read.onerror).toBeTypeOf('function'));
    read.error = new Error('unavailable');
    read.onerror();
    await rejected;
  });
  it('requires reconciliation for an existing attachment without proof', async () => {
    const phase = storage.getReconciliationPhase({ accountId: 'a', generation: 1 });
    await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
    read.onsuccess();
    await expect(phase).resolves.toBe('inventory');
  });
  it('waits for transaction completion before finishing account binding', async () => {
    let settled = false;
    const pending = storage
      .finishPersonalTransition(anonymous, 't', 'a', 'google')
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
    read.result = { ...anonymous, transitionId: 't' };
    read.onsuccess();
    // Settings read is queued in the same transaction.
    read.result = { theme: 'dark' };
    read.onsuccess();
    expect(put).toHaveBeenCalledWith(
      { accountId: 'a', generation: 1, transitionId: null },
      'current'
    );
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: 'dark',
        syncEnabled: true,
        syncProvider: 'google'
      }),
      'settings'
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    tx.oncomplete();
    expect(await pending).toEqual({ accountId: 'a', generation: 1 });
  });
  it('rejects direct account replacement', async () => {
    const pending = storage.finishPersonalTransition(
      { accountId: 'a', generation: 1 },
      't',
      'b',
      'google'
    );
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
    read.result = { accountId: 'a', generation: 1, transitionId: 't' };
    read.onsuccess();
    expect(put).not.toHaveBeenCalled();
    expect(tx.abort).toHaveBeenCalled();
    tx.onabort();
    await rejected;
  });
  it('aborts owner and settings together', async () => {
    const pending = storage.finishPersonalTransition(anonymous, 't', 'a', 'google');
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
    read.result = { ...anonymous, transitionId: 't' };
    read.onsuccess();
    tx.onabort();
    await rejected;
  });
  it('rejects an obsolete scope before put', async () => {
    const pending = storage.deleteRoster('old', anonymous);
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
    read.result = { accountId: 'a', generation: 1, transitionId: null };
    read.onsuccess();
    expect(put).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(tx.abort).toHaveBeenCalled());
    tx.onabort();
    await rejected;
  });
  it('preserves personal stores during version 13 upgrade', async () => {
    const clear = vi.fn();
    const remove = vi.fn();
    const db = { ...mockDatabase, objectStoreNames: { contains: () => true } };
    global.indexedDB.open = vi.fn(() => {
      const request: any = {};
      queueMicrotask(() => {
        request.result = db;
        request.transaction = { objectStore: () => ({ clear, delete: remove, get: () => ({}) }) };
        request.onupgradeneeded({ oldVersion: 12 });
        request.onsuccess();
      });
      return request;
    });
    db.transaction.mockReturnValue(tx);
    const pending = storage.getPersonalState();
    await vi.waitFor(() => expect(read.onsuccess).toBeTypeOf('function'));
    read.onsuccess();
    expect(await pending).toEqual({ ...anonymous, transitionId: null });
    expect(global.indexedDB.open).toHaveBeenCalledWith('depot-offline', 15);
    expect(clear).toHaveBeenCalledTimes(2); // Only the two public catalog stores.
    expect(remove).toHaveBeenCalledWith('data-version');
  });
});

describe('manual backup commit boundary', () => {
  const scope = { accountId: 'a', generation: 1 };
  const operationId = '12345678-1234-4123-8123-123456789abc';
  const body = JSON.stringify({
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    operationId,
    expectedRevision: null,
    roster: {
      id: 'r',
      name: 'R',
      factionId: 'SM',
      detachments: [],
      units: [],
      enhancements: [],
      points: { current: 0, max: 2000 }
    }
  });
  let storage: typeof offlineStorage;
  let tx: any;
  let writes: any[];
  let record: any;
  let transferGeneration: number;
  let local: any;
  let rows: any[];
  beforeEach(async () => {
    vi.resetModules();
    storage = (await import('./offline-storage')).offlineStorage;
    writes = [];
    record = undefined;
    transferGeneration = 0;
    rows = [];
    local = JSON.parse(body).roster;
    tx = {
      objectStore: (store: string) => ({
        openCursor: () => {
          const request: any = {};
          let index = 0;
          const next = () =>
            queueMicrotask(() => {
              const row = rows[index++];
              request.result = row ? { ...row, continue: next } : null;
              request.onsuccess();
            });
          next();
          return request;
        },
        get: (key: string) => {
          const request: any = {};
          queueMicrotask(() => {
            request.result =
              store === 'personalState'
                ? { ...scope, transitionId: null }
                : store === 'settings'
                  ? { syncEnabled: true }
                  : store === 'rosters'
                    ? local
                    : store === 'rosterSync'
                      ? structuredClone(record)
                      : store === 'syncControl' && key === 'current'
                        ? { transferGeneration }
                        : store === 'syncControl' &&
                            Array.isArray(key) &&
                            key[0] === 'initial-reconciliation'
                          ? { phase: 'complete' }
                          : undefined;
            request.onsuccess?.();
          });
          return request;
        },
        delete: (key: unknown) => {
          writes.push({ store, key, deleted: true });
        },
        add: (value: unknown, key: unknown) => {
          writes.push({ store, value, key, added: true });
          return {};
        },
        put: (value: unknown, key: unknown) => {
          writes.push({ store, value, key });
          return {};
        }
      }),
      abort: vi.fn(() => queueMicrotask(() => tx.onabort?.()))
    };
    global.indexedDB = {
      open: () => {
        const request: any = {};
        queueMicrotask(() => {
          request.result = { transaction: () => tx };
          request.onsuccess();
        });
        return request;
      }
    } as any;
  });
  it('rejects_remote_documents_and_obsolete_authorizations_before_writing', async () => {
    const { operationId: revision, expectedRevision: _, ...value } = JSON.parse(body);
    const document = { ...value, revision };
    const authorization = { kind: 'read' as const, scope, transferGeneration: 0 };
    await expect(
      storage.applyRemoteRoster(
        { ...document, schemaVersion: 2 },
        authorization,
        new AbortController().signal
      )
    ).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(
      storage.applyRemoteRoster(document, authorization, controller.signal)
    ).rejects.toThrow();
    for (const auth of [
      { ...authorization, scope: { accountId: 'b', generation: 1 } },
      { ...authorization, scope: { ...scope, generation: 2 } },
      { ...authorization, transferGeneration: 1 }
    ])
      await expect(
        storage.applyRemoteRoster(document, auth, new AbortController().signal)
      ).rejects.toMatchObject({ code: 'scope' });
    expect(writes).toHaveLength(0);
  });
  it('admission_requires_commit_and_aborts_without_confirmation', async () => {
    let resolved = false;
    const pending = storage.prepareRosterTransfer('r', body, scope, Date.now()).then((v) => {
      resolved = true;
      return v;
    });
    await vi.waitFor(() => expect(writes.length).toBe(2));
    expect(resolved).toBe(false);
    tx.oncomplete();
    expect((await pending).operationId).toBe(operationId);
    const aborted = storage.prepareRosterTransfer('r', body, scope, Date.now());
    const rejected = expect(aborted).rejects.toMatchObject({ code: 'storage' });
    await vi.waitFor(() => expect(writes.length).toBe(4));
    tx.onabort();
    await rejected;
  });
  it('admitsMultipleRostersOnceAndRejectsClosedOrForgedCycle', async () => {
    const signal = new AbortController().signal;
    let resolved = false;
    const pending = storage.beginRosterSyncCycle(scope, Date.now(), signal).then((cycle) => {
      resolved = true;
      return cycle;
    });
    await vi.waitFor(() => expect(writes.length).toBe(1));
    expect(resolved).toBe(false);
    tx.oncomplete();
    const cycle = await pending;
    for (let i = 0; i < 2; i++) {
      const attempt = storage.prepareRosterTransfer('r', body, scope, Date.now(), cycle);
      await vi.waitFor(() => expect(writes.length).toBe(i + 2));
      tx.oncomplete();
      expect((await attempt).body).toBe(body);
    }
    expect(writes.filter((w) => w.store === 'syncCycles')).toHaveLength(1);
    await expect(
      storage.prepareRosterTransfer('r', body, scope, Date.now(), { ...cycle })
    ).rejects.toThrow();
    storage.finishRosterSyncCycle(cycle);
    await expect(
      storage.prepareRosterTransfer('r', body, scope, Date.now(), cycle)
    ).rejects.toThrow();
  });
  it('does_not_start_settlement_with_an_aborted_signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      storage.settleRosterTransfer(
        { scope, transferGeneration: 0, id: 'r', operationId, body },
        { kind: 'confirmed', revision: operationId },
        controller.signal
      )
    ).rejects.toBeDefined();
    expect(writes).toHaveLength(0);
  });
  it('persists progress for the current scope', async () => {
    const read = storage.getRosterSyncProgress(scope);
    await vi.waitFor(() => expect(tx.oncomplete).toBeTypeOf('function'));
    await Promise.resolve();
    tx.oncomplete();
    expect(await read).toEqual({
      cursor: null,
      visitedCursors: [],
      lastExchangeAt: null,
      lastCycle: null
    });
    const authorization = await cycle();
    const update = storage.updateRosterSyncProgress(authorization, { cursor: 'page-2' });
    await vi.waitFor(() =>
      expect(writes).toContainEqual({
        store: 'syncControl',
        key: ['roster-progress', scope.accountId, scope.generation],
        value: { cursor: 'page-2', visitedCursors: [], lastExchangeAt: null, lastCycle: null }
      })
    );
    tx.oncomplete();
    await update;
  });
  it('rejects obsolete progress without resetting the quota', async () => {
    const controller = new AbortController();
    const authorization = await cycle(controller.signal);
    transferGeneration++;
    await expect(
      storage.updateRosterSyncProgress(authorization, { lastCycle: 'complete' })
    ).rejects.toMatchObject({ code: 'scope' });
    controller.abort();
    await expect(
      storage.updateRosterSyncProgress(authorization, { lastCycle: 'complete' })
    ).rejects.toMatchObject({ code: 'scope' });
    storage.finishRosterSyncCycle(authorization);
    await expect(
      storage.updateRosterSyncProgress(authorization, { lastCycle: 'complete' })
    ).rejects.toMatchObject({ code: 'scope' });
    expect(writes.map(({ store }) => store)).toEqual(['syncCycles']);
  });
  async function cycle(signal = new AbortController().signal) {
    const pending = storage.beginRosterSyncCycle(scope, Date.now(), signal);
    await vi.waitFor(() => expect(writes.length).toBe(1));
    tx.oncomplete();
    return pending;
  }
  const remote = (revision = operationId) =>
    ({
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision,
      roster: { ...JSON.parse(body).roster, name: 'Remote', updatedAt: '2020-01-01T00:00:00.000Z' }
    }) as any;
  const base = () => ({
    revision: operationId,
    pending: null,
    queued: null,
    blocked: false,
    rejection: null
  });
  async function receive(document: any, authorization: any) {
    writes.length = 0;
    const pending = storage.receiveRemoteRoster(document, '"get"', authorization);
    await vi.waitFor(() => expect(writes.some((w) => w.store === 'rosterSync')).toBe(true));
    tx.oncomplete();
    return pending;
  }
  it('receives creations replacements and markers without queueing local writes', async () => {
    const authorization = await cycle();
    local = null;
    expect(await receive(remote(), authorization)).toBe('applied');
    expect(writes.find((w) => w.store === 'rosters').value).toEqual(remote().roster);
    record = base();
    const revision = '22345678-1234-4123-8123-123456789abc';
    expect(await receive(remote(revision), authorization)).toBe('applied');
    expect(writes.find((w) => w.store === 'rosterSync').value).toMatchObject({
      revision,
      queued: null,
      remote: { etag: '"get"', revision }
    });
    expect(
      await receive(
        {
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          revision,
          id: 'r',
          deleted: true,
          updatedAt: null
        },
        authorization
      )
    ).toBe('applied');
    expect(writes.find((w) => w.store === 'rosters').deleted).toBe(true);
  });
  it('preserves local work and base while replacing the remote conflict candidate', async () => {
    const authorization = await cycle();
    record = { ...base(), queued: { kind: 'delete', updatedAt: null } };
    const revision = '22345678-1234-4123-8123-123456789abc';
    expect(await receive(remote(revision), authorization)).toBe('conflict');
    expect(writes).toHaveLength(1);
    expect(writes[0].value).toMatchObject({
      ...record,
      blocked: true,
      conflict: remote(revision),
      remote: { etag: '"get"', revision }
    });
    record = writes[0].value;
    expect(await receive(remote('32345678-1234-4123-8123-123456789abc'), authorization)).toBe(
      'conflict'
    );
    expect(writes[0].value.revision).toBe(operationId);
    expect(writes[0].value.conflict.revision).toBe('32345678-1234-4123-8123-123456789abc');
  });
  it('preserves unbased local documents and same-revision queued edits', async () => {
    const authorization = await cycle();
    expect(await receive(remote(), authorization)).toBe('unbased');
    expect(writes).toHaveLength(1);
    record = { ...base(), queued: { kind: 'upsert', roster: local } };
    expect(await receive(remote(), authorization)).toBe('unchanged');
    expect(writes).toHaveLength(1);
    expect(writes[0].value.queued).toEqual(record.queued);
  });
  it('clarifies frozen attempts by exact operation and body and retains the following edit', async () => {
    const authorization = await cycle();
    record = {
      ...base(),
      revision: null,
      pending: { operationId, body },
      queued: { kind: 'delete', updatedAt: null }
    };
    expect(await receive({ ...remote(), roster: JSON.parse(body).roster }, authorization)).toBe(
      'unchanged'
    );
    expect(writes.find(({ store }) => store === 'syncControl')?.value.lastExchangeAt).toBeTypeOf(
      'number'
    );
    expect(writes.find(({ store }) => store === 'rosterSync')?.value).toMatchObject({
      pending: null,
      revision: operationId,
      queued: record.queued
    });
    expect(await receive(remote(), authorization)).toBe('conflict');
    expect(writes.some(({ store }) => store === 'syncControl')).toBe(false);
    expect(writes[0].value).toMatchObject({
      pending: record.pending,
      rejection: 'operation_reused'
    });
    record.revision = '22345678-1234-4123-8123-123456789abc';
    record.pending.body = JSON.stringify({
      ...JSON.parse(body),
      expectedRevision: record.revision
    });
    expect(await receive(remote(record.revision), authorization)).toBe('uncertain');
    expect(writes[0].value.pending).toEqual(record.pending);
    expect(await receive(remote('32345678-1234-4123-8123-123456789abc'), authorization)).toBe(
      'conflict'
    );
    expect(writes[0].value.pending).toEqual(record.pending);
  });
  it('retires only blocked attempts proven inexecutable and preserves following work', async () => {
    const authorization = await cycle();
    const other = '32345678-1234-4123-8123-123456789abc';
    for (const queued of [null, { kind: 'delete', updatedAt: null }]) {
      record = {
        ...base(),
        revision: null,
        blocked: true,
        conflict: remote(other),
        pending: { operationId, body },
        queued
      };
      expect(await receive(remote(other), authorization)).toBe('conflict');
      expect(writes[0].value).toMatchObject({
        pending: null,
        revision: null,
        blocked: true,
        conflict: remote(other),
        queued: queued ?? { kind: 'upsert', roster: JSON.parse(body).roster }
      });
      expect(writes.some((w) => w.store === 'rosters')).toBe(false);
    }
    record = {
      ...base(),
      revision: null,
      blocked: true,
      conflict: remote(other),
      pending: { operationId, body },
      queued: null
    };
    expect(await receive({ ...remote(), roster: JSON.parse(body).roster }, authorization)).toBe(
      'conflict'
    );
    expect(writes.find(({ store }) => store === 'rosterSync')?.value).toMatchObject({
      pending: null,
      revision: operationId,
      blocked: true
    });
  });

  it('does not publish an aborted reception and invalidates cache after a T09 confirmation', async () => {
    const authorization = await cycle();
    record = {
      ...base(),
      revision: null,
      pending: { operationId, body },
      remote: { etag: '"old"', revision: 'old' }
    };
    writes.length = 0;
    const pending = storage.receiveRemoteRoster(remote(), '"get"', authorization);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'storage' });
    await vi.waitFor(() => expect(writes.length).toBe(1));
    tx.onabort();
    await rejected;
    writes.length = 0;
    const settlement = storage.settleRosterTransfer(
      { scope, transferGeneration: 0, id: 'r', operationId, body },
      { kind: 'confirmed', revision: operationId },
      authorization.signal
    );
    await vi.waitFor(() => expect(writes.length).toBe(1));
    tx.oncomplete();
    await settlement;
    expect(writes[0].value.remote).toBeUndefined();
  });

  async function snapshot() {
    const pending = storage.getRosterConflict('r', scope);
    await new Promise((resolve) => setTimeout(resolve, 0));
    tx.oncomplete();
    return pending;
  }
  async function resolve(snapshot: any, choice: any) {
    writes.length = 0;
    const pending = storage.resolveRosterConflict(snapshot, choice);
    await new Promise((resolve) => setTimeout(resolve, 0));
    tx.oncomplete();
    return pending;
  }
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false]
  ])(
    'accepts received versions without echoing them (remote=%s local=%s)',
    async (present, localPresent) => {
      if (!localPresent) local = null;
      const { roster: _, ...envelope } = remote();
      const document = present
        ? remote()
        : { ...envelope, id: 'r', deleted: true, updatedAt: null };
      record = {
        ...base(),
        blocked: true,
        conflict: document,
        queued: { kind: 'delete', updatedAt: null },
        remote: { etag: '"get"', revision: operationId }
      };
      const shown = await snapshot();
      expect(await resolve(shown, { kind: 'server' })).toEqual({
        kind: 'resolved',
        copyId: null,
        queued: false
      });
      expect(writes.find((w) => w.store === 'rosters')).toMatchObject(
        present ? { value: document.roster } : { deleted: true }
      );
      expect(writes.find((w) => w.store === 'rosterSync').value).toEqual({
        ...base(),
        ...(present ? {} : { deletion: { revision: operationId, updatedAt: null } }),
        remote: record.remote
      });
    }
  );
  it.each([true, false])(
    'keeps local content and deletion dates against the chosen revision (present=%s)',
    async (present) => {
      if (!present) local = null;
      const updatedAt = '2020-01-01T00:00:00Z';
      record = {
        ...base(),
        blocked: true,
        conflict: remote(),
        queued: { kind: 'delete', updatedAt }
      };
      const shown = await snapshot();
      expect(await resolve(shown, { kind: 'local' })).toEqual({
        kind: 'resolved',
        copyId: null,
        queued: true
      });
      expect(writes.some((w) => w.store === 'rosters')).toBe(false);
      expect(writes.find((w) => w.store === 'rosterSync').value).toMatchObject({
        ...base(),
        queued: present ? { kind: 'upsert', roster: local } : { kind: 'delete', updatedAt }
      });
    }
  );
  it('queues local recreation against the received deletion revision without changing dates', async () => {
    const { roster: _, ...envelope } = remote();
    record = {
      ...base(),
      revision: null,
      blocked: true,
      conflict: { ...envelope, id: 'r', deleted: true, updatedAt: null }
    };
    const shown = await snapshot();
    expect(await resolve(shown, { kind: 'local' })).toMatchObject({
      kind: 'resolved',
      queued: true
    });
    expect(writes.find((w) => w.store === 'rosterSync').value).toMatchObject({
      revision: operationId,
      pending: null,
      queued: { kind: 'upsert', roster: local }
    });
    expect(writes.some((w) => w.store === 'rosters')).toBe(false);
  });
  it.each([true, false])(
    'copies local work while accepting a remote list or marker (present=%s)',
    async (present) => {
      const { roster: _, ...envelope } = remote();
      const document = present
        ? remote()
        : { ...envelope, id: 'r', deleted: true, updatedAt: null };
      record = { ...base(), blocked: true, conflict: document };
      const result = await resolve(await snapshot(), { kind: 'both', copyName: 'R (conflict)' });
      expect(result).toMatchObject({ kind: 'resolved', queued: true });
      const copy = writes.find((w) => w.store === 'rosters' && w.added).value;
      expect(copy).toMatchObject({ name: 'R (conflict)', points: local.points });
      expect(copy.id).not.toBe('r');
      expect(writes.find((w) => w.store === 'rosterSync' && w.added).value).toMatchObject({
        revision: null,
        pending: null,
        blocked: false,
        queued: { kind: 'upsert', roster: { id: copy.id } }
      });
      expect(writes.find((w) => w.store === 'rosters' && !w.added)).toMatchObject(
        present ? { value: document.roster } : { deleted: true }
      );
      local = null;
      expect(await resolve(await snapshot(), { kind: 'both', copyName: 'Invalid' })).toEqual({
        kind: 'stale'
      });
      expect(writes).toEqual([]);
    }
  );
  it('rejects a changed local document or tracking without publishing a choice', async () => {
    record = { ...base(), blocked: true, conflict: remote() };
    const shown = await snapshot();
    local = { ...local, name: 'Edited elsewhere' };
    expect(await resolve(shown, { kind: 'local' })).toEqual({ kind: 'stale' });
    expect(writes).toEqual([]);
    local = shown!.local;
    record.queued = { kind: 'delete', updatedAt: null };
    expect(await resolve(shown, { kind: 'server' })).toEqual({ kind: 'stale' });
    expect(writes).toEqual([]);
  });
  it('prepares only an exact blocked replay in an admitted cycle', async () => {
    const authorization = await cycle();
    const revision = '22345678-1234-4123-8123-123456789abc';
    const frozen = {
      operationId,
      body: JSON.stringify({ ...JSON.parse(body), expectedRevision: revision })
    };
    record = { ...base(), blocked: true, conflict: remote(revision), pending: frozen };
    writes.length = 0;
    const prepared = storage.prepareRosterConflictReplay('r', frozen, authorization);
    await new Promise((resolve) => setTimeout(resolve, 0));
    tx.oncomplete();
    expect(await prepared).toMatchObject({ ...frozen, id: 'r', scope });
    expect(writes).toEqual([]);
    await expect(
      storage.prepareRosterConflictReplay('r', { ...frozen, body }, authorization)
    ).rejects.toMatchObject({ code: 'stale_base' });
    record.rejection = 'operation_reused';
    await expect(
      storage.prepareRosterConflictReplay('r', frozen, authorization)
    ).rejects.toMatchObject({ code: 'stale_base' });
  });
  it('rejects stale conflict even with identical content', async () => {
    record = { ...base(), blocked: true, conflict: remote() };
    const shown = await snapshot();
    record.conflict.revision = '22345678-1234-4123-8123-123456789abc';
    expect(await resolve(shown, { kind: 'server' })).toEqual({ kind: 'stale' });
    expect(writes).toEqual([]);
  });
  it('does not resolve pending or reused operations', async () => {
    for (const extra of [{ pending: { operationId, body } }, { rejection: 'operation_reused' }]) {
      record = { ...base(), blocked: true, conflict: remote(), ...extra };
      expect(await resolve(await snapshot(), { kind: 'server' })).toEqual({
        kind: extra.pending ? 'clarification_required' : 'anomaly'
      });
      expect(writes).toEqual([]);
    }
  });

  it('reads conflicts for the current attachment even without local rosters', async () => {
    rows = [
      { key: ['a', 1, 'deleted'], value: { ...base(), conflict: remote() } },
      { key: ['b', 1, 'foreign'], value: { ...base(), conflict: remote() } },
      { key: ['a', 2, 'stale'], value: { ...base(), conflict: remote() } },
      { key: ['a', 1, 'legacy'], value: base() }
    ];
    let resolved = false;
    const pending = storage.getRosterConflicts(scope).then((value) => {
      resolved = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    tx.oncomplete();
    expect(await pending).toEqual([{ id: 'deleted', document: remote() }]);
  });
});
