import type { ChatLine, FeishuPort, Incoming, ModelConfig, TaskSpec, ToolCall } from '../../contracts.ts';
import type { KnowledgePort } from '../../developer-contracts.ts';
import { formatHoloResult, HoloQueryError, toHoloQueryError, type HoloResult } from '../../integrations/hologres.ts';
import type { ObservabilityPort } from '../../integrations/observability.ts';
import { runProjectTool } from '../../projects.ts';
import type { Store } from '../../store.ts';
import { parseInstant, parseRange, textArg } from './arguments.ts';
import { queryObservability } from './observability.ts';

export interface ToolSetup {
  store: Store;
  feishu: FeishuPort;
  knowledge: KnowledgePort;
  model: ModelConfig;
  projectRoot: string;
  observability?: ObservabilityPort;
  holo?: { enabled: boolean; query(sql: unknown, signal: AbortSignal): Promise<HoloResult> };
}

interface Evidence {
  citations: Set<string>;
  summary?: string;
}

interface PrivateEvidence extends Evidence {
  docs: Set<string>;
  proposed?: TaskSpec;
}

export function authorizedObservability(setup: ToolSetup, chat: string) {
  if (setup.observability && setup.store.schedules.auditTask().chat === chat) return setup.observability;
}

function guardedTool(store: Store, scope: string, signal: AbortSignal, guard: () => void, run: ToolCall): ToolCall {
  return async (name, args, toolSignal) => {
    const combined = AbortSignal.any([signal, toolSignal]);
    guard();
    combined.throwIfAborted();
    const start = Date.now();
    let ok = false;
    try {
      const value = await run(name, args, combined);
      combined.throwIfAborted();
      guard();
      ok = true;
      return value;
    } finally {
      store.audit(`tool:${name}:${ok ? 'ok' : 'failed'}`, `${scope}:${Date.now() - start}ms`);
    }
  };
}

interface ReadAccess {
  projects(): { folder: string; label: string }[];
  denied: string;
  unsupported: string;
}

// Each scene supplies its own live project policy. Only these read operations are shared.
function readTools(
  setup: Pick<ToolSetup, 'projectRoot' | 'holo'>,
  access: ReadAccess,
  evidence: Evidence,
  guard: () => void
): ToolCall {
  return async (name, args, signal) => {
    switch (name) {
      case 'list_projects':
        return JSON.stringify(access.projects().map((p) => ({ project: p.folder, name: p.label })));
      case 'list_files':
      case 'search_files':
      case 'read_file': {
        const project = textArg(args.project);
        if (!access.projects().some((p) => p.folder === project)) throw new Error(access.denied);
        const value = await runProjectTool(setup.projectRoot, project, name, args, signal);
        guard();
        if (name !== 'list_files') {
          for (const match of value.matchAll(/^(.+?):(\d+): /gm)) {
            evidence.citations.add(`${project}/${match[1]}:${match[2]}`);
            if (evidence.citations.size >= 6) break;
          }
        }
        evidence.summary = `上次查询的项目：${project}`;
        return value;
      }
      case 'holo': {
        const { holo } = setup;
        try {
          if (!holo?.enabled) throw new HoloQueryError('本部署未配置 Hologres 查询。');
          const value = formatHoloResult(await holo.query(args.sql, signal));
          evidence.citations.add('Hologres 数仓查询');
          evidence.summary = '上次查询 Hologres 数仓';
          return value;
        } catch (error) {
          if (signal.aborted) throw error;
          throw toHoloQueryError(error);
        }
      }
      default:
        throw new Error(access.unsupported);
    }
  };
}

function modelProjects({ store, model }: Pick<ToolSetup, 'store' | 'model'>) {
  return store.enabledProjects().filter((project) => model.local || project.external);
}

export function groupTools(
  setup: Pick<ToolSetup, 'store' | 'projectRoot' | 'holo' | 'model'>,
  chat: string,
  signal: AbortSignal,
  guard: () => void
) {
  const citations = new Set<string>();
  const projects = () => modelProjects(setup);
  const read = readTools(setup, {
    projects,
    denied: '该项目不可用或未授权给当前模型。',
    unsupported: '群问答只允许已启用项目和数仓的只读查询。',
  }, { citations }, guard);
  return { projects, citations, dispatch: guardedTool(setup.store, `group:${chat}`, signal, guard, read) };
}

