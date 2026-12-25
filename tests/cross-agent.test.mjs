import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseDshProvidersPatch,
  resolveStandaloneDshOpenAIRoute,
} from '../services/standalone-dsh-models.mjs';
import { createModelGateway } from '../services/model-gateway.mjs';
import { listPlatforms, resolveReadyPlatform } from '../platforms/registry.mjs';
import {
  enrichSocialPetaListRequestBody,
  evaluateSocialPetaPolicy,
  normalizeSocialPetaItem,
} from '../platforms/socialpeta.mjs';
import { probeMp4Boxes } from '../collect/mp4-probe.mjs';
import { createStore } from '../collect/store.mjs';
import { runSearch } from '../collect/pipeline.mjs';
import { createMcpServer, getMcpToolDefinitions } from '../mcp-server.mjs';
import { parseCliArgs } from '../cli.mjs';
import { startStandaloneWebServer } from '../web-server.mjs';
import { BrowserController } from '../core.mjs';
import {
  DEFAULT_FRAME_COUNT,
  describeFrameStage,
  findFfmpeg,
  frameTimes,
  resolveBundledFfmpeg,
} from '../collect/frames.mjs';
import { buildPrompt } from '../collect/judge-model.mjs';
import {
  normalizePathForCompare,
  parseProfileProcessCommandLine,
  probeEdgeInstallation,
} from '../browser-host.mjs';
import { resolveNodeExecutable } from '../runtime-paths.mjs';
import { parseMacScutilProxy } from '../services/system-proxy.mjs';
import { describeEdge, describeFfmpeg } from '../diagnostics.mjs';

function makeBox(type, payload) {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, 'ascii');
  payload.copy(buf, 8);
  return buf;
}

/** 构造最小合法 ISO-BMFF MP4 文件（体积 > 12KB，含 ftyp + moov(mvhd + trak(tkhd)) + mdat） */
function buildSyntheticMp4({ width = 1080, height = 1920, durationSec = 20, rotate90 = false } = {}) {
  const ftypPayload = Buffer.alloc(12);
  ftypPayload.write('isom', 0, 4, 'ascii');
  const ftyp = makeBox('ftyp', ftypPayload);

  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload[0] = 0; // version 0
  mvhdPayload.writeUInt32BE(1000, 12); // timescale = 1000
  mvhdPayload.writeUInt32BE(Math.round(durationSec * 1000), 16);
  const mvhd = makeBox('mvhd', mvhdPayload);

  const tkhdPayload = Buffer.alloc(84);
  tkhdPayload[0] = 0; // version 0
  if (rotate90) {
    // 90 deg rotation matrix: a=0, b=1, c=-1, d=0
    tkhdPayload.writeInt32BE(0, 36);
    tkhdPayload.writeInt32BE(0x00010000, 40);
    tkhdPayload.writeInt32BE(-0x00010000, 48);
    tkhdPayload.writeInt32BE(0, 52);
  } else {
    tkhdPayload.writeInt32BE(0x00010000, 36);
    tkhdPayload.writeInt32BE(0x00010000, 52);
  }
  tkhdPayload.writeUInt32BE(Math.round(width * 65536), 76);
  tkhdPayload.writeUInt32BE(Math.round(height * 65536), 80);
  const tkhd = makeBox('tkhd', tkhdPayload);
  const trak = makeBox('trak', tkhd);
  const moov = makeBox('moov', Buffer.concat([mvhd, trak]));
  const mdat = makeBox('mdat', Buffer.alloc(12 * 1024, 0x11));
  return Buffer.concat([ftyp, moov, mdat]);
}

const SAMPLE_PATCH_YAML = `
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      local-gateway:
        displayName: Local Gateway
        api: openai-completions
        baseURL: http://127.0.0.1:8001/v1
        headers:
          Authorization: Bearer wb-test-token
        models:
          - id: deepseek-v4-flash
            name: DeepSeek-V4.1-Flash
            input:
              - text
              - image
      qwen-cloud:
        displayName: qwen
        apiKeyEnv: QWEN_API_KEY
        api: openai-completions
        baseURL: https://example.aliyuncs.com/compatible-mode/v1
        models:
          - id: qwen3.8-omni-flash
            name: qwen3.8-omni-flash
            input:
              - text
              - image
`;

