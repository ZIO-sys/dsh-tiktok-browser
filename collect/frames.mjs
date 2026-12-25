// frames.mjs — 从本地 mp4 抽取关键帧并转 base64，供视觉模型打分。
// 针对广告买量素材默认采用「黄金前 3 秒双钩子帧 + 中段核心展示 + 尾段转化(CTA)」4 帧采样策略，
// 支持异步并行抽帧（extractFramesAsync）与内置 @ffmpeg-installer/ffmpeg 预编译二进制免装运行。

import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(MODULE_DIR, '..');

export const DEFAULT_FRAME_COUNT = 4;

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

/** 标注单帧所属广告节奏阶段，供视觉大模型精准定位黄金前 3 秒钩子。 */
export function describeFrameStage(timeSec, index = 0, totalCount = DEFAULT_FRAME_COUNT) {
  const t = Number(timeSec) || 0;
  if (t <= 1.3) return '黄金前3秒·开场首帧钩子';
  if (t <= 3.0) return '黄金前3秒·钩子推进帧';
  if (totalCount >= 3 && index === totalCount - 1) return '尾段·转化/行动号召(CTA)';
  return '中段·核心玩法/卖点展示';
}

/**
 * 按广告买量结构计算抽帧时间点（避开 0.0s 首尾纯黑帧，锁定黄金前 3 秒钩子）：
 * - 默认 4 帧（时长 >= 6s）：0.8s（开场钩子）、~2.4s（前 3 秒钩子推进）、48%（中段核心展示）、82%（尾段转化/CTA）
 * - 3 帧（时长 >= 6s）：0.9s（前 3 秒钩子）、45%（中段核心展示）、80%（尾段转化/CTA）
 */
export function frameTimes(durationSec, count = DEFAULT_FRAME_COUNT) {
  const total = Number(durationSec);
  const safe = Number.isFinite(total) && total > 1 ? total : 15;
  const n = Math.max(1, Math.min(Number(count) || DEFAULT_FRAME_COUNT, 8));
  const maxT = Math.max(0.4, Number((safe - 0.5).toFixed(2)));
  const clamp = (value) => Number(Math.min(Math.max(value, 0.4), maxT).toFixed(2));

  let rawPoints = [];
  if (safe >= 6) {
    if (n === 1) {
      rawPoints = [clamp(1.0)];
    } else if (n === 2) {
      rawPoints = [clamp(1.0), clamp(safe * 0.5)];
    } else if (n === 3) {
      rawPoints = [clamp(0.9), clamp(Math.max(3.2, safe * 0.45)), clamp(Math.max(4.4, safe * 0.8))];
    } else if (n === 4) {
      rawPoints = [
        clamp(0.8),
        clamp(Math.min(2.4, safe * 0.26)),
        clamp(Math.max(3.5, safe * 0.48)),
        clamp(Math.max(4.6, safe * 0.82)),
      ];
    } else {
      rawPoints = [clamp(0.8), clamp(Math.min(2.4, safe * 0.24))];
      const remain = n - 2;
      for (let i = 0; i < remain; i += 1) {
        const ratio = remain === 1 ? 0.55 : 0.38 + (0.47 * i) / (remain - 1);
        rawPoints.push(clamp(Math.max(3.4, safe * ratio)));
      }
    }
  } else {
    for (let i = 0; i < n; i += 1) {
      const ratio = n === 1 ? 0.35 : 0.12 + (0.76 * i) / (n - 1);
      rawPoints.push(clamp(safe * ratio));
    }
  }

  return [...new Set(rawPoints)].sort((a, b) => a - b);
}

/**
 * 同步抽帧并返回 base64 数组（兼容同步调用方）。
 */
