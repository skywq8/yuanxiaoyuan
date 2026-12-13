# project-config.md — yuan-active 项目取值（Plan Protocol v2.3.0）

- **项目标识**：`yuan-active`
- **技术栈**：Node.js（ES Module `.mjs`，运行环境推荐 Node 22，离线单测兼容 Node 20.18+）+ Chrome/Edge CDP + Python OCR sidecar（`ddddocr`）
- **授权运行依赖**：仅 `qrcode`（`package.json` 未经授权禁止新增依赖）

## Git 规范

- `commit_format`: `feat(scope): 中文结果`
- `commit_types`: `feat|fix|docs|chore|refactor|style|test|perf|ci`
- `subject_forbidden_verbs`: `["完成", "实现", "处理", "优化", "更新", "修改"]`
- `body_rule`: `只写 diff 看不出的：为什么改／放弃了什么／什么条件下会再坏`
- `author_tag`: `none`
- `trailer`: `Agent: Antigravity`
- `branch_policy`: `跨模块重构或改动公共契约时开独立短生命周期分支；未经用户明确授权不执行 git commit/push`
- `auto_commit`: `false`
- `gate`: `none`

## 代码标准

- 中文注释，解释意图、边界条件和历史踩坑原因
- `author`: `none`
- ES Module（`.mjs`），单模块职责单一、行数受控（`src/**/*.mjs` ≤ 650 行）

## 离线验证命令

```powershell
# 语法检查
node --check yxy-server.mjs
# 离线单元测试
node --test tests/paths-and-storage.test.mjs tests/clock-and-sign.test.mjs tests/grab-and-conflict.test.mjs tests/routes-contract.test.mjs
# 代码形态守卫
node tools/code_shape/check.mjs
```

## 禁改 / 敏感路径清单

- `yxy-account.json`
- `yxy-token.txt`
- `yxy-token.bak`
- `yxy-subtokens.json`
- `yxy-monitor.json`
- `yxy-monitor-state.json`
- `yxy-history.jsonl`
- `yxy-grabstats.jsonl`
- `yxy-msgdetail.json`
- `yxy-fullset.json`
- `yxy-xk-api.json`
- `.chrome-profile/**`
- `bin/**`
- `package.json`
- `package-lock.json`