test('standalone-dsh-models: 解析 cordis.patch.yml 与 .credentials.yaml 并在无 DSH 宿主时自动桥接 OpenAI 接口', async () => {
  const providers = parseDshProvidersPatch(SAMPLE_PATCH_YAML, {
    env: {},
    credRefs: { QWEN_API_KEY: 'sk-test-aliyun-key' },
  });
  assert.equal(providers.size, 2);
  assert.equal(providers.get('local-gateway').resolvedApiKey, 'wb-test-token');
  assert.equal(providers.get('qwen-cloud').resolvedApiKey, 'sk-test-aliyun-key');
  assert.deepEqual(providers.get('qwen-cloud').models[0].inputModalities, ['text', 'image']);

  const fakeDshRoot = mkdtempSync(join(tmpdir(), 'dsh-standalone-test-'));
  try {
    mkdirSync(join(fakeDshRoot, 'profiles', 'desktop'), { recursive: true });
    writeFileSync(join(fakeDshRoot, 'profiles', 'desktop', 'cordis.patch.yml'), SAMPLE_PATCH_YAML, 'utf8');
    writeFileSync(
      join(fakeDshRoot, '.credentials.yaml'),
      'version: 1\nrefs:\n  QWEN_API_KEY: sk-test-from-creds\n',
      'utf8',
    );

    const bridged = resolveStandaloneDshOpenAIRoute({
      route: { source: 'dsh', provider: 'qwen-cloud', model: 'qwen3.8-omni-flash' },
      dshRoot: fakeDshRoot,
      env: {},
    });
    assert.ok(bridged);
    assert.equal(bridged.source, 'openai-compatible');
    assert.equal(bridged.baseUrl, 'https://example.aliyuncs.com/compatible-mode/v1');
    assert.equal(bridged.apiKey, 'sk-test-from-creds');
    assert.equal(bridged.model, 'qwen3.8-omni-flash');

    let calledUrl = '';
    let calledAuth = '';
    const gateway = createModelGateway({
      config: {
        model: {
          source: 'dsh',
          provider: 'qwen-cloud',
          textModel: 'qwen-cloud/qwen3.8-omni-flash',
        },
      },
      dshRoot: fakeDshRoot,
      llm: null,
      env: {},
      fetchImpl: async (url, init) => {
        calledUrl = url;
        calledAuth = init?.headers?.authorization || '';
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{ message: { content: '{"keywords":["ar filter game"]}' } }],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          }),
        };
      },
    });

    assert.equal(gateway.describe('text').configured, true);
    assert.equal(gateway.describe('text').credentialSource, 'dsh-standalone-bridge');

    const reply = await gateway.chat({
      kind: 'text',
      messages: [{ role: 'user', content: 'expand' }],
    });
    assert.equal(reply.ok, true, reply.message);
    assert.equal(calledUrl, 'https://example.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal(calledAuth, 'Bearer sk-test-from-creds');
  } finally {
    rmSync(fakeDshRoot, { recursive: true, force: true });
  }
});

test('platforms/registry: 仅保留 tiktok 与广大大 socialpeta(别名 guangdada)，已彻底移除 adx', () => {
  const list = listPlatforms();
  assert.equal(list.length, 2);
  assert.ok(list.some((item) => item.id === 'tiktok' && item.name === 'tiktok' && item.ready === true));
  assert.ok(list.some((item) => item.id === 'socialpeta' && item.name === '广大大' && item.ready === true && item.proxyPolicy === 'optional'));
  assert.equal(list.some((item) => item.id === 'adx'), false);

  assert.equal(resolveReadyPlatform('tiktok').ok, true);
  assert.equal(resolveReadyPlatform('socialpeta').ok, true);
  assert.equal(resolveReadyPlatform('guangdada').ok, true);
  assert.equal(resolveReadyPlatform('guangdada').platform.id, 'socialpeta');
  assert.equal(resolveReadyPlatform('adx').code, 'PLATFORM_UNKNOWN');
  assert.equal(resolveReadyPlatform('unknown-site').code, 'PLATFORM_UNKNOWN');
});

