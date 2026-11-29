import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';

// The desktop app uses this route for local threads. It does not support arbitrary URLs.
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function codexChatUrl(id) {
  if (typeof id !== 'string' || !THREAD_ID.test(id)) throw new Error('Недопустимый идентификатор чата');
  return `codex://threads/${id.toLowerCase()}`;
}

function createSession(command, timeoutMs) {
  const child = spawn(command, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let sequence = 0;
  let closed = false;
  const fail = () => {
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Список чатов Codex недоступен'));
    }
    pending.clear();
  };
  child.on('error', fail);
  child.on('exit', fail);
  child.stdin.on('error', fail);
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error('Не удалось получить список чатов Codex'));
    else entry.resolve(message.result);
  });
  const send = message => {
    if (closed || child.stdin.destroyed) throw new Error('Список чатов Codex недоступен');
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  return {
    request(method, params) {
      if (closed) return Promise.reject(new Error('Список чатов Codex недоступен'));
      const id = sequence++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Превышено время ожидания списка чатов Codex'));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try { send({ id, method, params }); } catch (error) {
          pending.delete(id); clearTimeout(timer); reject(error);
        }
      });
    },
    notify(method) { send({ method, params: {} }); },
    close() {
      lines.close();
      fail();
      child.stdin.end();
      child.kill();
    },
  };
}

function normalizeThread(thread) {
  if (!thread || typeof thread.id !== 'string' || !THREAD_ID.test(thread.id)) return null;
  if (thread.ephemeral || typeof thread.cwd !== 'string' || !thread.cwd.startsWith('/')) return null;
  const title = typeof thread.name === 'string' && thread.name.trim() ? thread.name.trim() : 'Без названия';
  const cwd = path.normalize(thread.cwd);
  return { id: thread.id.toLowerCase(), title, project: path.basename(cwd) || cwd, cwd, projectRoot: null, projectId: null, projectKey: `cwd:${cwd}` };
}

const absolutePath = value => typeof value === 'string' && value.startsWith('/') && !value.includes('\0');
const projectlessKey = 'projectless';
const projectlessName = 'Codex';
const projectIcons = new Set(['folder', 'currency-dollar', 'book', 'graduation-cap', 'edit', 'writing', 'function', 'terminal', 'music', 'popcorn', 'customize', 'palette', 'stethoscope', 'health', 'lotus', 'suitcase', 'bar-chart', 'kettlebell', 'dumbbell', 'logs', 'scale', 'desk-globe', 'plane', 'globe', 'wrench', 'paw', 'flask', 'brain', 'heart', 'plant']);
const projectColors = new Set(['black', 'blue', 'green', 'orange', 'pink', 'purple', 'red', 'yellow']);
const emojiSequence = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3)+$/u;
function cleanProjectAppearance(icon, color, emoji) {
  const cleanEmoji = typeof emoji === 'string' && [...emoji].length <= 16 && emojiSequence.test(emoji) ? emoji : null;
  return {
    ...(projectIcons.has(icon) ? { projectIcon: icon } : {}),
    ...(projectColors.has(color) ? { projectColor: color } : {}),
    ...(cleanEmoji ? { projectEmoji: cleanEmoji } : {}),
  };
}
function projectAppearance(state, projectId) {
  const appearance = state?.['project-appearances']?.[projectId];
  return cleanProjectAppearance(appearance?.marker?.kind === 'icon' ? appearance.marker.icon : null, appearance?.color,
    appearance?.marker?.kind === 'emoji' ? appearance.marker.emoji : null);
}

