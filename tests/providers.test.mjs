import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The extension loads the file as a classic script; evaluate it the same way.
const source = readFileSync(new URL('../extension/shared/providers.js', import.meta.url), 'utf8');
const workerSource = readFileSync(new URL('../extension/background/service-worker.js', import.meta.url), 'utf8');
const context = {};
vm.runInNewContext(source, context);
const Providers = context.AnyI18nProviders;

// Values from the vm context have foreign prototypes; compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadWorker(globals) {
  globals.chrome.i18n ||= { getMessage() { return ''; } };
  vm.runInNewContext(source, globals);
  vm.runInContext(workerSource, globals);
  return globals;
}

test('chatEndpoint accepts bare hosts, /v1 bases and full endpoints', () => {
  assert.equal(Providers.chatEndpoint('http://localhost:1234'), 'http://localhost:1234/v1/chat/completions');
  assert.equal(Providers.chatEndpoint('http://localhost:1234/'), 'http://localhost:1234/v1/chat/completions');
  assert.equal(Providers.chatEndpoint('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(
    Providers.chatEndpoint('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1/chat/completions'
  );
});

test('modelsEndpoint mirrors chatEndpoint', () => {
  assert.equal(Providers.modelsEndpoint('http://localhost:11434'), 'http://localhost:11434/v1/models');
  assert.equal(Providers.modelsEndpoint('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/v1/models');
  assert.equal(
    Providers.modelsEndpoint('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1/models'
  );
});

test('resolve fills provider defaults and clamps execution settings', () => {
  const local = Providers.resolve({ provider: 'ollama' });
  assert.equal(local.baseUrl, 'http://localhost:11434');
  assert.equal(local.model, 'qwen3');
  assert.equal(local.parallel, 1);
  assert.equal(local.needsKey, false);

  const cloud = Providers.resolve({
    provider: 'deepseek',
    apiKeys: { deepseek: 'k' },
    batchSize: { deepseek: 500 },
    parallel: { deepseek: 0 },
    urls: { deepseek: 'https://proxy.example.com/' }
  });
  assert.equal(cloud.baseUrl, 'https://proxy.example.com');
  assert.equal(cloud.model, 'deepseek-v4-flash');
  assert.equal(cloud.apiKey, 'k');
  assert.equal(cloud.batchSize, Providers.LIMITS.batchSize.max);
  assert.equal(cloud.parallel, Providers.LIMITS.parallel.min);

  assert.equal(Providers.resolve({ provider: 'nope' }).provider, Providers.DEFAULT_SETTINGS.provider);
  assert.equal(Providers.resolve(undefined).provider, 'lmstudio');
});

test('resolve does not share nested maps with the defaults', () => {
  const first = Providers.resolve({});
  first.settings.urls.lmstudio = 'http://changed';
  assert.equal(Providers.resolve({}).baseUrl, 'http://localhost:1234');
});

test('languageName turns codes into names and passes free text through', () => {
  assert.equal(Providers.languageName('de'), 'German');
  assert.equal(Providers.languageName('ja'), 'Japanese');
  assert.equal(Providers.languageName('pt-BR'), 'Brazilian Portuguese');
  assert.equal(Providers.languageName('German'), 'German');
  assert.equal(Providers.languageName('Klingon'), 'Klingon');
});

test('makeBatches limits by count and by characters', () => {
  assert.deepEqual(plain(Providers.makeBatches(['a', 'b', 'c'], 2)), [['a', 'b'], ['c']]);
  const long = 'x'.repeat(4000);
  assert.deepEqual(plain(Providers.makeBatches([long, long, 'y'], 10)), [[long], [long, 'y']]);
  assert.deepEqual(plain(Providers.makeBatches(['z'.repeat(9000)], 10)), [['z'.repeat(9000)]]);
  assert.deepEqual(plain(Providers.makeBatches([], 10)), []);
});

test('parseBatchReply accepts clean, fenced and reasoning-wrapped arrays', () => {
  assert.deepEqual(plain(Providers.parseBatchReply('["Hallo","Welt"]', 2)), ['Hallo', 'Welt']);
  assert.deepEqual(plain(Providers.parseBatchReply('```json\n["Hallo", "Welt"]\n```', 2)), ['Hallo', 'Welt']);
  assert.deepEqual(plain(Providers.parseBatchReply('<think>the user wants [German]</think>\n["Hallo","Welt"]', 2)),
    ['Hallo', 'Welt']
  );
  assert.deepEqual(plain(Providers.parseBatchReply('Here you go: ["Eins", 2]', 2)), ['Eins', '2']);
});

test('parseBatchReply rejects replies that do not line up', () => {
  assert.equal(Providers.parseBatchReply('["Hallo"]', 2), null);
  assert.equal(Providers.parseBatchReply('Hallo, Welt', 2), null);
  assert.equal(Providers.parseBatchReply('["Hallo", {"x": 1}]', 2), null);
  assert.equal(Providers.parseBatchReply('[broken', 1), null);
});

test('batchMessages names the language and carries the texts as JSON', () => {
  const messages = Providers.batchMessages(['Hello', 'A "quote"'], 'de');
  assert.match(messages[0].content, /into German/);
  assert.match(messages[0].content, /exactly 2 items/);
  assert.deepEqual(JSON.parse(messages[1].content), ['Hello', 'A "quote"']);
});

test('replyContent and modelIds read OpenAI and Ollama shapes', () => {
  assert.equal(Providers.replyContent({ choices: [{ message: { content: 'ok' } }] }), 'ok');
  assert.throws(() => Providers.replyContent({ choices: [] }));
  assert.deepEqual(plain(Providers.modelIds({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] })), ['a', 'b']);
  assert.deepEqual(plain(Providers.modelIds({ models: [{ name: 'qwen3:8b' }] })), ['qwen3:8b']);
  assert.deepEqual(plain(Providers.modelIds(null)), []);
});

test('samplingOptions preserves the temperature for dedicated provider presets', () => {
  assert.deepEqual(plain(Providers.samplingOptions('deepseek', 'deepseek-v4-flash')), { temperature: 0.2 });
  assert.deepEqual(plain(Providers.samplingOptions('ollama', 'qwen3')), { temperature: 0.2 });
  assert.deepEqual(plain(Providers.samplingOptions('lmstudio', '')), { temperature: 0.2 });
  assert.deepEqual(plain(Providers.samplingOptions('lmstudio', 'openai/gpt-5.4-mini')), {});
  assert.deepEqual(plain(Providers.samplingOptions('lmstudio', 'openai/gpt-6-luna')), {});
  assert.deepEqual(plain(Providers.samplingOptions('lmstudio', 'o4-mini')), {});
});

test('resolve isolates temperature overrides by provider, endpoint and model', () => {
  const stored = { provider: 'openai', models: { openai: 'gpt-4.1-mini' } };
  const target = Providers.resolve(stored);
  const key = Providers.temperatureKey(target);
  stored.temperatureOverrides = { [key]: 0 };
  assert.equal(Providers.resolve(stored).temperature, 0);
  assert.equal(Providers.resolve({
    ...stored, urls: { openai: 'https://api.openai.com/v1/chat/completions/' }
  }).temperature, 0);
  assert.equal(Providers.resolve({ ...stored, models: { openai: 'gpt-6-luna' } }).temperature, undefined);
  assert.equal(Providers.resolve({ ...stored, urls: { openai: 'https://gateway.example' } }).temperature, undefined);
  assert.equal(Providers.resolve({
    ...stored,
    provider: 'lmstudio',
    urls: { lmstudio: target.baseUrl },
    models: { lmstudio: target.model }
  }).temperature, undefined);
  for (const invalid of [null, '0.2', -1, 2.1, Infinity]) {
    stored.temperatureOverrides[key] = invalid;
    assert.equal(Providers.resolve(stored).temperature, undefined);
  }
});

test('the service worker translates with default-only models on the first request', async () => {
  const requests = [];
  const worker = loadWorker({
    chrome: {
      runtime: { onInstalled: { addListener() {} }, onMessage: { addListener() {} } }
    },
    AbortController,
    setTimeout,
    clearTimeout,
    async fetch(url, options) {
      const body = JSON.parse(options.body);
      requests.push({ url, body });
      if ('temperature' in body && body.model !== 'gpt-4.1-mini') {
        return new Response(JSON.stringify({
          error: {
            message: "Only the default (1) value is supported for 'temperature'.",
            param: 'temperature'
          }
        }), { status: 400 });
      }
      const content = Array.isArray(body.messages[0].content) ? 'Settings' : '["Settings"]';
      return Response.json({ choices: [{ message: { content } }] });
    }
  });

  for (const [model, baseUrl] of [
    ['gpt-6-luna', 'https://api.openai.com'],
    ['gateway/translation-alias', 'https://gateway.example/v1']
  ]) {
    const resolved = worker.AnyI18nProviders.resolve({
      provider: 'openai',
      models: { openai: model },
      urls: { openai: baseUrl }
    });
    assert.deepEqual(plain(await worker.translateBatch(resolved, ['設定'], 'en')), ['Settings']);
  }
  assert.equal(await worker.extractWithVisionModel('data:image/png;base64,AA==', {
    visionUrl: 'https://vision.example/v1',
    visionModel: 'vision-alias'
  }), 'Settings');

  assert.deepEqual(requests.map(({ url, body }) => [url, body.model]), [
    ['https://api.openai.com/v1/chat/completions', 'gpt-6-luna'],
    ['https://gateway.example/v1/chat/completions', 'gateway/translation-alias'],
    ['https://vision.example/v1/chat/completions', 'vision-alias']
  ]);
  assert.ok(requests.every(({ body }) => !Object.hasOwn(body, 'temperature')));

  const settings = { provider: 'openai', models: { openai: 'gpt-4.1-mini' } };
  const key = worker.AnyI18nProviders.temperatureKey(worker.AnyI18nProviders.resolve(settings));
  settings.temperatureOverrides = { [key]: 0 };
  await worker.translateBatch(worker.AnyI18nProviders.resolve(settings), ['設定'], 'en');
  assert.equal(requests.at(-1).body.temperature, 0);
  delete settings.temperatureOverrides[key];
  await worker.translateBatch(worker.AnyI18nProviders.resolve(settings), ['設定'], 'en');
  assert.ok(!Object.hasOwn(requests.at(-1).body, 'temperature'));
});

test('OCR creates one offscreen document for concurrent requests and reuses it', async () => {
  let documentExists = false;
  let creations = 0;
  const worker = loadWorker({
    chrome: {
      runtime: {
        onInstalled: { addListener() {} },
        onMessage: { addListener() {} },
        getURL: path => 'chrome-extension://test/' + path,
        async getContexts(filter) {
          assert.deepEqual(plain(filter), {
            contextTypes: ['OFFSCREEN_DOCUMENT'],
            documentUrls: ['chrome-extension://test/offscreen/offscreen.html']
          });
          return documentExists ? [{}] : [];
        }
      },
      offscreen: {
        async createDocument({ url }) {
          assert.equal(url, 'offscreen/offscreen.html');
          creations++;
          documentExists = true;
        }
      }
    }
  });

  await Promise.all([worker.ensureOffscreenDocument(), worker.ensureOffscreenDocument()]);
  await worker.ensureOffscreenDocument();
  assert.equal(creations, 1);
});

test('rate limits distinguish quota and read retry hints without a model-name table', () => {
  const headers = values => new Headers(values);
  const info = (values, error, now = 0) =>
    plain(Providers.rateLimitInfo(headers(values), JSON.stringify({ error }), now));
  assert.deepEqual(info({ 'Retry-After': '2.5' }, {}), { delay: 2500 });
  assert.deepEqual(info({ 'Retry-After': 'Thu, 01 Jan 1970 00:00:05 GMT' }, {}, 1000), { delay: 4000 });
  assert.deepEqual(info({}, { message: 'Please try again in 186ms.' }), { delay: 186 });
  assert.deepEqual(info({
    'x-ratelimit-remaining-tokens': '0',
    'x-ratelimit-reset-tokens': '1m2.5s',
    'x-ratelimit-remaining-requests': '7',
    'x-ratelimit-reset-requests': '5m'
  }, {}), { delay: 62500 });
  assert.deepEqual(info({ 'Retry-After': '2' }, { code: 'insufficient_quota' }), { quota: true });
});

test('temporary 429 pauses other workers, respects Retry-After, and Stop cancels a wait', async () => {
  let now = 0;
  let id = 0;
  const timers = new Map();
  const requests = [];
  const worker = loadWorker({
    chrome: { runtime: { onInstalled: { addListener() {} }, onMessage: { addListener() {} } } },
    AbortController,
    Date: class extends Date { static now() { return now; } },
    Math: Object.assign(Object.create(Math), { random: () => 0 }),
    setTimeout(callback, delay) {
      timers.set(++id, { callback, at: now + delay });
      return id;
    },
    clearTimeout: timer => timers.delete(timer),
    async fetch(_url, { body }) {
      requests.push({ model: JSON.parse(body).model, at: now });
      if (requests.length === 1) return new Response('{}', { status: 429, headers: { 'Retry-After': '2' } });
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    }
  });
  const target = { baseUrl: 'https://api.example.com', model: 'gpt-6-luna' };
  const first = worker.chat(target, []);
  await new Promise(setImmediate);
  const stop = new AbortController();
  const waiting = assert.rejects(worker.chat(target, [], undefined, stop.signal), { name: 'AbortError' });
  const other = worker.chat({ ...target, model: 'other' }, []);
  assert.equal(await other, 'ok');
  assert.deepEqual(requests.map(request => request.at), [0, 0]);
  stop.abort();
  await waiting;
  now = 2000;
  for (const [timer, { at, callback }] of timers) {
    if (at <= now) {
      timers.delete(timer);
      callback();
    }
  }
  assert.equal(await first, 'ok');
  assert.deepEqual(requests, [
    { model: 'gpt-6-luna', at: 0 }, { model: 'other', at: 0 }, { model: 'gpt-6-luna', at: 2000 }
  ]);
});

test('a quota error stops queued work and keeps the translations already returned', async () => {
  const state = {};
  let calls = 0;
  const worker = loadWorker({
    chrome: {
      runtime: { onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
      i18n: { getMessage() { return ''; } },
      storage: { local: { async get(key) { return { [key]: state[key] }; }, async set(values) { Object.assign(state, values); } } }
    },
    AbortController,
    clearTimeout,
    setTimeout,
    async fetch() {
      if (++calls === 1) return Response.json({ choices: [{ message: { content: '["First translated"]' } }] });
      return Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
    }
  });
  const result = await worker.translateDirect(
    { domain: 'example.com', language: 'en', keys: { a: 'First', b: 'Second', c: 'Third' } },
    { baseUrl: 'https://api.example.com', model: 'gpt-6-luna', batchSize: 1, parallel: 1 }
  );
  assert.equal(calls, 2);
  assert.equal(result.success, true);
  assert.equal(result.failed, 2);
  assert.match(result.error, /quota exhausted/);
  assert.deepEqual(plain(state.translations['example.com'].en), { a: 'First translated' });
});

test('summaries include image text and recover when the provider rejects the input length', async () => {
  const summarySource = readFileSync(new URL('../extension/background/page-summary.js', import.meta.url), 'utf8');
  const url = 'https://example.com/page';
  const session = {};
  const requests = [];
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  const worker = loadWorker({
    chrome: {
      runtime: { onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
      storage: {
        local: { async get() { return { providerSettings: { provider: 'ollama' } }; } },
        session: {
          async get(key) { return { [key]: session[key] }; },
          async set(values) {
            Object.assign(session, structuredClone(values));
            const state = session['pageSummary:1'];
            if (state.status !== 'running') finish(state);
          }
        }
      },
      tabs: { async sendMessage(_tab, message) {
        assert.equal(message.includeImages, true);
        return {
          url, title: 'Plan options', sourceLanguage: 'ja', truncated: false,
          text: 'HEAD '.repeat(200) + 'END-OF-PAGE', imageCount: 3,
          images: [{ url: 'banner', alt: 'Plan prices' }, { url: 'broken', alt: 'Other conditions' }]
        };
      } }
    },
    AbortController,
    clearTimeout,
    setTimeout,
    async fetch(_url, { body }) {
      const content = JSON.parse(body).messages[1].content;
      const source = JSON.parse(content).source;
      requests.push(source);
      if (source.length >= 1000) {
        return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
      }
      const answer = source === 'Notes\n\nNotes' ? 'Final answer' : 'Notes';
      return Response.json({ choices: [{ message: { content: answer } }] });
    }
  });
  worker.fetchImageAsDataUrl = async url => {
    if (url === 'broken') throw new Error('Not found');
    return 'data:image/png;base64,AA==';
  };
  worker.extractImageText = async (_data, settings) => {
    assert.equal(settings.ocrLanguages, 'jpn+eng');
    return '料金 900円';
  };
  vm.runInContext(summarySource, worker);
  await worker.PageSummary.start({ tabId: 1, url, language: 'en', includeImages: true });
  const result = await finished;
  assert.equal(result.status, 'done');
  assert.equal(result.text, 'Final answer');
  assert.equal(result.imageRead, 1);
  assert.equal(result.imageFailed, 1);
  assert.equal(result.imageSkipped, 1);
  assert.match(requests[0], /END-OF-PAGE[\s\S]*料金 900円[\s\S]*Other conditions/);
  assert.equal(requests.length, 4);
  assert.equal((await worker.PageSummary.get({ tabId: 1, url })).text, 'Final answer');
  assert.equal(await worker.PageSummary.get({ tabId: 1, url: 'https://example.com/new' }), null);
});

test('describeHttpError explains common statuses', () => {
  assert.match(Providers.describeHttpError(401, ''), /API key/);
  assert.match(Providers.describeHttpError(503, 'down'), /Server error \(503\).*down/);
  assert.match(Providers.describeHttpError(418, ''), /Provider error \(418\)/);
});
