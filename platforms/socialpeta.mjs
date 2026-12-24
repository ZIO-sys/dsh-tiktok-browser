// platforms/socialpeta.mjs — 广大大国际版（SocialPeta, socialpeta.com）广告创意采集适配器。
// 核心机制：
//   1) 复用专用 Edge 持久化登录态（.tiktok-live/cli-profile），未登录或触发阿里云滑块时置顶窗口由人工完成后 resume；
//   2) 通过 URL 查询参数 + Playwright 请求路由增强（POST /napi/v1/...creative.../list），在服务端原生筛选：
//      - 素材类型：仅视频（ads_type = ["2"]）
//      - 视频画幅：9:16 竖版（ads_format = ["9:16"]）
//      - 视频时长：< 60s（video_duration_type = "0-59", video_duration_begin = "1", video_duration_end = "59"）
//      - 素材时间：≤ 30 天（time_range = 30 / seen_begin >= now - 30d 且 duration_end <= 30）
//   3) 监听列表 JSON 响应直接提取 CDN 无水印 mp4 直链、时长、首次/最后发现时间、投放天数、曝光估值、广告主与渠道。

export const SOCIALPETA_HOME = 'https://socialpeta.com/modules/creative/display-ads';
export const SOCIALPETA_LOGIN_PREFIX = 'https://socialpeta.com/modules/auth/login';
export const DEFAULT_MAX_AD_DAYS = 30;
export const DEFAULT_MAX_DURATION_SEC = 60;

const LIST_API_PATTERN = /\/napi\/v1\/(?:playlet\/|ecom\/)?creative\/(?:w2a\/)?list(?:$|\?)/i;

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : null;
  }
  const str = String(raw).trim();
  if (/^\d{10}$/.test(str)) return Number(str) * 1000;
  if (/^\d{13}$/.test(str)) return Number(str);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSizePair(raw) {
  if (!raw) return null;
  const match = /(\d{2,5})\s*[xX*×]\s*(\d{2,5})/.exec(String(raw));
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function sanitizeSocialPetaVideoId(adKey) {
  const clean = String(adKey || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 56);
  return clean ? `sp_${clean}` : '';
}

export function buildSocialPetaSearchUrl(query = '', { maxDays = DEFAULT_MAX_AD_DAYS } = {}) {
  const url = new URL(SOCIALPETA_HOME);
  url.searchParams.set('tab', 'keyword');
  url.searchParams.set('ads_type', '2');
  url.searchParams.set('new_ads_flag', '1');
  url.searchParams.set('pic_hash', '1');
  const days = Math.max(1, Math.floor(Number(maxDays) || DEFAULT_MAX_AD_DAYS));
  if ([7, 30, 90, 365].includes(days)) {
    url.searchParams.set('time_range', String(days));
  } else {
    const endSec = Math.floor(Date.now() / 1000);
    const beginSec = endSec - days * 86_400;
    url.searchParams.set('begin', String(beginSec));
    url.searchParams.set('end', String(endSec));
  }
  const cleanQuery = String(query || '').trim();
  if (cleanQuery) {
    url.searchParams.set('keyword', cleanQuery);
  }
  return url.toString();
}

/**
 * 在请求发往 SocialPeta 服务端前注入精确过滤条件（保留前端自身的 JWT / x-device-id / cookie）。
 */
export function enrichSocialPetaListRequestBody(
  body,
  {
    maxDays = DEFAULT_MAX_AD_DAYS,
    maxDurationSec = DEFAULT_MAX_DURATION_SEC,
    enforce9x16 = true,
    nowMs = Date.now(),
  } = {},
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const next = { ...body };
  const days = Math.max(1, Math.floor(Number(maxDays) || DEFAULT_MAX_AD_DAYS));
  const maxVideoEnd = Math.max(1, Math.ceil(Number(maxDurationSec) || DEFAULT_MAX_DURATION_SEC) - 1);
  const nowSec = Math.floor(nowMs / 1000);
  const minSeenBegin = nowSec - days * 86_400;

  // 1) 仅采集视频素材 + 开启服务端素材去重（避免同一条视频在 FB/IG/AN/WhatsApp 多渠道重复下发）
  next.ads_type = ['2'];
  next.duplicate_removal = 1;

  // 2) 仅采集 9:16 竖版
  if (enforce9x16) {
    next.ads_format = ['9:16'];
  }

  // 3) 视频时长严格 < maxDurationSec（默认 1~59s）
  next.video_duration_type = `0-${maxVideoEnd}`;
  next.video_duration_begin = '1';
  next.video_duration_end = String(maxVideoEnd);

  // 4) 素材范围：开启 new_ads_flag=1（仅限首次看见在所选 <= maxDays 天内的新投素材）且累计投放天数 <= maxDays
  next.new_ads_flag = 1;
  if (!next.seen_begin || Number(next.seen_begin) < minSeenBegin) {
    next.seen_begin = minSeenBegin;
  }
  if (!next.seen_end || Number(next.seen_end) > nowSec + 86_400) {
    next.seen_end = nowSec;
  }
  next.duration_begin = '1';
  next.duration_end = String(days);

  return next;
}

export function extractListItemsFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.data?.creative_list)) return payload.data.creative_list;
  if (Array.isArray(payload.data?.list)) return payload.data.list;
  if (Array.isArray(payload.data?.ads)) return payload.data.ads;
  if (Array.isArray(payload.data?.items)) return payload.data.items;
  if (Array.isArray(payload.data?.data)) return payload.data.data;
  if (Array.isArray(payload.creative_list)) return payload.creative_list;
  if (Array.isArray(payload.list)) return payload.list;
  return [];
}

