import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import UlanziApi from './sdk/index.js';
import { ChordEngine } from './engine.js';
import { parseHotkey } from './keymap.js';
import { SystemClient } from './system_client.js';
import { ControlRuntime } from './control_runtime.js';
import { bindControl } from './bind_control.js';
import { IndicatorClient } from './indicator_client.js';
import { createDiagnostic } from './diagnostics.js';
import { createCapture } from './capture.js';
import { createAppServerChatSource, createChatPicker } from './chat_picker.js';
import { executeSystemAction } from './system_actions.js';
import { createSettingsProfileMonitor } from './settings_profile_monitor.js';
import { startBatteryMonitor } from './battery_monitor.js';
import { createBatteryActivityMonitor } from './battery_activity.js';

const PLUGIN_ID = 'com.ulanzi.ulanzistudio.chords';
const root = dirname(fileURLToPath(import.meta.url));
const statusPath = join(homedir(), 'Library/Application Support/Ulanzi/UlanziDeck/chords-runtime-status.json');
const batteryExecutable = join(root, 'Vibe Key Battery.app/Contents/MacOS/vibe-battery');
const battery = existsSync(batteryExecutable) ? startBatteryMonitor({
  directory: dirname(statusPath),
  executable: batteryExecutable,
  onError: error => console.error('battery:', error.code || error.name),
}) : null;
const diagnostic = createDiagnostic(join(homedir(), 'Library/Application Support/Ulanzi/UlanziDeck/logs/vibe-control-debug.jsonl'));
const captureInput = createCapture(join(homedir(), 'Library/Application Support/Ulanzi/UlanziDeck/vibe-capture.json'), diagnostic);
const api = new UlanziApi();
const batteryActivity = battery ? createBatteryActivityMonitor({
  profilesDirectory: join(dirname(statusPath), 'ProfilesV2'),
  onActivity: (deviceId, at) => battery.observeActivity(deviceId, at),
}) : null;
if (batteryActivity) {
  const noteActivity = message => batteryActivity.note(message);
  api.onKeyDown(noteActivity);
  api.onKeyUp(noteActivity);
  api.onDialDown(noteActivity);
  api.onDialUp(noteActivity);
  api.onDialRotate(noteActivity);
  api.onClose(() => batteryActivity.close());
}
const system = new SystemClient(join(root, 'system-helper'));
const focus = new SystemClient(join(root, 'system-helper'));
const indicator = new IndicatorClient(join(root, 'indicator-helper'), error => console.error('indicator:', error.message));
const profileMonitor = createSettingsProfileMonitor({
  settingsFile: join(homedir(), 'Library/Application Support/Ulanzi/UlanziDeck/Config/setting_source.json'),
  profilesDirectory: join(homedir(), 'Library/Application Support/Ulanzi/UlanziDeck/ProfilesV2'),
  onProfileChanged: profile => indicator.profile(profile),
});
api.onClose(() => profileMonitor.close());
const picker = createChatPicker({
  listChats: createAppServerChatSource({
    command: process.env.ULANZI_CODEX_EXECUTABLE || '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  }),
  openChat: async (chatId, context) => {
    const result = await system.request({ op: 'openCodexChat', pid: context.pid, chatId });
    if (!result?.ok) throw new Error('Не удалось открыть выбранный чат Codex.');
  },
  newChat: async (path, context, projectId) => {
    const result = await system.request({ op: 'newCodexProjectChat', pid: context.pid, path, projectId });
    if (!result?.ok) throw new Error(result?.error || 'Не удалось открыть новый чат в проекте.');
  },
  newStandaloneChat: context => executeSystemAction({ type: 'codex.newStandaloneChat', context }, payload => system.request(payload)),
});
const control = new ControlRuntime({ system, focus, picker, indicator, diagnostic, notify: message => api.toast(message) });
const capture = (type, details) => {
  const active = captureInput(type, details);
  if (active && ['down', 'dialDown', 'rotate'].includes(type)) control.captureContext();
  return active;
};
const controlBinding = bindControl(api, control, diagnostic, capture);
const contexts = new Map();
const groups = new Map();
const heldCounts = new Map();
const helper = spawn(join(root, 'key-helper'), [], { stdio: ['pipe', 'pipe', 'pipe'] });
let ready = false;
let stopping = false;
let helperBuffer = '';

function status(state) {
  if (stopping && state !== 'stopped') return;
  try {
    mkdirSync(dirname(statusPath), { recursive: true });
    const temp = `${statusPath}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ state, pid: process.pid, at: Date.now() }), { mode: 0o600 });
    renameSync(temp, statusPath);
  } catch (error) { console.error('chord status:', error.message); }
}

function writeKey(op, code) {
  if (!ready || !helper.stdin.writable) throw new Error('Удержание недоступно: проверьте разрешение или клавишу.');
  const count = heldCounts.get(code) || 0;
  if (op === 'D') {
    heldCounts.set(code, count + 1);
    if (count === 0) helper.stdin.write(`D ${code}\n`);
  } else if (count > 0) {
    if (count === 1) { heldCounts.delete(code); helper.stdin.write(`U ${code}\n`); }
    else heldCounts.set(code, count - 1);
  }
}

helper.stdout.on('data', data => {
  helperBuffer += data.toString();
  const lines = helperBuffer.split('\n');
  helperBuffer = lines.pop();
  for (const line of lines) if (line.trim() === 'ready') { ready = true; status('ready'); }
});
helper.stderr.on('data', data => { console.error('chord helper:', data.toString().trim()); });
helper.on('error', error => { ready = false; status('helper-error'); console.error(error.message); });
helper.on('exit', () => { ready = false; status('helper-stopped'); });
status('starting');

function pairConfig(params) {
  if (!Array.isArray(params.Pairs)) return [];
  return params.Pairs.map(pair => ({ keys: pair.keys, action: pair.action }));
}

function getGroup(id, params) {
  let group = groups.get(id);
  if (!group) {
    const engine = new ChordEngine({
      onDown: context => { try { for (const code of context.codes) writeKey('D', code); } catch (error) { console.error(error.message); api.showAlert(context.context); } },
      onUp: context => { try { for (const code of [...context.codes].reverse()) writeKey('U', code); } catch (error) { console.error(error.message); } },
      onChord: action => {
        if (!ready) return;
        if (action?.type === 'hotkey' && typeof action.value === 'string') api.hotkey(action.value);
        else if (action?.type === 'notify' && typeof action.value === 'string') api.toast(action.value);
      },
    });
    group = { engine, signature: '' };
    groups.set(id, group);
  }
  const signature = JSON.stringify(pairConfig(params));
  if (signature !== group.signature) {
    group.engine.configure(pairConfig(params));
    group.signature = signature;
  }
  return group;
}

function register(message) {
  const params = message?.param;
  if (params?.Control) return;
  if (!message?.actionid || !params || typeof params.Group !== 'string' || typeof params.Position !== 'string') return;
  const entry = { group: params.Group, position: params.Position, single: params.Single || '', context: message.context };
  try { entry.codes = parseHotkey(entry.single); } catch (error) { console.error(error.message); return; }
  contexts.set(message.actionid, entry);
  getGroup(entry.group, params);
}

function down(message) {
  if (controlBinding.owns(message)) return;
  if (message?.uuid && message.uuid !== `${PLUGIN_ID}.key`) return;
  if (message?.param?.Control) return;
  if (message?.param) register(message);
  const entry = contexts.get(message?.actionid);
  if (!entry || !ready) { if (message?.context) api.showAlert(message.context); return; }
  const group = groups.get(entry.group);
  if (group) group.engine.down(entry.position, entry);
}

function up(message) {
  if (controlBinding.owns(message)) return;
  if (message?.uuid && message.uuid !== `${PLUGIN_ID}.key`) return;
  if (message?.param?.Control) return;
  const entry = contexts.get(message?.actionid);
  if (entry) groups.get(entry.group)?.engine.up(entry.position);
}

function clear(message) {
  for (const item of message?.param || []) {
    const entry = contexts.get(item.actionid);
    if (entry) groups.get(entry.group)?.engine.reset();
    contexts.delete(item.actionid);
  }
}

api.onAdd(register);
api.onParamFromApp(register);
api.onKeyDown(down);
api.onKeyUp(up);
api.onClear(clear);
api.onClose(shutdown);
api.onError(error => console.error('Ulanzi connection:', error));
api.connect(PLUGIN_ID);

function shutdown() {
  if (stopping) return;
  stopping = true;
  batteryActivity?.close();
  battery?.close();
  for (const group of groups.values()) group.engine.reset();
  if (helper.stdin.writable) helper.stdin.end();
  status('stopped');
}
process.on('SIGTERM', () => { shutdown(); process.exit(0); });
process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('exit', shutdown);
