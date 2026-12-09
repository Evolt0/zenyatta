'use strict';

// This widget reads one tenant-visible directory page at a time. Selection only changes its caller's draft.
function directoryPicker(host, target, choose, switchToGroups) {
  const location = node('strong'),
    list = node('div', undefined, 'directory-items');
  const status = node('p', '', 'directory-status'),
    nav = node('div', undefined, 'directory-nav');
  const filterLabel = node('label', '按名称筛选（仅当前页）'),
    filter = node('input');
  filter.type = 'search';
  filter.autocomplete = 'off';
  filter.dataset.action = 'filter';
  filterLabel.append(filter);
  status.setAttribute('role', 'status');
  let ticket = 0,
    current,
    items = [],
    contactGroups = 0,
    active,
    next = null;
  const history = [];
  function action(label, key, fn) {
    const control = button(label, fn);
    control.dataset.action = key;
    return control;
  }
  const back = action('返回上一层 / 页', 'back', () => load(history.pop()));
  const more = action('下一页', 'next', () => enter({ ...current, cursor: next, page: current.page + 1 }));
  const retry = action('重试本页', 'retry', () => load(current));
  nav.append(back, more, retry);
  const groupsInstead = switchToGroups && action('改从机器人所在群选人', 'switch-to-groups', switchToGroups);
  if (groupsInstead) nav.append(groupsInstead);
  const help = node('details', undefined, 'scope-help'),
    hint = node('p');
  help.append(node('summary', '看不到群或成员？'), hint);
  host.append(location, filterLabel, list, status, nav, help);
  function renderItems() {
    const needle = filter.value.trim().toLocaleLowerCase();
    const visible = needle ? items.filter((item) => item.name.toLocaleLowerCase().includes(needle)) : items;
    list.replaceChildren(
      ...visible.map((item) => {
        const name = item.name && item.name !== item.id ? item.name : '';
        const drill = (kind, section) =>
          enter({ kind, parent: item.id, title: `${name || item.id} · ${section}`, page: 1 });
        const actions =
          item.kind === 'department'
            ? [
                action('成员', 'users', () => drill('users', '直属成员')),
                action('子部门', 'departments', () => drill('departments', '子部门')),
              ]
            : item.kind === 'chat' && target === 'user'
              ? [action('查看成员', 'members', () => drill('members', '群成员'))]
              : [action(target === 'user' ? '选择此人' : '选择此群', 'choose', () => choose(item))];
        const entry = row(
          name ||
            { department: '部门（未返回名称）', user: '成员（未返回名称）', chat: '群（未返回名称）' }[
              item.kind
            ],
          [item.id],
          actions
        );
        entry.dataset.kind = item.kind;
        entry.dataset.id = item.id;
        return entry;
      })
    );
    const end = next ? '可继续翻页。' : '已到末页。';
    const people = items.filter(item => item.kind === 'user').length;
    const scope = current.kind === 'roots'
      ? `本页可选范围：${people} 位成员、${items.filter(item => item.kind === 'department').length} 个部门。${contactGroups ? `另有 ${contactGroups} 个通讯录用户组，此处不展开。` : ''}` : '';
    const result = needle ? `当前页匹配 ${visible.length} / ${items.length} 项。`
      : !items.length ? '本页没有可选条目。' : current.kind === 'roots' ? '' : `本页 ${items.length} 项。`;
    status.textContent = scope + result + end + (current.kind === 'roots' && !next
      ? ' 这里不是全员搜索。若缺少目标成员，可切换到机器人所在群，或在飞书开放平台调整应用通讯录数据范围并发布。' : '');
  }
  filter.addEventListener('input', renderItems);
  filter.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  function enter(query) {
    if (current) history.push(current);
    load(query);
  }
  async function load(query) {
    const own = ++ticket;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    current = query;
    items = [];
    next = null;
    contactGroups = 0;
    list.replaceChildren();
    filter.value = '';
    filter.disabled = true;
    back.hidden = !history.length;
    more.hidden = retry.hidden = true;
    location.textContent = `${query.title} · 第 ${query.page} 页`;
    status.dataset.error = 'false';
    help.open = false;
    host.setAttribute('aria-busy', 'true');
    status.textContent = '正在向飞书读取当前页…';
    const slow = setTimeout(() => {
      if (own === ticket) status.textContent = '仍在等待飞书返回当前页；可切换来源或关闭窗口取消请求。';
    }, 1800);
    const deadline = setTimeout(() => controller.abort(), 20000);
    const params = new URLSearchParams({ kind: query.kind });
    if (query.parent) params.set('parent', query.parent);
    if (query.cursor) params.set('cursor', query.cursor);
    const isGroupSource = query.kind === 'chats' || query.kind === 'members';
    if (groupsInstead) groupsInstead.hidden = isGroupSource;
    hint.textContent = isGroupSource
      ? '只列机器人已加入的群及其成员。请核对应用身份权限 im:chat:readonly 和入群情况。'
      : '请核对应用身份权限 contact:contact.base:readonly、contact:user.base:readonly，以及获准部门或人员的可见范围。不必开放全员或申请用户搜索权限。仅有部门 ID 时仍可查看直属成员或子部门。';
    try {
      const page = await request(`directory?${params}`, 'GET', undefined, controller.signal);
      if (own !== ticket) return;
      items = page.items;
      next = page.next;
      contactGroups = page.contactGroupCount || 0;
      more.hidden = !next;
      filter.disabled = !items.length;
      renderItems();
    } catch (e) {
      if (own !== ticket) return;
      help.open = true;
      status.dataset.error = 'true';
      status.textContent = controller.signal.aborted
        ? '本机管理服务未在 20 秒内完成目录请求。请重试，或切换到机器人所在群。'
        : `${failure(e)} 可重试本页；也可切换选择方式或手动添加。`;
      retry.hidden = false;
    } finally {
      clearTimeout(slow); clearTimeout(deadline);
      if (own === ticket) { host.removeAttribute('aria-busy'); active = undefined; }
    }
  }
  function stop() {
    ++ticket;
    active?.abort(); active = undefined; host.removeAttribute('aria-busy');
    history.length = 0;
    current = undefined;
    items = [];
    list.replaceChildren();
    host.hidden = true;
  }
  return {
    stop,
    start(kind) {
      stop();
      host.hidden = false;
      enter({ kind, title: kind === 'chats' ? '机器人已加入的群' : '应用获准的通讯录范围', page: 1 });
    },
  };
}

