// core.mjs — M1 控制器：代理自检 → 启动专用 Edge → 打开页面 → 返回状态。

import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { ensureRuntimePaths, resolveRuntimePaths } from './runtime-paths.mjs';
import { runBrowserHost, tryAttachBrowserHost, readBrowserState, clearBrowserState, BROWSER_ERROR_CODES } from './browser-host.mjs';
import { findPageByRole, describePage, ensurePage } from './browser-pages.mjs';
import { ensurePreparePage, readPageSignals, describePageState, PREPARE_HOME } from './browser-launcher.mjs';
import { checkProxy, resolveProxyConfig, PROXY_ERROR_CODES } from './proxy-check.mjs';
import { runDiagnostics } from './diagnostics.mjs';
import { createStore, CANDIDATE_STATUS } from './collect/store.mjs';
import { runSearch, dropCandidateArtifacts } from './collect/pipeline.mjs';
import { extractVideoDetail } from './collect/extract.mjs';
import { dateStamp } from './collect/archive.mjs';
import { judgeCandidate } from './collect/judge.mjs';
import { listProfiles, findProfile } from './collect/profiles.mjs';
import { createLibrary } from './collect/library.mjs';
import { runCollect } from './collect/batch.mjs';
import { buildReport } from './collect/report.mjs';
import { createSettingsService } from './services/settings-service.mjs';
import { resolveProxyMode, detectSystemProxy, probeDirectTiktokHttps, probeLocalProxyFallback } from './services/system-proxy.mjs';
import { createModelGateway, resolveModelRoute } from './services/model-gateway.mjs';
import { listStandaloneDshCatalog } from './services/standalone-dsh-models.mjs';
import { PLATFORM_IDS, listPlatforms, normalizePlatformId, resolveReadyPlatform } from './platforms/registry.mjs';
import {
  SOCIALPETA_HOME,
  DEFAULT_MAX_AD_DAYS,
  DEFAULT_MAX_DURATION_SEC,
  buildSocialPetaSearchUrl,
  readSocialPetaSignals,
} from './platforms/socialpeta.mjs';
import { createTokenBudget } from './services/token-budget.mjs';
import {
  computeDailyBudget,
  dailyBudgetExhaustedResult,
  DEFAULT_DAILY_TOKEN_BUDGET,
} from './services/daily-budget.mjs';
import { createDownloadManager } from './services/downloader.mjs';
import { expandKeywords } from './services/keyword-expander.mjs';
import { resolveDedupOptions, createDedupIndex } from './services/dedup.mjs';
import { filterCandidateRows, exportCandidatesCsv } from './services/export.mjs';
import { createRetryQueue, RETRY_DEFAULTS } from './services/retry.mjs';
import { createFeedbackStore, FEEDBACK_LIMITS } from './services/feedback.mjs';
import { createProxyPool } from './services/proxy-pool.mjs';

const PORT_RANGE = [9333, 9350];
const DEFAULT_TASK_TOKEN_BUDGET = 50_000;
const SEARCH_URL = 'https://www.tiktok.com/search?q=';
// 素材库列表默认隐藏“首次采集超过 N 天”的旧记录：只影响列表展示，不删除文件与候选数据。
// 时间基准是 collectedAt（首次入库时间），而不是 updatedAt（每次判定/下载都会刷新）。
const LIBRARY_HIDE_AFTER_DAYS = 3;

