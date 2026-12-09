import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join, parse, resolve } from 'node:path';
import type { Args } from './contracts.ts';
import { matchesMount, MOUNT_ROOT, projectMounts } from './mounts.ts';

type Tool = 'list_files' | 'search_files' | 'read_file';
const MAX_FILE = 256 * 1024, MAX_WORK = 4 * 1024 * 1024, MAX_ENTRIES = 2048;
const MAX_DEPTH = 16, MAX_ROWS = 100, MAX_CHARS = 12_000, MAX_LINE = 420;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const excluded: Record<string, true> = {
  node_modules: true, bower_components: true, vendor: true, third_party: true, dist: true,
  build: true, target: true, out: true, coverage: true, __pycache__: true, venv: true, pods: true,
  deriveddata: true, secrets: true, private: true, keys: true, keyrings: true, netrc: true,
  npmrc: true, yarnrc: true, ssh: true, gnupg: true,
};
const sensitiveName = /(?:^|[._ -])(?:secrets?|credentials?|passwords?|passwd|tokens?|api[-_]?keys?|private[-_]?keys?|keystores?|keychains?|service[-_]?accounts?|kubeconfig|authinfo|auth|shadow|env|id_(?:rsa|dsa|ed25519|ecdsa|xmss)|authorized_keys|known_hosts)(?:$|[._ -])/i;
const sensitiveExtension = /\.(?:pem|key|p12|pfx|p7b|p8|pkcs12|jks|gpg|asc|kdbx?|ovpn|der|crt|cer|pub|ppk|mobileprovision|tfstate|tfvars|keyring|sqlite3?|db|bak|swp)(?:\.|$)/i;
const privateMaterial = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY(?: BLOCK)?|CERTIFICATE|PGP SECRET KEY BLOCK)-----|"private_key"\s*:\s*"[^"\s]+|^PuTTY-User-Key-File-/m;
// Filenames alone don't protect a key pasted into a README or plain config.
const credentialLiteral = /\b(?:ssh-(?:rsa|ed25519) [A-Za-z0-9+/]{32,}|gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-)?[A-Za-z0-9_-]{32,})|\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|secret[_-]?access[_-]?key|password)["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i;
const decoder = new TextDecoder('utf-8', { fatal: true });
class ProjectError extends Error {}
const denied = () => new ProjectError('Project path is unavailable or excluded.');
function allowed(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && !name.startsWith('.') &&
    !/[\\/:\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u.test(name) && !name.endsWith('~') &&
    !Object.hasOwn(excluded, name.toLowerCase()) && !sensitiveName.test(name) && !sensitiveExtension.test(name);
}
function segments(value: unknown, required: boolean): string[] {
  if (!required && (value === undefined || value === '.')) return [];
  if (typeof value !== 'string' || value.length > 1024) throw denied();
  const parts = value.split('/');
  if (parts.length > MAX_DEPTH || !parts.every(allowed)) throw denied();
  return parts;
}
function positive(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new ProjectError('Expected a positive line number or count.');
  return value;
}
function checkUntil(signal?: AbortSignal) {
  const deadline = performance.now() + 5000;
  return () => {
    if (signal?.aborted) throw new DOMException('Project operation cancelled.', 'AbortError');
    if (performance.now() >= deadline) throw new ProjectError('Project operation timed out; results are incomplete.');
  };
}
function publicError(error: unknown): Error {
  if (error instanceof ProjectError || (error instanceof DOMException && error.name === 'AbortError')) return error;
  return denied(); // Node's filesystem errors include the absolute path.
}
function collectionPath(root: string): string {
  const path = resolve(root);
  if (!root || path === parse(path).root || (process.env.ZEN_REQUIRE_RO_MOUNTS !== undefined && path !== MOUNT_ROOT)) throw denied();
  return path;
}
function same(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino; }

type Directory = { path: string; lookup: string; fd: number; id: BigIntStats; parent: Directory | undefined };
type Check = () => void;
async function verify(dir: Directory, check: Check): Promise<void> {
  check();
  // On Linux child opens are relative to held directory descriptors. The identity
  // checks also reject renamed/detached trees. macOS lacks /proc/self/fd: check
  // every component on both sides of I/O as well as the opened file's identity.
  if (dir.parent) await verify(dir.parent, check);
  if (!same(await lstat(dir.path, { bigint: true }), dir.id)) throw denied();
}
async function directory<T>(parent: Directory | undefined, name: string, check: Check,
  use: (dir: Directory) => Promise<T>): Promise<T> {
  if (parent) await verify(parent, check);
  check();
  const path = parent ? join(parent.path, name) : name;
  const handle = await open(parent ? join(parent.lookup, name) : path, flags | constants.O_DIRECTORY);
  try {
    const id = await handle.stat({ bigint: true });
    if (!id.isDirectory()) throw denied();
    const dir = { path, fd: handle.fd, id, parent, lookup: process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : path };
    await verify(dir, check);
    const result = await use(dir);
    await verify(dir, check);
    return result;
  } finally { await handle.close(); }
}

export async function projectInventory(root: string): Promise<{ candidates: string[]; blockedMounts: string[] }> {
  const result: { candidates: string[]; blockedMounts: string[] } = { candidates: [], blockedMounts: [] };
  if (!root) return result;
  const check = checkUntil();
  try {
    const path = collectionPath(root);
    // Only absence of the collection itself means "nothing mounted".
    try { await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
      throw error;
    }
    return await directory(undefined, path, check, async dir => {
      const mounts = process.env.ZEN_REQUIRE_RO_MOUNTS !== undefined ? await projectMounts(check) : undefined;
      let scanned = 0;
      for await (const e of await opendir(dir.lookup)) {
        check();
        if (++scanned > MAX_ENTRIES) throw new ProjectError('Project collection is too large to enumerate.');
        if (e.isDirectory() && allowed(e.name) && (await lstat(join(dir.lookup, e.name))).isDirectory()) {
          (mounts && !mounts(e.name) ? result.blockedMounts : result.candidates).push(e.name);
        }
      }
      result.candidates.sort();
      result.blockedMounts.sort();
      return result;
    });
  } catch (error) { throw publicError(error); }
}

export async function projectCandidates(root: string): Promise<string[]> {
  return (await projectInventory(root)).candidates;
}

class Scan {
  entries = 0;
  remaining = MAX_WORK;
  chars = 0;
  rows: string[] = [];
  clipped = false;
  stopped = false;
  add(row: string): void {
    if (this.chars + row.length + 1 > MAX_CHARS || this.rows.length >= MAX_ROWS) { this.stop(); return; }
    this.rows.push(row);
    this.chars += row.length + 1;
  }
  stop(): void { this.clipped = this.stopped = true; }
}

async function textFile(parent: Directory, name: string, prior: BigIntStats, scan: Scan, check: Check): Promise<string | undefined> {
  if (!prior.isFile() || prior.nlink !== 1n || prior.size > BigInt(MAX_FILE)) return;
  const size = Number(prior.size);
  if (size > scan.remaining) { scan.stop(); return; }
  await verify(parent, check);
  const path = join(parent.lookup, name);
  const handle = await open(path, flags);
  try {
    const unchanged = (info: BigIntStats) => same(prior, info) && info.nlink === 1n && info.size === prior.size && info.ctimeNs === prior.ctimeNs;
    if (!unchanged(await handle.stat({ bigint: true }))) throw denied();
    scan.remaining -= size;
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      check();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(64 * 1024, size - offset), offset);
      if (!bytesRead) throw denied();
      offset += bytesRead;
    }
    if (!unchanged(await lstat(path, { bigint: true }))) throw denied();
    await verify(parent, check);
    let text: string;
    try { text = decoder.decode(bytes); } catch { return; }
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) && !privateMaterial.test(text) && !credentialLiteral.test(text)) return text;
  } finally { await handle.close(); }
}

