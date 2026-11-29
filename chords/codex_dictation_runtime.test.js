import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlRuntime } from './plugin/control_runtime.js';

const context = { app: 'codex', pid: 42 };
const windowToken = '00000000-0000-4000-8000-000000000000';

function retainedIdleFixture({ state = { ok: true, phase: 'idle' }, terminal = { ok: false, outcome: 'not_sent', reason: 'dictation_idle' }, release = { ok: true } } = {}) {
  const calls = [], notices = [], shown = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationState') return state;
    if (payload.op === 'codexDictationRelease') return release;
    if (['codexDictationToggle', 'codexDictationCancel', 'codexDictationSend'].includes(payload.op)) return terminal;
    return { ok: false };
  }, close() {} };
  const picker = { async show() { shown.push(true); return { selected: { id: 'chat' }, rows: [] }; } };
  const runtime = new ControlRuntime({ system, picker, 
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify: text => notices.push(text),
    indicator: { chat() {}, set() {}, close() {} } });
  const intent = { plannedStarted: true, plannedFinished: false };
  runtime.currentContext = context;
  runtime.codexDictationIntent = intent;
  runtime.dictation = { pid: context.pid, codex: true, windowToken, intent };
  return { runtime, calls, notices, shown, intent };
}

for (const [effect, nativeOp] of [['dictation.cancel', 'codexDictationCancel']]) {
  test(`${effect}: подтверждённый idle освобождает токен и не трогает черновик`, async () => {
    const { runtime, calls, notices, intent } = retainedIdleFixture();
    try {
      runtime.enqueueEffect({ type: effect, context });
      runtime.enqueueEffect({ type: 'codex.submit', context });
      await runtime.effects;
      assert.deepEqual(calls.map(call => call.op), [nativeOp, 'codexDictationRelease']);
      assert.equal(runtime.dictation, null);
      assert.equal(intent.completedBy, 'cancel');
      assert.deepEqual(notices, []);
    } finally { await runtime.close(); }
  });
}

test('idle с неизвестным исходом не освобождает токен', async () => {
  const { runtime, calls } = retainedIdleFixture({ terminal: { ok: false, outcome: 'unknown', reason: 'dictation_idle' } });
  try {
    runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects;
    assert.equal(runtime.dictation?.windowToken, windowToken);
    assert.equal(calls.some(call => call.op === 'codexDictationRelease'), false);
  } finally { await runtime.close(); }
});

test('список чатов открывается после подтверждённого idle и освобождения токена', async () => {
  const { runtime, calls, shown } = retainedIdleFixture();
  try {
    runtime.enqueueEffect({ type: 'codex.openSelectedChat', context }); await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationState', 'codexDictationRelease']);
    assert.deepEqual(shown, [true]);
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

for (const state of [{ ok: true, phase: 'recording' }, { ok: true, phase: 'unknown' },
  { ok: true, phase: 'idle', targetMissing: true }, { ok: false, reason: 'dictation_window_changed' }]) {
  test(`список чатов не открывается при неоднозначной записи ${state.reason || state.phase}${state.targetMissing ? '-missing' : ''}`, async () => {
    const { runtime, calls, shown } = retainedIdleFixture({ state });
    try {
      runtime.enqueueEffect({ type: 'codex.openSelectedChat', context }); await runtime.effects;
      assert.deepEqual(calls.map(call => call.op), ['codexDictationState']);
      assert.deepEqual(shown, []);
      assert.equal(runtime.dictation?.windowToken, windowToken);
    } finally { await runtime.close(); }
  });
}

test('список чатов не открывается при ошибке освобождения', async () => {
  const { runtime, shown } = retainedIdleFixture({ release: { ok: false } });
  try {
    runtime.enqueueEffect({ type: 'codex.openSelectedChat', context }); await runtime.effects;
    assert.deepEqual(shown, []);
    assert.equal(runtime.dictation?.windowToken, windowToken);
  } finally { await runtime.close(); }
});

test('новая команда во время проверки idle не открывает список и не освобождает токен', async () => {
  const { runtime, calls, shown } = retainedIdleFixture({ terminal: { ok: false, outcome: 'unknown' } });
  const request = runtime.system.request.bind(runtime.system);
  let resolveState, entered;
  const started = new Promise(resolve => { entered = resolve; });
  runtime.system.request = async payload => {
    if (payload.op !== 'codexDictationState') return request(payload);
    calls.push(payload);
    entered();
    return new Promise(resolve => { resolveState = resolve; });
  };
  try {
    runtime.enqueueEffect({ type: 'codex.openSelectedChat', context });
    await started;
    runtime.enqueueEffect({ type: 'dictation.toggle', context });
    resolveState({ ok: true, phase: 'idle' });
    await runtime.effects;
    assert.deepEqual(shown, []);
    assert.equal(calls.some(call => call.op === 'codexDictationRelease'), false);
    assert.equal(runtime.dictation?.windowToken, windowToken);
  } finally { await runtime.close(); }
});

test('смена приложения во время проверки idle не открывает список и не освобождает токен', async () => {
  const { runtime, calls, shown } = retainedIdleFixture();
  let resolveState, entered;
  const started = new Promise(resolve => { entered = resolve; });
  runtime.system.request = async payload => {
    calls.push(payload);
    if (payload.op === 'codexDictationState') {
      entered();
      return new Promise(resolve => { resolveState = resolve; });
    }
    return { ok: true };
  };
  try {
    runtime.enqueueEffect({ type: 'codex.openSelectedChat', context });
    await started;
    runtime.currentContext = { app: 'telegram', pid: 99 };
    resolveState({ ok: true, phase: 'idle' });
    await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationState']);
    assert.deepEqual(shown, []);
    assert.equal(runtime.dictation?.windowToken, windowToken);
  } finally { await runtime.close(); }
});

test('новая команда во время загрузки списка после idle не показывает устаревшую панель', async () => {
  const { runtime, calls } = retainedIdleFixture({ terminal: { ok: false, outcome: 'unknown' } });
  let finish, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const displayed = [];
  runtime.picker.show = async () => {
    started();
    return new Promise(resolve => { finish = resolve; });
  };
  runtime.indicator.chat = state => displayed.push(state);
  try {
    runtime.enqueueEffect({ type: 'codex.openSelectedChat', context });
    await waiting;
    runtime.enqueueEffect({ type: 'dictation.toggle', context });
    finish({ selected: { id: 'chat' }, rows: [] });
    await runtime.effects;
    assert.deepEqual(displayed, []);
    assert.equal(calls.filter(call => call.op === 'codexDictationRelease').length, 1);
  } finally { await runtime.close(); }
});

test('диагностика запуска диктовки сохраняет только разрешённый код причины', async () => {
  for (const [reply, expected] of [
    [{ ok: false, outcome: 'not_sent', reason: 'dictation_snapshot_unavailable', text: 'private-content' }, 'toggle:dictation_snapshot_unavailable'],
    [{ ok: false, outcome: 'not_sent', reason: 'private-content', text: 'private-content' }, 'toggle:unclassified'],
    [{ ok: false, outcome: 'not_sent', error: 'codex-dictation-request-expired' }, 'toggle:expired'],
  ]) {
    const diagnostics = [];
    const system = { async request() { return reply; }, close() {} };
    const runtime = new ControlRuntime({ system,
      codexDictationToken: () => windowToken, diagnostic: (event, data) => diagnostics.push({ event, ...data }), notify() {} });
    try {
      await assert.rejects(runtime.toggleCodexDictation(context, {}));
      assert.deepEqual(diagnostics.filter(entry => entry.event === 'codex-dictation-detail'),
        [{ event: 'codex-dictation-detail', kind: expected }]);
      const request = diagnostics.find(entry => entry.event === 'codex-dictation-request');
      assert.equal(request.stage, 'toggle');
      assert.equal(request.outcome, 'not_sent');
      assert.ok(Number.isInteger(request.durationMs) && request.durationMs >= 0);
      assert.equal(request.reason, expected === 'toggle:unclassified' ? undefined : expected.slice('toggle:'.length));
      assert.doesNotMatch(JSON.stringify(diagnostics), /private-content|00000000-0000/);
    } finally { await runtime.close(); }
  }
});

test('отказ запуска различает фазу диктовки и разрешённую причину', async () => {
  for (const [observedPhase, phaseDetail, details] of [
    ['unknown', 'start_missing', ['toggle-phase:unknown', 'toggle-detail:start_missing']],
    ['PRIVATE_PHASE', 'PRIVATE_REASON', []],
  ]) {
    const diagnostic = [];
    const response = { ok: false, outcome: 'not_sent', reason: 'dictation_phase_unavailable', observedPhase, phaseDetail };
    const system = { async request() { return response; }, close() {} };
    const runtime = new ControlRuntime({ system,
      codexDictationToken: () => windowToken, diagnostic: (event, data) => { if (event === 'codex-dictation-detail') diagnostic.push(data.kind); }, notify() {} });
    try {
      await assert.rejects(runtime.toggleCodexDictation(context, {}));
      assert.deepEqual(diagnostic, ['toggle:dictation_phase_unavailable', ...details]);
    } finally { await runtime.close(); }
  }
});

for (const reason of ['dictation_snapshot_unavailable', 'dictation_state_unavailable', 'dictation_recorder_unavailable', 'dictation_accessibility_unavailable']) {
  test(`временный отказ ${reason} после запуска повторяет только чтение состояния`, async () => {
    const calls = [], notices = [], diagnostics = [];
    let reads = 0;
    const system = { async request(payload) {
      calls.push(payload);
      if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
      if (payload.op === 'codexDictationState') return ++reads === 1 ? { ok: false, reason } : { ok: true, phase: 'recording' };
      return { ok: false };
    }, close() {} };
    const runtime = new ControlRuntime({ system,
      codexDictationToken: () => windowToken, codexDictationWait: async () => {},
      diagnostic: (type, details) => diagnostics.push({ type, ...details }), notify: message => notices.push(message) });
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      assert.deepEqual(calls.map(call => call.op), ['codexDictationToggle', 'codexDictationState', 'codexDictationState']);
      assert.equal(runtime.dictation?.uncertain, undefined);
      assert.deepEqual(notices, []);
      assert.ok(diagnostics.some(item => item.kind === `state:${reason}`));
    } finally { await runtime.close(); }
  });
}

test('при изменении окна состояние не перечитывается и toggle не повторяется', async () => {
  const calls = [], notices = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
    if (payload.op === 'codexDictationState') return { ok: false, reason: 'dictation_window_changed' };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify: message => notices.push(message) });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationToggle', 'codexDictationState']);
    assert.equal(runtime.dictation?.uncertainAction, 'start');
    assert.equal(notices.length, 1);
  } finally { await runtime.close(); }
});

