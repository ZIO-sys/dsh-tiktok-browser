// frames.mjs — 从本地 mp4 抽若干关键帧并转 base64，供视觉模型打分。
// 优先使用随包内置的 @ffmpeg-installer/ffmpeg（或 ffmpeg-static）预编译二进制，开箱即用免装 ffmpeg；
// 若运行在特殊平台未命中内置二进制，再自动回退到 Python imageio_ffmpeg、WorkBuddy 或系统 PATH。

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(MODULE_DIR, '..');

function listDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function ensureExecutablePermission(filePath) {
  if (!filePath || process.platform === 'win32') return filePath;
  try {
    chmodSync(filePath, 0o755);
  } catch {
    // 只读文件系统或无权限时忽略，交给实际执行检验
  }
  return filePath;
}

function candidatePackageRoots(env = process.env) {
  const roots = [];
  const push = (dir) => {
    if (!dir) return;
    const normalized = String(dir).replace(/[\\/]+$/, '');
    if (normalized && !roots.includes(normalized)) roots.push(normalized);
  };

  push(PLUGIN_DIR);
  push(MODULE_DIR);
  push(env?.DSH_PROFILE_DIR ? join(env.DSH_PROFILE_DIR, 'node_modules') : null);
  push(process.cwd());
  push(join(process.cwd(), 'node_modules'));

  const dshHome = env?.DSH_HOME || join(homedir(), '.dsh');
  const profilesDir = join(dshHome, 'profiles');
  const names = [];
  if (env?.DSH_PROFILE) names.push(env.DSH_PROFILE);
  for (const name of ['desktop', 'cli', 'default']) {
    if (!names.includes(name)) names.push(name);
  }
  for (const name of names) push(join(profilesDir, name, 'node_modules'));
  return roots;
}

function defaultRequireFromRoot(root, pkgName) {
  const req = createRequire(join(root, '__noop__.cjs'));
  return req(pkgName);
}

/**
 * 解析随 npm 包安装的预编译 ffmpeg 二进制（优先 @ffmpeg-installer/ffmpeg，其次 ffmpeg-static）。
 */
export function resolveBundledFfmpeg({
  env = process.env,
  exists = existsSync,
  requireFromRoot = defaultRequireFromRoot,
} = {}) {
  const roots = candidatePackageRoots(env);
  for (const pkgName of ['@ffmpeg-installer/ffmpeg', 'ffmpeg-static']) {
    for (const root of roots) {
      try {
        const mod = requireFromRoot(root, pkgName);
        const candidate = typeof mod === 'string'
          ? mod
          : typeof mod?.path === 'string'
            ? mod.path
            : typeof mod?.default === 'string'
              ? mod.default
              : typeof mod?.default?.path === 'string'
                ? mod.default.path
                : '';
        if (candidate && exists(candidate)) {
          return ensureExecutablePermission(candidate);
        }
      } catch {
        // 当前根目录未安装该包，继续尝试下一个候选根目录
      }
    }
  }
  return null;
}

