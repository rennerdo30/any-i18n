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

test('describeHttpError explains common statuses', () => {
  assert.match(Providers.describeHttpError(401, ''), /API key/);
  assert.match(Providers.describeHttpError(503, 'down'), /Server error \(503\).*down/);
  assert.match(Providers.describeHttpError(418, ''), /Provider error \(418\)/);
});
