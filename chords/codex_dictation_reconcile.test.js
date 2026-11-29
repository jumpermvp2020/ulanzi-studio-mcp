import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlRuntime } from './plugin/control_runtime.js';

const context = { app: 'codex', bundleId: 'com.openai.codex', pid: 42 };
const token = '11111111-1111-4111-8111-111111111111';

function fixture(toggle) {
  const calls = [], notices = [];
  let phase = 'idle';
  const system = {
    async request(payload) {
      calls.push(payload);
      if (payload.op === 'codexDictationToggle') {
        const response = await toggle(payload, calls);
        if (response?.ok) phase = response.action === 'start' ? 'recording' : 'idle';
        return response;
      }
      if (payload.op === 'codexDictationState') return { ok: true, phase };
      if (payload.op === 'codexDictationRelease') return { ok: true };
      throw new Error(`Unexpected system operation: ${payload.op}`);
    },
    close() {},
  };
  const runtime = new ControlRuntime({ system,
    codexDictationToken: () => token, codexDictationWait: async () => {}, notify: value => notices.push(value),
    indicator: { set() {}, notice() {}, close() {} } });
  runtime.currentContext = context;
  return { runtime, calls, notices };
}

const success = (payload, action) => ({ ok: true, windowToken: payload.windowToken, action });
const operations = calls => calls.map(item => item.op);

test('кнопка 1 запускает и затем останавливает запись по фазе ответа helper, не отправляя сообщение', async () => {
  let count = 0;
  const { runtime, calls } = fixture(payload => success(payload, ++count === 1 ? 'start' : 'stop'));
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation?.windowToken, token);
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    const toggles = calls.filter(item => item.op === 'codexDictationToggle');
    assert.equal(toggles.length, 2);
    assert.ok(toggles.every(item => item.pid === context.pid && item.windowToken === token));
    assert.equal(calls.some(item => item.op === 'codexDictationSend'), false);
    assert.equal(calls.some(item => item.op === 'hotkeySequence'), false);
    assert.equal(runtime.dictation, null);
    assert.ok(operations(calls).includes('codexDictationState'));
    assert.ok(operations(calls).includes('codexDictationRelease'));
  } finally { await runtime.close(); }
});

test('существующая запись без локального токена останавливается без отправки', async () => {
  const { runtime, calls } = fixture(payload => success(payload, 'stop'));
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.deepEqual(operations(calls), ['codexDictationToggle', 'codexDictationState', 'codexDictationRelease']);
    assert.equal(calls[0].pid, context.pid);
    assert.equal(calls[0].windowToken, token);
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

test('новая запись в том же окне не отправляется старой командой после ручного завершения', async () => {
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; });
  const { runtime, calls } = fixture(payload => {
    entered();
    return new Promise(resolve => { finish = () => resolve(success(payload, 'start')); });
  });
  const oldIntent = { plannedStarted: true, plannedFinished: false };
  runtime.codexDictationIntent = oldIntent;
  runtime.dictation = { pid: context.pid, codex: true, windowToken: token, intent: oldIntent,
    uncertain: true, uncertainAction: 'start' };
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context });
    await Promise.race([started, runtime.effects.then(() => { throw new Error('Текущее окно не было повторно проверено'); })]);
    runtime.enqueueEffect({ type: 'codex.submit', context });
    finish(); await runtime.effects;
    const toggles = calls.filter(item => item.op === 'codexDictationToggle');
    assert.equal(toggles.length, 1);
    assert.equal(toggles[0].windowToken, token);
    assert.equal(runtime.dictation?.windowToken, token);
    assert.equal(calls.some(item => item.op === 'codexDictationSend' || item.op === 'hotkeySequence'), false);
  } finally { await runtime.close(); }
});

for (const phase of ['starting', 'transcribing', 'unknown']) {
  test(`${phase}: helper не отправил действие; повтор возможен только новым нажатием`, async () => {
    let count = 0;
    const { runtime, calls } = fixture(payload => ++count === 1
      ? { ok: false, outcome: 'not_sent', reason: 'dictation_phase_unavailable', observedPhase: phase, error: 'Фаза диктовки не готова' }
      : success(payload, 'start'));
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context });
      runtime.enqueueEffect({ type: 'codex.submit', context });
      await runtime.effects;
      assert.equal(calls.filter(item => item.op === 'codexDictationToggle').length, 1);
      assert.equal(calls.some(item => item.op === 'codexDictationSend' || item.op === 'hotkeySequence'), false);
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      assert.equal(calls.filter(item => item.op === 'codexDictationToggle').length, 2);
      assert.equal(calls.some(item => item.op === 'codexDictationSend' || item.op === 'hotkeySequence'), false);
      assert.equal(runtime.dictation?.windowToken, token);
    } finally { await runtime.close(); }
  });

  test(`${phase}: сохранённый токен не вызывает автоматическое повторение`, async () => {
    let count = 0;
    const { runtime, calls } = fixture(payload => ++count === 1
      ? { ok: false, outcome: 'not_sent', reason: 'dictation_phase_unavailable', observedPhase: phase, error: 'Фаза диктовки не готова' }
      : success(payload, 'start'));
    const oldIntent = { plannedStarted: true, plannedFinished: false };
    runtime.codexDictationIntent = oldIntent;
    runtime.dictation = { pid: context.pid, codex: true, windowToken: token, intent: oldIntent };
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      assert.equal(calls.filter(item => item.op === 'codexDictationToggle').length, 1);
      assert.equal(calls.some(item => item.op === 'codexDictationSend' || item.op === 'hotkeySequence'), false);
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      const toggles = calls.filter(item => item.op === 'codexDictationToggle');
      assert.equal(toggles.length, 2);
      assert.ok(toggles.every(item => item.windowToken === token));
      assert.equal(calls.some(item => item.op === 'codexDictationSend' || item.op === 'hotkeySequence'), false);
    } finally { await runtime.close(); }
  });
}
