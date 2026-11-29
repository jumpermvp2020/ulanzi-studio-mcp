import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import UlanziApi from './plugin/sdk/index.js';
import { WebSocketServer } from './plugin/sdk/node_modules/ws/wrapper.mjs';

test('the real Ulanzi SDK forwards add and clear to multiple listeners', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const api = new UlanziApi();
  const events = [];
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  api.onError(() => {});
  api.onAdd(message => events.push(['control-add', message.actionid]));
  api.onAdd(message => events.push(['monitor-add', message.actionid]));
  api.onClear(message => events.push(['control-clear', message.param[0].actionid]));
  api.onClear(message => { events.push(['monitor-clear', message.param[0].actionid]); finish(); });
  const pending = once(server, 'connection');
  const connected = once(api, 'connected');
  const savedArgs = process.argv.slice();
  process.argv.splice(2);
  try {
    api.connect('com.ulanzi.ulanzistudio.chords', server.address().port, '127.0.0.1');
    process.argv.splice(0, process.argv.length, ...savedArgs);
    const [socket] = await pending;
    await connected;
    const actionid = '00000000-0000-4000-8000-000000000001';
    const uuid = 'com.ulanzi.ulanzistudio.chords.controlkey';
    socket.send(JSON.stringify({ cmd: 'add', uuid, key: '0_0', actionid, param: { Control: 'key', Position: '0_0' } }));
    socket.send(JSON.stringify({ cmd: 'clear', param: [{ uuid, key: '0_0', actionid }] }));
    let timer;
    try { await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('SDK events timed out')), 2000); })]); }
    finally { clearTimeout(timer); }
    assert.deepEqual(events, [
      ['control-add', actionid], ['monitor-add', actionid],
      ['control-clear', actionid], ['monitor-clear', actionid],
    ]);
  } finally {
    process.argv.splice(0, process.argv.length, ...savedArgs);
    api.websocket?.close();
    await new Promise(resolve => server.close(resolve));
  }
});

