import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const CLIENT_BUNDLE = new URL('../lib/client.js', import.meta.url);

async function loadBuiltClientPlugin() {
  const source = await readFile(CLIENT_BUNDLE, 'utf8');
  let registered = null;
  const reactStub = {
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_sub, get) => get(),
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    window: {
      __ModuleLoader__: {
        load(entry) {
          registered = entry;
        },
      },
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });
  assert.ok(registered && typeof registered.factory === 'function', 'lib/client.js must register a factory');
  return registered.factory((id) => {
    if (id === 'react') return reactStub;
    throw new Error(`Unexpected require(${id})`);
  });
}

function createStrictLocaleService() {
  const dicts = new Map();
  return {
    dicts,
    bind(ns) {
      return (key) => `${ns}:${key}`;
    },
    register(ns, localeOrDicts, dict) {
      const pairs = typeof localeOrDicts === 'string' ? [[localeOrDicts, dict]] : Object.entries(localeOrDicts);
      let locales = dicts.get(ns);
      if (!locales) {
        locales = new Map();
        dicts.set(ns, locales);
      }
      for (const [locale] of pairs) {
        if (locales.has(locale)) {
          throw new Error(`locale namespace "${ns}" already has locale "${locale}"`);
        }
      }
      for (const [locale, entries] of pairs) {
        locales.set(locale, entries);
      }
      return () => {
        const owner = dicts.get(ns);
        if (!owner) return;
        for (const [locale, entries] of pairs) {
          if (owner.get(locale) === entries) owner.delete(locale);
        }
      };
    },
  };
}

function createMockClientCtx(locale, { failMount = false } = {}) {
  const cleanups = [];
  const ctx = {
    locale,
    logger: { warn() {} },
    configForms: {
      get() {
        return {
          getSnapshot: () => ({ status: 'ready', value: {}, writable: true }),
          subscribe: () => () => {},
          set: async () => true,
          unset: async () => true,
        };
      },
    },
    shortcuts: {
      register: () => () => {},
    },
    slots: {
      inject: (_name, fn) => {
        fn();
        return () => {};
      },
      register: () => () => {},
    },
    remote: {
      async $mount() {
        if (failMount) throw new Error('simulated remote mount failure');
        return () => {};
      },
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    inject() {},
    disposeAll() {
      for (const fn of cleanups.splice(0).reverse()) fn();
    },
  };
  return ctx;
}

test('client apply disposes locale dictionaries on unload so in-page plugin hot-sync reloads cleanly', async () => {
  const plugin = await loadBuiltClientPlugin();
  const locale = createStrictLocaleService();

  const firstCtx = createMockClientCtx(locale);
  await plugin.apply(firstCtx);
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('zh'), true);
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('en'), true);

  // Unload first instance (simulating DSH in-page client plugin resync)
  firstCtx.disposeAll();
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('zh'), false);
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('en'), false);

  // Second apply in the same page must NOT throw "already has locale \"zh\""
  const secondCtx = createMockClientCtx(locale);
  await assert.doesNotReject(() => plugin.apply(secondCtx));
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('zh'), true);
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('en'), true);
  secondCtx.disposeAll();
});

test('client apply cleans up registered locale dictionaries if a later async mount step fails', async () => {
  const plugin = await loadBuiltClientPlugin();
  const locale = createStrictLocaleService();

  const failingCtx = createMockClientCtx(locale, { failMount: true });
  await assert.rejects(() => plugin.apply(failingCtx), /simulated remote mount failure/);
  // Cordis unwinds registered effects when apply() rejects
  failingCtx.disposeAll();
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('zh'), false);
  assert.equal(locale.dicts.get('local-prompt-assist')?.has('en'), false);

  const retryCtx = createMockClientCtx(locale);
  await assert.doesNotReject(() => plugin.apply(retryCtx));
  retryCtx.disposeAll();
});

test('conversation PromptAssistView reserves bottom clearance above the floating composer card', async () => {
  const source = await readFile(CLIENT_BUNDLE, 'utf8');
  const rule = source.match(/\.dsh-pa-view\{[^}]+\}/)?.[0] ?? '';
  assert.ok(rule, 'built lib/client.js must include .dsh-pa-view rule');
  const paddingMatch = rule.match(/padding:\s*26px\s+32px\s+(\d+)px/);
  assert.ok(paddingMatch && Number(paddingMatch[1]) >= 160, `expected >=160px bottom padding, got: ${rule}`);
  assert.match(rule, /scroll-padding-bottom:\s*\d+px/);
});
