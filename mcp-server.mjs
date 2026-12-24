#!/usr/bin/env node
// mcp-server.mjs — 零外部依赖的标准 MCP (Model Context Protocol) Stdio 服务器。
// 让 Antigravity、Claude Code、Cursor、WorkBuddy、Windsurf、Cline 等任意支持 MCP 的 Agent
// 都能直接调用完整的广告素材采集、关键词扩展、多模态视觉打分、素材库管理与独立 Web 控制台能力。

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { BrowserController } from './core.mjs';
import { PLUGIN_VERSION } from './runtime-paths.mjs';
import { TOOL_DEFINITIONS } from './tool-definitions.mjs';
import { startStandaloneWebServer, openSystemBrowser } from './web-server.mjs';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const WEB_PANEL_TOOL = {
  name: 'tiktok_web_panel',
  description:
    '启动（或复用）本机独立可视化 Web 控制台（http://127.0.0.1:9380），可在普通浏览器中管理画像、查看素材库、配置代理/模型或点击「开始采集」。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      port: { type: 'integer', description: '首选本机监听端口，默认 9380（被占用时自动顺延）。' },
      openBrowser: { type: 'boolean', description: '是否自动在系统默认浏览器中打开该控制台页面，默认 true。' },
    },
    required: [],
  },
};

export function getMcpToolDefinitions() {
  return [...TOOL_DEFINITIONS, WEB_PANEL_TOOL].map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters || { type: 'object', properties: {}, required: [] },
  }));
}

export function createMcpServer({
  controller = null,
  env = process.env,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  let activeController = controller;
  let webPanel = null;
  let framingMode = 'newline'; // 'newline' (MCP 规范默认) 或 'content-length' (自动兼容)
  const inflight = new Map();

  const getController = () => {
    activeController ??= new BrowserController({ env });
    return activeController;
  };

  function sendMessage(payload) {
    const json = JSON.stringify(payload);
    if (framingMode === 'content-length') {
      const byteLength = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  }

  function sendResult(id, result) {
    sendMessage({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data = undefined) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  }

  async function handleToolCall(id, params = {}) {
    const name = String(params?.name || '').trim();
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (!name) {
      sendError(id, -32602, '缺少工具名称 params.name');
      return;
    }

    const abort = new AbortController();
    if (id !== undefined && id !== null) inflight.set(String(id), abort);

    try {
      let result;
      if (name === WEB_PANEL_TOOL.name) {
        const shouldOpen = args.openBrowser !== false;
        if (!webPanel) {
          webPanel = await startStandaloneWebServer({
            controller: getController(),
            port: Number(args.port) || 9380,
            openBrowser: shouldOpen,
            env,
          });
        } else if (shouldOpen) {
          openSystemBrowser(webPanel.url);
        }
        result = {
          ok: true,
          url: webPanel.url,
          port: webPanel.port,
          message: `独立可视化控制台已就绪：${webPanel.url}`,
        };
      } else {
        result = await getController().execute(name, args, { signal: abort.signal });
      }
      const isError = Boolean(result && typeof result === 'object' && result.ok === false && result.opened !== true);
      sendResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError,
      });
    } catch (error) {
      sendResult(id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: false,
                code: error?.code || 'TOOL_EXECUTION_FAILED',
                message: error?.message || String(error),
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      });
    } finally {
      if (id !== undefined && id !== null) inflight.delete(String(id));
    }
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method === 'initialized') return;
    if (method === 'notifications/cancelled') {
      const targetId = params?.requestId != null ? String(params.requestId) : null;
      if (targetId && inflight.has(targetId)) {
        inflight.get(targetId).abort(new Error(params?.reason || 'MCP 客户端取消了请求。'));
        inflight.delete(targetId);
      }
      return;
    }

    if (isNotification) return;

    switch (method) {
      case 'initialize': {
        const requested = String(params?.protocolVersion || '');
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : '2024-11-05';
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: 'ad-creative-collector',
            version: PLUGIN_VERSION,
          },
        });
        return;
      }
      case 'ping':
        sendResult(id, {});
        return;
      case 'tools/list':
        sendResult(id, { tools: getMcpToolDefinitions() });
        return;
      case 'tools/call':
        await handleToolCall(id, params);
        return;
      case 'resources/list':
        sendResult(id, { resources: [] });
        return;
      case 'resources/templates/list':
        sendResult(id, { resourceTemplates: [] });
        return;
      case 'prompts/list':
        sendResult(id, { prompts: [] });
        return;
      default:
        sendError(id, -32601, `未知方法：${method}`);
    }
  }

  let buffer = Buffer.alloc(0);

  function processBuffer() {
    while (buffer.length > 0) {
      // 跳过前导空白（但不跳过非空行）
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a || buffer[start] === 0x20 || buffer[start] === 0x09)) {
        start += 1;
      }
      if (start > 0) buffer = buffer.subarray(start);
      if (!buffer.length) break;

      const prefix = buffer.subarray(0, Math.min(20, buffer.length)).toString('ascii');
      if (/^Content-Length:/i.test(prefix)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) break;
        const headerText = buffer.subarray(0, headerEnd).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) break;
        framingMode = 'content-length';
        const jsonText = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        buffer = buffer.subarray(bodyStart + length);
        try {
          const parsed = JSON.parse(jsonText);
          void dispatchMessage(parsed);
        } catch (error) {
          sendError(null, -32700, `JSON 解析失败：${error.message}`);
        }
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx < 0) break;
      const line = buffer.subarray(0, newlineIdx).toString('utf8').trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (!line) continue;
      framingMode = 'newline';
      try {
        const parsed = JSON.parse(line);
        void dispatchMessage(parsed);
      } catch (error) {
        sendError(null, -32700, `JSON 解析失败：${error.message}`);
      }
    }
  }

  function start() {
    input.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      processBuffer();
    });
    input.resume?.();
  }

  async function close() {
    for (const abort of inflight.values()) abort.abort(new Error('MCP 服务正在关闭。'));
    inflight.clear();
    if (webPanel) {
      await webPanel.close().catch(() => {});
      webPanel = null;
    }
  }

  return { start, close, dispatchMessage };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Stdio 模式下严禁任何模块通过 console.log 污染 stdout JSON-RPC 帧
  const writeStderr = (...args) => {
    process.stderr.write(`${args.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ')}\n`);
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.debug = writeStderr;
  console.warn = writeStderr;

  const server = createMcpServer();
  server.start();
  const shutdown = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
