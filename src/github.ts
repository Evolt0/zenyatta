import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { WorkflowPort } from './developer-contracts.ts';

const workflowPath = '.github/workflows/zenyatta-fix.yml';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const filePath = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)+[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const sensitive = /(?:^|\/)(?:CODEOWNERS|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)(?:\/|$)|\.(?:pem|key|p12|pfx|keystore)$/i;

// Parse hunk counts rather than scanning for header-looking strings in changed file contents.
function checkPatch(patch: string): void {
  const invalid = () => new Error('Expected a bounded textual unified diff of regular source files');
  if (!patch || patch.length > 49152 || Buffer.byteLength(patch) > 49152 || !patch.endsWith('\n') ||
      /[\x00-\x08\x0b-\x1f\x7f\uD800-\uDFFF]/u.test(patch)) throw invalid();
  const lines = patch.slice(0, -1).split('\n');
  const files = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const git = /^diff --git a\/(\S+) b\/(\S+)$/.exec(lines[i]);
    if (git) {
      i++;
      if (/^(new file|deleted file) mode 100644$/.test(lines[i])) i++;
      if (/^index [a-f0-9]{4,64}\.\.[a-f0-9]{4,64}(?: 100(?:644|755))?$/.test(lines[i])) i++;
    }
    const old = /^--- (a\/(\S+)|\/dev\/null)$/.exec(lines[i++]);
    const next = /^\+\+\+ (b\/(\S+)|\/dev\/null)$/.exec(lines[i++]);
    const path = next?.[2] ?? old?.[2];
    if (!old || !next || !path || !filePath.test(path) || sensitive.test(path) || path.length > 240 ||
        (old[2] && next[2] && old[2] !== next[2]) || (git && (git[1] !== path || git[2] !== path)) || files.has(path)) throw invalid();
    files.add(path);
    let changed = false;
    while (i < lines.length && lines[i].startsWith('@@ ')) {
      const header = /^@@ -\d{1,9}(?:,(\d{1,9}))? \+\d{1,9}(?:,(\d{1,9}))? @@(?: .*)?$/.exec(lines[i++]);
      if (!header) throw invalid();
      let before = Number(header[1] ?? 1), after = Number(header[2] ?? 1);
      while (before || after) {
        const prefix = lines[i++]?.[0];
        if (prefix !== ' ' && prefix !== '+' && prefix !== '-') throw invalid();
        if (prefix !== '+') before--;
        if (prefix !== '-') after--;
        if (before < 0 || after < 0) throw invalid();
        if (prefix !== ' ') changed = true;
        if (lines[i] === '\\ No newline at end of file') i++;
      }
    }
    if (!changed) throw invalid();
  }
}

type ObjectData = Record<string, unknown>;
function object(value: unknown): ObjectData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unexpected GitHub receipt');
  return value as ObjectData;
}
function positiveId(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }

