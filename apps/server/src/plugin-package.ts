import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pluginPackageInfoSchema, releaseVersionSchema, type PluginPackageInfo } from '@nf-hub/protocol';
import type { Config } from './config';

const PACKAGE_FILENAME_RE = /^(?:local\.nf-hub\.connector|connector)-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)\.nfplugin$/;
export const PLUGIN_ASSET_PREFIX = '/_nf-workbench-assets/';

export type ResolvedPluginPackage = PluginPackageInfo & {
  localFilePath: string | null;
};

const UNAVAILABLE_PACKAGE: ResolvedPluginPackage = Object.freeze({
  available: false,
  version: null,
  filename: null,
  downloadPath: null,
  sha256: null,
  size: null,
  localFilePath: null,
});

let digestCache: { key: string; sha256: string } | null = null;

function safeRegularFileInDir(rootDir: string, filename: string): { path: string; size: number; fingerprintKey: string } | null {
  if (!PACKAGE_FILENAME_RE.test(filename)) return null;
  try {
    if (!existsSync(rootDir)) return null;
    const base = realpathSync(rootDir);
    const candidate = realpathSync(resolve(base, filename));
    const rel = relative(base, candidate);
    if (!rel || isAbsolute(rel) || rel !== filename || rel.includes(sep) || rel.startsWith('..')) return null;
    const st = statSync(candidate);
    if (!st.isFile() || st.size <= 0 || st.size > 32 * 1024 * 1024) return null;
    return { path: candidate, size: st.size, fingerprintKey: `${candidate}:${st.ino}:${st.size}:${st.mtimeMs}` };
  } catch {
    return null;
  }
}

function sha256OfFile(filePath: string, fingerprintKey: string): string {
  if (digestCache?.key === fingerprintKey) return digestCache.sha256;
  const sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  digestCache = { key: fingerprintKey, sha256 };
  return sha256;
}

function parseExternalDownloadUrl(rawUrl: string): { downloadPath: string; filename: string; fileVersion: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(PLUGIN_ASSET_PREFIX)) {
    const rest = trimmed.slice(PLUGIN_ASSET_PREFIX.length);
    const match = PACKAGE_FILENAME_RE.exec(rest);
    if (!match || rest.includes('/')) return null;
    return { downloadPath: `${PLUGIN_ASSET_PREFIX}${rest}`, filename: rest, fileVersion: match[1]! };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const lastSeg = parsed.pathname.split('/').pop() ?? '';
    const match = PACKAGE_FILENAME_RE.exec(lastSeg);
    if (!match) return null;
    return { downloadPath: parsed.toString(), filename: lastSeg, fileVersion: match[1]! };
  } catch {
    return null;
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0]!.split('.').map(Number);
  const pb = b.split(/[-+]/)[0]!.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

export function resolvePluginPackage(config: Pick<Config, 'pluginAssetsDir' | 'pluginDownloadUrl' | 'pluginDownloadVersion'>): ResolvedPluginPackage {
  const externalInfo = config.pluginDownloadUrl ? parseExternalDownloadUrl(config.pluginDownloadUrl) : null;
  const configuredVer = config.pluginDownloadVersion ? releaseVersionSchema.safeParse(config.pluginDownloadVersion) : null;

  // 1. Check local allowlisted pluginAssetsDir (manifest first, then exact allowlisted .nfplugin artifact)
  try {
    if (existsSync(config.pluginAssetsDir)) {
      const base = realpathSync(config.pluginAssetsDir);
      const manifestCandidate = resolve(base, 'plugin-manifest.json');
      if (existsSync(manifestCandidate)) {
        const realManifest = realpathSync(manifestCandidate);
        if (relative(base, realManifest) === 'plugin-manifest.json' && statSync(realManifest).isFile()) {
          const parsed = JSON.parse(readFileSync(realManifest, 'utf8')) as {
            version?: unknown;
            filename?: unknown;
            sha256?: unknown;
            size?: unknown;
          };
          if (typeof parsed.filename === 'string' && typeof parsed.version === 'string') {
            const match = PACKAGE_FILENAME_RE.exec(parsed.filename);
            const verOk = releaseVersionSchema.safeParse(parsed.version);
            const file = match && verOk.success && match[1] === verOk.data ? safeRegularFileInDir(base, parsed.filename) : null;
            if (file) {
              const sha256 = sha256OfFile(file.path, file.fingerprintKey);
              if (
                (parsed.size === undefined || parsed.size === file.size) &&
                (parsed.sha256 === undefined || parsed.sha256 === sha256)
              ) {
                const downloadPath = externalInfo && externalInfo.filename === parsed.filename
                  ? externalInfo.downloadPath
                  : `${PLUGIN_ASSET_PREFIX}${parsed.filename}`;
                return {
                  available: true,
                  version: verOk.data!,
                  filename: parsed.filename,
                  downloadPath,
                  sha256,
                  size: file.size,
                  localFilePath: file.path,
                };
              }
            }
          }
        }
      }

      // Fallback: inspect exact allowlisted .nfplugin files directly inside pluginAssetsDir
      const candidates = readdirSync(base)
        .map(name => {
          const match = PACKAGE_FILENAME_RE.exec(name);
          const ver = match ? releaseVersionSchema.safeParse(match[1]) : null;
          return match && ver?.success ? { filename: name, version: ver.data } : null;
        })
        .filter((x): x is { filename: string; version: string } => x !== null)
        .sort((a, b) => compareSemver(b.version, a.version));

      for (const item of candidates) {
        const file = safeRegularFileInDir(base, item.filename);
        if (!file) continue;
        const sha256 = sha256OfFile(file.path, file.fingerprintKey);
        const downloadPath = externalInfo && externalInfo.filename === item.filename
          ? externalInfo.downloadPath
          : `${PLUGIN_ASSET_PREFIX}${item.filename}`;
        return {
          available: true,
          version: item.version,
          filename: item.filename,
          downloadPath,
          sha256,
          size: file.size,
          localFilePath: file.path,
        };
      }
    }
  } catch {
    // Fall through to explicit external proxy config or unavailable state
  }

  // 2. External reverse-proxy / CDN hosted plugin package (when explicitly configured)
  if (externalInfo) {
    const version = configuredVer?.success ? configuredVer.data : externalInfo.fileVersion;
    if (releaseVersionSchema.safeParse(version).success && externalInfo.fileVersion === version) {
      return {
        available: true,
        version,
        filename: externalInfo.filename,
        downloadPath: externalInfo.downloadPath,
        sha256: null,
        size: null,
        localFilePath: null,
      };
    }
  }

  return UNAVAILABLE_PACKAGE;
}

export function publicPluginPackageInfo(config: Pick<Config, 'pluginAssetsDir' | 'pluginDownloadUrl' | 'pluginDownloadVersion'>): PluginPackageInfo {
  const { localFilePath: _local, ...info } = resolvePluginPackage(config);
  return pluginPackageInfoSchema.parse(info);
}
