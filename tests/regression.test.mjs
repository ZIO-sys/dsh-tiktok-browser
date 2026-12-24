import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { dispatchSettings } from '../native-settings-transport.mjs';
import { CAPTCHA_TEXT_PATTERN, CAPTCHA_TITLE_PATTERN } from '../browser-launcher.mjs';
import { ensurePage } from '../browser-pages.mjs';
import { createStore } from '../collect/store.mjs';
import { runDiagnostics } from '../diagnostics.mjs';
import { createSettingsService } from '../services/settings-service.mjs';
import { createModelGateway, resolveModelRoute } from '../services/model-gateway.mjs';
import { parseProxyServer, probeDirectTiktokHttps, probeLocalProxyFallback, resolveProxyMode } from '../services/system-proxy.mjs';

const NO_PROXY_ENV = Object.freeze({});

test('自动代理模式兼容配置、代理池和环境变量', () => {
  assert.equal(resolveProxyMode({}, NO_PROXY_ENV), 'system');
  assert.equal(resolveProxyMode({ proxy: { mode: 'auto' } }, NO_PROXY_ENV), 'system');
  assert.equal(resolveProxyMode({ proxy: { server: 'http://127.0.0.1:7890' } }, NO_PROXY_ENV), 'manual');
  assert.equal(resolveProxyMode({ proxy: { pool: ['http://127.0.0.1:7890'] } }, NO_PROXY_ENV), 'manual');
  assert.equal(resolveProxyMode({ proxy: { pool: ['', '  '] } }, NO_PROXY_ENV), 'system');
  assert.equal(resolveProxyMode({}, { TIKTOK_PROXY_SERVER: 'http://127.0.0.1:7890' }), 'manual');
  assert.equal(resolveProxyMode({ proxy: { mode: 'auto' } }, { TIKTOK_PROXY_SERVER: 'http://127.0.0.1:7890' }), 'manual');
  assert.equal(resolveProxyMode({ proxy: { mode: 'system', server: 'http://127.0.0.1:7890' } }, NO_PROXY_ENV), 'system');
  assert.equal(resolveProxyMode({ proxy: { mode: 'manual' } }, NO_PROXY_ENV), 'manual');
});

test('Windows 代理地址解析保留 SOCKS 协议以便明确拒绝', () => {
  assert.equal(parseProxyServer('127.0.0.1:7890'), '127.0.0.1:7890');
  assert.equal(parseProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891'), '127.0.0.1:7891');
  assert.equal(parseProxyServer('socks=127.0.0.1:1080'), 'socks://127.0.0.1:1080');
  assert.equal(parseProxyServer('proxy-with-default-port'), 'proxy-with-default-port');
  assert.equal(parseProxyServer(''), null);
});

test('默认模型实时读取宿主选择，并支持跨提供商覆盖', () => {
  const host = { currentSelection: () => ({ provider: 'workbuddy', model: 'glm-5.2' }) };
  const route = resolveModelRoute({ config: { model: { source: 'legacy' } }, env: NO_PROXY_ENV, agentDefaultModel: host });
  assert.equal(route.provider, 'workbuddy');
  assert.equal(route.model, 'glm-5.2');

  const overridden = resolveModelRoute({
    config: { model: { source: 'legacy', textModel: 'other/deepseek-v4-flash' } },
    kind: 'text',
    env: NO_PROXY_ENV,
    agentDefaultModel: host,
  });
  assert.equal(overridden.provider, 'other');
  assert.equal(overridden.model, 'deepseek-v4-flash');

  const qualifiedId = resolveModelRoute({
    config: { model: { source: 'dsh', textModel: 'workbuddy/openai/gpt-4o' } },
    kind: 'text',
    env: NO_PROXY_ENV,
    agentDefaultModel: host,
  });
  assert.equal(qualifiedId.provider, 'workbuddy');
  assert.equal(qualifiedId.model, 'openai/gpt-4o');
});

test('实际模型调用使用覆盖项指定的提供商和模型', async () => {
  const calls = [];
  const llm = {
    async resolveModelInfo(provider, model) {
      calls.push({ type: 'resolve', provider, model });
      return { inputModalities: ['text'], reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } };
    },
    async *stream(input) {
      calls.push({ type: 'stream', input });
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'usage', usage: { total_tokens: 1 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const gateway = createModelGateway({
    config: { model: { source: 'legacy', textModel: 'other/deepseek-v4-flash' } },
    env: NO_PROXY_ENV,
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'workbuddy', model: 'glm-5.2', reasoningEffort: 'high' }) },
  });
  const result = await gateway.chat({ kind: 'text', messages: [{ role: 'user', content: 'ping' }] });
  assert.equal(result.ok, true, result.message);
  assert.equal(calls[0].provider, 'other');
  assert.equal(calls[0].model, 'deepseek-v4-flash');
  assert.equal(calls[1].input.provider, 'other');
  assert.equal(calls[1].input.model, 'deepseek-v4-flash');
});

