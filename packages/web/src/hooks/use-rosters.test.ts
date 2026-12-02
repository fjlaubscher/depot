import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { depot } from '@depot/core';
import useRosters from './use-rosters';
import { drainPersonalEditors, notifySyncState } from '@/data/personal-session';
import i18n from '@/i18n';
import { createMockRoster, mockDatasheet, mockDetachment, mockRoster } from '@/test/mock-data';

vi.mock('@/data/personal-session', () => {
  const listeners = new Set<() => void>();
  const snapshot = { status: 'ready', scope: { accountId: 'a', generation: 1 }, error: null };
  return {
    getPersonalSession: () => snapshot,
    subscribePersonalSession: () => () => {},
    drainPersonalEditors: vi.fn().mockResolvedValue(undefined),
    runPersonalTask: async (_: unknown, work: () => Promise<unknown>) => work(),
    isCurrentPersonalScope: () => true,
    subscribeSyncState: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notifySyncState: () => listeners.forEach((listener) => listener())
  };
});

// Mock offline storage using vi.hoisted for proper scoping
const mockOfflineStorage = vi.hoisted(() => ({
  getAllRosters: vi.fn(),
  getRosterConflicts: vi.fn().mockResolvedValue([]),
  getRosterConflict: vi.fn(),
  resolveRosterConflict: vi.fn(),
  saveRoster: vi.fn(),
  deleteRoster: vi.fn()
}));

vi.mock('../data/offline-storage', () => ({
  offlineStorage: mockOfflineStorage
}));

// The roster load path rehydrates units from the catalog.
const mockCatalog = vi.hoisted(() => ({
  getDatasheet: vi.fn().mockResolvedValue(null),
  getFactionManifest: vi.fn().mockResolvedValue(null)
}));

vi.mock('@/contexts/factions/context', () => ({
  useFactionsContext: () => mockCatalog
}));

