# DESIGN.md — yuan-active 设计系统与 UI 边界

> 取自 `yxy-server.mjs`（v25 HiJOY editorial 黑场 + v32 botanical 暗夜温室主题），固化 Design Tokens 与 Phase 2 改造边界。

## 1. 色彩 Token

### HiJOY 黑场主题（默认 `data-theme="dark"`）

| Token | 值 | 用途 |
|---|---|---|
| `--bg` | `#000` | 页面主背景 |
| `--paper` | `#f5f2ec` | 纸白主强调色 / 主按钮底色 |
| `--ink` | `#f5f2ec` | 主文本 |
| `--surface` / `--surface-2` / `--surface-3` | `#0b0b0a` / `#111110` / `#161614` | 卡片层级底色 |
| `--sub` / `--faint` | `rgba(245,242,236,.52)` / `rgba(245,242,236,.32)` | 次级 / 弱文本 |
| `--line` / `--line-strong` | `rgba(245,242,236,.14)` / `rgba(245,242,236,.42)` | 细描边 / 强化描边 |
| `--ok` / `--warn` / `--err` / `--acc` | `#a7d9b6` / `#efd09a` / `#ff8264` / `#f5f2ec` | 状态语义色 |

### 暗夜温室主题（`data-theme="botanical"`）

| Token | 值 | 用途 |
|---|---|---|
| `--bg` | `#0d0805` | 暖黑温室底色 |
| `--paper` / `--ink` | `#e9dcbe` / `#efe3cf` | 象牙纸白 |
| `--surface` / `--surface-2` / `--surface-3` | `#161006` / `#1c1308` / `#231a0e` | 卡片层级 |
| `--sub` / `--faint` | `rgba(233,220,190,.55)` / `rgba(233,220,190,.34)` | 次级 / 弱文本 |
| `--line` / `--line-strong` | `rgba(212,165,90,.20)` / `rgba(212,165,90,.5)` | 鎏金描边 |
| `--ok` / `--warn` / `--err` / `--acc` | `#9db878` / `#d9a441` / `#c76b62` / `#d4a53a` | 状态语义色 |

> Phase 2 起严禁在组件内硬编码浅色背景或对比度失效色值（须清除 `#fffbfb` 残留与 `#smsBar` 白字白底）。

## 2. 字体与回退策略

- 展示衬线：`--serif` — 本地字体优先，回退 `Georgia, "Songti SC", "SimSun", serif`
- 正文无衬线：`--body` — 系统回退 `ui-sans-serif, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`
- **禁止**在工作台主页面通过外网 `@import` 加载 Google Fonts 阻塞首屏（校园网/离线环境必须秒开）。

## 3. 布局与动效边界（Phase 2 已落地）

- **一屏锁定工作台（默认）**：左栏活动时刻表（`#actList` 局部滚动 + 分组可折叠）+ 右栏 `sticky` 固定报名计划面板。
- **可开关重动效（默认关闭）**：`.cine` 开场电影与 `.modwall` 模块墙**已完整保留**，默认关闭（`showCine: false` / `showModwall: false`），支持左侧栏一键开关并持久化至 `/api/config`。
- **对比度与排版修复**：已移除 Google Fonts 外网 `@import`；已清除 `#fffbfb` 硬编码浅底与 `#smsBar` 白字浅底；`.act-card` 已改为 `overflow: visible` 避免裁切 `.conflict-tip`；`<h3>` 窄屏自动换行。
- **进阶模式与诊断**：专业参数默认收在 `advancedMode: false` 下；本机回环支持 `GET /api/diagnostic/export` 导出脱敏诊断包。
- **无障碍与性能**：所有动效尊重 `prefers-reduced-motion`；工作台主界面严禁引入 Three.js WebGL 或外链大视频背景。
- **宣传落地页分层**：`Card Tunnel` / `spindle` / `mainframe` 等重动效精华沉淀至独立 `site/` 下载落地页（Phase 3），不拖累抢报主界面。
