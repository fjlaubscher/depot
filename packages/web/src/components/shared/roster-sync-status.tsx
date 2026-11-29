import { useTranslation } from 'react-i18next';
import { useRosterSync } from '@/hooks/use-roster-sync';

export function RosterSyncStatus({ showAvailability = false }: { showAvailability?: boolean }) {
  const { t, i18n } = useTranslation('settings');
  const {
    status,
    reconciliation,
    initialConflictCount,
    remaining,
    nextAllowedAt,
    retryAt,
    lastExchangeAt
  } = useRosterSync();
  const localDate = (date: number) => new Date(date).toLocaleString(i18n.resolvedLanguage);

  return (
    <div
      role="status"
      data-testid="roster-sync-status"
      className="flex flex-col gap-1 text-sm text-body"
    >
      <p>{t(`rosterSync.status.${status}`)}</p>
      {reconciliation && reconciliation !== 'complete' && (
        <p>
          {t(initialConflictCount ? 'reconciliation.choices' : 'reconciliation.pending', {
            count: initialConflictCount
          })}
        </p>
      )}
      {showAvailability && status !== 'loading' && (
        <>
          {remaining !== null && (
            <p className="text-subtle">{t('rosterSync.remaining', { count: remaining })}</p>
          )}
          {nextAllowedAt !== null && (
            <p className="text-subtle">
              {nextAllowedAt > Date.now()
                ? t('rosterSync.next', { date: localDate(nextAllowedAt) })
                : t('rosterSync.availableNow')}
            </p>
          )}
          {retryAt !== null && retryAt !== nextAllowedAt && (
            <p className="text-subtle">{t('rosterSync.retry', { date: localDate(retryAt) })}</p>
          )}
          <p className="text-subtle">
            {lastExchangeAt === null
              ? t('rosterSync.noExchange')
              : t('rosterSync.lastExchange', { date: localDate(lastExchangeAt) })}
          </p>
        </>
      )}
    </div>
  );
}
