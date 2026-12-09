import { join } from 'node:path';
import type { DirectoryItem, DirectoryPage, DirectoryQuery } from './access-contracts.ts';
import { cliJSON, FeishuCLIError, verifyBot, type FeishuConfig } from './feishu.ts';
import { SettingsError } from './settings-contracts.ts';

type Row = Record<string, unknown>;
const patterns = {
  department: /^(?:od-[\w-]{1,100}|0)$/,
  user: /^ou_[\w-]{1,96}$/,
  chat: /^oc_[\w-]{1,100}$/,
};
// Cursors are opaque; the CLI encodes them as query values, not as part of the API path.
const token = /^[\x21-\x7e]{1,2048}$/;
const contact = '/open-apis/contact/v3',
  chats = '/open-apis/im/v1/chats';
const types = { user_id_type: 'open_id', department_id_type: 'open_department_id' };
const pageSize = 30;
const badQuery = () => new SettingsError(400, '无效的飞书目录类型、上级 ID 或分页标记。');
const badData = () => new SettingsError(502, '飞书目录响应不完整，请刷新后重试。');
function row(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
}
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}
function label(name: unknown, id: string) {
  return typeof name === 'string' && name.trim() && !/[\p{Cc}\p{Cf}]/u.test(name)
    ? name.trim().slice(0, 100)
    : id;
}
export async function queryDirectory(
  cfg: FeishuConfig,
  query: DirectoryQuery,
  signal: AbortSignal
): Promise<DirectoryPage> {
  if (!row(query)) throw badQuery();
  const { kind, parent, cursor } = query;
  if (cursor !== undefined && !matches(cursor, token)) throw badQuery();
  const params: Row = { page_size: pageSize, ...(cursor && { page_token: cursor }) };
  let path: string;
  switch (kind) {
    case 'roots':
    case 'chats':
      if (parent !== undefined) throw badQuery();
      path = kind === 'roots' ? `${contact}/scopes` : chats;
      if (kind === 'roots') Object.assign(params, types);
      break;
    case 'departments':
    case 'users':
      if (!matches(parent, patterns.department)) throw badQuery();
      path =
        kind === 'departments'
          ? `${contact}/departments/${parent}/children`
          : `${contact}/users/find_by_department`;
      Object.assign(
        params,
        types,
        kind === 'departments' ? { fetch_child: false } : { department_id: parent }
      );
      break;
    case 'members':
      if (!matches(parent, patterns.chat)) throw badQuery();
      path = `${chats}/${parent}/members`;
      params.member_id_type = 'open_id';
      break;
    default:
      throw badQuery();
  }
  const home = join(cfg.credentials, 'bot');
  function check() {
    if (!signal.aborted) return;
    if (signal.reason?.name === 'TimeoutError') throw new SettingsError(504, '飞书目录请求超时。请重试本页或改从机器人所在群选择成员。');
    throw new SettingsError(409, '飞书目录查询已取消。');
  }
  async function get(endpoint: string, fields: Row, requestSignal = signal) {
    check();
    const envelope = row(
      await cliJSON(
        cfg,
        home,
        ['api', 'GET', endpoint, '--as', 'bot', '--params', JSON.stringify(fields)],
        requestSignal
      )
    );
    check();
    const data = row(envelope?.data);
    if (envelope?.identity !== 'bot' || envelope.ok !== true || !data) throw badData();
    return data;
  }
  try {
    check();
    const bot = await verifyBot(cfg, home, signal);
    const data = await get(path, params);
    const next = data.has_more === false ? null : data.page_token;
    if (
      typeof data.has_more !== 'boolean' ||
      (next !== null && !matches(next, token)) ||
      (data.has_more && (!next || next === cursor))
    )
      throw badData();
    const items = new Map<string, DirectoryItem>();
    function add(kind: DirectoryItem['kind'], id: unknown, name?: unknown) {
      if (matches(id, patterns[kind]) && id !== bot && !items.has(id))
        items.set(id, { kind, id, name: label(name, id) });
    }
    let contactGroupCount = 0;
    if (kind === 'roots') {
      // group_ids are contact user groups, NOT IM chats. Never expand them or a whole org.
      if (Array.isArray(data.group_ids)) contactGroupCount = data.group_ids.length;
      for (const [key, type] of [
        ['department_ids', 'department'],
        ['user_ids', 'user'],
      ] as const) {
        const ids = data[key];
        if (ids == null) continue; // field-level visibility can omit a list
        if (!Array.isArray(ids) || ids.length > pageSize) throw badData();
        for (const id of ids) add(type, id);
      }
      // Optional labels must not hide IDs from an already verified scope page.
      const nameSignal = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
      await Promise.all((['department', 'user'] as const).map(async type => {
        const ids = Array.from(items.values()).filter(i => i.kind === type && i.id !== '0').map(i => i.id);
        if (!ids.length) return;
        let batch: Row;
        try {
          batch = await get(`${contact}/${type}s/batch`, { ...types, [`${type}_ids`]: ids }, nameSignal);
        } catch {
          check();
          return; // No verified names for this type; the UI can still show the authorized IDs.
        }
        if (!Array.isArray(batch.items)) return;
        for (const raw of batch.items) {
          const r = row(raw), id = r?.[type === 'department' ? 'open_department_id' : 'open_id'];
          const item = typeof id === 'string' ? items.get(id) : undefined;
          if (item?.kind === type && id !== '0') item.name = label(r?.name, item.id);
        }
      }));
    } else {
      if (!Array.isArray(data.items)) throw badData();
      for (const raw of data.items) {
        const r = row(raw);
        if (!r) continue;
        if (kind === 'members') {
          if (r.tenant_key === cfg.tenant && r.member_id_type === 'open_id') add('user', r.member_id, r.name);
        } else if (kind === 'chats') {
          if (r.tenant_key === cfg.tenant && (!r.chat_status || r.chat_status === 'normal'))
            add('chat', r.chat_id, r.name);
        } else if (kind === 'users') add('user', r.open_id, r.name);
        else add('department', r.open_department_id, r.name);
      }
    }
    check();
    return { items: Array.from(items.values()), next, ...(contactGroupCount ? { contactGroupCount } : {}) };
  } catch (err) {
    check();
    const failure = err instanceof FeishuCLIError ? err : err instanceof SettingsError && err.cause instanceof FeishuCLIError ? err.cause : undefined;
    if (failure) {
      const code = failure.upstreamCode === undefined ? '' : `（飞书错误码 ${failure.upstreamCode}）`;
      if (failure.kind === 'timeout') throw new SettingsError(504, `飞书目录接口未在时限内响应${code}，请重试本页。`);
      if (failure.kind === 'cancelled') throw new SettingsError(409, '飞书目录查询已取消。');
      if (failure.kind === 'rate_limit') throw new SettingsError(429, `飞书限制了请求频率${code}，请稍后再试。`);
      if (failure.kind === 'network') throw new SettingsError(502, `连接飞书失败${code}。请检查容器出站网络后重试。`);
      if (failure.kind === 'auth') throw new SettingsError(502, `飞书应用身份不可用${code}。请在系统设置中核验已保存的机器人。`);
      if (err instanceof SettingsError) throw new SettingsError(err.status, err.message + code);
      if (failure.kind === 'permission') throw new SettingsError(403, kind === 'chats' || kind === 'members'
        ? `飞书拒绝读取群资料${code}。请确认机器人已入群，并已发布应用身份的群信息读取权限。`
        : `飞书拒绝读取此通讯录范围${code}。请核对已发布的通讯录读权限和数据范围，或从机器人已加入的群选择成员。`);
      if (failure.upstreamCode !== undefined) throw new SettingsError(502, `飞书未完成目录请求${code}，请核对应用配置。`);
    }
    if (err instanceof SettingsError) throw err;
    if (err instanceof Error && err.message === '飞书应用租户不匹配。')
      throw new SettingsError(409, err.message);
    throw new SettingsError(
      502,
      kind === 'members' || kind === 'chats'
        ? '无法读取飞书群组；请检查连接、机器人绑定、群信息读取权限，并确认机器人已加入该群。'
        : '无法读取应用通讯录；请检查连接、机器人绑定、通讯录基础读取权限和已授权部门范围，或从机器人已加入的群选择成员。无需开放全员范围。'
    );
  }
}