/**
 * 将 SocialPeta 单条创意 JSON 归一化为与 TikTok 下游管线完全兼容的 Candidate 结构。
 */
export function normalizeSocialPetaItem(item, { query = '', nowMs = Date.now() } = {}) {
  if (!item || typeof item !== 'object') return null;
  const rawKey = String(item.ad_key || item.creative_id || item.id || '').trim();
  const videoId = sanitizeSocialPetaVideoId(rawKey);
  if (!videoId) return null;

  // 只接受视频类型（ads_type == 2 或明确带有 video_url）
  const resources = Array.isArray(item.resource_urls) ? item.resource_urls : [];
  const primaryRes = resources.find((r) => r?.video_url) || resources[0] || {};
  const cdnList = Array.isArray(item.cdn_url) ? item.cdn_url : [];
  const videoUrl = String(
    primaryRes?.video_url
    || item.video_url
    || cdnList.find((u) => /\.(?:mp4|mov|webm)(?:$|\?)/i.test(String(u || '')))
    || '',
  ).trim();

  if (item.ads_type !== undefined && Number(item.ads_type) !== 2 && !videoUrl) {
    return null;
  }

  const coverUrl = String(
    item.preview_img_url
    || primaryRes?.image_url
    || item.cover_url
    || '',
  ).trim() || null;

  // 提取宽高（若列表 JSON 未携带像素宽高，则标记 aspectFilteredOnServer 供下载后 MP4 探针复核）
  let width = Number(primaryRes?.width ?? item.width) || null;
  let height = Number(primaryRes?.height ?? item.height) || null;
  if (!width || !height) {
    const parsedSize = parseSizePair(
      primaryRes?.size || item.material_size || item.resolution || item.size,
    );
    if (parsedSize) {
      width = parsedSize.width;
      height = parsedSize.height;
    }
  }

  const rawFormat = String(item.ads_format || item.format || item.aspect_ratio || '').trim();
  const duration = Number(item.video_duration ?? item.duration);
  const cleanDuration = Number.isFinite(duration) && duration > 0 ? duration : null;

  const firstSeenMs = parseTimestampMs(item.first_seen ?? item.created_at);
  const lastSeenMs = parseTimestampMs(item.last_seen);
  const ageDays = firstSeenMs !== null ? Math.max(0, (nowMs - firstSeenMs) / 86_400_000) : null;
  const rawActiveDays = Number(item.days_count ?? item.days ?? item.put_days);
  const activeDays = Number.isFinite(rawActiveDays) && rawActiveDays > 0 ? rawActiveDays : null;

  const advertiserName = String(item.advertiser_name || item.page_name || item.domain || '').trim() || null;
  const uniqueId = String(item.domain || item.ecom_advertiser_id || advertiserName || 'socialpeta').trim();
  const textParts = [item.title, item.message, item.body]
    .map((part) => String(part || '').trim())
    .filter(Boolean);
  const uniqueTextParts = [...new Set(textParts)];
  const desc = uniqueTextParts.join(' | ').slice(0, 1000) || advertiserName || null;

  const detailUrl = `https://socialpeta.com/modules/creative/display-ads/detail?id=${encodeURIComponent(rawKey)}&app_type=${encodeURIComponent(String(item.app_type || 1))}`;

  return {
    videoId,
    platform: 'socialpeta',
    url: detailUrl,
    query,
    desc,
    createTime: firstSeenMs ? Math.floor(firstSeenMs / 1000) : null,
    duration: cleanDuration,
    author: {
      uniqueId,
      nickname: advertiserName,
      secUid: null,
    },
    stats: {
      playCount: Number(item.impression) || null,
      diggCount: Number(item.like_count) || null,
      commentCount: Number(item.comment_count) || null,
      shareCount: Number(item.share_count) || null,
      collectCount: null,
    },
    music: {
      title: null,
      author: null,
      original: false,
    },
    challenges: Array.isArray(item.custom_tag)
      ? item.custom_tag.map((t) => t?.tag_name).filter(Boolean)
      : [],
    adMetrics: {
      platform: 'socialpeta',
      rawAdKey: rawKey,
      ttAdId: item.tt_ad_id ? String(item.tt_ad_id) : null,
      adsArchived: Boolean(item.ads_archived),
      appType: item.app_type ?? 1,
      searchFlag: item.search_flag ?? 0,
      adNetwork: item.platform ? String(item.platform) : null,
      advertiserName,
      domain: item.domain ? String(item.domain) : null,
      os: item.os ?? null,
      activeDays,
      ageDays: ageDays !== null ? Number(ageDays.toFixed(2)) : null,
      firstSeenAt: firstSeenMs ? new Date(firstSeenMs).toISOString() : null,
      lastSeenAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
      impressionEstimate: Number(item.impression) || null,
      exposureValue: Number(item.all_exposure_value) || null,
      isPreviewVideo: [1, '1', true].includes(item.is_preview_video),
      rawFormat: rawFormat || null,
    },
    video: {
      width,
      height,
      ratio: rawFormat || (width && height ? `${width}:${height}` : '9:16'),
      aspectFilteredOnServer: true,
      cover: coverUrl,
      dynamicCover: null,
      playAddr: videoUrl || null,
      playAddrBest: videoUrl || null,
      playAddrBitrate: null,
      playAddrWidth: width,
      playAddrHeight: height,
      playAddrCodec: null,
      downloadAddr: videoUrl || null,
    },
  };
}

