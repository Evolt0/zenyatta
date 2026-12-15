import type { HostAgentClient, WorkspaceAdminPort } from '../../contracts.ts';
import { HostAgentError } from '../../integrations/host-agent.ts';
import { SettingsError } from '../../settings-contracts.ts';
import type { Store } from '../../store.ts';

export function workspaceAdmin(store: Pick<Store, 'workspace' | 'allowed'>, host: HostAgentClient): WorkspaceAdminPort {
  async function operation<T>(run: (signal: AbortSignal) => Promise<T>) {
    if (!host.enabled) throw new SettingsError(409, '宿主代理尚未配置。');
    try {
      return await run(AbortSignal.timeout(15_000));
    } catch (error) {
      throw new SettingsError(502, error instanceof HostAgentError ? error.message : '宿主代理操作失败；请检查宿主桥、令牌和网络。');
    }
  }

  return {
    hostAgentUsers: () => store.workspace.hostAgentUsers(),
    setHostAgentUsers(users) {
      if (users.some(user => !store.allowed(user)))
        throw new SettingsError(400, '实机代理用户必须是已启用的单聊用户。');
      return store.workspace.setHostAgentUsers(users);
    },
    hostAgentEnabled: () => host.enabled,
    workJobs: () => operation(signal => host.list(undefined, signal)),
    workLogs: (id, offset, limit) => operation(signal => host.logs(id, offset, limit, undefined, signal)),
    cancelWork: id => operation(signal => host.cancel(id, undefined, signal)),
  };
}
