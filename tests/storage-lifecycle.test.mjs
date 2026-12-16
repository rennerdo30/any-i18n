import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const constantsSource = readFileSync(new URL('../extension/shared/constants.js', import.meta.url), 'utf8');
const storageSource = readFileSync(new URL('../extension/shared/storage.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content/content-script.js', import.meta.url), 'utf8');
const providersSource = readFileSync(new URL('../extension/shared/providers.js', import.meta.url), 'utf8');
const workerSource = readFileSync(new URL('../extension/background/service-worker.js', import.meta.url), 'utf8');

function loadContentScript() {
  const storageSetCalls = [];
  let scanCalls = 0;
  let onMessageListener = null;

  const chrome = {
    i18n: { getMessage() { return ''; } },
    storage: {
      local: {
        async get() { return {}; },
        async set(data) { storageSetCalls.push(data); },
        async remove() {}
      },
      onChanged: { addListener() {} }
    },
    runtime: {
      onMessage: { addListener(fn) { onMessageListener = fn; } },
      sendMessage: async () => ({})
    }
  };

  const globals = {
    chrome,
    window: {
      location: { href: 'https://www.youtube.com/watch?v=test' },
      addEventListener() {}
    },
    document: { body: {} },
    history: { pushState() {}, replaceState() {} },
    location: { href: 'https://www.youtube.com/watch?v=test' },
    getDomain: () => 'www.youtube.com',
    DomScanner: {
      scan() { scanCalls += 1; },
      getTextNodes() { return [{ key: 'hero.title', originalText: 'Hello world' }]; },
      clear() {}
    },
    TextReplacer: {
      isApplied() { return false; },
      getAppliedCount() { return 0; },
      applyTranslations() {},
      revert() {},
      reset() {}
    },
    MutationHandler: { start() {}, stop() {} },
    PageUi: { hideProgress() {}, hideTooltip() {}, notify() {}, showProgress() {}, finishProgress() {}, languageLabel: (l) => l },
    setTimeout,
    clearTimeout,
    URL,
    Set,
    Map,
    Promise,
    Date,
    Object,
    Array
  };

  vm.runInNewContext(constantsSource, globals);
  vm.runInContext(storageSource, globals);
  vm.runInContext(contentSource, globals);

  return {
    globals,
    storageSetCalls,
    getScanCalls: () => scanCalls,
    sendMessage(message) {
      let response;
      onMessageListener(message, {}, (value) => { response = value; });
      return response;
    }
  };
}

test('content script stays idle on page load and never persists domainKeys', async () => {
  const env = loadContentScript();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(env.getScanCalls(), 0);
  assert.deepEqual(env.storageSetCalls, []);
  assert.equal(env.globals.STORAGE_KEYS.domainKeys, undefined);
  assert.equal(env.globals.StorageManager.setDomainKeys, undefined);

  const keysResponse = env.sendMessage({ type: 'GET_KEYS' });
  assert.equal(env.getScanCalls(), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(keysResponse)), { keys: { 'hero.title': 'Hello world' } });
  assert.deepEqual(env.storageSetCalls, []);

  const exported = env.sendMessage({ type: 'EXPORT_KEYS' });
  assert.equal(env.getScanCalls(), 1);
  assert.equal(exported._meta.keyCount, 1);
  assert.deepEqual(env.storageSetCalls, []);
});

test('service worker removes legacy domainKeys on update and startup', async () => {
  const removed = [];
  const installed = [];
  const started = [];

  const chrome = {
    i18n: { getMessage() { return ''; } },
    storage: {
      local: {
        async get() { return { providerSettings: { provider: 'lmstudio' } }; },
        async set() {},
        async remove(key) { removed.push(key); }
      }
    },
    runtime: {
      onInstalled: { addListener(fn) { installed.push(fn); } },
      onStartup: { addListener(fn) { started.push(fn); } },
      onMessage: { addListener() {} },
      getURL: (p) => 'chrome-extension://test/' + p
    },
    tabs: { create() {}, onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    commands: { onCommand: { addListener() {} } },
    contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} }
  };

  const globals = {
    chrome,
    AnyI18nLanguages: { normalizeLanguage: (l) => l },
    AnyI18nPageSummary: {},
    Map,
    Set,
    Promise,
    Date,
    Object,
    Array,
    URL,
    setTimeout,
    clearTimeout
  };

  vm.runInNewContext(providersSource, globals);
  vm.runInContext(workerSource, globals);

  assert.equal(installed.length, 1);
  assert.equal(started.length, 1);

  installed[0]({ reason: 'update' });
  started[0]();

  assert.deepEqual(removed, ['domainKeys', 'domainKeys']);
});
