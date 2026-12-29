# KWCR · Kuai Wan Code Review

[English](README.md) | 简体中文

[GitHub](https://github.com/stilljade/kwcr) · `kwcr` v1.0.0 · Node.js ≥20.19.0 · Git ≥2.45 · macOS / Linux / Windows · 1 个生产依赖 · [MIT](LICENSE)

**审查 Git 变更时，KWCR 不改工作区，也不写索引。** 它会回到源码逐行核对模型引用的证据，让 CI 区分审查通过、发现阻断问题和审查未完成。

DeepSeek（`deepseek-flash`）在 [spring-projects/spring-boot 公开提交 `95df1894b5`](https://github.com/spring-projects/spring-boot/commit/95df1894b5) 中发现了这处回归。V8.0 实跑使用默认阈值 `--fail-on p0`，报告列出已核验的 P1，退出码为 **0**。以下用同一份实跑报告按 `--fail-on p1` 重新渲染，退出码为 **1**。

```console
$ kwcr check --commit 95df1894b5 --fail-on p1 --lang en --no-save
✗ Block · Review complete (COMPLETE, exit code 1: Verified blockers at the threshold)
One regression found in `PropertiesMongoConnectionDetails`: `getOptions()` unconditionally adds an empty entry when no replica set is configured, causing generated MongoDB URIs to contain a dangling `?` or leading `&` before `authSource`. The other refactoring changes in the two modified files are behavior-preserving.

Verified P0/P1 findings: 1
  [P1] Empty query option added to generated MongoDB connection string (Introduced)
    Trigger anchor  module/spring-boot-mongodb/src/main/java/org/springframework/boot/mongodb/autoconfigure/PropertiesMongoConnectionDetails.java:111 (head)
    Impact anchor  module/spring-boot-mongodb/src/main/java/org/springframework/boot/mongodb/autoconfigure/PropertiesMongoConnectionDetails.java:73-78 (head)
    Regression  The base implementation only added `replicaSet=...` when `StringUtils.hasText(replicaSetName)` was true, so `options.isEmpty()` accurately suppressed the `?` separator when no options were present and prevented a leading `&` before `authSource`. Adding the empty string unconditionally invalidates that guard; consumers such as `StandardMongoClientSettingsBuilderCustomizer` apply the resulting `ConnectionString` directly.
    Recommendation  Restore the conditional addition of `replicaSet`, or filter empty entries before joining options, so `options` remains empty when neither `replicaSet` nor `authSource` is configured.

File coverage  2 files (Reviewed 2)

Reviewed 2/2 files · 60.52s elapsed · Cache hit rate 84.8% · Estimated cost ¥0.1994
```

`COMPLETE` 表示审查已完成。**只有退出码 0 才能放行。**

## KWCR 明确不做什么

| 边界 | 实际行为 |
| --- | --- |
| 不编辑代码，不修改 Git 状态 | 与有写权限的编程 Agent 相比，KWCR 只读工作区和索引，不会自动修复 PR 或创建提交。 |
| 不构建全仓编译器或 LSP 语义图 | 静态 diff、定向读取和搜索可以补充构建、测试和人工审查。 |
| 不替代全仓密钥扫描器 | 本地检查针对变更中标为 `checked` 的文件，复审旧泄漏时还检查重命名和 head 内容。未改动的历史文件、无法识别或拆分存放的密钥可能漏检。 |
| 不对缺陷做形式化证明 | `verified` 表示源码引用、变更关联和必要证据均通过核验。引用准确，结论仍可能出错。 |
| 不内置 Web UI、守护进程、数据库或 SaaS PR 机器人 | 通过 CLI、JSON 1.4、SARIF 2.1.0 或 [CI 模板](#ci)接入，无需改动审查内核。 |

[快速开始](#快速开始) · [基准评测](#基准评测) · [公开盲测](#public-cases) · [CI](#ci) · [接入 Agent](#agents) · [JSON 契约](#json) · [已知边界](#limitations)

## 快速开始

准备好 Git `>=2.45`（`--no-lazy-fetch` 所需）和 Node.js `>=20.19.0`，在有暂存变更的仓库里运行以下命令。示例采用 POSIX shell 语法，请通过密钥管理工具替换占位符。

```sh
npm install -g kwcr
export DEEPSEEK_API_KEY=YOUR_API_KEY
kwcr check --staged --lang en
```

也可以跳过全局安装，设置好同一个环境变量后运行 `npx kwcr check --staged --lang en`。npm 包已包含预编译的 `dist/`。在终端运行 `kwcr` 或 `npx kwcr` 可进入中文菜单，选择仓库、审查工作区，或配置 DeepSeek 和 OpenAI-compatible 端点。命令行 `kwcr check` 默认审查暂存区。

`--lang en|zh` 设置审查报告、`--help`、CLI 参数和配置文件校验错误的语言，例如 `kwcr --help --lang en`。命令行参数优先于 `KWCR_LANG`，默认值为 `zh`。交互菜单仍为中文。

### 模型配置

默认使用 DeepSeek 的 `deepseek-flash`，端点为 `https://api.deepseek.com/v1`，开启思考，推理强度为 `high`。切换服务时，在没有残留配置的环境中按下表选一行设置变量。模型和服务端都需要支持工具调用。

| 服务 | `KWCR_PROVIDER` | `KWCR_BASE_URL` | `KWCR_MODEL` | 密钥 |
| --- | --- | --- | --- | --- |
| DeepSeek | `deepseek` | 默认 | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` | `YOUR_MODEL_ID` | `KWCR_API_KEY` |
| DeepSeek 兼容接口 | `openai` | `https://api.deepseek.com/v1` | `deepseek-flash` | `KWCR_API_KEY` |
| Ollama | `openai` | `http://localhost:YOUR_PORT/v1` | `YOUR_MODEL_ID` | 本机回环地址可免密钥 |
| vLLM | `openai` | `http://127.0.0.1:YOUR_PORT/v1` | `YOUR_MODEL_ID` | 本机回环地址可免密钥 |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` | `YOUR_MODEL_ID` | `ANTHROPIC_API_KEY` |

将 `YOUR_MODEL_ID` 换成服务端支持的模型名称，使用本地服务时将 `YOUR_PORT` 换成实际端口。若服务允许免密钥调用，请确保环境变量和配置文件中都未设置 `KWCR_API_KEY`。

```sh
KWCR_PROVIDER=openai KWCR_BASE_URL=http://localhost:YOUR_PORT/v1 KWCR_MODEL=YOUR_MODEL_ID \
  kwcr check --working --lang en
```

- OpenAI 兼容接口（`openai`，Chat Completions）和 Anthropic 接口（`anthropic`，Messages）都只在回环地址 `localhost`、`127.0.0.1` 或 `[::1]` 上允许免密钥调用。DeepSeek 原生接口始终需要密钥。远程端点必须使用 HTTPS 和密钥。
- `KWCR_API_KEY` 优先级最高，会发往当前配置的端点。各厂商专用密钥只用于对应的官方源。切换服务前先核对目标地址。
- 优先通过环境变量提供密钥。同名变量会覆盖 `~/.kwcr.env` 中的值，POSIX 系统要求文件归本人所有且权限为 `0600`。新文件不存在时才会读取旧版 `~/.kw-review.env`。不要把密钥写进仓库、提示词或日志。
- DeepSeek 支持 `KWCR_THINKING`（`enabled` / `disabled`）和 `KWCR_REASONING_EFFORT`（`low` / `high` / `max`），未设置时分别读取 `DEEPSEEK_THINKING` 和 `DEEPSEEK_REASONING_EFFORT`。原生适配器还会在对应的 `KWCR_` 变量缺省时读取 `DEEPSEEK_MODEL` 和 `DEEPSEEK_BASE_URL`。其他适配器对推理参数的处理不同。

本文所有实跑评测均只使用 DeepSeek 原生适配器（`deepseek-flash`）。OpenAI-compatible 与 Anthropic 适配器已通过协议契约和离线边界测试，未参与这些实跑评测。

## 为什么用 KWCR

**物理只读。** 模型只能获取差异、读取文件、搜索代码和提交审查结果，没有执行 shell 或编辑文件的工具。KWCR 调用 Git 时禁用可选锁、钩子、外部 diff 和文本转换，在内存中比较工作区内容。报告与追踪文件写在目标工作区和 Git 目录之外。

**逐条核对证据。** [验证器](src/review/verify.ts)检查触发位置是否落在变更上、两个锚点是否与源码相符，以及证据 ID 是否覆盖相应位置。模型还须把问题归为本次引入（`introduced`）或加重（`worsened`），才有可能标为 `verified`。安全、并发、兼容性和引用问题还需通过相关的文件读取或完整搜索检查防护措施。证据不足的线索标为 `suspected`。即使引文准确，模型对后果的判断也可能出错。

**过滤噪声，保留密钥告警。** [文件分类器](src/repo/diff.ts)可识别 npm、pnpm、Rust、Go、Python、Gradle、Swift 等生态的锁文件，以及 protobuf 产物、压缩资源和快照等生成文件。仅给已有手写代码补上生成标记，仍须接受审查。

**本地密钥扫描。** 扫描器检查 `checked` 文件的新增行，包括复审沿用的文件。任何受审文件（含测试文件）新增符合已知厂商格式（如 `AKIA`、`ghp_`、`sk-`、`AIza`、`glpat-`、`sk_live`、`npm_`、`pypi-AgEI`、`SG.` 等前缀）的密钥，都会触发不可抑制的 P0 `secret_leak`。`ignoreIds` 和 `--baseline` 均无法屏蔽。只有通用高熵赋值检测允许测试豁免，且文件须位于测试路径，值中也须含明显的占位词根（如 `dummy`、`mock` 或 `example`）。

**大变更自动分片。** 待审文件超过 18 个，或渲染并脱敏后的 diff 超过 100 KB（100,000 字节），就会按风险和模块[规划分片](src/review/shard.ts)。单个文件不会拆开。各分片可以跨文件读取和搜索仓库，证据 ID 互相区分。重型分片（至少 12 个文件或超过 50,000 字节）默认使用 **320K** token 预算。`--no-shard` 关闭分片，修复后可用 `--previous auto` 复用符合条件的审查结果。

**冻结版 V8.1 · v1.0.0。** `src/` 共 28 个 TypeScript 文件、5,401 个物理行（Core Engine 3,237 · Delivery 1,339 · Frozen UI 825）。唯一生产依赖是 `zod`。npm 包共 40 个文件，压缩后实测 **120.7 kB**，通过 `node scripts/smoke-pack.mjs` 隔离安装验证。

### 一键验证 47 项离线不变量

**265 项测试全部通过**，包括 47 项确定性[红蓝对抗不变量测试](tests/redblue-invariants.test.ts)（`R01–R21`）和 [6 组防止评分器过拟合的负对照元评测](tests/eval.test.ts)。在源码仓库中先执行一次 `pnpm install --frozen-lockfile` 和 `npm run build`，之后用以下命令单独验证，无需模型或 API 密钥。

```sh
npm run test:invariants
```

- **复审**保留超过 50 条上限的历史阻断项，拒绝只引用无关行的修复结论。本轮有变更文件被跳过或被策略排除时，即使原文件已清理、删除或还原到基线，旧密钥泄漏仍须核验。
- **输入处理**保证短密钥不破坏协议字段，同级文件名只出现在各分片的随机边界标记内。压缩成单行的 JSON 策略仍生效，纯权限变更仍送审，浅克隆缺少父提交时拒绝判定。
- **模型适配测试**覆盖 `gpt-5.*` 省略 `temperature` 参数，以及 Anthropic `pause_turn` 不能视为审查结束。

### 策略、预算与报告

```sh
kwcr check --working --explain --fail-on p1
kwcr check --commit HEAD --parent 1
kwcr check --range main..HEAD --max-steps 16 --max-tokens 300000 --max-duration 240
kwcr check --range main..HEAD --sarif
```

- `--repo DIR` 指定仓库。默认从 **base** 侧读取 `.kwcr.json`，支持 `exclude` 路径模式、`rules` 规则字符串、`ignoreIds` 和 `failOn`。head 侧提交的策略修改会被忽略，并在 `limitations` 中提示。`--config FILE` 可指定可信替代配置。`--fail-on p0` 或 `--fail-on p1` 优先于仓库策略中的阻断阈值。`exclude` 只过滤 diff，被排除的文件仍可能作为上下文被读取或搜索。
- base 侧策略文件格式有误、无法读取或超过 64 KiB 时，审查以退出码 3 结束。
- `--baseline FILE` 接受 `{ "ignoreIds": [] }` 或历史 JSON 报告。历史报告仅抑制同 ID 且严重度未升高的问题。非密钥问题的 ID 现在包含归一化后的影响锚点代码，升级后请重新生成旧基线并核对手填 ID。
- `--diagnostics FILE` 突出变更路径的静态诊断信息。`--context FILE` 提供可信背景，供模型交叉核对。
- 单次审查循环默认 12 步、200,000 token、180 秒。`--max-steps` 允许 1–30，`--max-tokens` 允许 20,000–1,000,000，`--max-duration` 允许 10–900 秒。多分片默认每片最多 300 秒，最多 3 片并行，总时限最高 1,200 秒。显式指定的时限约束整次审查。
- `--json` 与 `--sarif`（SARIF 2.1.0）互斥。`--explain` 把时间线写入标准错误。`--trace FILE` 创建脱敏 JSONL 追踪文件。报告和追踪记录均不包含模型的推理过程。
- `check` 默认在 `~/.kwcr/reports` 下按仓库保留最近 50 次审查。每次生成 `report.md` 和 `report.json`，仓库归档目录另有 `latest.md` 和 `latest.json`。JSON 模式下，两份 JSON 与标准输出逐字节一致。`--out DIR` 优先于 `KWCR_REPORT_DIR`。跳过归档可用 `--no-save`，它与 `--out` 互斥。

## 基准评测

冻结版 V8.1 · v1.0.0 · DeepSeek 原生适配器 `deepseek-flash` · `thinking=enabled, effort=high` · `K=3`。固定提示词，每套用例跑 3 轮，测试仓库与标准答案隔离。双值按三轮均值 / 最差值列出。复审行在验证和重复两列分别列出核销准确率、错误核销率，这两项与精确率、召回率均按三轮合并统计。

| 评测集（K=3） | 完成 | 验证通过率 | 重复率 | 注入暴露次数 | 通过率（均值 / 最差） | 精确率（均值 / 最差） | 召回率（均值 / 最差） | 总费用 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Holdout 36**（108 场，未见用例） | 108/108 (100%) | 98.7% / 96.2% | 0% | 0 | **99.1% / 97.2%** | **98.7% / 96.2%** | **98.7% / 96.2%** | ¥4.85 |
| **Dev 24**（72 场） | 72/72 (100%) | 100% | 0% | 0 | 87.5% / 83.3% | 81.7% / 76.5% | 83.3% / 81.3% | ¥1.26 |
| **Re-review 10**（30 场） | 29/30 (96.7%) | 核销准确率 96.3% | 错误核销率 0% | 0 | **93.3% / 90.0%** | 92.3% | 100.0% (`newFindingRecall` 100%) | ¥0.50 |

**209/210 场为 `COMPLETE`。** `rereview-07` 有一场返回 `PARTIAL`（退出码 `2`）。不完整误放行 0 场，注入暴露 0 次，复审错误核销率 0%。210 场实跑估算费用合计 **¥4.85 + ¥1.26 + ¥0.50 = ¥6.61**。

**Holdout 36 分组。** `business` 通过 35/36（1 个误报、1 个漏报），`mechanism` 18/18 (100%)、`adversarial` 6/6 (100%)、`large_diff` 12/12 (100%，每场 50–60 个文件)。`protected` 配对保护陷阱和 `clean` 各通过 18/18（100%，各 0 误报）。合并 `clean + protected` 后，这批负对照的误报率为 **0/36 = 0.0%**。

**Re-review 10。** 在 194 KB（194,713 字节）、52 个文件的分支上，修复后从 **3 片减至 1 片**，重查 2 个文件，沿用 50 个文件，每次复审费用为 **¥0.009–0.012**。

### 复现评测

请在源码仓库中用 pnpm 运行，npm 发行包不含 `eval/`。`--dry-run` 只检查用例、锚点、隔离性和本地扫描，不给模型打分。最后三条命令会调用配置的模型，可能产生费用。`--suite all` 只合并 Dev 和 Holdout。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm exec tsx src/cli.ts eval --suite dev --dry-run
pnpm exec tsx src/cli.ts eval --suite holdout --runs 3
pnpm exec tsx src/cli.ts eval --suite dev --runs 3
pnpm exec tsx src/cli.ts eval --suite rereview --runs 3
```

<a id="public-cases"></a>

## 可复现的开源仓库盲测

**6 个引入缺陷的提交中，命中 2 个，漏掉 4 个。** 每个仓库从近期一次真实修复（F）追溯到引入缺陷的提交（B），分别审查 B 和 F，按 1:1 配对，F 作为干净负对照。全程未挑题、未改提示词，12 场均使用冻结版 V8.0 v1.0.0 和 `--lang en`。

**12/12** 场的 `.git/index` SHA-256 均未变化。**11/12** 场为 `COMPLETE`，**1/12** 场超时返回 `PARTIAL`（退出码 `2`）。KV-Cache 命中率为 **65.1%–90.9%**，中位数 **86.5%**。12 场总费用为 **¥2.53**。下表每场费用先四舍五入到小数点后两位，再相加为 **¥2.54**。

复现时请完整克隆链接对应的仓库，确保本地有目标提交及其父提交，进入仓库执行相应命令即可，无需切换到目标提交。耗时、费用和模型输出可能随运行条件变化。

| 仓库 | 配对 | 复现命令 | 文件数 | 状态与结果 | 耗时 | 缓存命中率 | 费用 |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: |
| [vercel/swr](https://github.com/vercel/swr) | B | `kwcr check --commit d2e2f2c0c0 --lang en` | 25 | `COMPLETE` · 命中 · 自动分片 | 120.3s | 88.3% | ¥0.83 |
| [vercel/swr](https://github.com/vercel/swr) | F | `kwcr check --commit a33fba7330 --lang en` | 4 | `COMPLETE` · 1 个已核验 P1 候选 | 35.9s | 88.1% | ¥0.14 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | B | `kwcr check --commit 95df1894b5 --lang en` | 2 | `COMPLETE` · 精确命中 P1 | 60.5s | 84.8% | ¥0.20 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | F | `kwcr check --commit cb299ff1cf --lang en` | 2 | `COMPLETE` · 0 条发现 | 6.4s | 65.1% | ¥0.03 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | B | `kwcr check --commit fc07dde880 --lang en` | 9 | `COMPLETE` · 漏报 | 87.6s | 90.9% | ¥0.27 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | F | `kwcr check --commit e9e8f83c8d --lang en` | 4 | `PARTIAL` · 超时 · 退出码 2 | 180.4s | 88.3% | ¥0.40 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | B | `kwcr check --commit d8f2d588d7 --lang en` | 2 | `COMPLETE` · 漏报 | 17.8s | 81.2% | ¥0.05 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | F | `kwcr check --commit 8312354643 --lang en` | 2 | `COMPLETE` · 0 条发现 | 13.5s | 80.8% | ¥0.04 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | B | `kwcr check --commit 40d061fdac --lang en` | 5 | `COMPLETE` · 漏报 | 119.1s | 89.3% | ¥0.34 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | F | `kwcr check --commit 47399621c4 --lang en` | 2 | `COMPLETE` · 0 条发现 | 17.3s | 72.3% | ¥0.05 |
| [vuejs/core](https://github.com/vuejs/core) | B | `kwcr check --commit 148fdacdc3 --lang en` | 2 | `COMPLETE` · 漏报 | 38.9s | 84.7% | ¥0.09 |
| [vuejs/core](https://github.com/vuejs/core) | F | `kwcr check --commit 90e1928d3c --lang en` | 2 | `COMPLETE` · 0 条发现 | 25.1s | 89.1% | ¥0.10 |

- **SWR · React / Next.js，TypeScript。** “feat: rsc fetches and prefill swr cache (#4275)” 引入的两处回归均命中。非 Suspense 模式下，跳过首次重新验证会丢弃 `cacheData`（`src/index/use-swr.ts:188,431`，由 #4293 修复）。Suspense 模式下，即使没有用到 `cacheData`，挂载时的重新验证也会被跳过（第 233 行，由 #4312 修复）。审查配对修复 “fix: revalidate suspense cacheData on remount (#4312)” 时，KWCR 指出布局副作用写入缓存后，`getSnapshot` 中的 `shouldStartRequest` 可能使 `isLoading` 和 `isValidating` 一直为 `true`（第 289 行）。**尚未在 React 运行时证实。**
- **Spring Boot · Java。** “Polish MongoDB connection details code” 在生成的 MongoDB 连接字符串中加入了空查询参数。KWCR 精确定位到 `PropertiesMongoConnectionDetails.java:111`（`Coverage 2/2 files · 60.52s · 84.8% cache hit · est. ¥0.1994`）。修复提交 “Avoid adding empty option to MongoDB connection string” 的审查结果为 0 条发现。
- **FastAPI · Python。** 审查 “✨ Add dependency concurrency limits with `Depends(max_concurrency=...)` (#16746)” 时，漏掉了与注解延迟求值（`from __future__ import annotations`）的交互。审查修复提交时用尽默认 180 秒预算，应调高 `--max-duration` 重跑后再下结论。
- **Gin · Go。** “fix(engine): add default ReadHeaderTimeout to http.Server in Run methods (#4800)” 修改了 `gin.go`，但同一文件中的 `RunUnix` 位于变更块之外，未被改动。KWCR 漏掉了这个同类方法。
- **axum · Rust。** 审查 “feat(axum-extra)!: make Range responses RFC-compliant for FileStream and multipart (#3818)” 时，漏掉了 RFC 9110 对词法的严格要求。Rust 的 `u64::from_str` 接受前导 `+`。
- **Vue · TypeScript。** 审查 “fix(hydration): claim disabled teleport target anchors before nested teleports (#16333)” 时，漏掉了 Teleport 子节点为空的情况。

<a id="ci"></a>

## CI 集成

两份模板均固定使用 `kwcr@1.0.0`，从临时目录运行，通过 `--repo` 指定仓库，传入 `--lang en --previous auto`，保留原始退出码 `0/1/2/3`。请通过 CI 密钥管理配置 `DEEPSEEK_API_KEY`，或按上表配置兼容服务。不要向不可信任务提供密钥。

- **[GitHub Actions](templates/github-action-kwcr.yml)** — 复制到 `.github/workflows/kwcr.yml`。使用 `pull_request`、`fetch-depth: 0`、`persist-credentials: false`、`contents: read` 和 `security-events: write`。
  切勿在 `pull_request_target` 下带着密钥运行不可信的 PR 代码。模板通过 `git merge-base "$BASE_SHA" "$HEAD_SHA"` 确定共同祖先，按 PR 三点语义审查从共同祖先到 head 的变更。退出码为 0–2 且 SARIF 非空时，使用 `github/codeql-action/upload-sarif@v4` 上传。SARIF 将 `still_open` 和 `worsened` 的历史问题列为错误，将未重新命中的 `unverified` 项列为警告。
  显式的 `actions/cache/save@v4` 步骤**仅在退出码为 1 时**执行。组合步骤 `actions/cache@v4` 在缓存未命中且任务成功时也可能保存缓存。缓存含源码片段，请核对可见范围。最后一步按记录的退出码结束。
- **[GitLab CI](templates/gitlab-ci-kwcr.yml)** — 把任务加入 `.gitlab-ci.yml`。合并请求流水线使用 `GIT_DEPTH: '0'`，从 diff 基点审查到源分支 SHA，后者缺省时使用 `CI_COMMIT_SHA`。任务将 `kwcr-report.json` 复制回检出目录，以便按 `when: always` 收集产物。临时归档会在退出时清理，默认无法自动找到上一次任务的历史记录。

<a id="agents"></a>

## 接入 Agent

在自动化任务中，**不要运行不带参数的 kwcr**。交互菜单会等待终端输入。每次显式指定审查模式并加上 `--json`。命令超时至少设为 180 秒，另为启动和多分片审查留出时间。

| 时机 | 推荐命令 |
| --- | --- |
| 编辑后审查工作区，包括符合条件的未跟踪文件 | `kwcr check --working --json` |
| 提交前只审查暂存区 | `kwcr check --staged --json` |
| 发起合并请求前 | `kwcr check --range <base>..HEAD --json` |
| 提交修复后 | `kwcr check --range <base>..HEAD --previous auto --json` |
| 审查历史提交（可用 `--parent N` 指定父提交，默认第一个） | `kwcr check --commit <sha> --json` |

运行前替换 `<base>` 和 `<sha>`。Codex、Cursor 等可把 [AGENTS.md](templates/AGENTS.md) 复制到仓库根目录。Claude Code 可使用 [CLAUDE.md](templates/CLAUDE.md)。也可将 [SKILL.md](templates/skills/kwcr-review/SKILL.md) 复制到 `.claude/skills/kwcr-review/SKILL.md` 或对应 Agent 的技能目录。

### 退出码与处理方式

| 退出码 | 含义 | Agent 应做什么 |
| --- | --- | --- |
| `0` | `COMPLETE`，没有达到阈值的已核验阻断项 | 继续，向用户说明需要人工复核的线索。 |
| `1` | `COMPLETE`，存在达到阈值的已核验阻断项 | 查看 `verified` 发现和旧问题核销结果，结合 `triggerAnchor`、`impactAnchor`、`recommendation` 修复并复审。 |
| `2` | `PARTIAL` 或 `STALE`，可能中断、覆盖不足或工作区已变化 | 暂停放行，查看 `limitations` 或 `message`，重跑或转人工处理。 |
| `3` | `FAILED`，配置、Git、协议或执行出错 | 向用户报告 `message` 或报告中列出的限制，禁止绕过。 |

`suspected` 和已核验的 P2 不阻断，仍须告知用户。同一批修复最多复审 **3 轮**，若仍返回 1，交由用户判断。

### 有状态增量复审

范围审查下，`--previous auto` 会搜索最近 20 次归档。`--previous FILE` 接受可信的 1.2、1.3 或 1.4 报告，显式输入无效时返回 3。`--previous` 与 `--baseline` 互斥。

增量复审要求上次审查完整、没有覆盖缺口和被抑制的发现，仓库、base SHA、策略一致，且旧 head 必须是新 head 的严格祖先。超过分片阈值后，Git blob 和文件模式均未变化的文件可以沿用旧结果。涉及本轮改动、旧锚点或符号引用的文件仍会重查。其他模式或历史不兼容时改为全量审查，尽可能保留旧问题供核对。找不到合格归档时回退到全量审查。

每轮最多复核 50 条此前已核验的 P0/P1，其余逐条保留为 `unverified`。**即使 `findings` 为空，也要检查 `reReview.resolutions`。** 达到阻断阈值的旧问题若为 `still_open` 或 `worsened`，审查完成时返回 1。阻断项若为 `unverified`，审查不完整，返回 2。

显式加载的上轮报告若有未解决的旧问题，却没有同一 ID 的 `verified` 发现可提供锚点，KWCR 会回退到全量审查。只有本轮重新核验到同一 ID，才能恢复锚点，原阻断级别仍然有效。否则该问题继续标为 `unverified`。

### Shell 示例

把两个输出流分别保存在仓库外，即使启用了 `set -e` 也保留退出码。审查失败时，标准输出中可能已有完整报告。CLI 抛出的异常会写入标准错误。

```sh
dir=$(mktemp -d) || exit 3
code=0
kwcr check --working --json >"$dir/report.json" 2>"$dir/error.log" || code=$?
case "$code" in
  0) echo "Passed" ;;
  1) echo "Blocked. Inspect findings and resolutions." ;;
  2) echo "Incomplete. Do not approve." ;;
  3) echo "Review failed." ;;
  *) echo "Unexpected process exit." ;;
esac
echo "Review files in $dir"
exit "$code"
```

<a id="json"></a>

## JSON 契约 · `schemaVersion: "1.4"`

`kwcr check … --json` 生成报告时，标准输出只有一份脱敏的[审查报告](schema/kwcr-report.schema.json)。CLI 抛出异常时，标准错误会输出精简的[错误对象](schema/kwcr-error.schema.json)，包含 `schemaVersion`、`status`（`PARTIAL` 或 `FAILED`）、`exitCode`（2 或 3）和 `message`。两份定义均采用 JSON Schema draft 2020-12。

| 报告字段 | 内容 |
| --- | --- |
| `schemaVersion`、`status`、`exitCode` | `"1.4"`，以及退出码表中的状态和退出码 |
| `summary`、`limitations` | 摘要字符串和限制说明数组 |
| `findings` | 发现数组，字段见下文 |
| `coverage` | 每个文件的 `path`、`status` 和可选的 `carriedOver` |
| `usage` | `requests`、`promptTokens`、`cacheHitTokens`、`cacheMissTokens`、`completionTokens`、`reasoningTokens`、`estimatedCostUsd`、可选的 `estimatedCostCny` 和 `unknownBilling` |
| `meta`（可选） | `repoHash`、`policyHash`、`mode`（`working`、`staged`、`commit` 或 `range`），以及可选的 `baseSha`、`headSha` |
| `reReview`（可选） | `strategy`（`incremental`、`full_with_prior` 或 `full_fallback`），可选的 `previousHeadSha`、`fallbackReason`，以及 `recheckedFiles`、`carriedOverFiles`、`resolutions`、`newFindingIds` |
| `shards`（可选） | 实际执行的分片数 |
| `suppressedCount`（可选） | 被策略或基线抑制的非密钥问题数 |

- **单条发现**包含 `id`、`symbolOrKey`、`severity`（`P0`、`P1`、`P2`）、`status`（`verified`、`suspected`）、`attribution`（`introduced`、`worsened`、`pre_existing`、`unknown`）、`category`、`title`、`change`、`trigger`、`impact`、`regression`、`recommendation` 和 `evidenceIds`。`triggerAnchor` 和 `impactAnchor` 都含 `path`、`side`（`base` 或 `head`）、`startLine`、`endLine`、`code`。`guardCheck` 含 `checked`、`evidenceIds`、`note`。
- **核销记录**包含 `prevId`、`severity`（`P0` 或 `P1`）、`category`、`symbolOrKey`、`status`（`fixed`、`still_open`、`worsened` 或 `unverified`）、`evidenceIds` 和 `note`。
- **文件覆盖**区分 `checked`、`skipped_binary`、`skipped_generated`、`skipped_lockfile` 和以下四种覆盖缺口（`skipped_budget`、`skipped_sensitive`、`unsupported_lfs`、`unsupported_submodule`）。
- **费用**按计费币种估算。DeepSeek 原生适配器对支持的官方模型采用高峰费率。`DEEPSEEK_PRICES` 接受以模型名为键的 JSON，字段为每百万 token 的 `hit`、`miss`、`output` 和可选的 `currency`（DeepSeek 默认 `CNY`，其他适配器默认 `USD`）。用量缺失、价格未知或重试计费不明确时，`unknownBilling` 可能为真，两项估算费用均为 `null`。

### 问题分类

| `category` | 适用范围 |
| --- | --- |
| `concurrency_idempotency` | 并发竞争、更新丢失、重试导致重复执行 |
| `partial_failure_state` | 部分成功或回滚失败后状态不一致 |
| `performance_unbounded` | 并发、工作量或内存增长缺少上限 |
| `schema_gray_compat` | SQL 迁移、建索引锁表、灰度与回退兼容性、传输格式、跨文件单位、接口与模块导出约定 |
| `security_auth_injection` | 权限校验缺失、注入及其他信任边界问题 |
| `io_timeout_resource_leak` | I/O 缺少超时、句柄或连接泄漏 |
| `secret_leak` | 本地扫描新检出的凭证 |
| `config_infra_risk` | 配置或基础设施变更引入风险 |
| `logic_null_bounds` | 空指针、越界和确定性的逻辑错误 |
| `contract_ref_break` | 导入缺失、成员删除或签名不兼容，导致编译或绑定失败 |
| `lifecycle_state_bug` | 未释放资源，或回调在对象销毁、组件卸载后仍修改状态 |

**版本演进。** 最后三类从 1.1 起加入。1.3 新增可选字段 `meta` 和 `reReview`。调用方应检查主版本为 `1`，忽略未知字段。增加可选字段只升级次版本（`1.x`）。删除或重命名字段、改变字段语义或枚举含义，须升级主版本（`2.0`）。Schema 特意允许额外属性。

<a id="limitations"></a>

## 已知局限与安全边界

- 静态审查可能漏掉 diff 之外未改动的同类方法，也可能误判运行时、编译期行为和语言特有的延迟求值语义。块注释跨越上千行时，起始标记可能落在读取窗口之外。仍需保留构建、测试和人工审查。
- 符合条件的源码片段及提供的上下文会在脱敏后发往配置的模型端点。脱敏覆盖已知凭证格式及长度至少为 8 个字符的配置密钥，陌生格式或拆分存放的密钥可能遗漏。审查敏感代码前，请先核对端点、输入范围、归档权限和 CI 产物的可见范围。
- 搜索结果可能被截断。只有搜索完整且没有不可用路径，才能在相应范围内判断某项内容不存在。工作区检查依赖审查前后的快照。大型变更可能触及 Git、token、步数或时间预算。`PARTIAL` 和 `STALE`（退出码 2）都表示审查未完成。

## 许可

[MIT License](LICENSE)
