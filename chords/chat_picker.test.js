import test from 'node:test';
import assert from 'node:assert/strict';
import { applyProjectMetadata, codexChatUrl, createChatPicker, listLocalChats, localUnreadThreadIds } from './plugin/chat_picker.js';

const ids = Array.from({ length: 14 }, (_, i) => `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`);
const thread = (id, name, cwd) => ({ id, name, cwd, ephemeral: false });
const row = (id, title, cwd, project = 'Project') => ({ id, title, cwd, project, projectRoot: cwd, projectId: `test:${cwd}` });
const noNew = async () => {};
const projectRows = state => state.rows.filter(item => !item.recent);

test('unread turns use only an unambiguous local host and identity', () => {
  const state = hosts => ({ 'electron-thread-read-state-v1': { version: 1, unreadByIdentity: hosts } });
  const unread = localUnreadThreadIds(state({ account: { 'local:host': [ids[0].toUpperCase(), 'invalid'], 'durable:other': [ids[1]] } }));
  assert.deepEqual([...unread], [ids[0]]);
  assert.equal(localUnreadThreadIds(state({ account: { 'local:a': [ids[0]], 'local:b': [] } })), null);
  assert.equal(localUnreadThreadIds(state({ first: { 'local:a': [ids[0]] }, second: { 'local:b': [] } })), null);
  assert.equal(localUnreadThreadIds(state({ account: { 'durable:other': [ids[0]] } })), null);
  assert.equal(localUnreadThreadIds({ 'electron-thread-read-state-v1': { version: 2, unreadByIdentity: {} } }), null);
  assert.equal(localUnreadThreadIds(null), null);
});

test('unread marker appears in both chat rows and disappears on next opening', async () => {
  let unread = true;
  const picker = createChatPicker({ listChats: async () => ({ chats: [{ ...row(ids[0], 'A', '/projects/a'), isUnread: unread }] }), openChat: noNew, newChat: noNew, newStandaloneChat: noNew });
  let state = await picker.show();
  assert.deepEqual(state.rows.filter(item => item.kind === 'chat').map(item => item.isUnread), [true, true]);
  unread = false;
  state = await picker.show();
  assert.deepEqual(state.rows.filter(item => item.kind === 'chat').map(item => item.isUnread), [false, false]);
});
async function selectRow(picker, id) {
  const state = picker.getState();
  const current = state.rows.findIndex(item => item.id === state.selected?.id);
  const target = state.rows.findIndex(item => item.id === id);
  assert.notEqual(target, -1, `Missing row ${id}`);
  return picker.move(target - Math.max(0, current));
}

test('local history paginates, skips unsupported rows and keeps only unique stable IDs', async () => {
  const calls = [];
  const result = await listLocalChats({ pageSize: 3, maxPages: 2, request: async (method, params) => {
    calls.push({ method, ...params });
    return params.cursor === null
      ? { data: [thread(ids[0], 'Первый', '/Projects/A'), thread(ids[1], '', '/Projects/B'), thread('bad', 'Не чат', '/Projects/C')], nextCursor: 'next' }
      : { data: [thread(ids[0], 'Дубль', '/Projects/A'), thread(ids[2], 'Третий', '/Projects/C'), thread(ids[3], 'Remote', 'https://other')], nextCursor: null };
  }});
  assert.deepEqual(result.chats.map(({ id, title, project, cwd }) => ({ id, title, project, cwd })), [
    { id: ids[0], title: 'Первый', project: 'A', cwd: '/Projects/A' },
    { id: ids[1], title: 'Без названия', project: 'B', cwd: '/Projects/B' },
    { id: ids[2], title: 'Третий', project: 'C', cwd: '/Projects/C' },
  ]);
  assert.deepEqual(calls.map(x => x.cursor), [null, 'next']);
  assert.equal(calls[0].useStateDbOnly, true);
  assert.equal(calls[0].archived, false);
});

test('bounded pagination exposes incompleteness and detects cursor loops', async () => {
  assert.equal((await listLocalChats({ request: async () => ({ data: [], nextCursor: 'next' }), maxPages: 1 })).truncated, true);
  await assert.rejects(listLocalChats({ request: async () => ({ data: [], nextCursor: 'same' }), maxPages: 3 }), /страниц/);
});

