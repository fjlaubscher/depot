import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Sheet } from '@/components/ui';
import { offlineStorage, samePersonalScope, type PersonalScope } from '@/data/offline-storage';
import { notifySyncState, subscribeSyncState } from '@/data/personal-session';
import type { InitialConflict, InitialLocalState } from '@/data/sync/types';
import { useRosterSync } from '@/hooks/use-roster-sync';
import { RosterConflictSummary } from '@/routes/rosters/_components/roster-conflict-sheet';
import { CollectionConflictSummary } from '@/routes/collections/_components/collection-conflict-sheet';

function documentName(state: InitialLocalState) {
  return 'roster' in state
    ? state.roster.name
    : 'collection' in state
      ? state.collection.name
      : null;
}

function Version({
  conflict,
  side,
  title
}: {
  conflict: InitialConflict;
  side: 'local' | 'remote';
  title: string;
}) {
  const value = conflict[side];
  const roster = 'roster' in value ? value.roster : null;
  const collection = 'collection' in value ? value.collection : null;
  const updatedAt = value.kind === 'marker' ? value.updatedAt : (roster ?? collection)?.updatedAt;
  return conflict.key.kind === 'roster' ? (
    <RosterConflictSummary
      roster={roster}
      id={conflict.key.id}
      updatedAt={updatedAt}
      title={title}
    />
  ) : (
    <CollectionConflictSummary collection={collection} updatedAt={updatedAt} title={title} />
  );
}

export default function InitialConflicts({ scope }: { scope: PersonalScope | null }) {
  const { t } = useTranslation(['settings', 'rosters', 'collections']);
  const { reconciliation, status } = useRosterSync();
  const [conflicts, setConflicts] = useState<InitialConflict[]>([]);
  const [selected, setSelected] = useState<InitialConflict | null>(null);
  const [message, setMessage] = useState<'saved' | 'stale' | 'error' | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const fallback = useRef<HTMLParagraphElement | null>(null);
  const busy = useRef(false);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    if (!scope?.accountId || reconciliation !== 'apply') return;
    let read = 0;
    refresh.current = () => {
      const current = ++read;
      void offlineStorage.getInitialConflicts(scope).then(
        (latest) => {
          if (current !== read) return;
          setLoadError(false);
          setConflicts(latest);
        },
        () => {
          if (current === read) setLoadError(true);
        }
      );
    };
    const stop = subscribeSyncState(refresh.current);
    refresh.current();
    return () => {
      read++;
      refresh.current = () => {};
      stop();
    };
  }, [scope, reconciliation]);

  const active =
    selected && scope && reconciliation === 'apply' && samePersonalScope(selected.scope, scope)
      ? selected
      : null;
  const latest =
    active &&
    conflicts.find(
      ({ key, scope: owner }) =>
        samePersonalScope(owner, active.scope) &&
        key.kind === active.key.kind &&
        key.id === active.key.id
    );
  const close = () => {
    setSelected(null);
    requestAnimationFrame(() => {
      (trigger.current?.isConnected ? trigger.current : fallback.current)?.focus();
    });
  };
  const choose = async (choice: 'local' | 'server') => {
    if (!latest || busy.current) return;
    busy.current = true;
    setSaving(true);
    setMessage(null);
    try {
      const result = await offlineStorage.chooseInitialVersion(latest, choice);
      setMessage(result);
      refresh.current();
      if (result === 'saved') {
        setConflicts((current) =>
          current.filter((conflict) => conflict.version !== latest.version)
        );
        close();
      }
    } catch {
      setMessage('error');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  const pending = reconciliation === 'inventory' || reconciliation === 'apply';
  if (!pending) return null;

  return (
    <>
      <p ref={fallback} tabIndex={-1} className="text-sm text-subtle">
        {t('reconciliation.editingPaused')}
      </p>
      {(status === 'error' || loadError) && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            refresh.current();
            notifySyncState('local-work', scope);
          }}
        >
          {t('sync.retry')}
        </Button>
      )}
      {loadError && <p role="alert">{t('reconciliation.error')}</p>}
      {message === 'saved' && !active && <p role="status">{t('reconciliation.saved')}</p>}
      {reconciliation === 'apply' &&
        scope &&
        conflicts
          .filter((conflict) => samePersonalScope(conflict.scope, scope))
          .map((conflict) => (
            <Button
              key={`${conflict.key.kind}:${conflict.key.id}`}
              size="sm"
              variant="secondary"
              className="h-auto min-h-11 whitespace-normal break-words py-2"
              onClick={(event) => {
                trigger.current = event.currentTarget;
                setMessage(null);
                setSelected(conflict);
              }}
            >
              {t(`reconciliation.${conflict.key.kind}`, {
                name:
                  documentName(conflict.local) ?? documentName(conflict.remote) ?? conflict.key.id
              })}
            </Button>
          ))}
      <Sheet
        open={!!active}
        onClose={close}
        title={t('reconciliation.compare')}
        data-testid="initial-conflict-sheet"
      >
        <div className="flex min-w-0 flex-col gap-4" aria-busy={saving}>
          {(message === 'stale' || (latest && latest.version !== active?.version)) && (
            <p role="status">{t('reconciliation.stale')}</p>
          )}
          {message === 'error' && <p role="alert">{t('reconciliation.error')}</p>}
          {!latest ? (
            <p role="status">{t('reconciliation.gone')}</p>
          ) : (
            <>
              <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
                <Version conflict={latest} side="local" title={t('rosters:conflicts.local')} />
                <Version conflict={latest} side="remote" title={t('rosters:conflicts.server')} />
              </div>
              {(['local', 'server'] as const).map((choice) => {
                const version = choice === 'local' ? latest.local : latest.remote;
                return (
                  <div key={choice} className="flex flex-col gap-2">
                    <p className="text-sm" id={`initial-${choice}-consequence`}>
                      {t(
                        `reconciliation.${choice}.${version.kind === 'marker' ? 'delete' : 'keep'}`
                      )}
                    </p>
                    <Button
                      variant="secondary"
                      disabled={saving}
                      aria-describedby={`initial-${choice}-consequence`}
                      onClick={() => void choose(choice)}
                    >
                      {t(
                        choice === 'local'
                          ? 'rosters:conflicts.keepLocal'
                          : 'reconciliation.keepServer'
                      )}
                    </Button>
                  </div>
                );
              })}
            </>
          )}
        </div>
      </Sheet>
    </>
  );
}
