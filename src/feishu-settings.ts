import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, renameSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { activeUserHome, cliEnv, cliJSON, discoverBotIdentity, revokeUser, tenantKeyPattern, userAuthorization, userDirectory, verifyBot, verifyUser, type FeishuConfig } from './feishu.ts';
import { SettingsError, type BotSettings, type Capability, type UserAuthorizationView } from './settings-contracts.ts';

const appID = /^cli_[a-zA-Z0-9]{1,80}$/;
const generation = /^g-[A-Za-z0-9]{6}$/;
const scopes = { calendar:'calendar:calendar.event:read', doc:'docx:document:readonly', task:'task:task:write' } satisfies Record<Capability,string>;
const privateFile = { mode:0o600, flag:'wx' } as const;
const noSecret = () => new SettingsError(400,'请先输入应用密钥并保存机器人配置，再发起用户授权。');
const badProfile = () => new SettingsError(500,'凭据卷的绑定记录无效；请检查卷及其权限。');
const changed = () => new SettingsError(409,'飞书绑定已更改；请刷新后重试。');
function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw new SettingsError(409,'飞书操作已取消或过期。');
}
async function guarded<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  try { checkSignal(signal); return await operation(); }
  catch (err) {
    checkSignal(signal);
    if (err instanceof SettingsError) throw err;
    // Only these fixed messages from the identity checks are safe to surface.
    if (err instanceof Error && ['个人飞书身份不匹配，请重新绑定。','飞书应用租户不匹配。','个人飞书账号未绑定，请联系管理员。'].includes(err.message)) {
      throw new SettingsError(400,err.message);
    }
    throw new SettingsError(502,'飞书操作未完成；请检查网络、凭据卷权限、应用密钥和飞书应用权限。');
  }
}
function optionalText(path: string): string | undefined {
  try { return readFileSync(path,'utf8'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw badProfile(); }
}
function effective(bootstrap: FeishuConfig): FeishuConfig {
  if (!isAbsolute(bootstrap.bin) || !isAbsolute(bootstrap.credentials)) throw badProfile();
  const id = optionalText(join(bootstrap.credentials,'active-profile'));
  if (id === undefined) {
    // Terminal-installed profiles are activated by renaming the bot directory as a unit.
    // Earlier versions stored no tenant there and used the deployment's ZEN_TENANT.
    const saved = optionalText(join(bootstrap.credentials,'bot','bound-tenant'));
    if (saved === undefined) return bootstrap;
    if (!tenantKeyPattern.test(saved) || !boundApp(bootstrap.credentials)) throw badProfile();
    return { ...bootstrap, tenant:saved };
  }
  if (!generation.test(id)) throw badProfile();
  const credentials = join(bootstrap.credentials,id), tenant = optionalText(join(credentials,'tenant'));
  if (!tenant || !tenantKeyPattern.test(tenant) || !boundApp(credentials)) throw badProfile();
  return { ...bootstrap, credentials, tenant };
}
function boundApp(root: string): string {
  const id = optionalText(join(root,'bot','bound-app'));
  if (id === undefined) return '';
  if (!appID.test(id)) throw badProfile();
  return id;
}
function hasAppSecret(root: string): boolean {
  const info = lstatSync(join(root,'app-secret'),{throwIfNoEntry:false});
  return !!info && info.isFile() && (info.mode & 0o077) === 0 && info.size > 0 && info.size <= 4096;
}
function selectedScopes(selected: readonly string[]): string[] {
  if (!Array.isArray(selected) || !selected.length || selected.length > 3 || selected.some(s => typeof s !== 'string' || !Object.hasOwn(scopes,s))) {
    throw new SettingsError(400,'请仅选择所需的日历、文档或任务授权。');
  }
  return [...new Set(selected.map(name => scopes[name as Capability]))];
}
async function authorizationView(cfg: FeishuConfig, user: string, label: string, signal: AbortSignal): Promise<UserAuthorizationView> {
  const unbound = {id:user,label,bound:false,status:'unbound' as const,scopes:[],verified:false};
  let home;
  try { home = await activeUserHome(cfg.credentials,user); }
  catch (err) {
    if (err instanceof Error && err.message === '个人飞书账号未绑定，请联系管理员。') return unbound;
    throw err;
  }
  const actual = await userAuthorization(cfg,home,user,signal);
  return {id:user,label,bound:true,status:actual.status,scopes:actual.scopes,
    ...(actual.tokenStatus && {tokenStatus:actual.tokenStatus}),verified:actual.verified};
}

// Generations have their permanent path from the beginning: CLI key material and
// configuration may refer to it. Only the small, private pointer is replaced.
async function stage(parent: string, provision: (dir:string)=>Promise<void>) {
  await mkdir(parent,{recursive:true,mode:0o700});
  const dir = await mkdtemp(join(parent,'g-'));
  try { await provision(dir); }
  catch (err) { await rm(dir,{force:true,recursive:true}); throw err; }
}
function activate(dir: string, pointer: string, signal: AbortSignal, beforeCommit: ()=>void) {
  checkSignal(signal);
  beforeCommit();
  checkSignal(signal);
  // No event-loop turn between rechecking authorization and committing.
  renameSync(join(dir,'activate'),pointer);
}
function init(cfg: FeishuConfig, home: string, id: string, input: Buffer | 'operator-fd', signal: AbortSignal) {
  return cliJSON(cfg,home,['config','init','--app-id',id,'--app-secret-stdin','--brand','feishu'],signal,{stdin:input});
}
async function initBot(cfg: FeishuConfig, home: string, id: string, input: Buffer | 'operator-fd', signal: AbortSignal) {
  await init(cfg,home,id,input,signal);
  const events = join(home,'config','events',id);
  await mkdir(events,{recursive:true,mode:0o700});
  await symlink('/dev/null',join(events,'bus.log'));
  await writeFile(join(home,'bound-app'),id,privateFile);
  const identity = await discoverBotIdentity(cfg,home,signal);
  return identity.tenant;
}

// Parse only the pinned CLI's two device-flow receipts. The device_code, tokens,
// user details and provider diagnostics must never reach either caller.
async function login(cfg: FeishuConfig, home: string, user: string, grants: string[], signal: AbortSignal, show: (url:string)=>void) {
  checkSignal(signal);
  const child = spawn(cfg.bin,['auth','login','--scope',grants.join(' '),'--json'],{cwd:home,env:cliEnv(home,cfg.zone),stdio:['ignore','pipe','ignore']});
  let tail = '', shown = false, complete = false, failed = false;
  const kill = () => { failed = true; child.kill('SIGKILL'); };
  signal.addEventListener('abort',kill,{once:true});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',(s:string) => {
    if (failed) return;
    tail += s;
    if (tail.length > 64 * 1024) { kill(); return; }
    let end;
    while (!failed && (end = tail.indexOf('\n')) >= 0) {
      const line = tail.slice(0,end); tail = tail.slice(end+1);
      try {
        const event = JSON.parse(line);
        if (event.event === 'device_authorization' && !shown) {
          const raw = event.verification_uri_complete;
          if (typeof raw !== 'string' || raw.length > 2048 || /[\s\\]/.test(raw)) throw Error();
          const url = new URL(raw);
          if (url.origin !== 'https://accounts.feishu.cn' || url.username || url.password || url.hash ||
              url.pathname !== '/oauth/v1/device/verify' || !url.searchParams.get('user_code')) throw Error();
          for (const [key,value] of url.searchParams) {
            if ((key !== 'flow_id' && key !== 'user_code') || !/^[a-zA-Z0-9_+=/-]{1,512}$/.test(value) || url.searchParams.getAll(key).length !== 1) throw Error();
          }
          show(url.href); shown = true;
        } else if (event.event === 'authorization_complete' && shown && !complete) {
          complete = event.refresh_token_issued === true && event.user_open_id === user &&
            Array.isArray(event.granted) && grants.every(s => event.granted.includes(s));
          if (!complete) kill();
        } else { kill(); }
      } catch { kill(); }
    }
  });
  const {promise,resolve,reject} = Promise.withResolvers<void>();
  child.on('error',() => { failed = true; });
  child.once('close',code => {
    signal.removeEventListener('abort',kill);
    if (code === 0 && !failed && !signal.aborted && complete && !tail) resolve();
    else reject(new SettingsError(400,'授权未完成：请使用指定的飞书账号，同意所选权限，并在应用中启用刷新 user_access_token。'));
  });
  return promise;
}
async function bindUser(cfg: FeishuConfig, id: string, user: string, selected: readonly string[], input: Buffer | 'operator-fd', signal: AbortSignal,
  show: (url:string)=>void, beforeCommit: ()=>void) {
  const grants = selectedScopes(selected), parent = userDirectory(cfg.credentials,user);
  const previous = optionalText(join(parent,'active'));
  await stage(parent,async dir => {
    await writeFile(join(dir,'activate'),basename(dir),privateFile);
    await init(cfg,dir,id,input,signal);
    await login(cfg,dir,user,grants,signal,show);
    await verifyUser(cfg,dir,user,signal);
    if (optionalText(join(parent,'active')) !== previous) throw changed();
    activate(dir,join(parent,'active'),signal,beforeCommit);
  });
  if (previous && generation.test(previous)) await rm(join(parent,previous),{force:true,recursive:true}).catch(() => {});
}

