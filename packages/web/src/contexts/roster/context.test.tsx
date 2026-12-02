import * as personalRuntime from '@/data/personal-session';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { RosterProvider, useRoster } from './context';
import { createMockRoster } from '@/test/mock-data';
import i18n from '@/i18n';

// Mock offline storage using vi.hoisted for proper scoping
const mockOfflineStorage = vi.hoisted(() => ({
  getRosterEditorSnapshot: vi.fn(),
  getRoster: vi.fn(),
  getRosterStrict: vi.fn(),
  saveRoster: vi.fn()
}));

const mockToastContext = vi.hoisted(() => ({
  showToast: vi.fn(),
  removeToast: vi.fn()
}));

vi.mock('../../data/offline-storage', () => ({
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

vi.mock('@/contexts/toast/context', () => ({
  useToast: () => ({
    state: { toasts: [] },
    showToast: mockToastContext.showToast,
    removeToast: mockToastContext.removeToast
  })
}));

beforeEach(() => {
  mockOfflineStorage.getRosterEditorSnapshot.mockImplementation(async (id: string) => ({
    roster: await mockOfflineStorage.getRoster(id),
    revision: null
  }));
});

// Test component to consume the context
const TestComponent = ({ rosterId: _rosterId }: { rosterId?: string }) => {
  const { state, createRoster } = useRoster();

  const handleCreateRoster = () => {
    const newId = createRoster({
      name: 'Test Roster',
      factionId: 'SM',
      factionSlug: 'space-marines',
      faction: {
        id: 'SM',
        slug: 'space-marines',
        name: 'Space Marines',
        path: '/data/space-marines.json',
        datasheetCount: 50,
        detachmentCount: 4
      },
      maxPoints: 2000,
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
      ]
    });
    return newId;
  };

  return (
    <div>
      <div data-testid="roster-id">{state.id}</div>
      <div data-testid="roster-name">{state.name}</div>
      <div data-testid="roster-faction">{state.faction?.name}</div>
      <div data-testid="roster-points">
        {state.points.current}/{state.points.max}
      </div>
      <button data-testid="create-roster" onClick={handleCreateRoster}>
        Create Roster
      </button>
    </div>
  );
};

// Test wrapper with RosterProvider
const TestWrapper = ({ rosterId, children }: { rosterId?: string; children: ReactNode }) => (
  <RosterProvider rosterId={rosterId}>{children}</RosterProvider>
);

it('does not auto-save an unchanged hydrated roster', async () => {
  mockOfflineStorage.getRoster.mockResolvedValue(createMockRoster());
  mockOfflineStorage.saveRoster.mockResolvedValue(undefined);
  render(
    <TestWrapper rosterId="existing">
      <TestComponent />
    </TestWrapper>
  );
  await waitFor(() => expect(screen.getByTestId('roster-name').textContent).not.toBe(''));
  expect(mockOfflineStorage.saveRoster).not.toHaveBeenCalled();
});

describe('RosterProvider', () => {
  it('does not write a settled roster again just because the language changes', async () => {
    mockOfflineStorage.getRoster.mockResolvedValue(createMockRoster());
    mockOfflineStorage.saveRoster.mockResolvedValue(undefined);
    render(
      <TestWrapper rosterId="test">
        <TestComponent />
      </TestWrapper>
    );
    await waitFor(() => expect(screen.getByTestId('roster-name').textContent).not.toBe(''));
    await act(async () => screen.getByTestId('create-roster').click());
    await waitFor(() => expect(mockOfflineStorage.saveRoster).toHaveBeenCalledTimes(1));
    await act(() => i18n.changeLanguage('fr'));
    expect(mockOfflineStorage.saveRoster).toHaveBeenCalledTimes(1);
  });
  it('does not save again on language change and reports a delayed save failure in the current language', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockOfflineStorage.getRoster.mockResolvedValue(createMockRoster());
    let rejectSave!: (error: Error) => void;
    mockOfflineStorage.saveRoster.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectSave = reject;
        })
    );
    render(
      <TestWrapper rosterId="test">
        <TestComponent />
      </TestWrapper>
    );
    await waitFor(() => expect(screen.getByTestId('roster-name').textContent).not.toBe(''));
    await act(async () => screen.getByTestId('create-roster').click());
    await waitFor(() => expect(mockOfflineStorage.saveRoster).toHaveBeenCalledTimes(1));
    await act(() => i18n.changeLanguage('fr'));
    expect(mockOfflineStorage.saveRoster).toHaveBeenCalledTimes(1);
    await act(async () => {
      rejectSave(new Error('disk'));
    });
    expect(mockToastContext.showToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Les modifications peuvent ne pas être enregistrées. Veuillez réessayer.'
      })
    );
    consoleSpy.mockRestore();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should initialize with empty roster state', () => {
    render(
      <TestWrapper>
        <TestComponent />
      </TestWrapper>
    );

    expect(screen.getByTestId('roster-id')).toHaveTextContent('');
    expect(screen.getByTestId('roster-name')).toHaveTextContent('');
    expect(screen.getByTestId('roster-faction')).toBeEmptyDOMElement();
    expect(screen.getByTestId('roster-points')).toHaveTextContent('0/2000');
  });

  it('should load roster from storage when rosterId is provided', async () => {
    const testRoster = createMockRoster({
      id: 'test-roster-id',
      name: 'Test Roster',
      points: { current: 500, max: 2000 }
    });

    mockOfflineStorage.getRoster.mockResolvedValue(testRoster);

    render(
      <TestWrapper rosterId="test-roster-id">
        <TestComponent rosterId="test-roster-id" />
      </TestWrapper>
    );

    await waitFor(() => {
      expect(screen.getByTestId('roster-id')).toHaveTextContent('test-roster-id');
      expect(screen.getByTestId('roster-name')).toHaveTextContent('Test Roster');
      expect(screen.getByTestId('roster-faction')).toHaveTextContent('Space Marines');
      // persisted total should be normalised via calculateTotalPoints
      expect(screen.getByTestId('roster-points')).toHaveTextContent('80/2000');
    });

    expect(mockOfflineStorage.getRoster).toHaveBeenCalledWith('test-roster-id');
  });

  it('should handle storage errors gracefully when loading roster', async () => {
    const error = new Error('Storage error');
    mockOfflineStorage.getRoster.mockRejectedValue(error);

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <TestWrapper rosterId="test-roster-id">
        <TestComponent rosterId="test-roster-id" />
      </TestWrapper>
    );

    // Should remain in initial state on error
    await waitFor(() => {
      expect(screen.getByTestId('roster-id')).toHaveTextContent('');
    });

    expect(mockOfflineStorage.getRoster).toHaveBeenCalledWith('test-roster-id');
    expect(consoleSpy).toHaveBeenCalledWith('Failed to load roster:', error);

    consoleSpy.mockRestore();
  });

  it('should create new roster with generated ID', async () => {
    render(
      <TestWrapper>
        <TestComponent />
      </TestWrapper>
    );

    act(() => {
      screen.getByTestId('create-roster').click();
    });

    await waitFor(() => {
      expect(screen.getByTestId('roster-name')).toHaveTextContent('Test Roster');
      expect(screen.getByTestId('roster-faction')).toHaveTextContent('Space Marines');
      expect(screen.getByTestId('roster-points')).toHaveTextContent('0/2000');
    });

    // Should have generated a UUID
    const rosterId = screen.getByTestId('roster-id').textContent;
    expect(rosterId).toBeTruthy();
    expect(rosterId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('should auto-save roster changes to storage', async () => {
    render(
      <TestWrapper>
        <TestComponent />
      </TestWrapper>
    );

    act(() => {
      screen.getByTestId('create-roster').click();
    });

    await waitFor(() => {
      expect(mockOfflineStorage.saveRoster).toHaveBeenCalled();
    });

    const savedRoster = mockOfflineStorage.saveRoster.mock.calls[0][0];
    expect(savedRoster).toMatchObject({
      name: 'Test Roster',
      factionId: 'SM',
      factionSlug: 'space-marines',
      points: { current: 0, max: 2000 }
    });
  });

  it('should not save initial empty state', () => {
    render(
      <TestWrapper>
        <TestComponent />
      </TestWrapper>
    );

    // Should not save immediately since state.id is empty
    expect(mockOfflineStorage.saveRoster).not.toHaveBeenCalled();
  });

  it('should surface auto-save failures via toast notifications', async () => {
    const error = new Error('IndexedDB write failure');
    mockOfflineStorage.saveRoster.mockRejectedValueOnce(error);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <TestWrapper>
        <TestComponent />
      </TestWrapper>
    );

    act(() => {
      screen.getByTestId('create-roster').click();
    });

    await waitFor(() => {
      expect(mockToastContext.showToast).toHaveBeenCalledWith({
        type: 'error',
        title: 'Failed to save roster',
        message: 'Changes may not be saved. Please try again.'
      });
    });

    expect(mockOfflineStorage.saveRoster).toHaveBeenCalledTimes(1);
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to auto-save roster'),
      error
    );

    consoleSpy.mockRestore();
  });
});