test('worktree uses assigned project root; ambiguous multi-root project cannot create chat', async () => {
  const input = [row(ids[0], 'Worktree', '/tmp/worktree/xyz'), row(ids[1], 'Unknown root', '/tmp/worktree/abc')];
  const mapped = applyProjectMetadata(input, {
    'local-projects': { p: { name: 'Original', rootPaths: ['/projects/original'] }, m: { name: 'Multi', rootPaths: ['/projects/a', '/projects/b'] } },
    'thread-project-assignments': { [ids[0]]: { projectKind: 'local', projectId: 'p' }, [ids[1]]: { projectKind: 'local', projectId: 'm' } },
  });
  assert.equal(mapped[0].project, 'Original');
  assert.equal(mapped[0].projectRoot, '/projects/original');
  assert.equal(mapped[1].projectRoot, null);
  const picker = createChatPicker({ listChats: async () => ({ chats: mapped }), openChat: noNew, newChat: noNew });
  const state = await picker.refresh();
  assert.deepEqual(projectRows(state).map(x => x.kind), ['project', 'chat', 'new-chat', 'project', 'chat']);
  assert.equal(projectRows(state)[2].cwd, '/projects/original');
});

test('groups projects, reveals five at a time, opens chat or creates it in exact project cwd', async () => {
  const opened = [];
  const created = [];
  const chats = [
    ...ids.slice(0, 11).map((id, i) => row(id, `Chat ${i + 1}`, '/projects/a', 'A')),
    row(ids[11], 'Other', '/projects/b', 'B'),
  ];
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: async (id, ctx) => opened.push({ id, ctx }), newChat: async (cwd, ctx, projectId) => created.push({ cwd, ctx, projectId }) });
  let state = await picker.refresh();
  assert.deepEqual(projectRows(state).map(x => x.kind), ['project', 'chat', 'chat', 'chat', 'chat', 'chat', 'show-more', 'new-chat', 'project', 'chat', 'new-chat']);
  state = await selectRow(picker, 'more:cwd:/projects/a');
  assert.equal(state.selected.kind, 'show-more');
  const expanded = await picker.open();
  assert.equal(expanded.kind, 'show-more');
  assert.equal(expanded.state.selected.id, ids[5]);
  assert.equal(projectRows(expanded.state).filter(x => x.kind === 'chat').length, 11);
  await picker.open({ pid: 77 });
  assert.deepEqual(opened, [{ id: ids[5], ctx: { pid: 77 } }]);
  state = await picker.move(5);
  assert.equal(state.selected.kind, 'show-more');
  await picker.open();
  state = await picker.move(1);
  assert.equal(state.selected.kind, 'new-chat');
  await picker.open({ pid: 77 });
  assert.deepEqual(created, [{ cwd: '/projects/a', ctx: { pid: 77 }, projectId: 'test:/projects/a' }]);
  assert.equal(opened.length, 1);
});

test('selection survives reordering and becomes visible even past five chats', async () => {
  let chats = ids.slice(0, 7).map((id, i) => row(id, `Old ${i}`, '/projects/a'));
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: noNew, newChat: noNew });
  await picker.refresh();
  await selectRow(picker, ids[4]);
  chats = [chats[0], chats[1], chats[2], chats[3], chats[5], chats[6], { ...chats[4], title: 'Updated' }];
  const updated = await picker.refresh();
  assert.equal(updated.selected.id, ids[4]);
  assert.equal(updated.selected.title, 'Updated');
  assert.ok(updated.rows.some(x => x.id === ids[4]));
});

test('failed refresh preserves selection and invalid IDs cannot form URLs', async () => {
  let fail = false;
  const picker = createChatPicker({ listChats: async () => { if (fail) throw Error('offline'); return { chats: [row(ids[0], 'A', '/projects/a')] }; }, openChat: noNew, newChat: noNew });
  await picker.refresh(); await selectRow(picker, ids[0]); fail = true;
  await assert.rejects(picker.refresh(), /offline/);
  assert.equal(picker.getState().selected.id, ids[0]);
  assert.throws(() => codexChatUrl(`${ids[0]}?prompt=send`), /идентификатор/);
  assert.equal(codexChatUrl(ids[0]), `codex://threads/${ids[0]}`);
  const empty = createChatPicker({ listChats: async () => ({ chats: [] }), openChat: noNew, newChat: noNew });
  await empty.refresh();
  await assert.rejects(empty.open(), /не выбран/);
});

