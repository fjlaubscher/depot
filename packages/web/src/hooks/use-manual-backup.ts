import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthContext } from '@/contexts/auth/context';
import { usePersonalSession } from '@/contexts/personal/context';
import { offlineStorage } from '@/data/offline-storage';
import {
  isCurrentPersonalScope,
  getPersonalSession,
  subscribeSyncState
} from '@/data/personal-session';
import { transferRoster, type RosterTransferResult } from '@/data/sync/roster-write';
import type { SyncAvailability } from '@/data/sync/types';

export function useManualBackup(id: string, flush: () => Promise<void>) {
  const auth = useAuthContext();
  const { scope } = usePersonalSession();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RosterTransferResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [availability, setAvailability] = useState<SyncAvailability | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const active = useRef<AbortController | null>(null);
  const running = useRef(false);
  const refresh = useCallback(
    async (signal: AbortSignal) => {
      if (!id || !scope?.accountId || !auth.enabled) return;
      const [available, record] = await Promise.all([
        offlineStorage.getSyncAvailability(scope, Date.now()),
        offlineStorage.getRosterSync(id, scope)
      ]);
      if (signal.aborted || !isCurrentPersonalScope(scope)) return;
      setAvailability(available);
      if (!running.current) setReplaying(!!record?.pending);
      if (record?.rejection) setResult({ status: 'rejected', availability: available });
      else if (record?.blocked) setResult({ status: 'conflict', availability: available });
    },
    [id, scope, auth.enabled]
  );
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    setResult(null);
    setError(null);
    setAvailability(null);
    setReplaying(false);
    setBusy(false);
    running.current = false;
    const update = () => {
      void refresh(controller.signal).catch(() => {
        if (!controller.signal.aborted) setError('storage');
      });
    };
    const foreground = () => {
      if (document.visibilityState !== 'hidden') update();
    };
    const network = () => {
      setOnline(navigator.onLine);
      update();
    };
    update();
    const unsubscribe = subscribeSyncState(update);
    document.addEventListener('visibilitychange', foreground);
    window.addEventListener('online', network);
    window.addEventListener('offline', network);
    return () => {
      controller.abort();
      unsubscribe();
      document.removeEventListener('visibilitychange', foreground);
      window.removeEventListener('online', network);
      window.removeEventListener('offline', network);
    };
  }, [refresh]);
  useEffect(() => {
    const delay = (availability?.nextAllowedAt ?? 0) - Date.now();
    const signal = active.current?.signal;
    if (delay <= 0 || !signal) return;
    const timer = setTimeout(
      () => {
        void refresh(signal).catch(() => {});
      },
      Math.min(delay, 2147483647)
    );
    return () => clearTimeout(timer);
  }, [availability, refresh]);
  const save = useCallback(async () => {
    if (running.current || !scope?.accountId || !id || !active.current || !auth.enabled) return;
    const controller = active.current;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      if (auth.status !== 'connected') {
        setResult({ status: 'connection_required', availability: availability! });
        return;
      }
      const next = await transferRoster(id, scope, flush, controller.signal);
      if (
        !controller.signal.aborted &&
        isCurrentPersonalScope(scope) &&
        getPersonalSession().status === 'ready'
      ) {
        setResult(next);
        setAvailability(next.availability);
      }
    } catch (cause) {
      if (
        !controller.signal.aborted &&
        isCurrentPersonalScope(scope) &&
        getPersonalSession().status === 'ready'
      )
        setError(
          cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : 'validation'
        );
    } finally {
      if (!controller.signal.aborted) {
        running.current = false;
        setBusy(false);
        await refresh(controller.signal).catch(() => {});
      }
    }
  }, [id, scope, flush, auth.enabled, auth.status, availability, refresh]);
  return { busy, result, error, availability, replaying, online, save };
}
