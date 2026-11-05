import { expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { TestWrapper } from '@/test/test-utils';
const sentry = vi.hoisted(() => ({ loaded: vi.fn(), captureException: vi.fn() }));
vi.mock('@/sentry', () => {
  sentry.loaded();
  return { Sentry: sentry };
});
it('does not initialize telemetry through static UI imports, but still reports render errors', async () => {
  const { ErrorBoundary } = await import('./index');
  expect(sentry.loaded).not.toHaveBeenCalled();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const Broken = () => {
    throw new Error('render failure');
  };
  render(
    <ErrorBoundary>
      <Broken />
    </ErrorBoundary>,
    { wrapper: TestWrapper }
  );
  await waitFor(() => expect(sentry.captureException).toHaveBeenCalledOnce());
  vi.restoreAllMocks();
});