export function makeFeishuSettings(bootstrap: FeishuConfig): BotSettings {
  const current = () => effective(bootstrap);
  const reusable = (cfg: FeishuConfig) => cfg.credentials !== bootstrap.credentials && hasAppSecret(cfg.credentials);
  const unchanged = (cfg: FeishuConfig, id: string) => {
    if (current().credentials !== cfg.credentials || boundApp(cfg.credentials) !== id) throw changed();
  };
  return {
    get current() { return current(); },
    async view(users) {
      try {
        const cfg = current(), appId = boundApp(cfg.credentials);
        return {appId,hasAppSecret:reusable(cfg),bound:!!appId,users:await Promise.all(users.map(async ({id,label}) => {
          if (!appId) return {id,label,bound:false,status:'unbound' as const,scopes:[],verified:false};
          return authorizationView(cfg,id,label,AbortSignal.timeout(5_000)).catch(() => ({ id, label, bound:true, status:'unavailable' as const, scopes:[], verified:false }));
        }))};
      } catch { throw badProfile(); }
    },
    install({appId,appSecret},signal,beforeCommit) {
      return guarded(signal,async () => {
        if (typeof appId !== 'string' || !appID.test(appId)) throw new SettingsError(400,'请输入有效的飞书自建应用 App ID。');
        const cfg = current(), previous = boundApp(cfg.credentials);
        if (previous && appId !== previous) throw new SettingsError(409,'已绑定的应用不能更换；用户 open_id 仅在原应用内有效。');
        if (appSecret === undefined) {
          if (!previous || !reusable(cfg)) throw noSecret();
          await verifyBot(cfg,join(cfg.credentials,'bot'),signal);
          checkSignal(signal); unchanged(cfg,previous); return;
        }
        if (typeof appSecret !== 'string' || !/^[!-~]{1,4096}$/.test(appSecret)) throw new SettingsError(400,'应用密钥无效，请重新输入。');
        await stage(bootstrap.credentials,async dir => {
          const next = {...cfg,credentials:dir}, home = join(dir,'bot');
          await mkdir(home,{mode:0o700});
          await writeFile(join(dir,'activate'),basename(dir),privateFile);
          const bytes = Buffer.from(appSecret);
          try {
            await writeFile(join(dir,'app-secret'),bytes,privateFile);
            const discovered = await initBot(next,home,appId,bytes,signal);
            await writeFile(join(dir,'tenant'),discovered,privateFile);
            unchanged(cfg,previous);
            activate(dir,join(bootstrap.credentials,'active-profile'),signal,() => beforeCommit(discovered));
          } finally { bytes.fill(0); }
        });
        // Never touch the legacy/external bootstrap directory. Only retire the
        // specific generation previously selected by our own validated pointer.
        if (cfg.credentials !== bootstrap.credentials) await rm(cfg.credentials,{recursive:true,force:true}).catch(() => {});
      });
    },
    verify(signal) {
      return guarded(signal,async () => {
        const cfg = current(); await verifyBot(cfg,join(cfg.credentials,'bot'),signal); checkSignal(signal);
      });
    },
    authorize(user,selected,signal,show,beforeCommit) {
      const deadline = AbortSignal.any([signal,AbortSignal.timeout(12*60_000)]);
      return guarded(deadline,async () => {
        const cfg = current(), id = boundApp(cfg.credentials);
        if (!id || !reusable(cfg)) throw noSecret();
        const bytes = await readFile(join(cfg.credentials,'app-secret'));
        try { await bindUser(cfg,id,user,selected,bytes,deadline,show,() => { unchanged(cfg,id); beforeCommit(); }); }
        finally { bytes.fill(0); }
      });
    },
    verifyUser(user,signal) {
      return guarded(signal,async () => {
        const cfg = current(); await verifyUser(cfg,await activeUserHome(cfg.credentials,user),user,signal); checkSignal(signal);
      });
    },
    scopes(user,signal) {
      return guarded(signal,async () => {
        const cfg = current(), id = boundApp(cfg.credentials);
        if (!id) throw new SettingsError(400,'请先绑定同租户自建机器人应用。');
        const result = await authorizationView(cfg,user,'',signal); checkSignal(signal);
        return result;
      });
    },
    revoke(user,signal) {
      return guarded(signal,async () => {
        const cfg = current(), id = boundApp(cfg.credentials);
        if (!id || !cfg.tenant) throw new SettingsError(400,'请先绑定同租户自建机器人应用。');
        const parent = userDirectory(cfg.credentials,user), active = optionalText(join(parent,'active'));
        if (!generation.test(active ?? '')) throw new SettingsError(400,'个人飞书账号未绑定，请联系管理员。');
        const home = join(parent,active!), receipt = await revokeUser(cfg,home,user,signal);
        checkSignal(signal);
        if (effective(bootstrap).credentials !== cfg.credentials || boundApp(cfg.credentials) !== id || optionalText(join(parent,'active')) !== active) throw changed();
        if (receipt.loggedOut) {
          const pointer = join(parent,'active');
          await rm(pointer,{force:true});
          await rm(home,{force:true,recursive:true});
        }
        return receipt;
      });
    }
  };
}

