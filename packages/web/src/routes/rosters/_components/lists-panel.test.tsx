import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { depot } from '@depot/core';

import { useRosterSync } from '@/hooks/use-roster-sync';
import ListsPanel from './lists-panel';
import i18n from '@/i18n';
import { TestWrapper } from '@/test/test-utils';
import { createMockRoster, createMockRosterUnit } from '@/test/mock-data';

vi.mock('@/hooks/use-roster-sync', { spy: true });
vi.mock('./create-roster-sheet', () => ({
  default: () => null
}));

const mockUseRosters = vi.hoisted(() => ({
  rosters: [] as depot.Roster[],
  conflicts: [] as any[],
  loading: false,
  error: null as string | null,
  deleteRoster: vi.fn(),
  duplicateRoster: vi.fn(),
  getConflict: vi.fn().mockResolvedValue(null),
  resolveConflict: vi.fn(),
  refresh: vi.fn()
}));
vi.mock('@/hooks/use-rosters', () => ({
  default: () => mockUseRosters
}));

const mockUseCollections = vi.hoisted(() => ({
  collections: [] as depot.Collection[],
  loading: false,
  error: null as string | null,
  refresh: vi.fn()
}));

vi.mock('@/hooks/use-collections', () => ({
  default: () => mockUseCollections,
  useCollections: () => mockUseCollections
}));

describe('ListsPanel', () => {
  beforeEach(() => {
    mockUseRosters.rosters = [];
    mockUseRosters.conflicts = [];
    mockUseRosters.loading = false;
    mockUseRosters.error = null;
    mockUseCollections.collections = [];
  });

  it('signals conflicts in both languages even after local deletion', async () => {
    mockUseRosters.conflicts = [{ id: 'deleted', document: {} }];
    render(<ListsPanel />, { wrapper: TestWrapper });
    expect(screen.getByTestId('roster-conflicts-notice')).toHaveTextContent(
      'Some lists have changes that conflict with the server. Your local work is preserved.'
    );
    await act(() => i18n.changeLanguage('fr'));
    expect(screen.getByTestId('roster-conflicts-notice')).toHaveTextContent(
      'Certaines listes ont des modifications en conflit avec le serveur. Votre travail local est conservé.'
    );
    expect(screen.getByTestId('empty-rosters')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Examiner le conflit/ })).toBeInTheDocument();
    await act(() => i18n.changeLanguage('en'));
  });
  it('shows a rosters empty state', () => {
    render(
      <TestWrapper>
        <ListsPanel />
      </TestWrapper>
    );

    expect(screen.queryByTestId('roster-conflicts-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('empty-rosters')).toHaveTextContent('No rosters yet');
    expect(screen.queryByText('No lists yet')).not.toBeInTheDocument();
  });

  it('includes the collection name on a linked roster card', () => {
    mockUseRosters.rosters = [createMockRoster({ collectionId: 'collection-1' })];
    mockUseCollections.collections = [
      {
        id: 'collection-1',
        name: 'My Marines',
        factionId: 'SM',
        items: [],
        points: { current: 0 }
      }
    ];

    render(
      <TestWrapper>
        <ListsPanel />
      </TestWrapper>
    );

    expect(screen.getByTestId('roster-card')).toHaveTextContent('My Marines');
  });
  it.each([0, 1, 2])(
    'translates cards containing %i units and keeps names and actions',
    async (count) => {
      mockUseRosters.rosters = [
        createMockRoster({
          name: 'Ma liste d’essai',
          units: Array.from({ length: count }, (_, index) =>
            createMockRosterUnit({ id: String(index) })
          )
        })
      ];
      mockUseRosters.duplicateRoster.mockResolvedValue(
        createMockRoster({ name: 'Ma liste d’essai (Copie)' })
      );
      render(<ListsPanel />, { wrapper: TestWrapper });
      await act(() => i18n.changeLanguage('fr'));
      expect(screen.getByTestId('roster-card')).toHaveTextContent(
        `${count} unité${count > 1 ? 's' : ''}`
      );
      expect(screen.getByRole('heading', { name: 'Ma liste d’essai' })).toBeInTheDocument();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      fireEvent.click(screen.getByRole('button', { name: 'Supprimer la liste' }));
      expect(mockUseRosters.deleteRoster).not.toHaveBeenCalled();
      confirm.mockReturnValue(true);
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Supprimer la liste' }))
      );
      expect(mockUseRosters.deleteRoster).toHaveBeenCalledWith(mockUseRosters.rosters[0].id);
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Dupliquer la liste' }))
      );
      expect(mockUseRosters.duplicateRoster).toHaveBeenCalledWith(
        mockUseRosters.rosters[0],
        mockUseRosters.rosters[0].dataVersion
      );
      confirm.mockRestore();
    }
  );

  it('translates loading, empty and known failure states without displaying technical messages', async () => {
    mockUseRosters.loading = true;
    const { rerender } = render(<ListsPanel />, { wrapper: TestWrapper });
    await act(() => i18n.changeLanguage('fr'));
    expect(screen.getByRole('status', { name: 'Chargement…' })).toBeInTheDocument();
    mockUseRosters.loading = false;
    rerender(<ListsPanel />);
    expect(screen.getByTestId('empty-rosters')).toHaveTextContent('Aucune liste pour le moment');
    mockUseRosters.error = 'Internal database details';
    rerender(<ListsPanel />);
    expect(screen.getByText('Impossible de charger les listes')).toBeInTheDocument();
    expect(screen.queryByText('Internal database details')).not.toBeInTheDocument();
  });
});

it('keeps conflict actions available during a cycle', async () => {
  await i18n.changeLanguage('en');
  const read = vi.mocked(useRosterSync);
  mockUseRosters.conflicts = [{ id: 'deleted', document: {} }];
  try {
    read.mockReturnValue({
      status: 'syncing',
      reconciliation: 'complete',
      initialConflictCount: 0,
      remaining: 4,
      nextAllowedAt: null,
      retryAt: null,
      lastExchangeAt: null
    });
    render(<ListsPanel />, { wrapper: TestWrapper });
    expect(screen.getByTestId('roster-sync-status')).toHaveTextContent(
      'Synchronization in progress'
    );
    expect(screen.getByRole('button', { name: /examine.*deleted/i })).toBeEnabled();
  } finally {
    read.mockRestore();
  }
});