it('saves the same generated unit id that the editor displays', async () => {
  let editor!: ReturnType<typeof useRoster>;
  const Capture = () => {
    editor = useRoster();
    return null;
  };
  mockOfflineStorage.saveRoster.mockResolvedValue(undefined);
  render(
    <TestWrapper>
      <Capture />
    </TestWrapper>
  );
  const roster = createMockRoster();
  await act(async () => editor.setRoster({ ...roster, units: [] }));
  const unit = roster.units[0];
  await act(async () => editor.addUnit(unit.datasheet, unit.modelCost));
  await waitFor(() =>
    expect(mockOfflineStorage.saveRoster).toHaveBeenLastCalledWith(
      expect.objectContaining({
        units: [expect.objectContaining({ id: editor.state.units[0].id })]
      }),
      { accountId: null, generation: 0 },
      expect.anything()
    )
  );
});

it('preserves the latest edit when binding starts before the next render', async () => {
  let editor!: ReturnType<typeof useRoster>;
  let flush!: () => Promise<void>;
  const registration = vi
    .spyOn(personalRuntime, 'registerPersonalEditor')
    .mockImplementation((fn) => {
      flush = fn;
      return () => {};
    });
  const Capture = () => {
    editor = useRoster();
    return null;
  };
  mockOfflineStorage.saveRoster.mockResolvedValue(undefined);
  render(
    <TestWrapper>
      <Capture />
    </TestWrapper>
  );
  await act(async () => editor.setRoster(createMockRoster()));
  const save = Promise.withResolvers<void>();
  mockOfflineStorage.saveRoster.mockReturnValueOnce(save.promise);
  let finished = false;
  let drained!: Promise<void>;
  act(() => {
    editor.updateRosterDetails({ name: 'Last edit', detachments: [], maxPoints: 2000 });
    drained = flush().then(() => {
      finished = true;
    });
  });
  await waitFor(() =>
    expect(mockOfflineStorage.saveRoster).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'Last edit' }),
      { accountId: null, generation: 0 },
      expect.anything()
    )
  );
  expect(finished).toBe(false);
  await act(async () => {
    save.resolve();
    await drained;
  });
  expect(finished).toBe(true);
  registration.mockRestore();
});