test('после неподтверждённого старта 2 повторно читает состояние и отправляет только подтверждённую запись', async () => {
  const calls = [], notices = [];
  let reads = 0;
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
    if (payload.op === 'codexDictationState') return ++reads <= 3
      ? { ok: false, reason: 'dictation_snapshot_unavailable' } : { ok: true, phase: 'recording' };
    if (payload.op === 'codexDictationSend') return { ok: true, outcome: 'sent' };
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify: message => notices.push(message) });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation?.uncertainAction, 'start');
    assert.equal(calls.filter(call => call.op === 'codexDictationToggle').length, 1);
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.deepEqual(calls.slice(-3).map(call => call.op), ['codexDictationState', 'codexDictationSend', 'codexDictationRelease']);
    assert.equal(calls.filter(call => call.op === 'codexDictationSend').length, 1);
    assert.equal(calls.some(call => call.op === 'codexSubmitOrSteer'), false);
  } finally { await runtime.close(); }
});

test('неоднозначная отправка не повторяется при следующем 2', async () => {
  const { runtime, calls } = retrySendFixture({ ok: false, outcome: 'unknown' });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.equal(calls.filter(call => call.op === 'codexDictationSend').length, 1);
    assert.equal(calls.some(call => call.op === 'codexSubmitOrSteer'), false);
  } finally { await runtime.close(); }
});

test('физическая отмена прерывает повтор чтения старта и отменяет запись без повторного toggle и отправки', async () => {
  const calls = [], notices = [];
  let stateCount = 0, resolveRetry, phase = 'recording';
  const retryStarted = new Promise(resolve => { resolveRetry = resolve; });
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
    if (payload.op === 'codexDictationState') {
      if (++stateCount === 1) return { ok: false, reason: 'dictation_snapshot_unavailable' };
      if (stateCount === 2) { resolveRetry(); return new Promise(() => {}); }
      return { ok: true, phase };
    }
    if (payload.op === 'codexDictationCancel') { phase = 'idle'; return { ok: true }; }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  const runtime = new ControlRuntime({ system, focus,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify: message => notices.push(message) });
  runtime.currentContext = { app: 'codex', pid: 42, bundleId: 'com.openai.codex' };
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext });
    await retryStarted;
    await runtime.event('down', { button: '3' });
    await runtime.effects;
    assert.equal(runtime.dictation?.uncertainAction, 'start');
    assert.equal(calls.filter(call => call.op === 'codexDictationToggle').length, 1);
    assert.equal(calls.some(call => call.op === 'codexDictationSend'), false);
    assert.equal(runtime.rawButtons.has('3'), true);
    assert.deepEqual(notices, []);
    await runtime.event('up', '3'); await runtime.effects;
    assert.equal(calls.filter(call => call.op === 'codexDictationCancel').length, 1);
    assert.equal(calls.filter(call => call.op === 'codexDictationRelease').length, 1);
    assert.equal(runtime.dictation, null);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

