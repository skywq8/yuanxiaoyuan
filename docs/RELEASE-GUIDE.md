# 发布指引 · Phase 3 打包与分发

面向维护者的操作手册：如何把本仓库打成安装版 / 便携版 / OCR 组件 / 全量整合包，生成带 SHA-256 的 `manifest.json`，并发布到独立公开分发仓与下载落地页。

> 分发架构为 **2A**：主源码仓保持私有；另建一个**只放产物**的公开分发仓（Releases 挂安装包，`manifest.json` 与 `site/` 走 Pages）。本文所有仓库地址均来自环境变量，不硬编码任何私有仓 URL。

---

## 1. 产物清单

| 产物 | 来源 | 说明 |
|---|---|---|
| `setup.exe` | `installer/yuanxiaoyuan.iss` + Inno Setup 6 编译 | 中文安装版，免管理员安装到 `%LOCALAPPDATA%\YuanXiaoYuan` |
| `portable.zip` | `node tools/build-release.mjs` → 压缩 `dist/portable/` | 便携绿色版，解压即用，数据与程序同目录 |
| `ocr-sidecar.zip` | PyInstaller 打包 `ocr-server.py` | OCR 离线组件，未安装时自动降级 |
| `full-bundle.zip` | 上述三者合并 | 无网络环境 / 拷贝给同学用 |
| `manifest.json` | `node tools/build-manifest.mjs` | 版本号 + 每个产物的 SHA-256 与字节数 |
| `site/` | 仓库内静态页 | 下载落地页，运行时读取同目录 `manifest.json` |

---

## 2. 本机准备

| 依赖 | 用途 | 检查命令 |
|---|---|---|
| Node.js ≥ 22 | 运行构建脚本与程序本体 | `node -v` |
| Python 3.12 + PyInstaller | 构建 OCR 独立组件 | `pyinstaller --version` |
| Inno Setup 6 | 编译 `setup.exe` | `iscc /?` |
| 可选：绿色 Node 22 | 打进安装包，免系统 Node | 设置 `YXY_PORTABLE_NODE` 指向 `node.exe` |

Inno Setup 6 需另行安装（本机当前未装 `iscc`），下载地址：<https://jrsoftware.org/isdl.php>。安装后 `iscc.exe` 通常在 `C:\Program Files (x86)\Inno Setup 6\`，若不在 PATH，编译时用全路径或设置 `YXY_ISCC`。

---

## 3. 构建流程

### 3.1 演练（不落盘，可随时跑）

```powershell
node tools/build-release.mjs --dry
```

输出待复制的文件清单与工具链探测结果（Node / PyInstaller / Inno Setup 是否就绪），不写任何文件，适合在 CI 或提交前做冒烟检查。

### 3.2 收集运行文件到 `dist/portable/`

```powershell
node tools/build-release.mjs
```

脚本按**严格白名单**复制：

- 根目录：`package.json`、`ocr.py`、`ocr-server.py`、`start-console.bat`、`start-monitor.bat`、`yxy-launcher.bat`、`yxy-server-bg.bat`、所有 `yxy-*.mjs`
- 目录：`src/`、`public/`、`assets/`、`icons/`
- 纵深防御：即使白名单写错，`yxy-account.json` / `yxy-token*` / `yxy-monitor*.json` / `*.log` / `*.jsonl` / `*.bak-*` / `.env*` / `.chrome-profile/` 也一律拒绝

同时写入 `.portable` 标记文件，让 `src/core/paths.mjs` 把数据目录解析为 `<程序目录>/data`。

### 3.3 构建 OCR 独立组件（可选）

```powershell
pyinstaller --onefile --name ocr-server ocr-server.py
Compress-Archive -Path dist\ocr-server.exe -DestinationPath dist\ocr-sidecar.zip -Force
```

程序启动时按 `YXY_OCR_EXE` → `<程序目录>/ocr-sidecar/ocr-server.exe` → 系统 `python` 顺序探测，缺组件时自动降级为无验证码识别，不影响监控与抢报。

### 3.4 编译中文安装版

```powershell
iscc /DMyAppVersion=1.0.0 installer\yuanxiaoyuan.iss
```

产物为 `dist/yuanxiaoyuan-setup-1.0.0.exe`。安装脚本遵循 **4A** 约定：

- `AppName=元小元活动助手`
- `DefaultDirName={localappdata}\YuanXiaoYuan`（与 `src/core/paths.mjs` 的 `DATA_APP_NAME` 一致）
- `PrivilegesRequired=lowest`：免管理员，装到当前用户目录
- 升级/卸载只清理程序目录，**不删除** `%LOCALAPPDATA%\YuanXiaoYuan\data`

### 3.5 生成 `manifest.json`

```powershell
node tools/build-manifest.mjs --version 1.0.0 --dist dist
```

等价于构建脚本末尾的自动步骤。清单结构：

