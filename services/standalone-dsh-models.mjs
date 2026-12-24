// services/standalone-dsh-models.mjs — 脱离 DSH 宿主运行时的独立模型路由与目录解析器。
// 当插件通过 MCP Server / CLI / 独立 Web 控制台在其他 Agent（Antigravity、WorkBuddy、Claude Code、Cursor 等）
// 中运行时，自动桥接：
//   1) 本机 ~/.dsh/profiles/desktop/cordis.patch.yml + ~/.dsh/.credentials.yaml 中已配置的 OpenAI 兼容提供商；
//   2) config.json 中的 model.api (baseUrl + apiKey)；
//   3) 环境变量 TIKTOK_MODEL_API_KEY / TIKTOK_JUDGE_API_KEY / OPENAI_API_KEY。
// 在 DSH 宿主内运行时（ctx.llm 存在），仍走原有 dshChat，保持 100% 兼容。

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function stripQuotes(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

export function resolveDshRoot({ dshRoot, env = process.env } = {}) {
  if (dshRoot) return dshRoot;
  if (env?.DSH_HOME && String(env.DSH_HOME).trim()) return String(env.DSH_HOME).trim();
  return join(homedir(), '.dsh');
}

/**
 * 解析 ~/.dsh/.credentials.yaml 顶层 refs 映射（如 QWEN_API_KEY / DEEPSEEK_API_KEY）。
 */
export function readDshCredentialRefs(dshRoot) {
  const root = resolveDshRoot({ dshRoot });
  const candidates = [
    join(root, '.credentials.yaml'),
    join(root, 'profiles', 'desktop', '.credentials.yaml'),
  ];
  const refs = {};
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      let inRefs = false;
      for (const line of lines) {
        if (!line.trim() || line.trimStart().startsWith('#')) continue;
        if (/^refs:\s*$/.test(line)) {
          inRefs = true;
          continue;
        }
        if (inRefs) {
          if (/^\S/.test(line)) {
            inRefs = false;
            continue;
          }
          const match = /^\s{2,4}([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(line);
          if (match) {
            const val = stripQuotes(match[2]);
            if (val) refs[match[1]] = val;
          }
        }
      }
    } catch {
      // 忽略损坏或不可读的凭据文件
    }
  }
  return refs;
}

/**
 * 解析 cordis.patch.yml 中的 providers 配置（仅支持 openai-completions 兼容协议）。
 */
export function parseDshProvidersPatch(text, { env = process.env, credRefs = {} } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const providers = new Map();

  let provBaseIndent = -1;
  let currentProvider = null;
  let subBlock = null; // 'headers' | 'models' | 'model-input' | null
  let subBlockIndent = -1;
  let currentModel = null;
  let modelListIndent = -1;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    const indent = rawLine.match(/^(\s*)/)[1].length;
    const trimmed = rawLine.trim();

    // 顶层列表项切换时退出 providers 作用域
    if (provBaseIndent >= 0 && indent <= provBaseIndent && !/^providers:\s*$/.test(trimmed)) {
      provBaseIndent = -1;
      currentProvider = null;
      subBlock = null;
      currentModel = null;
    }

    if (/^providers:\s*$/.test(trimmed)) {
      provBaseIndent = indent;
      currentProvider = null;
      subBlock = null;
      currentModel = null;
      continue;
    }

    if (provBaseIndent < 0) continue;

    const providerIndent = provBaseIndent + 2;
    if (indent === providerIndent) {
      const m = /^([A-Za-z0-9_.-]+):\s*$/.exec(trimmed);
      if (m) {
        currentProvider = {
          id: m[1],
          name: m[1],
          api: 'openai-completions',
          baseUrl: '',
          apiKey: '',
          apiKeyEnv: '',
          bearerToken: '',
          models: [],
        };
        providers.set(m[1], currentProvider);
        subBlock = null;
        currentModel = null;
      } else {
        currentProvider = null;
      }
      continue;
    }

    if (!currentProvider || indent <= providerIndent) continue;

    const fieldIndent = providerIndent + 2;
    if (indent === fieldIndent) {
      subBlock = null;
      currentModel = null;
      const kv = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(trimmed);
      if (!kv) continue;
      const [, key, rest] = kv;
      const val = stripQuotes(rest);
      if (key === 'displayName' && val) currentProvider.name = val;
      else if (key === 'api' && val) currentProvider.api = val;
      else if ((key === 'baseURL' || key === 'baseUrl') && val) currentProvider.baseUrl = val;
      else if (key === 'apiKey' && val) currentProvider.apiKey = val;
      else if (key === 'apiKeyEnv' && val) currentProvider.apiKeyEnv = val;
      else if (key === 'headers' && !val) {
        subBlock = 'headers';
        subBlockIndent = indent;
      } else if (key === 'models' && !val) {
        subBlock = 'models';
        subBlockIndent = indent;
        modelListIndent = -1;
      }
      continue;
    }

    if (subBlock === 'headers' && indent > subBlockIndent) {
      const auth = /^Authorization:\s*(.+)$/i.exec(trimmed);
      if (auth) {
        const rawAuth = stripQuotes(auth[1]);
        const bearer = /^Bearer\s+(.+)$/i.exec(rawAuth);
        if (bearer) currentProvider.bearerToken = stripQuotes(bearer[1]);
      }
      continue;
    }

    if (subBlock === 'models' && indent > subBlockIndent) {
      if (trimmed.startsWith('- ')) {
        if (modelListIndent < 0) modelListIndent = indent;
        if (indent === modelListIndent) {
          const afterDash = trimmed.slice(2).trim();
          const idMatch = /^id:\s*(.+)$/.exec(afterDash);
          currentModel = {
            provider: currentProvider.id,
            id: idMatch ? stripQuotes(idMatch[1]) : '',
            name: '',
            inputModalities: [],
            inInputList: false,
            inputIndent: -1,
          };
          if (currentModel.id) currentProvider.models.push(currentModel);
          continue;
        }
      }
      if (!currentModel) continue;

      if (currentModel.inInputList && indent > currentModel.inputIndent && trimmed.startsWith('- ')) {
        const mod = stripQuotes(trimmed.slice(2));
        if ((mod === 'text' || mod === 'image') && !currentModel.inputModalities.includes(mod)) {
          currentModel.inputModalities.push(mod);
        }
        continue;
      }
      if (currentModel.inInputList && indent <= currentModel.inputIndent) {
        currentModel.inInputList = false;
      }

      const mkv = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(trimmed);
      if (mkv) {
        const [, mkey, mrest] = mkv;
        const mval = stripQuotes(mrest);
        if (mkey === 'id' && mval && !currentModel.id) {
          currentModel.id = mval;
          currentProvider.models.push(currentModel);
        } else if (mkey === 'name' && mval) {
          currentModel.name = mval;
        } else if (mkey === 'input' && !mval) {
          currentModel.inInputList = true;
          currentModel.inputIndent = indent;
        }
      }
    }
  }

  for (const provider of providers.values()) {
    const resolvedKey = provider.apiKey
      || provider.bearerToken
      || (provider.apiKeyEnv ? String(env?.[provider.apiKeyEnv] || credRefs?.[provider.apiKeyEnv] || '').trim() : '');
    provider.resolvedApiKey = resolvedKey;
    for (const model of provider.models) {
      if (!model.name) model.name = model.id;
      if (!model.inputModalities.length) model.inputModalities = ['text'];
      delete model.inInputList;
      delete model.inputIndent;
    }
  }

  return providers;
}