for (const state of [
  { ok: false, reason: 'dictation_window_changed' },
  { ok: true, phase: 'idle', targetMissing: true },
  { ok: true, phase: 'unknown' },
]) {
  test(`после неподтверждённого старта 2 не отправляет при ${state.reason || state.phase}`, async () => {
    let reads = 0;
    const calls = [];
    const system = { async request(payload) {
      calls.push(payload);
      if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
      if (payload.op === 'codexDictationState') return ++reads <= 3 ? { ok: false, reason: 'dictation_snapshot_unavailable' } : state;
      if (payload.op === 'codexDictationRelease') return { ok: true };
      return { ok: false };
    }, close() {} };
    const runtime = new ControlRuntime({ system,
      codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify() {} });
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
      assert.equal(calls.filter(call => call.op === 'codexDictationToggle').length, 1);
      assert.equal(calls.some(call => call.op === 'codexDictationSend' || call.op === 'codexSubmitOrSteer'), false);
    } finally { await runtime.close(); }
  });
}

test('поворот при восстановлении старта позволяет затем безопасно остановить запись кнопкой 1', async () => {
  let reads = 0, resumeRead, requestEntered, phase = 'recording';
  const waiting = new Promise(resolve => { requestEntered = resolve; });
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') {
      const action = calls.filter(call => call.op === 'codexDictationToggle').length === 1 ? 'start' : 'stop';
      if (action === 'stop') phase = 'idle';
      return { ok: true, windowToken, action };
    }
    if (payload.op === 'codexDictationState') {
      if (++reads <= 3) return { ok: false, reason: 'dictation_snapshot_unavailable' };
      if (reads === 4) { requestEntered(); return new Promise(resolve => { resumeRead = resolve; }); }
      return { ok: true, phase };
    }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  const runtime = new ControlRuntime({ system, focus,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify() {} });
  runtime.currentContext = { app: 'codex', pid: 42, bundleId: 'com.openai.codex' };
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context: runtime.currentContext });
    await waiting;
    await runtime.event('rotate', { direction: 'left' }); await runtime.effects;
    resumeRead({ ok: true, phase: 'recording' });
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext }); await runtime.effects;
    assert.equal(calls.filter(call => call.op === 'codexDictationToggle').length, 2);
    assert.equal(calls.filter(call => call.op === 'codexDictationToggle')[1].windowToken, windowToken);
    assert.equal(calls.some(call => call.op === 'codexDictationSend' || call.op === 'codexSubmitOrSteer'), false);
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

test('поворот во время toggle не создаёт повторных действий и следующее нажатие работает', async () => {
  let phase = 'idle', toggles = 0, entered, resume;
  const waiting = new Promise(resolve => { entered = resolve; });
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') {
      const action = phase === 'idle' ? 'start' : 'stop';
      if (++toggles === 2) { entered(); await new Promise(resolve => { resume = resolve; }); }
      phase = action === 'start' ? 'recording' : 'idle';
      return { ok: true, windowToken: payload.windowToken, action };
    }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: true };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  const runtime = new ControlRuntime({ system, focus, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, notify() {} });
  runtime.currentContext = { app: 'codex', pid: 42, bundleId: 'com.openai.codex' };
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext }); await runtime.effects;
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext });
    await waiting;
    await runtime.event('rotate', { direction: 'left' });
    assert.equal(toggles, 2);
    resume(); await runtime.effects;
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext }); await runtime.effects;
    assert.equal(toggles, 3);
    assert.equal(phase, 'recording');
    assert.equal(calls.some(call => ['codexDictationSend', 'codexSubmitOrSteer'].includes(call.op)), false);
  } finally { await runtime.close(); }
});

test('физическая отмена во время восстановления старта блокирует последующий Send', async () => {
  let reads = 0, resumeRead, requestEntered, phase = 'recording';
  const waiting = new Promise(resolve => { requestEntered = resolve; });
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
    if (payload.op === 'codexDictationState') {
      if (++reads <= 3) return { ok: false, reason: 'dictation_snapshot_unavailable' };
      if (reads === 4) {
        requestEntered();
        return new Promise(resolve => { resumeRead = resolve; });
      }
      return { ok: true, phase };
    }
    if (payload.op === 'codexDictationCancel') { phase = 'idle'; return { ok: true }; }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  const runtime = new ControlRuntime({ system, focus,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify() {} });
  runtime.currentContext = { app: 'codex', pid: 42, bundleId: 'com.openai.codex' };
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context: runtime.currentContext });
    await waiting;
    await runtime.event('down', { button: '3' });
    await runtime.effects;
    resumeRead({ ok: true, phase: 'recording' });
    await Promise.resolve();
    assert.equal(calls.filter(call => call.op === 'codexDictationToggle').length, 1);
    assert.equal(calls.some(call => call.op === 'codexDictationSend' || call.op === 'codexSubmitOrSteer'), false);
    await runtime.event('up', '3'); await runtime.effects;
    assert.equal(calls.filter(call => call.op === 'codexDictationCancel').length, 1);
    assert.equal(calls.filter(call => call.op === 'codexDictationRelease').length, 1);
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

test('последовательный helper завершает задержанную проверку перед отменой без отправки', async () => {
  let reads = 0, releaseRead, entered, phase = 'recording', serial = Promise.resolve();
  const waiting = new Promise(resolve => { entered = resolve; });
  const calls = [];
  const system = { request(payload) {
    calls.push(payload);
    const result = serial.then(async () => {
      if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
      if (payload.op === 'codexDictationState') {
        if (++reads === 1) return { ok: false, reason: 'dictation_snapshot_unavailable' };
        if (reads === 2) { entered(); await new Promise(resolve => { releaseRead = resolve; }); }
        return { ok: true, phase };
      }
      if (payload.op === 'codexDictationCancel') { phase = 'idle'; return { ok: true }; }
      if (payload.op === 'codexDictationRelease') return { ok: true };
      return { ok: false };
    });
    serial = result.catch(() => {});
    return result;
  }, close() {} };
  const focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  const runtime = new ControlRuntime({ system, focus,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify() {} });
  runtime.currentContext = { app: 'codex', pid: 42, bundleId: 'com.openai.codex' };
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context: runtime.currentContext });
    await waiting;
    await runtime.event('down', { button: '3' }); await runtime.effects;
    await runtime.event('up', '3');
    await Promise.resolve();
    assert.equal(phase, 'recording');
    assert.equal(calls.some(call => call.op === 'codexDictationSend'), false);
    releaseRead();
    await runtime.effects;
    assert.equal(calls.filter(call => call.op === 'codexDictationCancel').length, 1);
    assert.equal(calls.filter(call => call.op === 'codexDictationRelease').length, 1);
    assert.equal(runtime.dictation, null);
  } finally { releaseRead?.(); await runtime.close(); }
});