test('first movement loads once; later movements are cached while stale refresh runs', async () => {
  let calls = 0, time = 0, finish;
  const picker = createChatPicker({ now: () => time, cacheMs: 100, listChats: async () => {
    calls++;
    if (calls === 1) return { chats: [row(ids[0], 'A', '/projects/a'), row(ids[1], 'B', '/projects/a')] };
    return await new Promise(resolve => { finish = resolve; });
  }, openChat: noNew, newChat: noNew });
  await picker.refresh();
  assert.equal((await selectRow(picker, ids[1])).selected.id, ids[1]);
  assert.equal((await picker.move(-1)).selected.id, ids[0]);
  assert.equal(calls, 1);
  time = 101;
  assert.equal((await picker.move(1)).selected.id, ids[1]);
  assert.equal(calls, 2);
  assert.equal((await picker.move(-1)).selected.id, ids[0]);
  assert.equal(calls, 2);
  finish({ chats: [row(ids[1], 'B', '/projects/a'), row(ids[0], 'A2', '/projects/a')] });
  await picker.refresh();
  assert.equal(picker.getState().selected.title, 'A2');
});

test('opening after an in-flight refresh requests a snapshot newer than that refresh', async () => {
  let calls = 0, time = 0, finish;
  const oldChat = row(ids[0], 'Первый', '/projects/a');
  const newChat = row(ids[1], 'Новый', '/projects/a');
  const picker = createChatPicker({ now: () => time, cacheMs: 100, listChats: async () => {
    calls++;
    if (calls === 1) return { chats: [oldChat] };
    if (calls === 2) return await new Promise(resolve => { finish = resolve; });
    return { chats: [newChat, oldChat] };
  }, openChat: noNew, newChat: noNew });

  await picker.show();
  await selectRow(picker, ids[0]); // Select the existing chat below its project heading.
  time = 101;
  await picker.move(0); // Begins a refresh before the new chat exists.
  const opening = picker.show();
  assert.equal(calls, 2);
  finish({ chats: [oldChat] });
  const state = await opening;
  assert.equal(calls, 3);
  assert.deepEqual(projectRows(state).filter(item => item.kind === 'chat').map(item => item.id), [ids[1], ids[0]]);
  assert.equal(state.selected.id, ids[0]);
});


test('projects sharing cwd stay separate and creation passes exact project id', async () => {
  const assigned = applyProjectMetadata([row(ids[0], 'A', '/root'), row(ids[1], 'B', '/root')], {
    'local-projects': { first: { name: 'First', rootPaths: ['/root'] }, second: { name: 'Second', rootPaths: ['/root'] } },
    'thread-project-assignments': { [ids[0]]: { projectKind: 'local', projectId: 'first' }, [ids[1]]: { projectKind: 'local', projectId: 'second' } },
  });
  const calls = [];
  const picker = createChatPicker({ listChats: async () => ({ chats: assigned }), openChat: noNew, newChat: async (...args) => calls.push(args) });
  const state = await picker.refresh();
  assert.deepEqual(projectRows(state).map(x => x.kind), ['project', 'chat', 'new-chat', 'project', 'chat', 'new-chat']);
  await selectRow(picker, 'new:project:second:/root');
  await picker.open({ pid: 10 });
  assert.deepEqual(calls, [['/root', { pid: 10 }, 'second']]);
});

test('unknown local cwd does not offer a new project chat', async () => {
  const source = await listLocalChats({ request: async () => ({ data: [thread(ids[0], 'Local', '/some/unknown')], nextCursor: null }) });
  const picker = createChatPicker({ listChats: async () => source, openChat: noNew, newChat: noNew });
  assert.deepEqual(projectRows(await picker.refresh()).map(x => x.kind), ['project', 'chat']);
});

test('the first item creates a standalone task and groups explicitly projectless chats only', async () => {
  const chats = applyProjectMetadata([
    row(ids[0], 'One', '/Codex/2026-11-10/new-chat'),
    row(ids[1], 'Local project', '/Repos/new-chat'),
    row(ids[2], 'Two', '/Codex/2026-11-11/new-chat'),
  ], { 'projectless-thread-ids': [ids[0], ids[2]] });
  const standalone = [];
  const picker = createChatPicker({
    listChats: async () => ({ chats }),
    openChat: noNew,
    newChat: async () => assert.fail('standalone must not open a project chat'),
    newStandaloneChat: async context => standalone.push(context),
  });
  const state = await picker.refresh();
  assert.equal(state.selected.kind, 'new-standalone-chat');
  assert.equal(state.rows[0].project, '');
  const grouped = projectRows(state);
  assert.deepEqual(grouped.slice(1, 4).map(item => item.project), ['Codex', 'Codex', 'Codex']);
  assert.deepEqual(grouped.slice(2, 4).map(item => item.id), [ids[0], ids[2]]);
  assert.equal(grouped[5].id, ids[1]);
  assert.equal(grouped[5].project, 'Project');
  await picker.open({ pid: 42 }, state.selected.id);
  assert.deepEqual(standalone, [{ pid: 42 }]);
});

