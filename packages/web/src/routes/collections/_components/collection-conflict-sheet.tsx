import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseCollectionWriteRequest } from '@depot/core/utils/sync';
import type { depot } from '@depot/core';
import { Alert, Button, Sheet } from '@/components/ui';
import { useFactionsContext } from '@/contexts/factions/context';
import { useToast } from '@/contexts/toast/context';
import { offlineStorage } from '@/data/offline-storage';
import { runPersonalTask } from '@/data/personal-session';
import type { CollectionConflictSnapshot, RosterConflictChoice } from '@/data/sync/types';

export function CollectionConflictSummary({
  collection,
  updatedAt,
  title
}: {
  collection: depot.StoredCollection | null;
  updatedAt?: string | null;
  title: string;
}) {
  const { t, i18n } = useTranslation(['collections', 'rosters']);
  const { factionIndex } = useFactionsContext();
  const faction = factionIndex?.find(
    ({ id, slug }) => id === collection?.factionId || slug === collection?.factionSlug
  );
  return (
    <section className="flex min-w-0 flex-col gap-2 break-words rounded-sm border border-border-subtle p-4">
      <h3 className="font-semibold">{title}</h3>
      <dl className="flex flex-col gap-2">
        {collection && (
          <>
            <div>
              <dt className="text-sm font-semibold">{t('form.name')}</dt>
              <dd>{collection.name}</dd>
            </div>
            <div>
              <dt className="text-sm font-semibold">{t('form.faction', { ns: 'rosters' })}</dt>
              <dd>{faction?.name ?? collection.faction?.name ?? collection.factionId}</dd>
            </div>
            <div>
              <dt className="text-sm font-semibold">{t('conflicts.units')}</dt>
              <dd>{t('chart.count', { count: collection.items.length })}</dd>
            </div>
          </>
        )}
        <div>
          <dt className="text-sm font-semibold">{t('conflicts.modified', { ns: 'rosters' })}</dt>
          <dd>
            {updatedAt && Number.isFinite(Date.parse(updatedAt))
              ? new Date(updatedAt).toLocaleString(i18n.resolvedLanguage)
              : t('conflicts.unknownDate', { ns: 'rosters' })}
          </dd>
        </div>
      </dl>
      {!collection && <p>{t('conflicts.deleted')}</p>}
    </section>
  );
}

function localModificationDate(snapshot: CollectionConflictSnapshot): string | null | undefined {
  if (snapshot.local) return snapshot.local.updatedAt;
  const { queued, pending } = snapshot.record;
  if (queued?.kind === 'delete') return queued.updatedAt;
  if (pending) {
    try {
      const request = parseCollectionWriteRequest(JSON.parse(pending.body));
      if ('deleted' in request) return request.updatedAt;
    } catch {
      return null;
    }
  }
}

export function CollectionConflictSheet({
  snapshot,
  onClose,
  refresh
}: {
  snapshot: CollectionConflictSnapshot | null;
  onClose: () => void;
  refresh: () => Promise<void>;
}) {
  const { t } = useTranslation(['collections', 'rosters']);
  const { showToast } = useToast();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<
    'stale' | 'clarification_required' | 'anomaly' | 'error' | null
  >(null);
  const last = useRef(snapshot);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (JSON.stringify(last.current) !== JSON.stringify(snapshot)) setMessage('stale');
    last.current = snapshot;
  }, [snapshot]);

  const choose = async (choice: RosterConflictChoice) => {
    if (!snapshot || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setSaving(true);
    setMessage(null);
    try {
      const result = await runPersonalTask(snapshot.scope, () =>
        offlineStorage.resolveCollectionConflict(snapshot, choice, controller.signal)
      );
      if (controller.signal.aborted) return;
      if (result.kind === 'resolved') {
        showToast({
          type: 'success',
          title: t('conflicts.saved', { ns: 'rosters' }),
          message: t(result.queued ? 'conflicts.queued' : 'conflicts.accepted', { ns: 'rosters' })
        });
        onClose();
      } else {
        setMessage(result.kind);
        if (result.kind === 'stale') await refresh();
      }
    } catch {
      if (!controller.signal.aborted) setMessage('error');
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  const remote = snapshot?.record.conflict;
  const server = remote && 'collection' in remote ? remote.collection : null;
  const local = snapshot?.local ?? null;
  const blocked = snapshot?.record.rejection
    ? 'anomaly'
    : snapshot?.record.pending
      ? 'clarification_required'
      : null;
  const title = t('pages.conflictsTitle', { ns: 'rosters' });

  return (
    <Sheet open onClose={onClose} title={title} data-testid="collection-conflict-sheet">
      <div className="flex flex-col gap-4 text-foreground" aria-busy={saving}>
        {message && (
          <p role={message === 'error' ? 'alert' : 'status'}>
            {t(`conflicts.${message}`, { ns: 'rosters' })}
          </p>
        )}
        {!snapshot && <p>{t('conflicts.gone', { ns: 'rosters' })}</p>}
        {remote && (
          <>
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
              <CollectionConflictSummary
                collection={local}
                updatedAt={snapshot ? localModificationDate(snapshot) : undefined}
                title={t('conflicts.local', { ns: 'rosters' })}
              />
              <CollectionConflictSummary
                collection={server}
                updatedAt={
                  server?.updatedAt ?? ('updatedAt' in remote ? remote.updatedAt : undefined)
                }
                title={t('conflicts.server', { ns: 'rosters' })}
              />
            </div>
            {blocked ? (
              <Alert variant="warning" title={title}>
                {t(`conflicts.${blocked}`, { ns: 'rosters' })}
              </Alert>
            ) : (
              <div className="flex flex-col items-start gap-4">
                <div className="flex flex-col gap-2">
                  <p className="text-sm">{t('conflicts.serverConsequence')}</p>
                  <Button
                    variant="secondary"
                    disabled={saving}
                    onClick={() => void choose({ kind: 'server' })}
                  >
                    {t(server ? 'conflicts.keepServer' : 'conflicts.acceptDeletion', {
                      ns: 'rosters'
                    })}
                  </Button>
                </div>
                {(local || server) && (
                  <div className="flex flex-col gap-2">
                    <p className="text-sm">
                      {t(local ? 'conflicts.localConsequence' : 'conflicts.deleteConsequence')}
                    </p>
                    <Button
                      variant="secondary"
                      disabled={saving}
                      onClick={() => void choose({ kind: 'local' })}
                    >
                      {t(
                        !local
                          ? 'conflicts.deleteServer'
                          : !server
                            ? 'conflicts.restoreLocal'
                            : 'conflicts.keepLocal',
                        { ns: 'rosters' }
                      )}
                    </Button>
                  </div>
                )}
                {local && (
                  <div className="flex flex-col gap-2">
                    <p className="text-sm">
                      {t('conflicts.bothConsequence', {
                        ns: 'rosters',
                        name: t('conflicts.copyName', { ns: 'rosters', name: local.name })
                      })}
                    </p>
                    <Button
                      variant="secondary"
                      disabled={saving}
                      onClick={() =>
                        void choose({
                          kind: 'both',
                          copyName: t('conflicts.copyName', { ns: 'rosters', name: local.name })
                        })
                      }
                    >
                      {t('conflicts.keepBoth', { ns: 'rosters' })}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
