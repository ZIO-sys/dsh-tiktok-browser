// system-proxy.mjs — 读取本机系统代理设置（Windows HKCU Internet Settings / macOS scutil --proxy / Linux 环境变量）。
// 只做只读探测：不修改注册表或系统设置、不写配置、不启动浏览器。
// 结果带 30 秒缓存。

import { execFile } from 'node:child_process';

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const CACHE_TTL_MS = 30_000;

let cache = { at: 0, value: null };

/**
 * 解析代理模式：显式配置优先；未设置时按旧配置兼容推断
 * （已填 server 或 pool 的既有用户视为 manual，全新配置视为 system）。
 */
export function resolveProxyMode(config = {}, env = process.env) {
  const proxy = config?.proxy && typeof config.proxy === 'object' ? config.proxy : {};
  const explicit = String(proxy.mode || '').trim().toLowerCase();
  if (explicit === 'system' || explicit === 'manual') return explicit;
  // auto 与历史空值都按旧配置推断；环境变量代理也必须视为 manual，避免被系统模式绕过。
  const hasServer = String(env?.TIKTOK_PROXY_SERVER || proxy.server || '').trim() !== '';
  const rawPool = proxy.pool;
  const hasPool = Array.isArray(rawPool)
    ? rawPool.some((item) => String(item || '').trim() !== '')
    : String(rawPool || '').trim() !== '';
  return hasServer || hasPool ? 'manual' : 'system';
}

/**
 * 解析注册表 ProxyServer 值：
 * - `127.0.0.1:10808` → 原样返回
 * - `http=127.0.0.1:10808;https=127.0.0.1:10808` → 优先 https，再 http，再 socks，最后任一首值
 */
export function parseProxyServer(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (!text.includes('=')) return text;
  const map = new Map();
  for (const part of text.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const scheme = part.slice(0, index).trim().toLowerCase();
    const address = part.slice(index + 1).trim();
    if (scheme && address) map.set(scheme, address);
  }
  if (map.size === 0) return text.includes(':') ? text : null;
  const httpProxy = map.get('https') || map.get('http');
  if (httpProxy) return httpProxy;
  const socksProxy = map.get('socks') || map.get('socks5');
  // 保留 SOCKS 协议，让代理校验明确报“不支持”，而不是误当成 HTTP 代理探测。
  if (socksProxy) return `socks://${socksProxy}`;
  return [...map.values()][0] || null;
}

function queryRegistryValue(name) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve(null);
      return;
    }
    execFile('reg', ['query', REG_KEY, '/v', name], { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      // 输出形如：`    ProxyEnable    REG_DWORD    0x1`
      const line = String(stdout || '')
        .split(/\r?\n/)
        .map((item) => item.trim())
        .find((item) => item.startsWith(name) && item.includes('REG_'));
      if (!line) {
        resolve(null);
        return;
      }
      resolve(line.split(/\s{2,}/).pop() || null);
    });
  });
}

function parseDword(value) {
  const text = String(value || '').trim().toLowerCase();
  if (/^0x[0-9a-f]+$/.test(text)) return Number.parseInt(text, 16);
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  return 0;
}

/**
 * 解析 macOS `scutil --proxy` 输出。
 */
export function parseMacScutilProxy(stdout) {
  const kv = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(rawLine);
    if (match) kv.set(match[1], match[2]);
  }
  const pacEnabled = kv.get('ProxyAutoConfigEnable') === '1';
  const pacUrl = pacEnabled && kv.get('ProxyAutoConfigURLString')
    ? String(kv.get('ProxyAutoConfigURLString')).trim()
    : null;

  const httpsHost = kv.get('HTTPSProxy') || '';
  const httpsPort = kv.get('HTTPSPort') || '';
  const httpHost = kv.get('HTTPProxy') || '';
  const httpPort = kv.get('HTTPPort') || '';
  const socksHost = kv.get('SOCKSProxy') || '';
  const socksPort = kv.get('SOCKSPort') || '';

  const httpsAddr = httpsHost && httpsPort ? `${httpsHost}:${httpsPort}` : null;
  const httpAddr = httpHost && httpPort ? `${httpHost}:${httpPort}` : null;
  const socksAddr = socksHost && socksPort ? `socks://${socksHost}:${socksPort}` : null;

  const httpsEnabled = kv.get('HTTPSEnable') === '1' && Boolean(httpsAddr);
  const httpEnabled = kv.get('HTTPEnable') === '1' && Boolean(httpAddr);
  const socksEnabled = kv.get('SOCKSEnable') === '1' && Boolean(socksAddr);

  const configuredServer = httpsAddr || httpAddr || socksAddr || null;
  const server = httpsEnabled ? httpsAddr : httpEnabled ? httpAddr : socksEnabled ? socksAddr : null;
  const enabled = Boolean(server);
  return {
    supported: true,
    enabled,
    server,
    configuredServer,
    pacUrl,
    source: 'macos:scutil',
  };
}