function configuredNumber(value, fallback) {
  return value === '' || value === null || value === undefined ? fallback : Number(value);
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function pickPort(preferred) {
  if (Number.isInteger(preferred) && preferred >= 1024 && preferred <= 65535 && (await isPortFree(preferred))) {
    return preferred;
  }
  for (let port = PORT_RANGE[0]; port <= PORT_RANGE[1]; port += 1) {
    if (await isPortFree(port)) return port;
  }
  return null;
}

export class BrowserController {
  #config;
  #env;
  #paths;
  #basePaths;
  #settings;
  #llm;
  #attachments;
  #agentDefaultModel;
  #sessionId;
  #revealHandler;
  #context = null;
  #host = null;
  #proxyCheckAt = 0;
  #proxyCheckResult = null;
  #proxyPoolInstance = null;
  #activeProxyServer = null;
  #systemFallbackProxy = null;

  constructor({ config = {}, env = process.env, paths = null, llm = null, attachments = null, agentDefaultModel = null, sessionId = null, revealHandler = null } = {}) {
    this.#env = env;
    this.#basePaths = paths || resolveRuntimePaths({ env });
    this.#paths = { ...this.#basePaths };
    this.#settings = createSettingsService({ paths: this.#paths, overrides: config });
    this.#config = this.#settings.raw();
    this.#llm = llm;
    this.#attachments = attachments;
    this.#agentDefaultModel = agentDefaultModel;
    this.#sessionId = sessionId || `tiktok-browser:${randomUUID()}`;
    this.#revealHandler = typeof revealHandler === 'function' ? revealHandler : null;
    this.#syncDownloadsPath();
    ensureRuntimePaths(this.#paths);
  }

  get paths() {
    return this.#paths;
  }

  #syncDownloadsPath() {
    const next = { ...this.#basePaths };
    const customDownloads = String(this.#config.downloadsDir || '').trim();
    if (customDownloads) next.downloadsDir = resolve(customDownloads);
    // P2-5 多账号只做目录隔离：不同账号配不同 browser.profileDir，登录仍需手动完成。
    const customProfile = String(this.#config?.browser?.profileDir || '').trim();
    if (customProfile) {
      next.browserProfileDir = resolve(customProfile);
      next.browserControlDir = join(next.browserProfileDir, '.control');
      next.browserStateFile = join(next.browserControlDir, 'browser.json');
    }
    this.#paths = next;
  }

  #modelGateway() {
    return createModelGateway({
      config: this.#config,
      env: this.#env,
      llm: this.#llm,
      attachments: this.#attachments,
      agentDefaultModel: this.#agentDefaultModel,
      sessionId: this.#sessionId,
    });
  }

  /**
   * 今日 token 预算状态：只汇总账本里本地日期（Asia/Shanghai）的 settle 事件。
   * 未结算的预留不计入，避免进程崩溃后余额永久为负。
   */
  dailyBudgetStatus(now = new Date()) {
    const raw = this.#config?.search?.dailyTokenBudget;
    const dailyLimit = raw === undefined || raw === null || raw === '' ? DEFAULT_DAILY_TOKEN_BUDGET : Number(raw);
    const task = configuredNumber(this.#config?.search?.tokenBudget, DEFAULT_TASK_TOKEN_BUDGET);
    return computeDailyBudget({
      ledgerPath: join(this.#paths.stateDir, 'token-usage.jsonl'),
      dailyLimit,
      taskLimit: Number.isSafeInteger(task) && task > 0 ? task : null,
      now,
    });
  }

  /** 任务开始前检查每日预算；耗尽时返回统一错误体，否则返回 null。 */
  #dailyBudgetBlocked() {
    const daily = this.dailyBudgetStatus();
    return daily.exhausted ? dailyBudgetExhaustedResult(daily) : null;
  }

  #tokenBudget() {
    const daily = this.dailyBudgetStatus();
    const task = configuredNumber(this.#config?.search?.tokenBudget, DEFAULT_TASK_TOKEN_BUDGET);
    const taskLimit = Number.isSafeInteger(task) && task > 0 ? task : null;
    const ledgerPath = join(this.#paths.stateDir, 'token-usage.jsonl');
    // 本次任务上限填 0（= 不限）且每日上限也未启用：返回不设上限的预算对象。
    // 这里若返回 null，调用方会回落到 DEFAULT_TASK_TOKEN_BUDGET（50000），0 = 不限就会失效。
    if (!daily.enabled && taskLimit == null) return createTokenBudget({ limit: Infinity, ledgerPath });
    // 每日上限更小时以每日为准；剩余为 0 时用 1 兜底，真正的拦截由调用前的 #dailyBudgetBlocked() 完成。
    const limit = daily.enabled ? Math.max(1, daily.effectiveLimit) : taskLimit;
    return createTokenBudget({ limit, ledgerPath });
  }

  #downloader() {
    return createDownloadManager({
      config: this.#config,
      paths: this.#paths,
      env: this.#env,
      getContext: () => this.#host?.context || null,
    });
  }

  #retryQueue() {
    return createRetryQueue({
      stateDir: this.#paths.stateDir,
      maxAttempts: Number(this.#config?.download?.maxAttempts) || RETRY_DEFAULTS.maxAttempts,
    });
  }

  /** P2-3 重试队列状态（只读）。 */
  retryStatus() {
    return this.#retryQueue().status();
  }

  /**
   * 被拒素材的落点：`storage.rejectedDir` 配置了就平铺到 `<dir>/<YYYY-MM-DD>/`，
   * 没配置就返回空对象 → pipeline 走原来的“直接删”。
   */
  #rejectDropOptions() {
    const root = String(this.#config?.storage?.rejectedDir || '').trim();
    if (!root) return {};
    return { mode: 'move', backupDir: join(resolve(root), dateStamp()) };
  }

  /** P2-3 清空重试队列（不动候选记录）。 */
  clearRetryQueue() {
    return this.#retryQueue().clear();
  }

  #feedbackStore() {
    return createFeedbackStore({ stateDir: this.#paths.stateDir });
  }

  /** 样例画像最近一次更新时间（决定“回流后待重建”提示）。只取 .json，跳过 .history。 */
  #profileUpdatedAt() {
    const dir = join(this.#paths.libraryDir, 'profiles');
    if (!existsSync(dir)) return null;
    let newest = null;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        const at = Date.parse(raw?.updatedAt || '');
        if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
      } catch {
        // 损坏的画像文件不影响提示计算
      }
    }
    return newest === null ? null : new Date(newest).toISOString();
  }

  #pendingRebuild() {
    return this.#feedbackStore().pendingRebuild({ profileUpdatedAt: this.#profileUpdatedAt() });
  }

  /** P2-4 读一条候选的反馈。 */
  candidateFeedback({ videoId = '' } = {}) {
    const id = String(videoId || '').trim();
    if (!id) return { ok: false, code: 'INVALID_ARGUMENT', message: '需要 videoId。' };
    const candidate = this.#store().loadCandidates().get(id);
    if (!candidate) return { ok: false, code: 'CANDIDATE_NOT_FOUND', message: `候选 ${id} 不存在。` };
    const store = this.#feedbackStore();
    return {
      ok: true,
      videoId: id,
      feedback: store.get(id),
      summary: store.summary(),
      pendingRebuild: this.#pendingRebuild(),
      limits: FEEDBACK_LIMITS,
    };
  }

  /** P2-4 列出反馈（可按分数/标签/收藏筛选）。 */
  listCandidateFeedback({ minScore = 0, maxScore = 0, tag = '', favorite = false } = {}) {
    const store = this.#feedbackStore();
    return {
      ok: true,
      entries: store.filter({ minScore, maxScore, tag, favorite }),
      summary: store.summary(),
      pendingRebuild: this.#pendingRebuild(),
      limits: FEEDBACK_LIMITS,
    };
  }

  /** P2-4 写反馈：收藏 / 1-5 分 / 标签；只写 state/feedback.jsonl，不碰样例库。 */
  saveCandidateFeedback(input = {}) {
    const id = String(input?.videoId || '').trim();
    if (!id) return { ok: false, code: 'INVALID_ARGUMENT', message: '需要 videoId。' };
    const candidate = this.#store().loadCandidates().get(id);
    if (!candidate) return { ok: false, code: 'CANDIDATE_NOT_FOUND', message: `候选 ${id} 不存在。` };
    const store = this.#feedbackStore();
    try {
      const feedback = store.upsert(input);
      return { ok: true, videoId: id, feedback, summary: store.summary(), pendingRebuild: this.#pendingRebuild() };
    } catch (error) {
      return { ok: false, code: error?.code || 'INVALID_ARGUMENT', message: error?.message || String(error) };
    }
  }

  /** P2-4 撤销一条反馈（不改样例库）。 */
  removeCandidateFeedback({ videoId = '' } = {}) {
    const id = String(videoId || '').trim();
    if (!id) return { ok: false, code: 'INVALID_ARGUMENT', message: '需要 videoId。' };
    const store = this.#feedbackStore();
    try {
      store.remove(id);
      return { ok: true, videoId: id, summary: store.summary() };
    } catch (error) {
      return { ok: false, code: error?.code || 'INVALID_ARGUMENT', message: error?.message || String(error) };
    }
  }

  /**
   * P2-4 回流：把一条候选加入正/反样例。**只有用户显式点按钮才调用**。
   * 文件缺失时明确报 FILE_MISSING，不做静默降级。
   */
  async reflowFeedback({ videoId = '', polarity = 'positive', profileId = null, describe = true, signal } = {}) {
    const id = String(videoId || '').trim();
    if (!id) return { ok: false, code: 'INVALID_ARGUMENT', message: '需要 videoId。' };
    const candidate = this.#store().loadCandidates().get(id);
    if (!candidate) return { ok: false, code: 'CANDIDATE_NOT_FOUND', message: `候选 ${id} 不存在。` };
    const file = String(candidate.archive?.file || '');
    if (!file || !existsSync(file)) {
      return {
        ok: false,
        code: 'FILE_MISSING',
        message: `候选 ${id} 的归档文件不存在（${file || '未记录路径'}），无法加入样例库。请先在“素材库”里确认文件，或重新下载。`,
      };
    }
    const target = profileId || this.#config?.search?.defaultProfileId || null;
    const result = await this.libraryAdd({ file, profileId: target, polarity, describe, signal });
    const store = this.#feedbackStore();
    store.recordReflow({
      videoId: id,
      polarity,
      profileId: target,
      ok: result.ok === true,
      code: result.code || null,
      message: result.message || null,
    });
    return {
      ...result,
      reflow: { videoId: id, polarity, profileId: target, joined: result.ok === true },
      pendingRebuild: this.#pendingRebuild(),
    };
  }

  /** 宿主新开对话默认选择的模型；“默认模型”选项据此确定提供商。 */
  #agentDefaultSelection() {
    try {
      const selection = this.#agentDefaultModel?.currentSelection?.();
      const provider = String(selection?.provider || '').trim();
      const model = String(selection?.model || '').trim();
      return provider && model ? { provider, model } : null;
    } catch {
      return null;
    }
  }

  async modelCatalog() {
    const llm = this.#llm;
    const defaultSelection = this.#agentDefaultSelection();
    if (!llm) {
      const standalone = listStandaloneDshCatalog({ env: this.#env });
      if (standalone.available) {
        return {
          ...standalone,
          defaultSelection: defaultSelection || standalone.defaultSelection,
        };
      }
      return {
        providers: [],
        models: [],
        defaultSelection,
        errors: [{ provider: null, message: '当前 DSH 未提供模型目录服务，可改用自定义 OpenAI 兼容接口。' }],
        available: false,
      };
    }
    const providers = typeof llm.listProviders === 'function'
      ? llm.listProviders().map(({ id, name, displayName }) => ({ id, name: name || displayName || id }))
      : [];
    const groups = await Promise.all(providers.map(async ({ id }) => {
      if (typeof llm.listModels !== 'function') return { models: [], error: { provider: id, message: '模型目录服务未就绪。' } };
      let timer;
      try {
        const entries = await Promise.race([
          Promise.resolve().then(() => llm.listModels(id)),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('目录查询超时')), 5_000); }),
        ]);
        const models = (Array.isArray(entries) ? entries : [])
          .filter((item) => item && item.provider === id && typeof item.id === 'string' && item.id)
          .map((item) => ({
            provider: id,
            id: item.id,
            name: typeof item.name === 'string' && item.name ? item.name : item.id,
            inputModalities: Array.isArray(item.inputModalities) ? item.inputModalities.filter((value) => ['text', 'image'].includes(value)) : [],
          }));
        return { models, error: models.length ? null : { provider: id, message: '该提供商没有可用模型。' } };
      } catch (error) {
        return { models: [], error: { provider: id, message: error?.message === '目录查询超时' ? '目录查询超时。' : '无法读取模型目录。' } };
      } finally {
        clearTimeout(timer);
      }
    }));
    return {
      providers,
      models: groups.flatMap((group) => group.models),
      defaultSelection,
      errors: groups.flatMap((group) => group.error ? [group.error] : []),
      available: providers.length > 0,
    };
  }

  downloadStatus() {
    return this.#downloader().status();
  }

  getProxyConfig() {
    return resolveProxyConfig(this.#config, this.#env);
  }

  /**
   * 读取当前配置。公开响应只返回脱敏 DTO，密钥以 configured 状态表示。
   */
  config() {
    const proxy = this.getProxyConfig();
    const mode = resolveProxyMode(this.#config, this.#env);
    return {
      ...this.#settings.public(),
      proxy: {
        mode,
        configured: mode === 'system' || proxy.configured,
        server: mode === 'system' ? null : proxy.server,
      },
    };
  }

  /**
   * 合并式更新配置并落盘；仅允许白名单字段，返回脱敏结果。
   */
  updateConfig(patch = {}) {
    try {
      const updated = this.#settings.update(patch);
      this.#config = this.#settings.raw();
      this.#syncDownloadsPath();
      ensureRuntimePaths(this.#paths);
      this.#proxyCheckAt = 0;
      this.#proxyCheckResult = null;
      this.#proxyPoolInstance = null;
      this.#systemFallbackProxy = null;
      return updated;
    } catch (error) {
      return { ok: false, code: error?.code || 'CONFIG_UPDATE_FAILED', message: error?.message || String(error) };
    }
  }

  /** P2-5 代理池：池非空时轮换，池空时沿用单代理。 */
  #proxyPool() {
    if (!this.#proxyPoolInstance) {
      const raw = this.#config?.proxy || {};
      this.#proxyPoolInstance = createProxyPool({
        pool: raw.pool || [],
        fallback: raw.server || '',
        ...(Number(raw.cooldownMs) > 0 ? { cooldownMs: Number(raw.cooldownMs) } : {}),
        ...(Number(raw.failureThreshold) > 0 ? { failureThreshold: Number(raw.failureThreshold) } : {}),
      });
    }
    return this.#proxyPoolInstance;
  }

  /** P2-5 代理池状态（只读）。 */
  proxyPoolStatus() {
    return this.#proxyPool().status();
  }

  /** P2-5 重置代理冷却（设置页“重置冷却”）。 */
  resetProxyPool() {
    return this.#proxyPool().reset();
  }

  async #proxyOption() {
    const pool = this.#proxyPool();
    // 「跟随系统代理」：默认不指定 --proxy-server（让 Edge 走 Windows 系统代理或 TUN）；
    // 但当注册表系统代理未开且 TUN 未开、由本机代理端口（如 Clash Verge 127.0.0.1:7897）自动兜底时，显式传给 Edge。
    if (resolveProxyMode(this.#config, this.#env) === 'system') {
      if (this.#systemFallbackProxy) {
        return { ok: true, option: { server: this.#systemFallbackProxy }, system: true, localFallback: true };
      }
      return { ok: true, option: null, system: true };
    }
    if (pool.enabled) {
      const picked = pool.next();
      if (!picked.ok) {
        return {
          ok: false,
          failure: { code: picked.code || PROXY_ERROR_CODES.NOT_CONFIGURED, message: picked.message },
        };
      }
      const proxy = resolveProxyConfig(
        { proxy: { ...(this.#config?.proxy || {}), server: picked.server } },
        this.#env,
      );
      if (!proxy.configured || !proxy.valid) {
        pool.reportFailure(picked.server, proxy.invalidReason || 'invalid proxy');
        return { ok: false, failure: this.#proxyFailure(proxy), pool: { server: picked.server, source: picked.source } };
      }
      return {
        ok: true,
        option: {
          server: `${proxy.protocol}://${proxy.host}:${proxy.port}`,
        },
        pool: { server: picked.server, source: picked.source, index: picked.index },
      };
    }
    const proxy = this.getProxyConfig();
    if (!proxy.configured) return { ok: false, failure: this.#proxyFailure(proxy) };
    if (!proxy.valid) return { ok: false, failure: this.#proxyFailure(proxy) };
    return {
      ok: true,
      option: {
        server: `${proxy.protocol}://${proxy.host}:${proxy.port}`,
      },
    };
  }

  #proxyFailure(proxy) {
    if (!proxy.configured) {
      return {
        code: PROXY_ERROR_CODES.NOT_CONFIGURED,
        message: '未配置代理。TikTok 在本机必须经代理访问：请在 ~/.dsh/tiktok-browser/config.json 填写 proxy.server。',
      };
    }
    return {
      code: /socks/i.test(proxy.invalidReason || '') ? PROXY_ERROR_CODES.UNSUPPORTED : PROXY_ERROR_CODES.UNREACHABLE,
      message: proxy.invalidReason || '代理地址无效。',
    };
  }

  async #checkProxy({ force = false } = {}) {
    const pool = this.#proxyPool();
    // 「跟随系统代理」：读 Windows 系统代理设置，再用系统代理地址 / TUN / 本机在线代理端口做连通性自检。
    // 注意：仅缓存 ok: true 的结果，失败不缓存，确保用户刚开启代理软件点重试可立即生效。
    if (resolveProxyMode(this.#config, this.#env) === 'system') {
      const freshSystem = Date.now() - this.#proxyCheckAt < 60_000;
      if (!force && freshSystem && this.#proxyCheckResult?.ok) return this.#proxyCheckResult;
      const detected = await detectSystemProxy({ force });
      let result;
      if (!detected.supported) {
        this.#systemFallbackProxy = null;
        result = {
          ok: false,
          code: PROXY_ERROR_CODES.NOT_CONFIGURED,
          message: '当前系统不支持自动读取系统代理（仅 Windows 支持），请改用「手动」模式填写代理地址。',
          server: null,
        };
      } else if (!detected.enabled || !detected.server) {
        if (detected.pacUrl) {
          this.#systemFallbackProxy = null;
          result = { ok: true, code: null, message: null, server: null, system: detected, note: '系统代理使用 PAC 脚本，交由浏览器处理。' };
        } else {
          // 1) 优先兼容 Clash Verge / Mihomo / Sing-box 等 TUN 透明代理模式；
          // 2) 若 TUN 未开且注册表未开系统代理，再自动探测注册表记录的端口（如 127.0.0.1:7897）及常见本机代理端口并传给 Edge。
          const direct = await probeDirectTiktokHttps({ force, timeoutMs: 20_000 });
          if (direct.ok) {
            this.#systemFallbackProxy = null;
            result = {
              ok: true,
              code: null,
              message: null,
              server: 'TUN/透明代理',
              target: direct.target,
              latencyMs: direct.latencyMs,
              httpStatus: direct.httpStatus,
              system: { ...detected, tun: true },
              note: `未开启注册表系统代理，已通过 TUN/透明代理直连 TikTok（${direct.latencyMs}ms）。`,
            };
          } else {
            const localFallback = await probeLocalProxyFallback({ detected, check: checkProxy });
            if (localFallback.ok) {
              this.#systemFallbackProxy = localFallback.proxyUrl;
              result = {
                ok: true,
                code: null,
                message: null,
                server: localFallback.server,
                fallbackProxy: localFallback.proxyUrl,
                target: localFallback.target,
                latencyMs: localFallback.latencyMs,
                httpStatus: localFallback.httpStatus,
                system: { ...detected, localFallback: true, server: localFallback.server },
                note: `注册表系统代理未开启，已自动接管本机代理端口 ${localFallback.server}（${localFallback.latencyMs}ms）。`,
              };
            } else {
              this.#systemFallbackProxy = null;
              result = {
                ok: false,
                code: PROXY_ERROR_CODES.NOT_CONFIGURED,
                message: '未检测到已启用的系统代理，TUN/直连及本机常见代理端口（7897/7890/10809）均无法访问 TikTok。请确认代理软件（如 Clash Verge）已启动且节点可用。',
                server: null,
                system: detected,
              };
            }
          }
        }
      } else {
        this.#systemFallbackProxy = null;
        const proxy = resolveProxyConfig({ proxy: { server: detected.server } }, {});
        result = { ...(await checkProxy({ proxy })), system: detected };
      }
      this.#proxyCheckAt = result.ok ? Date.now() : 0;
      this.#proxyCheckResult = result.ok ? result : null;
      this.#activeProxyServer = result.ok && result.server ? result.server : this.#activeProxyServer;
      return result;
    }
    // 池模式：每次都按轮换结果检查，并把结果回写给池（连续 2 次失败进入 10 分钟冷却）。
    if (pool.enabled) {
      const option = await this.#proxyOption();
      if (!option.ok) {
        return { ok: false, code: option.failure.code, message: option.failure.message, server: option.pool?.server || null, pool: pool.status() };
      }
      const server = option.pool.server;
      const proxy = resolveProxyConfig({ proxy: { ...(this.#config?.proxy || {}), server } }, this.#env);
      const result = await checkProxy({ proxy });
      if (result.ok) pool.reportSuccess(server);
      else pool.reportFailure(server, result.message);
      this.#activeProxyServer = server;
      return { ...result, server, pool: pool.status() };
    }
    const fresh = Date.now() - this.#proxyCheckAt < 60_000;
    if (!force && fresh && this.#proxyCheckResult?.ok) return this.#proxyCheckResult;
    const proxy = this.getProxyConfig();
    const result = await checkProxy({ proxy });
    this.#proxyCheckAt = result.ok ? Date.now() : 0;
    this.#proxyCheckResult = result.ok ? result : null;
    this.#activeProxyServer = result.ok ? proxy.server : this.#activeProxyServer;
    return result;
  }

  #resolvePlatform(platform = null) {
    return normalizePlatformId(platform || this.#config?.search?.platform || PLATFORM_IDS.TIKTOK);
  }

  async #resolveSearchPage(context, targetPlatform) {
    if (targetPlatform === PLATFORM_IDS.SOCIALPETA) {
      const existingSp = (context.pages?.() || []).find((p) => {
        try {
          return !p.isClosed?.() && /^https?:\/\/([^/]+\.)?socialpeta\.com\b/i.test(String(p.url?.() || ''));
        } catch {
          return false;
        }
      });
      if (existingSp) {
        await existingSp.bringToFront?.().catch?.(() => {});
        return existingSp;
      }
    }
    return ensurePage(context, 'search');
  }

  async #checkProxyForPlatform(platformId, options = {}) {
    const canonical = this.#resolvePlatform(platformId);
    const primary = await this.#checkProxy(options);
    if (primary.ok || canonical === PLATFORM_IDS.TIKTOK) return primary;

    // 广大大国际版 (socialpeta.com) 等 proxyPolicy = 'optional' 的平台：若未配置 TikTok 海外代理，探测直连可达性
    if (canonical === PLATFORM_IDS.SOCIALPETA && typeof globalThis.fetch === 'function') {
      try {
        const startedAt = Date.now();
        const res = await globalThis.fetch('https://socialpeta.com/en', {
          method: 'HEAD',
          signal: AbortSignal.timeout(12_000),
        });
        if (res.status >= 200 && res.status < 500) {
          return {
            ok: true,
            code: null,
            message: null,
            server: 'direct (socialpeta.com)',
            direct: true,
            latencyMs: Date.now() - startedAt,
          };
        }
      } catch {
        // 直连也不可达时回退返回原代理检查错误
      }
    }
    return primary;
  }

  async #ensureHost({ signal, allowDirectFallback = false } = {}) {
    if (this.#host?.context) {
      let alive = false;
      try {
        this.#host.context.pages();
        const browser = this.#host.browser || this.#host.context.browser?.();
        alive = !browser || typeof browser.isConnected !== 'function' || browser.isConnected();
        const pid = Number(this.#host.pid) || 0;
        if (alive && pid > 0) {
          try { process.kill(pid, 0); } catch { alive = false; }
        }
      } catch {
        alive = false;
      }
      if (alive) return { ok: true };
      await Promise.resolve(this.#host.close?.()).catch(() => {});
      this.#host = null;
    }
    let proxy = await this.#proxyOption();
    if (!proxy.ok) {
      if (allowDirectFallback) {
        proxy = { ok: true, option: null, directFallback: true };
      } else {
        return { ok: false, failure: proxy.failure };
      }
    }

    signal?.throwIfAborted?.();
    // 优先尝试接管已运行的专用 profile Edge（避免插件/宿主重载后二次启动同 profile 导致只弹 about:blank 并报 BROWSER_PROFILE_IN_USE）。
    const attached = await tryAttachBrowserHost({
      profile: this.#paths.browserProfileDir,
      controlDir: this.#paths.browserControlDir,
      proxy: proxy.option,
    });
    if (attached?.started) {
      this.#host = attached;
      return { ok: true };
    }

    const port = await pickPort(configuredNumber(this.#config.port, PORT_RANGE[0]));
    if (!port) {
      return { ok: false, failure: { code: 'PORT_UNAVAILABLE', message: '9333–9350 端口都被占用，无法启动调试端口。' } };
    }
    signal?.throwIfAborted?.();
    const result = await runBrowserHost({
      profile: this.#paths.browserProfileDir,
      controlDir: this.#paths.browserControlDir,
      port,
      proxy: proxy.option,
      launchOptions: { downloadDir: join(this.#paths.stateDir, 'aix-downloads') },
    });
    if (!result.started) {
      // 池模式下启动失败也算一次代理失败（换个出口再试由下一轮启动完成）。
      if (proxy.pool?.server) this.#proxyPool().reportFailure(proxy.pool.server, result.message || result.code);
      return { ok: false, failure: { code: result.code || BROWSER_ERROR_CODES.LAUNCH_FAILED, message: result.message } };
    }
    this.#host = result;
    return { ok: true };
  }

  /** 读取当前系统代理设置（只读，供设置页「检测系统代理」使用）。 */
  async systemProxyInfo() {
    const detected = await detectSystemProxy({ force: true });
    const mode = resolveProxyMode(this.#config, this.#env);
    if (detected.supported && !detected.enabled && !detected.pacUrl) {
      const direct = await probeDirectTiktokHttps({ force: true, timeoutMs: 20_000 });
      if (direct.ok) {
        return {
          ok: true,
          mode,
          ...detected,
          enabled: true,
          tun: true,
          server: `TUN / 透明代理（TikTok 直连可达，${direct.latencyMs}ms）`,
        };
      }
      const localFallback = await probeLocalProxyFallback({ detected, check: checkProxy });
      if (localFallback.ok) {
        return {
          ok: true,
          mode,
          ...detected,
          enabled: true,
          localFallback: true,
          server: `${localFallback.server}（本机代理端口自动识别，${localFallback.latencyMs}ms）`,
        };
      }
    }
    return { ok: true, mode, ...detected };
  }

  platforms() {
    return {
      ok: true,
      activePlatform: this.#resolvePlatform(),
      platforms: listPlatforms(),
    };
  }

  async open({ keyword = '', reuse = true, platform = null, signal } = {}) {
    const targetPlatform = this.#resolvePlatform(platform);
    const platformCheck = resolveReadyPlatform(targetPlatform);
    if (!platformCheck.ok) return { opened: false, ...platformCheck };
    const text = String(keyword || '').trim();
    const proxy = await this.#checkProxyForPlatform(targetPlatform);
    if (!proxy.ok) {
      return {
        opened: false,
        platform: targetPlatform,
        code: proxy.code,
        message: proxy.message,
        proxy: { ok: false, server: proxy.server, code: proxy.code },
        browser: null,
        page: null,
        loginRequired: false,
        verificationRequired: false,
      };
    }

    if (!reuse && this.#host) {
      await this.close();
    }

    const host = await this.#ensureHost({
      signal,
      allowDirectFallback: targetPlatform !== PLATFORM_IDS.TIKTOK,
    });
    if (!host.ok) {
      return {
        opened: false,
        platform: targetPlatform,
        code: host.failure.code,
        message: host.failure.message,
        proxy: { ok: true, server: proxy.server },
        browser: null,
        page: null,
        loginRequired: false,
        verificationRequired: false,
      };
    }

    const context = this.#host.context;
    if (targetPlatform === PLATFORM_IDS.SOCIALPETA) {
      const page = await this.#resolveSearchPage(context, targetPlatform);
      const targetUrl = text
        ? buildSocialPetaSearchUrl(text, { maxDays: Number(this.#config?.search?.maxAdDays) || DEFAULT_MAX_AD_DAYS })
        : SOCIALPETA_HOME;
      try {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await new Promise((r) => setTimeout(r, 1500));
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      await page.bringToFront?.().catch?.(() => {});
      const spSignals = await readSocialPetaSignals(page);
      if (!spSignals.verificationRequired && !spSignals.loginRequired && this.#store().readHalt()) {
        this.#store().clearHalt();
      }
      return {
        opened: true,
        platform: targetPlatform,
        mode: text ? 'search' : 'home',
        keyword: text || null,
        url: spSignals.url,
        title: spSignals.title,
        state: spSignals.loginRequired ? 'login_required' : spSignals.verificationRequired ? 'verification_required' : 'ready',
        proxy: { ok: true, server: proxy.server },
        loginRequired: spSignals.loginRequired,
        verificationRequired: spSignals.verificationRequired,
        browser: { pid: this.#host.pid || null, port: this.#host.port },
        page: describePage(page),
        code: null,
        message: spSignals.loginRequired
          ? '广大大国际版 (socialpeta.com) 要求登录：请在弹出的专用 Edge 窗口内手动登录一次，专用 profile 将持久保留登录态。'
          : spSignals.verificationRequired
            ? '广大大页面出现人机验证：请在专用 Edge 窗口内手动完成滑块验证。'
            : null,
      };
    }

    let page = await findPageByRole(context, 'prepare');
    if (!page || page.isClosed() || text) {
      page = await ensurePreparePage(context, { signal, navigate: !text });
    }
    if (text) {
      const url = `${SEARCH_URL}${encodeURIComponent(text)}`;
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }

    const signals = await readPageSignals(page);
    if (!signals.verificationRequired && this.#store().readHalt()) {
      this.#store().clearHalt();
    }
    return {
      opened: true,
      platform: targetPlatform,
      mode: text ? 'search' : 'home',
      keyword: text || null,
      url: signals.url,
      title: signals.title,
      state: describePageState(signals),
      proxy: { ok: true, server: proxy.server },
      loginRequired: signals.loginRequired,
      verificationRequired: signals.verificationRequired,
      browser: { pid: this.#host.pid || null, port: this.#host.port },
      page: describePage(page),
      code: null,
      message: signals.loginRequired
        ? '页面要求登录：请在 Edge 窗口内手动登录一次，之后专用 profile 会保留登录态。'
        : signals.verificationRequired
          ? '页面出现验证码：请在 Edge 窗口内手动完成验证。'
          : null,
    };
  }

  #store() {
    return createStore({ stateDir: this.#paths.stateDir, controlDir: this.#paths.browserControlDir });
  }

  /** 读取当前验证码/风控挂起状态（只读，不启动浏览器）。 */
  haltStatus() {
    return this.#store().readHalt();
  }

  /**
   * 检查当前运行中的专用 Edge 是否仍停留在未完成的验证码或广大大登录页。
   * 只附着已运行的专用 Edge，不主动新开进程。
   */
  async #inspectLiveTiktokVerification(halt = null) {
    let context = this.#host?.context || null;
    if (context) {
      try {
        context.pages();
        const browser = this.#host.browser || context.browser?.();
        if (browser && typeof browser.isConnected === 'function' && !browser.isConnected()) {
          context = null;
        }
      } catch {
        context = null;
      }
    }
    if (!context) {
      const proxy = await this.#proxyOption().catch(() => ({ ok: false }));
      const attached = await tryAttachBrowserHost({
        profile: this.#paths.browserProfileDir,
        controlDir: this.#paths.browserControlDir,
        proxy: proxy?.ok ? proxy.option : null,
      }).catch(() => null);
      if (attached?.started) {
        this.#host = attached;
        context = attached.context;
      }
    }
    if (!context) {
      return { browserRunning: false, hasTiktokPage: false, verificationRequired: false, loginRequired: false, url: null };
    }
    const allPages = (context.pages?.() || []).filter((p) => {
      try { return !p.isClosed?.(); } catch { return false; }
    });

    // 检查广大大 (socialpeta.com) 标签页的验证码或未完成登录态
    const spPages = allPages.filter((p) => {
      try { return /^https?:\/\/([^/]+\.)?socialpeta\.com\b/i.test(String(p.url?.() || '')); } catch { return false; }
    });
    for (const spPage of spPages) {
      const spSignals = await readSocialPetaSignals(spPage).catch(() => null);
      if (spSignals?.verificationRequired) {
        await spPage.bringToFront?.().catch?.(() => {});
        return {
          browserRunning: true,
          platform: PLATFORM_IDS.SOCIALPETA,
          verificationRequired: true,
          loginRequired: false,
          url: spSignals.url || null,
        };
      }
      if (halt?.platform === PLATFORM_IDS.SOCIALPETA && halt?.reason === 'LOGIN_REQUIRED' && spSignals?.loginRequired) {
        await spPage.bringToFront?.().catch?.(() => {});
        return {
          browserRunning: true,
          platform: PLATFORM_IDS.SOCIALPETA,
          verificationRequired: false,
          loginRequired: true,
          url: spSignals.url || null,
        };
      }
    }

    const pages = allPages.filter((p) => {
      try {
        return /^https?:\/\/([^/]+\.)?tiktok\.com\b/i.test(String(p.url?.() || ''));
      } catch {
        return false;
      }
    });
    for (const page of pages) {
      const signals = await readPageSignals(page).catch(() => null);
      if (signals?.verificationRequired) {
        await page.bringToFront?.().catch?.(() => {});
        return {
          browserRunning: true,
          platform: PLATFORM_IDS.TIKTOK,
          hasTiktokPage: true,
          verificationRequired: true,
          loginRequired: false,
          url: signals.url || null,
        };
      }
    }
    return {
      browserRunning: true,
      hasTiktokPage: pages.length > 0,
      verificationRequired: false,
      loginRequired: false,
      url: spPages[0]?.url?.() || pages[0]?.url?.() || null,
    };
  }

  /**
   * 解除验证码/登录挂起（对应设置页「已完成验证，解除挂起」与 tiktok_collect_resume 工具）：
   * 若专用 Edge 当前页面上仍有未完成的验证码或未完成的广大大登录，则将该页置顶并提示用户先完成；
   * 否则清理本地 control/halt.json 标记。
   */
  async resumeHalt() {
    const store = this.#store();
    const halt = store.readHalt();
    const live = await this.#inspectLiveTiktokVerification(halt);
    if (live.verificationRequired) {
      return {
        ok: false,
        code: 'CAPTCHA_REQUIRED',
        message: '检测到专用 Edge 窗口中仍有未完成的验证码，请先在 Edge 窗口内手动完成验证后再解除挂起。',
        halt: halt || store.writeHalt({ reason: 'CAPTCHA_REQUIRED', platform: live.platform || 'tiktok', url: live.url }),
      };
    }
    if (live.loginRequired) {
      return {
        ok: false,
        code: 'LOGIN_REQUIRED',
        message: '检测到专用 Edge 窗口中的广大大国际版 (socialpeta.com) 尚未完成登录，请先在弹出的 Edge 窗口内手动登录账号后再解除挂起。',
        halt,
      };
    }
    store.clearHalt();
    return {
      ok: true,
      cleared: Boolean(halt),
      halt: null,
      message: halt ? '已解除挂起状态，现在可以继续采集。' : '当前没有挂起状态。',
    };
  }

  /**
   * 任务启动前的挂起守卫：
   * - 若专用 Edge 打开的页面上确实还有未完成的验证码（或同平台的未完成登录），则置顶该页并阻止继续（不消耗关键词扩展 Token）；
   * - 若用户已在 Edge 中手动完成登录/验证，或切换到了其他平台，或上次挂起的浏览器已关闭，则自动清理旧标记并放行。
   */
  async #guardHaltBeforeRun(targetPlatform = null) {
    const store = this.#store();
    const halt = store.readHalt();
    if (!halt) return null;
    if (targetPlatform && halt.platform && normalizePlatformId(halt.platform) !== normalizePlatformId(targetPlatform)) {
      store.clearHalt();
      return null;
    }
    const live = await this.#inspectLiveTiktokVerification(halt);
    if (live.verificationRequired) {
      return {
        ok: false,
        code: 'CAPTCHA_REQUIRED',
        message: '专用 Edge 窗口中仍有未完成的安全验证。请先在弹出的 Edge 窗口内手动完成验证，再点击「开始采集」或「解除挂起」。',
        halt,
      };
    }
    if (live.loginRequired) {
      return {
        ok: false,
        code: 'LOGIN_REQUIRED',
        message: '专用 Edge 窗口中的广大大国际版 (socialpeta.com) 尚未登录。请先在弹出的 Edge 窗口手动登录一次（登录态会持久保留），再点击「开始采集」。',
        halt,
      };
    }
    store.clearHalt();
    return null;
  }

  async search({
    query = '',
    limit,
    detail = true,
    download = false,
    preferNoWatermark = null,
    judge = false,
    profileId = null,
    stopAfter = 0,
    onItem = null,
    platform = null,
    maxAdDays = null,
    maxDurationSec = null,
    signal,
  } = {}) {
    const targetPlatform = this.#resolvePlatform(platform);
    const platformCheck = resolveReadyPlatform(targetPlatform);
    if (!platformCheck.ok) return platformCheck;
    const text = String(query || '').trim();
    if (!text) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: '关键词不能为空。' };
    }
    const dailyBlocked = this.#dailyBudgetBlocked();
    if (dailyBlocked) return dailyBlocked;

    let judgeProfile = null;
    if (judge) {
      judgeProfile = findProfile(this.#config, profileId, this.#paths.libraryDir);
      if (!judgeProfile) {
        return { ok: false, code: 'INVALID_PROFILE', message: `未知画像：${profileId || '(空)'}。可调用 tiktok_profiles 查看可用画像。` };
      }
    }

    const haltBlocked = await this.#guardHaltBeforeRun(targetPlatform);
    if (haltBlocked) return haltBlocked;

    const proxy = await this.#checkProxyForPlatform(targetPlatform);
    if (!proxy.ok) {
      return { ok: false, code: proxy.code, message: proxy.message, proxy: { ok: false, server: proxy.server } };
    }

    const host = await this.#ensureHost({
      signal,
      allowDirectFallback: targetPlatform !== PLATFORM_IDS.TIKTOK,
    });
    if (!host.ok) {
      return { ok: false, code: host.failure.code, message: host.failure.message };
    }

    const context = this.#host.context;
    const store = this.#store();
    const searchPage = await this.#resolveSearchPage(context, targetPlatform);
    const getPage = (role) => ensurePage(context, role);

    const summary = await runSearch({
      searchPage,
      getPage,
      store,
      config: this.#config,
      query: text,
      limit,
      platform: targetPlatform,
      maxAdDays,
      maxDurationSec,
      stopAfter,
      onItem,
      detail,
      download,
      downloadsDir: this.#paths.downloadsDir,
      preferNoWatermark,
      judge,
      judgeProfile,
      judgePaths: judge ? this.#paths : null,
      judgeApi: null,
      judgeConfig: this.#config.judge || {},
      modelGateway: this.#modelGateway(),
      budget: this.#tokenBudget(),
      downloadManager: this.#downloader(),
      stateDir: this.#paths.stateDir,
      retryQueue: this.#retryQueue(),
      signal,
    });

    return { ...summary, proxy: { ok: true, server: proxy.server } };
  }

  /**
   * 下载已入库的候选作品（不重新搜索）。
   * @param {object} options
   * @param {string} [options.query] 只下载该关键词下的候选
   * @param {string[]} [options.videoIds] 指定作品 ID 列表（优先于 query）
   * @param {number} [options.limit] 最多下载几条
   * @param {boolean} [options.preferNoWatermark] 优先无水印地址（playAddr）
   */
  async download({ query = '', videoIds = null, limit = 10, preferNoWatermark = null, signal } = {}) {
    const noWatermark = preferNoWatermark === null
      ? this.#config?.download?.preferNoWatermark !== false
      : preferNoWatermark !== false;
    const haltBlocked = await this.#guardHaltBeforeRun();
    if (haltBlocked) return haltBlocked;

    const proxy = await this.#checkProxy();
    if (!proxy.ok) {
      return { ok: false, code: proxy.code, message: proxy.message, proxy: { ok: false, server: proxy.server } };
    }

    const host = await this.#ensureHost({ signal });
    if (!host.ok) {
      return { ok: false, code: host.failure.code, message: host.failure.message };
    }

    const context = this.#host.context;
    const store = this.#store();
    const wanted = Array.isArray(videoIds) ? new Set(videoIds.map(String)) : null;
    const text = String(query || '').trim();
    const downloadManager = this.#downloader();
    const urlOnlyDownload = downloadManager.status().channel !== 'page';

    const rows = store.listCandidates({ limit: 1000 }).filter((row) => {
      if (!row?.videoId) return false;
      if (wanted && !wanted.has(String(row.videoId))) return false;
      if (!wanted && text && row.query !== text) return false;
      if (row.status === CANDIDATE_STATUS.ARCHIVED) return false;
      // P1-5：语言不符的候选已经决定不下载，绕过筛选单独补下载也不做，避免白花流量。
      if (row.status === CANDIDATE_STATUS.SKIPPED_LANGUAGE) return false;
      // 画幅不符的候选同理：非 9:16 竖屏不再补下载。
      if (row.status === CANDIDATE_STATUS.SKIPPED_ASPECT) return false;
      return urlOnlyDownload
        ? Boolean(row.url || row.video?.downloadAddr || row.video?.playAddr)
        : Boolean(row.video?.downloadAddr || row.video?.playAddr);
    });

    const max = Math.max(1, Math.min(Number(limit) || 10, 200));
    const picked = rows.slice(0, max);
    if (!picked.length) {
      return { ok: true, downloaded: 0, failed: 0, skipped: 0, message: '没有可下载的候选（可能都已归档或缺少地址）。', items: [] };
    }

    const videoPage = await ensurePage(context, 'video');
    const items = [];
    let downloaded = 0;
    let failed = 0;

    for (const candidate of picked) {
      const archived = await downloadManager.download({
        page: videoPage,
        candidate,
        downloadsDir: this.#paths.downloadsDir,
        keyword: candidate.query || text || 'untitled',
        preferNoWatermark: noWatermark,
        signal,
        refresh: async (videoId) => {
          const again = await extractVideoDetail(videoPage, { videoId, url: candidate.url, waitMs: 1500 });
          return again.ok ? again.data : null;
        },
      });

      if (archived.ok) {
        downloaded += 1;
        store.upsertCandidate({
          ...candidate,
          status: CANDIDATE_STATUS.ARCHIVED,
          archive: {
            file: archived.file,
            bytes: archived.bytes,
            source: archived.source,
            channel: archived.channel || 'page',
            watermark: archived.watermark || 'unknown',
            skipped: Boolean(archived.skipped),
          },
        });
        items.push({
          videoId: candidate.videoId,
          ok: true,
          file: archived.file,
          bytes: archived.bytes,
          source: archived.source,
          channel: archived.channel || 'page',
          skipped: Boolean(archived.skipped),
        });
      } else {
        failed += 1;
        store.upsertCandidate({
          ...candidate,
          status: CANDIDATE_STATUS.DOWNLOAD_FAILED,
          archiveError: { code: archived.code, message: archived.message, channel: archived.channel || null, manualRequired: archived.manualRequired === true },
        });
        items.push({
          videoId: candidate.videoId,
          ok: false,
          code: archived.code,
          message: archived.message,
          channel: archived.channel || null,
          manualRequired: archived.manualRequired === true,
        });
        if (archived.manualRequired) break;
      }
    }

    return {
      ok: downloaded > 0,
      query: text || null,
      requested: picked.length,
      downloaded,
      failed,
      manualDownloadRequired: items.some((item) => item.manualRequired === true),
      downloadsDir: this.#paths.downloadsDir,
      items,
      proxy: { ok: true, server: proxy.server },
    };
  }

  profiles() {
    return {
      ok: true,
      profiles: listProfiles(this.#config, this.#paths.libraryDir).map((profile) => ({
        id: profile.id,
        name: profile.name,
        threshold: profile.threshold,
        keywords: profile.keywords || [],
        mustHave: profile.mustHave || [],
        niceToHave: profile.niceToHave || [],
        mustNot: profile.mustNot || [],
        guidance: profile.guidance || '',
        generated: profile.generated === true,
        sampleCount: profile.sampleCount || 0,
        negativeCount: profile.negativeCount || 0,
      })),
      judge: {
        threshold: this.#config?.judge?.threshold ?? 60,
        modelWeight: this.#config?.judge?.modelWeight ?? 0.6,
        prefilter: this.#config?.judge?.prefilter ?? 'off',
        dedup: this.#config?.dedup?.enabled === true,
        model: this.#modelGateway().describe('vision').model || null,
        modelSource: this.#modelGateway().describe('vision').source,
        modelConfigured: this.#modelGateway().describe('vision').configured,
      },
      library: { dir: this.#paths.libraryDir },
    };
  }

  /** P2-1 去重状态：配置 + 指纹索引条数（只读，不计算任何指纹）。 */
  dedupStatus() {
    const options = resolveDedupOptions(this.#config);
    const index = createDedupIndex({ stateDir: this.#paths.stateDir, options });
    return {
      enabled: options.enabled,
      videoDistance: options.videoDistance,
      textSimilarity: options.textSimilarity,
      textOnlySimilarity: options.textOnlySimilarity,
      frames: options.frames,
      indexed: index.size(),
    };
  }

  #library() {
    return createLibrary({
      libraryDir: this.#paths.libraryDir,
      env: this.#env,
      modelGateway: this.#modelGateway(),
      budgetFactory: () => this.#tokenBudget(),
    });
  }

  /** 查看样例库：样例清单 + 索引统计 + 正/反样例数量。 */
  library() {
    const lib = this.#library();
    // 文件夹计数与内容必须来自全量索引；截断到前 500 条会漏掉后续画像文件夹。
    const samples = lib.listSamples({ limit: 100_000 });
    const byProfile = {};
    for (const sample of samples) {
      const key = sample.profileId || 'unassigned';
      byProfile[key] = (byProfile[key] || 0) + 1;
    }
    const negatives = samples.filter((sample) => sample.polarity === 'negative').length;
    return {
      ok: true,
      dir: this.#paths.libraryDir,
      count: samples.length,
      byProfile,
      positiveCount: samples.length - negatives,
      negativeCount: negatives,
      unassigned: lib.countUnassigned(),
      defaultsHidden: lib.loadState().defaultsHidden,
      samples: samples.map((sample) => ({
        id: sample.id || sample.sampleId,
        file: sample.file,
        bytes: Number(sample.bytes) || 0,
        profileId: sample.profileId || null,
        polarity: sample.polarity === 'negative' ? 'negative' : 'positive',
        query: sample.query || null,
        duration: sample.meta?.duration ?? null,
        desc: String(sample.meta?.desc || '').slice(0, 120),
        hasFeatures: Boolean(sample.features),
        addedAt: sample.addedAt || null,
      })),
    };
  }

  /**
   * 素材库分页查询：只返回列表需要的小字段，避免把整库塞进每 2.5s 轮询的 /state。
   * 同一 videoId 以最后一条候选为准（store.loadCandidates 已去重）。
   */
  libraryCandidates({ status = '', query = '', sinceDays = 0, date = '', limit = 30, offset = 0, minScore = 0, tag = '', videoId = '' } = {}) {
    const store = this.#store();
    const rows = [...store.loadCandidates().values()];
    // 筛选逻辑与导出共用同一实现，保证 CSV 行数与这里一致。
    // 列表默认隐藏 3 天前的旧记录（只影响展示，不删文件/数据）。三种情况绕过该隐藏：
    //   1) 按 videoId 精确检索 —— 旧素材仍要能查到；
    //   2) 用户主动把「时间范围」放宽到 7/30 天 —— 此时按用户所选范围显示，避免下拉框形同虚设；
    //   3) 用户按「采集日期」筛选 —— 选到哪一天就显示哪一天，包括 3 天前的旧日期。
    // 导出不走这里的 maxAgeDays，保持全量。
    const exactVideoId = String(videoId || '').trim();
    const wantedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '').trim()) ? String(date).trim() : '';
    const wideRange = Number(sinceDays) > LIBRARY_HIDE_AFTER_DAYS;
    const matched = filterCandidateRows(rows, {
      status,
      query,
      sinceDays,
      date: wantedDate,
      videoId: exactVideoId,
      maxAgeDays: exactVideoId || wideRange || wantedDate ? 0 : LIBRARY_HIDE_AFTER_DAYS,
    });
    // P2-4：人工评分/标签筛选（只在设置页生效，导出仍按状态/关键词/时间）。
    const feedback = this.#feedbackStore();
    const lowScore = Number(minScore) || 0;
    const wantedTag = String(tag || '').trim().toLowerCase();
    const scored = lowScore > 0 || wantedTag
      ? matched.filter((row) => {
          const value = feedback.get(row.videoId);
          if (!value) return false;
          if (lowScore > 0 && !(Number(value.score) >= lowScore)) return false;
          if (wantedTag && !(value.tags || []).some((item) => String(item).toLowerCase() === wantedTag)) return false;
          return true;
        })
      : matched;
    const total = scored.length;
    const size = Math.max(1, Math.min(Number(limit) || 30, 100));
    const start = Math.max(0, Math.min(Number(offset) || 0, Math.max(0, total - 1)));
    const page = scored.slice(start, start + size).map((row) => {
      const file = String(row.archive?.file || '');
      const exists = Boolean(file) && existsSync(file);
      const score = Number(row.judge?.score);
      const own = feedback.get(row.videoId);
      return {
        videoId: String(row.videoId || ''),
        status: row.status || 'unknown',
        query: row.query || '',
        author: row.author?.uniqueId || row.author?.nickname || '',
        nickname: row.author?.nickname || '',
        desc: String(row.desc || '').replace(/\s+/g, ' ').slice(0, 120),
        duration: Number(row.duration) || 0,
        score: Number.isFinite(score) ? score : null,
        verdict: row.judge?.verdict || '',
        language: row.language?.code && row.language.code !== 'unknown' ? row.language.code : '',
        url: row.url || '',
        updatedAt: row.updatedAt || '',
        collectedAt: row.collectedAt || '',
        archive: { file: exists ? file : '', bytes: Number(row.archive?.bytes) || 0, exists },
        feedback: own
          ? { favorite: own.favorite === true, score: own.score ?? null, tags: own.tags || [], at: own.at || null, reflow: own.reflow || null }
          : null,
      };
    });

    return {
      ok: true,
      total,
      offset: start,
      limit: size,
      hasMore: total > 0 && start + size < total,
      counts: store.countCandidates(),
      statuses: Object.values(CANDIDATE_STATUS),
      candidates: page,
    };
  }

  /**
   * P2-2 导出候选 CSV：筛选口径与 libraryCandidates 完全一致（同一个 filterCandidateRows）。
   * 只读候选库，写 exports/candidates-YYYY-MM-DD.csv（UTF-8 BOM）。
   */
  exportCandidates({ status = '', query = '', sinceDays = 0, date = '' } = {}) {
    const store = this.#store();
    const rows = [...store.loadCandidates().values()];
    const wantedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '').trim()) ? String(date).trim() : '';
    const matched = filterCandidateRows(rows, { status, query, sinceDays, date: wantedDate });
    const exportsDir = join(this.#paths.stateDir, 'exports');
    const result = exportCandidatesCsv({ rows: matched, exportsDir });
    return {
      ...result,
      filters: {
        status: String(status || 'all') || 'all',
        query: String(query || ''),
        sinceDays: Number(sinceDays) || 0,
        date: wantedDate,
      },
      counts: store.countCandidates(),
    };
  }

  /**
   * 在资源管理器里定位文件。只接受归档目录、样例库、日报目录或导出目录内的真实文件，
   * `resolve` 之后再校验，挡住 `..` 和绝对路径穿越。
   */
  revealPath({ file = '', scope = 'any' } = {}) {
    const target = String(file || '').trim();
    if (!target) return { ok: false, code: 'INVALID_ARGUMENT', message: '需要文件路径。' };
    if (process.platform !== 'win32') return { ok: false, code: 'UNSUPPORTED', message: '当前系统不支持资源管理器定位。' };
    if (target.includes('\0')) return { ok: false, code: 'INVALID_ARGUMENT', message: '文件路径非法。' };

    const resolved = resolve(target);
    const reportsDir = resolve(this.#paths.stateDir, 'reports');
    const exportsDir = resolve(this.#paths.stateDir, 'exports');
    const roots = scope === 'reports'
      ? [reportsDir, exportsDir]
      : [resolve(this.#paths.downloadsDir), resolve(this.#paths.libraryDir), reportsDir, exportsDir];
    const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
    const inside = roots.some((root) => {
      const rel = relative(fold(root), fold(resolved));
      return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
    });
    if (!inside) {
      return { ok: false, code: 'PATH_NOT_ALLOWED', message: '只允许打开归档目录、样例库、日报目录或导出目录内的文件。' };
    }
    if (!existsSync(resolved)) return { ok: false, code: 'FILE_MISSING', message: '文件不存在或已被移动。' };

    try {
      if (this.#revealHandler) this.#revealHandler(resolved);
      else {
        const child = spawn('explorer.exe', [`/select,${resolved}`], { detached: true, stdio: 'ignore' });
        child.unref();
      }
    } catch (error) {
      return { ok: false, code: 'REVEAL_FAILED', message: error.message };
    }
    return { ok: true, file: resolved };
  }

  /** 导入样例：本地视频路径或已下载候选的 videoId；polarity=negative 表示反样例。 */
  async libraryAdd({ file = '', videoId = '', profileId = null, polarity = 'positive', describe = true, signal } = {}) {
    const lib = this.#library();
    let source = String(file || '').trim();

    if (!source && videoId) {
      // 精确查找（与 candidateFeedback/reflowFeedback 同口径）：listCandidates 有 1000 条截断上限，老素材会漏。
      const row = this.#store().loadCandidates().get(String(videoId));
      if (!row) {
        return { ok: false, code: 'NOT_FOUND', message: `库中没有 videoId=${videoId} 的候选。` };
      }
      source = row.archive?.file || row.archiveFile || '';
      if (!source || !existsSync(source)) {
        return { ok: false, code: 'FILE_MISSING', message: '该候选还没有归档视频文件，请先 tiktok_download。', videoId };
      }
    }
    if (!source) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: '需要 file（本地视频路径）或 videoId。' };
    }

    const result = await lib.addSample({ file: source, profileId, polarity, describe, signal });
    if (!result.ok) return result;
    return {
      ok: true,
      sample: {
        id: result.sample.sampleId || result.sample.id,
        file: result.sample.file,
        profileId: result.sample.profileId || null,
        polarity: result.sample.polarity || 'positive',
        features: result.sample.features || null,
      },
      count: lib.listSamples().length,
      dir: this.#paths.libraryDir,
    };
  }

  /** 切换已有样例的正/反极性（P1-2：不用重新上传就能标注反样例）。 */
  librarySetPolarity({ sampleId = '', polarity = '' } = {}) {
    return this.#library().setSamplePolarity({ sampleId, polarity });
  }

  /** 删除一条样例：索引、sidecar 与库内视频副本一起删（不可恢复）。 */
  libraryRemoveSample({ sampleId = '' } = {}) {
    return this.#library().removeSample({ sampleId });
  }

  /** 从样例库生成画像卡（可校准阈值）；目标画像正样例不足时自动接管“未指定归属”的样例。 */
  async profileBuild({ profileId = '', name = '', threshold = null, calibrate = false, minSamples = 3, includeUnassigned = true } = {}) {
    const rawId = String(profileId || '').trim();
    if (!rawId) return { ok: false, code: 'INVALID_ARGUMENT', message: '画像 ID 不能为空；例如填 puzzle-match3。' };
    if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(rawId)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: '画像 ID 只能包含字母、数字、下划线或短横线，最多 64 个字符。' };
    }
    const id = rawId;
    const lib = this.#library();
    const min = Math.max(1, Number(minSamples) || 3);
    const owned = lib.countSamples({ profileId: id, polarity: 'positive' });
    const negativeOwned = lib.countSamples({ profileId: id, polarity: 'negative' });
    const unassigned = lib.countUnassigned();
    let adopted = 0;
    if (includeUnassigned && owned < min && unassigned > 0) {
      adopted = lib.assignUnassigned(id);
    }
    const buildOptions = {
      profileId: id,
      name,
      threshold,
      minSamples: min,
      gateway: this.#modelGateway(),
      env: this.#env,
      budgetFactory: () => this.#tokenBudget(),
    };
    const result = await lib.buildProfile(buildOptions);
    if (!result.ok) {
      const remain = lib.countSamples({ profileId: id, polarity: 'positive' });
      const negatives = lib.countSamples({ profileId: id, polarity: 'negative' });
      return {
        ...result,
        profileId: id,
        owned: remain,
        negativeCount: negatives,
        adopted,
        unassigned: lib.countUnassigned(),
        message: remain < min
          ? `正样例不足：画像 ${id} 现有 ${remain} 条，至少需要 ${min} 条（反样例 ${negatives} 条不计入）${adopted ? `；已自动接管 ${adopted} 条未归属样例` : ''}。请先上传视频，或在上传时把“新画像 ID”填成 ${id}。`
          : result.message,
      };
    }
    if (calibrate) {
      const calibration = lib.calibrate({
        profile: result.profile,
        samples: lib.listSamples({ profileId: id, polarity: 'positive' }),
        negatives: lib.listSamples({ profileId: id, polarity: 'negative' }),
      });
      if (calibration && Number.isFinite(Number(calibration.threshold))) {
        // 校准只调整阈值；不要再次补抽帧、调用视觉描述和文本合成模型。
        const adjusted = lib.updateProfile({ profileId: id, patch: { threshold: calibration.threshold } });
        if (!adjusted.ok) return adjusted;
        return {
          ok: true,
          profile: adjusted.profile,
          calibration,
          adopted,
          backfill: result.backfill,
          synthesis: result.synthesis,
          dir: this.#paths.libraryDir,
        };
      }
      return { ok: true, profile: result.profile, calibration, adopted, backfill: result.backfill, synthesis: result.synthesis, dir: this.#paths.libraryDir };
    }
    return { ok: true, profile: result.profile, adopted, backfill: result.backfill, synthesis: result.synthesis, dir: this.#paths.libraryDir };
  }

  /** 保存对已生成素材筛选画像的人工修改。 */
  saveMaterialProfile({ id = '', patch = {} } = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch 必须是对象。' };
    }
    return this.#library().updateProfile({ profileId: id, patch });
  }

  /** 删除一张素材筛选画像：画像本身、历史版本与归属它的全部样例一起删（不可恢复）。 */
  removeMaterialProfile({ id = '' } = {}) {
    const result = this.#library().removeProfile({ profileId: id });
    if (!result.ok) return result;
    try {
      if (this.#config?.search?.defaultProfileId === result.profileId) {
        this.updateConfig({ search: { defaultProfileId: '' } });
      }
    } catch {
      // 配置清理失败不影响画像删除结果。
    }
    return result;
  }

  /** 素材筛选画像的历史版本（新 → 旧）。 */
  listMaterialProfileHistory({ id = '' } = {}) {
    const profileId = String(id || '').trim();
    if (!profileId) return { ok: false, code: 'INVALID_ARGUMENT', message: '需要画像 ID。' };
    return this.#library().listProfileHistory({ profileId });
  }

  /** 把素材筛选画像恢复到某个历史版本（恢复前先给当前版本留档）。 */
  restoreMaterialProfile({ id = '', version = '' } = {}) {
    if (!String(version || '').trim()) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: '需要 version。' };
    }
    return this.#library().restoreProfile({ profileId: id, version });
  }

  /** 清空样例与全部画像（需显式 confirm）；清空后隐藏内置默认画像。 */
  purgeLibrary({ confirm = false } = {}) {
    if (confirm !== true) {
      return { ok: false, code: 'CONFIRM_REQUIRED', message: '清空操作需要二次确认。' };
    }
    const result = this.#library().purge({ backup: true });
    try {
      if (this.#config?.search?.defaultProfileId) {
        this.updateConfig({ search: { defaultProfileId: '' } });
      }
    } catch {
      // 配置清理失败不影响“样例与画像已清空”的结果。
    }
    return result;
  }

  restoreDefaultProfiles() {
    return this.#library().restoreDefaultProfiles();
  }

  async previewKeywords({
    seeds = [],
    targetCount = 10,
    queryLanguage = 'en',
    contentLanguage = 'en',
    exclude = [],
    signal,
  } = {}) {
    const cleanSeeds = [...new Set((Array.isArray(seeds) ? seeds : String(seeds || '').split(/[\n,，;；]+/))
      .map((item) => String(item || '').trim())
      .filter(Boolean))].slice(0, 20);
    if (!cleanSeeds.length) return { ok: false, code: 'INVALID_ARGUMENT', message: '至少填写一个种子词。' };
    // 0 表示只用种子词：这条路径不调用模型，因此也不应被模型 token 预算拦截。
    const skipExpansion = Number(targetCount) === 0;
    const dailyBlocked = skipExpansion ? null : this.#dailyBudgetBlocked();
    if (dailyBlocked) return dailyBlocked;
    // #tokenBudget() 始终返回预算对象（不设上限时为 Infinity），不再回落到 50000 默认值。
    const budget = skipExpansion ? null : this.#tokenBudget();
    const result = await expandKeywords({
      seeds: cleanSeeds,
      targetCount,
      queryLanguage,
      contentLanguage,
      exclude,
      gateway: this.#modelGateway(),
      budget,
      signal,
    });
    return { ...result, seeds: cleanSeeds, budget: budget?.state() || null };
  }

  async expandAndCollect({
    seeds = [],
    targetCount = 10,
    queryLanguage = 'en',
    contentLanguage = 'en',
    exclude = [],
    profileId = null,
    maxPerRun = 5,
    // 本次要成功归档的视频数量；0 = 沿用「关键词数 × 每词条数」旧行为。
    targetVideos = 0,
    download = true,
    judge = true,
    resume = true,
    pauseMs = 4000,
    platform = null,
    maxAdDays = null,
    maxDurationSec = null,
    onProgress = null,
    signal,
  } = {}) {
    const targetPlatform = this.#resolvePlatform(platform);
    const platformCheck = resolveReadyPlatform(targetPlatform);
    if (!platformCheck.ok) return platformCheck;
    const cleanSeeds = [...new Set((Array.isArray(seeds) ? seeds : String(seeds || '').split(/[\n,，;；]+/))
      .map((item) => String(item || '').trim())
      .filter(Boolean))].slice(0, 20);
    if (!cleanSeeds.length) return { ok: false, code: 'INVALID_ARGUMENT', message: '至少填写一个种子词。' };
    const dailyBlocked = this.#dailyBudgetBlocked();
    if (dailyBlocked) return dailyBlocked;
    const haltBlocked = await this.#guardHaltBeforeRun(targetPlatform);
    if (haltBlocked) return haltBlocked;
    // #tokenBudget() 始终返回预算对象（不设上限时为 Infinity），不再回落到 50000 默认值。
    const budget = this.#tokenBudget();
    const modelGateway = this.#modelGateway();
    const downloadManager = this.#downloader();
    const expansion = await expandKeywords({
      seeds: cleanSeeds,
      targetCount,
      queryLanguage,
      contentLanguage,
      exclude,
      platform: targetPlatform,
      gateway: modelGateway,
      budget,
      signal,
    });
    if (!expansion.ok) {
      return { ...expansion, seeds: cleanSeeds, budget: budget.state() };
    }
    const keywords = [...new Set([...cleanSeeds, ...expansion.keywords])];
    const baseProgress = {
      phase: 'collecting',
      platform: targetPlatform,
      keywords,
      expansion: { keywords: expansion.keywords, count: expansion.count },
    };
    onProgress?.({ ...baseProgress, budget: budget.state() });
    const result = await this.collect({
      keywords,
      maxPerRun,
      targetVideos,
      profileId,
      download,
      judge,
      resume,
      pauseMs,
      platform: targetPlatform,
      maxAdDays,
      maxDurationSec,
      budget,
      modelGateway,
      downloadManager,
      onProgress: (p) => onProgress?.({ ...baseProgress, budget: budget.state(), progress: p }),
      signal,
    });
    return {
      ok: Boolean(result.ok),
      platform: targetPlatform,
      seeds: cleanSeeds,
      keywords,
      expansion: {
        keywords: expansion.keywords,
        count: expansion.count,
        model: expansion.model,
        source: expansion.source,
        usage: expansion.usage,
      },
      result,
      budget: budget.state(),
    };
  }

  /**
   * 对已入库候选做素材判定（规则分 + 模型分），不合格的删除视频只留 JSON。
   */
  async judge({ query = '', videoIds = null, limit = 10, profileId = null, signal } = {}) {
    const dailyBlocked = this.#dailyBudgetBlocked();
    if (dailyBlocked) return dailyBlocked;
    const store = this.#store();
    const profile = findProfile(this.#config, profileId, this.#paths.libraryDir);
    if (!profile) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `未知画像：${profileId}` };
    }
    const modelGateway = this.#modelGateway();
    const budget = this.#tokenBudget();
    const downloadManager = this.#downloader();
    const urlOnlyDownload = downloadManager.status().channel !== 'page';

    const text = String(query || '').trim();
    const ids = Array.isArray(videoIds) ? videoIds.map((id) => String(id)) : null;
    const pool = store
      .listCandidates({ limit: 1000 })
      .filter((row) => {
        if (ids && ids.length) return ids.includes(String(row.videoId));
        if (text) return row.query === text;
        return true;
      })
      .filter((row) => !['rejected', 'accepted'].includes(row.status))
      .filter((row) => (urlOnlyDownload ? Boolean(row.url) : false) || row.video?.downloadAddr || row.video?.playAddr || row.archive?.file);

    const max = Math.max(1, Math.min(Number(limit) || 10, 200));
    const picked = pool.slice(0, max);
    if (!picked.length) {
      return {
        ok: false,
        code: 'NOTHING_TO_JUDGE',
        message: '没有可判定的候选（已判定过的会被跳过）。',
        counts: store.countCandidates(),
      };
    }

    // 只有需要先下载视频时才要求代理与浏览器；已归档的本地文件可离线判定。
    const needsDownload = picked.some((row) => !row.archive?.file);
    let proxy = { ok: true, server: this.getProxyConfig()?.server || null };
    let videoPage = null;
    if (needsDownload) {
      proxy = await this.#checkProxy();
      if (!proxy.ok) {
        return { ok: false, code: proxy.code, message: proxy.message, proxy: { ok: false, server: proxy.server } };
      }
      const host = await this.#ensureHost({ signal });
      if (!host.ok) {
        return { ok: false, code: host.failure.code, message: host.failure.message };
      }
      videoPage = await ensurePage(this.#host.context, 'video');
    }
    const startedAt = Date.now();
    const items = [];
    let accepted = 0;
    let rejected = 0;
    let failed = 0;
    let budgetExhausted = false;

    for (const row of picked) {
      signal?.throwIfAborted?.();
      let candidate = row;
      let videoPath = row.archive?.file || null;

      // 没有本地视频就先下载（判定要看关键帧）
      if (!videoPath) {
        const archived = await downloadManager.download({
          page: videoPage,
          candidate: row,
          downloadsDir: this.#paths.downloadsDir,
          keyword: row.query || text || 'untitled',
          preferNoWatermark: this.#config?.download?.preferNoWatermark !== false,
          signal,
          refresh: async (videoId) => {
            const again = await extractVideoDetail(videoPage, { videoId, url: row.url, waitMs: 1500 });
            return again.ok ? again.data : null;
          },
        });
        if (!archived.ok) {
          failed += 1;
          store.upsertCandidate({
            ...row,
            status: CANDIDATE_STATUS.DOWNLOAD_FAILED,
            archiveError: { code: archived.code, message: archived.message, channel: archived.channel || null, manualRequired: archived.manualRequired === true },
          });
          items.push({ videoId: row.videoId, ok: false, stage: 'download', code: archived.code, channel: archived.channel || null, manualRequired: archived.manualRequired === true });
          if (archived.manualRequired) break;
          continue;
        }
        videoPath = archived.file;
        candidate = {
          ...row,
          status: CANDIDATE_STATUS.ARCHIVED,
          archive: {
            file: archived.file,
            bytes: archived.bytes,
            source: archived.source,
            channel: archived.channel || 'page',
            watermark: archived.watermark || 'unknown',
            skipped: Boolean(archived.skipped),
          },
        };
      }

      const verdict = await judgeCandidate({
        candidate,
        profile,
        config: this.#config,
        paths: this.#paths,
        videoPath,
        modelGateway,
        budget,
        signal,
      });

      if (!verdict.ok) {
        failed += 1;
        store.upsertCandidate({ ...candidate, judgeError: { code: verdict.code, message: verdict.message } });
        items.push({ videoId: candidate.videoId, ok: false, stage: 'judge', code: verdict.code });
        if (verdict.code === 'TOKEN_BUDGET_EXHAUSTED') {
          budgetExhausted = true;
          break;
        }
        continue;
      }

      if (verdict.verdict === 'accepted') {
        accepted += 1;
        store.upsertCandidate({
          ...candidate,
          status: CANDIDATE_STATUS.ACCEPTED,
          judge: {
            score: verdict.score,
            verdict: verdict.verdict,
            ruleScore: verdict.ruleScore,
            modelScore: verdict.modelScore,
            reasons: verdict.reasons,
            tags: verdict.tags,
            threshold: verdict.threshold,
            coldStart: verdict.coldStart,
            profileId: profile.id,
          },
        });
      } else {
        rejected += 1;
        // 被拒素材统一收到 storage.rejectedDir/<日期>/（平铺）；未配置时沿用老的删除逻辑。
        try {
          dropCandidateArtifacts(candidate, this.#rejectDropOptions());
        } catch {
          /* 清理失败不应改变已完成的判定结果 */
        }
        store.removeCandidate(candidate.videoId);
      }

      items.push({
        videoId: candidate.videoId,
        ok: true,
        score: verdict.score,
        verdict: verdict.verdict,
        ruleScore: verdict.ruleScore,
        modelScore: verdict.modelScore,
      });
    }

    const manualDownloadRequired = items.some((item) => item.manualRequired === true);
    return {
      ok: accepted > 0 && !budgetExhausted && !manualDownloadRequired,
      code: manualDownloadRequired ? 'DOWNLOAD_MANUAL_REQUIRED' : budgetExhausted ? 'TOKEN_BUDGET_EXHAUSTED' : null,
      message: manualDownloadRequired
        ? 'AIX 下载需要人工接管，任务已暂停并保留现场。'
        : budgetExhausted ? 'Token 预算已耗尽，剩余候选保留且未判 rejected。' : null,
      profileId: profile.id,
      requested: picked.length,
      accepted,
      rejected,
      failed,
      budgetExhausted,
      manualDownloadRequired,
      durationMs: Date.now() - startedAt,
      items,
      counts: store.countCandidates(),
      proxy: { ok: true, server: proxy.server },
    };
  }

  async candidates({ status, limit = 50 } = {}) {
    const store = this.#store();
    const rows = store.listCandidates({ status, limit });
    return {
      ok: true,
      count: rows.length,
      counts: store.countCandidates(),
      halt: store.readHalt(),
      candidates: rows,
    };
  }

  /**
   * M6 批量采集：多个关键词依次跑 search（可带下载与判定），支持断点续跑。
   */
  async collect({
    keywords = [],
    maxPerRun = 40,
    targetVideos = 0,
    profileId = null,
    download = true,
    judge = true,
    resume = true,
    pauseMs = 4000,
    platform = null,
    maxAdDays = null,
    maxDurationSec = null,
    budget: externalBudget = null,
    modelGateway: externalGateway = null,
    downloadManager: externalDownloader = null,
    onProgress = null,
    signal,
  } = {}) {
    const targetPlatform = this.#resolvePlatform(platform);
    const platformCheck = resolveReadyPlatform(targetPlatform);
    if (!platformCheck.ok) return platformCheck;
    const list = Array.isArray(keywords) ? keywords : String(keywords || '').split(/[,\n，]/);
    if (!list.map((k) => String(k || '').trim()).filter(Boolean).length) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'keywords 不能为空。' };
    }
    const dailyBlocked = this.#dailyBudgetBlocked();
    if (dailyBlocked) return dailyBlocked;
    const store = this.#store();
    const haltBlocked = await this.#guardHaltBeforeRun(targetPlatform);
    if (haltBlocked) return haltBlocked;
    const proxy = await this.#checkProxyForPlatform(targetPlatform);
    if (!proxy.ok) return { ...proxy, ok: false };

    const host = await this.#ensureHost({
      signal,
      allowDirectFallback: targetPlatform !== PLATFORM_IDS.TIKTOK,
    });
    if (!host.ok) {
      return {
        ok: false,
        code: host.failure?.code || BROWSER_ERROR_CODES.LAUNCH_FAILED,
        message: host.failure?.message || '启动专用 Edge 浏览器失败。',
      };
    }
    const context = this.#host.context;
    const searchPage = await this.#resolveSearchPage(context, targetPlatform);
    const modelGateway = externalGateway || this.#modelGateway();
    const budget = externalBudget === null ? this.#tokenBudget() : externalBudget;
    const downloadManager = externalDownloader || this.#downloader();
    const judgeProfile = judge ? findProfile(this.#config, profileId, this.#paths.libraryDir) : null;
    if (judge && !judgeProfile) {
      return { ok: false, code: 'INVALID_PROFILE', message: `未知画像：${profileId || '(空)'}。` };
    }
    const result = await runCollect({
      keywords: list,
      store,
      maxPerRun,
      targetVideos,
      profileId,
      download,
      judge,
      resume,
      pauseMs,
      onProgress,
      signal,
      search: (args) =>
        runSearch({
          searchPage,
          getPage: (role) => ensurePage(context, role),
          store,
          config: this.#config,
          judgeConfig: this.#config.judge || {},
          judgeProfile,
          judgePaths: this.#paths,
          query: args.query,
          limit: args.limit,
          platform: targetPlatform,
          maxAdDays,
          maxDurationSec,
          stopAfter: args.stopAfter,
          onItem: args.onItem,
          detail: true,
          download: args.download,
          downloadsDir: this.#paths.downloadsDir,
          preferNoWatermark: this.#config?.download?.preferNoWatermark !== false,
          judge: args.judge,
          modelGateway,
          budget,
          downloadManager,
          stateDir: this.#paths.stateDir,
          retryQueue: this.#retryQueue(),
          signal: args.signal,
        }),
    });
    return { ...result, proxy: { ok: true, server: proxy.server } };
  }

  /**
   * M6 报告：基于本地状态文件生成 Markdown。
   */
  report({ sinceDays = 1 } = {}) {
    const store = this.#store();
    return buildReport({
      store,
      reportsDir: join(this.#paths.stateDir, 'reports'),
      sinceDays: Number(sinceDays) || 1,
    });
  }

  // 调试用：仅供开发期 probe 脚本取到 Playwright context，不对外暴露为工具。
  __contextForDebug() {
    return this.#host?.context || null;
  }

  async execute(name, args = {}, { signal } = {}) {
    switch (name) {
      case 'tiktok_open':
        return this.open({ keyword: args.keyword, reuse: args.reuse !== false, platform: args.platform, signal });
      case 'tiktok_search':
        return this.search({
          query: args.query,
          limit: args.limit,
          detail: args.detail !== false,
          download: args.download === true,
          preferNoWatermark: args.preferNoWatermark,
          judge: args.judge === true,
          profileId: args.profileId || null,
          platform: args.platform,
          maxAdDays: args.maxAdDays,
          maxDurationSec: args.maxDurationSec,
          signal,
        });
      case 'tiktok_candidates':
        return this.candidates({ status: args.status, limit: args.limit });
      case 'tiktok_export':
        return this.exportCandidates({
          status: args.status || '',
          query: args.query || '',
          sinceDays: args.sinceDays || 0,
          date: args.date || '',
        });
      case 'tiktok_judge':
        return this.judge({
          query: args.query,
          videoIds: args.videoIds,
          limit: args.limit,
          profileId: args.profileId,
          signal,
        });
      case 'tiktok_profiles':
        return this.profiles();
      case 'tiktok_library_list':
        return this.library();
      case 'tiktok_library_add':
        return this.libraryAdd({
          file: args.file,
          videoId: args.videoId,
          profileId: args.profileId || null,
          polarity: args.polarity === 'negative' ? 'negative' : 'positive',
          describe: args.describe !== false,
          signal,
        });
      case 'tiktok_profile_build':
        return this.profileBuild({
          profileId: args.profileId,
          name: args.name,
          threshold: args.threshold,
          calibrate: args.calibrate === true,
          minSamples: args.minSamples,
        });
      case 'tiktok_download':
        return this.download({
          query: args.query,
          videoIds: args.videoIds,
          limit: args.limit,
          preferNoWatermark: args.preferNoWatermark,
          signal,
        });
      case 'tiktok_collect':
        return this.collect({
          keywords: args.keywords,
          maxPerRun: args.maxPerRun,
          targetVideos: args.targetVideos,
          profileId: args.profileId || null,
          download: args.download !== false,
          judge: args.judge !== false,
          resume: args.resume !== false,
          pauseMs: args.pauseMs,
          platform: args.platform,
          maxAdDays: args.maxAdDays,
          maxDurationSec: args.maxDurationSec,
          signal,
        });
      case 'tiktok_expand_and_collect':
        return this.expandAndCollect({
          seeds: args.seeds,
          targetCount: args.targetCount,
          queryLanguage: args.queryLanguage,
          contentLanguage: args.contentLanguage,
          exclude: args.exclude,
          profileId: args.profileId || null,
          maxPerRun: args.maxPerRun,
          targetVideos: args.targetVideos,
          download: args.download !== false,
          judge: args.judge !== false,
          resume: args.resume === true,
          pauseMs: args.pauseMs,
          platform: args.platform,
          maxAdDays: args.maxAdDays,
          maxDurationSec: args.maxDurationSec,
          signal,
        });
      case 'tiktok_platforms':
        return this.platforms();
      case 'tiktok_collect_resume':
        return this.resumeHalt();
      case 'tiktok_report':
        return this.report({ sinceDays: args.sinceDays });
      case 'tiktok_config':
        if (args.patch && typeof args.patch === 'object') return this.updateConfig(args.patch);
        return this.config();
      case 'tiktok_status':
        return this.status();
      case 'tiktok_diagnostics':
        return this.diagnostics();
      default:
        throw new Error(`未知工具：${name}`);
    }
  }

  async status() {
    const state = readBrowserState(this.#paths.browserControlDir);
    const context = this.#host?.context || null;
    let page = null;
    let signals = null;
    if (context) {
      try {
        page = await findPageByRole(context, 'prepare');
        if (page && !page.isClosed()) signals = await readPageSignals(page);
      } catch {
        page = null;
      }
    }
    const proxy = this.getProxyConfig();
    const mode = resolveProxyMode(this.#config, this.#env);
    return {
      running: Boolean(context) || Boolean(state),
      browser: state || null,
      proxy: {
        mode,
        configured: mode === 'system' || proxy.configured,
        valid: mode === 'system' || Boolean(proxy.valid),
        server: mode === 'system' ? null : proxy.server,
      },
      page: page ? { ...describePage(page), ...(signals || {}) } : null,
      state: signals ? describePageState(signals) : 'unknown',
    };
  }

  async diagnostics() {
    return runDiagnostics({
      paths: this.#paths,
      config: this.#config,
      env: this.#env,
      context: this.#host?.context || null,
    });
  }

  async close() {
    if (this.#host?.close) {
      await this.#host.close().catch(() => {});
    } else {
      clearBrowserState(this.#paths.browserControlDir);
    }
    this.#host = null;
  }
}

export { PREPARE_HOME };