```json
{
  "version": "1.0.0",
  "generatedAt": "2026-12-13T08:00:00.000Z",
  "releaseBaseUrl": "",
  "artifacts": [
    { "name": "setup.exe", "path": "setup.exe", "sha256": "…", "size": 12345678 }
  ]
}
```

- 仅收录 `setup.exe` / `portable.zip` / `ocr-sidecar.zip` / `full-bundle.zip` 四类产物
- `releaseBaseUrl` 只从 `YXY_RELEASE_BASE_URL` 读取，公开分发仓地址变更时无需改代码

校验方式：

```powershell
certutil -hashfile dist\setup.exe SHA256
```

与页面/清单中的值逐位比对，不一致切勿运行。

---

## 4. 更新校验语义

更新引擎位于 `src/core/updater.mjs`（纯 Node，零外部依赖）：

- `compareSemver(a, b)`：按数字段比较版本，忽略 `v` 前缀与 `-pre` 后缀
- `verifyFileDigest(filePath, expectedSha256)`：比对实际文件摘要
- `buildManifest({ version, files, artifacts, releaseBaseUrl })`：生成清单
- `applyUpdateFiles({ stagingDir, targetDir, manifestFiles })`：**先全量预校验、再写入**

`applyUpdateFiles` 的硬语义：先对**所有**待更新文件做路径穿越校验（解析结果必须落在 `targetDir` 内）与 SHA-256 / 字节数校验；任意一个文件失败立即抛错，**不写入任何文件**、不覆盖本地任何内容。全部通过后才写入 `<目标>.updating-<pid>` 临时文件并原子改名，避免半更新状态。

---

## 5. 发布到公开分发仓

1. 在公开分发仓创建 Release，Tag 与 `manifest.json` 的 `version` 保持一致。
2. 上传 `setup.exe`、`portable.zip`、`ocr-sidecar.zip`、`full-bundle.zip`。
3. 将 `manifest.json` 与 `site/` 一起放入 Pages 根目录（`manifest.json` 与 `site/index.html` 同级）。
4. 设置 `YXY_RELEASE_BASE_URL` 为产物可访问的基址，重新生成清单：

```powershell
$env:YXY_RELEASE_BASE_URL = "https://<公开分发仓 Pages 或 Releases 基址>"
node tools/build-manifest.mjs --version 1.0.0 --dist dist
```

落地页 `site/index.html` 打开后会自动 `fetch('./manifest.json')`，渲染版本、大小与 SHA-256，并提供一键复制；清单缺失时页面显示“尚未发布”，不会报错崩页。

---

## 6. 零凭据红线（打包前逐条核对）

- [ ] `dist/portable/` 内无 `yxy-account.json`、`yxy-token*`、`yxy-subtokens.json`、`yxy-monitor*.json`、`yxy-history.jsonl`、`yxy-grabstats.jsonl`、`yxy-msgdetail.json`、`yxy-fullset.json`、`yxy-xk-api.json`
- [ ] 无 `.chrome-profile/`、`data/`、`*.log`、`*.bak-*`、`.env*`
- [ ] 压缩包内无 `contracts/` 以外的学校接口抓包样本（`contracts/` 已脱敏，可不入包）
- [ ] 安装脚本与落地页不含任何私有仓 URL、webhook、token
- [ ] 发布前跑一次：`node tools/build-release.mjs --dry`，确认文件清单里没有凭据类文件

---

## 7. 卸载与数据

- 卸载程序只移除程序目录（`src/`、`public/`、`tools/`、`assets/`、`icons/`、`runtime/`、`ocr-sidecar/`）
- 用户数据保留在 `%LOCALAPPDATA%\YuanXiaoYuan\data`，需彻底清空时手动删除该目录
- 便携版删除整个解压目录即完成卸载

---

## 8. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `iscc` 找不到 | 未安装 Inno Setup 6 | 安装后用全路径或设 `YXY_ISCC` |
| 构建结束提示“dist/ 暂无发布产物” | 只跑了收集步骤，还没编译 setup / 打包 zip | 先完成 3.3–3.4，或手工放入四类产物后重跑 3.5 |
| 安装包里没有内置 Node | 未提供 `YXY_PORTABLE_NODE` 且 `runtime/node/` 为空 | 放入 `node.exe` 或依赖系统 Node（脚本会给出提示） |
| 落地页显示“清单暂不可用” | `manifest.json` 未上传或路径不同级 | 确认清单与 `site/index.html` 同级，或用 HTTP 服务预览 |
| 升级后数据丢失 | 自定义脚本误删 `{app}\data` | 恢复备份；安装器本身不会删除 data |

---

## 9. 与既有治理的关系

- 发布流程不改变 `tools/code_shape/check.mjs` 与 8 套离线单测门禁
- 打包脚本只做白名单复制，不修改源码
- 云盘研究镜像同步（`node tools/sync-gdrive.mjs`）已把 `site/`、`installer/` 纳入白名单，改动会自动留档