function queryMacScutilProxy() {
  return new Promise((resolve) => {
    execFile('scutil', ['--proxy'], { timeout: 5_000 }, (error, stdout) => {
      if (error) {
        resolve({
          supported: true,
          enabled: false,
          server: null,
          configuredServer: null,
          pacUrl: null,
          source: 'macos:scutil-unavailable',
        });
        return;
      }
      resolve(parseMacScutilProxy(stdout));
    });
  });
}

/**
 * 探测系统代理（支持 Windows 注册表、macOS scutil 与 Linux 代理环境变量）。
 * 返回 { supported, enabled, server, configuredServer, pacUrl, source }；
 * `enabled=true` 且 `server` 非空才可直接使用；仅 PAC 时 server 为空、pacUrl 有值。
 */
export async function detectSystemProxy({ force = false, env = process.env } = {}) {
  if (!force && cache.value && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.value;
  }
  if (process.platform === 'darwin') {
    const value = await queryMacScutilProxy();
    cache = { at: Date.now(), value };
    return value;
  }
  if (process.platform !== 'win32') {
    const rawEnvProxy = String(
      env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || env?.ALL_PROXY || env?.all_proxy || '',
    ).trim();
    const server = rawEnvProxy ? parseProxyServer(rawEnvProxy) : null;
    const value = {
      supported: true,
      enabled: Boolean(server),
      server,
      configuredServer: server,
      pacUrl: null,
      source: 'env:HTTP_PROXY',
    };
    cache = { at: Date.now(), value };
    return value;
  }
  const [enableRaw, serverRaw, pacRaw] = await Promise.all([
    queryRegistryValue('ProxyEnable'),
    queryRegistryValue('ProxyServer'),
    queryRegistryValue('AutoConfigURL'),
  ]);
  const enabled = parseDword(enableRaw) === 1;
  const pacUrl = pacRaw ? String(pacRaw).trim() || null : null;
  const configuredServer = parseProxyServer(serverRaw) || null;
  const server = enabled ? configuredServer : null;
  const value = {
    supported: true,
    enabled,
    server,
    configuredServer,
    pacUrl,
    source: 'registry:HKCU/Internet Settings',
  };
  cache = { at: Date.now(), value };
  return value;
}

let directHttpsCache = { at: 0, value: null };

/**
 * 直连探测 TikTok 可达性（用于系统代理未启用时的诊断提示）。
 * 返回 { ok, latencyMs, error }；不改变任何配置。
 */