describe('useRosters', () => {
  it('drains editors before recording a local choice and refreshes only after commit', async () => {
    mockOfflineStorage.getAllRosters.mockResolvedValue([]);
    const { result } = renderHook(() => useRosters());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const snapshot = {
      scope: { accountId: 'a', generation: 1 },
      id: 'r',
      local: null,
      record: {}
    } as any;
    mockOfflineStorage.getRosterConflict.mockResolvedValue(snapshot);
    expect(await result.current.getConflict('r')).toEqual(snapshot);
    mockOfflineStorage.resolveRosterConflict.mockResolvedValue({ kind: 'stale' });
    const reads = mockOfflineStorage.getAllRosters.mock.calls.length;
    await act(async () => {
      await result.current.resolveConflict(snapshot, { kind: 'server' });
    });
    expect(mockOfflineStorage.getAllRosters).toHaveBeenCalledTimes(reads);
    expect(vi.mocked(drainPersonalEditors).mock.invocationCallOrder[0]).toBeLessThan(
      mockOfflineStorage.resolveRosterConflict.mock.invocationCallOrder[0]
    );
    mockOfflineStorage.resolveRosterConflict.mockResolvedValue({
      kind: 'resolved',
      queued: true,
      copyId: null
    });
    await act(async () => {
      await result.current.resolveConflict(snapshot, { kind: 'local' });
    });
    expect(mockOfflineStorage.getAllRosters).toHaveBeenCalledTimes(reads + 1);
  });
  it('refreshes conflict metadata after commits and unsubscribes on unmount', async () => {
    mockOfflineStorage.getAllRosters.mockResolvedValue([]);
    const { result, unmount } = renderHook(() => useRosters());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const conflicts = [{ id: 'deleted', document: { revision: 'remote' } }];
    mockOfflineStorage.getRosterConflicts.mockResolvedValue(conflicts);
    await act(async () => notifySyncState());
    await waitFor(() => expect(result.current.conflicts).toEqual(conflicts));
    const calls = mockOfflineStorage.getAllRosters.mock.calls.length;
    unmount();
    act(() => notifySyncState());
    expect(mockOfflineStorage.getAllRosters).toHaveBeenCalledTimes(calls);
    mockOfflineStorage.getRosterConflicts.mockResolvedValue([]);
  });
  it('reports conflict storage errors instead of a successful empty result', async () => {
    mockOfflineStorage.getAllRosters.mockResolvedValue([]);
    mockOfflineStorage.getRosterConflicts.mockRejectedValueOnce(Error('Conflict read failed'));
    const { result } = renderHook(() => useRosters());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('Conflict read failed');
  });
  it('names a new duplicate in the current language without renaming it later', async () => {
    const source = createMockRoster({ name: 'Ma liste d’essai' });
    mockOfflineStorage.getAllRosters.mockResolvedValue([source]);
    mockOfflineStorage.saveRoster.mockResolvedValue(undefined);
    const { result } = renderHook(() => useRosters());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => i18n.changeLanguage('fr'));
    let copy!: depot.Roster;
    await act(async () => {
      copy = await result.current.duplicateRoster(source);
    });
    expect(copy.name).toBe('Ma liste d’essai (Copie)');
    expect(copy.id).not.toBe(source.id);
    await act(() => i18n.changeLanguage('en'));
    expect(copy.name).toBe('Ma liste d’essai (Copie)');
    expect(source.name).toBe('Ma liste d’essai');
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockCatalog.getDatasheet.mockResolvedValue(mockDatasheet);
    mockCatalog.getFactionManifest.mockResolvedValue({
      id: 'SM',
      slug: 'space-marines',
      name: 'Space Marines',
      link: '',
      datasheets: [],
      detachments: [mockDetachment],
      datasheetCount: 0,
      detachmentCount: 1
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should initialize with loading state', () => {
    mockOfflineStorage.getAllRosters.mockImplementation(() => new Promise(() => {})); // Never resolves

    const { result } = renderHook(() => useRosters());

    expect(result.current.loading).toBe(true);
    expect(result.current.rosters).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it('should load rosters successfully', async () => {
    const mockRosters = [
      createMockRoster({ id: 'roster-1', name: 'Space Marines' }),
      createMockRoster({ id: 'roster-2', name: 'Imperial Guard', factionId: 'IG' })
    ];

    mockOfflineStorage.getAllRosters.mockResolvedValue(mockRosters);

    const { result } = renderHook(() => useRosters());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.rosters).toEqual(mockRosters);
    expect(result.current.error).toBeNull();
    expect(mockOfflineStorage.getAllRosters).toHaveBeenCalledTimes(1);
  });

  it('should handle loading errors', async () => {
    const error = new Error('Storage error');
    mockOfflineStorage.getAllRosters.mockRejectedValue(error);

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { result } = renderHook(() => useRosters());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.rosters).toEqual([]);
    expect(result.current.error).toBe('Storage error');
    expect(consoleSpy).toHaveBeenCalledWith(error);

    consoleSpy.mockRestore();
  });

  it('should handle non-Error exceptions', async () => {
    mockOfflineStorage.getAllRosters.mockRejectedValue('String error');

    const { result } = renderHook(() => useRosters());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).toBe('Unknown error');
  });

  it('should delete roster and reload list', async () => {
    const rosterToKeep = createMockRoster({ id: 'keep-me' });
    const rosterToDelete = createMockRoster({ id: 'delete-me' });
    const initialRosters = [rosterToKeep, rosterToDelete];
    const rostersAfterDelete = [rosterToKeep];

    mockOfflineStorage.getAllRosters
      .mockResolvedValueOnce(initialRosters)
      .mockResolvedValueOnce(rostersAfterDelete);
    mockOfflineStorage.deleteRoster.mockResolvedValue(undefined);

    const { result } = renderHook(() => useRosters());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.rosters).toEqual(initialRosters);

    await act(async () => {
      await result.current.deleteRoster('delete-me');
    });

    expect(mockOfflineStorage.deleteRoster).toHaveBeenCalledWith('delete-me', {
      accountId: 'a',
      generation: 1
    });
    expect(result.current.rosters).toEqual(rostersAfterDelete);
  });

  it('should duplicate roster with new identifiers and reload list', async () => {
    const originalRoster = createMockRoster({ id: 'original-roster', name: 'Original Roster' });
    let duplicatedRoster: depot.Roster | null = null;

    mockOfflineStorage.getAllRosters
      .mockResolvedValueOnce([originalRoster])
      .mockImplementationOnce(async () => {
        if (!duplicatedRoster) {
          throw new Error('Duplicate roster was not saved');
        }
        return [originalRoster, duplicatedRoster];
      });

    mockOfflineStorage.saveRoster.mockImplementation(async (roster) => {
      duplicatedRoster = roster;
    });

    const { result } = renderHook(() => useRosters());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      const createdDuplicate = await result.current.duplicateRoster(originalRoster);
      expect(createdDuplicate).toEqual(duplicatedRoster);
    });

    expect(duplicatedRoster).not.toBeNull();
    if (!duplicatedRoster) {
      throw new Error('Duplicate roster was not created');
    }
    const created: depot.Roster = duplicatedRoster;
    expect(created.id).not.toBe(originalRoster.id);
    expect(created.name).toBe('Original Roster (Copy)');
    expect(created.units[0]?.id).not.toBe(originalRoster.units[0]?.id);
    expect(mockOfflineStorage.saveRoster).toHaveBeenCalledWith(created, {
      accountId: 'a',
      generation: 1
    });
    expect(result.current.rosters).toEqual([originalRoster, created]);
  });

  it('should reload list after each operation', async () => {
    const roster = mockRoster;
    mockOfflineStorage.getAllRosters.mockResolvedValue([]);
    mockOfflineStorage.saveRoster.mockResolvedValue(undefined);
    mockOfflineStorage.deleteRoster.mockResolvedValue(undefined);

    const { result } = renderHook(() => useRosters());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(mockOfflineStorage.getAllRosters).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.deleteRoster('roster-id');
    });
    expect(mockOfflineStorage.getAllRosters).toHaveBeenCalledTimes(2);

    await act(async () => {
      await result.current.duplicateRoster(roster);
    });
    expect(mockOfflineStorage.getAllRosters).toHaveBeenCalledTimes(3);
  });

  it('should handle empty roster list', async () => {
    mockOfflineStorage.getAllRosters.mockResolvedValue([]);

    const { result } = renderHook(() => useRosters());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.rosters).toEqual([]);
    expect(result.current.error).toBeNull();
  });
});
