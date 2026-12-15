'use strict';

(() => {
  const modelKey = el('settingsApiKey'), clearKey = el('settingsClearKey'), appSecret = el('settingsAppSecret');
  const userSelect = el('authUser'), scopes = [...el('authForm').querySelectorAll('[name="scope"]')];
  let runtime = snapshot, visible = false, visit = 0, busy = false, view = null;
  let job = null, jobKnown = false, jobRead = 0, pollTimer, retryFields = 'all';

  const stopped = () => runtime?.mode === 'stopped' && runtime.active === 0;
  const pending = () => job?.state === 'starting' || job?.state === 'waiting';
  const selectedUser = () => view?.feishu.users.find((u) => u.id === userSelect.value);
  function result(id, text, tone = '') {
    el(id).dataset.tone = tone;
    notice(el(id), text);
  }
  function clearSecrets() {
    modelKey.value = appSecret.value = '';
  }
  function announce(id, text) {
    const status = el(id);
    if (status.textContent !== text) status.textContent = text;
  }
  function controls() {
    const locked = !view || !stopped() || busy || pending();
    announce('settingsGate', !runtime ? '尚未确认运行状态，暂不可操作。' : !stopped()
      ? '当前为只读模式。请先全局急停，等聊天回复停止后再修改。'
      : pending() ? '个人授权进行中，暂不可修改设置。' : '助手已完全停止，可以维护连接。');
    el('modelFields').disabled = el('botFields').disabled = locked;
    modelKey.disabled = clearKey.checked;
    el('testBot').disabled = !view?.feishu.bound;
    el('authFields').disabled = locked || !jobKnown || !view.feishu.bound || !view.feishu.users.length;
    el('verifyAuth').disabled = !selectedUser()?.bound;
    el('revokeAuth').disabled = !selectedUser()?.bound;
    el('startAuth').disabled = !selectedUser() || !scopes.some((input) => input.checked);
    el('cancelAuth').hidden = !pending();
    el('cancelAuth').disabled = !stopped() || busy;
    el('rotationWarning').hidden = !view?.feishu.hasAppSecret;
    const lock = el('botLock');
    const message = !runtime ? '尚未确认运行状态，暂不可修改。' : !stopped()
      ? '请先点顶部「全局急停」，等状态变为「已停止」后再修改。' : pending() ? '个人授权进行中，暂不可修改。' : '';
    notice(lock, message);
  }

  function applyView(next, fields) {
    view = next;
    const { model, feishu } = next;
    if (fields === 'all' || fields === 'model') {
      el('settingsModel').value = model.model;
      el('settingsBaseUrl').value = model.baseUrl;
      el('settingsLocal').checked = model.local;
      clearKey.checked = false;
    }
    if (fields === 'all' || fields === 'bot') {
      el('settingsAppId').value = feishu.appId;
    }
    el('clearKeyLabel').hidden = !model.hasApiKey;
    el('modelKeyHint').textContent = model.hasApiKey
      ? '已有密钥，留空保留。切换服务地址时必须填写新密钥，或明确清除旧密钥。'
      : '未保存密钥。若服务无需鉴权，可留空。';
    el('settingsAppId').readOnly = feishu.bound;
    appSecret.required = !feishu.hasAppSecret;
    el('botKeyHint').textContent = (feishu.bound ? 'App ID 已绑定，不能更换；如需更换应用，需要新数据卷并重新授权所有用户。' : '所属企业将根据应用凭据自动识别。') +
      (feishu.hasAppSecret ? '已保存密钥，留空保留。' : '请输入应用密钥；验证成功后才会保存。');
    el('authPrerequisite').textContent = feishu.bound ? '先选用户，再勾选所需能力；已有绑定可直接检查。' : '请先验证并保存上方的飞书应用。';
    el('authEmpty').hidden = !!feishu.users.length;
    options(userSelect, feishu.users.map((u) => [u.id, `${u.label} · ${u.id} · ${u.status === 'valid' ? `有效 · ${u.scopes.join('、') || '无 scope'}` : u.status}`]), '请选择用户');
    controls();
  }
  async function loadView(fields, ticket = visit) {
    retryFields = fields;
    el('retrySettings').hidden = true;
    notice(el('settingsLoadError'), '');
    try {
      const next = await request('settings');
      if (ticket === visit) applyView(next, fields);
    } catch (error) {
      if (ticket !== visit) return;
      view = null;
      controls();
      notice(el('settingsLoadError'), `无法读取最新设置。${failure(error)}`);
      el('retrySettings').hidden = false;
    }
  }

  function privateUrl() {
    if (!visible || !stopped() || !jobKnown || job?.state !== 'waiting' || !(job.expiresAt > Date.now()) || !job.url) return null;
    try {
      const url = new URL(job.url);
      if (url.origin === 'https://accounts.feishu.cn' && url.pathname === '/oauth/v1/device/verify' &&
          !url.username && !url.password && !url.hash) return url.href;
    } catch { /* An invalid approval URL is never offered to the operator. */ }
    return null;
  }
  function renderJob() {
    const link = privateUrl();
    if (link) el('authLink').href = link;
    else el('authLink').removeAttribute('href');
    el('authPrivate').hidden = !link;
    el('authJob').hidden = !job;
    if (job) {
      const label = view?.feishu.users.find((u) => u.id === job.user)?.label;
      const state = { starting: '正在生成授权链接', waiting: '等待用户确认', bound: '个人账号已绑定', failed: '个人授权失败', cancelled: '个人授权已取消' }[job.state];
      announce('authStatus', `${pending() ? '' : '最近一次授权：'}${state} · ${label || job.user}`);
      el('authDetail').textContent = !jobKnown ? '暂时无法确认最新状态。' : !pending() ? (job.message || '') :
        job.expiresAt <= Date.now() ? '此授权已到期，正在核对最终状态。' :
        job.state === 'waiting' && job.url && !link && stopped() ? '链接未通过安全校验，不可打开。请取消后重新发起。' :
        `有效期至 ${stamp.format(job.expiresAt)}，本页会自动更新状态。`;
    }
    controls();
  }
  function showJob(next) {
    const newlyBound = next?.state === 'bound' && job?.id === next.id && pending();
    job = next;
    jobKnown = true;
    el('retryAuth').hidden = true;
    renderJob();
    if (newlyBound) loadView('users'); // Never replace an unsaved model or bot draft.
  }
  function schedulePoll() {
    clearTimeout(pollTimer);
    if (visible && pending() && !document.hidden) pollTimer = setTimeout(readJob, 1500);
  }
  async function readJob() {
    clearTimeout(pollTimer);
    const ticket = ++jobRead;
    el('retryAuth').hidden = true;
    try {
      const { job: next } = await request('settings/authorization');
      if (ticket !== jobRead) return;
      if (!jobKnown) result('authResult', '');
      showJob(next);
    } catch (error) {
      if (ticket !== jobRead) return;
      jobKnown = false;
      renderJob();
      result('authResult', `无法读取授权状态。${failure(error)}`, 'error');
      el('retryAuth').hidden = false;
    }
    schedulePoll();
  }
  function loadPage() {
    loadView('all');
    readJob();
  }
  function leave() {
    visit++;
    jobRead++;
    visible = false;
    clearTimeout(pollTimer);
    clearSecrets();
    job = view = null;
    jobKnown = false;
    el('modelSettingsForm').reset();
    el('botSettingsForm').reset();
    el('authForm').reset();
    el('authStatus').textContent = el('authDetail').textContent = '';
    renderJob();
  }
  function navigate() {
    if (currentPage !== 'settings') {
      if (visible) leave();
      return;
    }
    if (visible) return;
    visible = true;
    for (const id of ['modelResult', 'botResult', 'authResult']) result(id, '');
    controls();
    if (!busy) loadPage();
  }

  async function operate(box, progress, operation) {
    if (busy || !visible || !stopped()) return;
    busy = true;
    controls();
    result(box, progress);
    const ticket = visit;
    try {
      const message = await operation(ticket);
      if (ticket === visit && message) result(box, message, 'ok');
    } catch (error) {
      if (ticket === visit) result(box, failure(error), 'error');
    } finally {
      busy = false;
      if (visible && ticket !== visit) loadPage();
      controls();
    }
  }
  clearKey.addEventListener('change', () => {
    if (clearKey.checked) modelKey.value = '';
    controls();
  });
  el('modelSettingsForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (el('modelFields').disabled) return;
    const test = event.submitter === el('testModel');
    const draft = { model: el('settingsModel').value.trim(), baseUrl: el('settingsBaseUrl').value.trim(), local: el('settingsLocal').checked };
    if (clearKey.checked || modelKey.value) draft.apiKey = clearKey.checked ? '' : modelKey.value;
    modelKey.value = '';
    if (view.model.hasApiKey && draft.baseUrl !== view.model.baseUrl && draft.apiKey === undefined) {
      result('modelResult', '服务地址已更改。请填写新 API Key 或勾选清除，避免把原密钥发送到其他地址。', 'error');
      return;
    }
    operate('modelResult', test ? '正在测试草稿…' : '正在保存模型…', async (ticket) => {
      const reply = await request(test ? 'settings/model/test' : 'settings/model', test ? 'POST' : 'PUT', draft);
      if (test) return `草稿连接成功 · ${reply.latencyMs} 毫秒。未保存更改。${draft.apiKey ? '新密钥已清空，保存前请重新填写。' : ''}`;
      if (ticket === visit) await loadView('model', ticket);
      return '模型配置已保存。';
    });
  });
  el('botSettingsForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (el('botFields').disabled) return;
    const draft = { appId: el('settingsAppId').value.trim() };
    if (appSecret.value) draft.appSecret = appSecret.value;
    appSecret.value = '';
    if (draft.appSecret && view.feishu.hasAppSecret && !confirm('确认更换飞书应用密钥？验证成功后将建立新配置，所有已绑定用户都需要重新授权。')) {
      result('botResult', '未更换密钥，原配置保持不变。');
      return;
    }
    operate('botResult', '正在验证飞书应用，成功后保存…', async (ticket) => {
      await request('settings/feishu', 'PUT', draft);
      // The first binding can start chat before the next periodic snapshot.
      onSettingsRuntime(null);
      const [refreshed] = await Promise.all([refresh(), ticket === visit && loadView('bot', ticket)]);
      if (!refreshed && ticket === visit) {
        result('botResult', '飞书应用已保存，但运行状态刷新失败，请重新载入核对。', 'error');
        return;
      }
      return '飞书应用已验证并保存。';
    });
  });
  el('testBot').addEventListener('click', () => {
    appSecret.value = '';
    operate('botResult', '正在检查已保存的机器人凭据…', async () => {
      await request('settings/feishu/test', 'POST', {});
      return '已保存的机器人凭据可用；事件订阅需在开放平台另行核对。';
    });
  });
  userSelect.addEventListener('change', () => {
    for (const input of scopes) input.checked = false;
    result('authResult', '');
    controls();
  });
  for (const input of scopes) input.addEventListener('change', controls);
  el('authForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (el('authFields').disabled || el('startAuth').disabled) return;
    const data = { user: userSelect.value, scopes: scopes.filter((input) => input.checked).map((input) => input.value) };
    operate('authResult', '正在发起个人授权…', async (ticket) => {
      try {
        const reply = await request('settings/authorization', 'POST', data);
        if (ticket === visit) {
          showJob(reply.job);
          result('authResult', '');
          schedulePoll();
        }
      } catch (error) {
        // A lost response does not prove the server failed to create the job.
        if (ticket === visit) await readJob();
        throw error;
      }
    });
  });
  el('verifyAuth').addEventListener('click', () => {
    operate('authResult', '正在核对个人绑定…', async () => {
      await request('settings/authorization/verify', 'POST', { user: userSelect.value });
      return '所选用户的已存绑定有效。';
    });
  });
  el('revokeAuth').addEventListener('click', () => {
    const user = selectedUser();
    if (!user || !confirm(`撤销 ${user.label} 的本地飞书授权？上游授权状态需要在飞书账号中另行核对。`)) return;
    operate('authResult', '正在撤销个人授权…', async (ticket) => {
      const receipt = await request('settings/authorization/revoke', 'DELETE', { user: user.id });
      if (ticket === visit) await loadView('users', ticket);
      return receipt.loggedOut ? '本地凭据已删除；lark-cli 无法确认上游撤权，请在飞书授权管理中核对。' : '本地绑定已失效；上游授权状态待核对。';
    });
  });
  el('cancelAuth').addEventListener('click', () => {
    if (!pending()) return;
    operate('authResult', '正在取消授权…', async (ticket) => {
      clearTimeout(pollTimer);
      jobRead++;
      try {
        await request('settings/authorization', 'DELETE', { id: job.id });
        if (ticket === visit) result('authResult', '取消请求已提交。');
      } finally {
        if (ticket === visit) await readJob();
      }
    });
  });
  el('authLink').addEventListener('click', (event) => {
    if (!privateUrl()) { event.preventDefault(); renderJob(); }
  });
  el('copyAuth').addEventListener('click', async () => {
    const url = privateUrl(), ticket = visit;
    if (!url) { renderJob(); return; }
    try {
      await navigator.clipboard.writeText(url);
      if (ticket === visit) result('authResult', '已复制临时授权链接。请私下交给所选用户。', 'ok');
    } catch {
      if (ticket === visit) result('authResult', '浏览器未允许复制。请使用“打开授权链接”的复制链接地址菜单。', 'error');
    }
  });
  el('retryAuth').addEventListener('click', readJob);
  el('retrySettings').addEventListener('click', () => loadView(retryFields));
  onSettingsRuntime = (state) => {
    const wasStopped = stopped(), hadRuntime = !!runtime;
    runtime = state;
    if (visible && (wasStopped !== stopped() || hadRuntime !== !!state)) {
      if (wasStopped && !stopped()) clearSecrets();
      renderJob();
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (!visible) return;
    if (document.hidden) clearTimeout(pollTimer);
    else if (!busy && (pending() || !jobKnown)) readJob();
  });
  window.addEventListener('hashchange', navigate);
  window.addEventListener('pagehide', leave);
  navigate();
})();