function fixture(phase = 'idle') {
  const calls = [], notices = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') {
      const action = phase === 'idle' ? 'start' : 'stop';
      phase = action === 'start' ? 'recording' : 'idle';
      return { ok: true, windowToken, action };
    }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationCancel') { phase = 'idle'; return { ok: true }; }
    if (payload.op === 'codexDictationSend') { phase = 'idle'; return { ok: true }; }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false, error: 'unexpected operation' };
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, notify: text => notices.push(text) });
  return { runtime, calls, notices };
}

test('Codex использует локальную диктовку, подтверждает старт и остановку, не вызывает глобальный хоткей', async () => {
  const { runtime, calls, notices } = fixture();
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation?.windowToken, windowToken);
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.deepEqual(calls.map(x => x.op), ['codexDictationToggle', 'codexDictationState', 'codexDictationToggle', 'codexDictationState', 'codexDictationRelease']);
    assert.equal('expectedPhase' in calls[0], false); assert.equal('expectedPhase' in calls[2], false);
    assert.equal(calls[2].windowToken, windowToken); assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

function retrySendFixture(firstResult, onWait = async () => {}) {
  const calls = [], notices = [];
  let attempts = 0;
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
    if (payload.op === 'codexDictationState') return { ok: true, phase: 'recording' };
    if (payload.op === 'codexDictationSend') {
      if (++attempts === 1) {
        if (firstResult instanceof Error) throw firstResult;
        return firstResult;
      }
      return { ok: true, outcome: 'sent' };
    }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  let runtime;
  runtime = new ControlRuntime({ system,
    codexDictationToken: () => windowToken, codexDictationWait: ms => onWait(ms, runtime),
    notify: value => notices.push(value) });
  runtime.currentContext = context;
  return { runtime, calls, notices };
}

test('после безопасного отказа один повтор отправляет диктовку без лишнего state', async () => {
  const { runtime, calls, notices } = retrySendFixture({ ok: false, outcome: 'not_sent', reason: 'dictation_target_unavailable' });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    const before = calls.length;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.deepEqual(calls.slice(before).map(x => x.op), ['codexDictationSend', 'codexDictationSend', 'codexDictationRelease']);
    assert.deepEqual(calls.slice(before, before + 2).map(x => x.windowToken), [windowToken, windowToken]);
    assert.equal(runtime.dictation, null);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

for (const firstResult of [{ ok: false, outcome: 'unknown', error: 'unknown' }, new Error('timeout'), { ok: false, error: 'unspecified' }, { ok: false, outcome: 'not_sent', error: 'codex-dictation-request-expired' }]) {
  test(`отправку не повторяет при ${firstResult.outcome || firstResult.message || firstResult.error}`, async () => {
    const { runtime, calls } = retrySendFixture(firstResult);
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
      assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
      assert.equal(calls.some(x => x.op === 'codexSubmitOrSteer'), false);
      assert.equal(runtime.dictation?.uncertain, firstResult.outcome === 'not_sent' ? false : true);
    } finally { await runtime.close(); }
  });
}

for (const mutation of ['context', 'generation', 'intent']) {
  test(`не повторяет отправку после смены ${mutation}`, async () => {
    const { runtime, calls } = retrySendFixture({ ok: false, outcome: 'not_sent' }, async (ms, rt) => {
      if (ms !== 120) return;
      if (mutation === 'context') rt.currentContext = { app: 'telegram', pid: 99 };
      if (mutation === 'generation') rt.controlGeneration++;
      if (mutation === 'intent') rt.codexDictationIntent = {};
    });
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
      assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
      assert.equal(calls.some(x => x.op === 'codexSubmitOrSteer'), false);
    } finally { await runtime.close(); }
  });
}

test('новое нажатие отмены во время ожидания подавляет повтор отправки', async () => {
  const { runtime, calls } = retrySendFixture({ ok: false, outcome: 'not_sent' }, async (ms, rt) => {
    if (ms === 120) rt.enqueueEffect({ type: 'dictation.cancel', context });
  });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
    assert.equal(calls.some(x => x.op === 'codexSubmitOrSteer'), false);
  } finally { await runtime.close(); }
});

test('физический down отмены без up сразу отменяет повтор отправки', async () => {
  const { runtime, calls } = retrySendFixture({ ok: false, outcome: 'not_sent' }, async (ms, rt) => {
    if (ms === 120) await rt.event('down', { button: '3' });
  });
  runtime.focus = { async request() { return { ok: true, pid: 42, bundleId: 'com.openai.codex' }; }, close() {} };
  runtime.currentContext = { app: 'codex', pid: 42, bundleId: 'com.openai.codex' };
  const realContext = runtime.currentContext;
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context: realContext }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context: realContext }); await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
    assert.equal(runtime.rawButtons.has('3'), true);
    await runtime.event('up', { button: '3' });
    await runtime.effects;
    assert.equal(calls.some(x => x.op === 'codexSubmitOrSteer'), false);
  } finally { await runtime.close(); }
});

test('быстрый down и up отменяют повтор до завершения захвата контекста', async () => {
  let resolveFocus;
  const { runtime, calls } = retrySendFixture({ ok: false, outcome: 'not_sent' }, async (ms, rt) => {
    if (ms === 120) {
      void rt.event('down', { button: '3' });
      void rt.event('up', { button: '3' });
    }
  });
  runtime.focus = { request: () => new Promise(resolve => { resolveFocus = resolve; }), close() {} };
  runtime.currentContext = { app: 'codex', pid: 42, bundleId: 'com.openai.codex' };
  const realContext = runtime.currentContext;
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context: realContext }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context: realContext }); await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
    resolveFocus({ ok: true, pid: 42, bundleId: 'com.openai.codex' });
    await runtime.events; await runtime.effects;
    assert.equal(calls.some(x => x.op === 'codexSubmitOrSteer'), false);
  } finally { await runtime.close(); }
});

test('два безопасных отказа ограничиваются двумя попытками', async () => {
  const { runtime, calls } = retrySendFixture({ ok: false, outcome: 'not_sent' });
  const original = runtime.system.request;
  runtime.system.request = async payload => payload.op === 'codexDictationSend' && calls.some(x => x.op === 'codexDictationSend')
    ? (calls.push(payload), { ok: false, outcome: 'not_sent' }) : original(payload);
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 2);
    assert.equal(runtime.dictation?.uncertain, false);
  } finally { await runtime.close(); }
});

