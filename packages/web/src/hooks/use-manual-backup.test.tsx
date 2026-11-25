import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  getSyncAvailability: vi.fn(),
  getRosterSync: vi.fn(),
  transferRoster: vi.fn()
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
vi.mock('@/data/sync/roster-write', () => ({ transferRoster: mocks.transferRoster }));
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
  mocks.getRosterSync.mockResolvedValue(null);
  const { result } = renderHook(() => useManualBackup('r', async () => {}));
  await act(async () => {});
  expect(result.current.availability?.nextAllowedAt).toBe(now + 1200000);
  const before = mocks.getSyncAvailability.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1200001);
  });
  expect(mocks.getSyncAvailability.mock.calls.length).toBeGreaterThan(before);
  expect(mocks.transferRoster).not.toHaveBeenCalled();
});
it('ignores_a_second_click_until_the_first_command_finishes', async () => {
  mocks.getSyncAvailability.mockResolvedValue({
    transferGeneration: 0,
    remaining: 5,
    nextAllowedAt: 0
  });
  mocks.getRosterSync.mockResolvedValue(null);
  const pending = Promise.withResolvers<any>();
  mocks.transferRoster.mockReturnValue(pending.promise);
  const { result } = renderHook(() => useManualBackup('r', async () => {}));
  await act(async () => {});
  let save!: Promise<void>;
  act(() => {
    save = result.current.save();
    void result.current.save();
  });
  expect(mocks.transferRoster).toHaveBeenCalledTimes(1);
  await act(async () => {
    pending.resolve({
      status: 'confirmed',
      availability: { transferGeneration: 0, remaining: 4, nextAllowedAt: Date.now() + 1200000 }
    });
    await save;
  });
  expect(result.current.busy).toBe(false);
});
it.each([
  [{ rejection: 'operation_reused', blocked: false }, 'rejected'],
  [{ rejection: null, blocked: true }, 'conflict']
])('keeps_operation_reuse_distinct_from_revision_conflict', async (record, status) => {
  mocks.getSyncAvailability.mockResolvedValue({
    transferGeneration: 0,
    remaining: 4,
    nextAllowedAt: 0
  });
  mocks.getRosterSync.mockResolvedValue(record);
  const { result } = renderHook(() => useManualBackup('r', async () => {}));
  await act(async () => {});
  expect(result.current.result?.status).toBe(status);
});
