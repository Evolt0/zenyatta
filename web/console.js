const el = (id) => document.getElementById(id);
const modes = { running: '运行中', stopped: '已停止', stopping: '停止中' };
const kinds = { user: '用户消息', generating: '生成中', sent: '已发送', failed: '发送失败', gap: '记录缺口' };
const stamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const userForm = el('userForm'),
  projectForm = el('projectForm');
const watchUser = el('watchUser'),
  watchChat = el('watchChat');
let snapshot,
  source,
  version = 0,
  selection = '',
  signatures = {},
  pollPending = false;
const pages = { overview: '工作台', people: '单聊名单', projects: '项目授权', monitor: '实时会话', schedule: '定时任务', agents: '实机代理', settings: '系统设置' };
let onSettingsRuntime;
let currentPage = 'overview';
function route() {
  const requested = location.hash.slice(1);
  currentPage = Object.hasOwn(pages, requested) ? requested : 'overview';
  for (const panel of document.querySelectorAll('.page')) panel.hidden = panel.id !== currentPage;
  for (const link of document.querySelectorAll('.nav-list a')) {
    if (link.hash === `#${currentPage}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  el('pageName').textContent = pages[currentPage];
  document.title = `${pages[currentPage]} · Zenyatta`;
  if (currentPage !== 'monitor') clearStream();
  else if (snapshot) ensureConversation();
  if (currentPage === 'schedule') void schedule.load(true);
  if (currentPage === 'agents') hostAgent.load();
  window.scrollTo(0, 0);
}
function emptyState(page, title, detail) {
  const box = node('div', undefined, 'empty-state'),
    mark = node('span', undefined, 'empty-mark');
  mark.setAttribute('aria-hidden', 'true');
  mark.append(document.querySelector(`.nav-list a[href="#${page}"] svg`).cloneNode(true));
  box.append(mark, node('strong', title), node('p', detail));
  return box;
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}
function notice(element, message) {
  element.textContent = message;
  element.hidden = !message;
}
async function request(path, method = 'GET', data, signal) {
  const response = await fetch(`/api/${path}`, {
    method,
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(data === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  if (response.status === 401) {
    clearStream();
    location.replace('/');
    throw new Error('登录已失效。');
  }
  const result = await response.json();
  if (!response.ok) {
    const id = response.headers.get('X-Request-Id');
    const reference = id && /^[0-9a-f-]{36}$/i.test(id) ? `（请求号：${id}）` : '';
    throw new Error((result.error || `请求失败（${response.status}）`) + reference);
  }
  return result;
}
function button(label, fn, className = 'quiet') {
  const control = node('button', label, className);
  control.type = 'button';
  control.addEventListener('click', () => fn(control));
  return control;
}
function row(name, details, actions) {
  const item = node('div', undefined, 'row');
  const description = node('div', undefined, 'row-main');
  description.append(node('strong', name), ...details.map((detail) => node('small', detail)));
  const tools = node('div', undefined, 'row-actions');
  tools.append(...actions);
  item.append(description, tools);
  return item;
}
function sessionKey(session) {
  return JSON.stringify([session.user ?? '', session.chat]);
}
function allSessions() {
  return [
    ...(snapshot?.groupSessions || []).map((g) => ({ user: '', chat: g.chat, time: g.time, name: g.name })),
    ...(snapshot?.sessions || []),
  ].sort((a, b) => b.time - a.time);
}
function sessionLabel(session) {
  if (session.user === '') return `${session.name || session.chat} · 群聊`;
  return snapshot?.users.find((user) => user.id === session.user)?.label || session.user;
}
function setConversationHeader(session) {
  el('conversationTitle').textContent = sessionLabel(session);
  el('conversationMeta').textContent = `${session.chat} · 最近 ${stamp.format(session.time)}`;
  el('stopSession').hidden = false;
  el('stopSession').disabled = false;
}
function renderSessions() {
  const list = el('conversationList');
  const sessions = allSessions();
  list.replaceChildren(
    ...sessions.map((session) => {
      const item = button(undefined, () => selectSession(session), 'conversation-item');
      item.append(node('strong', sessionLabel(session)), node('small', stamp.format(session.time)));
      if (sessionKey(session) === selection) item.setAttribute('aria-current', 'page');
      return item;
    }),
  );
  el('conversationEmpty').hidden = sessions.length > 0;
  if (!sessions.length) el('conversationEmpty').textContent = '还没有可查看的会话。';
}
function selectSession(session) {
  setConversationHeader(session);
  observe(session);
}
function ensureConversation() {
  if (!snapshot) return;
  const sessions = allSessions();
  if (!sessions.length) {
    clearStream();
    return;
  }
  if (!sessions.some((session) => sessionKey(session) === selection)) {
    selectSession(sessions[0]);
  } else {
    renderSessions();
  }
}
function clearStream() {
  source?.close();
  source = null;
  selection = '';
  el('timeline').replaceChildren();
  el('streamStatus').textContent = '未连接';
  el('retry').hidden = true;
  el('streamNote').textContent = '请选择左侧的会话。';
  el('conversationTitle').textContent = '选择会话';
  el('conversationMeta').textContent = '';
  el('stopSession').hidden = true;
  renderSessions();
}
function observe(session, force = false) {
  if (currentPage !== 'monitor' || !session) return;
  const { user, chat } = session;
  const key = sessionKey(session);
  if (!force && selection === key) return;
  clearStream();
  if (!key) return;
  selection = key;
  const current = allSessions().find((session) => sessionKey(session) === key);
  if (current) setConversationHeader(current);
  renderSessions();
  el('streamStatus').textContent = '连接中';
  el('streamNote').textContent = '正在读取历史记录…';
  const marker = { user, chat };
  let cursor = 0;
  const seenSeq = new Set();
  function appendEvent(e) {
    if ((marker.user !== '' && e.user !== marker.user) || e.chat !== marker.chat || !Object.hasOwn(kinds, e.kind)) return;
    if (e.seq && seenSeq.has(e.seq)) return;
    if (e.seq) { seenSeq.add(e.seq); cursor = Math.max(cursor, e.seq); }
    const item = node('li');
    item.dataset.kind = e.kind;
    const time = node('time', stamp.format(e.time));
    time.dateTime = new Date(e.time).toISOString();
    item.append(
      node('strong', kinds[e.kind]),
      time,
      node('p', e.text || (e.kind === 'gap' ? '部分事件已过期，无法补齐。' : '')),
    );
    const timeline = el('timeline');
    const atEnd = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 24;
    timeline.append(item);
    if (timeline.childElementCount > 400) timeline.firstElementChild.remove();
    if (atEnd) timeline.scrollTop = timeline.scrollHeight;
  }
  void (async () => {
    try {
      const page = await request(`history?${new URLSearchParams({ user, chat })}`);
      if (selection !== key) return;
      for (const e of page.events || []) appendEvent(e);
      el('streamNote').textContent = '已加载最近历史；新消息实时追加。';
    } catch {
      if (selection !== key) return;
      el('streamNote').textContent = '历史读取失败，仅显示实时消息。';
    }
    if (selection !== key) return;
    // Start the live stream at the feed's current tail (µs seq); history already covers older events.
    cursor = Math.max(cursor, snapshot?.feedSeq ?? 0);
    const stream = new EventSource(`/api/events?${new URLSearchParams({ user, chat, after: String(cursor) })}`);
    source = stream;
    stream.onopen = () => {
      if (source !== stream) return;
      el('streamStatus').textContent = '实时连接';
      el('retry').hidden = true;
    };
    stream.onmessage = (event) => {
      if (source !== stream) return;
      appendEvent(JSON.parse(event.data));
    };
    stream.onerror = () => {
      if (source !== stream) return;
      const closed = stream.readyState === EventSource.CLOSED;
      el('streamStatus').textContent = closed ? '连接已关闭' : '连接中断';
      el('streamNote').textContent = closed
        ? '请检查会话权限和登录状态，再重新连接。'
        : '正在尝试从上次事件继续；无法补齐的记录会标为缺口。';
      el('retry').hidden = !closed;
    };
  })();
}
function options(select, rows, placeholder) {
  const previous = select.value;
  select.replaceChildren(
    new Option(placeholder, ''),
    ...rows.map(([value, label]) => new Option(label, value)),
  );
  if (rows.some(([value]) => value === previous)) select.value = previous;
  select.disabled = rows.length === 0;
}
function renderChats() {
  const sessions = snapshot.sessions.filter((s) => s.user === watchUser.value);
  options(
    watchChat,
    sessions.map((s) => [s.chat, `${s.chat} · ${stamp.format(s.time)}`]),
    '选择单聊',
  );
}
watchUser.addEventListener('change', () => {
  clearStream();
  watchChat.value = '';
  renderChats();
});
watchChat.addEventListener('change', () => {
  const session = snapshot?.sessions.find((s) => s.user === watchUser.value && s.chat === watchChat.value);
  if (session) selectSession(session);
});
el('retry').addEventListener('click', () => {
  const session = allSessions().find((s) => sessionKey(s) === selection);
  if (session) observe(session, true);
});
el('stopSession').addEventListener('click', async (event) => {
  const control = event.currentTarget;
  const session = allSessions().find((s) => sessionKey(s) === selection);
  if (!session) return;
  if (!confirm(`停止「${sessionLabel(session)}」中正在运行和排队的机器人回复？已发送的消息不受影响。`)) return;
  control.disabled = true;
  try {
    const result = await request('stop-session', 'POST', { user: session.user, chat: session.chat });
    notice(el('message'), result.stopped ? `已停止 ${result.stopped} 个任务。` : '该会话当前没有运行中或排队中的任务。');
  } catch (e) {
    notice(el('error'), failure(e));
  } finally {
    control.disabled = false;
  }
});
function updateSection(section, data) {
  const signature = JSON.stringify(data);
  if (signatures[section] === signature) return false;
  signatures[section] = signature;
  return true;
}
function display(state) {
  snapshot = state;
  el('mode').textContent = modes[state.mode];
  el('mode').dataset.mode = state.mode;
  el('active').textContent = state.active;
  el('connector').textContent = state.connector;
  el('model').textContent = state.model;
  el('updated').textContent = new Date().toLocaleTimeString('zh-CN');
  el('stop').disabled = state.mode !== 'running';
  el('resume').hidden = state.mode !== 'stopped';
  onSettingsRuntime?.(state);
  access.display(state);
  if (currentPage === 'schedule' && updateSection('schedule', [state.sessions, state.groupSessions, state.groupPolicy, state.users]))
    schedule.display();
  if (currentPage === 'agents' && updateSection('agents', state.users)) hostAgent.display();
  if (updateSection('users', state.users)) {
    el('userCount').textContent = state.users.filter((u) => u.enabled).length;
    el('users').replaceChildren(
      ...state.users.map((u) =>
        row(
          u.label,
          [u.id, u.enabled ? '单聊已启用' : '单聊已停用'],
          [
            button('编辑', () => access.editUser(u)),
            button(
              '移除',
              (control) => {
                if (confirm(`移除用户「${u.label}」并立即撤销其权限？`))
                  mutate(control, 'users', 'DELETE', { id: u.id }, '用户已移除。');
              },
              'quiet remove',
            ),
          ],
        ),
      ),
    );
    if (!state.users.length)
      el('users').replaceChildren(
        emptyState('people', '名单为空，尚无人获准单聊。', '使用“添加用户”从飞书群或获准通讯录选择一位成员，再确认准入。'),
      );
  }
  if (updateSection('folders', [state.candidates, state.blockedMounts])) {
    el('folders').replaceChildren(...state.candidates.map((f) => node('li', `/projects/${f}`)));
    if (!state.candidates.length) el('folders').append(node('li', '当前没有可授权的只读目录，请完成第 1 步。'));
    el('blockedBox').hidden = !state.blockedMounts.length;
    el('blockedMounts').replaceChildren(...state.blockedMounts.map((f) => node('li', f)));
  }
  if (updateSection('projects', [state.projects, state.candidates])) {
    el('projectCount').textContent = state.projects.filter((p) => p.enabled).length;
    el('projectList').replaceChildren(
      ...state.projects.map((p) =>
        row(
          p.label,
          [
            `/projects/${p.folder}${state.candidates.includes(p.folder) ? '' : ' · 挂载不可用，当前不可授权'}`,
            `${p.enabled ? '已启用' : '已停用'} · ${p.external ? '允许外部模型处理' : '禁止外部模型处理'}`,
            p.enabled ? '所有单聊用户和获准群聊均可只读查询' : '停用期间任何会话都不可查询',
          ],
          [
            state.candidates.includes(p.folder) ? button('编辑', () => editProject(p)) : button('查看修复步骤', showMountGuide),
            button(
              '移除',
              (control) => {
                if (confirm(`移除「${p.label}」的配置？这将撤销该项目的访问权限，不删除宿主机目录。`))
                  mutate(control, 'projects', 'DELETE', { folder: p.folder }, '项目配置已移除。');
              },
              'quiet remove',
            ),
          ],
        ),
      ),
    );
    if (!state.projects.length) {
      const empty = emptyState('projects', '尚未配置项目', '第 1 步：在宿主机只读挂载单个项目。第 2 步：在这里选择该目录并启用。');
      empty.append(button('查看挂载与授权步骤', showMountGuide));
      el('projectList').replaceChildren(empty);
    }
  }
  if (updateSection('sessions', [state.sessions, state.groupSessions, state.users])) {
    el('sessionCount').textContent = state.sessions.length + state.groupSessions.length;
    const labels = new Map(state.users.map((u) => [u.id, u.label]));
    const recent = el('recentSessions');
    const combined = [
      ...state.groupSessions.map((g) => ({ user: '', chat: g.chat, time: g.time, name: g.name })),
      ...state.sessions,
    ].sort((a, b) => b.time - a.time);
    recent.replaceChildren(
      ...combined.slice(0, 3).map((s) => {
        const open = button(
          s.user === '' ? `${s.name || s.chat} · 群聊` : labels.get(s.user) || s.user,
          () => {
            location.hash = 'monitor';
            selectSession(s);
          },
          'recent-item',
        );
        open.append(node('small', stamp.format(s.time)));
        return open;
      }),
    );
    if (!combined.length)
      recent.append(emptyState('monitor', '还没有可查看的会话', '已启用的用户发来私聊，或群里 @ 机器人后，会话会出现在这里。'));
    const visible = new Set(state.sessions.map((s) => s.user));
    options(
      watchUser,
      state.users.filter((u) => u.enabled && visible.has(u.id)).map((u) => [u.id, `${u.label} · ${u.id}`]),
      '选择有会话的用户',
    );
    renderChats();
    renderSessions();
    if (currentPage === 'monitor') ensureConversation();
  }
}
async function refresh() {
  const ticket = ++version;
  try {
    const state = await request('snapshot');
    if (ticket === version) display(state);
    return true;
  } catch {
    if (ticket === version) {
      onSettingsRuntime?.(null);
      el('updated').textContent = '获取失败，当前显示可能已过时';
    }
    return false;
  }
}
async function poll() {
  if (pollPending || document.hidden) return;
  pollPending = true;
  try {
    await refresh();
  } finally {
    pollPending = false;
  }
}
function failure(e) {
  return e instanceof TypeError ? '无法连接本机服务，请刷新核对状态。' : e.message || '操作失败。';
}
async function mutate(control, path, method, data, message, dialog) {
  const errorBox = dialog ? dialog.querySelector('.error') : el('error');
  control.disabled = true;
  notice(errorBox, '');
  notice(el('message'), '');
  try {
    const result = await request(path, method, data);
    dialog?.close();
    notice(el('message'), message);
    if (!await refresh()) notice(el('error'), '变更已提交，但状态刷新失败，请重新载入核对。');
    return result;
  } catch (e) {
    notice(errorBox, failure(e));
  } finally {
    control.disabled = control.id === 'stop' && snapshot?.mode !== 'running';
  }
}
function showMountGuide() {
  const guide = el('mountGuide');
  guide.open = true;
  guide.querySelector('summary').focus();
  guide.scrollIntoView({ block: 'start' });
}
let projectBaseline;
function editProject(rule) {
  if (!snapshot) {
    notice(el('error'), '尚未读取挂载目录，请检查服务状态。');
    return;
  }
  const dialog = el('projectDialog');
  projectBaseline = JSON.stringify(rule);
  projectForm.reset();
  el('projectTitle').textContent = rule ? '编辑项目' : '添加项目';
  const folders = rule
    ? [rule.folder]
    : snapshot.candidates.filter((f) => !snapshot.projects.some((p) => p.folder === f));
  if (!rule && !folders.length) {
    notice(el('message'), snapshot.candidates.length ? '候选目录都已配置。请编辑已有项目，或按下方步骤挂载另一个项目。' : '请先在宿主机只读挂载一个项目，再返回这里授权。');
    showMountGuide();
    return;
  }
  const select = projectForm.elements.folder;
  select.replaceChildren(
    ...(rule ? [] : [new Option('选择已挂载且尚未配置的目录', '')]),
    ...folders.map((f) => new Option(f, f)),
  );
  select.disabled = !!rule;
  projectForm.elements.label.value = rule?.label ?? '';
  projectForm.elements.enabled.checked = rule?.enabled ?? false;
  projectForm.elements.external.checked = rule?.external ?? false;
  projectForm.querySelector('[type=submit]').disabled = false;
  notice(dialog.querySelector('.error'), '');
  dialog.showModal();
}
for (const dialog of document.querySelectorAll('dialog'))
  dialog.querySelector('.cancel').addEventListener('click', () => dialog.close());
el('addProject').addEventListener('click', () => editProject());
projectForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const { folder, label, enabled, external } = projectForm.elements;
  if (!snapshot.candidates.includes(folder.value)) {
    notice(el('projectDialog').querySelector('.error'), '该目录已不在只读候选中，未更改授权。请核对宿主机挂载。');
    return;
  }
  if (projectBaseline !== JSON.stringify(snapshot.projects.find((p) => p.folder === folder.value))) {
    notice(el('projectDialog').querySelector('.error'), '项目配置已被更改。请取消后重新核对，未覆盖其他授权。');
    return;
  }
  mutate(
    projectForm.querySelector('[type=submit]'),
    'projects',
    'PUT',
    {
      folder: folder.value,
      label: label.value.trim(),
      enabled: enabled.checked,
      external: external.checked,
    },
    '项目授权已更新。',
    el('projectDialog'),
  );
});
el('stop').addEventListener('click', () =>
  mutate(el('stop'), 'stop', 'POST', {}, '已请求全局急停。重启后仍会保持停止，直至手动恢复运行。'),
);
el('resume').addEventListener('click', () => {
  if (confirm('确认恢复助手？只接收新消息，不重跑积压消息或旧确认。'))
    mutate(el('resume'), 'resume', 'POST', { confirm: true }, '已请求恢复运行。');
});
el('logout').addEventListener('click', async () => {
  try {
    await request('logout', 'POST', {});
    clearStream();
    location.replace('/');
  } catch (e) {
    notice(el('error'), failure(e));
  }
});
window.addEventListener('pagehide', clearStream);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
document.addEventListener('visibilitychange', poll);
window.addEventListener('hashchange', route);
const access = createAccessControls();
const schedule = createScheduleControls();
const hostAgent = createHostAgentControls();
route();
poll();
setInterval(poll, 4000);
