// pipeline.mjs — M2 采集管线：搜索页收集卡片 → 去重 → 逐条提取作品字段 → 落库。

import { collectSearchCards, searchUrl } from './search.mjs';
import { extractVideoDetail } from './extract.mjs';
import { archiveCandidate } from './archive.mjs';
import { CANDIDATE_STATUS } from './store.mjs';
import { judgeCandidate } from './judge.mjs';
import { aspectVerdict } from './judge-rule.mjs';
import { probeVideoMetadata } from './mp4-probe.mjs';
import { PLATFORM_IDS, normalizePlatformId } from '../platforms/registry.mjs';
import {
  DEFAULT_MAX_AD_DAYS,
  DEFAULT_MAX_DURATION_SEC,
  collectSocialPetaSearchCandidates,
  evaluateSocialPetaPolicy,
  readSocialPetaSignals,
  resolveSocialPetaVideoDetail,
} from '../platforms/socialpeta.mjs';
import { detectLanguage, judgeLanguage } from '../services/language-detect.mjs';
import { resolveDedupOptions, createDedupIndex, videoHash, textKey, evaluateCandidate } from '../services/dedup.mjs';
import { isRetryableDownloadError } from '../services/retry.mjs';
import { copyFileSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ALLOWED_HOST = /^https:\/\/(www\.)?tiktok\.com\//i;

export function isAllowedUrl(url) {
  return typeof url === 'string' && (url === 'about:blank' || ALLOWED_HOST.test(url));
}

/**
 * 解析判定配置：显式 judgeConfig 优先，否则回退 config.judge。
 * 批量采集（tiktok_collect）只传 config，不能让它丢掉 judge.prefilter 等开关。
 */
export function resolveJudgeOptions(config = {}, judgeConfig = null) {
  if (judgeConfig && typeof judgeConfig === 'object' && Object.keys(judgeConfig).length > 0) return judgeConfig;
  return config?.judge && typeof config.judge === 'object' ? config.judge : {};
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max) {
  const lo = Math.max(0, Number(min) || 0);
  const hi = Math.max(lo, Number(max) || lo);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/**
 * 把文件移入 Windows 回收站，失败时抛错，避免静默永久删除。
 */
function recycleFile(target) {
  if (!existsSync(target)) return;
  const escaped = String(target).replace(/'/g, "''");
  const command = [
    'Add-Type -AssemblyName Microsoft.VisualBasic;',
    `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}',`,
    '[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,',
    '[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
  ].join(' ');
  const encodedCommand = Buffer.from(command, 'utf16le').toString('base64');

  let lastError = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (!existsSync(target)) return;
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
      { encoding: 'utf8', windowsHide: true },
    );
    if (!existsSync(target)) return;
    lastError = result.error
      ? result.error
      : new Error(`移入回收站失败（exit ${result.status}）：${String(result.stderr || '').trim()}`);
    if (attempt < 4) {
      // 刚写完的 sidecar 可能仍被 Defender/索引短暂占用，指数退避后重试。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 400);
    }
  }
  throw lastError || new Error(`移入回收站失败：${target}`);
}

/**
 * 删掉一条候选落盘的全部文件：视频 mp4 与同名 sidecar json。
 *
 * 两种模式（options 优先，其次读环境变量，都没有就直接删）：
 *  - `mode: 'move'` + `backupDir`：先复制到 backupDir（平铺 `<backupDir>/<videoId>.mp4`），
 *    校验字节一致后删源。用于“被拒素材统一收到某个目录”的场景（2026-11-10 起默认走这条）。
 *  - `mode: 'recycle'`：复制到备份目录 + 校验，再把源文件移入 Windows 回收站。
 *    只给旧脚本用（`TIKTOK_REJECT_BACKUP_DIR` 那种嵌套 `<时间戳>-<videoId>/` 布局）。
 * 任一步失败都会抛错并停止后续清理。
 */
export function dropCandidateArtifacts(candidate, options = {}) {
  const file = candidate?.archive?.file;
  if (!file) return { mode: 'none', files: [] };

  const targets = [...new Set([file, String(file).replace(/\.mp4$/i, '.json')])].filter((target) =>
    existsSync(target),
  );
  if (!targets.length) return { mode: 'none', files: [] };

  const cleanupMode = String(options.mode || process.env.TIKTOK_REJECT_CLEANUP_MODE || '').toLowerCase();
  const explicitDir = String(options.backupDir || '').trim();

  if (cleanupMode === 'recycle' || cleanupMode === 'move') {
    const backupRoot = explicitDir || String(process.env.TIKTOK_REJECT_BACKUP_DIR || '').trim();
    if (!backupRoot) {
      throw new Error(`${cleanupMode} 模式必须提供 backupDir（或设置 TIKTOK_REJECT_BACKUP_DIR）。`);
    }

    const videoId = String(candidate?.videoId || 'unknown');
    // 显式传 backupDir 视为“最终目录”，直接平铺；走环境变量则保持老的嵌套布局。
    const backupDir = explicitDir
      ? backupRoot
      : join(backupRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${videoId}`);
    mkdirSync(backupDir, { recursive: true });

    const backedUp = [];
    for (const target of targets) {
      const backup = join(backupDir, basename(target));
      const sourceBytes = statSync(target).size;
      copyFileSync(target, backup);
      const backupBytes = statSync(backup).size;
      if (backupBytes !== sourceBytes) {
        throw new Error(`备份校验失败（${sourceBytes} != ${backupBytes}）：${target}`);
      }
      backedUp.push({ target, backup, bytes: backupBytes });
    }

    if (cleanupMode === 'recycle') {
      for (const item of backedUp) recycleFile(item.target);
    } else {
      for (const item of backedUp) {
        try {
          unlinkSync(item.target);
        } catch {
          /* 文件可能已被占用，但备份已在，继续 */
        }
      }
    }
    return { mode: cleanupMode, backupDir, files: backedUp };
  }

  for (const target of targets) {
    try {
      unlinkSync(target);
    } catch {
      /* 文件可能已不存在 */
    }
  }
  return { mode: 'unlink', files: targets.map((target) => ({ target })) };
}

/** 读页面状态：验证码/封禁需要整体挂起（避免裸单词 verify 误伤普通作品文案，并修复中文词边界）。 */
async function readSignals(page) {
  return page
    .evaluate(() => {
      const body = (document.body?.innerText || '').slice(0, 4000);
      const title = document.title || '';
      const visible = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return {
        url: location.href,
        title,
        verification:
          visible('iframe[src*="captcha"]') ||
          visible('#tiktok-verify-ele') ||
          visible('[id*="captcha-verify"]') ||
          visible('[class*="captcha-verify"]') ||
          visible('[class*="secsdk-captcha"]') ||
          visible('[class*="captcha_verify"]') ||
          visible('div[class*="captcha"]') ||
          visible('[data-e2e*="captcha"]') ||
          /^(?:Verify(?:\s+to\s+continue)?|Security\s+(?:Check|Verification)|验证码|安全验证)(?:\s*[-|·]\s*TikTok)?\s*$/i.test(title) ||
          /(Verify to continue|Drag the slider|Drag the puzzle|Fit the puzzle|Select 2 objects|Select two objects|Verify you are human|Security verification|Complete the verification|请完成安全验证|完成安全验证|安全验证|拖动滑块|旋转图片|点击相同形状|请完成验证|请输入验证码)/i.test(body),
        blocked: /\b(Access Denied|Something went wrong|Forbidden)\b|访问受限/i.test(body),
      };
    })
    .catch(() => ({ url: page.url(), title: null, verification: false, blocked: false }));
}

/**
 * P1-5：给候选标注语言，并决定是否在下载/判定前跳过。
 * 纯函数，方便离线测试；contentLanguage 为 auto 时只记录。
 * @returns {{candidate: object, skip: boolean, verdict: object, detected: object}}
 */
export function applyLanguageFilter(candidate, contentLanguage = 'auto') {
  const text = [candidate?.desc, ...(Array.isArray(candidate?.challenges) ? candidate.challenges : []), candidate?.author?.nickname]
    .filter(Boolean)
    .join(' ');
  const detected = detectLanguage(text, { langHint: candidate?.languageHint || '' });
  const verdict = judgeLanguage(contentLanguage, detected);
  return {
    candidate: {
      ...candidate,
      language: {
        code: detected.code,
        confidence: detected.confidence,
        mixed: Boolean(detected.mixed),
        source: detected.source,
        expected: verdict.expected,
        matched: verdict.matched,
        action: verdict.action,
      },
    },
    skip: verdict.action === 'skip',
    verdict,
    detected,
  };
}

/**
 * 画幅硬性过滤：只保留 9:16 竖屏（宽/高 0.5625 ±3%），分辨率未知一律不通过。
 * 纯函数，方便离线测试；不通过时调用方应在下载/判定前跳过。
 * @param {object} candidate
 * @returns {{candidate: object, skip: boolean, aspect: object}}
 */
export function applyAspectFilter(candidate) {
  const aspect = aspectVerdict(candidate);
  return {
    candidate: {
      ...candidate,
      aspect: {
        ok: aspect.ok,
        known: aspect.known,
        width: aspect.width,
        height: aspect.height,
        ratio: aspect.ratio,
        reason: aspect.reason,
      },
    },
    skip: !aspect.ok,
    aspect,
  };
}

/**
 * 运行一次关键词搜索采集。
 * @param {object} options
 * @param {import('playwright-core').Page} options.searchPage
 * @param {(role:string)=>Promise<import('playwright-core').Page>} options.getPage 取指定角色页面
 * @param {object} options.store createStore 返回值
 * @param {object} options.config 运行配置
 * @param {string} options.query 关键词
 * @param {number} [options.limit] 本次最多提取多少条
 * @param {boolean} [options.detail] 是否打开作品页补全字段
 */
export async function runSearch({
  searchPage,
  getPage,
  store,
  config = {},
  query,
  limit,
  platform = PLATFORM_IDS.TIKTOK,
  maxAdDays = null,
  maxDurationSec = null,
  // 目标模式：本次还需要多少个「成功归档」就达标；>0 时每处理完一条候选就检查一次，达标即停。
  stopAfter = 0,
  // 每处理完一条候选就回调一次实时计数，供批量采集把进度推给设置页。
  onItem = null,
  detail = true,
  download = false,
  downloadsDir = null,
  preferNoWatermark = null,
  judge = false,
  judgeProfile = null,
  judgePaths = null,
  judgeApi = null,
  judgeConfig = null,
  modelGateway = null,
  budget = null,
  downloadManager = null,
  stateDir = null,
  dedupIndex = null,
  retryQueue = null,
  signal,
  logger,
}) {
  const startedAt = Date.now();
  const canonicalPlatform = normalizePlatformId(platform);
  const isSocialPeta = canonicalPlatform === PLATFORM_IDS.SOCIALPETA;
  const rawMaxAdDays = maxAdDays ?? config?.search?.maxAdDays;
  const rawMaxDurationSec = maxDurationSec ?? config?.search?.maxDurationSec;
  const effectiveMaxAdDays = Number(rawMaxAdDays) > 0
    ? Number(rawMaxAdDays)
    : (isSocialPeta ? DEFAULT_MAX_AD_DAYS : 0);
  const effectiveMaxDurationSec = Number(rawMaxDurationSec) > 0
    ? Number(rawMaxDurationSec)
    : (isSocialPeta ? DEFAULT_MAX_DURATION_SEC : 0);
  const maxResults = Math.max(1, Math.min(Number(limit) || Number(config?.search?.maxResultsPerKeyword) || 25, 200));
  const goalRemaining = Math.max(0, Math.floor(Number(stopAfter) || 0));
  const minDelay = Number(config?.collect?.minDelayMs) || 800;
  const maxDelay = Number(config?.collect?.maxDelayMs) || 1500;
  const batchEvery = Number(config?.collect?.batchPauseEvery) || 20;
  const batchPauseMs = Number(config?.collect?.batchPauseMs) || 8000;
  // auto（默认）：只记录检测结果；显式指定语言时才拦截。
  const contentLanguage = String(config?.search?.contentLanguage || 'auto').toLowerCase();
  // P1-6：批量采集只传 config、不传 judgeConfig，这里统一回退到 config.judge，
  // 否则 tiktok_collect 这条主入口会让规则预筛静默失效。
  const judgeOptions = resolveJudgeOptions(config, judgeConfig);
  // P2-7：默认走无水印（playAddr）；显式传 false 或配置 download.preferNoWatermark=false 才退回带水印地址。
  const noWatermark = preferNoWatermark === null
    ? config?.download?.preferNoWatermark !== false
    : preferNoWatermark !== false;
  // P2-1 素材去重：默认 off；开启后下载前看文案、下载后看指纹，命中即标 duplicate。
  const dedupOptions = resolveDedupOptions(config);
  const dedup = dedupIndex
    || (dedupOptions.enabled && stateDir ? createDedupIndex({ stateDir, options: dedupOptions }) : null);
  const dedupEnabled = Boolean(dedup);

  const summary = {
    ok: false,
    platform: canonicalPlatform,
    query,
    limit: maxResults,
    found: 0,
    fresh: 0,
    extracted: 0,
    failed: 0,
    downloaded: 0,
    downloadFailed: 0,
    scored: 0,
    accepted: 0,
    rejected: 0,
    // 与 accepted 分开：目标数量只认实际归档成功，下载失败即使判定通过也不计数。
    succeeded: 0,
    archived: [],
    skippedSeen: 0,
    skippedLanguage: 0,
    skippedAspect: 0,
    skippedDuration: 0,
    skippedRecency: 0,
    duplicateSkipped: 0,
    duplicateChecked: 0,
    duplicateHashFailed: 0,
    retryQueued: 0,
    retryExhausted: 0,
    prefilterSkipped: 0,
    prefilterTokensSaved: 0,
    halted: false,
    budgetExhausted: false,
    manualDownloadRequired: false,
    targetReached: false,
    code: null,
    message: null,
    candidates: [],
    durationMs: 0,
  };

  // 成功 = 判定开启时通过判定且已归档，判定关闭时下载归档成功。
  const successCount = () => summary.succeeded;

  // 逐条进度快照：批量采集靠它把「已处理/已成功」实时推到设置页。
  const emitItem = (done, total) => {
    if (typeof onItem !== 'function') return;
    try {
      onItem({
        query,
        index: done,
        total,
        found: summary.found,
        fresh: summary.fresh,
        extracted: summary.extracted,
        failed: summary.failed,
        downloaded: summary.downloaded,
        downloadFailed: summary.downloadFailed,
        scored: summary.scored,
        accepted: summary.accepted,
        rejected: summary.rejected,
        succeeded: summary.succeeded,
        skippedSeen: summary.skippedSeen,
        skippedLanguage: summary.skippedLanguage,
        skippedAspect: summary.skippedAspect,
        skippedDuration: summary.skippedDuration,
        skippedRecency: summary.skippedRecency,
        duplicateSkipped: summary.duplicateSkipped,
        halted: summary.halted,
        budgetExhausted: summary.budgetExhausted,
        manualDownloadRequired: summary.manualDownloadRequired,
        targetReached: summary.targetReached,
      });
    } catch {
      // 进度回调异常不能影响采集本身
    }
  };

  let collectedCards = [];
  if (isSocialPeta) {
    const spCollected = await collectSocialPetaSearchCandidates(searchPage, {
      query,
      limit: maxResults,
      maxDays: effectiveMaxAdDays || DEFAULT_MAX_AD_DAYS,
      maxDurationSec: effectiveMaxDurationSec || DEFAULT_MAX_DURATION_SEC,
      enforce9x16: true,
      signal,
    });
    if (!spCollected.ok) {
      await searchPage.bringToFront?.().catch?.(() => {});
      if (spCollected.code === 'CAPTCHA_REQUIRED' || spCollected.code === 'LOGIN_REQUIRED') {
        const halt = store.writeHalt({
          reason: spCollected.code,
          platform: canonicalPlatform,
          url: spCollected.url,
          query,
        });
        summary.halt = halt;
      }
      summary.halted = true;
      summary.code = spCollected.code || 'SOCIALPETA_SEARCH_FAILED';
      summary.message = spCollected.message || '广大大国际版 (socialpeta.com) 检索中断。';
      summary.durationMs = Date.now() - startedAt;
      return summary;
    }
    collectedCards = spCollected.candidates;
  } else {
    const target = searchUrl(query);
    if (!isAllowedUrl(target)) {
      summary.code = 'INVALID_URL';
      summary.message = '只允许访问 tiktok.com 页面。';
      return summary;
    }

    await searchPage.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch((error) => {
      logger?.warn?.('搜索页导航失败', error?.message);
    });
    await sleep(1500);

    const first = await readSignals(searchPage);
    if (first.verification) {
      await searchPage.bringToFront?.().catch?.(() => {});
      const halt = store.writeHalt({ reason: 'CAPTCHA_REQUIRED', platform: canonicalPlatform, url: first.url, query });
      summary.halted = true;
      summary.code = 'CAPTCHA_REQUIRED';
      summary.message = '搜索页出现 TikTok 安全验证，已暂停采集。请在弹出的 Edge 窗口内手动完成验证，然后点击「解除挂起」或重新「开始采集」。';
      summary.halt = halt;
      return summary;
    }
    if (first.blocked) {
      summary.code = 'PAGE_BLOCKED';
      summary.message = '搜索页被拦截（Access Denied / Forbidden）。请检查代理出口。';
      return summary;
    }

    const collected = await collectSearchCards(searchPage, {
      limit: maxResults,
      maxRounds: Math.max(4, Math.ceil(maxResults / 10) + 3),
      pauseMs: 1200,
      signal,
    });
    collectedCards = collected.cards;
  }
  summary.found = collectedCards.length;

  const seen = store.loadSeen();
  const freshCards = collectedCards.filter((card) => !seen.has(card.videoId));
  summary.skippedSeen = collectedCards.length - freshCards.length;
  summary.fresh = freshCards.length;

  if (!detail) {
    for (const card of freshCards) {
      store.markSeen(card.videoId, { query, channel: isSocialPeta ? 'socialpeta' : 'search' });
      store.upsertCandidate({
        videoId: card.videoId,
        platform: canonicalPlatform,
        url: card.url,
        query,
        status: CANDIDATE_STATUS.DISCOVERED,
        title: card.title || card.desc || null,
        author: typeof card.author === 'object' ? card.author : { uniqueId: card.author },
      });
    }
    summary.ok = true;
    summary.candidates = freshCards.map((card) => ({
      videoId: card.videoId,
      platform: canonicalPlatform,
      url: card.url,
      title: card.title || card.desc || null,
      status: CANDIDATE_STATUS.DISCOVERED,
    }));
    summary.durationMs = Date.now() - startedAt;
    return summary;
  }

  const videoPage = isSocialPeta ? searchPage : await getPage('video');
  const configuredConcurrency = Number(config?.collect?.concurrency);
  const workerCount = Math.max(
    1,
    Math.min(
      8,
      freshCards.length || 1,
      Number.isFinite(configuredConcurrency) && configuredConcurrency >= 1
        ? Math.floor(configuredConcurrency)
        : 3,
    ),
  );

  let pageChain = Promise.resolve();
  const withPageLock = (fn) => {
    const run = pageChain.then(fn, fn);
    pageChain = run.catch(() => {});
    return run;
  };

  let nextIndex = 0;
  let inFlight = 0;
  let completedCount = 0;
  let stopRequested = false;
  const waiters = [];
  const notifyWaiters = () => {
    while (waiters.length) {
      const wake = waiters.shift();
      try { wake(); } catch {}
    }
  };
  const waitForTurn = () => new Promise((resolve) => {
    if (stopRequested || signal?.aborted) {
      resolve();
      return;
    }
    waiters.push(resolve);
  });
  const onAbortWake = () => notifyWaiters();
  signal?.addEventListener?.('abort', onAbortWake, { once: true });

  const shouldStopNow = () => {
    if (stopRequested) return true;
    if (goalRemaining > 0 && successCount() >= goalRemaining) {
      summary.targetReached = true;
      stopRequested = true;
      notifyWaiters();
      return true;
    }
    return false;
  };

  const paceAfterItem = async (index) => {
    if (shouldStopNow() || index + 1 >= freshCards.length) return;
    if (batchEvery > 0 && (index + 1) % batchEvery === 0) {
      await sleep(batchPauseMs);
    } else if (isSocialPeta) {
      const cdnJitter = Math.min(randomBetween(minDelay, maxDelay), 120);
      if (cdnJitter > 0) await sleep(cdnJitter);
    } else {
      await sleep(randomBetween(minDelay, maxDelay));
    }
  };

  async function processOneCandidate(card, index) {
    signal?.throwIfAborted?.();
    if (shouldStopNow()) return;

    let candidate = null;
    let deferAspectUntilProbed = false;

    if (isSocialPeta) {
      const haltedBySignal = await withPageLock(async () => {
        if (shouldStopNow()) return true;
        const spSignals = await readSocialPetaSignals(searchPage);
        if (spSignals.verificationRequired || spSignals.loginRequired) {
          await searchPage.bringToFront?.().catch?.(() => {});
          const reason = spSignals.verificationRequired ? 'CAPTCHA_REQUIRED' : 'LOGIN_REQUIRED';
          store.writeHalt({ reason, platform: canonicalPlatform, url: spSignals.url, query, videoId: card.videoId });
          summary.halted = true;
          summary.code = reason;
          summary.message = spSignals.verificationRequired
            ? '广大大页面出现安全验证，已暂停采集。请在专用浏览器窗口手动完成验证后解除挂起。'
            : '广大大登录状态已过期，请在专用浏览器窗口重新登录后继续采集。';
          stopRequested = true;
          notifyWaiters();
          return true;
        }
        return false;
      });
      if (haltedBySignal || shouldStopNow()) return;

      store.markSeen(card.videoId, { query, channel: 'socialpeta' });
      const prePolicy = evaluateSocialPetaPolicy(card, {
        maxDays: effectiveMaxAdDays || DEFAULT_MAX_AD_DAYS,
        maxDurationSec: effectiveMaxDurationSec || DEFAULT_MAX_DURATION_SEC,
      });
      if (!prePolicy.ok) {
        const statusMap = {
          SKIPPED_RECENCY: CANDIDATE_STATUS.SKIPPED_RECENCY,
          SKIPPED_DURATION: CANDIDATE_STATUS.SKIPPED_DURATION,
          SKIPPED_ASPECT: CANDIDATE_STATUS.SKIPPED_ASPECT,
        };
        const skippedRecord = {
          ...card,
          platform: canonicalPlatform,
          query,
          status: statusMap[prePolicy.reasonCode] || CANDIDATE_STATUS.SKIPPED_RECENCY,
          policyReason: prePolicy.reason,
        };
        store.upsertCandidate(skippedRecord);
        summary.extracted += 1;
        if (prePolicy.reasonCode === 'SKIPPED_DURATION') summary.skippedDuration += 1;
        else if (prePolicy.reasonCode === 'SKIPPED_ASPECT') summary.skippedAspect += 1;
        else summary.skippedRecency += 1;
        summary.candidates.push(skippedRecord);
        return;
      }

      const result = await resolveSocialPetaVideoDetail(searchPage, card, { signal });
      if (!result.ok || !result.data) {
        store.upsertCandidate({
          videoId: card.videoId,
          url: card.url,
          query,
          status: CANDIDATE_STATUS.EXTRACT_FAILED,
          title: card.title,
          code: result.code,
          message: result.message,
        });
        summary.failed += 1;
        return;
      }
      candidate = {
        ...result.data,
        platform: result.data.platform || canonicalPlatform,
        query,
        status: CANDIDATE_STATUS.EXTRACTED,
        channel: result.channel,
      };
    } else {
      // TikTok 平台：单标签页导航提取在 page 锁内串行执行，提取与页面下载完成后立即释放锁，让下一条提取与当前视觉打分并行
      const stepOutcome = await withPageLock(async () => {
        signal?.throwIfAborted?.();
        if (shouldStopNow()) return { done: true };
        const signals = await readSignals(videoPage);
        if (signals.verification) {
          await videoPage.bringToFront?.().catch?.(() => {});
          store.writeHalt({ reason: 'CAPTCHA_REQUIRED', platform: canonicalPlatform, url: signals.url, query, videoId: card.videoId });
          summary.halted = true;
          summary.code = 'CAPTCHA_REQUIRED';
          summary.message = '作品页出现 TikTok 安全验证，已暂停采集。请在弹出的专用浏览器窗口内手动完成验证，然后点击「解除挂起」或重新「开始采集」。';
          stopRequested = true;
          notifyWaiters();
          return { done: true };
        }
        store.markSeen(card.videoId, { query, channel: 'search' });
        const result = await extractVideoDetail(videoPage, {
          videoId: card.videoId,
          url: card.url,
          waitMs: 1500,
        });
        if (!result.ok) {
          const afterSignals = await readSignals(videoPage);
          if (afterSignals.verification) {
            await videoPage.bringToFront?.().catch?.(() => {});
            store.writeHalt({ reason: 'CAPTCHA_REQUIRED', platform: canonicalPlatform, url: afterSignals.url || card.url, query, videoId: card.videoId });
            summary.halted = true;
            summary.code = 'CAPTCHA_REQUIRED';
            summary.message = '作品页出现 TikTok 安全验证，已暂停采集。请在弹出的专用浏览器窗口内手动完成验证，然后点击「解除挂起」或重新「开始采集」。';
            stopRequested = true;
            notifyWaiters();
            return { done: true };
          }
          store.upsertCandidate({
            videoId: card.videoId,
            url: card.url,
            query,
            status: CANDIDATE_STATUS.EXTRACT_FAILED,
            title: card.title,
            code: result.code,
            message: result.message,
          });
          summary.failed += 1;
          await paceAfterItem(index);
          return { done: true };
        }
        return {
          done: false,
          candidate: {
            ...result.data,
            platform: result.data.platform || canonicalPlatform,
            query,
            status: CANDIDATE_STATUS.EXTRACTED,
            channel: result.channel,
          },
        };
      });
      if (stepOutcome.done || !stepOutcome.candidate) return;
      candidate = stepOutcome.candidate;
    }

    // 通用天数与时长硬性过滤
    if (effectiveMaxAdDays > 0 && Number(candidate.createTime) > 0) {
      const ageDays = (Date.now() - Number(candidate.createTime) * 1000) / 86_400_000;
      if (ageDays > effectiveMaxAdDays + 1) {
        candidate = {
          ...candidate,
          status: CANDIDATE_STATUS.SKIPPED_RECENCY,
          policyReason: `发布距今 ${ageDays.toFixed(1)} 天超过上限 ${effectiveMaxAdDays} 天`,
        };
        store.upsertCandidate(candidate);
        summary.extracted += 1;
        summary.skippedRecency += 1;
        summary.candidates.push(candidate);
        return;
      }
    }
    if (effectiveMaxDurationSec > 0 && Number.isFinite(Number(candidate.duration)) && Number(candidate.duration) > 0) {
      if (Number(candidate.duration) >= effectiveMaxDurationSec) {
        candidate = {
          ...candidate,
          status: CANDIDATE_STATUS.SKIPPED_DURATION,
          policyReason: `视频时长 ${candidate.duration}s 不满足 < ${effectiveMaxDurationSec}s 要求`,
        };
        store.upsertCandidate(candidate);
        summary.extracted += 1;
        summary.skippedDuration += 1;
        summary.candidates.push(candidate);
        return;
      }
    }

    // P1-5：下载/判定之前先看文案语言
    const languageResult = applyLanguageFilter(candidate, contentLanguage);
    candidate = languageResult.candidate;
    if (languageResult.skip) {
      candidate = { ...candidate, status: CANDIDATE_STATUS.SKIPPED_LANGUAGE, languageCheckedAt: new Date().toISOString() };
      store.upsertCandidate(candidate);
      summary.extracted += 1;
      summary.skippedLanguage += 1;
      summary.candidates.push(candidate);
      await paceAfterItem(index);
      return;
    }

    // 画幅硬性要求：只收 9:16 竖屏
    deferAspectUntilProbed =
      isSocialPeta &&
      download &&
      Boolean(downloadsDir) &&
      !(Number(candidate?.video?.width) > 0 && Number(candidate?.video?.height) > 0);

    if (!deferAspectUntilProbed) {
      const aspectResult = applyAspectFilter(candidate);
      candidate = aspectResult.candidate;
      if (aspectResult.skip) {
        candidate = { ...candidate, status: CANDIDATE_STATUS.SKIPPED_ASPECT, aspectCheckedAt: new Date().toISOString() };
        store.upsertCandidate(candidate);
        summary.extracted += 1;
        summary.skippedAspect += 1;
        summary.candidates.push(candidate);
        await paceAfterItem(index);
        return;
      }
    }

    // P2-1：下载前先用文案判重
    if (dedupEnabled) {
      const pre = evaluateCandidate({
        desc: candidate.desc,
        author: candidate.author?.uniqueId || candidate.author?.nickname || '',
        duration: candidate.duration,
        index: dedup,
        excludeVideoId: candidate.videoId,
        options: dedupOptions,
        stage: 'pre-download',
      });
      if (pre.duplicate) {
        candidate = {
          ...candidate,
          status: CANDIDATE_STATUS.DUPLICATE,
          dedup: {
            of: pre.of,
            videoDistance: pre.videoDistance,
            textSim: pre.textSim,
            reason: pre.reason,
            stage: 'pre-download',
            guard: pre.guard || null,
            checkedAt: new Date().toISOString(),
          },
        };
        store.upsertCandidate(candidate);
        summary.duplicateSkipped += 1;
        summary.extracted += 1;
        summary.candidates.push(candidate);
        return;
      }
    }

    if (shouldStopNow()) return;

    if (download && downloadsDir) {
      const runDownload = async () => (
        downloadManager
          ? downloadManager.download({
              page: videoPage,
              candidate,
              downloadsDir,
              keyword: query,
              preferNoWatermark: noWatermark,
              signal,
              refresh: isSocialPeta
                ? null
                : async (videoId) => {
                    const again = await extractVideoDetail(videoPage, { videoId, url: card.url, waitMs: 1500 });
                    return again.ok ? again.data : null;
                  },
            })
          : archiveCandidate({
              page: videoPage,
              candidate,
              downloadsDir,
              keyword: query,
              preferNoWatermark: noWatermark,
              logger,
              refresh: isSocialPeta
                ? null
                : async (videoId) => {
                    const again = await extractVideoDetail(videoPage, { videoId, url: card.url, waitMs: 1500 });
                    return again.ok ? again.data : null;
                  },
            })
      );

      // SocialPeta 直链 CDN 下载可多路完全并发；TikTok 页面内 fetch 在 page 锁内完成后立即释放锁去并行抽帧与视觉打分
      const archived = isSocialPeta
        ? await runDownload()
        : await withPageLock(async () => {
            const out = await runDownload();
            await paceAfterItem(index);
            return out;
          });

      if (archived.ok) {
        candidate = {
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
        };
        summary.downloaded += 1;
        if (!judge) summary.succeeded += 1;

        // 下载后用本地 MP4 Box / FFmpeg 探针复核真实分辨率与真实时长
        if (deferAspectUntilProbed || (effectiveMaxDurationSec > 0 && !(Number(candidate.duration) > 0))) {
          const probed = probeVideoMetadata(archived.file);
          if (probed.width && probed.height) {
            candidate = {
              ...candidate,
              video: {
                ...candidate.video,
                width: probed.width,
                height: probed.height,
              },
            };
          }
          if (!(Number(candidate.duration) > 0) && Number(probed.duration) > 0) {
            candidate = { ...candidate, duration: probed.duration };
          }
          const realDuration = Number(probed.duration ?? candidate.duration);
          if (effectiveMaxDurationSec > 0 && Number.isFinite(realDuration) && realDuration >= effectiveMaxDurationSec) {
            try { dropCandidateArtifacts(candidate); } catch {}
            summary.downloaded -= 1;
            if (!judge) summary.succeeded -= 1;
            candidate = {
              ...candidate,
              archive: null,
              duration: realDuration,
              status: CANDIDATE_STATUS.SKIPPED_DURATION,
              policyReason: `本地 MP4 实测时长 ${realDuration}s 不满足 < ${effectiveMaxDurationSec}s 要求`,
            };
            store.upsertCandidate(candidate);
            summary.extracted += 1;
            summary.skippedDuration += 1;
            summary.candidates.push(candidate);
            return;
          }
          if (deferAspectUntilProbed) {
            const postAspect = applyAspectFilter(candidate);
            candidate = postAspect.candidate;
            if (postAspect.skip) {
              try { dropCandidateArtifacts(candidate); } catch {}
              summary.downloaded -= 1;
              if (!judge) summary.succeeded -= 1;
              candidate = {
                ...candidate,
                archive: null,
                status: CANDIDATE_STATUS.SKIPPED_ASPECT,
                aspectCheckedAt: new Date().toISOString(),
              };
              store.upsertCandidate(candidate);
              summary.extracted += 1;
              summary.skippedAspect += 1;
              summary.candidates.push(candidate);
              return;
            }
          }
        }

        retryQueue?.resolve(candidate.videoId, { ok: true });
        summary.archived.push({
          videoId: candidate.videoId,
          file: archived.file,
          bytes: archived.bytes,
          source: archived.source,
          channel: archived.channel || 'page',
          skipped: Boolean(archived.skipped),
        });
      } else {
        candidate = {
          ...candidate,
          status: CANDIDATE_STATUS.DOWNLOAD_FAILED,
          archiveError: { code: archived.code, message: archived.message, channel: archived.channel || null, manualRequired: archived.manualRequired === true },
        };
        summary.downloadFailed += 1;
        if (retryQueue && isRetryableDownloadError(archived.code)) {
          const queued = retryQueue.enqueue({
            videoId: candidate.videoId,
            query,
            code: archived.code,
            message: archived.message,
          });
          candidate = {
            ...candidate,
            retry: {
              attempt: queued.attempt || 0,
              exhausted: queued.exhausted === true,
              nextRunAt: queued.nextRunAt || null,
              code: queued.code || archived.code || null,
            },
          };
          if (queued.ok) summary.retryQueued += 1;
          else if (queued.exhausted) summary.retryExhausted += 1;
        }
        if (archived.manualRequired) {
          summary.code = archived.code || 'DOWNLOAD_MANUAL_REQUIRED';
          summary.message = archived.message || '下载需要人工接管。';
          summary.manualDownloadRequired = true;
          store.upsertCandidate(candidate);
          stopRequested = true;
          notifyWaiters();
          return;
        }
      }
    } else if (!isSocialPeta) {
      await withPageLock(() => paceAfterItem(index));
    }

    // P2-1：下载后、判定前算画面指纹并与索引比对
    if (dedupEnabled && candidate.archive?.file) {
      const hashed = videoHash(candidate.archive.file, { frames: dedupOptions.frames, signal });
      if (hashed.ok) {
        summary.duplicateChecked += 1;
        const post = evaluateCandidate({
          desc: candidate.desc,
          hash: hashed.hash,
          author: candidate.author?.uniqueId || candidate.author?.nickname || '',
          duration: candidate.duration,
          index: dedup,
          excludeVideoId: candidate.videoId,
          options: dedupOptions,
          stage: 'post-download',
        });
        if (post.duplicate) {
          try {
            dropCandidateArtifacts(candidate);
          } catch {}
          candidate = {
            ...candidate,
            status: CANDIDATE_STATUS.DUPLICATE,
            archive: null,
            contentHash: hashed.hash,
            dedup: {
              of: post.of,
              videoDistance: post.videoDistance,
              textSim: post.textSim,
              reason: post.reason,
              stage: 'post-download',
              checkedAt: new Date().toISOString(),
            },
          };
          store.upsertCandidate(candidate);
          summary.duplicateSkipped += 1;
          summary.downloaded -= 1;
          if (!judge) summary.succeeded -= 1;
          summary.extracted += 1;
          summary.candidates.push(candidate);
          return;
        }
        candidate = { ...candidate, contentHash: hashed.hash };
        dedup.add({
          videoId: candidate.videoId,
          textKey: textKey(candidate.desc),
          hash: hashed.hash,
          author: candidate.author?.uniqueId || candidate.author?.nickname || '',
          duration: candidate.duration,
        });
      } else {
        summary.duplicateHashFailed += 1;
        dedup.add({
          videoId: candidate.videoId,
          textKey: textKey(candidate.desc),
          hash: null,
          author: candidate.author?.uniqueId || candidate.author?.nickname || '',
          duration: candidate.duration,
        });
      }
    }

    // 并行抽帧 + 视觉大模型打分（完全脱离浏览器锁多路并发执行）
    if (judge && judgePaths) {
      if (shouldStopNow()) {
        // 若另一并发 worker 刚好已凑够目标视频数，清理当前尚未判定的多下临时文件
        try { dropCandidateArtifacts(candidate); } catch {}
        if (candidate.archive?.file) summary.downloaded = Math.max(0, summary.downloaded - 1);
        return;
      }
      const verdict = await judgeCandidate({
        candidate,
        profile: judgeProfile,
        config: { judge: judgeOptions },
        paths: judgePaths,
        videoPath: candidate.archive?.file || null,
        api: judgeApi,
        modelGateway,
        budget,
        signal,
        logger,
      });
      summary.scored += 1;
      if (verdict.ok && verdict.prefiltered) {
        summary.prefilterSkipped += 1;
        summary.prefilterTokensSaved += verdict.estimatedTokensSaved || 0;
        summary.rejected += 1;
        try {
          dropCandidateArtifacts(candidate);
          store.removeCandidate(candidate.videoId);
        } catch (failure) {
          logger?.warn?.(`清理预筛拒绝素材失败 ${candidate.videoId}`, failure?.message || String(failure));
        }
        summary.extracted += 1;
        return;
      }
      if (!verdict.ok && verdict.code === 'TOKEN_BUDGET_EXHAUSTED') {
        candidate = { ...candidate, judgeError: { code: verdict.code, message: verdict.message } };
        store.upsertCandidate(candidate);
        summary.extracted += 1;
        summary.budgetExhausted = true;
        summary.code = 'TOKEN_BUDGET_EXHAUSTED';
        summary.message = 'Token 预算已耗尽，剩余候选保留现场，未判 rejected。';
        stopRequested = true;
        notifyWaiters();
        return;
      }
      if (verdict.ok) {
        candidate = {
          ...candidate,
          judge: {
            score: verdict.score,
            verdict: verdict.verdict,
            ruleScore: verdict.ruleScore,
            modelScore: verdict.modelScore,
            reasons: verdict.reasons,
            tags: verdict.tags,
            threshold: verdict.threshold,
            coldStart: verdict.coldStart,
            profileId: judgeProfile?.id || null,
          },
        };
        if (verdict.verdict === 'accepted') {
          summary.accepted += 1;
          if (candidate.archive?.file) {
            summary.succeeded += 1;
            candidate.status = CANDIDATE_STATUS.ACCEPTED;
          }
        } else {
          summary.rejected += 1;
          try {
            dropCandidateArtifacts(candidate);
            store.removeCandidate(candidate.videoId);
          } catch (failure) {
            logger?.warn?.(`清理拒绝素材失败 ${candidate.videoId}`, failure?.message || String(failure));
          }
          summary.extracted += 1;
          return;
        }
      } else {
        candidate = { ...candidate, judgeError: { code: verdict.code, message: verdict.message } };
      }
    }

    store.upsertCandidate(candidate);
    summary.extracted += 1;
    summary.candidates.push(candidate);
    if (goalRemaining > 0 && successCount() >= goalRemaining) {
      summary.targetReached = true;
      stopRequested = true;
      notifyWaiters();
      return;
    }
    if (isSocialPeta) {
      await paceAfterItem(index);
    }
  }

  async function runWorker() {
    while (!stopRequested) {
      signal?.throwIfAborted?.();
      if (shouldStopNow()) break;
      if (nextIndex >= freshCards.length) break;
      // 目标数量模式下控制并发在途上限，避免接近达标时多余下载与消耗视觉 Token
      if (goalRemaining > 0 && (successCount() + inFlight) >= goalRemaining && inFlight > 0) {
        await waitForTurn();
        continue;
      }
      if (shouldStopNow() || nextIndex >= freshCards.length) break;
      const index = nextIndex;
      nextIndex += 1;
      inFlight += 1;
      try {
        await processOneCandidate(freshCards[index], index);
      } finally {
        inFlight -= 1;
        completedCount += 1;
        if (goalRemaining > 0 && successCount() >= goalRemaining) {
          summary.targetReached = true;
          stopRequested = true;
        }
        emitItem(completedCount, freshCards.length);
        notifyWaiters();
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  } finally {
    signal?.removeEventListener?.('abort', onAbortWake);
  }

  summary.ok = summary.extracted > 0 && !summary.halted && !summary.budgetExhausted && !summary.manualDownloadRequired;
  if (!summary.code && summary.extracted === 0 && summary.failed > 0) {
    summary.code = 'EXTRACT_FAILED';
    summary.message = '所有候选都提取失败，请检查页面结构或代理。';
  }
  summary.durationMs = Date.now() - startedAt;

  store.recordRun({
    type: 'search',
    platform: canonicalPlatform,
    query,
    found: summary.found,
    fresh: summary.fresh,
    extracted: summary.extracted,
    failed: summary.failed,
    downloaded: summary.downloaded,
    succeeded: summary.succeeded,
    downloadFailed: summary.downloadFailed,
    skippedLanguage: summary.skippedLanguage,
    skippedAspect: summary.skippedAspect,
    skippedDuration: summary.skippedDuration,
    skippedRecency: summary.skippedRecency,
    duplicateSkipped: summary.duplicateSkipped,
    duplicateChecked: summary.duplicateChecked,
    duplicateHashFailed: summary.duplicateHashFailed,
    retryQueued: summary.retryQueued,
    retryExhausted: summary.retryExhausted,
    prefilterSkipped: summary.prefilterSkipped,
    prefilterTokensSaved: summary.prefilterTokensSaved,
    halted: summary.halted,
    durationMs: summary.durationMs,
  });

  return summary;
}