export function makeWorkflow(token: string): WorkflowPort {
  return { async run({ repo, ref }, id, patch, signal) {
    if (!token || !uuid.test(id) || !/^[a-z\d][a-z\d-]{0,38}\/[\w-][\w.-]{0,99}$/i.test(repo) ||
        !/^[\w-][\w./-]{0,199}$/.test(ref) || ref.startsWith('-') || ref.includes('..') ||
        ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) throw new Error('Invalid GitHub workflow configuration');
    checkPatch(patch);
    const stop = AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]);
    const origin = `https://api.github.com/repos/${repo}`;
    const request = async (path: string, method: 'GET' | 'POST', guard: AbortSignal, data?: object): Promise<unknown> => {
      guard.throwIfAborted();
      const response = await fetch(origin + path, {
        method, redirect: 'error', signal: AbortSignal.any([guard, AbortSignal.timeout(12_000)]),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2026-03-10' },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub request failed (HTTP ${response.status})`); }
      if (response.status === 202 || response.status === 204) { await response.body?.cancel(); return null; }
      return await response.json();
    };
    const info = object(await request('', 'GET', stop));
    if (typeof info.full_name !== 'string' || info.full_name.toLowerCase() !== repo.toLowerCase() ||
        !positiveId(info.id) || info.default_branch !== ref) throw new Error('Target is not the configured default branch');
    const canonical = info.full_name;
    const branch = object(await request(`/branches/${encodeURIComponent(ref)}`, 'GET', stop));
    if (branch.protected !== true || branch.name !== ref) throw new Error('GitHub default branch must be protected');
    const workflow = object(await request('/actions/workflows/zenyatta-fix.yml', 'GET', stop));
    if (workflow.path !== workflowPath || workflow.state !== 'active' || !positiveId(workflow.id)) throw new Error('Expected fix workflow is not active');
    const api = `/actions/workflows/${workflow.id}`;
    const head = `zenyatta/fix-${id}`;
    const identity = (run: ObjectData) => run.workflow_id === workflow.id && run.event === 'workflow_dispatch' &&
      (run.path === workflowPath || run.path === `${workflowPath}@${ref}` || run.path === `${workflowPath}@refs/heads/${ref}`) &&
      run.display_title === `Zenyatta fix ${id}` && run.head_branch === ref && object(run.repository).id === info.id;
    let runId: number | undefined;
    let dispatched = false, finished = false;
    try {
      stop.throwIfAborted();
      dispatched = true;
      // Once the POST starts, collect the ID even if the user stops. Do not retry this write.
      const sent = object(await request(`${api}/dispatches`, 'POST', AbortSignal.timeout(12_000), { ref, inputs: { request_id: id, patch } }));
      if (!positiveId(sent.workflow_run_id) || sent.run_url !== `https://api.github.com/repos/${canonical}/actions/runs/${sent.workflow_run_id}`) throw new Error('No dispatch receipt');
      runId = sent.workflow_run_id;
      let parent: string;
      for (;;) {
        const run = object(await request(`/actions/runs/${runId}`, 'GET', stop));
        if (run.id !== runId || !identity(run) || run.run_attempt !== 1 || typeof run.head_sha !== 'string' || !/^[a-f0-9]{40}$/.test(run.head_sha)) {
          runId = undefined;
          throw new Error('Unrecognized workflow run');
        }
        if (run.status === 'completed') {
          finished = true;
          if (run.conclusion !== 'success') throw new Error(`GitHub fix run ${runId} did not pass; check Actions before any new request`);
          parent = run.head_sha;
          break;
        }
        await delay(5_000, undefined, { signal: stop });
      }
      const params = new URLSearchParams({ state: 'open', base: ref, head: `${canonical.split('/')[0]}:${head}`, per_page: '2' });
      const result = await request(`/pulls?${params}`, 'GET', stop);
      if (!Array.isArray(result) || result.length !== 1) throw new Error('No unique open PR for this run');
      const pr = object(result[0]), base = object(pr.base), source = object(pr.head);
      const url = `https://github.com/${canonical}/pull/${pr.number}`;
      if (!positiveId(pr.number) || pr.html_url !== url || pr.state !== 'open' || base.ref !== ref || source.ref !== head ||
          object(base.repo).id !== info.id || object(source.repo).id !== info.id || object(pr.user).login !== 'github-actions[bot]' ||
          typeof source.sha !== 'string' || !/^[0-9a-f]{40}$/.test(source.sha)) throw new Error('PR identity mismatch');
      // A writer can copy the digest into another commit message. Bind the current PR head to the SHA
      // recorded by the successful publish step on the immutable run attempt, not just the branch name.
      const jobs = object(await request(`/actions/runs/${runId}/attempts/1/jobs?per_page=2`, 'GET', stop)).jobs;
      const job = Array.isArray(jobs) && jobs.length === 1 ? object(jobs[0]) : undefined;
      if (!job || job.run_id !== runId || job.head_sha !== parent || job.conclusion !== 'success' || !Array.isArray(job.steps) ||
          !job.steps.some(step => { const s = object(step); return s.name === `Publish tested commit ${source.sha}` && s.conclusion === 'success'; })) throw new Error('PR no longer points to the tested fix');
      const commit = object(await request(`/git/commits/${source.sha}`, 'GET', stop));
      const digest = createHash('sha256').update(patch).digest('hex');
      if (commit.sha !== source.sha || !Array.isArray(commit.parents) || commit.parents.length !== 1 || object(commit.parents[0]).sha !== parent ||
          typeof commit.message !== 'string' || commit.message.trimEnd() !== `Zenyatta fix ${id}\n\nPatch-SHA256: ${digest}`) throw new Error('PR no longer points to the tested fix');
      stop.throwIfAborted();
      return url;
    } catch (error) {
      if (dispatched && !finished && stop.aborted) {
        // No replay, even if the POST response was lost. Only cancel an identified run.
        const cleanup = AbortSignal.timeout(8_000);
        try {
          if (!runId) {
            const params = new URLSearchParams({ event: 'workflow_dispatch', branch: ref, per_page: '100' });
            const list = object(await request(`${api}/runs?${params}`, 'GET', cleanup)).workflow_runs;
            const matches = Array.isArray(list) ? list.map(object).filter(identity) : [];
            if (matches.length === 1 && positiveId(matches[0].id)) runId = matches[0].id;
          }
          if (runId) await request(`/actions/runs/${runId}/cancel`, 'POST', cleanup);
        } catch { /* GitHub can accept, finish, or cancel before acknowledgement. Never claim rollback. */ }
      }
      if (!finished && dispatched) throw new Error(`GitHub run state unknown (${id}); check Actions; do not redispatch`);
      throw error;
    }
  } };
}
