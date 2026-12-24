// web-server.mjs — 独立本地可视化控制台（脱离 DSH 宿主也能在任意浏览器打开完整的「刷 TikTok」设置与采集面板）。
// 直接复用 native-settings.mjs 的全部 REST 接口与 client.js 的完整 React 设置页，并提供离线无外网兜底面板。

import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BrowserController } from './core.mjs';
import { RunService } from './services/run-service.mjs';
import { createNativeSettingsRoute, SETTINGS_PREFIX } from './native-settings.mjs';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));

function buildStandaloneHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>广告素材采集控制台 · Standalone</title>
  <link rel="icon" href="/icon.svg" type="image/svg+xml" />
  <style>
    :root {
      --dsw-alias-bg-base: #ffffff;
      --dsw-alias-bg-layer: #f5f6f8;
      --dsw-alias-bg-accent: #165dff;
      --dsw-alias-label-primary: #111827;
      --dsw-alias-label-secondary: #374151;
      --dsw-alias-label-tertiary: #6b7280;
      --dsw-alias-label-danger: #dc2626;
      --dsw-alias-border-l2: #e5e7eb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --dsw-alias-bg-base: #16181d;
        --dsw-alias-bg-layer: #0d0f12;
        --dsw-alias-bg-accent: #3b82f6;
        --dsw-alias-label-primary: #f3f4f6;
        --dsw-alias-label-secondary: #d1d5db;
        --dsw-alias-label-tertiary: #9ca3af;
        --dsw-alias-label-danger: #f87171;
        --dsw-alias-border-l2: #2b2f38;
      }
    }
    body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 14px;
      background: var(--dsw-alias-bg-layer);
      color: var(--dsw-alias-label-primary);
    }
    .shell-header {
      max-width: 1120px;
      margin: 0 auto;
      padding: 18px 20px 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .shell-brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 600;
      font-size: 17px;
    }
    .shell-badge {
      font-size: 12px;
      font-weight: 500;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(22, 93, 255, 0.12);
      color: var(--dsw-alias-bg-accent);
    }
    #app {
      max-width: 1120px;
      margin: 0 auto;
      padding: 8px 20px 48px;
    }
    .fallback-box {
      border: 1px solid var(--dsw-alias-border-l2);
      background: var(--dsw-alias-bg-base);
      border-radius: 10px;
      padding: 16px;
      margin-top: 12px;
    }
  </style>
</head>
<body>
  <div class="shell-header">
    <div class="shell-brand">
      <img src="/icon.svg" width="28" height="28" alt="logo" />
      <span>广告素材采集控制台</span>
      <span class="shell-badge">跨 Agent 独立运行模式</span>
    </div>
  </div>
  <div id="app">
    <div class="fallback-box" id="loading-tip">正在加载可视化设置与采集面板…</div>
  </div>
  <script type="module">
    let loadedModule = null;
    window.__ModuleLoader__ = {
      load(entry) {
        loadedModule = entry;
      }
    };

    async function mountFullPanel() {
      const [ReactMod, ReactDomClient] = await Promise.all([
        import('https://esm.sh/react@18.3.1'),
        import('https://esm.sh/react-dom@18.3.1/client'),
      ]);
      const React = ReactMod.default || ReactMod;
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/client.js';
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
      });
      if (!loadedModule || typeof loadedModule.factory !== 'function') {
        throw new Error('client.js 未注册模块工厂');
      }
      const exported = loadedModule.factory((id) => {
        if (id === 'react') return React;
        throw new Error('未知依赖: ' + id);
      });
      const root = ReactDomClient.createRoot(document.getElementById('app'));
      root.render(React.createElement(exported.SettingsPage));
    }

    async function mountOfflineFallback(reason) {
      const app = document.getElementById('app');
      let token = '';
      async function api(path, body) {
        const res = await fetch('${SETTINGS_PREFIX}' + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-tiktok-settings-token': token } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const data = await res.json();
        if (path === '/state' && data.token) token = data.token;
        return data;
      }
      const state = await api('/state').catch((e) => ({ error: e.message }));
      app.innerHTML = '';
      const box = document.createElement('div');
      box.className = 'fallback-box';
      box.innerHTML = '<h3 style="margin-top:0">离线轻量控制台</h3>'
        + '<p style="font-size:12px;opacity:0.75">React CDN 未就绪（' + String(reason || '') + '），已切换至本机零依赖控制台。</p>'
        + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">'
        + '<button id="btn-open">打开专用 Edge 浏览器</button>'
        + '<button id="btn-resume">解除验证码挂起</button>'
        + '<button id="btn-diag">运行自检</button>'
        + '<button id="btn-refresh">刷新状态</button>'
        + '</div>'
        + '<pre id="state-out" style="overflow:auto;max-height:520px;font-size:12px"></pre>';
      app.appendChild(box);
      const out = document.getElementById('state-out');
      out.textContent = JSON.stringify(state, null, 2);
      document.getElementById('btn-open').onclick = async () => { out.textContent = JSON.stringify(await api('/halt/open', {}), null, 2); };
      document.getElementById('btn-resume').onclick = async () => { out.textContent = JSON.stringify(await api('/halt/resume', {}), null, 2); };
      document.getElementById('btn-diag').onclick = async () => { out.textContent = JSON.stringify(await api('/diagnostics', {}), null, 2); };
      document.getElementById('btn-refresh').onclick = async () => { out.textContent = JSON.stringify(await api('/state'), null, 2); };
    }

    mountFullPanel().catch((err) => mountOfflineFallback(err?.message || err));
  </script>
</body>
</html>`;
}

export function openSystemBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return true;
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function startStandaloneWebServer({
  controller = null,
  runService = null,
  host = '127.0.0.1',
  port = 9380,
  strictPort = false,
  openBrowser = false,
  env = process.env,
} = {}) {
  const activeController = controller || new BrowserController({ env });
  const activeRun = runService || new RunService({
    controller: {
      expandAndCollect: (input) => activeController.expandAndCollect(input),
    },
  });
  const settingsRoute = createNativeSettingsRoute({
    getController: async () => activeController,
    getRun: () => activeRun,
    getDiagnostics: () => activeController.diagnostics(),
  });

  const html = buildStandaloneHtml();
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`).pathname;
      if (pathname === SETTINGS_PREFIX || pathname.startsWith(`${SETTINGS_PREFIX}/`)) {
        await settingsRoute.handler(req, res);
        return;
      }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && pathname === '/client.js') {
        const js = readFileSync(join(ROOT_DIR, 'client.js'), 'utf8');
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
        res.end(js);
        return;
      }
      if (req.method === 'GET' && pathname === '/icon.svg') {
        const svg = readFileSync(join(ROOT_DIR, 'icon.svg'), 'utf8');
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'max-age=300' });
        res.end(svg);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error?.message || String(error) }));
    }
  });

  const candidates = strictPort ? [port] : Array.from({ length: 20 }, (_, idx) => port + idx);
  let boundPort = null;
  let lastError = null;
  for (const candidatePort of candidates) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(candidatePort, host);
      });
      boundPort = server.address()?.port || candidatePort;
      break;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EADDRINUSE' || strictPort) break;
    }
  }

  if (!boundPort) {
    throw lastError || new Error(`无法绑定本地端口 ${port}`);
  }

  const url = `http://${host}:${boundPort}`;
  const opened = openBrowser ? openSystemBrowser(url) : false;

  return {
    ok: true,
    host,
    port: boundPort,
    url,
    opened,
    server,
    controller: activeController,
    runService: activeRun,
    async close() {
      activeRun.close();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
