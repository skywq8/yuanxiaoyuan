# 元小 YuanXiaoYuan · 校园活动报名自动化助手

> 面向天津大学软件学院「智慧元小元」平台的校园活动报名工具：Web 控制台 + 定时抢报引擎 + 实时监控 + 群机器人推送，全自动登录（本地 OCR 识别验证码），全程本地运行，凭据 DPAPI 加密落盘。

## 功能一览

| 模块 | 说明 |
|---|---|
| **活动抢报引擎** | 报名开放瞬间自动高频提交，支持多活动并行、关键词匹配、冲突检测（时段重叠提前拦住）、服务器时钟校准（按校方时间开抢）、断网退避续抢、fail-full 后自动捡漏 |
| **Web 工作台** | `start-console.bat` 一键启动，浏览器自动打开控制台：活动时刻表（分组倒计时）、报名计划面板、开报日历、搜索筛选、成绩单、日志 |
| **实时监控** | 轮询新活动并推送预警、报名开始前倒计时提醒（默认 10 分钟 / 1 分钟）、命中关键词自动抢报 |
| **群机器人互通** | 企业微信 / 钉钉（加签）/ 飞书 webhook，新活动预警、倒计时提醒、抢报结果实时进群 |
| **全自动登录** | 本地 OCR 服务识别验证码，无需人工输入；token 自动续期，重启不丢 |
| **手机遥控** | 配对后手机浏览器查看时刻表与抢报进度，风格与桌面一致 |
| **开机常驻** | `yxy-setup.mjs autostart` 注册开机自启，watchdog 守护进程保活 |

## 快速开始

```bash
# 双击启动控制台（浏览器自动打开 http://localhost:8899）
start-console.bat
```

1. 打开「设置 → 登录与账号」，填写学号密码（保存到本机，DPAPI 加密），点「一键重新登录」。
2. 首次使用需阅读并同意《用户协议》《隐私政策》（条款门）。
3. 群推送（可选）：「设置 → 群机器人推送」填入 webhook 即可。

## 命令行用法（备用）

```bash
node yxy-grab.mjs list              # 查看近期活动与报名开始时间
node yxy-grab.mjs grab 关键词        # 开抢前挂机等待，报名一开自动抢
node yxy-grab.mjs grab A B          # 多活动并行抢，先成功先停
node yxy-grab.mjs grab A --dry      # 演练模式，只打印不发请求

node yxy-monitor.mjs test           # 验证群机器人通道
node yxy-monitor.mjs                # 常驻监控（--interval 15 自定义轮询）

node yxy-setup.mjs autostart        # 开机自启监控（unstart 取消）
```

抢报引擎选项：`--interval` 重试间隔毫秒（默认 200，勿低于 150）、`--duration` 持续时长秒（默认 180）、`--burst` 首轮并发（默认 3）、`--at` 手动指定开抢时间。

## 项目结构

```
yuan-active/
├── yxy-server.mjs          # 控制台薄装配入口（≤250 行，仅绑定 127.0.0.1 回环）
├── public/                 # Phase 2 独立静态前端（index.html / phone.html / credit-gap.js）
├── site/                   # Phase 3 精简下载落地页（site/index.html，读取同目录 manifest.json）
├── installer/              # Phase 3 Inno Setup 中文安装脚本（yuanxiaoyuan.iss）
├── src/
│   ├── core/               # 基础设施（paths / security / clock / storage / updater）
│   ├── school/             # 学校接口与多账号（api / accounts）
│   ├── engine/             # 核心引擎（conflict / grab / monitor）
│   ├── integrations/       # 外部集成（push / feishu-bot / ocr）
│   ├── browser/            # 浏览器自动化（cdp / idaas-urp）
│   └── server/             # HTTP 服务层（phone / routes / routes-campus / diagnostic）
├── contracts/school-api/   # 脱敏学校接口契约与 65 路由静态基线
├── tests/                  # 纯离线 node:test 单元测试（8 套）
├── tools/                  # code_shape 形态守卫、build-release / build-manifest / 云盘同步脚本
├── docs/RELEASE-GUIDE.md   # Phase 3 打包与分发发布指引
├── docs/archive/           # 历史方案 HTML 归档（只读）
├── yxy-grab.mjs            # 命令行抢报工具（list / grab / set-token）
├── yxy-monitor.mjs         # 实时监控 + 群机器人推送
├── yxy-setup.mjs           # 开机自启配置
├── yxy-watchdog.mjs        # 进程守护
├── ocr.py / ocr-server.py  # 本地验证码 OCR 服务（Python）
├── start-console.bat       # 一键启动控制台
└── 使用说明.md              # 详细使用文档（含各版本演进记录）
```

## Phase 2 体验与治理升级

