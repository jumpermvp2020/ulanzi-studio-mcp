import test from 'node:test';
import assert from 'node:assert/strict';
import { IndicatorClient } from './plugin/indicator_client.js';

test('sends only supported compact Chrome states to the indicator', () => {
  const writes = [];
  const client = new IndicatorClient('unused');
  client.child = { stdin: { writable: true, write: value => writes.push(value) } };
  for (const state of ['chrome-tabs', 'chrome-page', 'chrome-adjust', 'unknown', 'hide']) client.set(state);
  assert.deepEqual(writes, ['chrome-tabs\n', 'chrome-page\n', 'chrome-adjust\n', 'hide\n']);
});

test('sends selectable project headers, collapse state and appearance to the list panel', () => {
  const writes = [];
  const client = new IndicatorClient('unused');
  client.child = { stdin: { writable: true, write: value => writes.push(value) } };
  const rows = [
    { kind: 'new-standalone-chat', id: 'new:standalone', title: 'Новая задача', project: '', projectKey: '' },
    { kind: 'project', id: 'group:p1', title: 'Вьетнам', project: 'Вьетнам', projectKey: 'p1', collapsed: true, projectColor: 'yellow', projectIcon: 'plane' },
    { kind: 'project', id: 'group:p2', title: 'Работа', project: 'Работа', projectKey: 'p2', collapsed: false, projectEmoji: '🌍' },
  ];
  client.chat({ selected: rows[1], rows });
  assert.equal(writes.length, 1);
  const data = JSON.parse(Buffer.from(writes[0].slice(5).trim(), 'base64').toString('utf8'));
  assert.equal(data.index, 1);
  assert.equal(data.rows[0].kind, 'new-standalone-chat');
  assert.deepEqual(data.rows[1], { title: 'Вьетнам', project: 'Вьетнам', group: 'p1', kind: 'project', collapsed: true, projectIcon: 'plane', projectColor: 'yellow' });
  assert.equal(data.rows[2].collapsed, false);
  assert.equal(data.rows[2].projectEmoji, '🌍');
  assert.equal(data.tick, false);
  client.chat({ selected: rows[2], rows }, { tick: true });
  const next = JSON.parse(Buffer.from(writes[1].slice(5).trim(), 'base64').toString('utf8'));
  assert.equal(next.tick, true);
});

test('profile notification carries only a validated application path or a default marker', () => {
  const writes = [];
  const client = new IndicatorClient('unused');
  client.child = { stdin: { writable: true, write: value => writes.push(value) } };
  client.profile({ appPath: '/Applications/Example.app', isDefault: false });
  client.profile({ appPath: '/discard/for/default', isDefault: true });
  client.profile({ appPath: 'relative.app', isDefault: false });
  client.profile({ appPath: '/invalid\0name', isDefault: false });
  client.profile({ appPath: '/Applications/Example.app', isDefault: 'true' });
  assert.equal(writes.length, 2);
  const decode = value => JSON.parse(Buffer.from(value.slice('profile:'.length).trim(), 'base64').toString('utf8'));
  assert.deepEqual(decode(writes[0]), { appPath: '/Applications/Example.app', isDefault: false });
  assert.deepEqual(decode(writes[1]), { isDefault: true });
});

test('passes unread markers only for chats with an explicit true status', () => {
  const writes = [];
  const client = new IndicatorClient('unused');
  client.child = { stdin: { writable: true, write: value => writes.push(value) } };
  const rows = [
    { id: 'recent:a', kind: 'chat', title: 'Recent', project: 'A', isUnread: true },
    { id: 'a', kind: 'chat', title: 'In project', project: 'A', isUnread: true },
    { id: 'b', kind: 'chat', title: 'Read', project: 'A', isUnread: false },
    { id: 'c', kind: 'chat', title: 'Unknown', project: 'A' },
    { id: 'project:a', kind: 'project', title: 'A', project: 'A', isUnread: true },
  ];
  client.chat({ selected: rows[0], rows });
  const data = JSON.parse(Buffer.from(writes[0].slice(5).trim(), 'base64').toString('utf8'));
  assert.deepEqual(data.rows.map(row => row.isUnread), [true, true, undefined, undefined, undefined]);
});
