import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  getSyncAvailability: vi.fn(),
  getManualBackup: vi.fn(),
  backupRoster: vi.fn()
}));
const scope = vi.hoisted(() => ({ accountId: 'a', generation: 1 }));
vi.mock('@/contexts/auth/context', () => ({
  useAuthContext: () => ({ enabled: true, status: 'connected' })
}));
vi.mock('@/contexts/personal/context', () => ({ usePersonalSession: () => ({ scope }) }));
vi.mock('@/data/offline-storage', () => ({ offlineStorage: mocks }));
vi.mock('@/data/personal-session', () => ({
  isCurrentPersonalScope: () => true,
  subscribeSyncState: () => () => {},
  getPersonalSession: () => ({ status: 'ready', scope })
}));
vi.mock('@/data/sync/manual-backup', () => ({ backupRoster: mocks.backupRoster }));
import { useManualBackup } from './use-manual-backup';
afterEach(() => vi.useRealTimers());
it('refreshes_the_local_limit_at_its_deadline_without_sending', async () => {
  vi.useFakeTimers();
  const now = Date.now();
  mocks.getSyncAvailability.mockImplementation(async () => ({
    transferGeneration: 0,
    remaining: 4,
    nextAllowedAt: now + 1200000
  }));
  mocks.getManualBackup.mockResolvedValue(null);
  const { result } = renderHook(() => useManualBackup('r', async () => {}));
  await act(async () => {});
  expect(result.current.availability?.nextAllowedAt).toBe(now + 1200000);
  const before = mocks.getSyncAvailability.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1200001);
  });
  expect(mocks.getSyncAvailability.mock.calls.length).toBeGreaterThan(before);
  expect(mocks.backupRoster).not.toHaveBeenCalled();
});
it('ignores_a_second_click_until_the_first_command_finishes', async () => {
  mocks.getSyncAvailability.mockResolvedValue({
    transferGeneration: 0,
    remaining: 5,
    nextAllowedAt: 0
  });
  mocks.getManualBackup.mockResolvedValue(null);
  const pending = Promise.withResolvers<any>();
  mocks.backupRoster.mockReturnValue(pending.promise);
  const { result } = renderHook(() => useManualBackup('r', async () => {}));
  await act(async () => {});
  let save!: Promise<void>;
  act(() => {
    save = result.current.save();
    void result.current.save();
  });
  expect(mocks.backupRoster).toHaveBeenCalledTimes(1);
  await act(async () => {
    pending.resolve({
      status: 'confirmed',
      availability: { transferGeneration: 0, remaining: 4, nextAllowedAt: Date.now() + 1200000 }
    });
    await save;
  });
  expect(result.current.busy).toBe(false);
});
