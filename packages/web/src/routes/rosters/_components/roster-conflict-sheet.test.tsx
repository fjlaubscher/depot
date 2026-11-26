import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { notifySyncState } from '@/data/personal-session';
import { TestWrapper } from '@/test/test-utils';
import { RosterConflictSheet } from './roster-conflict-sheet';
const m = vi.hoisted(() => ({
  getConflict: vi.fn(),
  resolveConflict: vi.fn(),
  listeners: new Set<() => void>()
}));
vi.mock('@/data/personal-session', () => {
  const session = { status: 'ready', scope: { accountId: null, generation: 0 }, error: null };
  return {
    getPersonalSession: () => session,
    subscribePersonalSession: () => () => {},
    initializePersonalSession: async () => {},
    isCurrentPersonalScope: () => true,
    runPersonalTask: async (_: unknown, work: () => Promise<unknown>) => work(),
    subscribeSyncState: (listener: () => void) => {
      m.listeners.add(listener);
      return () => m.listeners.delete(listener);
    },
    notifySyncState: () => m.listeners.forEach((listener) => listener())
  };
});
vi.mock('@/hooks/use-rosters', () => ({ default: () => m }));
const roster = {
  id: 'r',
  name: 'Local name',
  factionId: 'missing-faction',
  detachments: [],
  units: [],
  enhancements: [],
  points: { current: 937, max: 2000 },
  updatedAt: 'invalid'
};
const shown = () => ({
  scope: { accountId: 'a', generation: 1 },
  id: 'r',
  local: roster,
  record: {
    pending: null,
    rejection: null,
    conflict: { revision: 'revision', roster: { ...roster, name: 'Server name' } }
  }
});
beforeEach(async () => {
  vi.clearAllMocks();
  m.getConflict.mockReset();
  m.resolveConflict.mockReset();
  await i18n.changeLanguage('en');
  m.getConflict.mockResolvedValue(shown());
  m.resolveConflict.mockResolvedValue({ kind: 'resolved', copyId: 'copy', queued: true });
});
it('shows stored summaries and translated local copy name with consequences before validation', async () => {
  const close = vi.fn();
  render(<RosterConflictSheet id="r" onClose={close} />, { wrapper: TestWrapper });
  await screen.findByText('Server name');
  expect(screen.getByText('Local name')).toBeInTheDocument();
  expect(screen.getAllByText(/937/)).toHaveLength(2);
  expect(screen.getAllByText('Modification date unknown')).toHaveLength(2);
  expect(screen.getAllByText(/missing-faction/)).toHaveLength(2);
  await act(() => i18n.changeLanguage('fr'));
  fireEvent.click(screen.getByRole('button', { name: 'Conserver les deux' }));
  await waitFor(() =>
    expect(m.resolveConflict).toHaveBeenCalledWith(shown(), {
      kind: 'both',
      copyName: 'Local name (conflit)'
    })
  );
  await waitFor(() => expect(close).toHaveBeenCalled());
});
it('does not offer copying a local deletion and closing preserves work', async () => {
  m.getConflict.mockResolvedValue({ ...shown(), local: null });
  const close = vi.fn();
  render(<RosterConflictSheet id="r" onClose={close} />, { wrapper: TestWrapper });
  await screen.findByText(/List deleted/);
  expect(screen.queryByRole('button', { name: 'Keep both' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Close'));
  expect(m.resolveConflict).not.toHaveBeenCalled();
});
it('reloads a stale comparison and prevents repeated validation while saving', async () => {
  let finish!: (v: unknown) => void;
  m.resolveConflict.mockImplementation(
    () =>
      new Promise((r) => {
        finish = r;
      })
  );
  render(<RosterConflictSheet id="r" onClose={vi.fn()} />, { wrapper: TestWrapper });
  const button = await screen.findByRole('button', { name: 'Keep local version' });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(m.resolveConflict).toHaveBeenCalledTimes(1);
  await act(async () => finish({ kind: 'stale' }));
  await screen.findByText('This comparison changed. Review the versions and choose again.');
  expect(m.getConflict).toHaveBeenCalledTimes(2);
});
it.each(['clarification_required', 'anomaly'])(
  'explains blocked %s without resolving',
  async (kind) => {
    const value = shown();
    if (kind === 'anomaly') value.record.rejection = 'operation_reused' as any;
    else value.record.pending = { body: 'frozen' } as any;
    m.getConflict.mockResolvedValue(value);
    render(<RosterConflictSheet id="r" onClose={vi.fn()} />, { wrapper: TestWrapper });
    await screen.findByText(kind === 'anomaly' ? /operation identity/ : /authorized exchange/);
    expect(screen.queryByRole('button', { name: 'Keep local version' })).not.toBeInTheDocument();
  }
);
it('reports missing conflicts and read errors', async () => {
  m.getConflict.mockResolvedValue(null);
  const { unmount } = render(<RosterConflictSheet id="r" onClose={vi.fn()} />, {
    wrapper: TestWrapper
  });
  await screen.findByText('This conflict is no longer available.');
  unmount();
  m.getConflict.mockRejectedValue(Error('disk'));
  render(<RosterConflictSheet id="r" onClose={vi.fn()} />, { wrapper: TestWrapper });
  await screen.findByRole('alert');
});
it('keeps unavailable detachment identifiers visible instead of inventing catalog labels', async () => {
  const value = shown();
  value.local = {
    ...value.local,
    detachments: [{ id: 'missing-detachment', slug: 'old', name: 'Old label' }]
  } as any;
  m.getConflict.mockResolvedValue(value);
  render(<RosterConflictSheet id="r" onClose={vi.fn()} />, { wrapper: TestWrapper });
  await screen.findByText(/missing-detachment/);
});
it('shows loading and offers only acceptance for two deletions', async () => {
  let finish!: (v: unknown) => void;
  m.getConflict.mockImplementation(
    () =>
      new Promise((r) => {
        finish = r;
      })
  );
  render(<RosterConflictSheet id="r" onClose={vi.fn()} />, { wrapper: TestWrapper });
  expect(
    screen.getByTestId('roster-conflict-sheet').querySelector('[aria-busy="true"]')
  ).toBeInTheDocument();
  await act(async () =>
    finish({
      ...shown(),
      local: null,
      record: { conflict: { id: 'r', deleted: true, updatedAt: null } }
    })
  );
  expect(screen.getByRole('button', { name: 'Accept deletion' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Delete server version' })).not.toBeInTheDocument();
});

it('refreshes an open blocked comparison after clarification commits', async () => {
  const blocked = shown();
  blocked.record.pending = { body: 'frozen' } as any;
  m.getConflict.mockResolvedValue(blocked);
  render(<RosterConflictSheet id="r" onClose={vi.fn()} />, { wrapper: TestWrapper });
  await screen.findByText(/authorized exchange/);
  m.getConflict.mockResolvedValue(shown());
  await act(async () => notifySyncState());
  await screen.findByRole('button', { name: 'Keep local version' });
  expect(
    screen.getByText('This comparison changed. Review the versions and choose again.')
  ).toBeInTheDocument();
  expect(m.resolveConflict).not.toHaveBeenCalled();
});
it.each([
  ['2026-11-26T12:00:00Z', '2026-11-26T12:00:00Z'],
  ['2020-01-01T12:00:00Z', '2026-11-26T12:00:00Z'],
  ['2030-01-01T12:00:00Z', '2026-11-26T12:00:00Z']
])('never chooses from equal or skewed clocks (%s, %s)', async (localDate, remoteDate) => {
  const value = shown();
  value.local = { ...roster, updatedAt: localDate };
  value.record.conflict.roster = { ...roster, name: 'Server name', updatedAt: remoteDate };
  m.getConflict.mockResolvedValue(value);
  render(<RosterConflictSheet id="r" onClose={vi.fn()} />, { wrapper: TestWrapper });
  await screen.findByText('Server name');
  expect(screen.getByRole('button', { name: 'Keep server version' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Keep local version' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Keep both' })).toBeEnabled();
  expect(m.resolveConflict).not.toHaveBeenCalled();
});
