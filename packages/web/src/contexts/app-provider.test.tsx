import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { startRosterSync } from '@/data/sync/roster-sync-engine';
import AppProvider from './app-provider';

vi.mock('@/data/sync/roster-sync-engine', () => ({ startRosterSync: vi.fn() }));

it('starts once and cleans up on remount', () => {
  const cleanup = vi.fn();
  vi.mocked(startRosterSync).mockReturnValue(cleanup);
  const first = render(<AppProvider>First</AppProvider>, { wrapper: MemoryRouter });
  first.rerender(<AppProvider>Updated</AppProvider>);
  expect(startRosterSync).toHaveBeenCalledOnce();
  expect(vi.mocked(startRosterSync).mock.calls[0][0]()).toBeNull();
  first.unmount();
  expect(cleanup).toHaveBeenCalledOnce();
  const second = render(<AppProvider>Second</AppProvider>, { wrapper: MemoryRouter });
  expect(startRosterSync).toHaveBeenCalledTimes(2);
  second.unmount();
  expect(cleanup).toHaveBeenCalledTimes(2);
});
