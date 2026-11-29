import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile, readFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { WebSocketServer } from './plugin/sdk/node_modules/ws/wrapper.mjs';
import { replayCapture } from './replay_capture.js';

const helper = `#!/usr/bin/env node
import fs from 'node:fs';import readline from 'node:readline';
const rl=readline.createInterface({input:process.stdin});let recording=false, waitingForTranscript=false;
rl.on('line',line=>{try{const x=JSON.parse(line);let r={id:x.id,ok:true};
if(x.op==='frontmost')Object.assign(r,JSON.parse(fs.readFileSync(process.env.VIBE_TEST_STATE,'utf8')));
else fs.appendFileSync(process.env.VIBE_TEST_CALLS,JSON.stringify(x)+'\\n');
if(x.op==='hotkeySequence' && x.codes?.length===1 && x.codes[0]===61)recording=x.presses===2;
if(x.op==='codexDictationToggle'){recording=!recording;r.windowToken=x.windowToken;r.action=recording?'start':'stop';}
if(x.op==='codexDictationState')r.phase=recording?'recording':'idle';
if(x.op==='codexDictationSend'||x.op==='codexDictationCancel')recording=false;
if(x.op==='codexDictationStopForSteer'){
  if(!recording) throw new Error('StopForSteer without dictation');
  recording=false;waitingForTranscript=true;r.outcome='sent';
}
if(x.op==='codexDictationSteer'){
  if(waitingForTranscript){waitingForTranscript=false;Object.assign(r,{ok:false,outcome:'not_sent',reason:'dictation_transcript_pending'});}
  else r.outcome='sent';
}
if((x.op==='hotkeySequence'||x.op==='codexSubmitOrSteer') && x.characters==='S')recording=false;
if(x.op==='codexCancelDictation')recording=false;
if(x.op==='codexComposerState')r.state=recording?'recording':'idle';
process.stdout.write(JSON.stringify(r)+'\\n');}catch(e){process.stderr.write(String(e));}});
`;
const legacyHelper = `#!/usr/bin/env node
import readline from 'node:readline';console.log('ready');readline.createInterface({input:process.stdin}).on('line',()=>console.log('ok'));
`;
const indicator = `#!/usr/bin/env node
import fs from 'node:fs';import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => {
  if (line.startsWith('chat:')) fs.appendFileSync(process.env.VIBE_TEST_INDICATOR, Buffer.from(line.slice(5), 'base64').toString()+'\\n');
  if (line === 'hide') fs.appendFileSync(process.env.VIBE_TEST_INDICATOR, JSON.stringify({mode:'hide'})+'\\n');
});
`;
const chatId = '10000000-0000-4000-8000-000000000001';
const chatIds = Array.from({ length: 7 }, (_, index) => chatId.slice(0, -1) + String(index + 1));
const projectPath = '/example/project', projectId = 'example-project';
const appServer = `#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({input:process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'thread/list' ? {data: ${JSON.stringify(chatIds.map((id, index) => ({ id, name: `Example chat ${index + 1}`, cwd: projectPath })) )}} : {};
  console.log(JSON.stringify({id, result}));
});
`;

async function waitFor(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('Ожидаемое событие плагина не получено');
}

