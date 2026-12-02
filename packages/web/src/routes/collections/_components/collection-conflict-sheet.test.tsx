import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { TestWrapper } from '@/test/test-utils';
import { offlineStorage } from '@/data/offline-storage';
import type { CollectionConflictSnapshot } from '@/data/sync/types';
import { CollectionConflictSheet } from './collection-conflict-sheet';

vi.mock('@/data/personal-session', async (importOriginal) => {
  const session = { status: 'ready', scope: { accountId: null, generation: 0 }, error: null };
  return {
    ...(await importOriginal<typeof import('@/data/personal-session')>()),
    getPersonalSession: () => session,
    initializePersonalSession: async () => {},
    runPersonalTask: async (_: unknown, work: () => Promise<unknown>) => work()
  };
});

const collection = {
  id: 'c',
  name: 'Local name',
  factionId: 'SM',
  items: [],
  points: { current: 0 }
};

const shown: CollectionConflictSnapshot = {
  scope: { accountId: 'a', generation: 1 },
  id: 'c',
  local: collection,
  record: {
    revision: null,
    pending: null,
    blocked: true,
    conflict: {
      schemaVersion: 1,
      kind: 'collection',
      edition: 'wh40k11ed',
      revision: 'revision',
      collection: { ...collection, name: 'Server name' }
    }
  }
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage('en');
});

it('uses the translated suffix and the displayed snapshot for the copy', async () => {
  await i18n.changeLanguage('fr');
  const close = vi.fn();
  const resolve = vi.spyOn(offlineStorage, 'resolveCollectionConflict').mockResolvedValue({
    kind: 'resolved',
    copyId: 'copy',
    queued: true
  });
  render(<CollectionConflictSheet snapshot={shown} onClose={close} refresh={vi.fn()} />, {
    wrapper: TestWrapper
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Conserver les deux' }));
  expect(screen.getAllByText('Date de modification inconnue')).toHaveLength(2);
  await waitFor(() =>
    expect(resolve).toHaveBeenCalledWith(
      shown,
      { kind: 'both', copyName: 'Local name (conflit)' },
      expect.any(AbortSignal)
    )
  );
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it('requests a fresh comparison after a stale choice and blocks pending writes', async () => {
  const resolve = vi
    .spyOn(offlineStorage, 'resolveCollectionConflict')
    .mockResolvedValue({ kind: 'stale' });
  const refresh = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn();
  const { rerender } = render(
    <CollectionConflictSheet snapshot={shown} onClose={close} refresh={refresh} />,
    { wrapper: TestWrapper }
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Keep local version' }));
  expect(await screen.findByText(/comparison changed/)).toBeVisible();
  expect(refresh).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  expect(resolve).toHaveBeenCalledOnce();
  const pending = {
    ...shown,
    record: { ...shown.record, pending: { operationId: 'id', body: '{}' } }
  };
  rerender(<CollectionConflictSheet snapshot={pending} onClose={close} refresh={refresh} />);
  expect(await screen.findByText(/needs clarification/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Keep local version' })).toBeNull();
});