function excerpt(line: string, match: number): string {
  if (line.length <= MAX_LINE) return line;
  const from = Math.max(0, Math.min(match - 64, line.length - MAX_LINE));
  return `${from ? '…' : ''}${line.slice(from, from + MAX_LINE)}${from + MAX_LINE < line.length ? '…' : ''}`;
}
function lines(text: string, path: string, query: string | undefined, start: number, count: number, scan: Scan, check: Check): void {
  let number = 0;
  for (let pos = 0; pos < text.length;) {
    if ((++number & 255) === 1) check();
    const next = text.indexOf('\n', pos);
    const end = next < 0 ? text.length : next;
    if (number >= start) {
      if (query === undefined && number - start >= count) { scan.clipped = true; break; }
      const line = text.slice(pos, end > pos && text.charCodeAt(end - 1) === 13 ? end - 1 : end);
      const match = query === undefined ? 0 : line.indexOf(query);
      if (match >= 0) {
        scan.add(`${path}:${number}: ${excerpt(line, match)}`);
        if (scan.stopped) break;
      }
    }
    pos = end + 1;
  }
}

export async function runProjectTool(root: string, folder: string, name: Tool, args: Args, signal: AbortSignal): Promise<string> {
  const check = checkUntil(signal);
  try {
    check();
    if (!allowed(folder)) throw denied();
    if (name !== 'read_file' && name !== 'list_files' && name !== 'search_files') throw new ProjectError('Unknown project operation.');
    const parts = segments(args.path, name === 'read_file');
    const query = name === 'search_files' ? args.query : undefined;
    if (name === 'search_files' && (typeof query !== 'string' || !query.length || query.length > 256 || /[\r\n\x00]/.test(query))) {
      throw new ProjectError('Expected a nonempty single-line search string of up to 256 characters.');
    }
    const start = name === 'read_file' ? positive(args.start, 1) : 1;
    const count = name === 'read_file' ? positive(args.count, 60) : 0;
    const scan = new Scan();
    async function walk(dir: Directory, rel: string, depth: number): Promise<void> {
      if (depth >= MAX_DEPTH) { scan.clipped = true; return; }
      const names: string[] = [];
      for await (const e of await opendir(dir.lookup)) {
        check();
        if (++scan.entries > MAX_ENTRIES) { scan.clipped = true; break; }
        if ((e.isFile() || e.isDirectory()) && allowed(e.name)) names.push(e.name);
      }
      await verify(dir, check);
      for (const child of names.sort()) {
        if (scan.stopped) break;
        await visit(dir, child, rel ? `${rel}/${child}` : child, depth + 1, false);
      }
    }
    async function visit(dir: Directory, child: string, rel: string, depth: number, explicit: boolean): Promise<void> {
      check();
      if (rel.length > 1024) { scan.clipped = true; return; }
      const info = await lstat(join(dir.lookup, child), { bigint: true });
      if (info.isDirectory() && name !== 'read_file') {
        if (scan.entries > MAX_ENTRIES && !explicit) { scan.clipped = true; return; }
        await directory(dir, child, check, sub => walk(sub, rel, depth));
        return;
      }
      if (info.isFile() && !(explicit && name === 'list_files')) {
        const text = await textFile(dir, child, info, scan, check);
        if (text !== undefined) {
          if (name === 'list_files') scan.add(rel);
          else lines(text, rel, typeof query === 'string' ? query : undefined, start, count, scan, check);
          return;
        }
      }
      if (explicit) throw denied();
    }
    async function descend(dir: Directory, index: number): Promise<void> {
      if (index === parts.length) await walk(dir, '', 0);
      else if (index === parts.length - 1) await visit(dir, parts[index]!, parts.join('/'), parts.length, true);
      else await directory(dir, parts[index]!, check, sub => descend(sub, index + 1));
    }
    await directory(undefined, collectionPath(root), check, collection => directory(collection, folder, check, async dir => {
      if (process.env.ZEN_REQUIRE_RO_MOUNTS === undefined) return descend(dir, 0);
      const id = (await projectMounts(check))(folder);
      if (!id || !await matchesMount(dir.fd, id)) throw denied();
      await descend(dir, 0);
      // Do not release results after an unmount/remount or a new nested mount.
      if ((await projectMounts(check))(folder) !== id) throw denied();
    }));
    check();
    if (scan.clipped) scan.rows.push('[Results clipped; narrow the path, search, or line range.]');
    if (!scan.rows.length) {
      const scope = parts.join('/') || 'project root';
      return name === 'list_files' ? `No eligible files in ${scope}.` : name === 'search_files' ? `No matching lines in ${scope}.` : `No lines in the requested range of ${scope}.`;
    }
    return scan.rows.join('\n');
  } catch (error) { throw publicError(error); }
}
