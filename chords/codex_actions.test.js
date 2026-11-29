import test from 'node:test';
import assert from 'node:assert/strict';
import { executeCodexAction } from './plugin/codex_actions.js';

test('отправка и очистка используют назначенные команды только в Codex', async () => {
  const sent = [], commands = [];
  const request = async value => { sent.push(value); return { ok: true }; };
  const shortcut = async command => {
    commands.push(command);
    return command === 'composer.submit' ? { codes: [55, 59, 56, 1], characters: 'S' } : { codes: [55, 59, 56, 40], characters: 'K' };
  };
  const context = { app: 'codex', pid: 42 };
  await executeCodexAction({ type: 'codex.submit', context, recording: true }, request, { shortcut });
  await executeCodexAction({ type: 'codex.clear', context }, request, { shortcut });
  await executeCodexAction({ type: 'codex.cancelDictation', context }, request, { shortcut });
  await assert.rejects(executeCodexAction({ type: 'codex.submit', context: { app: 'safari', pid: 42 } }, request, { shortcut }));
  assert.deepEqual(commands, ['composer.submit', 'composer.clear']);
  assert.deepEqual(sent, [
    { op: 'hotkeySequence', pid: 42, codes: [55, 59, 56, 1], characters: 'S' },
    { op: 'codexClear', pid: 42, codes: [55, 59, 56, 40], characters: 'K' },
    { op: 'codexCancelDictation', pid: 42 },
  ]);
});

test('ошибка назначения или передачи не вызывает повторное действие', async () => {
  const sent = [];
  const context = { app: 'codex', pid: 42 };
  const request = async value => { sent.push(value); return { ok: false, error: 'frontmost-app-changed' }; };
  await assert.rejects(executeCodexAction({ type: 'codex.submit', context }, request, { shortcut: async () => ({ codes: [55, 59, 56, 1] }) }), /frontmost-app-changed/);
  await assert.rejects(executeCodexAction({ type: 'codex.clear', context }, request, { shortcut: async () => { throw new Error('no binding'); } }), /no binding/);
  assert.equal(sent.length, 1);
});

test('корректировка использует назначение composer.steer и латинскую J', async () => {
  const sent = [], commands = [];
  const shortcut = async command => { commands.push(command); return { codes: [59, 55, 56, 38], characters: 'J' }; };
  await executeCodexAction({ type: 'codex.steer', context: { app: 'codex', pid: 42 } }, async payload => { sent.push(payload); return { ok: true }; }, { shortcut });
  assert.deepEqual(commands, ['composer.steer']);
  assert.deepEqual(sent, [{ op: 'codexSteer', pid: 42, codes: [59, 55, 56, 38], characters: 'J' }]);
});

test('новая отправка передаёт альтернативную клавишу только при известных настройках', async () => {
  const sent = [];
  const shortcut = async () => ({ codes: [55, 59, 56, 1], characters: 'S' });
  const request = async payload => { sent.push(payload); return { ok: true }; };
  const effect = { type: 'codex.submitOrSteer', context: { app: 'codex', pid: 42 } };
  await executeCodexAction(effect, request, { shortcut, queuedSteerShortcut: async () => [55, 36] });
  await executeCodexAction(effect, request, { shortcut, queuedSteerShortcut: async () => null });
  await executeCodexAction(effect, request, { shortcut, queuedSteerShortcut: async () => { throw new Error('не удалось прочитать'); } });
  assert.deepEqual(sent, [
    { op: 'codexSubmitOrSteer', pid: 42, codes: [55, 59, 56, 1], characters: 'S', alternateCodes: [55, 36] },
    { op: 'codexSubmitOrSteer', pid: 42, codes: [55, 59, 56, 1], characters: 'S' },
    { op: 'codexSubmitOrSteer', pid: 42, codes: [55, 59, 56, 1], characters: 'S' },
  ]);
});