test('自定义 OpenAI 接口不会截断包含斜杠的模型 ID', () => {
  const route = resolveModelRoute({
    config: {
      model: {
        source: 'openai-compatible',
        textModel: 'openai/gpt-4o',
        api: { baseUrl: 'https://example.invalid/v1', model: 'fallback-model' },
      },
    },
    kind: 'text',
    env: NO_PROXY_ENV,
    agentDefaultModel: null,
  });
  assert.equal(route.source, 'openai-compatible');
  assert.equal(route.provider, null);
  assert.equal(route.model, 'openai/gpt-4o');
});

test('旧代理凭据不回显，保存时清理，代理模式可切回自动', () => {
  const root = mkdtempSync(join(tmpdir(), 'tiktok-browser-settings-'));
  const configFile = join(root, 'config.json');
  try {
    writeFileSync(configFile, JSON.stringify({
      proxy: { mode: 'system', username: 'legacy-user', password: 'legacy-secret' },
      model: { api: { apiKey: 'model-secret' } },
    }), 'utf8');
    const service = createSettingsService({ paths: { configFile } });
    const before = service.public();
    assert.equal(before.config.proxy.username, undefined);
    assert.equal(before.config.proxy.password, undefined);
    assert.equal(before.config.model.api.apiKey, undefined);
    assert.equal(before.credentials.modelApiKey.configured, true);

    const updated = service.update({ proxy: { mode: 'auto' } });
    assert.equal(updated.config.proxy.mode, 'auto');
    assert.equal(service.raw().proxy.username, undefined);
    assert.equal(service.raw().proxy.password, undefined);
    assert.equal(readFileSync(configFile, 'utf8').includes('legacy-secret'), false);

    const legacyEmpty = service.update({ proxy: { mode: '' } });
    assert.equal(legacyEmpty.config.proxy.mode, '');
    assert.equal(resolveProxyMode(service.raw(), NO_PROXY_ENV), 'system');
    assert.throws(() => service.update({ proxy: { mode: 'invalid' } }), /proxy\.mode/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('系统代理检测路由已通过原生设置传输层白名单', async () => {
  const route = {
    handler(request, response) {
      response.writeHead(200);
      response.end(JSON.stringify({ ok: true, url: request.url, token: request.headers['x-tiktok-settings-token'] }));
    },
  };
  const outcome = await dispatchSettings(route, { path: '/proxy/system', input: {}, token: 'test-token' });
  assert.equal(outcome.status, 200);
  assert.equal(outcome.body.ok, true);
  assert.equal(outcome.body.url, '/api/tiktok-browser/proxy/system');
  assert.equal(outcome.body.token, 'test-token');

  const rejected = await dispatchSettings(route, { path: '/not-allowed', input: {}, token: 'test-token' });
  assert.equal(rejected.status, 400);
});

test('自检识别固定系统代理和 PAC，不再误报手动地址为空', async () => {
  let checked = 0;
  const common = {
    paths: { browserProfileDir: join(tmpdir(), 'tiktok-browser-test-no-profile'), browserControlDir: null },
    env: NO_PROXY_ENV,
    probe: () => ({ ok: true, path: 'edge' }),
    readState: () => null,
  };
  const fixed = await runDiagnostics({
    ...common,
    config: { proxy: { mode: 'system' } },
    systemProxyProbe: async () => ({ supported: true, enabled: true, server: '127.0.0.1:7890', pacUrl: null }),
    proxyCheck: async ({ proxy }) => {
      checked += 1;
      assert.equal(proxy.server, '127.0.0.1:7890');
      return { ok: true, server: proxy.server, target: 'www.tiktok.com', latencyMs: 1 };
    },
  });
  assert.equal(fixed.checks.find((item) => item.id === 'proxy-config').ok, true);
  assert.equal(fixed.checks.find((item) => item.id === 'proxy-connectivity').ok, true);
  assert.equal(checked, 1);

  const pac = await runDiagnostics({
    ...common,
    config: { proxy: { mode: 'system' } },
    systemProxyProbe: async () => ({ supported: true, enabled: false, server: null, pacUrl: 'https://example.invalid/proxy.pac' }),
    proxyCheck: async () => { throw new Error('PAC 模式不应做手动代理探测'); },
  });
  assert.equal(pac.checks.find((item) => item.id === 'proxy-config').ok, true);
  assert.match(pac.checks.find((item) => item.id === 'proxy-connectivity').detail, /PAC/);

  const tun = await runDiagnostics({
    ...common,
    config: { proxy: { mode: 'system' } },
    systemProxyProbe: async () => ({ supported: true, enabled: false, server: null, pacUrl: null }),
    directProbe: async () => ({ ok: true, target: 'www.tiktok.com', latencyMs: 55, httpStatus: 200 }),
    proxyCheck: async () => { throw new Error('TUN 直连可达时不应走手动 HTTP 代理探测'); },
  });
  assert.equal(tun.checks.find((item) => item.id === 'proxy-config').ok, true);
  assert.match(tun.checks.find((item) => item.id === 'proxy-connectivity').detail, /TUN/);

  const localFallback = await runDiagnostics({
    ...common,
    config: { proxy: { mode: 'system' } },
    systemProxyProbe: async () => ({ supported: true, enabled: false, server: null, configuredServer: '127.0.0.1:7897', pacUrl: null }),
    directProbe: async () => ({ ok: false, error: 'ETIMEDOUT' }),
    localFallbackProbe: async ({ detected }) => {
      assert.equal(detected.configuredServer, '127.0.0.1:7897');
      return { ok: true, server: '127.0.0.1:7897', proxyUrl: 'http://127.0.0.1:7897', latencyMs: 42, target: 'www.tiktok.com', httpStatus: 200 };
    },
  });
  assert.equal(localFallback.checks.find((item) => item.id === 'proxy-config').ok, true);
  assert.match(localFallback.checks.find((item) => item.id === 'proxy-connectivity').detail, /127\.0\.0\.1:7897/);
});

test('probeDirectTiktokHttps 瞬时失败自动重试且不缓存失败结果', async () => {
  let count = 0;
  const failOnce = await probeDirectTiktokHttps({
    force: true,
    retries: 0,
    fetchImpl: async () => {
      count += 1;
      throw new Error('network_down');
    },
  });
  assert.equal(failOnce.ok, false);
  assert.equal(count, 1);

  // 未传 force: true 时也不应返回刚才的失败缓存，且支持瞬时失败后第二次成功
  let attempts = 0;
  const recovered = await probeDirectTiktokHttps({
    force: false,
    retries: 1,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('first_timeout');
      return { status: 200, body: { cancel: async () => {} } };
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(attempts, 2);
});

test('ensurePage 优先复用未标记的 about:blank 标签页，避免残留空白页', async () => {
  let created = 0;
  let blankName = '';
  let fronted = 0;
  const blankPage = {
    isClosed: () => false,
    url: () => 'about:blank',
    bringToFront: async () => { fronted += 1; },
    evaluate: async (fn, arg) => {
      if (arg !== undefined) { blankName = arg; return arg; }
      return blankName;
    },
  };
  const context = {
    pages: () => [blankPage],
    newPage: async () => { created += 1; return blankPage; },
  };
  const picked = await ensurePage(context, 'search');
  assert.equal(picked, blankPage);
  assert.equal(created, 0);
  assert.equal(blankName, 'deepseek-tiktok-search');
  assert.equal(fronted, 1);
});

test('验证码文本规则精准匹配真实挑战提示，不误伤含 verify 的普通作品文案', () => {
  // 普通英文视频文案/评论不应误判为验证码
  assert.equal(CAPTCHA_TEXT_PATTERN.test('Can someone verify this hotel before booking? #travel'), false);
  assert.equal(CAPTCHA_TEXT_PATTERN.test('Age verification AR filter game challenge'), false);
  assert.equal(CAPTCHA_TITLE_PATTERN.test('Verify your IQ with this filter | TikTok'), false);

  // 真实中英文 TikTok 验证码挑战提示必须命中（含无空格中文句子）
  assert.equal(CAPTCHA_TEXT_PATTERN.test('Verify to continue'), true);
  assert.equal(CAPTCHA_TEXT_PATTERN.test('Drag the slider to fit the puzzle'), true);
  assert.equal(CAPTCHA_TEXT_PATTERN.test('请拖动滑块完成安全验证'), true);
  assert.equal(CAPTCHA_TITLE_PATTERN.test('Verify to continue'), true);
  assert.equal(CAPTCHA_TITLE_PATTERN.test('安全验证'), true);
});

test('store.clearHalt 彻底移除 halt.json 且挂起恢复路由已加入设置传输白名单', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiktok-browser-halt-'));
  try {
    const store = createStore({ stateDir: join(root, 'state'), controlDir: join(root, 'control') });
    store.writeHalt({ reason: 'CAPTCHA_REQUIRED', query: 'AR game filter' });
    assert.equal(existsSync(join(root, 'control', 'halt.json')), true);
    assert.equal(store.readHalt()?.reason, 'CAPTCHA_REQUIRED');

    store.clearHalt();
    assert.equal(existsSync(join(root, 'control', 'halt.json')), false);
    assert.equal(store.readHalt(), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const route = {
    handler(request, response) {
      response.writeHead(200);
      response.end(JSON.stringify({ ok: true, url: request.url }));
    },
  };
  const resumeOutcome = await dispatchSettings(route, { path: '/halt/resume', input: {}, token: 'test-token' });
  assert.equal(resumeOutcome.status, 200);
  assert.equal(resumeOutcome.body.url, '/api/tiktok-browser/halt/resume');

  const openOutcome = await dispatchSettings(route, { path: '/halt/open', input: { keyword: 'AR' }, token: 'test-token' });
  assert.equal(openOutcome.status, 200);
  assert.equal(openOutcome.body.url, '/api/tiktok-browser/halt/open');
});

test('发布包包含系统代理模块且版本为 v0.3.0', async () => {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.version, '0.3.0');
  assert.equal(packageJson.dsh.bundle.files.includes('services/system-proxy.mjs'), true);
  for (const file of packageJson.dsh.bundle.files) {
    assert.equal(existsSync(new URL(`../${file}`, import.meta.url)), true, `发布包缺少文件：${file}`);
  }
});
