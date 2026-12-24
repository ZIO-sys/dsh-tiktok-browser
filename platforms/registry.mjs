// platforms/registry.mjs — 多广告素材平台采集适配器注册表。
// 已就绪平台：
//   - tiktok：TikTok 自然流/热门素材（只读搜索 + 内联 JSON 提取 + 无水印播放流下载）
//   - socialpeta（别名 guangdada）：广大大国际版 socialpeta.com（展示广告检索 + API 请求过滤增强/响应拦截 + <=30天 & <60s & 9:16 竖屏硬筛选 + CDN 直链下载）
// 规划中平台：
//   - adx：DataEye ADX 海外版买量素材库

import { SEARCH_URL, searchUrl, readSearchCards, waitForSearchCards, collectSearchCards } from '../collect/search.mjs';
import { extractVideoDetail } from '../collect/extract.mjs';
import {
  SOCIALPETA_HOME,
  DEFAULT_MAX_AD_DAYS,
  DEFAULT_MAX_DURATION_SEC,
  buildSocialPetaSearchUrl,
  readSocialPetaSignals,
  collectSocialPetaSearchCandidates,
  resolveSocialPetaVideoDetail,
} from './socialpeta.mjs';

export const PLATFORM_IDS = Object.freeze({
  TIKTOK: 'tiktok',
  SOCIALPETA: 'socialpeta',
  GUANGDADA: 'guangdada',
  ADX: 'adx',
});

export function normalizePlatformId(raw = PLATFORM_IDS.TIKTOK) {
  const id = String(raw || PLATFORM_IDS.TIKTOK).trim().toLowerCase();
  if (!id || id === 'tt') return PLATFORM_IDS.TIKTOK;
  if (id === 'guangdada' || id === 'socialpeta' || id === 'gdd' || id === 'sp') return PLATFORM_IDS.SOCIALPETA;
  if (id === 'adx' || id === 'dataeye') return PLATFORM_IDS.ADX;
  return id;
}

const PLATFORM_SPECS = [
  {
    id: PLATFORM_IDS.TIKTOK,
    aliases: ['tiktok', 'tt'],
    name: 'TikTok 自然流/热门素材',
    status: 'ready',
    ready: true,
    homeUrl: 'https://www.tiktok.com/',
    searchUrlTemplate: `${SEARCH_URL}{query}`,
    proxyPolicy: 'required',
    loginMode: 'optional_manual_in_dedicated_edge',
    extractionMode: 'inline-json+dom',
    downloadMode: 'page-fetch-or-aix',
    supportedFilters: ['query', 'queryLanguage', 'contentLanguage', 'aspect9x16', 'duration'],
    notes: '已就绪：支持种子词自动扩展、无水印最高码率流优先下载、9:16 竖屏硬性规则 + 多模态视觉画像打分。',
    adapter: {
      buildSearchUrl: (query) => searchUrl(query),
      readSearchCards,
      waitForSearchCards,
      collectSearchCards,
      extractDetail: extractVideoDetail,
    },
  },
  {
    id: PLATFORM_IDS.SOCIALPETA,
    aliases: ['socialpeta', 'guangdada'],
    name: '广大大国际版 (SocialPeta · socialpeta.com)',
    status: 'ready',
    ready: true,
    homeUrl: SOCIALPETA_HOME,
    searchUrlTemplate: `${SOCIALPETA_HOME}?tab=keyword&ads_type=2&time_range=30&keyword={query}`,
    proxyPolicy: 'optional',
    loginMode: 'required_manual_in_dedicated_edge',
    extractionMode: 'network-intercept+route-filter',
    downloadMode: 'direct-cdn-fetch',
    defaultPolicy: {
      maxAdDays: DEFAULT_MAX_AD_DAYS,
      maxDurationSec: DEFAULT_MAX_DURATION_SEC,
      aspect: '9:16',
    },
    supportedFilters: [
      'query',
      'maxAdDays<=30',
      'maxDurationSec<60',
      'mediaType=video',
      'aspect=9:16',
    ],
    notes: '已就绪：在专用 Edge 登录 socialpeta.com 一次后长期复用会话；自动注入仅视频、9:16 竖版、时长 <60s、近 ≤30 天硬筛选，直取无水印 CDN 视频并复用本地 MP4 宽高探针与视觉画像打分。',
    adapter: {
      buildSearchUrl: buildSocialPetaSearchUrl,
      readSignals: readSocialPetaSignals,
      collectSearchCandidates: collectSocialPetaSearchCandidates,
      extractDetail: resolveSocialPetaVideoDetail,
    },
  },
  {
    id: PLATFORM_IDS.ADX,
    aliases: ['adx'],
    name: 'DataEye ADX 海外版买量素材库',
    status: 'planned',
    ready: false,
    homeUrl: 'https://oversea.dataeye.com/',
    searchUrlTemplate: 'https://oversea.dataeye.com/',
    proxyPolicy: 'optional',
    loginMode: 'required_manual_in_dedicated_edge',
    extractionMode: 'network-intercept+dom-modal',
    downloadMode: 'direct-cdn-fetch',
    supportedFilters: ['query', 'channel', 'region', 'mediaType=video', 'aspect=9:16', 'maxAdDays<=30', 'maxDurationSec<60'],
    notes: '架构底座已就绪，下一阶段接入 DataEye ADX 海外版接口适配器。',
    adapter: null,
  },
];

export function listPlatforms() {
  return PLATFORM_SPECS.map(({ adapter, ...publicSpec }) => ({ ...publicSpec }));
}

export function getPlatform(platformId = PLATFORM_IDS.TIKTOK) {
  const canonical = normalizePlatformId(platformId);
  return PLATFORM_SPECS.find((item) => item.id === canonical) || null;
}

export function resolveReadyPlatform(platformId = PLATFORM_IDS.TIKTOK) {
  const found = getPlatform(platformId);
  if (!found) {
    return {
      ok: false,
      code: 'PLATFORM_UNKNOWN',
      message: `未知采集平台：${platformId}。可选平台：tiktok、socialpeta（或 guangdada）、adx。`,
    };
  }
  if (!found.ready) {
    return {
      ok: false,
      code: 'PLATFORM_NOT_IMPLEMENTED',
      message: `平台「${found.name} (${found.id})」适配器尚未启用（${found.notes}）。当前可直接运行采集的平台为 tiktok 与 socialpeta（guangdada）。`,
      platform: { ...found, adapter: undefined },
    };
  }
  return { ok: true, platform: found };
}
