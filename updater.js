// ===== ARVX 588 AUTO-UPDATER =====
// Menggantikan watcher.js (seluruh fitur berita WA sudah dihapus).
// Memantau dan memperbarui seluruh library dari npm registry & repositori GitHub resmi pembuatnya.

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const STATE_FILE = path.resolve(__dirname, 'update_state.json');
const PKG_PATH = path.resolve(__dirname, 'package.json');
const FETCH_TIMEOUT_MS = 12000;

export const LIBRARY_SOURCES = [
  { pkg: '@whiskeysockets/baileys', repo: 'WhiskeySockets/Baileys', web: 'https://baileys.wiki', npm: 'https://www.npmjs.com/package/@whiskeysockets/baileys' },
  { pkg: '@hapi/boom', repo: 'hapijs/boom', web: 'https://hapi.dev/module/boom/', npm: 'https://www.npmjs.com/package/@hapi/boom' },
  { pkg: 'axios', repo: 'axios/axios', web: 'https://axios-http.com', npm: 'https://www.npmjs.com/package/axios' },
  { pkg: 'cheerio', repo: 'cheeriojs/cheerio', web: 'https://cheerio.js.org', npm: 'https://www.npmjs.com/package/cheerio' },
  { pkg: 'dotenv', repo: 'motdotla/dotenv', web: 'https://github.com/motdotla/dotenv', npm: 'https://www.npmjs.com/package/dotenv' },
  { pkg: 'file-type', repo: 'sindresorhus/file-type', web: 'https://github.com/sindresorhus/file-type', npm: 'https://www.npmjs.com/package/file-type' },
  { pkg: 'js-yaml', repo: 'nodeca/js-yaml', web: 'https://github.com/nodeca/js-yaml', npm: 'https://www.npmjs.com/package/js-yaml' },
  { pkg: 'node-cache', repo: 'node-cache/node-cache', web: 'https://github.com/node-cache/node-cache', npm: 'https://www.npmjs.com/package/node-cache' },
  { pkg: 'node-webpmux', repo: 'AOMediaCodec/libwebp', web: 'https://www.npmjs.com/package/node-webpmux', npm: 'https://www.npmjs.com/package/node-webpmux' },
  { pkg: 'pino', repo: 'pinojs/pino', web: 'https://getpino.io', npm: 'https://www.npmjs.com/package/pino' },
  { pkg: 'sharp', repo: 'lovell/sharp', web: 'https://sharp.pixelplumbing.com', npm: 'https://www.npmjs.com/package/sharp' },
];

const SOURCE_MAP = new Map(LIBRARY_SOURCES.map((item) => [item.pkg, item]));

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, filePath);
}

function loadState() {
  return readJsonSafe(STATE_FILE, {
    lastCheckAt: 0,
    lastUpdateAt: 0,
    lastRepoSha: '',
    history: [],
  });
}

function saveState(state) {
  try {
    state.history = Array.isArray(state.history) ? state.history.slice(-30) : [];
    writeJsonAtomic(STATE_FILE, state);
  } catch (err) {
    console.error('[updater] Gagal menyimpan update_state.json:', err.message);
  }
}

function parseSemver(version) {
  const clean = String(version || '').trim().replace(/^v/i, '');
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return String(a || '').localeCompare(String(b || ''));
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

export function getInstalledVersion(pkgName) {
  const pkgJsonPath = path.join(__dirname, 'node_modules', ...pkgName.split('/'), 'package.json');
  const data = readJsonSafe(pkgJsonPath, null);
  return data?.version || 'belum terpasang';
}

export function getProjectDependencies() {
  const rootPkg = readJsonSafe(PKG_PATH, {});
  return Object.keys(rootPkg?.dependencies || {});
}

export function getLibraryCatalog() {
  return getProjectDependencies().map((pkg) => {
    const meta = SOURCE_MAP.get(pkg) || {
      pkg,
      repo: '',
      web: `https://www.npmjs.com/package/${pkg}`,
      npm: `https://www.npmjs.com/package/${pkg}`,
    };
    return {
      pkg,
      version: getInstalledVersion(pkg),
      web: meta.web,
      npm: meta.npm,
      repoUrl: meta.repo ? `https://github.com/${meta.repo}` : '',
    };
  });
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'ARVX588-AutoUpdater/2.1',
        'Accept': 'application/json',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLatestFromNpm(pkgName) {
  const encoded = pkgName.startsWith('@')
    ? `@${encodeURIComponent(pkgName.slice(1))}`
    : encodeURIComponent(pkgName);
  const data = await fetchJson(`https://registry.npmjs.org/${encoded}/latest`);
  return {
    version: data?.version || '',
    source: `https://www.npmjs.com/package/${pkgName}`,
    homepage: data?.homepage || '',
  };
}

async function fetchLatestGitHubRelease(repoSlug) {
  if (!repoSlug) return null;
  try {
    const data = await fetchJson(`https://api.github.com/repos/${repoSlug}/releases/latest`);
    return {
      tag: data?.tag_name || '',
      url: data?.html_url || `https://github.com/${repoSlug}/releases`,
      publishedAt: data?.published_at || '',
    };
  } catch {
    return null;
  }
}

export async function checkForUpdates() {
  const deps = getProjectDependencies();
  const results = await Promise.all(
    deps.map(async (pkg) => {
      const current = getInstalledVersion(pkg);
      const meta = SOURCE_MAP.get(pkg);
      try {
        const npmInfo = await fetchLatestFromNpm(pkg);
        const latest = npmInfo.version;
        const isInstalled = current !== 'belum terpasang';
        const hasUpdate = Boolean(
          latest && (!isInstalled || compareSemver(latest, current) > 0)
        );
        const release = hasUpdate && meta?.repo ? await fetchLatestGitHubRelease(meta.repo) : null;
        return {
          pkg,
          current,
          latest: latest || current,
          hasUpdate,
          source: release?.url || meta?.web || npmInfo.source,
          error: null,
        };
      } catch (err) {
        return {
          pkg,
          current,
          latest: current,
          hasUpdate: false,
          source: meta?.web || `https://www.npmjs.com/package/${pkg}`,
          error: err.message,
        };
      }
    })
  );

  const state = loadState();
  state.lastCheckAt = Date.now();
  saveState(state);

  return {
    checkedAt: state.lastCheckAt,
    all: results,
    updates: results.filter((r) => r.hasUpdate),
    errors: results.filter((r) => r.error),
  };
}

export async function checkRepoCommit(repoUrl, branch = 'main') {
  const match = String(repoUrl || '').match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git|\/|$)/i);
  if (!match) return { hasUpdate: false, remoteSha: '', url: '' };
  const owner = match[1];
  const repo = match[2];
  try {
    const data = await fetchJson(`https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`);
    const remoteSha = data?.sha || '';
    const state = loadState();
    const hasUpdate = Boolean(remoteSha && state.lastRepoSha && remoteSha !== state.lastRepoSha);
    if (remoteSha && !state.lastRepoSha) {
      state.lastRepoSha = remoteSha;
      saveState(state);
    }
    return {
      hasUpdate,
      remoteSha,
      previousSha: state.lastRepoSha,
      url: data?.html_url || `https://github.com/${owner}/${repo}/commit/${remoteSha}`,
    };
  } catch (err) {
    return { hasUpdate: false, remoteSha: '', url: '', error: err.message };
  }
}

