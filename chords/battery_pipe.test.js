import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

async function waitFor(predicate, isExited) {
  const deadline = Date.now() + 2000;
  while (!predicate() && !isExited() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), 'Строка не была прочитана при открытом stdin');
}

test('поток заряда читает короткие и разделённые строки до EOF и отбрасывает длинные целиком', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ulanzi-battery-pipe-test-'));
  const binary = join(dir, 'battery-pipe-test');
  let child;
  try {
    const source = fileURLToPath(new URL('./plugin/battery_status.swift', import.meta.url));
    execFileSync('swiftc', ['-D', 'BATTERY_PIPE_TEST', source, '-o', binary], { timeout: 45000, stdio: 'pipe' });
    child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = [], stderr = [];
    let exited = false;
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); });
    });
    child.stderr.on('data', chunk => stderr.push(chunk));
    const output = createInterface({ input: child.stdout });
    output.on('line', line => lines.push(line));

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(exited, false, 'Чтение не должно завершаться на пока пустом pipe');
    child.stdin.write('short\n');
    await waitFor(() => lines.length >= 1, () => exited);
    assert.equal(lines[0], 'short');
    assert.equal(child.stdin.writable, true);

    child.stdin.write('split-');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(lines, ['short']);
    child.stdin.write('line\n');
    await waitFor(() => lines.length >= 2, () => exited);
    assert.equal(lines[1], 'split-line');

    child.stdin.write('a'.repeat(65_536) + '\n');
    await waitFor(() => lines.length >= 3, () => exited);
    assert.equal(lines[2], 'a'.repeat(65_536));
    child.stdin.write('b'.repeat(65_537) + 'tail\nnext\n');
    await waitFor(() => lines.length >= 4, () => exited);
    assert.equal(lines[3], 'next');
    assert.equal(lines.length, 4);
    assert.equal(child.stdin.writable, true);

    child.stdin.end();
    assert.deepEqual(await exit, { code: 0, signal: null });
    assert.equal(Buffer.concat(stderr).length, 0);
    output.close();
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
