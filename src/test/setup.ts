// Vitest setup: IndexedDB polyfill so Dexie works in jsdom.
import 'fake-indexeddb/auto';

// Some jsdom builds (observed with jsdom 30 under Node 26) expose
// window.location but no localStorage, which makes every test that touches
// storage die in beforeEach before the code under test runs. Provide a plain
// in-memory implementation only when the environment has none, so CI (which
// does expose the real one) keeps its behaviour.
if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map<string, string>();
  const storage = {
    get length() {
      return store.size;
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    getItem: (key: string) => (store.has(String(key)) ? store.get(String(key))! : null),
    setItem: (key: string, value: string) => {
      store.set(String(key), String(value));
    },
    removeItem: (key: string) => {
      store.delete(String(key));
    },
    clear: () => {
      store.clear();
    },
  };
  // writable: the two-till drill replaces globalThis.localStorage per till.
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true, writable: true });
}
