import { configuredComposerShortcut, configuredQueuedSteerShortcut } from './system_actions.js';

export async function executeCodexAction(effect, request, { shortcut = configuredComposerShortcut, queuedSteerShortcut = configuredQueuedSteerShortcut } = {}) {
  const operations = {
    'codex.submit': 'codexSubmit',
    'codex.submitOrSteer': 'codexSubmitOrSteer',
    'codex.clear': 'codexClear',
    'codex.cancelDictation': 'codexCancelDictation',
    'codex.steer': 'codexSteer',
  };
  const op = operations[effect.type];
  if (!op) throw new Error(`Действие Codex ещё не подключено: ${effect.type}`);
  if (!Number.isInteger(effect.context?.pid) || effect.context.pid <= 0 || effect.context.app !== 'codex') throw new Error('Codex больше не является активным приложением.');
  let payload = { op, pid: effect.context.pid };
  if (['codex.submit', 'codex.submitOrSteer', 'codex.clear', 'codex.steer'].includes(effect.type)) {
    const command = effect.type === 'codex.clear' ? 'composer.clear' : effect.type === 'codex.steer' ? 'composer.steer' : 'composer.submit';
    const binding = await shortcut(command);
    let alternateCodes = null;
    if (effect.type === 'codex.submitOrSteer') {
      try { alternateCodes = await queuedSteerShortcut(); } catch { /* Preserve normal submit when settings are unavailable. */ }
    }
    const operation = effect.type === 'codex.clear' ? 'codexClear' : effect.type === 'codex.steer' ? 'codexSteer' : effect.type === 'codex.submitOrSteer' ? 'codexSubmitOrSteer' : 'hotkeySequence';
    payload = { op: operation, pid: effect.context.pid, codes: binding.codes,
      ...(Array.isArray(alternateCodes) && alternateCodes.length ? { alternateCodes } : {}),
      ...(binding.characters ? { characters: binding.characters } : {}) };
  }
  const result = await request(payload);
  if (!result?.ok) throw new Error(result?.error || 'Не удалось выполнить действие в Codex.');
  return result;
}