test('mp4-probe & socialpeta: MP4 二进制分辨率/旋转矩阵/时长解析及 <=30天 & <60s 筛选规则', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mp4-probe-test-'));
  try {
    const verticalFile = join(dir, 'v.mp4');
    writeFileSync(verticalFile, buildSyntheticMp4({ width: 1080, height: 1920, durationSec: 23.4 }));
    const meta1 = probeMp4Boxes(verticalFile);
    assert.equal(meta1.width, 1080);
    assert.equal(meta1.height, 1920);
    assert.equal(meta1.duration, 23.4);

    const rotatedFile = join(dir, 'rot.mp4');
    writeFileSync(rotatedFile, buildSyntheticMp4({ width: 1920, height: 1080, durationSec: 18, rotate90: true }));
    const meta2 = probeMp4Boxes(rotatedFile);
    assert.equal(meta2.width, 1080);
    assert.equal(meta2.height, 1920);

    const nowMs = Date.UTC(2026, 11, 24, 4, 0, 0);
    const enriched = enrichSocialPetaListRequestBody(
      { keyword: 'ar game', page: 1 },
      { maxDays: 30, maxDurationSec: 60, enforce9x16: true, nowMs },
    );
    assert.deepEqual(enriched.ads_type, ['2']);
    assert.deepEqual(enriched.ads_format, ['9:16']);
    assert.equal(enriched.video_duration_begin, '1');
    assert.equal(enriched.video_duration_end, '59');
    assert.equal(enriched.duration_end, '30');
    assert.equal(enriched.seen_begin, Math.floor(nowMs / 1000) - 30 * 86_400);

    const recentOk = normalizeSocialPetaItem({
      ad_key: '9001',
      ads_type: 2,
      video_duration: 24,
      days_count: 12,
      first_seen: Math.floor(nowMs / 1000) - 10 * 86_400,
      advertiser_name: 'Puzzle Studio',
      title: 'AR Filter Mini Game',
      resource_urls: [{ video_url: 'https://cdn.example.com/9001.mp4' }],
    }, { query: 'AR game', nowMs });
    assert.equal(recentOk.videoId, 'sp_9001');
    assert.equal(evaluateSocialPetaPolicy(recentOk, { maxDays: 30, maxDurationSec: 60 }).ok, true);

    const tooOld = normalizeSocialPetaItem({
      ad_key: '9002',
      ads_type: 2,
      video_duration: 20,
      days_count: 31,
      first_seen: Math.floor(nowMs / 1000) - 35 * 86_400,
      resource_urls: [{ video_url: 'https://cdn.example.com/9002.mp4' }],
    }, { query: 'AR game', nowMs });
    assert.equal(evaluateSocialPetaPolicy(tooOld, { maxDays: 30, maxDurationSec: 60 }).reasonCode, 'SKIPPED_RECENCY');

    const tooLong = normalizeSocialPetaItem({
      ad_key: '9003',
      ads_type: 2,
      video_duration: 60,
      days_count: 5,
      first_seen: Math.floor(nowMs / 1000) - 5 * 86_400,
      resource_urls: [{ video_url: 'https://cdn.example.com/9003.mp4' }],
    }, { query: 'AR game', nowMs });
    assert.equal(evaluateSocialPetaPolicy(tooLong, { maxDays: 30, maxDurationSec: 60 }).reasonCode, 'SKIPPED_DURATION');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pipeline + socialpeta: 端到端拦截列表 JSON、前置过滤 >30天/>=60s，下载后 MP4 探针复核真实 9:16 分辨率', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sp-pipeline-test-'));
  const downloadsDir = join(root, 'downloads');
  const stateDir = join(root, 'state');
  const store = createStore({ stateDir });

  const mp4Vertical = buildSyntheticMp4({ width: 1080, height: 1920, durationSec: 21 });
  const mp4Landscape = buildSyntheticMp4({ width: 1920, height: 1080, durationSec: 19 });

  const cdnServer = http.createServer((req, res) => {
    if (req.url === '/ok-vertical.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': mp4Vertical.length });
      res.end(mp4Vertical);
      return;
    }
    if (req.url === '/bad-landscape.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': mp4Landscape.length });
      res.end(mp4Landscape);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
  const port = cdnServer.address().port;
  const nowSec = Math.floor(Date.now() / 1000);

  // 模拟 Playwright Page 在 goto 时触发 /napi/v1/creative/list 响应
  const listeners = new Map();
  let currentUrl = 'about:blank';
  const fakeSearchPage = {
    url: () => currentUrl,
    isClosed: () => false,
    bringToFront: async () => {},
    route: async () => {},
    unroute: async () => {},
    on: (evt, fn) => { listeners.set(evt, fn); },
    off: (evt) => { listeners.delete(evt); },
    evaluate: async () => ({
      url: currentUrl,
      title: 'SocialPeta - Display Ads',
      loginRequired: false,
      verificationRequired: false,
      quotaExhausted: false,
      blocked: false,
    }),
    goto: async (targetUrl) => {
      currentUrl = targetUrl;
      const onResp = listeners.get('response');
      if (onResp) {
        await onResp({
          url: () => 'https://socialpeta.com/napi/v1/creative/list',
          json: async () => ({
            id: 'SUCCESS',
            data: [
              // 1) 合格：5天内、21s，列表不含像素宽高，下载后由 MP4 探针实测 1080x1920 通过
              {
                ad_key: 'good_9x16',
                ads_type: 2,
                video_duration: 21,
                days_count: 5,
                first_seen: nowSec - 5 * 86_400,
                advertiser_name: 'AR Fun Games',
                title: 'Face tracking AR mini game',
                resource_urls: [{ video_url: `http://127.0.0.1:${port}/ok-vertical.mp4` }],
              },
              // 2) 时长 62s >= 60s -> 下载前直接拦截 skipped_duration
              {
                ad_key: 'bad_62s',
                ads_type: 2,
                video_duration: 62,
                days_count: 4,
                first_seen: nowSec - 4 * 86_400,
                resource_urls: [{ video_url: `http://127.0.0.1:${port}/bad-62s.mp4` }],
              },
              // 3) 投放 40 天 > 30 天 -> 下载前直接拦截 skipped_recency
              {
                ad_key: 'bad_40d',
                ads_type: 2,
                video_duration: 18,
                days_count: 40,
                first_seen: nowSec - 40 * 86_400,
                resource_urls: [{ video_url: `http://127.0.0.1:${port}/bad-40d.mp4` }],
              },
              // 4) 列表未报宽高但实际 MP4 是 1920x1080 横屏 -> 下载后被 MP4 探针拦截并清理原文件
              {
                ad_key: 'bad_16x9_mp4',
                ads_type: 2,
                video_duration: 19,
                days_count: 3,
                first_seen: nowSec - 3 * 86_400,
                resource_urls: [{ video_url: `http://127.0.0.1:${port}/bad-landscape.mp4` }],
              },
            ],
          }),
        });
      }
    },
  };

  try {
    const summary = await runSearch({
      searchPage: fakeSearchPage,
      getPage: async () => fakeSearchPage,
      store,
      config: { collect: { minDelayMs: 1, maxDelayMs: 2 } },
      query: 'AR game filter',
      limit: 10,
      platform: 'socialpeta',
      maxAdDays: 30,
      maxDurationSec: 60,
      download: true,
      downloadsDir,
      judge: false,
    });

    assert.equal(summary.ok, true, summary.message);
    assert.equal(summary.platform, 'socialpeta');
    assert.equal(summary.found, 4);
    assert.equal(summary.skippedDuration, 1);
    assert.equal(summary.skippedRecency, 1);
    assert.equal(summary.skippedAspect, 1);
    assert.equal(summary.downloaded, 1);
    assert.equal(summary.succeeded, 1);

    const saved = store.loadCandidates();
    const good = saved.get('sp_good_9x16');
    assert.equal(good.status, 'archived');
    assert.equal(good.video.width, 1080);
    assert.equal(good.video.height, 1920);
    assert.equal(existsSync(good.archive.file), true);

    const badLandscape = saved.get('sp_bad_16x9_mp4');
    assert.equal(badLandscape.status, 'skipped_aspect');
    assert.equal(badLandscape.archive, null);
  } finally {
    await new Promise((resolve) => cdnServer.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('mcp-server: 支持换行分隔 JSON-RPC 2.0 与 Content-Length 双协议帧', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tiktok-mcp-test-'));
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new BrowserController({ env: { TIKTOK_BROWSER_HOME: home } });
  const server = createMcpServer({ controller, input, output, env: { TIKTOK_BROWSER_HOME: home } });
  server.start();

  const received = [];
  output.on('data', (chunk) => {
    received.push(chunk.toString('utf8'));
  });

  try {
    const tools = getMcpToolDefinitions();
    assert.ok(tools.some((t) => t.name === 'tiktok_expand_and_collect'));
    assert.ok(tools.some((t) => t.name === 'tiktok_platforms'));
    assert.ok(tools.some((t) => t.name === 'tiktok_web_panel'));

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tiktok_platforms', arguments: {} } })}\n`);

    await new Promise((resolve) => setTimeout(resolve, 120));
    const lines = received.join('').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(lines[0].id, 1);
    assert.equal(lines[0].result.protocolVersion, '2025-03-26');
    assert.equal(lines[0].result.serverInfo.name, 'ad-creative-collector');

    assert.equal(lines[1].id, 2);
    assert.equal(lines[1].result.isError, false);
    const platformData = JSON.parse(lines[1].result.content[0].text);
    assert.equal(platformData.ok, true);
    assert.ok(platformData.platforms.some((p) => p.id === 'socialpeta' && p.ready === true));

    received.length = 0;
    const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' });
    input.write(`Content-Length: ${Buffer.byteLength(pingBody, 'utf8')}\r\n\r\n${pingBody}`);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const rawReply = received.join('');
    assert.match(rawReply, /^Content-Length:\s*\d+\r\n\r\n/);
    const jsonPart = rawReply.split('\r\n\r\n')[1];
    assert.equal(JSON.parse(jsonPart).id, 99);
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('web-server & cli: 独立本地 Web 控制台提供 HTML、client.js 与 /api/tiktok-browser/state', async () => {
  const parsed = parseCliArgs(['run', '--platform', 'socialpeta', '--seeds', 'AR filter,game', '--targetVideos', '10', '--download=false']);
  assert.deepEqual(parsed.positionals, ['run']);
  assert.equal(parsed.flags.platform, 'socialpeta');
  assert.equal(parsed.flags.seeds, 'AR filter,game');
  assert.equal(parsed.flags.targetVideos, 10);
  assert.equal(parsed.flags.download, false);

  const home = mkdtempSync(join(tmpdir(), 'tiktok-web-test-'));
  let panel = null;
  try {
    panel = await startStandaloneWebServer({
      port: 19380,
      openBrowser: false,
      env: { TIKTOK_BROWSER_HOME: home },
    });
    const htmlRes = await fetch(`${panel.url}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /广告素材采集控制台/);
    assert.doesNotMatch(htmlText, /esm\.sh/);

    const reactRes = await fetch(`${panel.url}/vendor/react.production.min.js`);
    assert.equal(reactRes.status, 200);
    const reactDomRes = await fetch(`${panel.url}/vendor/react-dom.production.min.js`);
    assert.equal(reactDomRes.status, 200);

    const stateRes = await fetch(`${panel.url}/api/tiktok-browser/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(typeof stateJson.token, 'string');
    assert.ok(Array.isArray(stateJson.profiles));
  } finally {
    await panel?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('v0.3.1 开箱即用: 内置 @ffmpeg-installer/ffmpeg 解析、Node 20+ 兼容与 Edge->Chrome 跨平台自动回退', () => {
  // 1) Node 版本放宽到 >= 20.0.0
  assert.equal(resolveNodeExecutable({ executable: '/usr/local/bin/node', versions: { node: '20.0.0' }, env: {} }).ok, true);
  assert.equal(resolveNodeExecutable({ executable: '/usr/local/bin/node', versions: { node: '22.13.0' }, env: {} }).ok, true);
  assert.equal(resolveNodeExecutable({ executable: '/usr/local/bin/node', versions: { node: '18.19.1' }, env: {} }).code, 'NODE_VERSION_UNSUPPORTED');

  // 2) 内置预编译 ffmpeg 解析（支持 @ffmpeg-installer/ffmpeg 与 ffmpeg-static 回退，以及真实内置包校验）
  const fakeInstallerPath = '/opt/pkg/node_modules/@ffmpeg-installer/darwin-arm64/ffmpeg';
  const resolvedInstaller = resolveBundledFfmpeg({
    env: {},
    exists: (p) => p === fakeInstallerPath,
    requireFromRoot: (_root, name) => (name === '@ffmpeg-installer/ffmpeg' ? { path: fakeInstallerPath } : null),
  });
  assert.equal(resolvedInstaller, fakeInstallerPath);

  const fakeStaticPath = 'C:\\pkg\\node_modules\\ffmpeg-static\\ffmpeg.exe';
  const resolvedStatic = resolveBundledFfmpeg({
    env: {},
    exists: (p) => p === fakeStaticPath,
    requireFromRoot: (_root, name) => {
      if (name === '@ffmpeg-installer/ffmpeg') throw new Error('MODULE_NOT_FOUND');
      if (name === 'ffmpeg-static') return fakeStaticPath;
      return null;
    },
  });
  assert.equal(resolvedStatic, fakeStaticPath);

  const realFfmpeg = findFfmpeg({ env: { PATH: '' } });
  assert.ok(realFfmpeg && existsSync(realFfmpeg), `应从内置依赖或本机环境找到真实 ffmpeg，实际得到：${realFfmpeg}`);
  assert.equal(describeFfmpeg({ PATH: '' }).ok, true);

  // 3) Windows 与 macOS 的 Edge -> Google Chrome 自动回退
  const winChromeFallback = probeEdgeInstallation({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    exists: (p) => p === 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  });
  assert.equal(winChromeFallback.ok, true);
  assert.equal(winChromeFallback.kind, 'chrome');
  assert.equal(winChromeFallback.fallback, true);
  assert.match(describeEdge(() => winChromeFallback).detail, /已自动回退至 Google Chrome/);

  const macChromeFallback = probeEdgeInstallation({
    platform: 'darwin',
    home: '/Users/alice',
    env: {},
    exists: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  assert.equal(macChromeFallback.ok, true);
  assert.equal(macChromeFallback.kind, 'chrome');
  assert.equal(macChromeFallback.fallback, true);

  const macEdgePreferred = probeEdgeInstallation({
    platform: 'darwin',
    home: '/Users/alice',
    env: {},
    exists: (p) =>
      p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
      || p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  assert.equal(macEdgePreferred.ok, true);
  assert.equal(macEdgePreferred.kind, 'edge');
  assert.equal(macEdgePreferred.fallback, false);

  const customOverride = probeEdgeInstallation({
    platform: 'linux',
    env: { TIKTOK_BROWSER_EXECUTABLE: '/custom/brave-browser' },
    exists: (p) => p === '/custom/brave-browser',
  });
  assert.equal(customOverride.ok, true);
  assert.equal(customOverride.kind, 'custom');
  assert.equal(customOverride.path, '/custom/brave-browser');

  // 4) 跨平台进程命令行解析（兼容含空格的 macOS 路径与 Chrome 进程）
  const macTarget = normalizePathForCompare('/Users/Alice Smith/.dsh/tiktok-browser/cli-profile/', 'darwin');
  const macCmd = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/Alice Smith/.dsh/tiktok-browser/cli-profile --remote-debugging-port=9333 --proxy-server=http://127.0.0.1:7890 about:blank';
  const parsedMac = parseProfileProcessCommandLine(macCmd, macTarget, 'darwin');
  assert.ok(parsedMac);
  assert.equal(parsedMac.port, 9333);
  assert.equal(parsedMac.proxyServer, 'http://127.0.0.1:7890');
  assert.equal(
    parseProfileProcessCommandLine(`${macCmd} --type=renderer`, macTarget, 'darwin'),
    null,
  );

  // 5) macOS scutil --proxy 解析
  const scutilParsed = parseMacScutilProxy([
    '<dictionary> {',
    '  HTTPEnable : 1',
    '  HTTPPort : 7890',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPSEnable : 1',
    '  HTTPSPort : 7890',
    '  HTTPSProxy : 127.0.0.1',
    '}',
  ].join('\n'));
  assert.equal(scutilParsed.supported, true);
  assert.equal(scutilParsed.enabled, true);
  assert.equal(scutilParsed.server, '127.0.0.1:7890');

  // 6) v0.3.2 黄金前 3 秒双钩子抽帧时间轴（即使 45s 长视频也必须在前 3 秒内采样 2 帧）
  assert.equal(DEFAULT_FRAME_COUNT, 4);
  const longVideoTimes = frameTimes(45, 4);
  assert.equal(longVideoTimes.length, 4);
  assert.ok(longVideoTimes[0] <= 1.2, `第1帧应落在开场 1.2s 内，实际 ${longVideoTimes[0]}`);
  assert.ok(longVideoTimes[1] <= 3.0, `第2帧应落在前 3s 钩子窗口内，实际 ${longVideoTimes[1]}`);
  assert.ok(longVideoTimes[2] > 15 && longVideoTimes[2] < 30);
  assert.ok(longVideoTimes[3] > 30);
  assert.match(describeFrameStage(longVideoTimes[0], 0, 4), /黄金前3秒/);
  assert.match(describeFrameStage(longVideoTimes[1], 1, 4), /黄金前3秒/);

  const promptText = buildPrompt(
    { name: '游戏特效', mustHave: ['真人'], niceToHave: [], mustNot: [] },
    { desc: 'AR game', duration: 45 },
    {
      threshold: 60,
      frames: longVideoTimes.map((t, idx) => ({ time: t, stage: describeFrameStage(t, idx, 4) })),
    },
  );
  assert.match(promptText, /关键帧时间轴/);
  assert.match(promptText, /黄金前3秒·开场首帧钩子/);
});

test('v0.3.2 并发采集流水线: 多条 CDN 候选并行下载与打分，且 stopAfter 精准控流不超采', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sp-concurrent-test-'));
  const downloadsDir = join(root, 'downloads');
  const stateDir = join(root, 'state');
  const store = createStore({ stateDir });
  const mp4Vertical = buildSyntheticMp4({ width: 1080, height: 1920, durationSec: 20 });

  let activeRequests = 0;
  let maxObservedConcurrency = 0;
  let totalRequests = 0;
  const cdnServer = http.createServer((req, res) => {
    totalRequests += 1;
    activeRequests += 1;
    if (activeRequests > maxObservedConcurrency) maxObservedConcurrency = activeRequests;
    setTimeout(() => {
      activeRequests -= 1;
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': mp4Vertical.length });
      res.end(mp4Vertical);
    }, 120);
  });
  await new Promise((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
  const port = cdnServer.address().port;
  const nowSec = Math.floor(Date.now() / 1000);

  const listeners = new Map();
  let currentUrl = 'about:blank';
  const makePage = () => ({
    url: () => currentUrl,
    isClosed: () => false,
    bringToFront: async () => {},
    route: async () => {},
    unroute: async () => {},
    on: (evt, fn) => { listeners.set(evt, fn); },
    off: (evt) => { listeners.delete(evt); },
    evaluate: async () => ({
      url: currentUrl,
      title: 'SocialPeta',
      loginRequired: false,
      verificationRequired: false,
      quotaExhausted: false,
      blocked: false,
    }),
    goto: async (targetUrl) => {
      currentUrl = targetUrl;
      const onResp = listeners.get('response');
      if (onResp) {
        await onResp({
          url: () => 'https://socialpeta.com/napi/v1/creative/list',
          json: async () => ({
            id: 'SUCCESS',
            data: Array.from({ length: 6 }, (_, i) => ({
              ad_key: `conc_${i + 1}`,
              ads_type: 2,
              video_duration: 20,
              days_count: 5,
              first_seen: nowSec - 3 * 86_400,
              title: `Concurrent item ${i + 1}`,
              resource_urls: [{ video_url: `http://127.0.0.1:${port}/v_${i + 1}.mp4` }],
            })),
          }),
        });
      }
    },
  });

  try {
    // 1) 无 stopAfter 时 3 路并发全速下载 6 条
    const fullRun = await runSearch({
      searchPage: makePage(),
      getPage: async () => makePage(),
      store,
      config: { collect: { concurrency: 3, minDelayMs: 0, maxDelayMs: 0 } },
      query: 'concurrent_all',
      limit: 6,
      platform: 'socialpeta',
      download: true,
      downloadsDir,
      judge: false,
    });
    assert.equal(fullRun.ok, true);
    assert.equal(fullRun.succeeded, 6);
    assert.ok(maxObservedConcurrency >= 2, `期望观察到 >=2 并发下载，实际峰值 ${maxObservedConcurrency}`);

    // 2) stopAfter=2 时精准达标停止，不浪费后续 4 条下载
    totalRequests = 0;
    const store2 = createStore({ stateDir: join(root, 'state2') });
    const cappedRun = await runSearch({
      searchPage: makePage(),
      getPage: async () => makePage(),
      store: store2,
      config: { collect: { concurrency: 3, minDelayMs: 0, maxDelayMs: 0 } },
      query: 'concurrent_cap',
      limit: 6,
      stopAfter: 2,
      platform: 'socialpeta',
      download: true,
      downloadsDir: join(root, 'downloads2'),
      judge: false,
    });
    assert.equal(cappedRun.ok, true);
    assert.equal(cappedRun.targetReached, true);
    assert.equal(cappedRun.succeeded, 2);
    assert.equal(totalRequests, 2);
  } finally {
    await new Promise((resolve) => cdnServer.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