// The desktop app persists explicit per-thread project assignments. Use them rather
// than guessing a repository from a worktree's directory name.
export function applyProjectMetadata(chats, state) {
  const projects = state?.['local-projects'];
  const assignments = state?.['thread-project-assignments'];
  const hints = state?.['thread-workspace-root-hints'];
  const markedProjectless = state?.['projectless-thread-ids'];
  const projectless = new Set(Array.isArray(markedProjectless) ? markedProjectless : []);
  return chats.map(chat => {
    const assignment = assignments?.[chat.id];
    if (!assignment && projectless.has(chat.id)) {
      return { ...chat, project: projectlessName, projectRoot: null, projectId: null, projectKey: projectlessKey };
    }
    const project = assignment?.projectKind === 'local' ? projects?.[assignment.projectId] : null;
    if (!project || !Array.isArray(project.rootPaths) || typeof project.name !== 'string' || !project.name.trim()) return chat;
    const roots = [...new Set(project.rootPaths.filter(absolutePath).map(root => path.normalize(root)))];
    if (!roots.length) return chat;
    const hint = hints?.[chat.id];
    let root = roots.length === 1 ? roots[0] : roots.find(value => value === hint);
    if (!root) {
      const matches = roots.filter(value => chat.cwd === value || chat.cwd.startsWith(`${value}/`));
      if (matches.length) root = matches.sort((a, b) => b.length - a.length)[0];
    }
    const name = project.name.trim();
    return { ...chat, project: roots.length > 1 && root ? `${name} / ${path.basename(root)}` : name,
      projectRoot: root ?? null, projectId: assignment.projectId, projectKey: `project:${assignment.projectId}:${root ?? 'ambiguous'}`,
      ...projectAppearance(state, assignment.projectId) };
  });
}

async function loadProjectMetadata(filename) {
  try {
    if ((await stat(filename)).size > 64 * 1024 * 1024) return null;
    return JSON.parse(await readFile(filename, 'utf8'));
  } catch { return null; }
}

// Codex stores unread turns per signed-in identity and per host. If the local
// identity/host is ambiguous, omit the badge instead of mixing accounts.
export function localUnreadThreadIds(state) {
  const readState = state?.['electron-thread-read-state-v1'];
  const identities = readState?.unreadByIdentity;
  if (readState?.version !== 1 || !identities || typeof identities !== 'object' || Array.isArray(identities)) return null;
  const accounts = Object.values(identities);
  if (accounts.length !== 1 || !accounts[0] || typeof accounts[0] !== 'object' || Array.isArray(accounts[0])) return null;
  const localHosts = Object.entries(accounts[0]).filter(([key]) => key.startsWith('local:'));
  if (localHosts.length !== 1 || !Array.isArray(localHosts[0][1])) return null;
  return new Set(localHosts[0][1].filter(id => typeof id === 'string' && THREAD_ID.test(id)).map(id => id.toLowerCase()));
}

// Only persisted local interactive Codex threads. This does not enumerate ChatGPT or remote-host chats.
export async function listLocalChats({ request, pageSize = 100, maxPages = 10 }) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new Error('Недопустимое ограничение списка чатов');
  const chats = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    const result = await request('thread/list', { cursor, limit: pageSize, sortKey: 'updated_at', sourceKinds: ['cli', 'vscode'], archived: false, useStateDbOnly: true });
    if (!result || !Array.isArray(result.data) || !(result.nextCursor == null || typeof result.nextCursor === 'string')) throw new Error('Получен некорректный список чатов');
    for (const thread of result.data) {
      const chat = normalizeThread(thread);
      if (chat && !seenIds.has(chat.id)) { seenIds.add(chat.id); chats.push(chat); }
    }
    cursor = result.nextCursor ?? null;
    if (cursor === null) return { chats, truncated: false };
    if (!cursor || seenCursors.has(cursor)) throw new Error('Ошибка страниц списка чатов');
    seenCursors.add(cursor);
  }
  return { chats, truncated: true };
}

export function createAppServerChatSource({ command = 'codex', timeoutMs = 8000, pageSize = 100, maxPages = 10, projectStatePath = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), '.codex-global-state.json') } = {}) {
  return async () => {
    const session = createSession(command, timeoutMs);
    try {
      await session.request('initialize', { clientInfo: { name: 'ulanzi_chat_picker', title: 'Ulanzi Chat Picker', version: '1.0.0' } });
      session.notify('initialized');
      const result = await listLocalChats({ request: session.request, pageSize, maxPages });
      const state = await loadProjectMetadata(projectStatePath);
      const unread = localUnreadThreadIds(state);
      const projects = Object.entries(state?.['local-projects'] ?? {}).flatMap(([id, project]) => {
        if (project?.id !== id || typeof project.name !== 'string' || !project.name.trim() || !Array.isArray(project.rootPaths)) return [];
        const roots = [...new Set(project.rootPaths.filter(absolutePath).map(root => path.normalize(root)))];
        return roots.map(cwd => ({
          project: roots.length > 1 ? `${project.name.trim()} / ${path.basename(cwd)}` : project.name.trim(),
          cwd, projectId: id, projectKey: `project:${id}:${cwd}`, ...projectAppearance(state, id),
        }));
      });
      return { ...result, chats: applyProjectMetadata(result.chats, state).map(chat => ({ ...chat, isUnread: unread?.has(chat.id) === true })), projects };
    } finally { session.close(); }
  };
}