export function extractFrames(videoPath, { durationSec, count = DEFAULT_FRAME_COUNT, width = 480, tmpDir, ffmpeg, signal } = {}) {
  if (!videoPath || !existsSync(videoPath)) {
    return { ok: false, frames: [], code: 'VIDEO_NOT_FOUND', message: '找不到本地视频文件，无法抽帧。' };
  }
  const bin = ffmpeg || findFfmpeg();
  if (!bin) {
    return { ok: false, frames: [], code: 'FFMPEG_MISSING', message: '未找到 ffmpeg，请重新执行 npm install 或设置 TIKTOK_FFMPEG 指向可执行文件。' };
  }
  const workDir = tmpDir || join(tmpdir(), `tiktok-frames-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(workDir, { recursive: true });

  const times = frameTimes(durationSec, count);
  const frames = [];
  try {
    for (let idx = 0; idx < times.length; idx += 1) {
      const time = times[idx];
      signal?.throwIfAborted?.();
      const out = join(workDir, `f-${idx}-${String(time).replace('.', '_')}.jpg`);
      execFileSync(
        bin,
        ['-y', '-loglevel', 'error', '-ss', String(time), '-i', videoPath, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', out],
        { stdio: 'ignore', timeout: 30_000, windowsHide: true },
      );
      if (!existsSync(out)) continue;
      const bytes = statSync(out).size;
      if (bytes < 1024) continue;
      frames.push({
        time,
        stage: describeFrameStage(time, idx, times.length),
        mime: 'image/jpeg',
        data: readFileSync(out).toString('base64'),
        bytes,
      });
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

function runFfmpegSingleFrame(bin, videoPath, time, outPath, width, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    const child = execFile(
      bin,
      ['-y', '-loglevel', 'error', '-ss', String(time), '-i', videoPath, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', outPath],
      { timeout: 30_000, windowsHide: true },
      (error) => {
        if (error) reject(error);
        else resolve(outPath);
      },
    );
    if (signal) {
      const onAbort = () => {
        try { child.kill(); } catch {}
      };
      signal.addEventListener('abort', onAbort, { once: true });
      child.once('close', () => signal.removeEventListener('abort', onAbort));
    }
  });
}

/**
 * 异步并行抽帧（多时间点并发调用快速输入端 seek，不阻塞事件循环，供并发采集管线使用）。
 */
export async function extractFramesAsync(videoPath, { durationSec, count = DEFAULT_FRAME_COUNT, width = 480, tmpDir, ffmpeg, signal } = {}) {
  if (!videoPath || !existsSync(videoPath)) {
    return { ok: false, frames: [], code: 'VIDEO_NOT_FOUND', message: '找不到本地视频文件，无法抽帧。' };
  }
  const bin = ffmpeg || findFfmpeg();
  if (!bin) {
    return { ok: false, frames: [], code: 'FFMPEG_MISSING', message: '未找到 ffmpeg，请重新执行 npm install 或设置 TIKTOK_FFMPEG 指向可执行文件。' };
  }
  const workDir = tmpDir || join(tmpdir(), `tiktok-frames-async-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(workDir, { recursive: true });

  const times = frameTimes(durationSec, count);
  try {
    const tasks = times.map(async (time, idx) => {
      const out = join(workDir, `f-${idx}-${String(time).replace('.', '_')}.jpg`);
      await runFfmpegSingleFrame(bin, videoPath, time, out, width, signal);
      if (!existsSync(out)) return null;
      const bytes = statSync(out).size;
      if (bytes < 1024) return null;
      return {
        index: idx,
        time,
        stage: describeFrameStage(time, idx, times.length),
        mime: 'image/jpeg',
        data: readFileSync(out).toString('base64'),
        bytes,
      };
    });

    const settled = await Promise.all(tasks);
    const frames = settled
      .filter(Boolean)
      .sort((a, b) => a.index - b.index)
      .map(({ index: _idx, ...rest }) => rest);

    if (!frames.length) {
      return { ok: false, frames: [], code: 'FRAME_EXTRACT_EMPTY', message: '抽帧结果为空，视频可能损坏或编码不受支持。', ffmpeg: bin };
    }
    return { ok: true, frames, ffmpeg: bin };
  } catch (error) {
    return { ok: false, frames: [], code: 'FRAME_EXTRACT_FAILED', message: String(error?.message || error).slice(0, 200), ffmpeg: bin };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}