/**
 * 校验广大大买量硬性筛选策略：
 *   1) 素材天数 <= maxDays（同时校验累计投放天数 activeDays <= maxDays 与首次发现距今 ageDays <= maxDays）
 *   2) 视频时长 < maxDurationSec（严格小于，默认 < 60s）
 *   3) 若列表已给出明确非 9:16 格式标记（如 16:9 / 1:1 / 4:3），直接前置拦截
 */
export function evaluateSocialPetaPolicy(
  candidate,
  {
    maxDays = DEFAULT_MAX_AD_DAYS,
    maxDurationSec = DEFAULT_MAX_DURATION_SEC,
  } = {},
) {
  const daysLimit = Math.max(1, Number(maxDays) || DEFAULT_MAX_AD_DAYS);
  const durationLimit = Math.max(1, Number(maxDurationSec) || DEFAULT_MAX_DURATION_SEC);

  const activeDays = candidate?.adMetrics?.activeDays;
  if (Number.isFinite(activeDays) && activeDays > daysLimit) {
    return {
      ok: false,
      reasonCode: 'SKIPPED_RECENCY',
      reason: `累计投放天数 ${activeDays} 天超过上限 ${daysLimit} 天`,
    };
  }

  // 允许 1.0 天时区缓冲，避免 UTC-8 刚满 30 天的素材在本地时区被边界误杀
  const ageDays = candidate?.adMetrics?.ageDays;
  if (Number.isFinite(ageDays) && ageDays > daysLimit + 1) {
    return {
      ok: false,
      reasonCode: 'SKIPPED_RECENCY',
      reason: `首次发现距今 ${ageDays.toFixed(1)} 天超过上限 ${daysLimit} 天`,
    };
  }

  const duration = Number(candidate?.duration);
  if (Number.isFinite(duration) && duration >= durationLimit) {
    return {
      ok: false,
      reasonCode: 'SKIPPED_DURATION',
      reason: `视频时长 ${duration}s 不满足 < ${durationLimit}s 要求`,
    };
  }

  const rawFormat = String(candidate?.adMetrics?.rawFormat || '').toLowerCase();
  if (rawFormat && !['9:16', 'vertical', '竖版'].includes(rawFormat)) {
    if (/(?:16:9|1:1|4:3|3:4|4:5|1:2|2:1|5:4|banner|square|transverse)/.test(rawFormat)) {
      return {
        ok: false,
        reasonCode: 'SKIPPED_ASPECT',
        reason: `素材规格标记为 ${rawFormat}，不是 9:16 竖屏`,
      };
    }
  }

  return { ok: true, reasonCode: null, reason: null };
}

