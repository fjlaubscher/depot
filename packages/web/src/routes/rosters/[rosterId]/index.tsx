import { useAuthContext } from '@/contexts/auth/context';
import { useManualBackup } from '@/hooks/use-manual-backup';
import { usePersonalSession } from '@/contexts/personal/context';
import { runPersonalTask, isCurrentPersonalScope } from '@/data/personal-session';
import { useMemo, useState } from 'react';
import type { FC } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from '@/lib/navigation';
import { Copy, Download, Pencil, Share2, RefreshCw } from 'lucide-react';
import { RosterProvider } from '@/contexts/roster/context';
import { useRoster } from '@/contexts/roster/context';
import { useToast } from '@/contexts/toast/context';
import useCoreStratagems from '@/hooks/use-core-stratagems';
import { useCollections } from '@/hooks/use-collections';
import { downloadFile } from '@/utils/file';
import { safeSlug } from '@depot/core/utils/common';
import { CURRENT_GAME_EDITION, type ExportedRoster } from '@/types/export';
import { formatRebindSummaryMessage, refreshRosterDataWithReport } from '@/utils/refresh-user-data';
import { useSettingsContext } from '@/contexts/settings/context';
import { useFactionsContext } from '@/contexts/factions/context';
import { useShareAction } from '@/hooks/use-share-action';

import AppLayout from '@/components/layout';
import { Loader, Button, Tabs, Alert } from '@/components/ui';
import { RosterHeader } from '@/components/shared';
import { generateRosterShareText } from '@/utils/roster';
import {
  getRosterDetachments,
  getRosterFactionName,
  getRosterSubtitle
} from '@depot/core/utils/roster';
import RosterIssues from '@/routes/rosters/_components/roster-issues';
import UnitsTab from './_components/units-tab';
import DetachmentTab from './_components/detachment-overview';
import StratagemsTab from './_components/stratagems-tab';
import { useScrollToHash } from '@/hooks/use-scroll-to-hash';

