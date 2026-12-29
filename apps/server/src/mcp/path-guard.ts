import path from 'node:path';
import { NfLiveError } from '../nf-live-client';
import { authorizedRequest, unwrapArray, type McpToolContext } from './types';

export type PathFlavor = 'posix' | 'win32';

export interface ValidatedPath {
  canonicalPath: string;
  parentDir: string;
  name: string;
  relPosix: string;
  flavor: PathFlavor;
}

export function detectFlavor(cwd: string): PathFlavor {
  return /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\') ? 'win32' : 'posix';
}

function libFor(flavor: PathFlavor) {
  return flavor === 'win32' ? path.win32 : path.posix;
}

const SECRET_BASENAME_RE = /^(?:\.env(?:\.(?!example$).+)?|id_rsa|id_ed25519|id_dsa|id_ecdsa|seal\.key|settings\.json|hub\.sqlite(?:-wal|-shm)?|dot-mcp\.sqlite(?:-wal|-shm)?|credentials\.json|\.npmrc|\.pypirc|\.netrc)$/i;
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|keystore)$/i;

export function isBlockedSecretOrGitPath(candidate: string): 'git-internal' | 'secret-path' | null {
  const segments = candidate.split(/[\\/]/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git') return 'git-internal';
    if (lower === '.ssh' || lower === '.gnupg' || lower === '.aws') return 'secret-path';
  }
  const base = segments[segments.length - 1] ?? '';
  if (!base) return null;
  if (SECRET_BASENAME_RE.test(base) || SECRET_EXT_RE.test(base)) return 'secret-path';
  return null;
}

export function isContainedLexically(root: string, candidate: string, flavor: PathFlavor): boolean {
  const p = libFor(flavor);
  const r = flavor === 'win32' ? p.resolve(root).toLowerCase() : p.resolve(root);
  const c = flavor === 'win32' ? p.resolve(candidate).toLowerCase() : p.resolve(candidate);
  const rel = p.relative(r, c);
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

export function resolveAndContainPath(
  cwd: string,
  rawTarget: string,
  allowedRootPrefixes: readonly string[] = [],
  opts: { allowRoot?: boolean } = {},
): ValidatedPath {
  const trimmedCwd = cwd.trim();
  const trimmedTarget = rawTarget.trim();
  if (!trimmedCwd) throw new NfLiveError('PATH_REFUSED', 403, '会话未配置工作区根目录 cwd');
  if (!trimmedTarget || trimmedTarget.includes('\0') || /[\x01-\x1f]/.test(trimmedTarget)) {
    throw new NfLiveError('PATH_REFUSED', 403, '路径为空或包含非法控制字符');
  }

  const flavor = detectFlavor(trimmedCwd);
  const p = libFor(flavor);
  const normRoot = p.resolve(trimmedCwd);

  if (allowedRootPrefixes.length > 0) {
    const prefixAllowed = allowedRootPrefixes.some(prefix => isContainedLexically(prefix, normRoot, flavor));
    if (!prefixAllowed) {
      throw new NfLiveError('PATH_REFUSED', 403, '当前会话工作区 cwd 不在该实例允许的根路径白名单内');
    }
  }

  // Detect wrong-flavor absolute escape (e.g., Windows drive path on POSIX root or UNC path).
  if (flavor === 'posix' && (/^[A-Za-z]:[\\/]/.test(trimmedTarget) || trimmedTarget.startsWith('\\\\'))) {
    throw new NfLiveError('PATH_REFUSED', 403, '路径格式与工作区不一致，已拒绝');
  }

  const resolved = p.isAbsolute(trimmedTarget) ? p.resolve(trimmedTarget) : p.resolve(normRoot, trimmedTarget);
  const rel = p.relative(normRoot, resolved);
  const relCompare = flavor === 'win32' ? rel.toLowerCase() : rel;
  if (relCompare === '..' || relCompare.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) {
    throw new NfLiveError('PATH_REFUSED', 403, `路径越界：必须位于会话工作区 ${normRoot} 内`);
  }
  if (rel === '' && !opts.allowRoot) {
    throw new NfLiveError('PATH_REFUSED', 403, '禁止对工作区根目录本身执行该操作');
  }

  const blocked = isBlockedSecretOrGitPath(resolved) ?? isBlockedSecretOrGitPath(trimmedTarget);
  if (blocked === 'git-internal') {
    throw new NfLiveError('PATH_REFUSED', 403, '禁止操作 .git 目录内部文件');
  }
  if (blocked === 'secret-path') {
    throw new NfLiveError('PATH_REFUSED', 403, '禁止操作凭据或敏感配置文件');
  }

  return {
    canonicalPath: resolved,
    parentDir: p.dirname(resolved),
    name: p.basename(resolved),
    relPosix: rel.split(p.sep).join('/'),
    flavor,
  };
}

export function validateReadOnlyPath(
  rawTarget: string,
  allowedRootPrefixes: readonly string[] = [],
): string {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.includes('\0') || /[\x01-\x1f]/.test(trimmed)) {
    throw new NfLiveError('PATH_REFUSED', 403, '路径为空或包含非法控制字符');
  }
  const flavor = detectFlavor(trimmed);
  const p = libFor(flavor);
  if (!p.isAbsolute(trimmed)) {
    throw new NfLiveError('PATH_REFUSED', 403, '未指定 sessionId 时必须提供绝对路径');
  }
  const resolved = p.resolve(trimmed);

  const blocked = isBlockedSecretOrGitPath(resolved) ?? isBlockedSecretOrGitPath(trimmed);
  if (blocked === 'git-internal') {
    throw new NfLiveError('PATH_REFUSED', 403, '禁止读取 .git 目录内部文件');
  }
  if (blocked === 'secret-path') {
    throw new NfLiveError('PATH_REFUSED', 403, '禁止读取凭据或敏感配置文件');
  }

  if (allowedRootPrefixes.length === 0) {
    throw new NfLiveError(
      'PATH_REFUSED',
      403,
      '未指定 sessionId 且该实例未配置允许的根路径白名单 (allowedRootPrefixes)，拒绝无作用域绝对路径读取',
    );
  }
  const matchedPrefix = allowedRootPrefixes.find(
    prefix => detectFlavor(prefix) === flavor && isContainedLexically(prefix, resolved, flavor),
  );
  if (!matchedPrefix) {
    throw new NfLiveError('PATH_REFUSED', 403, '目标路径不在该实例允许的根路径白名单内');
  }
  return resolved;
}

