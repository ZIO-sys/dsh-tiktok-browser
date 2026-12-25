# dsh-tiktok-browser-local

跨 Agent 多平台广告视频素材采集工具：驱动独立隔离的 Chromium 内核浏览器（优先 Microsoft Edge，自动回退 Google Chrome，兼容 Windows / macOS / Linux）只读检索、硬规则筛选、多模态视觉画像打分与无水印自动归档。

- **GitHub**：[github.com/ZIO-sys/dsh-tiktok-browser](https://github.com/ZIO-sys/dsh-tiktok-browser)
- **npm**：`dsh-tiktok-browser-local`
- **许可**：代码采用 MIT 协议；**采集素材禁止商用，二创在公开渠道须署名**（[同上链接](https://github.com/ZIO-sys/dsh-tiktok-browser)）。

---

## 核心特性

1. **全宿主 / 跨 Agent 运行**
   - **DeepSeek Harness (DSH)**：保留完整原生插件与可视化设置页体验。
   - **标准 MCP Server (`mcp-server.mjs`)**：零外部依赖，兼容 newline 与 `Content-Length` 双帧协议，可直接接入 Antigravity、Claude Code、Cursor、WorkBuddy、Windsurf、Cline 等任意支持 MCP 的 Agent（共暴露 18 个工具）。
   - **命令行工具 (`cli.mjs` / `ad-creative-collector`)**：支持诊断、开页、扩展关键词采集、单次搜索、导出 CSV、生成日报与拉起面板。
   - **独立本地 Web 控制台 (`web-server.mjs`)**：内置本地 React 18 运行时，零外网 CDN 请求、100% 离线毫秒级秒开（`http://127.0.0.1:9380`）。

2. **双平台素材采集与黄金前 3 秒钩子并发判定**
   - **tiktok (`tiktok`)**：搜索列表提取、无水印原片直链下载、9:16 竖屏硬规则校验。
   - **广大大 (`socialpeta` / 别名 `guangdada`)**：拦截并改写 `/napi/v1/creative/list` 请求与响应，默认强制筛选 **近 `<= 30` 天内素材**、**视频时长 `< 60s`**、**`9:16` 竖屏格式**，并在 MP4 下载后通过纯 JS ISO-BMFF 二进制盒子探针（含 `tkhd` 旋转矩阵）复核真实像素宽高与时长，不达标自动剔除。
   - **黄金前 3 秒双钩子抽帧 + 并发流水线**：默认并行抽取 **`0.8s`（开场钩子）+ `~2.4s`（前 3 秒钩子推进）+ 中段核心玩法 + 尾段转化(CTA)** 4 帧并携带时间轴喂给视觉大模型，同时采用默认 3 路并发「下载 → 探针 → 并行抽帧 → 视觉打分」流水线大幅提速。

3. **开箱即用、独立模型网关桥接与稳定性加固**
   - **内置免安装 `ffmpeg`（`@ffmpeg-installer/ffmpeg`）**：`npm install` / `npx` / DSH 安装时自动随包下好对应系统的预编译 `ffmpeg` 二进制，无需手动安装即可直接开启视觉大模型抽帧打分与画面哈希去重。
   - **跨平台浏览器自动回退与 Node 20+ 兼容**：兼容 **Node.js `>= 20.0.0`**；支持 Windows、macOS、Linux，未安装 Edge 时自动回退至本机 Google Chrome / Chromium（或通过 `TIKTOK_BROWSER_EXECUTABLE` 指定）。
   - 脱离 DSH 宿主时自动解析 `~/.dsh/profiles/desktop/cordis.patch.yml` 与 `~/.dsh/.credentials.yaml` 桥接 OpenAI 兼容模型，同时支持 `config.json` 与环境变量覆盖。
   - 支持系统固定代理（Windows 注册表 / macOS `scutil` / Linux 环境变量）、PAC、TUN 透明代理直连探测及本机 Clash/Mihomo 常见端口回退，不缓存瞬时探测失败。
   - 精准区分真实人机验证/登录挑战与普通作品文案，支持按平台独立挂起（`CAPTCHA_REQUIRED` / `LOGIN_REQUIRED`）并在人工完成后自动恢复。

---

## 快速接入

### 1. DeepSeek Harness (DSH)
在 DSH 插件管理中安装 `dsh-tiktok-browser-local`（或从 GitHub 仓库安装）并启用即可。

### 2. MCP Server（Antigravity / Claude Code / Cursor / WorkBuddy 等）
参考仓库内的 `mcp_config.example.json` 将服务加入 Agent 的 MCP 配置文件：

```json
{
  "mcpServers": {
    "ad-creative-collector": {
      "command": "npx",
      "args": [
        "-y",
        "--package=dsh-tiktok-browser-local",
        "ad-creative-collector-mcp"
      ]
    }
  }
}
```

若使用本地克隆目录运行，也可直接指定 `node /path/to/mcp-server.mjs`。

### 3. CLI 常用命令

```bash
# 环境与代理自检 / 查看已支持平台
npx ad-creative-collector diagnostics
npx ad-creative-collector platforms

# 打开专用浏览器（首次登录广大大国际版或解除验证码）
npx ad-creative-collector open --platform socialpeta
npx ad-creative-collector resume

# 按种子词在广大大国际版采集 <=30天、<60s 的 9:16 竖屏广告视频
npx ad-creative-collector run --platform socialpeta --seeds "AR game,face filter game" --targetCount 6 --targetVideos 10 --maxAdDays 30 --maxDurationSec 60

# 启动独立 Web 可视化控制台（http://127.0.0.1:9380）
npx ad-creative-collector ui --open
```

### 4. 可选环境变量
- `TIKTOK_BROWSER_HOME`：自定义运行态目录（默认 `~/.dsh/tiktok-browser`，存放 `config.json`、专用浏览器 Profile、素材库与状态文件）。
- `TIKTOK_BROWSER_EXECUTABLE`：手动指定浏览器可执行文件路径（默认自动探测 Edge，未安装时自动回退 Google Chrome / Chromium）。
- `TIKTOK_PROXY_SERVER`：手动指定 HTTP 代理地址（如 `http://127.0.0.1:7897`）。
- `TIKTOK_MODEL_BASE_URL` / `TIKTOK_MODEL_API_KEY` / `TIKTOK_TEXT_MODEL` / `TIKTOK_VISION_MODEL`：脱离 DSH 运行时的独立 OpenAI 兼容模型覆盖项。

---

## 更新日志

### v0.3.2
- **界面精简与平台收敛**：采集平台选项精简为 `tiktok` 与 `广大大`；移除设置面板中的「素材库」板块；彻底移除未使用的第三方预留平台代码与配置。
- **黄金前 3 秒钩子抽帧 + 并发采集流水线**：
  - 抽帧默认升级为 4 帧广告节奏采样（`0.8s` 开场钩子 + `~2.4s` 前 3 秒钩子推进 + `48%` 中段核心展示 + `82%` 尾段转化 CTA），使用异步多进程并行抽帧（`extractFramesAsync`）并在视觉模型提示词中注入精确帧时间轴。
  - 采集管线（`collect/pipeline.mjs`）升级为默认 3 路并发下载/抽帧/视觉打分流水线（在目标数量模式下智能控流不超采）。
- **独立 Web 控制台本地化秒开**：内置 `vendor/react.production.min.js` 与 `vendor/react-dom.production.min.js`，移除外网 `esm.sh` 依赖，支持 100% 离线毫秒级打开。

### v0.3.1
- **内置免安装 `ffmpeg`**：新增 `@ffmpeg-installer/ffmpeg` 依赖并在 `collect/frames.mjs` 优先解析内置二进制（兼顾 `ffmpeg-static`、DSH profile 目录及 POSIX 可执行权限修复），纯净新电脑无需额外部署 `ffmpeg` 即可直接执行视觉模型抽帧打分与去重。
- **跨平台浏览器自动回退与 Node 20+ 兼容**：
  - Node.js 最低版本要求放宽至 `>= 20.0.0`（兼容 Node 20 / 22 / 24）。
  - 浏览器探测与进程管理扩展支持 **Windows / macOS / Linux**，在未安装 Microsoft Edge 的设备上自动回退使用系统已安装的 **Google Chrome / Chromium**（支持 `TIKTOK_BROWSER_EXECUTABLE` 覆盖）；同步新增 macOS `scutil --proxy` 与 Linux 环境变量系统代理探测。

### v0.3.0
- **跨 Agent 支持**：新增零依赖 MCP Stdio 服务器（`mcp-server.mjs`）、全功能 CLI（`cli.mjs`）、独立本地 Web 控制台（`web-server.mjs`）以及独立 DSH 模型配置桥接器（`services/standalone-dsh-models.mjs`）。
- **多平台架构与广大大国际版 (`socialpeta.com`)**：新增平台注册表（`platforms/registry.mjs`）、广大大国际版采集适配器（`platforms/socialpeta.mjs`）及纯 JS MP4 分辨率/旋转矩阵/时长二进制探针（`collect/mp4-probe.mjs`），支持 `<= 30 天`、`< 60s` 与 `9:16` 竖屏双重硬性过滤。
- **稳定性与防误判修复**：
  - 支持 TUN 直连与本机代理端口自动回退，移除失败探测缓存避免瞬时网络抖动锁死。
  - 修复专用 Edge 并发启动锁与空白标签页复用，退出 CLI/MCP 时使用 `child.unref()` 保持浏览器后台存活。
  - 收紧验证码文本匹配规则，防止含 `verify` 的普通视频标题/文案误触发挂起；支持跨平台独立挂起状态校验与自动清理恢复。