it('flushRoster waits for the current save and propagates its failure without resaving', async () => {
  let api!: ReturnType<typeof useRoster>;
  const Capture = () => {
    api = useRoster();
    return null;
  };
  let rejectSave!: (error: Error) => void;
  mockOfflineStorage.saveRoster.mockImplementation(
    () =>
      new Promise<void>((_, reject) => {
        rejectSave = reject;
      })
  );
  render(
    <TestWrapper>
      <Capture />
    </TestWrapper>
  );
  act(() => api.setRoster(createMockRoster()));
  await waitFor(() => expect(mockOfflineStorage.saveRoster).toHaveBeenCalled());
  const pending = api.flushRoster();
  const rejected = expect(pending).rejects.toThrow('disk');
  await act(async () => {
    rejectSave(Error('disk'));
    await rejected;
  });
  expect(mockOfflineStorage.saveRoster).toHaveBeenCalledTimes(1);
});

it('reloads committed remote changes without saving and disables a remotely deleted editor', async () => {
  let notify!: Parameters<typeof personalRuntime.subscribeSyncState>[0];
  const unsubscribe = vi.fn();
  vi.spyOn(personalRuntime, 'subscribeSyncState').mockImplementation((listener) => {
    notify = listener;
    return unsubscribe;
  });
  mockOfflineStorage.getRoster.mockResolvedValue(createMockRoster({ name: 'Original' }));
  mockOfflineStorage.getRosterStrict.mockResolvedValue(createMockRoster({ name: 'Remote' }));
  mockOfflineStorage.saveRoster.mockClear();
  const { result, unmount } = renderHook(() => useRoster(), {
    wrapper: ({ children }) => <RosterProvider rosterId="r">{children}</RosterProvider>
  });
  await waitFor(() => expect(result.current.state.name).toBe('Original'));
  mockOfflineStorage.getRosterEditorSnapshot.mockImplementation(async (id: string) => ({
    roster: await mockOfflineStorage.getRosterStrict(id),
    revision: null
  }));
  await act(async () => notify('refresh'));
  await waitFor(() => expect(result.current.state.name).toBe('Remote'));
  expect(mockOfflineStorage.saveRoster).not.toHaveBeenCalled();
  mockOfflineStorage.getRosterStrict.mockResolvedValue(null);
  await act(async () => notify('refresh'));
  await waitFor(() => expect(result.current.state.id).toBe(''));
  expect(() => result.current.updateRosterDetails({ name: 'Resurrected' } as any)).toThrow();
  expect(mockOfflineStorage.saveRoster).not.toHaveBeenCalled();
  unmount();
  expect(unsubscribe).toHaveBeenCalled();
});
it('retains a new local edit and its original storage snapshot during remote hydration', async () => {
  let notify!: Parameters<typeof personalRuntime.subscribeSyncState>[0];
  vi.spyOn(personalRuntime, 'subscribeSyncState').mockImplementation((listener) => {
    notify = listener;
    return () => {};
  });
  mockOfflineStorage.getRoster.mockResolvedValue(createMockRoster({ name: 'Original' }));
  let release!: (value: any) => void;
  mockOfflineStorage.getRosterStrict.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  mockOfflineStorage.saveRoster.mockClear();
  const { result } = renderHook(() => useRoster(), {
    wrapper: ({ children }) => <RosterProvider rosterId="r">{children}</RosterProvider>
  });
  await waitFor(() => expect(result.current.state.name).toBe('Original'));
  mockOfflineStorage.getRosterEditorSnapshot.mockImplementation(async (id: string) => ({
    roster: await mockOfflineStorage.getRosterStrict(id),
    revision: null
  }));
  act(() => notify('refresh'));
  await waitFor(() => expect(release).toBeDefined());
  act(() => result.current.updateRosterDetails({ name: 'Local edit' } as any));
  await act(async () => release(null));
  expect(result.current.state.name).toBe('Local edit');
  expect(mockOfflineStorage.saveRoster).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'Local edit' }),
    expect.anything(),
    expect.objectContaining({ roster: expect.objectContaining({ name: 'Original' }) })
  );
});
it('ignores initial hydration superseded by a new local roster', async () => {
  let release!: (value: any) => void;
  mockOfflineStorage.getRoster.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  mockOfflineStorage.saveRoster.mockResolvedValue(undefined);
  const { result } = renderHook(() => useRoster(), {
    wrapper: ({ children }) => <RosterProvider rosterId="r">{children}</RosterProvider>
  });
  await waitFor(() => expect(release).toBeDefined());
  act(() =>
    result.current.createRoster({
      name: 'New local',
      factionId: 'SM',
      maxPoints: 2000,
      detachments: []
    } as any)
  );
  await act(async () => release(createMockRoster({ name: 'Stale initial' })));
  expect(result.current.state.name).toBe('New local');
});