export function createChatPicker({ listChats, openChat, newChat, newStandaloneChat = null, cacheMs = 30000, now = Date.now }) {
  if (typeof listChats !== 'function' || typeof openChat !== 'function' || typeof newChat !== 'function') throw new TypeError('Необходимы listChats, openChat и newChat');
  if (newStandaloneChat !== null && typeof newStandaloneChat !== 'function') throw new TypeError('Недопустимый обработчик отдельного чата');
  if (!Number.isFinite(cacheMs) || cacheMs < 0 || typeof now !== 'function') throw new TypeError('Недопустимое время обновления списка');
  let chats = [];
  let projects = [];
  let selectedId = null;
  const pageSize = 5;
  let recentLimit = pageSize;
  let truncated = false;
  let loaded = false;
  let lastAttempt = -Infinity;
  let pendingRefresh = null;
  const expanded = new Map();
  const collapsed = new Set();
  const groupId = key => `group:${key}`;
  const recentId = id => `recent:${id}`;
  const buildRows = () => {
    const groups = new Map();
    // `chats` arrives in descending update order, so first appearance of a
    // project determines its place. Projectless chats use the same rule.
    for (const chat of chats) {
      if (!groups.has(chat.projectKey)) groups.set(chat.projectKey, { project: chat.project, cwd: chat.projectRoot, projectId: chat.projectId, projectIcon: chat.projectIcon, projectColor: chat.projectColor, projectEmoji: chat.projectEmoji, chats: [] });
      groups.get(chat.projectKey).chats.push(chat);
    }
    for (const project of projects) {
      if (!groups.has(project.projectKey)) groups.set(project.projectKey, { ...project, chats: [] });
    }
    const rows = newStandaloneChat ? [{ kind: 'new-standalone-chat', id: 'new:standalone', title: 'Новая задача', project: '', projectKey: '' }] : [];
    // The source is already ordered by update time and deduplicated in refresh.
    // Give each shortcut its own row ID while retaining the real chat ID for open.
    rows.push(...chats.slice(0, recentLimit).map(chat => ({ ...chat, kind: 'chat', id: recentId(chat.id), chatId: chat.id, recent: true })));
    if (chats.length > recentLimit) rows.push({ kind: 'show-more', id: 'more:recent', title: 'Показать ещё', project: '', projectKey: '', recent: true });
    for (const [key, group] of groups) {
      rows.push({ kind: 'project', id: groupId(key), title: group.project, project: group.project, projectKey: key, projectId: group.projectId ?? null, collapsed: collapsed.has(key), ...cleanProjectAppearance(group.projectIcon, group.projectColor, group.projectEmoji) });
      if (collapsed.has(key)) continue;
      const limit = expanded.get(key) ?? pageSize;
      rows.push(...group.chats.slice(0, limit).map(chat => ({ kind: 'chat', ...chat })));
      if (group.chats.length > limit) rows.push({ kind: 'show-more', id: `more:${key}`, title: 'Показать ещё', project: group.project, projectKey: key, projectId: group.projectId });
      if (absolutePath(group.cwd) && group.projectId) rows.push({ kind: 'new-chat', id: `new:${key}`, title: 'Новый чат', project: group.project, projectKey: key, projectId: group.projectId, cwd: group.cwd });
    }
    return rows;
  };
  const state = () => {
    const rows = buildRows();
    return { selected: rows.find(row => row.id === selectedId) ?? null, rows, count: chats.length, truncated };
  };
  const refresh = () => {
    if (pendingRefresh) return pendingRefresh;
    lastAttempt = now();
    pendingRefresh = (async () => {
      const result = await listChats();
      if (!result || !Array.isArray(result.chats)) throw new Error('Получен некорректный список чатов');
      const next = result.chats.map(normalizeThreadFromSource).filter(Boolean);
      const unique = new Set();
      chats = next.filter(chat => !unique.has(chat.id) && unique.add(chat.id));
      projects = Array.isArray(result.projects) ? result.projects : [];
      truncated = result.truncated === true;
      // If an already selected chat moved deeper into its group, keep it visible.
      const selectedRecent = typeof selectedId === 'string' && selectedId.startsWith('recent:');
      const selectedChatId = selectedRecent ? selectedId.slice('recent:'.length) : selectedId;
      const selectedChat = chats.find(chat => chat.id === selectedChatId);
      // A recent shortcut remains selectable even if its project is collapsed.
      const stillRecent = selectedRecent && chats.slice(0, recentLimit).some(chat => chat.id === selectedChatId);
      if (selectedChat && !stillRecent) {
        if (collapsed.has(selectedChat.projectKey)) selectedId = groupId(selectedChat.projectKey);
        else {
          if (selectedRecent) selectedId = selectedChat.id;
          const group = chats.filter(chat => chat.projectKey === selectedChat.projectKey);
          const position = group.findIndex(chat => chat.id === selectedId);
          if (position >= (expanded.get(selectedChat.projectKey) ?? pageSize)) expanded.set(selectedChat.projectKey, position + 1);
        }
      }
      const rows = buildRows();
      if (!rows.some(row => row.id === selectedId)) selectedId = rows[0]?.id ?? null;
      loaded = true;
      return state();
    })().finally(() => { pendingRefresh = null; });
    return pendingRefresh;
  };
  return {
    refresh,
    async show() {
      // A refresh started while navigating may predate this opening.
      if (pendingRefresh) await pendingRefresh.catch(() => {});
      try { await refresh(); } catch (error) { if (!loaded) throw error; }
      return state();
    },
    async move(delta) {
      if (!Number.isSafeInteger(delta)) throw new TypeError('Ожидалось целое число шагов');
      if (!loaded) await refresh();
      else if (now() - lastAttempt >= cacheMs) void refresh().catch(() => {});
      const rows = buildRows();
      if (rows.length) {
        const current = Math.max(0, rows.findIndex(row => row.id === selectedId));
        const index = Math.max(0, Math.min(rows.length - 1, current + delta));
        selectedId = rows[index].id;
      }
      return state();
    },
    async open(context, expectedId) {
      const selected = state().selected;
      if (!selected) throw new Error('Чат не выбран');
      if (expectedId && selected.id !== expectedId) throw new Error('Список обновился. Поверните регулятор, чтобы выбрать чат.');
      if (selected.kind === 'chat') {
        const chatId = selected.chatId ?? selected.id;
        codexChatUrl(chatId);
        await openChat(chatId, context);
      } else if (selected.kind === 'new-chat') {
        await newChat(selected.cwd, context, selected.projectId);
      } else if (selected.kind === 'new-standalone-chat') {
        await newStandaloneChat(context);
      } else if (selected.kind === 'project') {
        if (collapsed.has(selected.projectKey)) collapsed.delete(selected.projectKey);
        else collapsed.add(selected.projectKey);
      } else if (selected.kind === 'show-more') {
        if (selected.recent) {
          selectedId = recentId(chats[recentLimit].id);
          recentLimit += pageSize;
        } else {
          const previousLimit = expanded.get(selected.projectKey) ?? pageSize;
          expanded.set(selected.projectKey, previousLimit + pageSize);
          const group = chats.filter(chat => chat.projectKey === selected.projectKey);
          selectedId = group[previousLimit]?.id ?? selectedId;
        }
      }
      return { kind: selected.kind, selected, state: state() };
    },
    getState: state,
  };
}

function normalizeThreadFromSource(chat) {
  if (!chat || typeof chat.id !== 'string' || !THREAD_ID.test(chat.id) || typeof chat.title !== 'string' || typeof chat.project !== 'string' || !absolutePath(chat.cwd)) return null;
  const cwd = path.normalize(chat.cwd);
  const projectRoot = absolutePath(chat.projectRoot) ? path.normalize(chat.projectRoot) : null;
  return { id: chat.id.toLowerCase(), title: chat.title, project: chat.project,
    cwd, projectRoot, projectId: typeof chat.projectId === 'string' && chat.projectId ? chat.projectId : null,
    projectKey: typeof chat.projectKey === 'string' && chat.projectKey ? chat.projectKey : `cwd:${cwd}`,
    isUnread: chat.isUnread === true,
    ...cleanProjectAppearance(chat.projectIcon, chat.projectColor, chat.projectEmoji) };
}