const DOC = /https:\/\/(?:[\w-]+\.)+(?:feishu\.cn|larksuite\.com)\/docx\/[A-Za-z0-9_-]+/g;

export function privateTools(
  setup: ToolSetup,
  message: Incoming,
  history: ChatLine[],
  readOnly: boolean,
  signal: AbortSignal,
  guard: () => void
) {
  const { user, chat } = message;
  const { store, feishu, knowledge } = setup;
  const projects = () => modelProjects(setup);
  const eligible = () => projects().map((p) => p.folder);
  const evidence: PrivateEvidence = { docs: new Set(), citations: new Set() };
  const read = readTools(setup, {
    projects,
    denied: '该项目不可用或未授权给当前模型。',
    unsupported: '此会话不允许该工具。',
  }, evidence, guard);

  const links = new Set<string>();
  function collectLinks(text: string) {
    for (const url of text.matchAll(DOC)) links.add(url[0]);
  }
  for (const line of history) if (line.role === 'user') collectLinks(line.text);
  collectLinks(message.text);

  async function findDocs(query: string, toolSignal: AbortSignal) {
    const result = knowledge.lookup(query.slice(0, 500), eligible());
    for (const id of result.sources) evidence.docs.add(id);
    collectLinks(result.text);
    let value = result.text;
    for (const file of result.files ?? []) {
      guard();
      toolSignal.throwIfAborted();
      if (!eligible().includes(file.project)) throw new Error('项目读取权限已撤销。');
      const snippet = await runProjectTool(
        setup.projectRoot, file.project, 'read_file', { path: file.path, start: 1, count: 24 }, toolSignal
      );
      guard();
      value = `${file.project}/${file.path}（正文片段）\n${snippet.slice(0, 1800)}\n\n${value}`;
      const line = /^(.+?):(\d+): /m.exec(snippet);
      if (line) evidence.citations.add(`${file.project}/${line[1]}:${line[2]}`);
    }
    return value;
  }

  const dispatch = guardedTool(store, user, signal, guard, async (name, args, s) => {
    switch (name) {
      case 'find_docs':
        return findDocs(textArg(args.query), s);
      case 'observability': {
        const result = await queryObservability(authorizedObservability(setup, chat), args, s);
        evidence.citations.add(result.citation);
        evidence.summary = result.summary;
        return result.value;
      }
      case 'search_docs': {
        if (!feishu.searchDocuments) throw new Error('当前飞书适配器不支持文档搜索。');
        const query = textArg(args.query);
        const result = await feishu.searchDocuments(user, query, s);
        for (const hit of result.items) {
          links.add(hit.url);
          evidence.citations.add(hit.url);
        }
        evidence.summary = `上次搜索飞书文档：${query}`;
        return JSON.stringify(result);
      }
      case 'list_tasks': {
        if (!feishu.listTasks) throw new Error('当前飞书适配器不支持任务查询。');
        const result = await feishu.listTasks(user, {}, s);
        evidence.citations.add('本人未完成任务');
        return JSON.stringify(result);
      }
      case 'agenda': {
        const start = textArg(args.start), end = textArg(args.end);
        if (!parseRange(start, end)) throw new Error('日历查询需要带时区且不超过 31 天的时间段。');
        const value = await feishu.agenda(user, start, end, s);
        evidence.citations.add(`个人日历 ${start} 至 ${end}`);
        evidence.summary = `上次查询个人日历：${start} 至 ${end}`;
        return value;
      }
      case 'read_doc': {
        const url = textArg(args.url);
        if (!links.has(url)) throw new Error('只允许读取用户给出的文档或获准资料目录中的匹配文档。');
        const value = await feishu.document(user, url, s);
        evidence.citations.add(url);
        evidence.summary = '上次查询飞书云文档';
        return value;
      }
      case 'propose_task': {
        if (readOnly) throw new Error('此指令只允许查询，不创建待办。');
        const title = textArg(args.title), due = textArg(args.due), source = textArg(args.source);
        if (!title || title.length > 240 || /[\r\n]/.test(title) ||
          (due && !Number.isFinite(parseInstant(due))) || (source && !links.has(source)))
          throw new Error('请核对标题、绝对截止时间和引用来源。');
        evidence.proposed = { title, due, source };
        return '仅准备草案；仍须由系统展示并取得本人确认。';
      }
      default:
        return read(name, args, s);
    }
  });
  return { dispatch, evidence, eligible };
}