/**
 * 读取当前专用 Edge 中 SocialPeta 页面的登录态、阿里云人机验证弹窗及配额提示。
 */
export async function readSocialPetaSignals(page) {
  if (!page || page.isClosed?.()) {
    return {
      url: '',
      title: '',
      loginRequired: false,
      verificationRequired: false,
      quotaExhausted: false,
      blocked: false,
    };
  }
  return page
    .evaluate(() => {
      const url = location.href;
      const path = location.pathname || '';
      const title = document.title || '';
      const body = (document.body?.innerText || '').slice(0, 5000);
      const visible = (selector) => {
        const nodes = document.querySelectorAll(selector);
        for (const el of nodes) {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width > 8 && rect.height > 8) return true;
        }
        return false;
      };

      const loginRequired =
        /\/modules\/auth\/login/i.test(path) ||
        visible('#login_form_email') ||
        visible('#login_form_password');

      const verificationRequired =
        !loginRequired &&
        (visible('#aliyunCaptcha-window-popup') ||
          visible('.aliyunCaptcha-sliding-slider') ||
          visible('[id*="aliyunCaptcha"]') ||
          visible('iframe[src*="captcha"]') ||
          visible('.nc-container') ||
          /(请完成安全验证|请完成人机验证|拖动滑块完成拼图|Human Verification|need_human_machine_verification)/i.test(body));

      const quotaExhausted =
        /(创意搜索访问次数已超限|操作过于频繁，请明天再试|COUNT EXHAUSTED)/i.test(body);

      const blocked = /\b(IP IS BANNED|Access Denied|403 Forbidden)\b/i.test(body);

      return {
        url,
        title,
        loginRequired,
        verificationRequired,
        quotaExhausted,
        blocked,
      };
    })
    .catch(() => ({
      url: page.url?.() || '',
      title: '',
      loginRequired: /\/modules\/auth\/login/i.test(String(page.url?.() || '')),
      verificationRequired: false,
      quotaExhausted: false,
      blocked: false,
    }));
}

/**
 * 若某条视频在列表中缺少直链或属于 TikTok 预览流（is_preview_video），在当前已登录页面上下文内按需补全高清播放地址。
 */
