import { DocumentEditingPaused, usePersonalSession } from '@/contexts/personal/context';
import {
  runPersonalTask,
  isCurrentPersonalScope,
  subscribeSyncState
} from '@/data/personal-session';
import React, { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import type { depot } from '@depot/core';

import { RosterSyncStatus } from '@/components/shared/roster-sync-status';
import useAsync from '@/hooks/use-async';
import { CollectionConflictSheet } from './collection-conflict-sheet';
import { useCollections } from '@/hooks/use-collections';
import { useFactionsContext } from '@/contexts/factions/context';
import { useToast } from '@/contexts/toast/context';
import { Alert, Button, Loader, ErrorState } from '@/components/ui';
import LibraryCard from '@/components/shared/library-card';
import { RosterEmptyState } from '@/components/shared/roster';
import { offlineStorage, samePersonalScope, type PersonalScope } from '@/data/offline-storage';
import { calculateCollectionPoints } from '@depot/core/utils/collection';
import { getCollectionsSnapshotCopy, getReadyPercent } from '@/utils/collection';
import {
  formatCollectionImportToast,
  importCollectionsFromFiles
} from '@/utils/import-collections';
import ImportButton from '@/components/shared/import-button';
import CollectionStateChart from './collection-state-chart';
import CreateCollectionSheet from './create-collection-sheet';

type Slots = { toolbar: ReactNode; body: ReactNode };

const CollectionsPanel: React.FC<{ children: (slots: Slots) => ReactNode }> = ({ children }) => {
  const { scope, canEditDocuments } = usePersonalSession();
  const { t } = useTranslation(['collections', 'rosters']);
  const { collections, loading, error, refresh } = useCollections();
  const { dataVersion, getDatasheet, getFactionManifest } = useFactionsContext();
  const { showToast } = useToast();
  const snapshot = useMemo(() => getCollectionsSnapshotCopy(collections), [collections, t]);
  const hasSnapshotData = snapshot.items.length > 0;

  const hasStaleCollections = Boolean(
    dataVersion && collections.some((collection) => collection.dataVersion !== dataVersion)
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [selected, setSelected] = useState<{ id: string; scope: PersonalScope } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const { data: conflictData, refreshSilently: refreshConflicts } = useAsync(
    async () => ({
      scope,
      entries: scope?.accountId
        ? await runPersonalTask(scope, () => offlineStorage.getCollectionConflicts(scope))
        : []
    }),
    [scope]
  );
  useEffect(
    () =>
      subscribeSyncState(() => {
        if (scope?.accountId && isCurrentPersonalScope(scope)) void refreshConflicts();
      }),
    [refreshConflicts, scope]
  );

  const conflicts =
    scope && conflictData?.scope && samePersonalScope(scope, conflictData.scope)
      ? conflictData.entries
      : [];
  const selectedId =
    scope && selected && samePersonalScope(scope, selected.scope) ? selected.id : null;
  const closeConflict = () => {
    setSelected(null);
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
      else
        document
          .querySelector<HTMLButtonElement>('[data-testid="import-collection-button"]')
          ?.focus();
    });
  };

  const handleDelete = async (collectionId: string) => {
    try {
      await runPersonalTask(scope!, async () => {
        await offlineStorage.deleteCollection(collectionId, scope!);
        await refresh();
        isCurrentPersonalScope(scope!) &&
          showToast({
            type: 'success',
            title: t('notifications.deleted'),
            message: t('notifications.deletedMessage')
          });
      });
    } catch (err) {
      console.error('Failed to delete collection', err);
      isCurrentPersonalScope(scope!) &&
        showToast({
          type: 'error',
          title: t('notifications.deleteFailed'),
          message: t('notifications.deleteError')
        });
    }
  };

  const handleDuplicate = async (collection: depot.Collection) => {
    try {
      await runPersonalTask(scope!, async () => {
        const currentDataVersion = dataVersion ?? null;
        const duplicated: depot.Collection = {
          ...collection,
          id: crypto.randomUUID(),
          name: t('copyName', { name: collection.name }),
          items: collection.items.map((item) => ({ ...item, id: crypto.randomUUID() })),
          dataVersion: currentDataVersion ?? collection.dataVersion ?? null,
          points: { current: calculateCollectionPoints(collection) }
        };

        await offlineStorage.saveCollection(duplicated, scope!);
        await refresh();

        isCurrentPersonalScope(scope!) &&
          showToast({
            type: 'success',
            title: t('notifications.duplicated'),
            message: t('notifications.duplicatedMessage', { name: duplicated.name })
          });
      });
    } catch (err) {
      console.error('Failed to duplicate collection', err);
      isCurrentPersonalScope(scope!) &&
        showToast({
          type: 'error',
          title: t('notifications.duplicateFailed'),
          message: t('notifications.duplicateError')
        });
    }
  };

  const handleImportCollectionFiles = async (files: File[]) => {
    try {
      await runPersonalTask(scope!, async () => {
        const result = await importCollectionsFromFiles(files, {
          dataVersion: dataVersion ?? null,
          getDatasheet,
          getFactionManifest,
          saveCollection: (collection) => offlineStorage.saveCollection(collection, scope!)
        });

        if (result.imported.length > 0) {
          await refresh();
        }

        isCurrentPersonalScope(scope!) && showToast(formatCollectionImportToast(result));
      });
    } catch (err) {
      console.error('Failed to import collections', err);
      isCurrentPersonalScope(scope!) &&
        showToast({
          type: 'error',
          title: t('import.failed'),
          message: t('import.error')
        });
    }
  };

  const toolbar = canEditDocuments ? (
    <>
      <ImportButton
        multiple
        onFilesSelected={handleImportCollectionFiles}
        buttonTestId="import-collection-button"
        inputTestId="import-collection-input"
      />
      <Button
        onClick={() => setCreateOpen(true)}
        aria-label={t('pages.createAction')}
        data-testid="create-collection-button"
      >
        <Plus size={16} />
        {t('pages.new', { ns: 'rosters' })}
      </Button>
    </>
  ) : null;

  const body = (
    <div className="flex flex-col gap-4">
      <RosterSyncStatus />
      {!canEditDocuments && <DocumentEditingPaused />}
      {canEditDocuments && conflicts.length > 0 && (
        <Alert
          variant="warning"
          title={t('pages.conflictsTitle', { ns: 'rosters' })}
          data-testid="collection-conflicts-notice"
        >
          <div className="flex flex-col gap-2">
            <p className="text-sm">{t('conflicts.message')}</p>
            {conflicts.map(({ id, local, record }) => (
              <Button
                key={id}
                variant="secondary"
                className="h-auto min-h-11 whitespace-normal break-words py-2"
                onClick={(event) => {
                  trigger.current = event.currentTarget;
                  setSelected({ id, scope: scope! });
                }}
              >
                {t('conflicts.examine', { ns: 'rosters' })} ·{' '}
                {local?.name ??
                  ('collection' in record.conflict ? record.conflict.collection.name : id)}
              </Button>
            ))}
          </div>
        </Alert>
      )}
      {hasStaleCollections ? (
        <Alert variant="info" title={t('pages.staleLists')} data-testid="stale-collections-notice">
          <p className="text-sm">{t('pages.staleListsMessage')}</p>
        </Alert>
      ) : null}
      {loading ? (
        <div className="flex justify-center py-8">
          <Loader />
        </div>
      ) : error ? (
        <ErrorState title={t('pages.loadFailed')} message={t('pages.loadError')} />
      ) : collections.length === 0 ? (
        <RosterEmptyState
          title={t('pages.empty')}
          dataTestId="empty-collections"
          action={
            canEditDocuments
              ? {
                  label: t('pages.createAction'),
                  onClick: () => setCreateOpen(true),
                  icon: <Plus size={14} />
                }
              : undefined
          }
        />
      ) : (
        <div className="flex flex-col gap-4">
          {hasSnapshotData ? (
            <CollectionStateChart items={snapshot.items} heading={snapshot.heading} />
          ) : null}

          <div
            data-testid="collections-grid"
            className="grid grid-cols-1 gap-1 md:grid-cols-2 lg:grid-cols-3"
          >
            {collections.map((collection) => {
              const ready = getReadyPercent(collection.items);
              return (
                <LibraryCard
                  key={collection.id}
                  name={collection.name}
                  meta={[
                    collection.faction?.name || collection.factionSlug || collection.factionId,
                    t('chart.count', { count: collection.items.length })
                  ].join(' · ')}
                  points={calculateCollectionPoints(collection)}
                  pointsCaption={t('units.pointsCaption', { ns: 'rosters' })}
                  content={
                    <div>
                      <div className="h-1 overflow-hidden rounded-xs bg-surface-soft">
                        <div className="h-full bg-success-fg" style={{ width: `${ready}%` }} />
                      </div>
                      <div className="mt-1 font-mono text-[9px] font-medium text-success-fg">
                        {t('chart.ready', { percent: ready })}
                      </div>
                    </div>
                  }
                  viewPath={`/collections/${collection.id}`}
                  editPath={`/collections/${collection.id}`}
                  noun="collection"
                  readOnly={!canEditDocuments}
                  onDelete={() => handleDelete(collection.id)}
                  onDuplicate={() => handleDuplicate(collection)}
                  data-testid={`collection-card-${collection.id}`}
                />
              );
            })}
          </div>
        </div>
      )}
      {canEditDocuments && selectedId !== null && (
        <CollectionConflictSheet
          key={selectedId}
          snapshot={conflicts.find(({ id }) => id === selectedId) ?? null}
          onClose={closeConflict}
          refresh={refreshConflicts}
        />
      )}
      <CreateCollectionSheet
        open={canEditDocuments && createOpen}
        onClose={() => setCreateOpen(false)}
      />
    </div>
  );

  return <>{children({ toolbar, body })}</>;
};

export default CollectionsPanel;
