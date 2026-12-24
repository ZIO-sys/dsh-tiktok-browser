#!/usr/bin/env node
// cli.mjs — 跨 Agent 通用命令行入口（适配 WorkBuddy、Claude Code、Codex、OpenClaw 等任意可执行命令的 Agent）。
// 用法示例：
//   node cli.mjs tools
//   node cli.mjs diagnostics
//   node cli.mjs status
//   node cli.mjs platforms
//   node cli.mjs profiles
//   node cli.mjs open [keyword]
//   node cli.mjs resume
//   node cli.mjs run --seeds "AR game filter,interactive game filter" --targetCount 5 --targetVideos 10
//   node cli.mjs collect --keywords "AR game filter" --targetVideos 5
//   node cli.mjs search --query "AR game filter" --limit 10 --download --judge
//   node cli.mjs candidates --status accepted --limit 20
//   node cli.mjs export --status accepted
//   node cli.mjs report --sinceDays 1
//   node cli.mjs call <tool_name> --json '{"...": "..."}'
//   node cli.mjs ui --port 9380 --open
//   node cli.mjs close

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { BrowserController } from './core.mjs';
import { getMcpToolDefinitions, createMcpServer } from './mcp-server.mjs';
import { startStandaloneWebServer } from './web-server.mjs';

function coerceValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (/^-?\d+\.\d+$/.test(raw)) return Number(raw);
  return raw;
}

export function parseCliArgs(argv = []) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 2) {
      const key = token.slice(2, eq);
      flags[key] = coerceValue(token.slice(eq + 1));
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = key === 'json' ? next : coerceValue(next);
      i += 1;
    }
  }
  return { positionals, flags };
}

function splitList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  return value.split(/[\n,，;；]+/).map((item) => item.trim()).filter(Boolean);
}

function printJson(value, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`, () => {
    process.exit(exitCode);
  });
}

const ALIAS_MAP = {
  status: 'tiktok_status',
  diagnostics: 'tiktok_diagnostics',
  doctor: 'tiktok_diagnostics',
  platforms: 'tiktok_platforms',
  profiles: 'tiktok_profiles',
  open: 'tiktok_open',
  resume: 'tiktok_collect_resume',
  search: 'tiktok_search',
  collect: 'tiktok_collect',
  run: 'tiktok_expand_and_collect',
  'expand-collect': 'tiktok_expand_and_collect',
  candidates: 'tiktok_candidates',
  export: 'tiktok_export',
  report: 'tiktok_report',
  config: 'tiktok_config',
  judge: 'tiktok_judge',
  download: 'tiktok_download',
  library: 'tiktok_library_list',
};

export async function runCli(argv = process.argv.slice(2), { env = process.env } = {}) {
  const { positionals, flags } = parseCliArgs(argv);
  const sub = String(positionals[0] || 'help').trim();

  if (sub === 'help' || sub === '--help' || sub === '-h' || flags.help) {
    printJson({
      ok: true,
      usage: [
        'node cli.mjs tools                                  # 列出全部可用工具与 JSON Schema',
        'node cli.mjs diagnostics                            # 本机环境、Edge、代理连通性自检',
        'node cli.mjs platforms                              # 查看支持/规划中的采集平台（tiktok/guangdada/adx）',
        'node cli.mjs profiles                               # 查看素材打分画像与模型状态',
        'node cli.mjs open [keyword]                         # 打开专用 Edge 窗口（不触碰个人浏览器）',
        'node cli.mjs resume                                 # 手动过完验证码后解除挂起',
        'node cli.mjs run --seeds "词1,词2" --targetVideos 10 # 扩展种子词并自动搜索+下载+9:16与视觉打分',
        'node cli.mjs collect --keywords "词1,词2"            # 不扩展直接按给定关键词批量采集',
        'node cli.mjs candidates --status accepted           # 查询候选素材库',
        'node cli.mjs export --status accepted               # 导出 UTF-8 BOM CSV',
        'node cli.mjs call <tool_name> --json \'{"..."}\'      # 按原始 MCP 工具名调用任意工具',
        'node cli.mjs ui --port 9380 --open                  # 启动独立本地 Web 可视化控制台',
        'node cli.mjs close                                  # 关闭专用 Edge 浏览器窗口',
      ],
    });
    return;
  }

  if (sub === 'mcp') {
    const writeStderr = (...args) => {
      process.stderr.write(`${args.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ')}\n`);
    };
    console.log = writeStderr;
    console.info = writeStderr;
    console.debug = writeStderr;
    console.warn = writeStderr;
    const server = createMcpServer({ env });
    server.start();
    return;
  }

  if (sub === 'tools') {
    const tools = getMcpToolDefinitions();
    printJson({
      ok: true,
      count: tools.length,
      tools: flags.full ? tools : tools.map((t) => ({ name: t.name, description: t.description })),
    });
    return;
  }

  if (sub === 'ui' || sub === 'web' || sub === 'panel') {
    const panel = await startStandaloneWebServer({
      port: Number(flags.port) || 9380,
      openBrowser: Boolean(flags.open),
      env,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, url: panel.url, port: panel.port, opened: panel.opened }, null, 2)}\n`);
    const shutdown = () => {
      void panel.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const controller = new BrowserController({ env });

  if (sub === 'close') {
    await controller.close();
    printJson({ ok: true, closed: true, message: '已关闭专用 Edge 浏览器连接与进程。' });
    return;
  }

  let toolName = null;
  let args = {};
  if (sub === 'call') {
    toolName = String(positionals[1] || '').trim();
    if (!toolName) {
      printJson({ ok: false, code: 'INVALID_ARGUMENT', message: '请指定工具名：node cli.mjs call <tool_name>' }, 1);
      return;
    }
  } else if (ALIAS_MAP[sub]) {
    toolName = ALIAS_MAP[sub];
  } else if (sub.startsWith('tiktok_')) {
    toolName = sub;
  } else {
    printJson({ ok: false, code: 'UNKNOWN_COMMAND', message: `未知子命令：${sub}。运行 node cli.mjs help 查看帮助。` }, 1);
    return;
  }

  if (typeof flags.json === 'string') {
    try {
      args = JSON.parse(flags.json);
    } catch (error) {
      printJson({ ok: false, code: 'INVALID_JSON', message: `--json 参数不是合法 JSON：${error.message}` }, 1);
      return;
    }
  } else {
    const { failOnError, full, ...rest } = flags;
    args = { ...rest };
    if (toolName === 'tiktok_open' && positionals[1] && !args.keyword) args.keyword = positionals[1];
    if (toolName === 'tiktok_search' && positionals[1] && !args.query) args.query = positionals[1];
    if (typeof args.seeds === 'string') args.seeds = splitList(args.seeds);
    if (typeof args.keywords === 'string') args.keywords = splitList(args.keywords);
    if (typeof args.exclude === 'string') args.exclude = splitList(args.exclude);
    if (typeof args.videoIds === 'string') args.videoIds = splitList(args.videoIds);
  }

  try {
    const result = await controller.execute(toolName, args);
    // 注意：单次 CLI 命令退出时不调 controller.close()，以便保持专用 Edge 窗口在线供下条命令快速 CDP 复用
    const code = flags.failOnError && result?.ok === false ? 1 : 0;
    printJson(result, code);
  } catch (error) {
    printJson({ ok: false, code: error?.code || 'CLI_EXECUTION_FAILED', message: error?.message || String(error) }, 1);
  }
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
  void runCli();
}