// The operator still supplies an fd for config init: do not copy its contents
// into JS or infer reusable web credentials from the CLI's internal key store.
export async function operatorBot(bootstrap: FeishuConfig, id: string, signal: AbortSignal) {
  return guarded(signal,async () => {
    const cfg = effective(bootstrap);
    if (!appID.test(id)) throw new SettingsError(400,'请输入有效的飞书自建应用 App ID。');
    if (cfg.credentials !== bootstrap.credentials || boundApp(cfg.credentials)) throw new SettingsError(409,'机器人已绑定；请在管理页更新同一应用的密钥。');
    await stage(cfg.credentials,async dir => {
      const discovered = await initBot(cfg,dir,id,'operator-fd',signal);
      await writeFile(join(dir,'bound-tenant'),discovered,privateFile);
      checkSignal(signal);
      if (effective(bootstrap).credentials !== cfg.credentials || boundApp(cfg.credentials)) throw changed();
      renameSync(dir,join(cfg.credentials,'bot'));
    });
  });
}
export async function operatorUser(bootstrap: FeishuConfig, user: string, selected: readonly string[], signal: AbortSignal, show: (url:string)=>void) {
  return guarded(signal,async () => {
    const cfg = effective(bootstrap), id = boundApp(cfg.credentials);
    if (!id || !cfg.tenant) throw new SettingsError(400,'请先绑定同租户自建机器人应用。');
    await bindUser(cfg,id,user,selected,'operator-fd',signal,show,() => {
      if (effective(bootstrap).credentials !== cfg.credentials || boundApp(cfg.credentials) !== id) throw changed();
    });
  });
}