export function loadStandaloneDshProviders({ dshRoot, env = process.env } = {}) {
  const root = resolveDshRoot({ dshRoot, env });
  const profileName = String(env?.DSH_PROFILE || 'desktop').trim() || 'desktop';
  const patchFiles = [
    join(root, 'profiles', profileName, 'cordis.patch.yml'),
    join(root, 'profiles', 'desktop', 'cordis.patch.yml'),
  ];
  const credRefs = readDshCredentialRefs(root);
  for (const file of patchFiles) {
    if (!existsSync(file)) continue;
    try {
      const text = readFileSync(file, 'utf8');
      const map = parseDshProvidersPatch(text, { env, credRefs });
      if (map.size > 0) return map;
    } catch {
      // 忽略解析异常，回退下一个候选
    }
  }
  return new Map();
}

/**
 * 供独立 Web 控制台 / CLI 在脱离 DSH 宿主时读取可用模型目录。
 */
export function listStandaloneDshCatalog({ dshRoot, env = process.env } = {}) {
  const map = loadStandaloneDshProviders({ dshRoot, env });
  const providers = [];
  const models = [];
  for (const p of map.values()) {
    if (p.api && p.api !== 'openai-completions') continue;
    providers.push({ id: p.id, name: p.name || p.id });
    for (const m of p.models) {
      models.push({
        provider: p.id,
        id: m.id,
        name: m.name || m.id,
        inputModalities: m.inputModalities,
      });
    }
  }
  return {
    providers,
    models,
    defaultSelection: providers.length && models.length ? { provider: models[0].provider, model: models[0].id } : null,
    errors: [],
    available: providers.length > 0,
    standaloneBridge: true,
  };
}