function createAccessControls() {
  const userDialog = el('userDialog'),
    source = el('userSource'),
    fields = el('userFields');
  const { id, label, enabled } = userForm.elements;
  const saveUser = userForm.querySelector('[type=submit]'),
    userError = userForm.querySelector('.error');
  let editingUser;
  const members = directoryPicker(el('userDirectory'), 'user', (item) => {
    if (alreadyListed(item.id)) return;
    members.stop();
    userFields({ id: item.id, label: item.name, enabled: false }, false, false);
    notice(userError, '');
    enabled.focus();
  }, () => {
    source.value = 'chats';
    browseUsers();
  });
  function alreadyListed(value) {
    if (!snapshot.users.some((u) => u.id === value)) return false;
    notice(userError, '此人已在单聊名单中。如需更改准入，请取消并编辑已有用户。');
    return true;
  }
  function userFields(rule, manual, browsing) {
    el('userPicking').hidden = !(manual || browsing);
    el('replaceUser').hidden = !!editingUser || manual || browsing;
    fields.hidden = fields.disabled = saveUser.disabled = browsing;
    id.value = rule?.id ?? '';
    id.readOnly = !manual;
    label.value = rule?.label ?? '';
    enabled.checked = rule?.enabled ?? false;
  }
  function browseUsers() {
    notice(userError, '');
    const manual = source.value === 'manual';
    userFields(null, manual, !manual);
    if (manual) members.stop();
    else members.start(source.value);
  }
  function editUser(rule) {
    editingUser = rule;
    userForm.reset();
    el('userTitle').textContent = rule ? '编辑用户' : '添加用户';
    notice(userError, '');
    if (rule) userFields(rule, false, false);
    else browseUsers();
    userDialog.showModal();
  }
  el('addUser').addEventListener('click', () => editUser());
  source.addEventListener('change', browseUsers);
  el('replaceUser').addEventListener('click', browseUsers);
  userDialog.addEventListener('close', () => members.stop());
  userForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (fields.disabled || saveUser.disabled) return;
    const value = id.value.trim(),
      name = label.value.trim();
    if (!/^ou_[A-Za-z0-9_-]{1,96}$/.test(value) || !name || name.length > 100) {
      notice(userError, '请核对此应用内以 ou_ 开头的 open_id，并填写 1–100 字符的显示名称。');
      return;
    }
    if (!editingUser && alreadyListed(value)) return;
    if (
      editingUser &&
      !snapshot.users.some(
        (u) => u.id === value && u.enabled === editingUser.enabled && u.label === editingUser.label
      )
    ) {
      notice(userError, '这条用户规则已被更改或移除。请取消后重新核对，未覆盖其他更改。');
      return;
    }
    mutate(
      saveUser,
      'users',
      'PUT',
      { id: value, label: name, enabled: enabled.checked },
      '用户名单已更新。',
      userDialog
    );
  });

  const groupDialog = el('groupDialog'),
    groupForm = el('groupForm'),
    mode = el('groupMode');
  const groupError = groupForm.querySelector('.error'),
    manualId = el('manualChatId'),
    manualName = el('manualChatName');
  let chats, baseline;
  const groups = directoryPicker(el('groupDirectory'), 'chat', addChat);
  function renderChatsDraft() {
    const selected = el('selectedChats');
    selected.replaceChildren(
      ...chats.map(({ id, name }) => {
        const entry = row(
          name,
          [id],
          [
            button(
              '移出列表',
              () => {
                chats = chats.filter((chat) => chat.id !== id);
                notice(groupError, '');
                renderChatsDraft();
              },
              'quiet remove'
            ),
          ]
        );
        entry.dataset.id = id;
        return entry;
      })
    );
    if (!chats.length) selected.append(node('p', '尚未选择群。请从下方选择，或手动添加群 ID。', 'hint'));
  }
  function addChat({ id, name }) {
    if (!/^oc_[A-Za-z0-9_-]{1,100}$/.test(id) || !name || name.length > 100) {
      notice(groupError, '请填写以 oc_ 开头的有效群 ID 和 1–100 字符的群名称。');
      return false;
    }
    if (chats.some((chat) => chat.id === id)) {
      notice(groupError, '此群已在待保存列表中，不需要重复添加。');
      return false;
    }
    if (chats.length >= 100) {
      notice(groupError, '最多可指定 100 个群，请先移出不再需要的群。');
      return false;
    }
    chats.push({ id, name });
    notice(groupError, '');
    renderChatsDraft();
    return true;
  }
  function groupModeChanged() {
    notice(groupError, '');
    const selecting = mode.value === 'selected';
    el('groupSelection').hidden = !selecting;
    if (selecting) groups.start('chats');
    else groups.stop();
  }
  mode.addEventListener('change', groupModeChanged);
  el('addManualChat').addEventListener('click', () => {
    if (addChat({ id: manualId.value.trim(), name: manualName.value.trim() }))
      manualId.value = manualName.value = '';
  });
  el('editGroupPolicy').addEventListener('click', () => {
    const policy = snapshot.groupPolicy;
    baseline = JSON.stringify(policy);
    chats = policy.chats.slice();
    groupForm.reset();
    mode.value = policy.mode;
    el('manualChat').open = false;
    renderChatsDraft();
    groupModeChanged();
    groupDialog.showModal();
  });
  groupDialog.addEventListener('close', () => groups.stop());
  groupForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (el('saveGroupPolicy').disabled) return;
    if (mode.value === 'selected') {
      if (manualId.value.trim() || manualName.value.trim()) {
        notice(groupError, '手填的群尚未加入列表。请点击“加入待保存列表”，或清空这两项。');
        return;
      }
      if (!chats.length) {
        notice(groupError, '“仅在指定群回复”至少需要一个群。如不希望回复，请选择“关闭群聊回复”。');
        return;
      }
    }
    if (baseline !== JSON.stringify(snapshot.groupPolicy)) {
      notice(groupError, '群聊策略已被更改。请取消后重新打开，未覆盖其他更改。');
      return;
    }
    mutate(
      el('saveGroupPolicy'),
      'group-policy',
      'PUT',
      { mode: mode.value, chats },
      '群聊 @ 回复策略已保存。',
      groupDialog
    );
  });
  return {
    editUser,
    display(state) {
      el('addUser').disabled = false;
      if (updateSection('groupPolicy', state.groupPolicy)) {
        el('editGroupPolicy').disabled = false;
        const policy = state.groupPolicy;
        el('groupPolicyStatus').textContent =
          policy.mode === 'selected'
            ? `当前：仅在 ${policy.chats.length} 个指定群回复`
            : policy.mode === 'all'
              ? '当前：在机器人已加入的所有群回复'
              : '当前：关闭群聊回复';
      }
    },
  };
}
