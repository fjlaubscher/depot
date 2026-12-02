import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, vi } from 'vitest';
import i18n from './i18n';

const translations = import.meta.glob('./locales/*/*.json', { eager: true, import: 'default' });
for (const [path, resources] of Object.entries(translations)) {
  const [, , language, file] = path.split('/');
  i18n.addResourceBundle(language, file.replace('.json', ''), resources);
}

beforeAll(() => {
  if (!import.meta.env.VITE_APP_VERSION) {
    (import.meta.env as Record<string, string>).VITE_APP_VERSION = 'test';
  }
});

// jsdom does not implement <dialog> showModal/close.
HTMLDialogElement.prototype.showModal ??= function () {
  this.setAttribute('open', '');
};
HTMLDialogElement.prototype.close ??= function () {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

// jsdom does not implement matchMedia (theme + responsive hooks depend on it).
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  addListener: vi.fn(),
  removeListener: vi.fn(),
  dispatchEvent: vi.fn()
})) as unknown as typeof window.matchMedia;

// Mock IndexedDB globally for all tests
const mockIDBDatabase = {
  transaction: vi.fn().mockReturnValue({
    objectStore: vi.fn().mockReturnValue({
      get: vi.fn().mockReturnValue({
        onsuccess: null,
        onerror: null,
        result: null
      }),
      put: vi.fn().mockReturnValue({
        onsuccess: null,
        onerror: null
      }),
      delete: vi.fn().mockReturnValue({
        onsuccess: null,
        onerror: null
      }),
      clear: vi.fn().mockReturnValue({
        onsuccess: null,
        onerror: null
      }),
      openCursor: vi.fn().mockReturnValue({
        onsuccess: null,
        onerror: null
      })
    })
  }),
  close: vi.fn(),
  objectStoreNames: {
    contains: vi.fn().mockReturnValue(false)
  }
};

const mockIDBRequest = {
  onsuccess: null,
  onerror: null,
  onupgradeneeded: null,
  result: mockIDBDatabase
};

// Mock IndexedDB
Object.defineProperty(global, 'indexedDB', {
  value: {
    open: vi.fn().mockReturnValue(mockIDBRequest),
    deleteDatabase: vi.fn().mockReturnValue(mockIDBRequest)
  },
  writable: true
});

// Setup and cleanup for each test
beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
});

// Most component tests exercise UI, not IndexedDB/coordination (covered separately).
vi.mock('@/data/personal-session', () => {
  const scope = { accountId: null, generation: 0 };
  const snapshot = { status: 'ready', scope, error: null };
  return {
    getPersonalSession: () => snapshot,
    subscribePersonalSession: () => () => {},
    subscribeSyncState: () => () => {},
    notifySyncState: () => {},
    initializePersonalSession: async () => {},
    isCurrentPersonalScope: () => true,
    runPersonalTask: async (_scope: unknown, work: () => Promise<unknown>) => work(),
    registerPersonalEditor: () => () => {},
    changePersonalAccount: vi.fn(),
    PersonalSessionError: class extends Error {
      constructor(public code: string) {
        super(code);
      }
    }
  };
});