test('если запись уже остановлена, освобождает её без повтора и без отправки черновика', async () => {
  const { runtime, calls, notices } = retrySendFixture({ ok: false, outcome: 'not_sent', reason: 'dictation_idle' });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    const before = calls.length;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.deepEqual(calls.slice(before).map(x => x.op), ['codexDictationSend', 'codexDictationRelease']);
    assert.equal(runtime.dictation, null);
    assert.match(notices.at(-1), /уже остановлена/);
  } finally { await runtime.close(); }
});

test('диагностика отправки сохраняет только разрешённые коды', async () => {
  const { runtime } = retrySendFixture({ ok: false, outcome: 'not_sent', reason: 'dictation_focus_changed' });
  const diagnostic = [];
  runtime.diagnostic = (event, details) => diagnostic.push({ event, ...details });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.deepEqual(diagnostic.filter(x => x.event === 'codex-dictation-detail').map(x => x.kind), ['toggle:start', 'send:dictation_focus_changed', 'send:accepted']);
    assert.equal(JSON.stringify(diagnostic).includes(windowToken), false);
  } finally { await runtime.close(); }
});

test('неизвестная причина ошибки не записывается в диагностику', async () => {
  const { runtime } = retrySendFixture({ ok: false, outcome: 'unknown', reason: 'PRIVATE_VALUE' });
  const diagnostic = [];
  runtime.diagnostic = (event, details) => diagnostic.push({ event, ...details });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.equal(JSON.stringify(diagnostic).includes('PRIVATE_VALUE'), false);
    assert.deepEqual(diagnostic.filter(x => x.event === 'codex-dictation-detail').map(x => x.kind), ['toggle:start', 'send:unknown']);
  } finally { await runtime.close(); }
});

test('подробности проверки рекордера записываются только из разрешённого списка', async () => {
  for (const [detail, allowed] of [['buttons_changed', true], ['final_buttons_changed', true], ['PRIVATE_VALUE', false]]) {
    const { runtime } = retrySendFixture({ ok: false, outcome: 'not_sent', reason: 'dictation_recorder_unavailable', recorderDetail: detail });
    const diagnostics = [];
    runtime.diagnostic = (event, data) => diagnostics.push({ event, ...data });
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
      assert.equal(diagnostics.some(item => item.kind === `recorder:${detail}`), allowed);
      assert.equal(JSON.stringify(diagnostics).includes('PRIVATE_VALUE'), false);
    } finally { await runtime.close(); }
  }
});

test('исчезнувший рекордер не приводит к повторной или обычной отправке', async () => {
  const calls = [], notices = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
    if (payload.op === 'codexDictationState') return { ok: true, phase: 'recording' };
    if (payload.op === 'codexDictationSend') return { ok: false, error: 'recorder changed' };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, notify: text => notices.push(text) });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
    assert.equal(calls.some(x => x.op === 'hotkeySequence' || x.op === 'codexSubmitOrSteer'), false);
    assert.equal(runtime.dictation?.uncertain, true);
    assert.match(notices.at(-1), /recorder changed/);
  } finally { await runtime.close(); }
});

test('отмена находит актуальную кнопку в исходном окне и не очищает черновик', async () => {
  const { runtime, calls } = retainedIdleFixture({
    terminal: { ok: true, outcome: 'sent', observedPhase: 'recording', recorderDetail: 'buttons_replaced' },
  });
  try {
    runtime.enqueueEffect({ type: 'dictation.cancel', context });
    await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationCancel', 'codexDictationState', 'codexDictationRelease']);
    assert.ok(calls.every(call => call.pid === context.pid && call.windowToken === windowToken));
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

test('после принятой отмены повторное нажатие проверяет состояние и не отменяет новую запись', async () => {
  const { runtime, calls, intent } = retainedIdleFixture({
    state: { ok: false, reason: 'dictation_window_changed' },
    terminal: { ok: true, outcome: 'sent', observedPhase: 'recording' },
  });
  const request = runtime.system.request.bind(runtime.system);
  let recoveryPhase;
  runtime.system.request = async payload => {
    if (payload.op !== 'codexDictationState' || !recoveryPhase) return request(payload);
    calls.push(payload);
    return { ok: true, phase: recoveryPhase };
  };
  try {
    runtime.enqueueEffect({ type: 'dictation.cancel', context });
    await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationCancel', 'codexDictationState']);
    assert.equal(runtime.dictation?.uncertain, true);
    assert.equal(intent.completedBy, 'cancel');

    recoveryPhase = 'recording';
    runtime.enqueueEffect({ type: 'dictation.cancel', context });
    await runtime.effects;
    assert.deepEqual(calls.slice(2).map(call => call.op), ['codexDictationState']);
    assert.equal(runtime.dictation?.windowToken, windowToken);

    recoveryPhase = 'idle';
    runtime.enqueueEffect({ type: 'dictation.cancel', context });
    await runtime.effects;
    assert.deepEqual(calls.slice(3).map(call => call.op), ['codexDictationState', 'codexDictationRelease']);
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

test('ошибка release сохраняет сеанс для безопасного повторного освобождения', async () => {
  let phase = 'idle', releases = 0;
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') { const action = phase === 'idle' ? 'start' : 'stop'; phase = action === 'start' ? 'recording' : 'idle'; return { ok: true, windowToken, action }; }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationCancel' && phase === 'idle') return { ok: false, outcome: 'not_sent', reason: 'dictation_idle', observedPhase: 'idle' };
    if (payload.op === 'codexDictationRelease') return { ok: ++releases > 1 };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, notify() {} });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation?.windowToken, windowToken);
    assert.equal(runtime.dictation?.uncertain, true);
    runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.equal(releases, 2);
    assert.equal(calls.filter(x => x.op === 'codexDictationToggle').length, 2);
    assert.equal(calls.some(x => x.op === 'codexDictationSend' || x.op === 'codexClear'), false);
  } finally { await runtime.close(); }
});

test('после успешной отправки с ошибкой release свежая отмена только освобождает сеанс', async () => {
  let phase = 'idle', releases = 0;
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') { phase = 'recording'; return { ok: true, windowToken, action: 'start' }; }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationSend') { phase = 'idle'; return { ok: true }; }
    if (payload.op === 'codexDictationRelease') return { ok: ++releases > 1 };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, notify() {} });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.deepEqual(runtime.codexPendingRelease, { pid: context.pid, token: windowToken });
    runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.equal(runtime.codexPendingRelease, null);
    assert.equal(releases, 2);
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
    assert.equal(calls.some(x => ['codexClear', 'codexDictationCancel', 'codexSubmitOrSteer'].includes(x.op)), false);
  } finally { await runtime.close(); }
});

