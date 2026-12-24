// browser-launcher.mjs — 准备页导航与页面状态判定（登录墙 / 验证码 / 拦截）。

import { PAGE_NAMES, ensurePage, findPageByRole, tagPage } from './browser-pages.mjs';

export const PREPARE_PAGE_NAME = PAGE_NAMES.prepare;
export const PREPARE_HOME = 'https://www.tiktok.com/';

const NAVIGATION_TIMEOUT = 45_000;
const SIGNAL_TIMEOUT = 1_200;

/**
 * 把 signal 取消映射为 Promise 拒绝，避免导航挂起时无法中断。
 */
export function abortable(pending, signal, lateResult) {
  if (!signal) return pending;
  if (signal.aborted) {
    Promise.resolve(pending).then(lateResult).catch(() => {});
    return Promise.reject(signal.reason || new Error('操作已取消。'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      Promise.resolve(pending).then(lateResult).catch(() => {});
      reject(signal.reason || new Error('操作已取消。'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(pending).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * 取得准备页：复用带归属标记的页面，必要时新建并导航到 TikTok 首页。
 */
export async function ensurePreparePage(context, { signal, navigate = true, logger = null } = {}) {
  let page = await findPageByRole(context, 'prepare');
  if (!page || page.isClosed()) {
    page = await ensurePage(context, 'prepare');
  } else {
    await tagPage(page, 'prepare').catch(() => {});
  }
  if (navigate) {
    await navigatePrepare(page, { signal, logger });
  }
  return page;
}

export async function navigatePrepare(page, { signal, logger = null } = {}) {
  try {
    await abortable(
      page.goto(PREPARE_HOME, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT }),
      signal,
      () => {},
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    logger?.warn?.('[tiktok-browser] 打开 TikTok 首页失败：', error?.message || error);
  }
  return page;
}

async function isVisible(page, selector) {
  try {
    const locator = page.locator(selector).first();
    return await locator.isVisible({ timeout: SIGNAL_TIMEOUT });
  } catch {
    return false;
  }
}

async function hasText(page, pattern) {
  try {
    const body = await page.locator('body').innerText({ timeout: SIGNAL_TIMEOUT });
    return pattern.test(body);
  } catch {
    return false;
  }
}

export const CAPTCHA_SELECTORS = [
  'iframe[src*="captcha"]',
  '#tiktok-verify-ele',
  '[id*="captcha-verify"]',
  '[class*="captcha-verify"]',
  '[class*="secsdk-captcha"]',
  '[class*="captcha_verify"]',
  'div[class*="captcha"]',
  '[data-e2e*="captcha"]',
].join(', ');

export const CAPTCHA_TITLE_PATTERN = /^(?:Verify(?:\s+to\s+continue)?|Security\s+(?:Check|Verification)|验证码|安全验证)(?:\s*[-|·]\s*TikTok)?\s*$/i;

// 避免裸单词 \b(Verify|verification)\b 误伤作品文案/评论中的普通英文词 "verify"，同时去掉中文两侧失效的 ASCII \b 词边界。
export const CAPTCHA_TEXT_PATTERN = /(Verify to continue|Drag the slider|Drag the puzzle|Fit the puzzle|Select 2 objects|Select two objects|Verify you are human|Security verification|Complete the verification|请完成安全验证|完成安全验证|安全验证|拖动滑块|旋转图片|点击相同形状|请完成验证|请输入验证码)/i;

/**
 * 判定页面当前状态：登录墙、验证码、地区/网络拦截。
 */
export async function readPageSignals(page) {
  let url = '';
  let title = '';
  try {
    url = page.url();
    title = await page.title();
  } catch {
    // 页面可能已关闭。
  }
  const loginRequired =
    /\/login/i.test(url) ||
    (await isVisible(page, '[data-e2e="login-modal"], [data-e2e="login-button"], div[role="dialog"] form')) ||
    (await hasText(page, /\b(Log in|Sign up)\b|(登录|注册)/));
  const verificationRequired =
    CAPTCHA_TITLE_PATTERN.test(title) ||
    (await isVisible(page, CAPTCHA_SELECTORS)) ||
    (await hasText(page, CAPTCHA_TEXT_PATTERN));
  const blocked = await hasText(page, /\b(Access Denied|Something went wrong|Forbidden)\b|访问受限/);
  return { url, title, loginRequired, verificationRequired, blocked };
}

export function describePageState(signals) {
  if (signals.verificationRequired) return 'verification';
  if (signals.loginRequired) return 'login';
  if (signals.blocked) return 'blocked';
  return 'ready';
}
