import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { WebSocketServer } from './plugin/sdk/node_modules/ws/wrapper.mjs';

test('packaged plugin connects and accepts registration without touching profiles', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'ulanzi-plugin-test-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const main = fileURLToPath(new URL('./plugin/main.js', import.meta.url));
  const child = spawn(process.execPath, [main, '127.0.0.1', String(server.address().port), 'en'], { env: { ...process.env, HOME: temp }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', data => { errors += data.toString(); });
  try {
    const [socket] = await Promise.race([once(server, 'connection'), new Promise((_, reject) => setTimeout(() => reject(new Error('plugin connection timeout')), 3000))]);
    const [first] = await once(socket, 'message');
    const hello = JSON.parse(first.toString());
    assert.equal(hello.cmd, 'connected');
    assert.equal(hello.uuid, 'com.ulanzi.ulanzistudio.chords');
    socket.send(JSON.stringify({ cmd: 'add', uuid: 'com.ulanzi.ulanzistudio.chords.controlkey', key: '0_1', actionid: 'test', param: { Control: 'key', Position: '0_1' } }));
    socket.send(JSON.stringify({ cmd: 'clear', param: [{ uuid: 'com.ulanzi.ulanzistudio.chords.controlkey', key: '0_1', actionid: 'test' }] }));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(child.exitCode, null, errors);
    socket.close();
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    await new Promise(resolve => server.close(resolve));
    await rm(temp, { recursive: true, force: true });
  }
});