/** 在内置依赖与常见系统位置找 ffmpeg 可执行文件，找不到返回 null。 */
export function findFfmpeg({ env = process.env } = {}) {
  const explicit = String(env?.TIKTOK_FFMPEG || '').trim();
  if (explicit && existsSync(explicit)) return ensureExecutablePermission(explicit);

  // 1) 优先使用随插件 npm 安装的预编译二进制（跨平台开箱即用）
  const bundled = resolveBundledFfmpeg({ env });
  if (bundled) return bundled;

  // 2) Windows / macOS / Linux Python imageio_ffmpeg 缓存目录回退
  const home = homedir();
  const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
  const pythonRoots = [
    join(appData, 'Python'),
    join(home, 'Library', 'Python'),
    join(home, '.local', 'lib'),
  ];
  for (const pythonRoot of pythonRoots) {
    const versions = listDir(pythonRoot)
      .filter((entry) => entry.isDirectory() && /^(?:Python)?3/i.test(entry.name))
      .map((entry) => join(pythonRoot, entry.name))
      .sort()
      .reverse();
    for (const base of versions) {
      const binDirs = [
        join(base, 'site-packages', 'imageio_ffmpeg', 'binaries'),
        join(base, 'lib', 'python', 'site-packages', 'imageio_ffmpeg', 'binaries'),
      ];
      for (const binDir of binDirs) {
        const found = listDir(binDir)
          .filter((entry) => entry.isFile() && /^ffmpeg/i.test(entry.name))
          .map((entry) => join(binDir, entry.name))
          .sort()
          .reverse();
        if (found.length) return ensureExecutablePermission(found[0]);
      }
    }
  }

  // 3) WorkBuddy 内置 Python 环境回退
  const wbBinDir = join(home, '.workbuddy', 'binaries', 'python', 'envs', 'default', 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries');
  const wbFound = listDir(wbBinDir)
    .filter((entry) => entry.isFile() && /^ffmpeg/i.test(entry.name))
    .map((entry) => join(wbBinDir, entry.name))
    .sort()
    .reverse();
  if (wbFound.length) return ensureExecutablePermission(wbFound[0]);

  // 4) 系统 PATH 与 macOS Homebrew / Linux 标准目录（兼容 GUI 宿主未继承完整 PATH 的场景）
  const pathSep = process.platform === 'win32' ? ';' : ':';
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const pathDirs = String(env?.PATH || '').split(pathSep).filter(Boolean);
  if (process.platform !== 'win32') {
    for (const extra of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
      if (!pathDirs.includes(extra)) pathDirs.push(extra);
    }
  }
  for (const dir of pathDirs) {
    const candidate = join(dir.trim(), exeName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 按视频时长算抽帧时间点（避开首尾黑帧）。 */
export function frameTimes(durationSec, count = 3) {
  const total = Number(durationSec);
  const safe = Number.isFinite(total) && total > 1 ? total : 15;
  const n = Math.max(1, Math.min(Number(count) || 3, 5));
  const points = [];
  for (let i = 0; i < n; i += 1) {
    const ratio = n === 1 ? 0.3 : 0.08 + (0.72 * i) / (n - 1);
    points.push(Number(Math.min(Math.max(safe * ratio, 0.4), Math.max(safe - 0.6, 0.4)).toFixed(2)));
  }
  return points;
}

/**
 * 抽帧并返回 base64 数组。
 * @returns {{ok:boolean, frames:Array<{time:number,mime:string,data:string,bytes:number}>, code?:string, message?:string, ffmpeg?:string}}
 */
export function extractFrames(videoPath, { durationSec, count = 3, width = 480, tmpDir, ffmpeg, signal } = {}) {
  if (!videoPath || !existsSync(videoPath)) {
    return { ok: false, frames: [], code: 'VIDEO_NOT_FOUND', message: '找不到本地视频文件，无法抽帧。' };
  }
  const bin = ffmpeg || findFfmpeg();
  if (!bin) {
    return { ok: false, frames: [], code: 'FFMPEG_MISSING', message: '未找到 ffmpeg，请重新执行 npm install 或设置 TIKTOK_FFMPEG 指向可执行文件。' };
  }
  const workDir = tmpDir || join(tmpdir(), `tiktok-frames-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });

  const times = frameTimes(durationSec, count);
  const frames = [];
  try {
    for (const time of times) {
      signal?.throwIfAborted?.();
      const out = join(workDir, `f-${String(time).replace('.', '_')}.jpg`);
      execFileSync(
        bin,
        ['-y', '-loglevel', 'error', '-ss', String(time), '-i', videoPath, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', out],
        { stdio: 'ignore', timeout: 30_000 },
      );
      if (!existsSync(out)) continue;
      const bytes = statSync(out).size;
      if (bytes < 1024) continue;
      frames.push({ time, mime: 'image/jpeg', data: readFileSync(out).toString('base64'), bytes });
    }
  } catch (error) {
    return { ok: false, frames, code: 'FRAME_EXTRACT_FAILED', message: String(error?.message || error).slice(0, 200), ffmpeg: bin };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响结果。
    }
  }

  if (!frames.length) {
    return { ok: false, frames, code: 'FRAME_EXTRACT_EMPTY', message: '抽帧结果为空，视频可能损坏或编码不受支持。', ffmpeg: bin };
  }
  return { ok: true, frames, ffmpeg: bin };
}
