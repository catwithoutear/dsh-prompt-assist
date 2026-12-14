import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { PromptAssist, apply, inject, Config } from '../src/index.js';
import { initialState, wireEndSeq, DEFAULT_DIRECTION_ID, DEFAULT_STYLE_ID, readVolatile } from '../src/core.js';
import { createPreviewController } from '../src/preview-state.js';
import { PUBLISHED_1308 } from './fixtures/published-1308.mjs';

function setup(stream, config = {}, extras = {}) {
  const ctx = new Context();
  const state = { ...initialState(), eligible: true, endSeq: 9,
    recent: [{ role: 'user', text: '帮我写测试' }, { role: 'assistant', text: '测试已经写好' }] };
  const agent = { id: 'session-test', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { id: 'session-test' } };
  const selection = 'selection' in extras
    ? extras.selection
    : { next: { provider: 'chosen-provider', model: 'chosen-model' } };
  const calls = [];
  const modelCalls = [];
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined });
  ctx.provide('sessionProjections', { stateOf: (_session, key) => key === 'localPromptAssist' ? state : selection });
  if (extras.skills) ctx.provide('skills', extras.skills);
  if (extras.agentDefaultModel) ctx.provide('agentDefaultModel', extras.agentDefaultModel);
  ctx.provide('llm', {
    resolveModelInfo: extras.resolveModelInfo ?? (async () => ({ reasoning: { efforts: [{ id: 'low' }] } })),
    stream(options) { calls.push(options); return stream(options); },
    listProviders: extras.listProviders ?? (() => []),
    listModels: extras.listModels ?? (async () => []),
    listModelsCalls: modelCalls,
  });
  const service = new PromptAssist(ctx, config);
  return { ctx, state, agent, calls, service, modelCalls };
}
async function* answer() {
  yield { type: 'text-delta', text: '请帮我运行这些测试。' };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
const streamOf = (...texts) => async function* () {
  for (const text of texts) yield { type: 'text-delta', text };
  yield { type: 'finish', reason: { kind: 'stop' } };
};
test('composer controller restores the real Host candidate without another model call', { timeout: 2000 }, async () => {
  const f = setup(answer);
  const c = createPreviewController({ delay: 0, predict: async (request, signal) => ({
    ok: true, value: await f.service.predict(request, signal),
  }) });
  const options = { key: 'session-test:9:chosen-model', valid: true, visible: true, ready: true,
    request: { sessionId: f.agent.id, endSeq: 9 } };
  const ready = new Promise(resolve => {
    const off = c.subscribe(() => {
      if (!c.getSnapshot().text) return;
      off(); resolve();
    });
  });
  try {
    c.sync(options); await ready;
    for (let i = 0; i < 3; i++) {
      c.pause();
      c.sync({ ...options, visible: false });
      assert.equal(c.getSnapshot().text, '');
      c.sync(options);
      assert.equal(c.getSnapshot().text, '请帮我运行这些测试。');
    }
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].provider, 'chosen-provider');
    assert.equal(f.calls[0].model, 'chosen-model');
  } finally { c.dispose(); await f.ctx.fiber.dispose(); }
});

test('Host refuses a running session even when Client supplies a completed cursor', async () => {
  const f = setup(answer);
  try {
    f.agent.status = 'running';
    assert.equal((await f.service.predict({ sessionId: f.agent.id, endSeq: 9 })).status, 'stale');
    assert.equal(f.calls.length, 0);
  } finally { await f.ctx.fiber.dispose(); }
});
test('Host chooses current session route and shares one request across callers', async () => {
  const f = setup(answer);
  try {
    const request = { sessionId: f.agent.id, endSeq: 9 };
    const results = await Promise.all([f.service.predict(request), f.service.predict(request)]);
    assert.equal(results[0].text, '请帮我运行这些测试。');
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(await f.service.predict(request), results[0]);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].provider, 'chosen-provider');
    assert.equal(f.calls[0].model, 'chosen-model');
    assert.deepEqual(f.calls[0].tools, []);
    assert.deepEqual(JSON.parse(f.calls[0].messages[0].content[0].text).map(row => row.role), ['user', 'assistant']);
  } finally { await f.ctx.fiber.dispose(); }
});
test('a new turn invalidates a prediction that finishes late', async () => {
  let proceed;
  const gate = new Promise(resolve => { proceed = resolve; });
  const f = setup(async function* () { await gate; yield* answer(); });
  try {
    const pending = f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    await Promise.resolve(); await Promise.resolve();
    f.state.eligible = false;
    f.agent.status = 'running';
    proceed();
    assert.equal((await pending).status, 'stale');
  } finally { proceed(); await f.ctx.fiber.dispose(); }
});
test('cancelling the last consumer aborts the Host generation', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const f = setup(async function* (options) {
    started();
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
    yield* answer();
  });
  const controller = new AbortController();
  try {
    const pending = f.service.predict({ sessionId: f.agent.id, endSeq: 9 }, controller.signal);
    await ready;
    controller.abort();
    assert.equal((await pending).status, 'stale');
    assert.equal(f.calls[0].signal.aborted, true);
  } finally { controller.abort(); await f.ctx.fiber.dispose(); }
});