export function probeDirectTiktok({ target = 'www.tiktok.com', timeoutMs = 5_000 } = {}) {
  const net = import('node:net');
  const started = Date.now();
  return net.then(({ default: netModule }) => new Promise((resolve) => {
    const socket = new netModule.Socket();
    let settled = false;
    const finish = (ok, error = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - started, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', (error) => finish(false, error?.code || String(error)));
    socket.connect(443, target, () => finish(true));
  }));
}

/**
 * HTTPS 级直连探测 TikTok（用于 Clash Verge / Mihomo / Sing-box 等 TUN 透明代理模式）：
 * 必须完成真实 TLS 握手并拿到 200..499 HTTP 响应，避免 fake-IP 仅 TCP 握手成功造成假阳性。
 * 注意：仅缓存成功结果（ok: true），失败不缓存，避免用户刚打开代理软件点重试仍命中旧失败缓存。
 */
export async function probeDirectTiktokHttps({
  target = 'www.tiktok.com',
  path = '/robots.txt',
  timeoutMs = 20_000,
  retries = 1,
  force = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!force && directHttpsCache.value?.ok && Date.now() - directHttpsCache.at < CACHE_TTL_MS) {
    return directHttpsCache.value;
  }
  const started = Date.now();
  if (typeof fetchImpl !== 'function') {
    return { ok: false, target, latencyMs: 0, httpStatus: null, error: 'FETCH_UNAVAILABLE' };
  }
  const attempts = Math.max(1, Number(retries) + 1 || 1);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchImpl(`https://${target}${path}`, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      try { await response.body?.cancel?.(); } catch {}
      const latencyMs = Date.now() - started;
      const status = Number(response.status) || 0;
      const ok = status >= 200 && status < 500;
      const value = {
        ok,
        target,
        latencyMs,
        httpStatus: status || null,
        error: ok ? null : `HTTP_${status}`,
      };
      if (ok) {
        directHttpsCache = { at: Date.now(), value };
        return value;
      }
      lastError = value.error;
    } catch (error) {
      lastError = error?.code || error?.name || String(error?.message || error);
    }
    if (attempt + 1 < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  return {
    ok: false,
    target,
    latencyMs: Date.now() - started,
    httpStatus: null,
    error: lastError,
  };
}

const COMMON_LOCAL_PROXY_SERVERS = [
  '127.0.0.1:7897', // Clash Verge Rev 默认混合端口
  '127.0.0.1:7890', // Clash / Mihomo 默认混合端口
  '127.0.0.1:10809', // v2rayN 默认 HTTP 端口
  '127.0.0.1:10808',
  '127.0.0.1:7891',
];

async function isTcpEndpointOpen(host, port, timeoutMs = 300) {
  const { default: net } = await import('node:net');
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host, () => done(true));
  });
}

function parseHostPort(server) {
  const raw = String(server || '').trim();
  if (!raw || /^socks/i.test(raw)) return null;
  const normalized = /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(normalized);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return {
      server: `${url.hostname}:${port}`,
      proxyUrl: `${url.protocol}//${url.hostname}:${port}`,
      host: url.hostname,
      port,
    };
  } catch {
    return null;
  }
}

/**
 * 当注册表系统代理开关未启用（ProxyEnable=0）且 TUN 未生效时，
 * 自动探测注册表残留 ProxyServer（如 Clash Verge 的 127.0.0.1:7897）及常见本机代理端口是否在线且可连通 TikTok。
 */
export async function probeLocalProxyFallback({
  detected = null,
  check = null,
  portTimeoutMs = 300,
} = {}) {
  if (typeof check !== 'function') return { ok: false, server: null, proxyUrl: null };
  const rawCandidates = [
    detected?.configuredServer,
    ...COMMON_LOCAL_PROXY_SERVERS,
  ].filter(Boolean);
  const seen = new Set();
  for (const item of rawCandidates) {
    const parsed = parseHostPort(item);
    if (!parsed || seen.has(parsed.proxyUrl)) continue;
    seen.add(parsed.proxyUrl);
    const listening = await isTcpEndpointOpen(parsed.host, parsed.port, portTimeoutMs);
    if (!listening) continue;
    const checked = await check({
      proxy: {
        configured: true,
        valid: true,
        server: parsed.server,
        protocol: parsed.proxyUrl.startsWith('https://') ? 'https' : 'http',
        host: parsed.host,
        port: parsed.port,
      },
    }).catch(() => ({ ok: false }));
    if (checked?.ok) {
      return {
        ok: true,
        server: parsed.server,
        proxyUrl: parsed.proxyUrl,
        latencyMs: checked.latencyMs ?? null,
        target: checked.target || 'www.tiktok.com',
        httpStatus: checked.httpStatus ?? null,
        fromRegistry: parsed.server === parseHostPort(detected?.configuredServer)?.server,
      };
    }
  }
  return { ok: false, server: null, proxyUrl: null };
}