test('timeout старта сохраняет token, чтобы кнопка отмены могла безопасно восстановиться', async () => {
  const calls = [];
  let phase = 'recording';
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') throw new Error('timeout');
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationCancel') {
      phase = 'idle';
      return { ok: true, outcome: 'sent', observedPhase: 'recording' };
    }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, notify() {} });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation?.uncertain, true);
    runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.deepEqual(calls.map(x => x.op), [
      'codexDictationToggle', 'codexDictationCancel', 'codexDictationState', 'codexDictationRelease',
    ]);
  } finally { await runtime.close(); }
});

test('timeout до создания native target можно закрыть кнопкой 3 только после подтверждённого idle', async () => {
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') throw new Error('timeout before dispatch');
    if (payload.op === 'codexDictationCancel') {
      return { ok: false, outcome: 'not_sent', reason: 'dictation_idle', observedPhase: 'idle', targetMissing: true };
    }
    if (payload.op === 'codexDictationRelease') return { ok: true, absent: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, notify() {} });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation?.uncertain, true);
    runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.deepEqual(calls.map(x => x.op), ['codexDictationToggle', 'codexDictationCancel', 'codexDictationRelease']);
  } finally { await runtime.close(); }
});

test('задержанный ответ проверки не блокирует очередь более общего timeout', async () => {
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: true, windowToken, action: 'start' };
    if (payload.op === 'codexDictationState') return new Promise(() => {});
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
    codexDictationWait: async () => {}, codexDictationTimeoutMs: 30, notify() {} });
  try {
    const started = Date.now();
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.ok(Date.now() - started < 1000);
    assert.equal(calls.filter(x => x.op === 'codexDictationToggle').length, 1);
    assert.equal(runtime.dictation?.uncertain, true);
  } finally { await runtime.close(); }
});

for (const [first, second] of [['codex.submit', 'dictation.cancel'], ['dictation.cancel', 'codex.submit'], ['codex.submit', 'codex.submit']]) {
  test(`повтор ${first} -> ${second} в одной записи не выполняет другое действие`, async () => {
    const calls = [];
    let phase = 'idle', releaseAction, startedAction;
    const started = new Promise(resolve => { startedAction = resolve; });
    const system = { async request(payload) {
      calls.push(payload);
      if (payload.op === 'codexDictationToggle') { phase = 'recording'; return { ok: true, windowToken, action: 'start' }; }
      if (payload.op === 'codexDictationState') return { ok: true, phase };
      if (['codexDictationSend', 'codexDictationCancel'].includes(payload.op)) {
        startedAction(); await new Promise(resolve => { releaseAction = resolve; }); phase = 'idle'; return { ok: true };
      }
      if (payload.op === 'codexDictationRelease') return { ok: true };
      return { ok: false };
    }, close() {} };
    const runtime = new ControlRuntime({ system, codexDictationToken: () => windowToken,
      codexDictationWait: async () => {}, notify() {} });
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
      runtime.enqueueEffect({ type: first, context }); await started;
      runtime.enqueueEffect({ type: second, context }); releaseAction(); await runtime.effects;
      assert.equal(calls.filter(x => ['codexDictationSend', 'codexDictationCancel'].includes(x.op)).length, 1);
      assert.equal(calls.some(x => ['codexClear', 'codexSubmitOrSteer'].includes(x.op)), false);
    } finally { await runtime.close(); }
  });
}

for (const next of ['codex.submit', 'dictation.cancel']) {
  test(`отказ помощника перед стартом не выполняет ожидающее ${next}`, async () => {
    const calls = [];
    const system = { async request(payload) { calls.push(payload); return { ok: false, outcome: 'not_sent', reason: 'shortcut_unavailable' }; }, close() {} };
    const runtime = new ControlRuntime({ system, notify() {} });
    try {
      runtime.enqueueEffect({ type: 'dictation.toggle', context });
      runtime.enqueueEffect({ type: next, context });
      await runtime.effects;
      assert.deepEqual(calls.map(call => call.op), ['codexDictationToggle']);
    } finally { await runtime.close(); }
  });
}

test('подтверждённый отказ до старта сбрасывает состояние и не выполняет ожидающую отправку', async () => {
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') return { ok: false, outcome: 'not_sent', error: 'wrong focus' };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify() {} });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context });
    runtime.enqueueEffect({ type: 'codex.submit', context });
    await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.deepEqual(calls.map(x => x.op), ['codexDictationToggle']);
  } finally { await runtime.close(); }
});

test('подтверждённый отказ остановки разрешает повторить её в той же сессии', async () => {
  const calls = [];
  let phase = 'idle', toggles = 0;
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') {
      if (++toggles === 2) return { ok: false, outcome: 'not_sent', error: 'changed focus' };
      const action = phase === 'idle' ? 'start' : 'stop'; phase = action === 'start' ? 'recording' : 'idle'; return { ok: true, windowToken, action };
    }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationToken: () => windowToken, codexDictationWait: async () => {}, notify() {} });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.dictation?.uncertain, undefined);
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(toggles, 3);
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

test('1→1→1→2→2 uses separate sessions and sends only once', async () => {
  const calls = [];
  let phase = 'idle';
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') { const action = phase === 'idle' ? 'start' : 'stop'; phase = action === 'start' ? 'recording' : 'idle'; return { ok: true, windowToken: payload.windowToken, action }; }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationSend') { phase = 'idle'; return { ok: true }; }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationWait: async () => {}, notify() {} });
  try {
    for (const type of ['dictation.toggle', 'dictation.toggle', 'dictation.toggle', 'codex.submit', 'codex.submit']) runtime.enqueueEffect({ type, context });
    await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexDictationToggle').length, 3);
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
    assert.equal(calls.some(x => x.op === 'codexSubmitOrSteer'), false);
    assert.equal(runtime.dictation, null);
  } finally { await runtime.close(); }
});

test('1→1→2→2 queues only one send after the stop; a later fresh send remains available', async () => {
  let phase = 'idle';
  const calls = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') { const action = phase === 'idle' ? 'start' : 'stop'; phase = action === 'start' ? 'recording' : 'idle'; return { ok: true, windowToken: payload.windowToken, action }; }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationRelease') return { ok: true };
    if (payload.op === 'codexSubmitOrSteer') return { ok: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationWait: async () => {}, composerShortcut: async () => ({ codes: [55, 56, 1], characters: 'S' }),
    queuedSteerShortcut: async () => null, notify() {} });
  try {
    for (const type of ['dictation.toggle', 'dictation.toggle', 'codex.submit', 'codex.submit']) runtime.enqueueEffect({ type, context });
    await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexSubmitOrSteer').length, 1);
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.equal(calls.filter(x => x.op === 'codexSubmitOrSteer').length, 2);
  } finally { await runtime.close(); }
});