- **一屏锁定工作台**：默认直达工作台，左栏活动时刻表支持局部滚动与分组折叠，右栏报名计划 `sticky` 固定。
- **重动效可开关（默认关闭）**：滚动电影开场（`.cine`）与模块导航墙（`.modwall`）完整保留，默认关闭，可在左侧栏一键开启并持久化。
- **本地/系统字体回退**：移除外网 Google Fonts `@import`，离线/校园网秒开；同步修复 `#fffbfb` 停机卡、`#smsBar` 对比度与 `.conflict-tip` 裁切问题。
- **进阶模式折叠**：多账号池、开门散弹、抢跑提前量、回流加密等专业参数默认收拢在「设置 → 进阶模式」下，一键展开。
- **按学期自填二课学分缺口**：在「成绩单」自行填写目标分数后，活动卡片自动标注「缺 X 分 / 补分」并支持「补分推荐」筛选。
- **脱敏诊断包导出**：仅限本机回环访问 `GET /api/diagnostic/export`，自动剥离账号、密码、token、webhook 与敏感日志。

## Phase 3 产品化打包与分发

- **零本机绝对路径**：`yxy-watchdog.mjs`、`src/integrations/ocr.mjs`、`start-console.bat`、`yxy-launcher.bat` 统一改为「环境变量 → 内置相对路径 → 系统 PATH」探测，换机器不再报路径错。
- **SHA-256 校验更新引擎**：`src/core/updater.mjs` 先全量预校验（路径穿越 + 摘要 + 字节数）再原子写入，任一文件校验失败即中止，绝不覆盖本地文件；`manifest.json` 由 `tools/build-manifest.mjs` 生成。
- **打包编排**：`tools/build-release.mjs` 按严格白名单收集运行文件到 `dist/portable/`（凭据、日志、`.chrome-profile` 一律拒绝），支持 `--dry` 演练与 `portable.zip` 自动压缩。
- **中文安装版**：`installer/yuanxiaoyuan.iss`（Inno Setup 6）免管理员安装到 `%LOCALAPPDATA%\YuanXiaoYuan`，升级/卸载保留 `data` 用户数据目录。
- **精简下载落地页**：`site/index.html` 深色纸白风格，零外链字体与重 WebGL，动态读取同目录 `manifest.json` 展示版本、大小与 SHA-256 并支持一键复制。
- 完整构建与发布步骤见 [docs/RELEASE-GUIDE.md](./docs/RELEASE-GUIDE.md)。

## 运行时数据（不入库）

以下文件由程序运行时生成，含凭据与个人数据，已在 `.gitignore` 中排除，**严禁提交**：

- `yxy-account.json` — 登录账号（密码 DPAPI 加密）
- `yxy-token.txt` / `yxy-subtokens.json` / `yxy-fullset.json` — 登录态 token
- `yxy-monitor.json` — 监控配置（含群机器人 webhook）
- `yxy-history.jsonl` / `yxy-grabstats.jsonl` / `yxy-msgdetail.json` / `yxy-monitor-state.json` — 运行历史
- `.chrome-profile/` — 自动化浏览器配置（含站点会话）

## 技术原理

学校「智慧元小元」的活动报名本质是一次带签名的 HTTP 请求，工具在报名开放瞬间按校准后的服务器时钟高频提交（先到先得）。签名算法与接口细节见[《使用说明.md》](./使用说明.md)。

## 手动取 token（最后备用）

1. 浏览器登录 https://xg.tjise.edu.cn/stu/#/
2. F12 控制台执行 `localStorage.getItem('xgUniToken')` 并复制
3. `node yxy-grab.mjs set-token <token>`

## 相关文档

- [使用说明.md](./使用说明.md) — 完整使用文档与版本演进（v2 → v25）
- [docs/RELEASE-GUIDE.md](./docs/RELEASE-GUIDE.md) — Phase 3 打包、manifest.json 校验与公开分发仓发布指引
- [子账号抢报链路审计报告.html](./子账号抢报链路审计报告.html)
- [签到模块设计方案.html](./签到模块设计方案.html)
- [教育平台 v3 批改与 yudao 融合评审报告.html](./教育平台v3批改与yudao融合评审报告.html)
- [教育平台三端融合方案 v3.1（元小用户端）.html](./教育平台三端融合方案v3.1-元小用户端.html) — 规划中的教育平台融合路线：元小作为学生端宿主与统一认证网关

## 注意事项与声明

- token 有效期有限，过期后在控制台点「一键重新登录」即可（全自动）
- 请保持合理请求频率（默认 200ms 间隔），避免给学校服务器添堵或触发风控
- 报名成功后建议去 App/网页二次确认，部分活动有后续审核环节
- **本项目仅供个人学习研究使用，请自行评估学校相关规定，使用者对自身行为负责**