export async function resolveSocialPetaVideoDetail(page, candidate, { signal } = {}) {
  signal?.throwIfAborted?.();
  // 若属于归档冷存储素材（ads_archived=true），先触发一次 ads-archived-read 激活 CDN 访问
  if (candidate?.adMetrics?.adsArchived && candidate?.video?.playAddrBest && page && !page.isClosed?.()) {
    await page
      .evaluate(async (videoUrl) => {
        try {
          const userToken = localStorage.getItem('user-token') || '';
          await fetch(`/napi/v1/creative/ads-archived-read?url=${encodeURIComponent(videoUrl)}`, {
            credentials: 'include',
            headers: userToken ? { 'x-nbs-user-token': userToken } : {},
          });
        } catch {}
      }, candidate.video.playAddrBest)
      .catch(() => {});
  }

  // 若是 TikTok 渠道预览切片（is_preview_video=1 且带 tt_ad_id），尝试拉取完整无水印播放地址
  if (candidate?.adMetrics?.isPreviewVideo && candidate?.adMetrics?.ttAdId && page && !page.isClosed?.()) {
    const fullPlayUrl = await page
      .evaluate(async (adId) => {
        try {
          const userToken = localStorage.getItem('user-token') || '';
          const res = await fetch(`/napi/v1/creative/tiktok-play-url?ad_id=${encodeURIComponent(adId)}`, {
            credentials: 'include',
            headers: userToken ? { 'x-nbs-user-token': userToken } : {},
          });
          if (!res.ok) return null;
          const json = await res.json();
          return json?.data?.play_url || null;
        } catch {
          return null;
        }
      }, candidate.adMetrics.ttAdId)
      .catch(() => null);
    if (fullPlayUrl) {
      return {
        ok: true,
        data: {
          ...candidate,
          video: {
            ...candidate.video,
            playAddr: fullPlayUrl,
            playAddrBest: fullPlayUrl,
            downloadAddr: fullPlayUrl,
          },
        },
        channel: 'socialpeta:tiktok-play-url',
      };
    }
  }

  if (candidate?.video?.playAddrBest && !candidate?.adMetrics?.isPreviewVideo) {
    return { ok: true, data: candidate, channel: 'socialpeta:list-json' };
  }
  const rawAdKey = candidate?.adMetrics?.rawAdKey;
  if (!page || page.isClosed?.() || !rawAdKey) {
    return candidate?.video?.playAddrBest
      ? { ok: true, data: candidate, channel: 'socialpeta:list-preview' }
      : { ok: false, code: 'NO_MEDIA_URL', message: 'SocialPeta 列表未返回视频直链。' };
  }

  // 尝试在已登录页面内通过 detail-v2 补全完整 resource_urls（使用前端存储在 localStorage/cookie 的会话）
  const detail = await page
    .evaluate(async ({ adKey, appType, searchFlag }) => {
      try {
        const userToken = localStorage.getItem('user-token') || '';
        const params = new URLSearchParams({
          ad_key: String(adKey),
          app_type: String(appType || 1),
          search_flag: String(searchFlag || 0),
        });
        const res = await fetch(`/napi/v1/creative/detail-v2?${params.toString()}`, {
          credentials: 'include',
          headers: userToken ? { 'x-nbs-user-token': userToken } : {},
        });
        if (!res.ok) return null;
        const json = await res.json();
        return json?.data || null;
      } catch {
        return null;
      }
    }, {
      adKey: rawAdKey,
      appType: candidate?.adMetrics?.appType ?? 1,
      searchFlag: candidate?.adMetrics?.searchFlag ?? 0,
    })
    .catch(() => null);

  if (detail && typeof detail === 'object') {
    const merged = normalizeSocialPetaItem(
      { ...detail, ad_key: detail.ad_key || rawAdKey },
      { query: candidate.query },
    );
    if (merged?.video?.playAddrBest) {
      return {
        ok: true,
        data: {
          ...candidate,
          ...merged,
          video: {
            ...candidate.video,
            ...merged.video,
          },
        },
        channel: 'socialpeta:detail-v2',
      };
    }
  }

  if (candidate?.video?.playAddrBest) {
    return { ok: true, data: candidate, channel: 'socialpeta:list-fallback' };
  }
  return { ok: false, code: 'NO_MEDIA_URL', message: `SocialPeta 创意 ${rawAdKey} 未获取到可用视频直链。` };
}

/**
 * 打开 SocialPeta 展示广告页，拦截并增强 /napi/v1/...creative.../list 请求与响应，自动翻页直到凑够候选上限。
 */