async function verifyProjectSyntax() {
  await execFileAsync(process.execPath, ['--check', path.join(__dirname, 'index.js')], { cwd: __dirname });
  await execFileAsync(process.execPath, ['--check', path.join(__dirname, 'updater.js')], { cwd: __dirname });
}

export async function applyUpdates(updates) {
  const targets = (updates || [])
    .filter((u) => u?.pkg && /^[a-z0-9@/_.-]+$/i.test(u.pkg))
    .map((u) => `${u.pkg}@latest`);

  if (!targets.length) {
    return { ok: true, updated: [], message: 'Semua library sudah versi terbaru.' };
  }

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    await execFileAsync(npmCmd, ['install', '--no-audit', '--no-fund', '--save', ...targets], {
      cwd: __dirname,
      timeout: 5 * 60 * 1000,
    });
    await verifyProjectSyntax();

    const state = loadState();
    state.lastUpdateAt = Date.now();
    const updatedSummary = updates.map((u) => ({
      pkg: u.pkg,
      from: u.current,
      to: getInstalledVersion(u.pkg),
      source: u.source,
    }));
    state.history.push({ at: state.lastUpdateAt, items: updatedSummary });
    saveState(state);

    return {
      ok: true,
      updated: updatedSummary,
      message: `${updatedSummary.length} library berhasil diperbarui.`,
    };
  } catch (err) {
    return {
      ok: false,
      updated: [],
      message: `Gagal update otomatis: ${err.message}`,
    };
  }
}

let updateInFlight = false;

export async function checkAndApplyUpdates(options = {}) {
  if (updateInFlight) {
    return { skipped: true, reason: 'Proses update sedang berjalan.' };
  }
  updateInFlight = true;
  try {
    const check = await checkForUpdates();
    const repoCheck = options.checkGitRepo && options.repoUrl
      ? await checkRepoCommit(options.repoUrl, options.branch || 'main')
      : null;

    let installResult = null;
    if (options.autoInstall && check.updates.length > 0) {
      installResult = await applyUpdates(check.updates);
    }

    if (typeof options.onReport === 'function' && (check.updates.length > 0 || repoCheck?.hasUpdate)) {
      await options.onReport({ check, installResult, repoCheck });
    }

    if (installResult?.ok && installResult.updated.length > 0 && options.autoRestart) {
      console.log('[updater] Update selesai, menjadwalkan restart proses...');
      setTimeout(() => process.exit(0), 2000);
    }

    return { check, installResult, repoCheck };
  } finally {
    updateInFlight = false;
  }
}

if (process.argv.includes('--run-once')) {
  const autoInstall = !process.argv.includes('--check-only');
  checkAndApplyUpdates({ autoInstall, autoRestart: false })
    .then((res) => {
      if (res.skipped) {
        console.log(res.reason);
        return;
      }
      console.log(`Checked ${res.check.all.length} libraries. Updates found: ${res.check.updates.length}`);
      for (const u of res.check.updates) {
        console.log(`  - ${u.pkg}: ${u.current} -> ${u.latest} (${u.source})`);
      }
      if (res.installResult) {
        console.log(res.installResult.message);
      }
      if (res.check.errors.length > 0) {
        for (const e of res.check.errors) {
          console.warn(`  ! ${e.pkg}: ${e.error}`);
        }
      }
    })
    .catch((err) => {
      console.error('[updater] Error:', err.message);
      process.exitCode = 1;
    });
}

export default {
  LIBRARY_SOURCES,
  compareSemver,
  getInstalledVersion,
  getLibraryCatalog,
  checkForUpdates,
  checkRepoCommit,
  applyUpdates,
  checkAndApplyUpdates,
};