test('packaged plugin processes simulated controls for Codex, Chrome and system gestures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vibe-e2e-'));
  const plugin = join(root, 'plugin');
  const source = fileURLToPath(new URL('./plugin', import.meta.url));
  await cp(source, plugin, { recursive: true });
  for (const [name, content] of [['system-helper', helper], ['key-helper', legacyHelper], ['indicator-helper', indicator]]) {
    await writeFile(join(plugin, name), content); await chmod(join(plugin, name), 0o700);
  }
  const state = join(root, 'state.json'), calls = join(root, 'calls.jsonl'), panels = join(root, 'panels.jsonl');
  await writeFile(state, JSON.stringify({ pid: 101, bundleId: 'com.openai.codex' }));
  await writeFile(calls, '');
  const codex = join(root, 'codex'), codexHome = join(root, 'codex-home');
  await writeFile(codex, appServer, { mode: 0o700 });
  await mkdir(codexHome);
  await writeFile(join(codexHome, 'config.toml'), '[desktop]\nfollowUpQueueMode = "queue"\n');
  await writeFile(join(codexHome, 'keybindings.json'), JSON.stringify([
    { command: 'globalDictationHold', key: 'RightOption' },
    { command: 'composer.submit', key: 'Cmd+Ctrl+Shift+S' },
    { command: 'composer.clear', key: 'Cmd+Ctrl+Shift+K' },
    { command: 'composer.steer', key: 'Ctrl+Command+Shift+J' },
  ]));
  await writeFile(join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'local-projects': { [projectId]: { id: projectId, name: 'Example', rootPaths: [projectPath] } },
    'thread-project-assignments': Object.fromEntries(chatIds.map(id => [id, { projectId, projectKind: 'local' }])),
  }));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const child = spawn(process.execPath, [join(plugin, 'main.js'), '127.0.0.1', String(server.address().port), 'en'], {
    env: { ...process.env, HOME: root, CODEX_HOME: codexHome, ULANZI_CODEX_EXECUTABLE: codex, VIBE_TEST_STATE: state, VIBE_TEST_CALLS: calls, VIBE_TEST_INDICATOR: panels }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', data => { errors += data.toString(); });
  try {
    const [socket] = await Promise.race([once(server, 'connection'), new Promise((_, reject) => setTimeout(() => reject(new Error('Нет подключения плагина')), 3000))]);
    await once(socket, 'message');
    const keyUuid = 'com.ulanzi.ulanzistudio.chords.controlkey', dialUuid = 'com.ulanzi.ulanzistudio.chords.controldial';
    for (const [id, position] of [['1', '0_0'], ['2', '0_1'], ['3', '0_2']]) socket.send(JSON.stringify({ cmd: 'add', uuid: keyUuid, key: position, actionid: id, param: { Control: 'key', Position: position } }));
    socket.send(JSON.stringify({ cmd: 'add', uuid: dialUuid, key: '0_3', actionid: 'dial', param: { Control: 'dial', Position: '0_3' } }));
    const logPath = join(root, 'Library/Application Support/Ulanzi/UlanziDeck/logs/vibe-control-debug.jsonl');
    const log = async path => { try { return await readFile(path, 'utf8'); } catch { return ''; } };
    await waitFor(async () => (await log(logPath)).split('"event":"register"').length - 1 === 4);
    const send = (cmd, id) => socket.send(JSON.stringify({ cmd, uuid: id === 'dial' ? dialUuid : keyUuid, key: id, actionid: id }));
    const tap = id => { send('keydown', id); send('keyup', id); };
    const dialTap = () => { send('dialdown', 'dial'); send('dialup', 'dial'); };
    const waitOp = async (op, count = 1) => waitFor(async () => (await log(calls)).split(`"op":"${op}"`).length - 1 >= count);
    const recordedCalls = async () => (await log(calls)).split('\n').filter(Boolean).map(JSON.parse);
    const waitShortcut = async (predicate, count = 1) => waitFor(async () => (await recordedCalls()).filter(predicate).length >= count);
    const isDictation = item => item.op === 'hotkeySequence' && item.codes?.length === 1 && item.codes[0] === 61;
    const isSubmit = item => ['hotkeySequence', 'codexSubmitOrSteer'].includes(item.op) && item.characters === 'S';
    tap('1'); await waitOp('codexDictationToggle');
    tap('1'); await waitOp('codexDictationToggle', 2);
    tap('2'); await waitShortcut(isSubmit);
    tap('1'); await waitOp('codexDictationToggle', 3);
    tap('2'); await waitOp('codexDictationSend');
    tap('1'); await waitOp('codexDictationToggle', 4);
    tap('3'); await waitOp('codexDictationCancel');
    await waitOp('codexDictationRelease', 3);
    tap('3'); await waitOp('codexClear');
    const rotate = (direction = 'right') => socket.send(JSON.stringify({ cmd: 'dialrotate', uuid: dialUuid, key: '0_3', actionid: 'dial', rotateEvent: direction }));
    const currentPanel = async () => {
      const last = (await log(panels)).trim().split('\n').at(-1);
      return last ? JSON.parse(last) : null;
    };
    rotate('right'); await waitOp('scroll');
    assert.equal((await currentPanel())?.rows, undefined);
    dialTap(); await waitFor(async () => (await currentPanel())?.rows?.length === 15);
    assert.equal((await currentPanel()).rows[0].kind, 'new-standalone-chat');
    dialTap(); await waitOp('newCodexStandaloneChat');
    // A newly opened standalone task must accept dictation immediately:
    // button 1 starts, then button 2 sends the recording.
    tap('1'); await waitOp('codexDictationToggle', 5);
    tap('2'); await waitOp('codexDictationSend', 2);
    await waitOp('codexDictationRelease', 4);
    const standaloneCalls = await recordedCalls();
    const openedAt = standaloneCalls.findIndex(item => item.op === 'newCodexStandaloneChat');
    const startedAt = standaloneCalls.findIndex((item, index) => index > openedAt && item.op === 'codexDictationToggle');
    const sentAt = standaloneCalls.findIndex((item, index) => index > startedAt && item.op === 'codexDictationSend');
    assert.ok(openedAt >= 0 && startedAt > openedAt && sentAt > startedAt);
    assert.equal(standaloneCalls[startedAt].codes, undefined);
    assert.equal(standaloneCalls[sentAt].windowToken, standaloneCalls[startedAt].windowToken);
    assert.equal(standaloneCalls[sentAt].pid, 101);
    const beforeSteer = standaloneCalls.length;
    tap('1'); await waitOp('codexDictationToggle', 6);
    send('keydown', '1'); send('keydown', '2'); send('keyup', '1'); send('keyup', '2');
    await waitOp('codexDictationRelease', 5);
    const steering = (await recordedCalls()).slice(beforeSteer)
      .filter(item => !['codexDictationState', 'frontmost'].includes(item.op));
    assert.deepEqual(steering.map(item => item.op), [
      'codexDictationToggle', 'codexDictationStopForSteer', 'codexDictationSteer', 'codexDictationSteer', 'codexDictationRelease',
    ]);
    assert.ok(steering.every(item => item.pid === 101 && item.windowToken === steering[0].windowToken));
    assert.deepEqual(steering[3].codes, [59, 55, 56, 38]);
    assert.equal(steering[3].characters, 'J');
    dialTap(); await waitFor(async () => (await currentPanel())?.rows?.length === 15);
    tap('3'); await waitFor(async () => (await currentPanel())?.mode === 'hide');
    assert.equal((await log(calls)).split('"op":"codexDictationCancel"').length - 1, 1);
    assert.equal((await recordedCalls()).filter(item => item.op === 'codexClear' && item.characters === 'K').length, 1);
    rotate('left'); await waitOp('scroll', 2);
    assert.equal((await currentPanel())?.mode, 'hide');
    dialTap(); await waitFor(async () => (await currentPanel())?.rows?.length === 15);
    const recentMoreIndex = 6;
    const projectIndex = 7;
    assert.equal((await currentPanel()).rows[recentMoreIndex].kind, 'show-more');
    assert.equal((await currentPanel()).rows[recentMoreIndex].title, 'Показать ещё');
    for (let i = 0; i < projectIndex; i++) rotate();
    await waitFor(async () => (await currentPanel())?.index === projectIndex);
    assert.equal((await currentPanel()).rows[projectIndex].kind, 'project');
    dialTap(); await waitFor(async () => (await currentPanel())?.rows?.length === 8);
    assert.equal((await currentPanel()).rows[projectIndex].collapsed, true);
    dialTap(); await waitFor(async () => (await currentPanel())?.rows?.length === 15);
    rotate();
    const firstProjectChatIndex = projectIndex + 1;
    await waitFor(async () => (await currentPanel())?.index === firstProjectChatIndex);
    dialTap(); await waitOp('openCodexChat');
    dialTap(); await waitFor(async () => (await currentPanel())?.index === firstProjectChatIndex);
    for (let i = 0; i < 5; i++) rotate();
    const projectMoreIndex = firstProjectChatIndex + 5;
    await waitFor(async () => (await currentPanel())?.index === projectMoreIndex);
    assert.equal((await currentPanel()).rows[projectMoreIndex].kind, 'show-more');
    dialTap(); await waitFor(async () => (await currentPanel())?.rows?.length === 16);
    rotate(); rotate();
    const newProjectChatIndex = projectMoreIndex + 2;
    await waitFor(async () => (await currentPanel())?.index === newProjectChatIndex);
    dialTap(); await waitOp('newCodexProjectChat');
    dialTap(); await waitFor(async () => (await currentPanel())?.index === newProjectChatIndex);
    for (let i = newProjectChatIndex; i > recentMoreIndex; i--) rotate('left');
    await waitFor(async () => (await currentPanel())?.index === recentMoreIndex);
    const previousProjectRows = (await currentPanel()).rows.slice(projectIndex);
    dialTap(); await waitFor(async () => (await currentPanel())?.rows?.length === 17);
    const expandedRecent = await currentPanel();
    assert.equal(expandedRecent.index, recentMoreIndex);
    assert.deepEqual(expandedRecent.rows.slice(recentMoreIndex, projectIndex + 1).map(row => [row.kind, row.title]),
      [['chat', 'Example chat 6'], ['chat', 'Example chat 7']]);
    assert.deepEqual(expandedRecent.rows.slice(projectIndex + 1), previousProjectRows);
    dialTap(); await waitOp('openCodexChat', 2);
    send('keydown', '1');
    await new Promise(resolve => setTimeout(resolve, 3100));
    send('keyup', '1'); await waitShortcut(item => item.op === 'hotkeySequence' && item.characters === 'V');
    await writeFile(state, JSON.stringify({ pid: 202, bundleId: 'com.google.Chrome' }));
    tap('2'); await waitOp('hotkey');
    send('dialdown', 'dial');
    await new Promise(resolve => setTimeout(resolve, 3100));
    send('dialup', 'dial');
    tap('2'); await waitOp('media');
    tap('3'); await waitOp('media', 2);
    send('keydown', '3');
    await new Promise(resolve => setTimeout(resolve, 3100));
    send('keyup', '3');
    await waitOp('forceQuit');
    send('keydown', '2'); send('keydown', '3'); send('keyup', '2'); send('keyup', '3');
    await waitOp('switcherOpen');
    socket.send(JSON.stringify({ cmd: 'dialrotate', uuid: dialUuid, key: '0_3', actionid: 'dial', rotateEvent: 'right' }));
    dialTap(); await waitOp('switcherSelect');
    await writeFile(state, JSON.stringify({ pid: 303, bundleId: 'com.apple.Safari' }));
    tap('1'); await waitShortcut(isDictation);
    tap('3'); await waitOp('hotkey', 2);
    tap('2'); await waitOp('hotkey', 3);
    const beforeCapture = await log(calls);
    const capturePath = join(root, 'Library/Application Support/Ulanzi/UlanziDeck/vibe-capture.json');
    await writeFile(capturePath, JSON.stringify({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expires: Date.now() + 10000 }));
    send('keydown', '3');
    await new Promise(resolve => setTimeout(resolve, 950));
    send('keyup', '3');
    await waitFor(async () => (await log(logPath)).split('"event":"capture"').length - 1 >= 2);
    assert.equal(await log(calls), beforeCapture, 'Запись не должна выполнять системные действия');
    await rm(capturePath);
    const recorded = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const voice = recorded.find(item => item.op === 'hotkeySequence' && item.characters === 'V');
    assert.deepEqual({ op: voice.op, pid: voice.pid, codes: voice.codes, characters: voice.characters }, { op: 'hotkeySequence', pid: 101, codes: [59, 56, 9], characters: 'V' });
    const hotkey = recorded.find(item => item.op === 'hotkey');
    assert.equal(hotkey.pid, 202);
    assert.equal(hotkey.flags, 0x40000);
    assert.equal(recorded.find(item => item.op === 'media').action, 'play');
    assert.equal(recorded.filter(item => item.op === 'media')[1].action, 'pause');
    assert.equal(recorded.find(item => item.op === 'forceQuit').pid, 202);
    assert.deepEqual(recorded.filter(item => item.op === 'openCodexChat').map(item => item.chatId), [chatId, chatIds[5]]);
    const standalone = recorded.find(item => item.op === 'newCodexStandaloneChat');
    assert.equal(standalone.pid, 101);
    assert.equal(standalone.projectId, undefined);
    assert.equal(standalone.path, undefined);
    const newChat = recorded.find(item => item.op === 'newCodexProjectChat');
    assert.equal(newChat.path, projectPath);
    assert.equal(newChat.projectId, projectId);
    assert.equal(recorded.filter(item => item.op === 'codexDictationToggle' && item.pid === 101).length, 6);
    assert.equal(recorded.filter(item => isSubmit(item) && item.pid === 101).length, 1);
    assert.deepEqual(recorded.filter(item => item.op === 'hotkey').slice(-2).map(item => item.pid), [303, 303]);
    if (process.env.VIBE_REPLAY_PATH && process.env.VIBE_REPLAY_SESSION) {
      const original = (await readFile(process.env.VIBE_REPLAY_PATH, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(item => item.event === 'capture' && item.session === process.env.VIBE_REPLAY_SESSION);
      assert.ok(original.length > 0, 'В выбранной записи нет событий пульта');
      const held = new Set(), compressed = [];
      let time = 0, previous = original[0].at;
      for (const event of original) {
        const gap = Math.max(0, event.at - previous);
        time += Math.min(gap, held.size ? 1600 : 60);
        compressed.push({ ...event, at: time });
        if (event.type === 'down') held.add(event.button);
        if (event.type === 'up') held.delete(event.button);
        if (event.type === 'dialDown') held.add('dial');
        if (event.type === 'dialUp') held.delete('dial');
        previous = event.at;
      }
      const expected = replayCapture(compressed, 'codex');
      assert.deepEqual(expected.incomplete, [], 'Не все нажатия имеют отпускание');
      await writeFile(state, JSON.stringify({ pid: 101, bundleId: 'com.openai.codex' }));
      const before = (await log(logPath)).split('\n').filter(Boolean).map(JSON.parse).filter(item => item.event === 'effect').length;
      let lastTime = 0;
      for (const event of compressed) {
        if (event.at > lastTime) await new Promise(resolve => setTimeout(resolve, event.at - lastTime));
        const id = event.type.startsWith('dial') || event.type === 'rotate' ? 'dial' : event.button;
        const cmd = { down: 'keydown', up: 'keyup', dialDown: 'dialdown', dialUp: 'dialup', rotate: 'dialrotate' }[event.type];
        if (cmd === 'dialrotate') socket.send(JSON.stringify({ cmd, uuid: dialUuid, key: '0_3', actionid: 'dial', rotateEvent: event.direction }));
        else if (cmd) send(cmd, id);
        lastTime = event.at;
      }
      socket.send(JSON.stringify({ cmd: 'clear', param: [{ uuid: keyUuid, key: '0_0', actionid: '1' }] }));
      // Adjacent chat moves may be combined by the real runtime while a prior
      // accessibility request is in flight; their order relative to other
      // actions must still match the captured gesture model.
      const normalize = values => values.filter((value, index) => value !== 'codex.rotate' || values[index - 1] !== value);
      const wanted = normalize(expected.effects);
      await waitFor(async () => {
        const values = (await log(logPath)).split('\n').filter(Boolean).map(JSON.parse).filter(item => item.event === 'effect').slice(before).map(item => item.type);
        return normalize(values).length >= wanted.length;
      }, 6000);
      const actual = (await log(logPath)).split('\n').filter(Boolean).map(JSON.parse).filter(item => item.event === 'effect').slice(before).map(item => item.type);
      assert.deepEqual(normalize(actual), wanted, 'Протокол плагина и модель жестов разошлись');
    }
    assert.equal(child.exitCode, null, errors);
    const disconnected = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    socket.close();
    assert.deepEqual(await disconnected, [0, null], errors);
    const statusPath = join(root, 'Library/Application Support/Ulanzi/UlanziDeck/chords-runtime-status.json');
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.deepEqual([status.state, status.pid], ['stopped', child.pid]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
