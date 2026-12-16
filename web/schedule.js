'use strict';

function createScheduleControls() {
  let joinedGroups = [], groupsLoadedAt = 0, groupsLoading = null;

  async function loadJoinedGroups(force = false) {
    if (groupsLoading) return groupsLoading;
    if (!force && Date.now() - groupsLoadedAt < 30_000) return false;
    const task = (async () => {
      const loaded = new Map();
      let cursor = '';
      for (let page = 0; page < 20; page++) {
        const query = new URLSearchParams({ kind: 'chats' });
        if (cursor) query.set('cursor', cursor);
        const result = await request(`directory?${query}`);
        for (const item of result.items || []) {
          if (item.kind === 'chat' && /^oc_[A-Za-z0-9_-]{1,100}$/.test(item.id))
            loaded.set(item.id, item.name || item.id);
        }
        const next = result.next || '';
        if (!next || next === cursor) break;
        cursor = next;
      }
      joinedGroups = [...loaded].map(([id, name]) => ({ id, name }));
      groupsLoadedAt = Date.now();
      return true;
    })();
    groupsLoading = task.catch(() => false).finally(() => { groupsLoading = null; });
    return groupsLoading;
  }

  function chatOptions(select, current, includeGroups) {
    const choices = new Map();
    if (includeGroups) {
      for (const { chat, name } of snapshot?.groupSessions || []) choices.set(chat, `${name || chat} · 群聊`);
      for (const { id, name } of snapshot?.groupPolicy.chats || []) {
        if (!choices.has(id)) choices.set(id, `${name} · 群聊`);
      }
      for (const { id, name } of joinedGroups) {
        if (!choices.has(id)) choices.set(id, `${name} · 群聊`);
      }
    } else {
      el('auditChatHint').textContent = snapshot?.sessions.length
        ? '只列出已建立单聊的会话；报告使用机器人发送，不经过模型。'
        : '还没有已建立单聊的会话；可以先启用巡检并仅保存报告。';
    }
    const labels = new Map(snapshot?.users.map((user) => [user.id, user.label]));
    for (const { chat, user } of snapshot?.sessions || []) {
      if (!choices.has(chat)) choices.set(chat, `${labels.get(user) || user} · 单聊`);
    }
    if (current && !choices.has(current)) choices.set(current, `已配置会话 · ${current}`);
    options(select, [...choices], '仅保存报告，不发送');
    select.value = current;
    select.disabled = false;
  }

  function panel(name, title, run, stop) {
    const report = name === 'report';
    const form = el(`${name}Form`), fields = form.querySelector('fieldset');
    const enabled = el(`${name}Enabled`), time = el(`${name}Time`), chat = el(`${name}Chat`);
    const status = el(`${name}Status`);
    const states = { ok: report ? '已生成' : '正常', attention: '需关注', failed: '失败', stopped: '已停止' };
    let task, dirty = false, revision = 0;

    function display() {
      if (!task || dirty) return;
      chatOptions(chat, task.chat, report);
      const last = task.lastRun
        ? `上次执行 ${stamp.format(new Date(task.lastRun))} · ${states[task.lastStatus] || task.lastStatus}`
        : '尚未执行';
      const scheduler = task.heartbeat && Date.now() - task.heartbeat < 180000 ? '调度器在线' : '调度器未连接';
      const target = task.chat ? `推送到 ${chat.selectedOptions[0].textContent}` : '仅保存报告';
      const window = report ? `${task.org || '未配置机构'} · 触发前 ${(task.days ?? 1) * 24} 小时 · ` : '';
      status.textContent = `${task.enabled ? '已启用' : '已停止'} · 每天 ${task.time} · ${window}${target} · ${scheduler} · ${last}`;
      status.hidden = false;
      status.dataset.tone = task.lastStatus === 'failed' ? 'error' : task.lastStatus === 'ok' ? 'ok' : '';
    }

    function render(next) {
      task = next;
      enabled.checked = task.enabled;
      time.value = task.time;
      if (report) {
        el('reportOrg').value = task.org;
        el('reportDays').value = String(task.days ?? 1);
        el('downloadReport').disabled = !task.lastReport || task.lastStatus !== 'ok';
      }
      display();
    }

    async function load() {
      if (dirty || fields.disabled) return;
      const ticket = ++revision;
      try {
        const next = await request(name);
        if (ticket === revision && !dirty) render(next);
      } catch (error) {
        if (ticket === revision) notice(el('error'), `无法读取${title}：${failure(error)}`);
      }
    }

    async function change(action, data, message) {
      revision++;
      const next = await mutate(fields, name + action, action ? 'POST' : 'PUT', data, message);
      if (!next || (dirty && action === '/run')) return;
      dirty = false;
      render(next);
    }

    form.addEventListener('input', () => { dirty = true; });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const data = { enabled: enabled.checked, time: time.value, chat: chat.value };
      if (report) {
        data.org = el('reportOrg').value.trim();
        data.days = Number(el('reportDays').value || 1);
      }
      void change('', data, `${title}设置已保存。`);
    });
    run.addEventListener('click', () => {
      void change('/run', {}, report ? '已请求立即生成，调度器会在一分钟内开始。' : '已请求立即执行，宿主调度器会在一分钟内开始。');
    });
    stop.addEventListener('click', () => {
      if (confirm(`停止${title}？不会撤回已经生成的报告。`)) void change('/stop', {}, `已停止${title}。`);
    });
    if (report) el('downloadReport').addEventListener('click', () => {
      const match = /([A-Za-z0-9_-]+)-(\d{4}-\d{2}-\d{2})\.html$/.exec(task.lastReport);
      if (!match) return notice(el('error'), '无法识别最近的报表文件，请核对生成结果。');
      window.open(`/api/report/file?${new URLSearchParams({ org: match[1], date: match[2] })}`, '_blank');
    });
    return { load, display };
  }

  const audit = panel('audit', '每日巡检', el('runAudit'), el('stopAudit'));
  const report = panel('report', '每日数据报表', el('runReport'), el('stopReport'));
  async function load(forceGroups = false) {
    void audit.load();
    void report.load();
    if (await loadJoinedGroups(forceGroups)) {
      audit.display();
      report.display();
    }
  }
  setInterval(() => { if (currentPage === 'schedule' && !document.hidden) void load(); }, 10000);
  return { load, display() { audit.display(); report.display(); } };
}