test('после отправки не опрашивает старое окно и запускает запись в новом контексте', async () => {
  let phase = 'idle', sent = 0;
  const calls = [], notices = [];
  const secondContext = { app: 'codex', pid: 43 };
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') { phase = 'recording'; return { ok: true, windowToken: payload.windowToken, action: 'start' }; }
    if (payload.op === 'codexDictationState') {
      if (phase === 'sent') return { ok: false, error: 'window changed' };
      return { ok: true, phase };
    }
    if (payload.op === 'codexDictationSend') { phase = 'sent'; sent++; return { ok: true, outcome: 'sent' }; }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationWait: async () => {}, notify: text => notices.push(text) });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    const sendIndex = calls.findIndex(x => x.op === 'codexDictationSend');
    assert.deepEqual(calls.slice(sendIndex).map(x => x.op), ['codexDictationSend', 'codexDictationRelease']);
    assert.equal(runtime.dictation, null);
    runtime.enqueueEffect({ type: 'dictation.toggle', context: secondContext }); await runtime.effects;
    assert.equal(runtime.dictation?.pid, secondContext.pid);
    assert.equal(sent, 1);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

test('ошибка release после отправки автоматически повторяется перед следующим стартом', async () => {
  const calls = [], notices = [];
  let phase = 'idle', releaseCalls = 0;
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationToggle') { phase = 'recording'; return { ok: true, windowToken: payload.windowToken, action: 'start' }; }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationSend') { phase = 'idle'; return { ok: true, outcome: 'sent' }; }
    if (payload.op === 'codexDictationRelease') return { ok: ++releaseCalls > 1 };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationWait: async () => {}, notify: text => notices.push(text) });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.equal(runtime.dictation, null);
    assert.ok(runtime.codexPendingRelease);
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(runtime.codexPendingRelease, null);
    assert.equal(runtime.dictation?.pid, context.pid);
    assert.equal(releaseCalls, 2);
    assert.equal(calls.filter(x => x.op === 'codexDictationSend').length, 1);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

