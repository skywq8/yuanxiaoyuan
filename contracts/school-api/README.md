# 学校接口脱敏契约样本（`contracts/school-api/`）

本目录沉淀面向天津大学软件学院「智慧元小元」平台的**纯脱敏接口样例与测试向量**，供离线单测（`node:test`）与后续模块重构核对使用。

## 样本清单

| 文件 | 对应学校接口 | 用途 |
|---|---|---|
| `list-activity.json` | `POST /dr/api/rjyHd/listActivity` | 活动列表样例，覆盖正常可报、即将开报、已满、已报名与时间冲突 5 类虚拟活动 |
| `signup-replies.json` | `GET /dr/api/rjyHdCyr/signUp/{sign}` | 报名响应测试向量，覆盖 `success`、`notOpen`、`isFull`、`alreadyReg`、`fatal`、`transient` |
| `score-detail.json` | `POST /dr/api/rjySjcj/detail` & `/rjySjcj/listScoreSituation` | 二课学分详情与加减分样例（类目中文映射 `sxcz/sjxx/sswh` 待 Phase 2 实机核实） |
| `routes-baseline.json` | `src/server/{routes,routes-campus,phone}.mjs` | Phase 1 冻结的 65 个原版 HTTP 路由静态基线，避免 `routes-contract.test.mjs` 依赖 `git show HEAD` |

## 脱敏与更新纪律

- **严禁包含**任何真实学号、姓名、班级、token、cookie、手机号或真实线上抓包敏感头。
- 所有字段结构以 `yxy-server.mjs` 及 `src/` 实际消费字段为准；若学校接口变更，须先在独立契约/测试任务中更新样本并补充单测。
- 离线单测只读本目录样本，严禁联网请求学校服务器。
