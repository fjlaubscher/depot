import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { PersonalProvider, PersonalBoundary } from './context';
const runtime = vi.hoisted(() => ({
  snapshot: { status: 'ready', scope: { accountId: null, generation: 0 }, error: null } as any,
  listeners: new Set<() => void>(),
  initialize: vi.fn()
}));
vi.mock('@/data/personal-session', () => ({
  getPersonalSession: () => runtime.snapshot,
  subscribePersonalSession: (fn: () => void) => {
    runtime.listeners.add(fn);
    return () => runtime.listeners.delete(fn);
  },
  initializePersonalSession: runtime.initialize
}));
const change = async (next: object) =>
  act(async () => {
    runtime.snapshot = { ...runtime.snapshot, ...next };
    runtime.listeners.forEach((fn) => fn());
  });
function Editor() {
  const [text, setText] = useState('draft');
  const location = useLocation();
  return (
    <>
      <input aria-label="draft" value={text} onChange={(e) => setText(e.target.value)} />
      <p>{location.pathname}</p>
    </>
  );
}
const mount = () =>
  render(
    <MemoryRouter initialEntries={['/rosters/same-id/edit']}>
      <PersonalProvider>
        <PersonalBoundary>
          <Editor />
        </PersonalBoundary>
      </PersonalProvider>
    </MemoryRouter>
  );
beforeEach(() => {
  runtime.snapshot = { status: 'ready', scope: { accountId: null, generation: 0 }, error: null };
  runtime.initialize.mockResolvedValue(undefined);
});
it('keeps editors mounted and inert during pause and storage errors', async () => {
  mount();
  const editor = screen.getByRole('textbox');
  fireEvent.change(editor, { target: { value: 'unsaved' } });
  await change({ status: 'pausing' });
  expect(editor.closest('[inert]')).not.toBeNull();
  await change({ status: 'error', error: 'disk' });
  expect(screen.getByRole('textbox')).toBe(editor);
  expect(editor).toHaveValue('unsaved');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(runtime.initialize).toHaveBeenCalledTimes(2);
});
it('resets personal forms and leaves detail routes after a generation change', async () => {
  mount();
  const editor = screen.getByRole('textbox');
  expect(screen.getByText('/rosters/same-id/edit')).toBeInTheDocument();
  await change({ scope: { accountId: 'a', generation: 1 } });
  expect(screen.getByRole('textbox')).not.toBe(editor);
  expect(screen.getByText('/rosters')).toBeInTheDocument();
});
it('does not expose anonymous editing when initial storage loading fails', async () => {
  runtime.snapshot = { status: 'error', scope: null, error: 'blocked' };
  mount();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('Close other Muster tabs');
});