export function validateReadOnlyPathWithRoot(
  rawTarget: string,
  allowedRootPrefixes: readonly string[] = [],
): { rootPrefix: string; validated: ValidatedPath } {
  const resolved = validateReadOnlyPath(rawTarget, allowedRootPrefixes);
  const flavor = detectFlavor(resolved);
  const rootPrefix = allowedRootPrefixes.find(
    prefix => detectFlavor(prefix) === flavor && isContainedLexically(prefix, resolved, flavor),
  )!;
  const validated = resolveAndContainPath(rootPrefix, resolved, allowedRootPrefixes, { allowRoot: true });
  return { rootPrefix, validated };
}

export interface BrowseEntry {
  name: string;
  path?: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number | null;
}

function normalizeBrowseEntries(raw: unknown): BrowseEntry[] {
  const items = unwrapArray(raw, ['entries', 'items', 'files', 'children']);
  return items.map(item => {
    const o = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const type = String(o.type ?? o.kind ?? '').toLowerCase();
    const isSymlink = Boolean(
      o.isSymlink === true ||
      o.symlink === true ||
      o.isSymbolicLink === true ||
      type === 'symlink' ||
      type === 'link' ||
      (typeof o.linkTarget === 'string' && o.linkTarget.length > 0),
    );
    const isDir = Boolean(o.isDir === true || o.isDirectory === true || type === 'dir' || type === 'directory');
    const size = typeof o.size === 'number' && Number.isFinite(o.size) ? o.size : null;
    return {
      name: String(o.name ?? ''),
      path: typeof o.path === 'string' ? o.path : undefined,
      isDir,
      isSymlink,
      size,
    };
  });
}