test('all groups follow chat recency, collapse independently and survive refresh', async () => {
  const first = row(ids[0], 'A recent', '/projects/a', 'A');
  const orphan = { ...row(ids[1], 'Personal', '/tmp/new'), project: 'Codex', projectKey: 'projectless', projectId: null, projectRoot: null };
  const third = row(ids[2], 'B', '/projects/b', 'B');
  let chats = [first, orphan, third];
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: noNew, newChat: noNew, newStandaloneChat: noNew });
  let state = await picker.refresh();
  assert.equal(state.rows[0].kind, 'new-standalone-chat');
  assert.deepEqual(state.rows.filter(row => row.kind === 'project').map(row => row.title), ['A', 'Codex', 'B']);
  state = await selectRow(picker, 'group:cwd:/projects/a');
  const aId = state.selected.id;
  state = (await picker.open({}, aId)).state;
  assert.equal(state.selected.collapsed, true);
  assert.equal(state.rows.some(row => row.id === ids[0] || row.id === `new:cwd:/projects/a`), false);
  chats = [orphan, first, third];
  state = await picker.refresh();
  assert.deepEqual(state.rows.filter(row => row.kind === 'project').map(row => row.title), ['Codex', 'A', 'B']);
  assert.equal(state.selected.id, aId);
  assert.equal(state.selected.collapsed, true);
  state = (await picker.open({}, aId)).state;
  assert.equal(state.selected.collapsed, false);
  assert.equal(state.rows.some(row => row.id === ids[0]), true);
  assert.equal(state.rows[0].kind, 'new-standalone-chat');
});

test('project appearance follows the assigned project and rejects unsupported values', async () => {
  const chats = applyProjectMetadata([row(ids[0], 'One', '/projects/a'), row(ids[1], 'Two', '/projects/b'), row(ids[2], 'Three', '/projects/c')], {
    'local-projects': { a: { name: 'A', rootPaths: ['/projects/a'] }, b: { name: 'B', rootPaths: ['/projects/b'] }, c: { name: 'C', rootPaths: ['/projects/c'] } },
    'thread-project-assignments': { [ids[0]]: { projectKind: 'local', projectId: 'a' }, [ids[1]]: { projectKind: 'local', projectId: 'b' }, [ids[2]]: { projectKind: 'local', projectId: 'c' } },
    'project-appearances': { a: { color: 'green', marker: { kind: 'icon', icon: 'heart' } }, b: { color: 'invalid', marker: { kind: 'icon', icon: 'unsafe' } }, c: { color: 'purple', marker: { kind: 'emoji', emoji: '🦊' } } },
  });
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: noNew, newChat: noNew });
  const rows = (await picker.refresh()).rows.filter(row => row.kind === 'project');
  assert.equal(rows[0].projectIcon, 'heart');
  assert.equal(rows[0].projectColor, 'green');
  assert.equal(rows[1].projectIcon, undefined);
  assert.equal(rows[1].projectColor, undefined);
  assert.equal(rows[2].projectEmoji, '🦊');
  assert.equal(rows[2].projectColor, 'purple');
});

test('a registered project without chats offers creation and an obsolete displayed row is refused', async () => {
  const project = { project: 'Empty project', cwd: '/Projects/Empty', projectId: 'empty', projectKey: 'project:empty:/Projects/Empty' };
  const opened = [];
  const picker = createChatPicker({
    listChats: async () => ({ chats: [], projects: [project] }),
    openChat: async () => assert.fail('no existing chats'),
    newChat: async (cwd, context, id) => opened.push([cwd, context.pid, id]),
  });
  const state = await picker.refresh();
  assert.equal(state.selected.kind, 'project');
  await assert.rejects(picker.open({ pid: 42 }, 'obsolete'), /Список обновился/);
  assert.deepEqual(opened, []);
  const next = await picker.move(1);
  assert.equal(next.selected.kind, 'new-chat');
  await picker.open({ pid: 42 }, next.selected.id);
  assert.deepEqual(opened, [['/Projects/Empty', 42, 'empty']]);
});