export async function collectSocialPetaSearchCandidates(
  page,
  {
    query,
    limit = 40,
    maxDays = DEFAULT_MAX_AD_DAYS,
    maxDurationSec = DEFAULT_MAX_DURATION_SEC,
    enforce9x16 = true,
    waitMs = 25_000,
    signal,
  } = {},
) {
  const candidates = new Map();
  const seenMediaUrls = new Set();
  let apiError = null;
  let listPacketCount = 0;

  const routePattern = '**/napi/v1/**';
  const routeHandler = async (route) => {
    const req = route.request();
    if (!LIST_API_PATTERN.test(req.url()) || req.method().toUpperCase() !== 'POST') {
      await route.continue();
      return;
    }
    try {
      const rawBody = req.postData();
      if (rawBody) {
        const parsed = JSON.parse(rawBody);
        const enriched = enrichSocialPetaListRequestBody(parsed, {
          maxDays,
          maxDurationSec,
          enforce9x16,
        });
        await route.continue({ postData: JSON.stringify(enriched) });
        return;
      }
    } catch {
      // 非 JSON 请求体保持原样放行
    }
    await route.continue();
  };

  const onResponse = async (response) => {
    const url = response.url();
    if (!LIST_API_PATTERN.test(url)) return;
    try {
      const payload = await response.json();
      const respId = String(payload?.id || '');
      if (respId === 'need_human_machine_verification') {
        apiError = { code: 'CAPTCHA_REQUIRED', message: '广大大 (SocialPeta) 触发了人机验证，请在专用 Edge 窗口手动完成滑块验证后继续。' };
        return;
      }
      if (respId === 'NO LOGIN' || respId === 'MULTI DEVICE LOGIN') {
        apiError = { code: 'LOGIN_REQUIRED', message: `广大大 (SocialPeta) 需要重新登录（${respId}），请在专用 Edge 窗口手动登录后继续。` };
        return;
      }
      if (respId === 'COUNT EXHAUSTED') {
        apiError = { code: 'QUOTA_EXHAUSTED', message: '当前 SocialPeta 账号今日创意搜索次数已达上限（COUNT EXHAUSTED）。' };
        return;
      }
      const items = extractListItemsFromPayload(payload);
      listPacketCount += 1;
      for (const rawItem of items) {
        const normalized = normalizeSocialPetaItem(rawItem, { query });
        if (!normalized || candidates.has(normalized.videoId)) continue;
        const mediaKey = String(normalized.video?.playAddrBest || '').split('?')[0].trim();
        if (mediaKey && seenMediaUrls.has(mediaKey)) continue;
        if (mediaKey) seenMediaUrls.add(mediaKey);
        candidates.set(normalized.videoId, normalized);
      }
    } catch {
      // 忽略单个非 JSON 响应
    }
  };

  await page.route(routePattern, routeHandler);
  page.on('response', onResponse);

  try {
    const targetUrl = buildSocialPetaSearchUrl(query, { maxDays });
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});

    // 等待首屏列表接口返回，或检测到登录/验证码跳转
    const firstDeadline = Date.now() + Math.max(5_000, waitMs);
    while (Date.now() < firstDeadline) {
      signal?.throwIfAborted?.();
      if (apiError) break;
      const signals = await readSocialPetaSignals(page);
      if (signals.loginRequired) {
        return {
          ok: false,
          code: 'LOGIN_REQUIRED',
          loginRequired: true,
          url: signals.url,
          message: '广大大国际版 (socialpeta.com) 尚未登录：已在专用 Edge 窗口打开登录页，请手动登录一次（专用 profile 将持久保留登录态），随后重新开始采集。',
          candidates: [],
        };
      }
      if (signals.verificationRequired) {
        return {
          ok: false,
          code: 'CAPTCHA_REQUIRED',
          verificationRequired: true,
          url: signals.url,
          message: '广大大国际版 (socialpeta.com) 出现人机验证弹窗：请在专用 Edge 窗口内手动完成验证，然后点击「解除挂起」或重新「开始采集」。',
          candidates: [],
        };
      }
      if (signals.quotaExhausted) {
        return {
          ok: false,
          code: 'QUOTA_EXHAUSTED',
          url: signals.url,
          message: '当前 SocialPeta 账号今日创意搜索次数已达上限。',
          candidates: [],
        };
      }
      if (listPacketCount > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 450));
    }

    if (apiError) {
      const currentUrl = page.url?.() || SOCIALPETA_HOME;
      return {
        ok: false,
        code: apiError.code,
        loginRequired: apiError.code === 'LOGIN_REQUIRED',
        verificationRequired: apiError.code === 'CAPTCHA_REQUIRED',
        url: currentUrl,
        message: apiError.message,
        candidates: [],
      };
    }

    // 多页翻页：每页默认返回最多 60 条，若需要更多则点击 Ant Design 下一页按钮触发新请求
    const maxPages = Math.max(1, Math.min(8, Math.ceil(limit / 40) + 1));
    for (let pageNo = 1; pageNo < maxPages && candidates.size < limit; pageNo += 1) {
      signal?.throwIfAborted?.();
      const prevPackets = listPacketCount;
      const clickedNext = await page
        .evaluate(() => {
          const nextBtn = document.querySelector(
            '.ant-pagination-next:not(.ant-pagination-disabled):not([aria-disabled="true"]) button, .ant-pagination-next:not(.ant-pagination-disabled):not([aria-disabled="true"])',
          );
          if (!nextBtn) return false;
          nextBtn.click();
          return true;
        })
        .catch(() => false);
      if (!clickedNext) break;

      const pageDeadline = Date.now() + 12_000;
      while (Date.now() < pageDeadline && listPacketCount === prevPackets && !apiError) {
        signal?.throwIfAborted?.();
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (apiError || listPacketCount === prevPackets) break;
    }

    return {
      ok: true,
      code: null,
      message: null,
      url: page.url?.() || targetUrl,
      packets: listPacketCount,
      candidates: [...candidates.values()].slice(0, Math.max(1, Number(limit) || 40)),
    };
  } finally {
    page.off('response', onResponse);
    await page.unroute(routePattern, routeHandler).catch(() => {});
  }
}
