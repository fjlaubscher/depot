import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { depot } from '@depot/core';
import { getRosterDetachments } from '@depot/core/utils/roster';
import type { RosterConflictChoice, RosterConflictSnapshot } from '@/data/sync/types';
import { subscribeSyncState } from '@/data/personal-session';
import { offlineStorage } from '@/data/offline-storage';
import { useFactionsContext } from '@/contexts/factions/context';
import { usePersonalSession } from '@/contexts/personal/context';
import { useToast } from '@/contexts/toast/context';
import useRosters from '@/hooks/use-rosters';
import { Alert, Button, Loader, Sheet } from '@/components/ui';

export function RosterConflictSummary({
  roster,
  updatedAt,
  id,
  title
}: {
  roster: depot.StoredRoster | null;
  updatedAt?: string | null;
  id: string;
  title: string;
}) {
  const { t, i18n } = useTranslation('rosters');
  const { factionIndex } = useFactionsContext();
  const faction = factionIndex?.find(
    (f) => f.id === roster?.factionId || f.slug === roster?.factionSlug
  );
  const [manifest, setManifest] = useState<depot.FactionManifest | null>(null);
  const slug = faction?.slug ?? roster?.factionSlug;
  useEffect(() => {
    let active = true;
    setManifest(null);
    if (slug)
      void offlineStorage
        .getFactionManifest(slug)
        .then((value) => {
          if (active) setManifest(value);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [slug]);
  const date =
    updatedAt && Number.isFinite(Date.parse(updatedAt))
      ? new Date(updatedAt).toLocaleString(i18n.resolvedLanguage)
      : t('conflicts.unknownDate');
  const fields = roster
    ? [
        [t('form.name'), roster.name],
        [t('form.faction'), faction?.name ?? t('conflicts.identifier', { id: roster.factionId })],
        [
          t('form.detachments'),
          getRosterDetachments(roster)
            .map(
              (d) =>
                manifest?.detachments.find((entry) => entry.id === d.id || entry.slug === d.slug)
                  ?.name ?? t('conflicts.identifier', { id: d.id })
            )
            .join(', ') || t('conflicts.none')
        ],
        [t('share.points'), `${roster.points.current} / ${roster.points.max}`]
      ]
    : [];
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-sm border border-border-subtle p-4">
      <h3 className="font-semibold">{title}</h3>
      {!roster && (
        <p>
          {t('conflicts.deleted')} · {id}
        </p>
      )}
      <dl className="flex flex-col gap-2 break-words">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm font-semibold">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        <div>
          <dt className="text-sm font-semibold">{t('conflicts.modified')}</dt>
          <dd>{date}</dd>
        </div>
      </dl>
    </section>
  );
}

export function RosterConflictSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { t } = useTranslation('rosters');
  const { scope } = usePersonalSession();
  const { getConflict, resolveConflict } = useRosters();
  const { showToast } = useToast();
  const [snapshot, setSnapshot] = useState<RosterConflictSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<'stale' | 'clarification_required' | 'anomaly' | null>(
    null
  );
  const [failed, setFailed] = useState(false);
  const run = useRef(0);
  const busy = useRef(false);
  useEffect(() => {
    const current = ++run.current;
    setSnapshot(null);
    setMessage(null);
    setFailed(false);
    setSaving(false);
    busy.current = false;
    if (id === null) return;
    setLoading(true);
    void getConflict(id)
      .then((value) => {
        if (run.current === current) setSnapshot(value);
      })
      .catch(() => {
        if (run.current === current) setFailed(true);
      })
      .finally(() => {
        if (run.current === current) setLoading(false);
      });
    return () => {
      run.current++;
    };
  }, [id, scope, getConflict]);

  useEffect(() => {
    if (!snapshot || id === null) return;
    const current = run.current;
    return subscribeSyncState(() => {
      if (busy.current) return;
      void getConflict(id)
        .then((latest) => {
          if (run.current !== current || busy.current) return;
          if (JSON.stringify(latest) !== JSON.stringify(snapshot)) {
            setSnapshot(latest);
            setMessage('stale');
          }
        })
        .catch(() => {
          if (run.current === current) setFailed(true);
        });
    });
  }, [snapshot, id, getConflict]);

  const choose = async (choice: RosterConflictChoice) => {
    if (!snapshot || busy.current) return;
    busy.current = true;
    setSaving(true);
    setFailed(false);
    const current = run.current;
    try {
      const result = await resolveConflict(snapshot, choice);
      if (run.current !== current) return;
      if (result.kind === 'resolved') {
        showToast({
          type: 'success',
          title: t('conflicts.saved'),
          message: t(result.queued ? 'conflicts.queued' : 'conflicts.accepted')
        });
        onClose();
      } else {
        setMessage(result.kind);
        if (result.kind === 'stale') {
          const latest = await getConflict(snapshot.id);
          if (run.current === current) setSnapshot(latest);
        }
      }
    } catch {
      if (run.current === current) setFailed(true);
    } finally {
      if (run.current === current) {
        busy.current = false;
        setSaving(false);
      }
    }
  };
  const remote = snapshot?.record.conflict;
  const remoteRoster = remote && 'roster' in remote ? remote.roster : null;
  const blocked = snapshot?.record.rejection
    ? 'anomaly'
    : snapshot?.record.pending
      ? 'clarification_required'
      : null;
  return (
    <Sheet
      open={id !== null}
      onClose={onClose}
      title={t('pages.conflictsTitle')}
      data-testid="roster-conflict-sheet"
    >
      <div className="flex flex-col gap-4 text-foreground" aria-busy={loading || saving}>
        {loading ? (
          <Loader />
        ) : failed ? (
          <Alert variant="error" role="alert" title={t('pages.loadFailed')}>
            {t('conflicts.error')}
          </Alert>
        ) : null}
        {message && <p role="status">{t(`conflicts.${message}`)}</p>}
        {!loading && !failed && !snapshot && <p>{t('conflicts.gone')}</p>}
        {snapshot && remote && (
          <>
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
              <RosterConflictSummary
                roster={snapshot.local}
                updatedAt={
                  snapshot.local?.updatedAt ??
                  (snapshot.record.queued?.kind === 'delete'
                    ? snapshot.record.queued.updatedAt
                    : (snapshot.record.deletion?.updatedAt ?? null))
                }
                id={snapshot.id}
                title={t('conflicts.local')}
              />
              <RosterConflictSummary
                roster={remoteRoster}
                updatedAt={
                  remoteRoster?.updatedAt ?? ('updatedAt' in remote ? remote.updatedAt : null)
                }
                id={snapshot.id}
                title={t('conflicts.server')}
              />
            </div>
            {blocked ? (
              <Alert variant="warning" title={t('pages.conflictsTitle')}>
                {t(`conflicts.${blocked}`)}
              </Alert>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <p className="text-sm">{t('conflicts.serverConsequence')}</p>
                  <Button
                    variant="secondary"
                    disabled={saving}
                    onClick={() => void choose({ kind: 'server' })}
                  >
                    {t(remoteRoster ? 'conflicts.keepServer' : 'conflicts.acceptDeletion')}
                  </Button>
                </div>
                {(snapshot.local || remoteRoster) && (
                  <div className="flex flex-col gap-2">
                    <p className="text-sm">
                      {t(
                        snapshot.local
                          ? 'conflicts.localConsequence'
                          : 'conflicts.deleteConsequence'
                      )}
                    </p>
                    <Button
                      variant="secondary"
                      disabled={saving}
                      onClick={() => void choose({ kind: 'local' })}
                    >
                      {t(
                        !snapshot.local
                          ? 'conflicts.deleteServer'
                          : !remoteRoster
                            ? 'conflicts.restoreLocal'
                            : 'conflicts.keepLocal'
                      )}
                    </Button>
                  </div>
                )}
                {snapshot.local && (
                  <div className="flex flex-col gap-2">
                    <p className="text-sm">
                      {t('conflicts.bothConsequence', {
                        name: t('conflicts.copyName', { name: snapshot.local.name })
                      })}
                    </p>
                    <Button
                      variant="secondary"
                      disabled={saving}
                      onClick={() =>
                        void choose({
                          kind: 'both',
                          copyName: t('conflicts.copyName', { name: snapshot.local!.name })
                        })
                      }
                    >
                      {t('conflicts.keepBoth')}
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
