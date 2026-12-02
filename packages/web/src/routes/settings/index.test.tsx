import { useRosterSync } from '@/hooks/use-roster-sync';
import * as personal from '@/contexts/personal/context';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { depot } from '@depot/core';
import { TestWrapper } from '@/test/test-utils';
import { offlineStorage } from '@/data/offline-storage';
import i18n from '@/i18n';
import Settings from './index';
import { useFactionsContext } from '@/contexts/factions/context';
import { initialFactionsState } from '@/contexts/factions/reducer';
import { useSettingsContext } from '@/contexts/settings/context';
import * as auth from '@/auth';
import * as google from '@/auth/google';
import GoogleSignIn from './_components/google-sign-in';
import ToastContainer from '@/components/ui/toast-container';

vi.mock('@/auth', async (original) => ({
  ...(await original<typeof import('@/auth')>()),
  authProvider: 'google'
}));
vi.mock('@/auth/google', { spy: true });
vi.mock('@/hooks/use-roster-sync', { spy: true });

vi.mock('@/contexts/factions/context', { spy: true });
vi.mock('@/contexts/settings/context', { spy: true });

describe('Settings language', () => {
  let stored: depot.Settings | null;

  beforeEach(async () => {
    stored = { showLegends: true, showFluff: false, theme: 'dark', useNativeShare: false };
    vi.spyOn(offlineStorage, 'getSettings').mockImplementation(async () => stored);
    vi.spyOn(offlineStorage, 'setSettings').mockImplementation(async (next) => {
      stored = next;
    });
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-GB']);
    await i18n.changeLanguage('en');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('restores and consumes the disconnect warning after provider redirection', async () => {
    sessionStorage.setItem('depot-sync-disconnect-unconfirmed', '1');
    render(
      <TestWrapper>
        <Settings />
      </TestWrapper>
    );
    expect(
      await screen.findByText('Signed out. Some changes could not be confirmed on the server.')
    ).toHaveAttribute('role', 'alert');
    expect(sessionStorage.getItem('depot-sync-disconnect-unconfirmed')).toBeNull();
  });

  it('labels the native selector and preserves preferences while switching languages immediately', async () => {
    render(
      <TestWrapper>
        <Settings />
      </TestWrapper>
    );
    const select = await screen.findByRole('combobox', { name: 'Interface language' });
    await waitFor(() => expect(document.documentElement.lang).toBe('en'));
    expect(select).toHaveValue('auto');
    expect(select).toBe(screen.getByLabelText('Interface language'));
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent)
    ).toEqual(['System', 'Français', 'English']);
    select.focus();
    expect(select).toHaveFocus();

    fireEvent.change(select, { target: { value: 'fr' } });
    await screen.findByRole('combobox', { name: 'Langue de l’interface' });
    expect(within(select).getByRole('option', { name: 'Système' })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('fr');
    await waitFor(() => expect(document.title).toBe('Paramètres et préférences | depot'));
    expect(screen.getByRole('heading', { name: 'Paramètres' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Thème' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Sombre' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('switch', { name: 'Unités Legends' })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    expect(screen.getByText('Partager les équipements')).toBeInTheDocument();
    expect(stored).toMatchObject({
      language: 'fr',
      showLegends: true,
      showFluff: false,
      theme: 'dark',
      useNativeShare: false
    });

    fireEvent.change(select, { target: { value: 'en' } });
    await screen.findByRole('combobox', { name: 'Interface language' });
    expect(document.documentElement.lang).toBe('en');
    expect(stored?.language).toBe('en');
    await waitFor(() => expect(document.title).toBe('Settings & Preferences | depot'));
  });

  it('restores the selected language after remounting the route and providers', async () => {
    const view = render(
      <TestWrapper>
        <Settings />
      </TestWrapper>
    );
    const select = await screen.findByRole('combobox', { name: 'Interface language' });
    await waitFor(() => expect(document.documentElement.lang).toBe('en'));
    fireEvent.change(select, { target: { value: 'fr' } });
    await screen.findByRole('combobox', { name: 'Langue de l’interface' });
    view.unmount();
    await act(async () => {
      await i18n.changeLanguage('en');
    });

    render(
      <TestWrapper>
        <Settings />
      </TestWrapper>
    );
    expect(await screen.findByRole('combobox', { name: 'Langue de l’interface' })).toHaveValue(
      'fr'
    );
    expect(document.documentElement.lang).toBe('fr');
  });
});

describe('Settings translations', () => {
  const clearOfflineData = vi.fn();
  const updateSettings = vi.fn();
  const factions = {
    ...initialFactionsState,
    getFactionManifest: vi.fn(),
    getDatasheet: vi.fn(),
    clearOfflineData,
    checkForDataUpdates: vi.fn()
  };

  beforeEach(() => {
    factions.offlineFactions = [];
    factions.loading = false;
    clearOfflineData.mockReset().mockResolvedValue(undefined);
    updateSettings.mockReset().mockResolvedValue(undefined);
    vi.mocked(useFactionsContext).mockReturnValue(factions);
    vi.mocked(useSettingsContext).mockReturnValue({
      settings: { theme: 'system' },
      updateSettings
    });
  });

  afterEach(() => vi.restoreAllMocks());

  const cacheFaction = (cachedDatasheets: number) => {
    factions.offlineFactions = [
      { id: 'sm', name: 'Space Marines', slug: 'space-marines', cachedDatasheets }
    ];
  };

  it.each([
    ['en', 0, 'faction only'],
    ['en', 1, '1 datasheet'],
    ['en', 2, '2 datasheets'],
    ['fr', 0, 'faction uniquement'],
    ['fr', 1, '1 fiche'],
    ['fr', 2, '2 fiches']
  ])('translates cached counts in %s for %i sheets', async (language, count, expected) => {
    cacheFaction(count);
    await i18n.changeLanguage(language);
    render(<Settings />, { wrapper: TestWrapper });
    expect(screen.getByText('Space Marines').parentElement).toHaveTextContent(expected);
  });

  it('translates the empty and loading states', async () => {
    const view = render(<Settings />, { wrapper: TestWrapper });
    expect(screen.getByText(/Nothing cached yet/)).toBeInTheDocument();
    await act(() => i18n.changeLanguage('fr'));
    expect(screen.getByText(/Aucune donnée en cache/)).toBeInTheDocument();
    factions.loading = true;
    view.rerender(<Settings />);
    expect(screen.getByRole('status', { name: 'Chargement…' })).toBeInTheDocument();
  });

  it('clears cache and keeps a visible success notification translated after switching language', async () => {
    cacheFaction(2);
    render(
      <>
        <Settings />
        <ToastContainer />
      </>,
      { wrapper: TestWrapper }
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear offline cache' }));
    expect(await screen.findByText('Offline cache cleared')).toBeInTheDocument();
    expect(clearOfflineData).toHaveBeenCalledOnce();
    await act(() => i18n.changeLanguage('fr'));
    expect(screen.getByText('Cache hors ligne vidé')).toBeInTheDocument();
    expect(
      screen.getByText('Les packs de factions et les fiches en cache ont été supprimés.')
    ).toBeInTheDocument();
  });

  it.each(['en', 'fr'])('translates cache errors in %s', async (language) => {
    cacheFaction(1);
    clearOfflineData.mockRejectedValueOnce(new Error('storage unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await i18n.changeLanguage(language);
    render(
      <>
        <Settings />
        <ToastContainer />
      </>,
      { wrapper: TestWrapper }
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: language === 'fr' ? 'Vider le cache hors ligne' : 'Clear offline cache'
      })
    );
    expect(
      await screen.findByText(
        language === 'fr'
          ? 'Impossible de vider le cache hors ligne.'
          : 'Failed to clear the offline cache.'
      )
    ).toBeInTheDocument();
  });

  it.each(['en', 'fr'])('translates save errors in %s', async (language) => {
    updateSettings.mockRejectedValueOnce(new Error('storage unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await i18n.changeLanguage(language);
    render(
      <>
        <Settings />
        <ToastContainer />
      </>,
      { wrapper: TestWrapper }
    );
    fireEvent.click(screen.getByRole('radio', { name: language === 'fr' ? 'Clair' : 'light' }));
    expect(updateSettings).toHaveBeenCalledWith({ theme: 'light' });
    expect(
      await screen.findByText(
        language === 'fr' ? 'Impossible d’enregistrer les paramètres.' : 'Failed to save settings.'
      )
    ).toBeInTheDocument();
  });
});

describe('Settings authentication', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['fr', 'en'])(
    'renders Google during connection and cleans it up in %s',
    async (language) => {
      await i18n.changeLanguage(language);
      let state: auth.AuthState = {
        status: 'disabled',
        enabled: false,
        identity: null,
        error: null
      };
      vi.spyOn(auth, 'getAuthState').mockImplementation(() => state);
      vi.spyOn(auth, 'initializeAuth').mockResolvedValue(undefined);
      const connect = vi.spyOn(auth, 'connect').mockResolvedValue(undefined);
      const cleaned = vi.fn();
      vi.spyOn(google, 'renderGoogleButton').mockImplementation((container) => {
        const button = document.createElement('button');
        button.textContent = 'Google';
        container.append(button);
        return () => {
          cleaned();
          container.replaceChildren();
        };
      });
      const view = render(<Settings />, { wrapper: TestWrapper });
      expect(screen.queryByRole('button', { name: 'Google' })).not.toBeInTheDocument();
      fireEvent.click(
        screen.getByRole('button', { name: language === 'fr' ? 'Se connecter' : 'Connect' })
      );
      expect(connect).toHaveBeenCalledOnce();
      state = { ...state, status: 'connecting' };
      view.rerender(<Settings />);
      const button = screen.getByRole('button', { name: 'Google' });
      button.focus();
      expect(button).toHaveFocus();
      state = { ...state, status: 'connected', enabled: true };
      view.rerender(<Settings />);
      expect(cleaned).toHaveBeenCalledOnce();
      expect(screen.queryByRole('button', { name: 'Google' })).not.toBeInTheDocument();
      state = { ...state, status: 'required', identity: null };
      view.rerender(<Settings />);
      expect(screen.getByTestId('sync-status')).toHaveTextContent(
        language === 'fr' ? 'Connexion nécessaire' : 'Connection required'
      );
      state = { ...state, status: 'error', error: 'login' };
      view.rerender(<Settings />);
      expect(screen.getByRole('alert')).toBeInTheDocument();
    }
  );
  it('cleans each Google button mount under StrictMode', () => {
    const cleanup = vi.fn();
    vi.spyOn(google, 'renderGoogleButton').mockReturnValue(cleanup);
    const view = render(
      <StrictMode>
        <GoogleSignIn />
      </StrictMode>
    );
    expect(google.renderGoogleButton).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenCalledOnce();
    view.unmount();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });
  it.each(['en', 'fr'])(
    'shows accessible session controls and all states in %s',
    async (language) => {
      await i18n.changeLanguage(language);
      let state: auth.AuthState = {
        status: 'unconfigured',
        enabled: false,
        identity: null,
        error: null
      };
      vi.spyOn(auth, 'getAuthState').mockImplementation(() => state);
      for (const command of ['connect', 'disable', 'disconnect'] as const)
        vi.spyOn(auth, command).mockResolvedValue(undefined);
      vi.spyOn(auth, 'initializeAuth').mockResolvedValue(undefined);
      const view = render(<Settings />, { wrapper: TestWrapper });
      const label = language === 'fr' ? 'Se connecter' : 'Connect';
      expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
      for (const status of ['disabled', 'connecting', 'connected', 'required', 'error'] as const) {
        state = { ...state, status, enabled: status === 'connected' || status === 'required' };
        view.rerender(<Settings />);
        expect(screen.getByTestId('sync-status')).toHaveAttribute('role', 'status');
        if (status === 'connecting')
          expect(screen.getByRole('button', { name: label })).toBeDisabled();
        if (status === 'connected') {
          expect(
            screen.getByText(language === 'fr' ? 'Connecté.' : 'Connected.')
          ).toBeInTheDocument();
          for (const [name, command] of [
            [language === 'fr' ? 'Désactiver' : 'Disable', 'disable'],
            [language === 'fr' ? 'Se déconnecter' : 'Disconnect', 'disconnect']
          ] as const) {
            const button = screen.getByRole('button', { name });
            button.focus();
            expect(button).toHaveFocus();
            await act(async () => fireEvent.click(button));
            expect(auth[command]).toHaveBeenCalledOnce();
          }
        } else if (status !== 'connecting') {
          await act(async () => fireEvent.click(screen.getByRole('button', { name: label })));
        }
      }
      expect(auth.connect).toHaveBeenCalledTimes(3);
      state = { ...state, status: 'disabled', error: 'logout' };
      view.rerender(<Settings />);
      expect(screen.getByRole('alert')).toHaveTextContent(
        language === 'fr' ? 'fournisseur' : 'provider'
      );
    }
  );
});

it('offers detach retry while disabled with a durable owner and disables controls while saving', async () => {
  vi.spyOn(auth, 'getAuthState').mockReturnValue({
    status: 'disabled',
    enabled: false,
    identity: null,
    error: 'storage'
  });
  vi.spyOn(auth, 'initializeAuth').mockResolvedValue(undefined);
  const disconnect = vi.spyOn(auth, 'disconnect').mockResolvedValue(undefined);
  const session = vi
    .spyOn(personal, 'usePersonalSession')
    .mockReturnValue({
      status: 'ready',
      scope: { accountId: 'a', generation: 1 },
      error: null,
      canEditDocuments: false
    });
  const view = render(<Settings />, { wrapper: TestWrapper });
  const retry = screen.getByRole('button', { name: 'Disconnect' });
  expect(retry).toBeEnabled();
  await act(async () => fireEvent.click(retry));
  expect(disconnect).toHaveBeenCalledOnce();
  session.mockReturnValue({
    status: 'pausing',
    scope: { accountId: 'a', generation: 1 },
    error: null,
    canEditDocuments: false
  });
  view.rerender(<Settings />);
  expect(screen.getByTestId('sync-status')).toHaveTextContent('Saving locally');
  expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
  vi.restoreAllMocks();
});

it('shows local cycle availability and last exchange', async () => {
  await i18n.changeLanguage('en');
  const snapshot = {
    status: 'loading',
    reconciliation: null,
    initialConflictCount: 0,
    remaining: null,
    nextAllowedAt: null,
    retryAt: null,
    lastExchangeAt: null
  } as const;
  const read = vi.mocked(useRosterSync);
  try {
    read.mockReturnValue(snapshot);
    const view = render(<Settings />, { wrapper: TestWrapper });
    expect(screen.getByTestId('roster-sync-status')).toHaveTextContent('Loading sync status');
    expect(screen.getByTestId('roster-sync-status')).not.toHaveTextContent('cycles remaining');
    const future = Date.now() + 600000;
    read.mockReturnValue({
      status: 'waiting',
      reconciliation: 'complete',
      initialConflictCount: 0,
      remaining: 3,
      nextAllowedAt: future,
      retryAt: future + 600000,
      lastExchangeAt: future - 1200000
    });
    view.rerender(<Settings />);
    const status = screen.getByTestId('roster-sync-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('3 cycles remaining in this browser');
    expect(status).toHaveTextContent('Next cycle available');
    expect(status).toHaveTextContent('Retry scheduled');
    expect(status).toHaveTextContent('Last confirmed exchange');
  } finally {
    read.mockRestore();
  }
});

it('offers local and server choices for each initial conflict', async () => {
  await i18n.changeLanguage('en');
  const scope = { accountId: 'a', generation: 1 };
  const collection = {
    id: 'c',
    name: 'Local collection',
    factionId: 'SM',
    points: { current: 0 },
    items: []
  };
  const session = vi.spyOn(personal, 'usePersonalSession').mockReturnValue({
    status: 'ready',
    scope,
    error: null,
    canEditDocuments: false
  });
  vi.mocked(useRosterSync).mockReturnValue({
    status: 'conflict',
    reconciliation: 'apply',
    initialConflictCount: 1,
    remaining: 4,
    nextAllowedAt: null,
    retryAt: null,
    lastExchangeAt: null
  });
  const conflicts = vi.spyOn(offlineStorage, 'getInitialConflicts').mockResolvedValue([
    {
      scope,
      key: { kind: 'collection', id: 'c' },
      version: '1',
      local: { kind: 'document', collection },
      remote: { kind: 'marker', revision: 'server', updatedAt: null }
    }
  ]);
  const choose = vi.spyOn(offlineStorage, 'chooseInitialVersion').mockImplementation(async () => {
    conflicts.mockResolvedValue([]);
    return 'saved';
  });
  try {
    const view = render(<Settings />, { wrapper: TestWrapper });
    const trigger = await screen.findByRole('button', { name: /Local collection/ });
    fireEvent.click(trigger);
    expect(await screen.findByRole('button', { name: 'Keep local version' })).toBeEnabled();
    expect(screen.getAllByText('Modification date unknown')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /keep both/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep server version' }));
    await waitFor(() =>
      expect(choose).toHaveBeenCalledWith(expect.objectContaining({ version: '1' }), 'server')
    );
    expect(await screen.findByText(/Choice saved/)).toBeInTheDocument();
    session.mockReturnValue({
      status: 'ready',
      scope: { accountId: 'b', generation: 3 },
      error: null,
      canEditDocuments: false
    });
    view.rerender(<Settings />);
    expect(screen.queryByText(/Choice saved/)).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});