test('пять последних чатов идут сразу после новой задачи и открываются из обоих мест', async () => {
  const chats = [row(ids[0], 'Первый', '/a', 'A'), row(ids[1], 'Второй', '/b', 'B'),
    row(ids[0], 'Дубликат', '/a', 'A'), ...ids.slice(2, 7).map((id, i) => row(id, `Чат ${i + 3}`, '/a', 'A'))];
  const opened = [];
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: async (id, context) => opened.push([id, context.pid]),
    newChat: noNew, newStandaloneChat: noNew });
  const state = await picker.refresh();
  assert.equal(state.rows[0].id, 'new:standalone');
  assert.deepEqual(state.rows.slice(1, 6).map(item => item.id), ids.slice(0, 5).map(id => `recent:${id}`));
  assert.equal(state.rows[6].id, 'more:recent');
  assert.equal(state.rows[7].kind, 'project');
  assert.equal(new Set(state.rows.map(item => item.id)).size, state.rows.length);
  await selectRow(picker, `recent:${ids[0]}`);
  await picker.open({ pid: 10 }, `recent:${ids[0]}`);
  await selectRow(picker, ids[0]);
  await picker.open({ pid: 11 }, ids[0]);
  assert.deepEqual(opened, [[ids[0], 10], [ids[0], 11]]);
});

test('недавние раскрываются по пять до конца списка отдельно от проектов', async () => {
  const chats = ids.slice(0, 12).map(id => row(id, id, '/a', 'A'));
  const opened = [];
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: async id => opened.push(id),
    newChat: noNew, newStandaloneChat: noNew });
  const initial = await picker.refresh();
  await selectRow(picker, 'more:recent');
  const first = await picker.open({}, 'more:recent');
  assert.equal(first.state.selected.id, `recent:${ids[5]}`);
  assert.equal(first.state.rows.filter(item => item.kind === 'chat' && item.recent).length, 10);
  assert.deepEqual(projectRows(first.state), projectRows(initial));
  const refreshed = await picker.refresh();
  assert.equal(refreshed.selected.id, first.state.selected.id);
  await selectRow(picker, 'more:recent');
  const last = await picker.open({}, 'more:recent');
  assert.equal(last.state.selected.id, `recent:${ids[10]}`);
  assert.equal(last.state.rows.filter(item => item.kind === 'chat' && item.recent).length, 12);
  assert.equal(last.state.rows.some(item => item.id === 'more:recent'), false);
  assert.deepEqual(opened, []);
  await picker.open({}, last.state.selected.id);
  assert.deepEqual(opened, [ids[10]]);
});

test('выбранный последний чат сохраняется при перестановке и свёрнутом проекте', async () => {
  let chats = [row(ids[0], 'Один', '/a', 'A'), row(ids[1], 'Два', '/b', 'B')];
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: noNew, newChat: noNew, newStandaloneChat: noNew });
  await picker.refresh();
  await selectRow(picker, 'group:cwd:/a');
  await picker.open({}, 'group:cwd:/a');
  await selectRow(picker, `recent:${ids[0]}`);
  chats = [chats[1], { ...chats[0], title: 'Обновлённый' }];
  const state = await picker.refresh();
  assert.equal(state.selected.id, `recent:${ids[0]}`);
  assert.equal(state.selected.title, 'Обновлённый');
  assert.equal(state.rows.find(item => item.id === 'group:cwd:/a').collapsed, true);
});

test('если последний чат вышел из пятёрки, открытие по старой строке отклоняется', async () => {
  let chats = ids.slice(0, 6).map(id => row(id, id, '/a', 'A'));
  const opened = [];
  const picker = createChatPicker({ listChats: async () => ({ chats }), openChat: async id => opened.push(id), newChat: noNew, newStandaloneChat: noNew });
  await picker.refresh();
  await selectRow(picker, `recent:${ids[4]}`);
  chats = [chats[5], ...chats.slice(0, 5)];
  let state = await picker.refresh();
  assert.equal(state.selected.id, ids[4]);
  assert.ok(projectRows(state).some(item => item.id === ids[4]));
  await assert.rejects(picker.open({}, `recent:${ids[4]}`), /Список обновился/);
  assert.deepEqual(opened, []);
  await picker.open({}, ids[4]);
  assert.deepEqual(opened, [ids[4]]);
  await selectRow(picker, 'group:cwd:/a');
  await picker.open({}, 'group:cwd:/a');
  await selectRow(picker, `recent:${ids[3]}`);
  chats = [chats[0], chats[5], ...chats.slice(1, 5)];
  state = await picker.refresh();
  assert.equal(state.selected.id, 'group:cwd:/a');
  assert.equal(state.selected.collapsed, true);
  await assert.rejects(picker.open({}, `recent:${ids[3]}`), /Список обновился/);
});
