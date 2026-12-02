import { usePersonalSession } from '@/contexts/personal/context';
import { runPersonalTask, isCurrentPersonalScope } from '@/data/personal-session';
import { useCallback } from 'react';
import type { depot } from '@depot/core';

import { offlineStorage } from '@/data/offline-storage';
import useAsync from './use-async';

interface UseBookmarks {
  bookmarks: depot.Bookmark[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  isBookmarked: (id: string) => boolean;
  toggleBookmark: (bookmark: depot.Bookmark) => Promise<boolean>;
}

function useBookmarks(): UseBookmarks {
  const { scope } = usePersonalSession();
  const { data, loading, error, refresh } = useAsync(
    () => runPersonalTask(scope!, () => offlineStorage.getBookmarks()),
    [scope]
  );

  const bookmarks = data ?? [];

  const isBookmarked = useCallback(
    (id: string) => bookmarks.some((bookmark) => bookmark.id === id),
    [bookmarks]
  );

  const toggleBookmark = useCallback(
    (bookmark: depot.Bookmark) =>
      runPersonalTask(scope!, async () => {
        const nextBookmarked = await offlineStorage.toggleBookmark(bookmark, scope!);
        if (isCurrentPersonalScope(scope!)) await refresh();
        return nextBookmarked;
      }),
    [refresh, scope]
  );

  return {
    bookmarks,
    loading,
    error,
    refresh,
    isBookmarked,
    toggleBookmark
  };
}

export default useBookmarks;