function matchEntryName(entryName: string, targetName: string, flavor: PathFlavor): boolean {
  return flavor === 'win32' ? entryName.toLowerCase() === targetName.toLowerCase() : entryName === targetName;
}

/**
 * Verifies via the target NarraFork instance's `/api/fs/browse` API that NO segment
 * from `cwd` down to `canonicalPath` is a symlink escaping or hiding the real target.
 */
export async function inspectAncestorsAndEntry(
  ctx: McpToolContext,
  selector: string,
  cwd: string,
  validated: ValidatedPath,
  opts: { requireTargetExists?: boolean; rejectSymlinkTarget?: boolean } = {},
): Promise<{ exists: boolean; entry: BrowseEntry | null }> {
  const p = libFor(validated.flavor);
  const parts = validated.relPosix ? validated.relPosix.split('/').filter(Boolean) : [];
  let currentDir = p.resolve(cwd);

  for (let i = 0; i < parts.length; i++) {
    const segment = parts[i]!;
    const isLast = i === parts.length - 1;
    let browseRaw: unknown;
    try {
      const res = await authorizedRequest<unknown>(
        ctx, selector, 'read', 'GET',
        `/api/fs/browse?path=${encodeURIComponent(currentDir)}&showHidden=1`,
      );
      browseRaw = res.data;
    } catch (err) {
      if (err instanceof NfLiveError && err.code === 'NOT_FOUND' && !isLast && !opts.requireTargetExists) {
        return { exists: false, entry: null };
      }
      throw err;
    }
    const entries = normalizeBrowseEntries(browseRaw);
    const hit = entries.find(e => matchEntryName(e.name, segment, validated.flavor)) ?? null;
    if (!hit) {
      if (isLast && opts.requireTargetExists) {
        throw new NfLiveError('NOT_FOUND', 404, `目标不存在: ${validated.canonicalPath}`);
      }
      return { exists: false, entry: null };
    }
    if (hit.isSymlink && (!isLast || opts.rejectSymlinkTarget !== false)) {
      throw new NfLiveError('SYMLINK_REFUSED', 403, `拒绝符号链接路径或符号链接祖先: ${segment}`);
    }
    if (isLast) return { exists: true, entry: hit };
    if (!hit.isDir) {
      throw new NfLiveError('PATH_REFUSED', 403, `祖先路径不是目录: ${segment}`);
    }
    currentDir = p.join(currentDir, segment);
  }
  return { exists: true, entry: { name: p.basename(cwd), isDir: true, isSymlink: false, size: null } };
}

export async function isDirectoryEmpty(
  ctx: McpToolContext,
  selector: string,
  dirPath: string,
): Promise<boolean> {
  const res = await authorizedRequest<unknown>(
    ctx, selector, 'read', 'GET',
    `/api/fs/browse?path=${encodeURIComponent(dirPath)}&showHidden=1`,
  );
  return normalizeBrowseEntries(res.data).length === 0;
}

export function validateSimpleEntryName(rawName: string): string {
  const name = rawName.trim();
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name) || /[\x01-\x1f]/.test(name)) {
    throw new NfLiveError('PATH_REFUSED', 403, `非法文件/目录名: ${rawName}`);
  }
  const blocked = isBlockedSecretOrGitPath(name);
  if (blocked) throw new NfLiveError('PATH_REFUSED', 403, `禁止使用敏感或 .git 名称: ${name}`);
  return name;
}

/** Compact unified line diff for dry-run previews (no external dependency). */
export function buildCompactDiff(oldText: string, newText: string, label: string, maxLines = 120): string {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  if (start > oldEnd && start > newEnd) return `--- ${label}\n+++ ${label}\n(no changes)`;
  const out: string[] = [`--- a/${label}`, `+++ b/${label}`, `@@ -${start + 1},${oldEnd - start + 1} +${start + 1},${newEnd - start + 1} @@`];
  for (let i = start; i <= oldEnd && out.length < maxLines; i++) out.push(`-${oldLines[i]}`);
  for (let i = start; i <= newEnd && out.length < maxLines; i++) out.push(`+${newLines[i]}`);
  if (out.length >= maxLines) out.push('...(diff truncated)');
  return out.join('\n');
}
