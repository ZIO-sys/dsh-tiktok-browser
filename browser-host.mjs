// browser-host.mjs — 专用 Chromium 内核浏览器宿主（Microsoft Edge 优先，自动回退 Google Chrome / Chromium，支持 Windows / macOS / Linux）。
// 拉起独立持久化 profile、写控制文件、支持 CDP 复用与错误分类（绝不触碰用户个人浏览器窗口）。

import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from './playwright-runtime.mjs';

export const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

export const CHROME_WIN_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

export const BROWSER_ERROR_CODES = Object.freeze({
  PROFILE_IN_USE: 'BROWSER_PROFILE_IN_USE',
  ACCESS_DENIED: 'EDGE_ACCESS_DENIED',
  MISSING: 'EDGE_MISSING',
  VERSION_INCOMPATIBLE: 'EDGE_VERSION_INCOMPATIBLE',
  LAUNCH_FAILED: 'EDGE_LAUNCH_FAILED',
  FOCUS_RESET_FAILED: 'EDGE_FOCUS_RESET_FAILED',
});

/**
 * 按平台构建候选浏览器可执行文件列表（自定义环境变量 > Microsoft Edge > Google Chrome > Chromium）。
 */
export function buildBrowserCandidates({
  platform = process.platform,
  env = process.env,
  home = homedir(),
} = {}) {
  const list = [];
  const seen = new Set();
  const add = (filePath, kind, channel, label) => {
    const clean = String(filePath || '').trim();
    if (!clean) return;
    const dedupeKey = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    list.push({ path: clean, kind, channel, label });
  };

  const explicit = String(env?.TIKTOK_BROWSER_EXECUTABLE || '').trim();
  if (explicit) {
    add(explicit, 'custom', null, '自定义浏览器');
  }

  if (platform === 'win32') {
    const local = env?.LOCALAPPDATA || '';
    const pf86 = env?.['ProgramFiles(x86)'] || '';
    const pf = env?.ProgramFiles || '';

    if (local) add(join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'edge', 'msedge', 'Microsoft Edge');
    if (pf86) add(join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'edge', 'msedge', 'Microsoft Edge');
    for (const item of EDGE_CANDIDATES) add(item, 'edge', 'msedge', 'Microsoft Edge');
    if (pf) add(join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'edge', 'msedge', 'Microsoft Edge');

    if (local) add(join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'chrome', 'chrome', 'Google Chrome');
    if (pf) add(join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'chrome', 'chrome', 'Google Chrome');
    for (const item of CHROME_WIN_CANDIDATES) add(item, 'chrome', 'chrome', 'Google Chrome');
    if (pf86) add(join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'chrome', 'chrome', 'Google Chrome');
  } else if (platform === 'darwin') {
    add('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', 'edge', 'msedge', 'Microsoft Edge');
    if (home) add(`${home}/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`, 'edge', 'msedge', 'Microsoft Edge');

    add('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'chrome', 'chrome', 'Google Chrome');
    if (home) add(`${home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, 'chrome', 'chrome', 'Google Chrome');

    add('/Applications/Chromium.app/Contents/MacOS/Chromium', 'chromium', null, 'Chromium');
    if (home) add(`${home}/Applications/Chromium.app/Contents/MacOS/Chromium`, 'chromium', null, 'Chromium');
  } else {
    add('/usr/bin/microsoft-edge', 'edge', 'msedge', 'Microsoft Edge');
    add('/usr/bin/microsoft-edge-stable', 'edge', 'msedge', 'Microsoft Edge');
    add('/opt/microsoft/msedge/msedge', 'edge', 'msedge', 'Microsoft Edge');

    add('/usr/bin/google-chrome', 'chrome', 'chrome', 'Google Chrome');
    add('/usr/bin/google-chrome-stable', 'chrome', 'chrome', 'Google Chrome');
    add('/usr/bin/chromium-browser', 'chromium', null, 'Chromium');
    add('/usr/bin/chromium', 'chromium', null, 'Chromium');
    add('/snap/bin/chromium', 'chromium', null, 'Chromium');
  }

  return list;
}

/**
 * 探测本机可用的浏览器安装（优先 Edge，未安装时自动回退 Google Chrome / Chromium）。
 * 保留原名 probeEdgeInstallation 以兼容既有调用方与测试。
 */
export function probeEdgeInstallation({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
} = {}) {
  const candidates = buildBrowserCandidates({ platform, env, home });
  for (const item of candidates) {
    try {
      if (exists(item.path)) {
        return {
          ok: true,
          path: item.path,
          kind: item.kind,
          channel: item.channel,
          label: item.label,
          fallback: item.kind !== 'edge' && item.kind !== 'custom',
        };
      }
    } catch {
      // 忽略单个候选的探测错误，继续下一个。
    }
  }
  return {
    ok: false,
    path: null,
    kind: null,
    channel: null,
    label: null,
    fallback: false,
    candidates: candidates.map((item) => item.path),
  };
}

export const probeBrowserInstallation = probeEdgeInstallation;

export function readBrowserState(controlDir) {
  const file = join(controlDir, 'browser.json');
  try {
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearBrowserState(controlDir) {
  const file = join(controlDir, 'browser.json');
  try {
    rmSync(file, { force: true });
  } catch {
    // 清理失败不影响主流程。
  }
}

function writeBrowserState(controlDir, state) {
  mkdirSync(controlDir, { recursive: true });
  const file = join(controlDir, 'browser.json');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, file);
}

function isPortFree(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/** 通过调试端口的监听者反查真正的浏览器主进程（启动器进程常以 code 0 提前退出）。 */
function findListeningPid(port) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 5 && parts[0] === 'TCP' && parts[3] === 'LISTENING' && parts[1].endsWith(`:${port}`)) {
          const pid = Number(parts[4]);
          if (Number.isInteger(pid) && pid > 0) return pid;
        }
      }
      return null;
    }
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 5000 });
    const pid = Number(String(out).trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** 结束真正在运行浏览器的进程树（Windows 用 taskkill /T /F）。 */
function terminateProcessTree(pid) {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // 进程可能已经退出，忽略。
  }
}

export function normalizePathForCompare(value, platform = process.platform) {
  const raw = String(value || '')
    .trim()
    .replace(/^["']+|["']+$/g, '');
  if (!raw) return '';
  if (platform === 'win32') {
    return raw.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }
  const slashNormalized = raw.replace(/\\/g, '/');
  const trimmed = slashNormalized.length > 1 ? slashNormalized.replace(/\/+$/, '') : slashNormalized;
  return platform === 'darwin' ? trimmed.toLowerCase() : trimmed;
}

/**
 * 从单条浏览器进程命令行中匹配指定 --user-data-dir=<profile>（忽略带 --type= 的渲染/GPU 子进程）。
 * 兼容带引号与不带引号（含空格目录名）的命令行格式。
 */
export function parseProfileProcessCommandLine(commandLine, targetNormalized, platform = process.platform) {
  const cmd = String(commandLine || '').trim();
  if (!cmd || !targetNormalized || /(?:^|\s)--type=/i.test(cmd)) return null;
  const uddMatch = /--user-data-dir=(?:"([^"]+)"|'([^']+)'|(.+?))(?=\s+--[a-z0-9-]+|\s+about:blank|\s+https?:\/\/|\s*$)/i.exec(cmd);
  const rawUdd = uddMatch ? (uddMatch[1] || uddMatch[2] || uddMatch[3] || '') : '';
  const udd = normalizePathForCompare(rawUdd, platform);
  if (!udd || udd !== targetNormalized) return null;

  const portMatch = /--remote-debugging-port=(\d+)/i.exec(cmd);
  const proxyMatch = /--proxy-server=(?:"([^"]+)"|'([^']+)'|([^\s]+))/i.exec(cmd);
  return {
    port: portMatch ? Number(portMatch[1]) : null,
    proxyServer: proxyMatch ? (proxyMatch[1] || proxyMatch[2] || proxyMatch[3] || null) : null,
    commandLine: cmd,
  };
}

/**
 * 枚举持有指定 --user-data-dir=<profile> 的 Edge / Chrome 主进程（仅匹配本插件专用 profile，绝不触碰用户个人浏览器）。
 * 返回 [{ pid, port, proxyServer, commandLine }]。
 */
export function findProfileEdgeProcesses(profile, { platform = process.platform } = {}) {
  const target = normalizePathForCompare(profile, platform);
  if (!target) return [];
  try {
    if (platform === 'win32') {
      const ps = [
        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\" |",
        'Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress',
      ].join(' ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 6000,
      }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const matches = [];
      for (const proc of list) {
        const matched = parseProfileProcessCommandLine(proc?.CommandLine, target, platform);
        if (!matched) continue;
        matches.push({
          pid: Number(proc.ProcessId) || null,
          ...matched,
        });
      }
      return matches;
    }

    // macOS / Linux：通过 ps 枚举携带该专用 --user-data-dir 的 Edge / Chrome / Chromium 主进程
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 5000,
    });
    const matches = [];
    for (const line of String(out || '').split(/\r?\n/)) {
      if (!line.includes('--user-data-dir=')) continue;
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const matched = parseProfileProcessCommandLine(m[2], target, platform);
      if (!matched) continue;
      matches.push({
        pid: Number(m[1]) || null,
        ...matched,
      });
    }
    return matches;
  } catch {
    // PowerShell / WMI / ps 不可用时退化为仅依赖 browser.json
  }
  return [];
}

export const findProfileBrowserProcesses = findProfileEdgeProcesses;

function buildCdpClose({ browser, child = null, pid, controlDir, logger }) {
  return async () => {
    try {
      await browser.close();
    } catch (error) {
      logger?.warn?.('[tiktok-browser] 关闭浏览器连接失败：', error?.message || error);
    }
    try {
      if (child && child.exitCode === null && !child.killed) child.kill();
    } catch (error) {
      logger?.warn?.('[tiktok-browser] 结束浏览器进程失败：', error?.message || error);
    }
    if (pid) {
      try {
        process.kill(pid, 0);
        terminateProcessTree(pid);
      } catch {
        // 浏览器进程已经退出。
      }
    }
    clearBrowserState(controlDir);
  };
}

/**
 * 若已有绑定同一专用 profile 的浏览器正在运行且调试端口可用，直接通过 CDP 复用连接。
 */
export async function tryAttachBrowserHost({
  profile,
  controlDir,
  proxy = null,
  chromiumImpl = chromium,
  logger = console,
} = {}) {
  if (!profile || !controlDir) return null;
  const wantedProxy = String(proxy?.server || proxy?.proxyServer || '').trim();
  const state = readBrowserState(controlDir);
  const profileProcs = findProfileEdgeProcesses(profile);

  const candidates = [];
  if (state?.port && (!state.profile || normalizePathForCompare(state.profile) === normalizePathForCompare(profile))) {
    candidates.push({ port: Number(state.port), pid: Number(state.pid) || null, proxyServer: state.proxyServer ?? null, fromState: true });
  }
  for (const proc of profileProcs) {
    if (proc.port && !candidates.some((item) => item.port === proc.port)) {
      candidates.push({ port: proc.port, pid: proc.pid, proxyServer: proc.proxyServer, fromState: false });
    }
  }

  for (const candidate of candidates) {
    if (!isPortFree(candidate.port)) continue;
    const candidateProxy = String(candidate.proxyServer || '').trim();
    if (wantedProxy !== candidateProxy) {
      continue;
    }
    const endpoint = `http://127.0.0.1:${candidate.port}`;
    try {
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (!response.ok) continue;
      const version = await response.json();
      const browser = await chromiumImpl.connectOverCDP(endpoint);
      const context = browser.contexts()[0] || (await browser.newContext());
      if (context.pages().length === 0) {
        const probePage = await context.newPage();
        await probePage.goto('about:blank').catch(() => {});
      }
      const pid = findListeningPid(candidate.port) ?? candidate.pid ?? null;
      writeBrowserState(controlDir, {
        pid,
        profile,
        port: candidate.port,
        proxyServer: candidate.proxyServer || wantedProxy || null,
        ready: true,
        mode: 'cdp',
        reused: true,
        browserKind: state?.browserKind || null,
        browserVersion: version?.Browser || null,
        startedAt: state?.startedAt || new Date().toISOString(),
      });
      return {
        started: true,
        reused: true,
        pid,
        port: candidate.port,
        context,
        browser,
        close: buildCdpClose({ browser, pid, controlDir, logger }),
        code: null,
        message: null,
      };
    } catch {
      // 该候选端口不可用，继续尝试或落到清理重启。
    }
  }
  return null;
}

/** 清理占着专用 profile 但调试端口已失活/代理已变更的残留浏览器进程，避免阻塞新实例启动。 */
function cleanupStaleProfileProcesses(profile, controlDir) {
  const stale = findProfileEdgeProcesses(profile);
  for (const proc of stale) {
    if (proc.pid) terminateProcessTree(proc.pid);
  }
  for (const lockName of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      rmSync(join(profile, lockName), { force: true });
    } catch {}
  }
  if (stale.length > 0 && controlDir) {
    clearBrowserState(controlDir);
  }
  return stale.length;
}

/**
 * 为插件专用浏览器 profile 设置受管下载目录，避免 AIX 下载散落到用户默认下载目录。
 * 只改 download.* 三个字段，写前保留 Preferences 备份。
 */
export function configureProfileDownloads(profile, directory) {
  if (!profile || !directory) return { ok: false, code: 'INVALID_ARGUMENTS', message: '缺少 profile 或下载目录。' };
  mkdirSync(directory, { recursive: true });
  const defaultDir = join(profile, 'Default');
  mkdirSync(defaultDir, { recursive: true });
  const file = join(defaultDir, 'Preferences');
  let preferences = {};
  if (existsSync(file)) {
    try {
      preferences = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      return { ok: false, code: 'PREFERENCES_INVALID', message: `浏览器 Preferences 无法解析：${error.message}` };
    }
  }
  preferences.download = {
    ...(preferences.download || {}),
    default_directory: directory,
    prompt_for_download: false,
    directory_upgrade: true,
  };
  const temp = `${file}.${process.pid}.tmp`;
  try {
    if (existsSync(file)) copyFileSync(file, `${file}.tiktok-browser.bak`);
    writeFileSync(temp, JSON.stringify(preferences), 'utf8');
    renameSync(temp, file);
    return { ok: true, file, directory };
  } catch (error) {
    return { ok: false, code: 'PREFERENCES_WRITE_FAILED', message: `写入浏览器下载设置失败：${error.message}` };
  }
}

/**
 * 启动持久化浏览器（优先 Edge，自动回退 Chrome）。返回 { started, pid, port, context, close, code, message }。
 */
export async function runBrowserHost({
  profile,
  controlDir,
  port,
  proxy = null,
  launchOptions = {},
  chromiumImpl = chromium,
  probeInstallation = probeEdgeInstallation,
  logger = console,
} = {}) {
  if (!profile || !controlDir || !isPortFree(port)) {
    return { started: false, exitCode: 2, code: 'INVALID_ARGUMENTS', message: 'profile / controlDir / port 参数无效。' };
  }
  const installation = probeInstallation();
  if (!installation.ok) {
    const failure = {
      started: false,
      code: BROWSER_ERROR_CODES.MISSING,
      message: '未找到可用的浏览器（Microsoft Edge 或 Google Chrome），请先安装 Edge 或 Chrome（或设置 TIKTOK_BROWSER_EXECUTABLE）。',
    };
    writeBrowserState(controlDir, { pid: null, profile, port, ready: false, ...failure, startedAt: new Date().toISOString() });
    return failure;
  }
  if (launchOptions.downloadDir) {
    const configured = configureProfileDownloads(profile, launchOptions.downloadDir);
    if (!configured.ok) {
      writeBrowserState(controlDir, { pid: null, profile, port, ready: false, ...configured, startedAt: new Date().toISOString() });
      return { started: false, ...configured };
    }
  }
  // 默认走 CDP 附加模式：以普通方式拉起浏览器可执行文件（不带 --enable-automation），
  // 再用 connectOverCDP 接管。这样 navigator.webdriver 为 false，登录与反爬检测都更友好。
  const mode = launchOptions.launchMode === 'playwright' ? 'playwright' : 'cdp';
  try {
    if (mode === 'playwright') {
      return await launchWithPlaywright({ installation, profile, controlDir, port, proxy, launchOptions, chromiumImpl, logger });
    }
    return await launchWithCdp({ installation, profile, controlDir, port, proxy, launchOptions, chromiumImpl, logger });
  } catch (error) {
    const failure = classifyBrowserLaunchError(error);
    writeBrowserState(controlDir, { pid: null, profile, port, ready: false, ...failure, startedAt: new Date().toISOString() });
    return { started: false, ...failure };
  }
}

/** 普通方式启动 Edge / Chrome 并通过 CDP 接管（无自动化标记）。 */
async function launchWithCdp({ installation, profile, controlDir, port, proxy, launchOptions, chromiumImpl, logger }) {
  const cleaned = cleanupStaleProfileProcesses(profile, controlDir);
  if (cleaned > 0) {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  mkdirSync(profile, { recursive: true });
  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--autoplay-policy=no-user-gesture-required',
    '--start-maximized',
  ];
  const proxyServer = proxy?.server || proxy?.proxyServer || null;
  if (proxyServer) args.push(`--proxy-server=${proxyServer}`);
  if (Array.isArray(launchOptions.args)) args.push(...launchOptions.args);
  args.push('about:blank');

  const child = spawn(installation.path, args, { detached: false, stdio: 'ignore', windowsHide: false });
  let spawnError = null;
  let exitInfo = null;
  child.on('error', (error) => {
    spawnError = error;
  });
  child.on('exit', (code, signal) => {
    exitInfo = { code, signal };
  });

  const browserLabel = installation.label || '浏览器';
  const endpoint = `http://127.0.0.1:${port}`;
  const version = await waitForDevtools(endpoint, 25000, () => {
    if (spawnError) return spawnError;
    if (exitInfo && (exitInfo.code !== 0 || exitInfo.signal)) return exitInfo;
    return null;
  }, browserLabel);
  child.unref?.();
  const browser = await chromiumImpl.connectOverCDP(endpoint);
  const context = browser.contexts()[0] || (await browser.newContext());
  const pid = findListeningPid(port) ?? child.pid ?? null;
  writeBrowserState(controlDir, {
    pid,
    profile,
    port,
    proxyServer: proxyServer || null,
    ready: true,
    mode: 'cdp',
    browserKind: installation.kind || null,
    browserExecutable: installation.path,
    browserVersion: version?.Browser || null,
    startedAt: new Date().toISOString(),
  });
  const close = buildCdpClose({ browser, child, pid, controlDir, logger });
  return {
    started: true,
    pid,
    port,
    browserKind: installation.kind || null,
    context,
    browser,
    close,
    code: null,
    message: null,
  };
}

async function waitForDevtools(endpoint, timeoutMs, checkFailure, browserLabel = '浏览器') {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const failure = checkFailure();
    if (failure) {
      const detail = failure.message ? failure.message : failure.code != null ? `exit code=${failure.code}` : `signal=${failure.signal}`;
      throw new Error(`${browserLabel} 启动失败：${detail}`);
    }
    try {
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return await response.json();
    } catch {
      // 调试端口尚未就绪，继续等待。
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`ProcessSingleton: profile in use —— ${browserLabel} 未能在 25 秒内开启调试端口，可能已有同 profile 的浏览器在运行。`);
}

/** 旧路径：Playwright launchPersistentContext（会带 --enable-automation）。 */
async function launchWithPlaywright({ installation, profile, controlDir, port, proxy, launchOptions, chromiumImpl, logger }) {
  const browserSelector = installation?.path
    ? { executablePath: installation.path }
    : { channel: installation?.channel || 'msedge' };
  const context = await chromiumImpl.launchPersistentContext(profile, {
    ...browserSelector,
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ['--mute-audio'],
    args: [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      '--autoplay-policy=no-user-gesture-required',
    ],
    ...(proxy ? { proxy } : {}),
    ...launchOptions,
  });
  const pid = readPid(context);
  writeBrowserState(controlDir, {
    pid,
    profile,
    port,
    ready: true,
    browserKind: installation?.kind || null,
    startedAt: new Date().toISOString(),
  });
  const close = async () => {
    try {
      await context.close();
    } catch (error) {
      logger?.warn?.('[tiktok-browser] 关闭浏览器失败：', error?.message || error);
    } finally {
      clearBrowserState(controlDir);
    }
  };
  return { started: true, pid, port, context, close, code: null, message: null };
}

function readPid(context) {
  const browser = typeof context?.browser === 'function' ? context.browser() : null;
  return browser?.process?.()?.pid ?? null;
}

export function classifyBrowserLaunchError(error) {
  const text = `${error?.message || ''} ${error?.stderr || ''}`;
  if (/ProcessSingleton|profile.*in use|已被占用/i.test(text)) {
    return { code: BROWSER_ERROR_CODES.PROFILE_IN_USE, message: '专用浏览器 profile 已被占用，请关闭占用窗口后重试。' };
  }
  if (/EACCES|EPERM|access is denied|拒绝访问/i.test(text)) {
    return { code: BROWSER_ERROR_CODES.ACCESS_DENIED, message: '没有权限启动浏览器，请检查 profile 目录权限或安全软件拦截。' };
  }
  if (/Executable doesn't exist|not found|ENOENT/i.test(text)) {
    return {
      code: BROWSER_ERROR_CODES.MISSING,
      message: '未找到可用的浏览器（Microsoft Edge 或 Google Chrome），请先安装 Edge 或 Chrome 后重试。',
    };
  }
  if (/version|incompatible/i.test(text)) {
    return { code: BROWSER_ERROR_CODES.VERSION_INCOMPATIBLE, message: '浏览器版本不兼容，请更新 Edge 或 Chrome 后重试。' };
  }
  return { code: BROWSER_ERROR_CODES.LAUNCH_FAILED, message: `启动浏览器失败：${sanitizeBrowserFailure(text).slice(0, 300)}` };
}

export function sanitizeBrowserFailure(text) {
  return String(text || '')
    .replace(/([?&])([^=&\s]*(?:token|cookie|session|auth)[^=&\s]*)=[^&\s]*/gi, '$1$2=***')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer ***')
    .replace(/[A-Za-z]:\\[^\s"']+/g, '<local-path>');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [profile, controlDir, portText] = process.argv.slice(2);
  const port = Number(portText);
  runBrowserHost({ profile, controlDir, port })
    .then((result) => {
      if (!result.started) {
        process.stderr.write(`${result.code}: ${result.message}\n`);
        process.exit(result.exitCode ?? 1);
      }
      process.stdout.write(`started pid=${result.pid} port=${result.port}\n`);
      const shutdown = () => result.close().finally(() => process.exit(0));
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error) => {
      process.stderr.write(`${error?.message || error}\n`);
      process.exit(1);
    });
}