const RosterView: FC = () => {
  const { scope } = usePersonalSession();
  const { t } = useTranslation('common');
  const { t: rosterT, i18n } = useTranslation('rosters');
  const { state: roster, setRoster, flushRoster } = useRoster();
  const auth = useAuthContext();
  const backup = useManualBackup(roster.id, flushRoster);
  const limited =
    !!backup.availability &&
    (backup.availability.remaining === 0 || Date.now() < backup.availability.nextAllowedAt);
  const backupStatus = backup.busy
    ? backup.replaying
      ? 'checking'
      : 'busy'
    : auth.status !== 'connected'
      ? 'connection_required'
      : !backup.online
        ? 'offline'
        : backup.error
          ? backup.error === 'conflict'
            ? 'conflict'
            : backup.error === 'limit'
              ? 'limit'
              : 'invalid'
          : (backup.result?.status ?? (limited ? 'limit' : null));
  const { showToast } = useToast();
  const navigate = useNavigate();
  const { settings } = useSettingsContext();
  const {
    dataVersion: catalogueDataVersion,
    getDatasheet,
    getFactionManifest
  } = useFactionsContext();
  const {
    stratagems: coreStratagems,
    loading: loadingCoreStratagems,
    error: coreStratagemsError
  } = useCoreStratagems();
  const { collections } = useCollections();
  const [refreshingRoster, setRefreshingRoster] = useState(false);

  const factionName = getRosterFactionName(roster);
  const includeWargearOnExport = settings.includeWargearOnExport ?? true;
  const useNativeShare = settings.useNativeShare ?? true;
  const canUseNativeShare =
    useNativeShare && typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const handleExportJson = async () => {
    const dataVersion = roster.dataVersion ?? catalogueDataVersion ?? null;
    const payload: ExportedRoster = {
      kind: 'roster',
      version: 1,
      dataVersion,
      edition: CURRENT_GAME_EDITION,
      roster
    };

    downloadFile(
      `roster-${safeSlug(roster.name)}-${roster.id}.json`,
      JSON.stringify(payload, null, 2)
    );
    showToast({ title: rosterT('notifications.exported'), type: 'success' });
  };

  const shareText = useMemo(
    () => generateRosterShareText(roster, factionName, { includeWargear: includeWargearOnExport }),
    [factionName, includeWargearOnExport, roster, i18n.resolvedLanguage]
  );

  const rosterVersion = roster.dataVersion ?? null;
  const currentDataVersion = catalogueDataVersion ?? null;
  const isRosterStale = Boolean(currentDataVersion && rosterVersion !== currentDataVersion);

  const handleRefreshRosterData = async () => {
    if (refreshingRoster) return;
    if (!currentDataVersion) {
      showToast({
        type: 'warning',
        title: rosterT('notifications.noVersion'),
        message: rosterT('notifications.noVersionMessage')
      });
      return;
    }

    setRefreshingRoster(true);
    try {
      await runPersonalTask(scope!, async () => {
        const result = await refreshRosterDataWithReport({
          roster,
          currentDataVersion,
          getDatasheet,
          getFactionManifest
        });

        setRoster(result.roster);
        const rebindNote = formatRebindSummaryMessage(result.summary);
        isCurrentPersonalScope(scope!) &&
          showToast({
            title: rosterT('notifications.updated'),
            message: rebindNote
              ? `${rosterT('notifications.refreshed')} ${rebindNote}`
              : rosterT('notifications.refreshedWahapedia'),
            type: rebindNote ? 'warning' : 'success'
          });
      });
    } catch (error) {
      console.error('Failed to refresh roster data', error);
      isCurrentPersonalScope(scope!) &&
        showToast({
          title: rosterT('notifications.refreshFailed'),
          message: rosterT('notifications.refreshError'),
          type: 'error'
        });
    } finally {
      setRefreshingRoster(false);
    }
  };

  const shareAction = useShareAction({
    title: roster.name,
    text: shareText,
    icon: canUseNativeShare ? <Share2 size={16} /> : <Copy size={16} />,
    ariaLabel: canUseNativeShare ? t('share.rosterLabel') : t('share.copyRosterLabel'),
    testId: 'share-roster-button',
    copySuccessKey: 'share.rosterCopied',
    shareSuccessKey: 'share.rosterShared'
  });

  const pageTitle = roster.name
    ? rosterT('pages.overviewTitle', { name: roster.name })
    : rosterT('pages.overview');
  useScrollToHash({ enabled: Boolean(roster.id) });

  if (!roster.id) {
    return (
      <AppLayout
        title={rosterT('pages.overview')}
        back={{ to: '/rosters', label: t('navigation.rosters') }}
      >
        <Loader />
      </AppLayout>
    );
  }

  const linkedCollection = roster.collectionId
    ? collections.find((collection) => collection.id === roster.collectionId)
    : undefined;

  const detachments = getRosterDetachments(roster);
  const tabs = [
    { label: rosterT('pages.units'), panel: <UnitsTab key="units" roster={roster} /> },
    ...detachments.map((detachment) => ({
      label: detachments.length === 1 ? rosterT('pages.detachment') : detachment.name,
      panel: (
        <DetachmentTab
          key={`detachment-${detachment.id}`}
          detachment={detachment}
          factionSlug={roster.factionSlug}
          rosterEnhancements={roster.enhancements.filter((entry) =>
            detachment.enhancements.some((candidate) => candidate.id === entry.enhancement.id)
          )}
          units={roster.units}
        />
      )
    })),
    {
      label: rosterT('pages.stratagems'),
      panel: (
        <StratagemsTab
          key="stratagems"
          coreStratagems={coreStratagems}
          detachmentStratagems={detachments.flatMap((detachment) => detachment.stratagems)}
          units={roster.units}
          loadingCore={loadingCoreStratagems}
          coreError={coreStratagemsError}
        />
      )
    }
  ];

  return (
    <AppLayout
      title={pageTitle}
      back={{ to: '/rosters', label: t('navigation.rosters') }}
      crumbs={[
        { label: t('navigation.armies'), to: '/armies' },
        { label: t('navigation.rosters'), to: '/rosters' },
        { label: roster.name }
      ]}
      heading={{
        title: roster.name,
        subtitle: getRosterSubtitle(roster),
        meta: linkedCollection ? (
          <Link
            to={`/collections/${linkedCollection.id}`}
            className="pointer-events-auto relative z-10 mt-0.5 truncate text-xs font-medium text-muted hover:text-foreground"
            data-testid="roster-collection-link"
          >
            {rosterT('pages.collection', { name: linkedCollection.name })}
          </Link>
        ) : undefined
      }}
      actions={[
        {
          icon: <Pencil size={16} />,
          onClick: () => navigate(`/rosters/${roster.id}/edit`),
          ariaLabel: rosterT('pages.editUnits'),
          'data-testid': 'manage-units-button'
        },
        {
          icon: shareAction.icon,
          onClick: () => shareAction.onClick(),
          ariaLabel: shareAction.ariaLabel ?? t('share.rosterLabel'),
          'data-testid': 'share-roster-button'
        }
      ]}
      footer={
        <div className="flex flex-col gap-2">
          {auth.enabled && auth.status !== 'unconfigured' && (
            <>
              <Button
                variant="secondary"
                fullWidth
                data-testid="backup-roster-button"
                disabled={
                  backup.busy ||
                  !backup.online ||
                  limited ||
                  backup.result?.status === 'conflict' ||
                  auth.status !== 'connected' ||
                  !backup.availability
                }
                onClick={() => void backup.save()}
                aria-describedby="roster-backup-status"
              >
                {rosterT(
                  backup.busy
                    ? backup.replaying
                      ? 'backup.checking'
                      : 'backup.busy'
                    : 'backup.save'
                )}
              </Button>
              <div
                id="roster-backup-status"
                role="status"
                aria-live="polite"
                className="flex flex-col gap-1 text-sm text-muted"
              >
                {backupStatus && <p>{rosterT(`backup.${backupStatus}`)}</p>}
                {backup.availability && (
                  <p>
                    {rosterT('backup.remaining', { count: backup.availability.remaining })}
                    {backup.availability.nextAllowedAt > Date.now() && (
                      <>
                        {' '}
                        {rosterT('backup.next', {
                          date: new Date(backup.availability.nextAllowedAt).toLocaleString(
                            i18n.resolvedLanguage
                          )
                        })}
                      </>
                    )}
                  </p>
                )}
                {auth.status !== 'connected' && (
                  <Link to="/settings" className="text-foreground underline focus-ring-primary">
                    {rosterT('backup.settings')}
                  </Link>
                )}
              </div>
            </>
          )}
          <Button
            variant="secondary"
            fullWidth
            onClick={handleExportJson}
            data-testid="export-button"
          >
            <Download size={16} />
            {rosterT('pages.export')}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="surface-card p-3">
          <RosterHeader roster={roster} />
        </div>

        {isRosterStale ? (
          <Alert variant="warning" title={rosterT('pages.stale')} className="gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm text-muted">{rosterT('pages.staleMessage')}</span>
              <Button
                variant="secondary"
                onClick={() => void handleRefreshRosterData()}
                disabled={refreshingRoster}
                data-testid="refresh-roster-data"
                className="inline-flex items-center gap-2"
              >
                <RefreshCw className="h-4 w-4" />
                {rosterT(refreshingRoster ? 'pages.refreshing' : 'pages.refresh')}
              </Button>
            </div>
          </Alert>
        ) : null}

        <RosterIssues roster={roster} />

        {/* Units, Detachment & Stratagems */}
        <Tabs tabs={tabs.map((tab) => tab.label)} data-testid="roster-tabs">
          {tabs.map((tab) => tab.panel)}
        </Tabs>
      </div>
    </AppLayout>
  );
};

const RosterPage: FC = () => {
  const { rosterId } = useParams<{ rosterId: string }>();

  return (
    <RosterProvider rosterId={rosterId}>
      <RosterView />
    </RosterProvider>
  );
};

export default RosterPage;