test('новая запись в другом чате того же процесса не наследует завершённый сеанс', async () => {
  let chat = 'first', phase = 'idle';
  const toggles = [], sends = [], notices = [];
  const system = { async request(payload) {
    if (payload.op === 'codexDictationToggle') { toggles.push({ chat, token: payload.windowToken }); phase = 'recording'; return { ok: true, windowToken: payload.windowToken, action: 'start' }; }
    if (payload.op === 'codexDictationState') return { ok: true, phase };
    if (payload.op === 'codexDictationSend') { sends.push(chat); phase = 'idle'; return { ok: true, outcome: 'sent' }; }
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return { ok: false };
  }, close() {} };
  const runtime = new ControlRuntime({ system,
    codexDictationWait: async () => {}, notify: text => notices.push(text) });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    chat = 'second';
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.deepEqual(toggles.map(x => x.chat), ['first', 'second']);
    assert.notEqual(toggles[0].token, toggles[1].token);
    assert.deepEqual(sends, ['first']);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

const steerBinding = { codes: [59, 55, 56, 38], characters: 'J' };
const transcriptPending = { ok: false, outcome: 'not_sent', reason: 'dictation_transcript_pending' };

function voiceSteerFixture(reply, options = {}) {
  const calls = [], notices = [];
  const system = { async request(payload) {
    calls.push(payload);
    if (payload.op === 'codexDictationRelease') return { ok: true };
    return reply(payload);
  }, close() {} };
  const runtime = new ControlRuntime({ system, codexDictationWait: async () => {},
    composerShortcut: async command => { assert.equal(command, 'composer.steer'); return steerBinding; },
    notify: message => notices.push(message), ...options });
  const intent = { plannedStarted: true, plannedFinished: false };
  runtime.currentContext = context;
  runtime.codexDictationIntent = intent;
  runtime.dictation = { pid: context.pid, codex: true, windowToken, intent };
  return { runtime, calls, notices, intent };
}

test('голосовая корректировка ждёт текст и вызывает только привязанную к записи команду', async () => {
  let polls = 0;
  const { runtime, calls, notices } = voiceSteerFixture(payload => {
    if (payload.op === 'codexDictationStopForSteer') return { ok: true, outcome: 'sent' };
    if (payload.op === 'codexDictationSteer') {
      if (++polls === 1) return { ok: false, outcome: 'not_sent', reason: 'dictation_snapshot_unavailable' };
      return polls === 2 ? transcriptPending : { ok: true, outcome: 'sent' };
    }
    throw new Error('unexpected');
  });
  try {
    runtime.enqueueEffect({ type: 'codex.steer', context }); await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationStopForSteer', 'codexDictationSteer', 'codexDictationSteer', 'codexDictationSteer', 'codexDictationRelease']);
    assert.ok(calls.every(call => call.windowToken === windowToken && call.pid === context.pid));
    assert.deepEqual(calls[1], { op: 'codexDictationSteer', windowToken, pid: context.pid, ...steerBinding });
    assert.equal(runtime.dictation, null);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

for (const result of [new Error('timeout'), { ok: false, outcome: 'unknown', reason: 'dictation_transcript_pending' },
  { ok: false, outcome: 'not_sent', reason: 'dictation_original_window_not_focused' }]) {
  test('неопределённый результат или смена окна не повторяет корректировку: ' + (result.message || result.reason), async () => {
    let started, finish;
    const dispatched = new Promise(resolve => { started = resolve; });
    const { runtime, calls, notices } = voiceSteerFixture(async payload => {
      if (payload.op === 'codexDictationStopForSteer') return { ok: true, outcome: 'sent' };
      started();
      await new Promise(resolve => { finish = resolve; });
      if (result instanceof Error) throw result;
      return result;
    });
    try {
      runtime.enqueueEffect({ type: 'codex.steer', context }); await dispatched;
      runtime.enqueueEffect({ type: 'codex.submit', context });
      runtime.enqueueEffect({ type: 'codex.steer', context });
      finish(); await runtime.effects;
      assert.deepEqual(calls.map(call => call.op), ['codexDictationStopForSteer', 'codexDictationSteer', 'codexDictationRelease']);
      assert.equal(runtime.dictation, null);
      assert.equal(notices.length, 1);
    } finally { await runtime.close(); }
  });
}

test('новое нажатие во время распознавания оставляет текст для проверки без корректировки и очистки', async () => {
  let started, resume;
  const waiting = new Promise(resolve => { started = resolve; });
  const { runtime, calls, notices } = voiceSteerFixture(payload =>
    payload.op === 'codexDictationStopForSteer' ? { ok: true, outcome: 'sent' } : transcriptPending,
  { codexDictationWait: () => { started(); return new Promise(resolve => { resume = resolve; }); } });
  try {
    runtime.enqueueEffect({ type: 'codex.steer', context }); await waiting;
    runtime.enqueueEffect({ type: 'dictation.cancel', context });
    resume(); await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationStopForSteer', 'codexDictationSteer', 'codexDictationRelease']);
    assert.equal(runtime.dictation, null);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

test('тайм-аут расшифровки сохраняет черновик без обычной отправки', async () => {
  const { runtime, calls, notices } = voiceSteerFixture(payload =>
    payload.op === 'codexDictationStopForSteer' ? { ok: true, outcome: 'sent' } : transcriptPending);
  try {
    runtime.enqueueEffect({ type: 'codex.steer', context }); await runtime.effects;
    assert.ok(calls.every(call => ['codexDictationStopForSteer', 'codexDictationSteer', 'codexDictationRelease'].includes(call.op)));
    assert.equal(calls.filter(call => call.op === 'codexDictationStopForSteer').length, 1);
    assert.equal(calls.at(-1).op, 'codexDictationRelease');
    assert.match(notices.at(-1), /Проверьте текст/);
  } finally { await runtime.close(); }
});

test('неназначенная корректировка оставляет микрофон доступным', async () => {
  const { runtime, calls, notices } = voiceSteerFixture(() => { throw new Error('unexpected'); },
    { composerShortcut: async () => { throw new Error('Нет сочетания'); } });
  try {
    runtime.enqueueEffect({ type: 'codex.steer', context }); await runtime.effects;
    assert.deepEqual(calls, []);
    assert.equal(runtime.dictation.windowToken, windowToken);
    assert.equal(runtime.dictation.uncertain, undefined);
    assert.deepEqual(notices, ['Нет сочетания']);
  } finally { await runtime.close(); }
});

test('сбой остановки для корректировки не запускает распознавание или отправку повторно', async () => {
  const { runtime, calls } = voiceSteerFixture(() => { throw new Error('timeout'); });
  try {
    runtime.enqueueEffect({ type: 'codex.steer', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.steer', context }); await runtime.effects;
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationStopForSteer', 'codexDictationState', 'codexDictationState']);
    assert.equal(runtime.dictation.uncertain, true);
  } finally { await runtime.close(); }
});

test('готовый оригинальный черновик после сбоя ожидания освобождает пульт по свежему нажатию', async () => {
  const { runtime, calls, notices } = voiceSteerFixture(() => ({ ok: true, phase: 'idle' }));
  runtime.dictation.uncertain = true;
  runtime.dictation.uncertainAction = 'stop';
  try {
    runtime.enqueueEffect({ type: 'codex.submit', context }); await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationState', 'codexDictationRelease']);
    assert.equal(runtime.dictation, null);
    assert.match(notices.at(-1), /Проверьте текст/);
  } finally { await runtime.close(); }
});

test('длительная транскрипция после 1 завершается и освобождает запись', async () => {
  let reads = 0;
  const { runtime, calls, notices } = voiceSteerFixture(({ op }) => {
    if (op === 'codexDictationToggle') return { ok: true, windowToken, action: 'stop' };
    return { ok: true, phase: ++reads <= 55 ? 'transcribing' : 'idle' };
  });
  try {
    runtime.enqueueEffect({ type: 'dictation.toggle', context }); await runtime.effects;
    assert.equal(reads, 56);
    assert.equal(calls.at(-1).op, 'codexDictationRelease');
    assert.equal(runtime.dictation, null);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

test('быстрая отмена дожидается открытия этого микрофона после явного отказа без нажатия', async () => {
  let cancel = 0;
  const { runtime, calls, notices } = voiceSteerFixture(({ op }) => {
    if (op === 'codexDictationCancel') return ++cancel === 1
      ? { ok: false, outcome: 'not_sent', reason: 'dictation_phase_unavailable', observedPhase: 'starting' }
      : { ok: true, outcome: 'sent' };
    return { ok: true, phase: cancel === 1 ? 'recording' : 'idle' };
  });
  try {
    runtime.enqueueEffect({ type: 'dictation.cancel', context }); await runtime.effects;
    assert.deepEqual(calls.map(call => call.op), ['codexDictationCancel', 'codexDictationState', 'codexDictationCancel', 'codexDictationState', 'codexDictationRelease']);
    assert.equal(runtime.dictation, null);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

test('сброс профиля отбрасывает накопленные нажатия Codex и сохраняет текущую запись', async () => {
  const { runtime, calls, intent } = voiceSteerFixture(() => { throw new Error('unexpected'); });
  try {
    runtime.enqueueEffect({ type: 'codex.submit', context });
    runtime.enqueueEffect({ type: 'dictation.cancel', context });
    runtime.enqueueEffect({ type: 'dictation.toggle', context });
    await runtime.event('reset');
    await runtime.effects;
    assert.deepEqual(calls, []);
    assert.equal(runtime.codexDictationIntent, intent);
    assert.equal(intent.plannedFinished, false);
  } finally { await runtime.close(); }
});

test('изменение профиля во время чтения назначения не отправляет устаревшую корректировку', async () => {
  let reading, resume;
  const started = new Promise(resolve => { reading = resolve; });
  const calls = [], notices = [];
  const runtime = new ControlRuntime({
    system: { async request(payload) { calls.push(payload); return { ok: true }; }, close() {} },
    composerShortcut: () => { reading(); return new Promise(resolve => { resume = resolve; }); },
    notify: message => notices.push(message),
  });
  try {
    runtime.enqueueEffect({ type: 'codex.steer', context }); await started;
    await runtime.event('reset');
    resume(steerBinding); await runtime.effects;
    assert.deepEqual(calls, []);
    assert.deepEqual(notices, []);
  } finally { await runtime.close(); }
});

for (const [type, recorderDetail, op] of [
  ['codex.submit', 'final_buttons_changed', 'codexDictationSend'],
  ['codex.steer', 'buttons_changed', 'codexDictationStopForSteer'],
]) {
  test(type + ': отказ при замене кнопок подсказывает, как распознать и отправить текст', async () => {
    const { runtime, calls, notices } = voiceSteerFixture(() => ({
      ok: false, outcome: 'not_sent', recorderDetail, error: 'Окно или состояние диктовки Codex изменилось',
    }));
    try {
      runtime.enqueueEffect({ type, context }); await runtime.effects;
      assert.deepEqual(notices, ['Панель диктовки изменилась. Проверьте запись в Codex, завершите её кнопкой 1 и отправьте готовый текст.']);
      assert.deepEqual(calls.map(call => call.op), type === 'codex.submit' ? [op, op] : [op]);
      assert.equal(runtime.dictation.windowToken, windowToken);
    } finally { await runtime.close(); }
  });
}