/**
 * 当 route.source === 'dsh' 但当前未运行在 DSH 宿主内（llm == null）时，
 * 将 { provider, model } 自动桥接为可直接走 openAIChat 的路由对象。
 */
export function resolveStandaloneDshOpenAIRoute({ route, config = {}, env = process.env, dshRoot } = {}) {
  if (!route) return null;
  const providers = loadStandaloneDshProviders({ dshRoot, env });
  const wantedProvider = String(route.provider || '').trim();
  const wantedModel = String(route.model || '').trim();

  const configApi = config?.model?.api || {};
  const configBaseUrl = String(configApi.baseUrl || '').trim();
  const configApiKey = String(configApi.apiKey || '').trim();

  if (wantedProvider && providers.has(wantedProvider)) {
    const matched = providers.get(wantedProvider);
    const baseUrl = matched.baseUrl || configBaseUrl;
    const apiKey = matched.resolvedApiKey
      || (baseUrl && configBaseUrl && baseUrl.replace(/\/+$/, '') === configBaseUrl.replace(/\/+$/, '') ? configApiKey : '');
    if (baseUrl && apiKey && wantedModel) {
      return {
        source: 'openai-compatible',
        provider: wantedProvider,
        model: wantedModel,
        baseUrl,
        apiKey,
        credentialSource: 'dsh-standalone-bridge',
      };
    }
  }

  // 环境变量显式兜底（适用于无 ~/.dsh 的纯外部 Agent 机器）
  const envKey = String(
    env?.TIKTOK_MODEL_API_KEY
    || env?.TIKTOK_JUDGE_API_KEY
    || env?.OPENAI_API_KEY
    || env?.DEEPSEEK_API_KEY
    || '',
  ).trim();
  const envBase = String(
    env?.TIKTOK_MODEL_BASE_URL
    || env?.TIKTOK_JUDGE_BASE_URL
    || env?.OPENAI_BASE_URL
    || env?.DEEPSEEK_BASE_URL
    || '',
  ).trim();
  if (envKey && envBase) {
    return {
      source: 'openai-compatible',
      provider: wantedProvider || null,
      model: String(env?.TIKTOK_MODEL_NAME || env?.TIKTOK_JUDGE_MODEL || wantedModel || 'gpt-4o-mini').trim(),
      baseUrl: envBase,
      apiKey: envKey,
      credentialSource: 'env-standalone-bridge',
    };
  }

  // config.model.api 兜底
  if (configApiKey && configBaseUrl) {
    return {
      source: 'openai-compatible',
      provider: wantedProvider || null,
      model: String(configApi.model || wantedModel || 'gpt-4o-mini').trim(),
      baseUrl: configBaseUrl,
      apiKey: configApiKey,
      credentialSource: 'config-api-bridge',
    };
  }

  return null;
}
