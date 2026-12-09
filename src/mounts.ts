import { open } from 'node:fs/promises';

// Docker's project collection is a fixed destination, not an arbitrary container path.
export const MOUNT_ROOT = '/projects';
type Policy = (folder: string) => string | undefined; // mount ID, never the bind source
const denyAll: Policy = () => undefined;
const invalid = () => new Error('Cannot verify project mounts.');
const MAX_INFO = 1024 * 1024;

function decodePath(path: string): string {
  if (!path.startsWith('/') || /\\(?!040|011|012|134)/.test(path)) throw invalid();
  return path.replace(/\\(040|011|012|134)/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
}

// Proc/sysfs and other kernel interfaces can present sensitive data as ordinary files.
// Accept ordinary data filesystems only. The operator must still audit the bind source;
// mountinfo identifies a filesystem-relative root, not a canonical path on the host.
function dataTree(type: string, root: string): boolean {
  return (
    /^(?:ext[234]|xfs|btrfs|zfs|f2fs|overlay|tmpfs|virtiofs|9p|fuse\.(?:virtiofs|grpcfuse|osxfs))$/.test(
      type
    ) &&
    !/^\/(?:$|(?:Users|home)(?:\/[^/]+)?$|(?:root|tmp|var|private|private\/tmp|mnt|media|opt|srv|usr|run)$|(?:etc|private\/etc|dev|proc|sys|boot|run\/secrets)(?:\/|$))/.test(
      root
    ) &&
    !/(?:^|\/)(?:\.(?:aws|azure|docker|gnupg|kube|ssh)|credentials?|secrets?|keyrings?)(?:\/|$)/i.test(root)
  );
}

export function parseProjectMounts(text: string): Policy {
  if (!text.endsWith('\n') || text.length > MAX_INFO) throw invalid();
  type Mount = { id: string; parent: string; eligible: boolean; device: string; sourceRoot: string };
  const direct = new Map<string, Mount | undefined>(),
    nested = new Set<string>();
  const ids = new Set<string>();
  // An operator can accidentally bind a private volume a second time under a
  // harmless alias. Compare backing device and filesystem-relative paths, not names.
  const privateRoots: { device: string; sourceRoot: string }[] = [];
  let rootID: string | undefined;
  for (const line of text.slice(0, -1).split('\n')) {
    const fields = line.split(' '),
      sep = fields.length - 4;
    if (
      sep < 6 ||
      fields[sep] !== '-' ||
      fields.indexOf('-') !== sep ||
      fields.includes('') ||
      !/^\d+$/.test(fields[0]!) ||
      ids.has(fields[0]!) ||
      !/^\d+$/.test(fields[1]!) ||
      !/^\d+:\d+$/.test(fields[2]!)
    )
      throw invalid();
    ids.add(fields[0]!);
    const sourceRoot = decodePath(fields[3]!),
      point = decodePath(fields[4]!);
    const options = fields[5]!.split(',');
    if (options.includes('ro') === options.includes('rw')) throw invalid();
    if (point === '/') {
      if (rootID) throw invalid();
      rootID = fields[0];
    }
    if (point === '/credentials' || point === '/data' || point === '/run/secrets') {
      if (privateRoots.length === 3) throw invalid(); // unexpected stacking; keep overlap checks bounded
      privateRoots.push({ device: fields[2]!, sourceRoot });
    }
    if (point !== MOUNT_ROOT && !point.startsWith(MOUNT_ROOT + '/')) continue;
    const relative = point.slice(MOUNT_ROOT.length + 1),
      slash = relative.indexOf('/');
    if (slash !== -1) {
      nested.add(relative.slice(0, slash));
      continue;
    }
    // Stacked mounts with the same destination are ambiguous. Refuse them rather
    // than depending on record order. A writable child overrides a read-only parent.
    direct.set(
      relative,
      direct.has(relative)
        ? undefined
        : {
            id: fields[0]!,
            parent: fields[1]!,
            eligible: options.includes('ro') && dataTree(fields[sep + 1]!, sourceRoot),
            device: fields[2]!,
            sourceRoot,
          }
    );
  }
  if (!rootID) throw invalid();
  for (const mount of direct.values()) {
    if (
      mount?.eligible &&
      privateRoots.some(
        (p) =>
          p.device === mount.device &&
          (p.sourceRoot === '/' ||
            p.sourceRoot === mount.sourceRoot ||
            p.sourceRoot.startsWith(mount.sourceRoot + '/') ||
            mount.sourceRoot.startsWith(p.sourceRoot + '/'))
      )
    ) {
      mount.eligible = false;
    }
  }
  const collection = direct.get('');
  if (direct.has('') && collection?.parent !== rootID) return denyAll;
  const parentID = collection?.id ?? rootID;
  return (folder) => {
    if (nested.has(folder)) return;
    if (!direct.has(folder)) return collection?.eligible ? collection.id : undefined;
    const child = direct.get(folder);
    return child?.eligible && child.parent === parentID ? child.id : undefined;
  };
}

// Bind mounts of the same inode can have different permissions. dev/ino alone
// cannot establish which mount the open directory descriptor actually pins.
export async function matchesMount(fd: number, id: string): Promise<boolean> {
  const info = await open(`/proc/self/fdinfo/${fd}`, 'r');
  try {
    const bytes = Buffer.allocUnsafe(512);
    const { bytesRead } = await info.read(bytes, 0, bytes.length, null);
    return /^mnt_id:\s*(\d+)$/m.exec(bytes.toString('ascii', 0, bytesRead))?.[1] === id;
  } finally {
    await info.close();
  }
}

export async function projectMounts(check: () => void): Promise<Policy> {
  if (process.platform !== 'linux') return denyAll;
  try {
    const fd = await open('/proc/self/mountinfo', 'r');
    try {
      // procfs reports size zero; do not use stat.size or an unbounded readFile().
      const chunk = Buffer.allocUnsafe(16 * 1024),
        decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '',
        total = 0;
      for (;;) {
        check();
        const { bytesRead } = await fd.read(chunk, 0, chunk.length, null);
        if (!bytesRead) return parseProjectMounts(text + decoder.decode());
        if ((total += bytesRead) > MAX_INFO) return denyAll;
        text += decoder.decode(chunk.subarray(0, bytesRead), { stream: true });
      }
    } finally {
      await fd.close();
    }
  } catch {
    check(); // Preserve cancellation and deadlines; filesystem/parser failures deny every mount.
    return denyAll;
  }
}
