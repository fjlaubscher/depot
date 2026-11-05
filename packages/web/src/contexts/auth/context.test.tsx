import { StrictMode } from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import * as auth from '@/auth/keycloak';
import { AuthProvider, useAuthContext } from './context';
vi.mock('@/auth/keycloak', () => ({
  getAuthState: vi
    .fn()
    .mockReturnValue({ status: 'disabled', identity: null, enabled: false, error: null }),
  subscribeAuth: vi.fn(),
  initializeAuth: vi.fn().mockResolvedValue(undefined),
  connect: vi.fn(),
  disable: vi.fn(),
  disconnect: vi.fn()
}));
const Consumer = () => {
  const session = useAuthContext();
  return (
    <>
      <p>{session.status}</p>
      {(['connect', 'disable', 'disconnect'] as const).map((command) => (
        <button key={command} onClick={() => void session[command]()}>
          {command}
        </button>
      ))}
    </>
  );
};
it('requires a provider', () => {
  expect(() => render(<Consumer />)).toThrow(/AuthProvider/);
});
it('subscribes, relays commands and cleans up across StrictMode remounts', () => {
  const unsubscribe = vi.fn();
  let notify!: () => void;
  vi.mocked(auth.subscribeAuth).mockImplementation((listener) => {
    notify = listener;
    return unsubscribe;
  });
  const view = render(
    <StrictMode>
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    </StrictMode>
  );
  expect(screen.getByText('disabled')).toBeInTheDocument();
  for (const command of ['connect', 'disable', 'disconnect'] as const) {
    fireEvent.click(screen.getByText(command));
    expect(auth[command]).toHaveBeenCalledOnce();
  }
  vi.mocked(auth.getAuthState).mockReturnValue({
    status: 'required',
    enabled: true,
    identity: null,
    error: null
  });
  act(() => notify());
  expect(screen.getByText('required')).toBeInTheDocument();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
});
