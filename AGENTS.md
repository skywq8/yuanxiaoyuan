# AGENTS.md — yuan-active 项目规范

> 面向天津大学软件学院「智慧元小元」平台的校园活动自动化助手（Node.js ESM + Chrome/Edge CDP + Python OCR sidecar）。

## 目录分层

| 目录 / 文件 | 职责 | 约束 |
|---|---|---|
| `src/core/` | 基础设施：`paths.mjs`（数据目录/迁移）、`security.mjs`（XSS 净化/DPAPI）、`clock.mjs`（签名/NTP 秒跳变沿校准）、`storage.mjs`（日志/历史/配置/token） | **禁止反向 import** `src/school`、`src/engine`、`src/integrations`、`src/browser`、`src/server` |
| `src/school/` | 学校接口与多账号：`api.mjs`、`accounts.mjs` | 通过注入获取 token / fetchImpl，便于离线单测 |
| `src/engine/` | 核心引擎：`conflict.mjs`（冲突检测）、`grab.mjs`（抢报/回流）、`monitor.mjs`（监控循环） | 必须保留抢报加固边界 |
| `src/integrations/` | 外部集成：`push.mjs`（企微/钉钉/飞书 webhook + 一码通）、`feishu-bot.mjs`（长连接机器人）、`ocr.mjs`（OCR 侧车客户端） | webhook/OCR 超时降级，不阻塞主流程 |
| `src/browser/` | 浏览器自动化：`cdp.mjs`（Edge/Chrome 探测、CDP、登录互斥锁）、`idaas-urp.mjs`（统一认证/教务/选课） | 单实例浏览器端口，登录流程串行互斥 |
| `src/server/` | 服务层：`phone.mjs`（会话/CSRF/手机配对受限白名单）、`routes.mjs`（HTTP 路由表） | 仅监听 `127.0.0.1`，高危接口禁止暴露远程会话 |
| `yxy-server.mjs` | 薄装配入口（Phase 1 暂留内联桌面/手机 HTML，Phase 2 抽离至 `public/`） | 单实例回环启动、运行锁崩溃恢复 |
| `yxy-grab.mjs` / `yxy-monitor.mjs` / `yxy-setup.mjs` / `yxy-watchdog.mjs` | 备用 CLI 与看门狗 | 统一复用 `src/core/paths.mjs` 等公共模块 |
| `contracts/school-api/` | 脱敏学校接口契约样本 | 绝不含真实学号、姓名、token |
| `tests/` | 纯离线 `node:test` 单元测试 | 禁止联网、禁止读取真实凭据 |
| `tools/code_shape/` | 代码形态守卫（行数/分层依赖/无 `.bak-*`/依赖白名单） | `node tools/code_shape/check.mjs` |
| `docs/archive/` | 历史方案与审计报告归档 | 只读留档 |

## 安全与凭据红线

- **严禁读取、打印、拷贝或提交**以下运行时/凭据文件：
  `yxy-account.json`、`yxy-token.txt`、`yxy-token.bak`、`yxy-subtokens.json`、`yxy-monitor.json`、`yxy-monitor-state.json`、`yxy-history.jsonl`、`yxy-grabstats.jsonl`、`yxy-msgdetail.json`、`yxy-fullset.json`、`yxy-xk-api.json`、`.chrome-profile/`。
- HTTP 服务必须仅绑定 `127.0.0.1` 回环；手机远程访问必须经配对码 + 受限白名单。
- 所有来自学校接口的文本展示前须经 `stripTags` / `sanitizeNoticeHtml` 净化。
- 未经用户明确授权，禁止 `git commit` / `git push` / `reset --hard` / `clean -xdf`。

## 抢报加固红线（禁止退化）

1. `grabOnce` **必须携带 token 头**（绝不传 `auth: false`）并保持 `1500ms` 超时。
2. 登录流程占用互斥锁时，开抢最多等待 `3000ms`；`acctCache` 过期最多等待 `800ms`。
3. 开抢前推送通知异步发出，**绝不 `await` 阻塞抢报风暴**。
4. `notOpen` 软状态绝不当成终态 `fatal`；`backflowIvSec` 秒级探测最小钳制 `5s`。
5. 时钟校准采用 NTP `-rtt/2` + 秒跳变沿中位数；非首次校准偏差 `> 150ms` 拒信沿用现值。

## 离线验证命令

```powershell
node --test tests/paths-and-storage.test.mjs tests/clock-and-sign.test.mjs tests/grab-and-conflict.test.mjs tests/routes-contract.test.mjs
node tools/code_shape/check.mjs
node --check yxy-server.mjs
```

## 三阶段演进边界

- **Phase 1**：仓库清理、治理骨架、脱敏契约与核心单测冻结、`yxy-server.mjs` 后端模块化、独立数据目录兼容迁移、CLI 公共层复用。
- **Phase 2**：前端抽离 `public/`、一屏锁定工作台与 5 处 UI 痛点治理、二课学分缺口联动卡片（核实 `sxcz/sjxx/sswh` 映射）、进阶模式折叠、脱敏诊断包、文档同步。
- **Phase 3**：内置绿色 Node 22、PyInstaller 独立 `ocr-sidecar`、Inno Setup 中文安装版 + 便携版 + 增量更新 + `manifest.json` 校验体系、`site/` 独立下载落地页。

## Google 云盘研究镜像（面向 Gemini）

每次改动本仓库代码或文档后，执行一次白名单干净镜像同步（自动更新 `I:\我的云端硬盘\yuan-active` 并刷新 `_GEMINI_CONTEXT_DOCS.md` 与 `_GEMINI_CONTEXT_SRC.md`，绝不上传任何凭据或 `.chrome-profile/`）：

```powershell
node tools/sync-gdrive.mjs
# 实时监听模式（防抖 1.5s 自动同步）
node tools/sync-gdrive.mjs --watch
```