test('a canceled cache entry does not prevent generation after the user clears the draft', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let attempt = 0;
  const f = setup(async function* (options) {
    attempt++;
    if (attempt === 1) {
      started();
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
    }
    yield* answer();
  });
  const controller = new AbortController();
  try {
    const request = { sessionId: f.agent.id, endSeq: 9 };
    const pending = f.service.predict(request, controller.signal);
    await ready;
    controller.abort();
    assert.equal((await pending).status, 'stale');
    const restored = await f.service.predict(request);
    assert.equal(restored.status, 'ready');
    assert.equal(restored.text, '请帮我运行这些测试。');
    assert.deepEqual(await f.service.predict(request), restored);
    assert.equal(f.calls.length, 2, 'one canceled attempt, one successful attempt, then cache reuse');
  } finally { controller.abort(); await f.ctx.fiber.dispose(); }
});

test('continuation uses the configured auxiliary route and sends only draft fragments', async () => {
  const f = setup(streamOf('并补一个回归测试。'), { provider: 'aux-provider', model: 'aux-model' });
  try {
    const result = await f.service.continueDraft({ sessionId: f.agent.id, endSeq: 9, prefix: '请检查这个修复', suffix: '' });
    assert.deepEqual(result, { status: 'ready', reason: 'none', text: '并补一个回归测试。' });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].provider, 'aux-provider');
    assert.equal(f.calls[0].model, 'aux-model');
    assert.equal(f.calls[0].maxTokens, 256);
    assert.deepEqual(f.calls[0].tools, []);
    const body = f.calls[0].messages[0].content[0].text;
    assert.match(body, /Human: 帮我写测试/);
    assert.match(body, /Assistant: 测试已经写好/);
    assert.match(body, /请检查这个修复<CURSOR>/);
    assert.match(body, /Continue after <CURSOR>/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('continuation refuses a running turn, a mismatched cursor and oversized output', async () => {
  const running = setup(streamOf('不应生成。'));
  try {
    running.agent.status = 'running';
    assert.equal((await running.service.continueDraft({ sessionId: running.agent.id, endSeq: 9, prefix: 'a', suffix: '' })).status, 'stale');
    assert.equal(running.calls.length, 0);
  } finally { await running.ctx.fiber.dispose(); }
  const mismatch = setup(streamOf('不应生成。'));
  try {
    assert.equal((await mismatch.service.continueDraft({ sessionId: mismatch.agent.id, endSeq: 8, prefix: 'a', suffix: '' })).status, 'stale');
  } finally { await mismatch.ctx.fiber.dispose(); }
  const long = setup(streamOf('长'.repeat(450)));
  try {
    const result = await long.service.continueDraft({ sessionId: long.agent.id, endSeq: 9, prefix: 'a', suffix: '' });
    assert.equal(result.status, 'error');
    assert.equal(result.reason, 'limit');
  } finally { await long.ctx.fiber.dispose(); }
});

test('optimize uses the built-in contract and parses the MODE protocol', async () => {
  const replace = setup(streamOf('MODE: replace\n\n请补充一个最小复现。'));
  try {
    const result = await replace.service.optimize({ sessionId: replace.agent.id, endSeq: 9,
      text: '帮我修一下', before: '上下文', after: '' });
    assert.deepEqual(result, { status: 'ready', reason: 'none', mode: 'replace', text: '请补充一个最小复现。' });
    assert.equal(replace.calls[0].maxTokens, 8192);
    assert.match(replace.calls[0].system, /^## Goal/);
    assert.match(replace.calls[0].system, /One-shot application contract/);
    assert.match(replace.calls[0].system, /MODE: replace/);
    assert.doesNotMatch(replace.calls[0].system, /\/clarify/i);
    const payload = JSON.parse(replace.calls[0].messages[0].content[0].text);
    assert.equal(payload.selection, '帮我修一下');
    assert.equal(payload.contextBefore, '上下文');
  } finally { await replace.ctx.fiber.dispose(); }
  const questions = setup(streamOf('MODE: questions\n\n1. 目标平台？\n2. 是否兼容旧版本？'));
  try {
    const result = await questions.service.optimize({ sessionId: questions.agent.id, endSeq: 9,
      text: '优化我', before: '', after: '' });
    assert.equal(result.status, 'ready');
    assert.equal(result.mode, 'questions');
  } finally { await questions.ctx.fiber.dispose(); }
});

test('a brand-new session routes through the deployment default model', async () => {
  const f = setup(streamOf('MODE: replace\n\n请说明要检查什么。'),
    {}, { selection: { lastUsed: null, pending: null },
      agentDefaultModel: { currentSelection: () => ({ provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'max' }) } });
  try {
    // A brand-new session: the projection has never recorded a request header.
    f.state.endSeq = -1;
    const result = await f.service.optimize({ sessionId: f.agent.id, endSeq: wireEndSeq(-1),
      text: '你好', before: '你好', after: '' });
    assert.equal(result.status, 'ready', JSON.stringify(result));
    assert.equal(f.calls[0].provider, 'commandcode');
    assert.equal(f.calls[0].model, 'deepseek/deepseek-v4.1-flash');
    assert.equal(f.calls[0].reasoningEffort, undefined, 'optimize leaves effort to the provider');
  } finally { await f.ctx.fiber.dispose(); }
});

test('optimize works before the first turn ever ends', async () => {
  const f = setup(streamOf('MODE: replace\n\n请说明你要检查什么。'));
  try {
    // A brand-new session: the projection reports the initial -1 cursor.
    f.state.endSeq = -1;
    f.state.eligible = false;
    f.state.recent = [];
    await assert.rejects(() => f.service.optimize({ sessionId: f.agent.id, endSeq: -1,
      text: '你好', before: '你好', after: '' }), /Invalid PromptAssistOptimizeRequest/,
    'the codec rejects -1, which is exactly why the client clamps it');
    const result = await f.service.optimize({ sessionId: f.agent.id, endSeq: wireEndSeq(-1),
      text: '你好', before: '你好', after: '' });
    assert.equal(result.status, 'ready', JSON.stringify(result));
    assert.equal(f.calls.length, 1, 'the clamped cursor reaches the model exactly once');
  } finally { await f.ctx.fiber.dispose(); }
});

test('optimize honors the clarify strategy from volatile config', async () => {
  const f = setup(streamOf('MODE: replace\n\n请补充一个最小复现。'), Config({ optimizeStrategy: 'clarify' }));
  try {
    const result = await f.service.optimize({ sessionId: f.agent.id, endSeq: 9,
      text: '帮我修一下', before: '', after: '' });
    assert.equal(result.status, 'ready');
    assert.match(f.calls[0].system, /Minimal completion/);
    assert.doesNotMatch(f.calls[0].system, /Enrichment principles/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('optimize honors the expand strategy', async () => {
  const f = setup(streamOf('MODE: replace\n\n请补充一个最小复现。'), { optimizeStrategy: 'expand' });
  try {
    const result = await f.service.optimize({ sessionId: f.agent.id, endSeq: 9,
      text: '帮我修一下', before: '', after: '' });
    assert.equal(result.status, 'ready');
    assert.match(f.calls[0].system, /Enrichment principles/);
    assert.match(f.calls[0].system, /Rewrite, do not echo/);
    assert.doesNotMatch(f.calls[0].system, /Minimal completion/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('the Host declares no environment skill-service dependency', () => {
  assert.ok(!inject.includes('skills'));
  assert.ok(!inject.includes('workingDirectory'));
});

test('optimize never reads an environment skill, even when one exists', async () => {
  let reads = 0;
  const f = setup(streamOf('MODE: replace\n\n改写结果'), {}, {
    skills: { get: async () => { reads += 1; return { content: 'MARKER-SKILL-BODY' }; } },
  });
  try {
    const result = await f.service.optimize({ sessionId: f.agent.id, endSeq: 9,
      text: '优化我', before: '', after: '' });
    assert.equal(result.status, 'ready');
    assert.equal(reads, 0);
    assert.doesNotMatch(f.calls[0].system, /MARKER-SKILL-BODY/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('optimize reports an invalid model output', async () => {
  const invalid = setup(streamOf('直接改写，没有模式行'));
  try {
    const result = await invalid.service.optimize({ sessionId: invalid.agent.id, endSeq: 9,
      text: '优化我', before: '', after: '' });
    assert.equal(result.status, 'error');
    assert.equal(result.reason, 'invalid-output');
  } finally { await invalid.ctx.fiber.dispose(); }
});

test('listModels maps providers and caches the catalog for the settings page', async () => {
  let lookups = 0;
  const f = setup(answer, {}, {
    listProviders: () => [{ id: 'provider-a', name: 'Provider A' }],
    listModels: async provider => { lookups += 1; return [{ id: 'model-a', name: 'Model A', description: 'fast' }]; },
  });
  try {
    const first = await f.service.listModels({});
    assert.deepEqual(first, { status: 'ready', reason: 'none', providers: [{
      id: 'provider-a', name: 'Provider A',
      models: [{ id: 'model-a', name: 'Model A', description: 'fast' }],
    }] });
    const second = await f.service.listModels({});
    assert.strictEqual(second, first, 'the successful catalog is reused within its TTL');
    assert.equal(lookups, 1);
  } finally { await f.ctx.fiber.dispose(); }
});

test('predict uses the configured auxiliary route when one is set', async () => {
  const f = setup(answer, { provider: 'aux-provider', model: 'aux-model' });
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'ready');
    assert.equal(f.calls[0].provider, 'aux-provider');
    assert.equal(f.calls[0].model, 'aux-model');
  } finally { await f.ctx.fiber.dispose(); }
});

test('predict sends the assembled default prompt byte for byte', async () => {
  const f = setup(answer);
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'ready');
    assert.equal(f.calls[0].system, PUBLISHED_1308);
    assert.equal(f.calls[0].messages[0].content[0].text, JSON.stringify(f.state.recent));
  } finally { await f.ctx.fiber.dispose(); }
});

test('a different direction invalidates the cached candidate instead of reusing it', async () => {
  const f = setup(answer);
  try {
    const request = { sessionId: f.agent.id, endSeq: 9 };
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 1);
    f.service.config.directionId = 'challenge';
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 2, 'the cached default candidate must not answer for a new direction');
    assert.match(f.calls[1].system, /Target: the one claim/);
    assert.doesNotMatch(f.calls[1].system, /If the assistant asks a question/);
    assert.equal(f.calls[1].messages[0].content[0].text, JSON.stringify(f.state.recent));
  } finally { await f.ctx.fiber.dispose(); }
});

test('a selected style changes wording and keeps the direction target', async () => {
  const f = setup(answer, { styleId: 'precise' });
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'ready');
    assert.match(f.calls[0].system, /Expression: name the boundary/);
    assert.match(f.calls[0].system, /If the assistant asks a question/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('an unknown or disabled selection is refused without calling the model', async () => {
  const unknown = setup(answer, { directionId: 'missing' });
  try {
    const result = await unknown.service.predict({ sessionId: unknown.agent.id, endSeq: 9 });
    assert.equal(result.status, 'unavailable');
    assert.equal(unknown.calls.length, 0);
  } finally { await unknown.ctx.fiber.dispose(); }
  const disabled = setup(answer, { directionId: 'own', fragments: [
    { id: 'own', kind: 'direction', name: 'Own', instruction: 'Ask one question.', enabled: false },
  ] });
  try {
    const result = await disabled.service.predict({ sessionId: disabled.agent.id, endSeq: 9 });
    assert.equal(result.status, 'unavailable');
    assert.equal(disabled.calls.length, 0);
  } finally { await disabled.ctx.fiber.dispose(); }
});

test('a user fragment keeps conversation text out of the system prompt', async () => {
  const f = setup(answer, { directionId: 'own', fragments: [
    { id: 'own', kind: 'direction', name: 'Own', instruction: 'Ask about {{last_assistant_answer}}.',
      enabled: true, revision: 2 },
  ] });
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'ready');
    assert.match(f.calls[0].system, /Ask about \[data:last_assistant_answer\]\./);
    assert.doesNotMatch(f.calls[0].system, /测试已经写好/);
    const message = f.calls[0].messages[0].content[0].text;
    assert.ok(message.startsWith(JSON.stringify(f.state.recent)));
    assert.match(message, /"last_assistant_answer":"测试已经写好"/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('changing the direction mid-stream discards the late prediction', async () => {
  let proceed;
  const gate = new Promise(resolve => { proceed = resolve; });
  const f = setup(async function* () { await gate; yield* answer(); });
  try {
    const pending = f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    await Promise.resolve(); await Promise.resolve();
    f.service.config.directionId = 'challenge';
    proceed();
    assert.equal((await pending).status, 'stale');
    assert.equal(f.calls.length, 1);
  } finally { proceed(); await f.ctx.fiber.dispose(); }
});

test('a different style invalidates the cached candidate', async () => {
  const f = setup(answer);
  try {
    const request = { sessionId: f.agent.id, endSeq: 9 };
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 1);
    f.service.config.styleId = 'precise';
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 2, 'the cached default candidate must not answer for a new style');
    assert.match(f.calls[1].system, /Expression: name the boundary/);
    assert.match(f.calls[1].system, /If the assistant asks a question/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('changing the style mid-stream discards the late prediction', async () => {
  let proceed;
  const gate = new Promise(resolve => { proceed = resolve; });
  const f = setup(async function* () { await gate; yield* answer(); });
  try {
    const pending = f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    await Promise.resolve(); await Promise.resolve();
    f.service.config.styleId = 'precise';
    proceed();
    assert.equal((await pending).status, 'stale');
  } finally { proceed(); await f.ctx.fiber.dispose(); }
});

test('changing a fragment revision mid-stream discards the late prediction', async () => {
  let proceed;
  const gate = new Promise(resolve => { proceed = resolve; });
  const own = { id: 'own', kind: 'direction', name: 'Own', instruction: 'Ask one question.',
    enabled: true, revision: 1 };
  const f = setup(async function* () { await gate; yield* answer(); },
    { directionId: 'own', fragments: [own] });
  try {
    const pending = f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    await Promise.resolve(); await Promise.resolve();
    f.service.config.fragments[0] = { ...own, revision: 2 };
    proceed();
    assert.equal((await pending).status, 'stale');
  } finally { proceed(); await f.ctx.fiber.dispose(); }
});

test('an over-budget template selection is refused before any model call', async () => {
  const placeholder = '{{last_assistant_answer}}';
  const f = setup(answer, { directionId: 'big', styleId: 'big-style', fragments: [
    { id: 'big', kind: 'direction', name: 'Big',
      instruction: placeholder + 'a'.repeat(4000 - placeholder.length), enabled: true, revision: 1 },
    { id: 'big-style', kind: 'style', name: 'BigStyle', instruction: 'b'.repeat(4000),
      enabled: true, revision: 1 },
  ] });
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'unavailable');
    assert.equal(f.calls.length, 0);
  } finally { await f.ctx.fiber.dispose(); }
});

test('an invalid selection does not discard a valid cached candidate', async () => {
  const f = setup(answer);
  try {
    const request = { sessionId: f.agent.id, endSeq: 9 };
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 1);
    f.service.config.directionId = 'missing';
    assert.equal((await f.service.predict(request)).status, 'unavailable');
    assert.equal(f.calls.length, 1);
    f.service.config.directionId = 'natural-followup';
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 1, 'the valid candidate survived the rejected selection');
  } finally { await f.ctx.fiber.dispose(); }
});

test('an invalid selection does not abort an in-flight generation', async () => {
  let proceed;
  const gate = new Promise(resolve => { proceed = resolve; });
  const f = setup(async function* () { await gate; yield* answer(); });
  try {
    const pending = f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    await Promise.resolve(); await Promise.resolve();
    f.service.config.directionId = 'missing';
    assert.equal(f.calls[0].signal.aborted, false);
    proceed();
    assert.equal((await pending).status, 'stale');
  } finally { proceed(); await f.ctx.fiber.dispose(); }
});

test('a session override drives the prompt and leaves the global selection alone', async () => {
  const f = setup(answer, { sessionOverrides: [{ sessionId: 'session-test', directionId: 'challenge', at: 1 }] });
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'ready');
    assert.match(f.calls[0].system, /Target: the one claim/);
    assert.doesNotMatch(f.calls[0].system, /If the assistant asks a question/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('a broken session override falls back to the global selection instead of failing', async () => {
  const f = setup(answer, { sessionOverrides: [
    { sessionId: 'session-test', directionId: 'deleted-entry', at: 2 },
  ] });
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'ready');
    assert.equal(f.calls[0].system, PUBLISHED_1308);
  } finally { await f.ctx.fiber.dispose(); }
});

test('changing a session override invalidates the cached candidate', async () => {
  const f = setup(answer);
  try {
    const request = { sessionId: f.agent.id, endSeq: 9 };
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 1);
    f.service.config.sessionOverrides = [{ sessionId: 'session-test', styleId: 'precise', at: 3 }];
    assert.equal((await f.service.predict(request)).status, 'ready');
    assert.equal(f.calls.length, 2, 'a session override must not reuse the global candidate');
    assert.match(f.calls[1].system, /Expression: name the boundary/);
    assert.match(f.calls[1].system, /If the assistant asks a question/);
  } finally { await f.ctx.fiber.dispose(); }
});

test('changing a session override mid-stream discards the late prediction', async () => {
  let proceed;
  const gate = new Promise(resolve => { proceed = resolve; });
  const f = setup(async function* () { await gate; yield* answer(); });
  try {
    const pending = f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    await Promise.resolve(); await Promise.resolve();
    f.service.config.sessionOverrides = [{ sessionId: 'session-test', directionId: 'challenge', at: 4 }];
    proceed();
    assert.equal((await pending).status, 'stale');
  } finally { proceed(); await f.ctx.fiber.dispose(); }
});

test('the resolved Config defaults drive the published prompt', async () => {
  const resolved = Config({});
  assert.equal(readVolatile(resolved.directionId), DEFAULT_DIRECTION_ID);
  assert.equal(readVolatile(resolved.styleId), DEFAULT_STYLE_ID);
  assert.deepEqual(readVolatile(resolved.fragments), []);
  const f = setup(answer, resolved);
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'ready');
    assert.equal(f.calls[0].system, PUBLISHED_1308);
    assert.equal(f.calls[0].messages[0].content[0].text, JSON.stringify(f.state.recent));
  } finally { await f.ctx.fiber.dispose(); }
});

test('the Config schema rejects incomplete fragments', () => {
  assert.throws(() => Config({ fragments: [{}] }), /fragments\[0\]\.id missing required value/);
  assert.throws(() => Config({ fragments: [{ id: 'x', name: 'n' }] }), /instruction/);
});

test('a session that had no model and picked one later optimizes instead of reporting no model', async () => {
  const session = { id: 'session-test', requestHeader: () => ({ config: {} }) };
  const f = setup(streamOf('MODE: replace\n\n请确认容器内的布局。'), {}, {
    selection: undefined,
  });
  f.agent.session = session;
  try {
    const before = await f.service.optimize({ sessionId: f.agent.id, endSeq: 9,
      text: '帮我检查布局', before: '', after: '' });
    assert.equal(before.status, 'unavailable');
    assert.equal(before.reason, 'no-model');
    assert.equal(f.calls.length, 0);
  } finally { await f.ctx.fiber.dispose(); }

  const picked = setup(streamOf('MODE: replace\n\n请确认容器内的布局。'), {}, {
    selection: { next: { provider: 'picked-provider', model: 'picked-model' } },
  });
  picked.agent.session = session;
  try {
    const result = await picked.service.optimize({ sessionId: picked.agent.id, endSeq: 9,
      text: '帮我检查布局', before: '', after: '' });
    assert.equal(result.status, 'ready', JSON.stringify(result));
    assert.equal(picked.calls[0].provider, 'picked-provider');
    assert.equal(picked.calls[0].model, 'picked-model');
  } finally { await picked.ctx.fiber.dispose(); }
});

test('a configured but unavailable auxiliary route is reported instead of falling back', async () => {
  const f = setup(answer, { provider: 'missing', model: 'missing' }, {
    resolveModelInfo: async () => { throw new Error('unknown provider'); },
  });
  try {
    const result = await f.service.predict({ sessionId: f.agent.id, endSeq: 9 });
    assert.equal(result.status, 'unavailable');
    assert.equal(f.calls.length, 0);
    const continued = await f.service.continueDraft({ sessionId: f.agent.id, endSeq: 9, prefix: 'a', suffix: '' });
    assert.equal(continued.status, 'unavailable');
    assert.equal(continued.reason, 'model-unavailable');
  } finally { await f.ctx.fiber.dispose(); }
});

test('DSH 0.3.0-rc.1: apply() awaits projection handle and reads modelSelection via getProjections without deprecated stateOf', async () => {
  const ctx = new Context();
  const state = { ...initialState(), eligible: true, endSeq: 9,
    recent: [{ role: 'user', text: '检查 0.3.0-rc.1 兼容' }, { role: 'assistant', text: '投影句柄已就绪' }] };
  const agent = { id: 'session-030', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { id: 'session-030' } };
  const calls = [];
  let handleReads = 0;
  let getProjectionsReads = 0;
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined });
  ctx.provide('typert', { register() {} });
  ctx.provide('sessionProjections', {
    async register(def) {
      assert.equal(def.key, 'localPromptAssist');
      return {
        async dispose() {},
        stateOf(s) {
          assert.equal(s, agent.session);
          handleReads += 1;
          return state;
        },
      };
    },
    getProjections(s, keys) {
      assert.equal(s, agent.session);
      assert.deepEqual(keys, ['modelSelection']);
      getProjectionsReads += 1;
      return { values: { modelSelection: { lastUsed: null, next: { provider: 'dsh030-provider', model: 'dsh030-model' } } } };
    },
    stateOf() {
      throw new Error('deprecated sessionProjections.stateOf must not be called on DSH 0.2.3+ / 0.3.0-rc.1');
    },
  });
  ctx.provide('llm', {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
    stream(options) { calls.push(options); return answer(options); },
    listProviders: () => [],
    listModels: async () => [],
  });
  try {
    await apply(ctx, {});
    const predicted = await ctx.localPromptAssist.predict({ sessionId: agent.id, endSeq: 9 });
    assert.equal(predicted.status, 'ready');
    assert.equal(predicted.text, '请帮我运行这些测试。');
    assert.equal(calls[0].provider, 'dsh030-provider');
    assert.equal(calls[0].model, 'dsh030-model');
    assert(handleReads > 0);
    assert(getProjectionsReads > 0);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('legacy DSH 0.2.1/0.2.2 fallback: apply() keeps using stateOf when register returns no handle and getProjections is absent', async () => {
  const ctx = new Context();
  const state = { ...initialState(), eligible: true, endSeq: 5,
    recent: [{ role: 'user', text: '旧宿主回退' }, { role: 'assistant', text: '正常响应' }] };
  const agent = { id: 'session-021', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { id: 'session-021' } };
  let stateOfReads = 0;
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined });
  ctx.provide('typert', { register() {} });
  ctx.provide('sessionProjections', {
    register() { return () => {}; },
    stateOf(_s, key) {
      stateOfReads += 1;
      return key === 'localPromptAssist'
        ? state
        : { next: { provider: 'legacy-provider', model: 'legacy-model' } };
    },
  });
  ctx.provide('llm', {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
    stream: answer,
    listProviders: () => [],
    listModels: async () => [],
  });
  try {
    await apply(ctx, {});
    const predicted = await ctx.localPromptAssist.predict({ sessionId: agent.id, endSeq: 5 });
    assert.equal(predicted.status, 'ready');
    assert(stateOfReads > 0);
  } finally {
    await ctx.fiber.dispose();
  }
});
