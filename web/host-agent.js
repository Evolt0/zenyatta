'use strict';

function createHostAgentControls() {
  const fields = el('hostAgentFields'), box = el('hostAgentUsers');
  const list = el('workJobList'), output = el('workLog');
  const states = { queued: '排队中', running: '执行中', succeeded: '已完成', failed: '失败', canceled: '已停止', timed_out: '已超时', unknown: '结果待核对' };
  let view, dirty = false, revision = 0, logRead = 0, jobsRead = 0;

  function display() {
    if (!view || dirty || !snapshot) return;
    const status = el('hostAgentStatus');
    status.textContent = view.enabled
      ? `宿主桥已配置；已授权 ${view.users.length} 位用户。`
      : '宿主桥未配置，/work 和自进化代码任务不可用。已授权用户仍可在私聊中调整回复方式。';
    status.dataset.tone = view.enabled ? 'ok' : 'error';
    status.hidden = false;
    fields.disabled = false;
    const users = snapshot.users.filter((user) => user.enabled);
    if (!users.length) {
      box.textContent = '还没有已启用的单聊用户。请先在「单聊名单」添加并启用用户。';
      return;
    }
    const selected = new Set(view.users);
    box.replaceChildren(...users.map((user) => {
      const label = node('label', undefined, 'check');
      const input = node('input');
      input.type = 'checkbox';
      input.value = user.id;
      input.checked = selected.has(user.id);
      label.append(input, `${user.label} · ${user.id}`);
      return label;
    }));
  }

  async function loadUsers() {
    if (dirty) return;
    const ticket = ++revision;
    try {
      const next = await request('host-agent');
      if (ticket !== revision || dirty) return;
      view = next;
      display();
    } catch (error) {
      if (ticket === revision) notice(el('error'), `无法读取实机代理设置：${failure(error)}`);
    }
  }

  box.addEventListener('change', () => { dirty = true; });
  el('hostAgentForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    revision++;
    dirty = true;
    const users = [...box.querySelectorAll('input:checked')].map((input) => input.value);
    const next = await mutate(fields, 'host-agent', 'PUT', { users }, '实机代理授权已保存。');
    if (!next) return;
    view = next;
    dirty = false;
    display();
  });

  async function showWorkLog(id) {
    const ticket = ++logRead;
    output.hidden = false;
    output.textContent = '正在读取日志…';
    const parts = [];
    let offset = 0;
    try {
      for (let page = 0; page < 5; page++) {
        const query = new URLSearchParams({ id, offset: String(offset), limit: '12000' });
        const log = await request(`host-agent/jobs/output?${query}`);
        if (ticket !== logRead) return;
        parts.push(log.output);
        if (log.next >= log.total || log.next <= offset) break;
        offset = log.next;
      }
      output.textContent = parts.join('') || '（暂无输出）';
    } catch (error) {
      if (ticket === logRead) output.textContent = failure(error);
    }
  }

  async function cancel(control, id) {
    control.disabled = true;
    notice(el('error'), '');
    try {
      await request('host-agent/jobs/cancel', 'POST', { id });
      await loadWorkJobs();
    } catch (error) {
      notice(el('error'), `无法停止实机任务：${failure(error)}`);
      control.disabled = false;
    }
  }

  async function loadWorkJobs() {
    const ticket = ++jobsRead;
    try {
      const { jobs } = await request('host-agent/jobs');
      if (ticket !== jobsRead) return;
      const labels = new Map(snapshot?.users.map(user => [user.id, user.label]));
      list.replaceChildren(...jobs.map(job => {
        const actions = [button('日志', () => showWorkLog(job.id))];
        if (job.state === 'queued' || job.state === 'running')
          actions.push(button('停止', control => cancel(control, job.id), 'quiet remove'));
        return row(`${job.project} · ${job.agent}`, [
          `${job.id} · ${states[job.state] || job.state}`,
          `${labels.get(job.owner) || job.owner} · ${job.createdAt ? stamp.format(job.createdAt) : ''}`,
        ], actions);
      }));
      if (!jobs.length) list.replaceChildren(node('p', '还没有实机任务。', 'hint'));
    } catch (error) {
      if (ticket === jobsRead) list.replaceChildren(node('p', failure(error), 'error'));
    }
  }

  el('refreshWorkJobs').addEventListener('click', loadWorkJobs);
  setInterval(() => { if (currentPage === 'agents' && !document.hidden) void loadWorkJobs(); }, 5000);
  return { display, load() { void loadUsers(); void loadWorkJobs(); } };
}
