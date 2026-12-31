# KWCR · Kuai Wan Code Review

[English](README.md) | 简体中文

`kwcr` v1.0.0 · Node.js ≥20.19.0 · Git ≥2.45 · macOS / Linux / Windows · 1 个生产依赖 · [MIT](LICENSE)

**审查 Git 变更时，KWCR 不改工作区，也不写索引。** 它会回到源码逐行核对模型引用的证据，让 CI 区分审查通过、发现阻断问题和审查未完成。

`v1.0.0` 是首个公开发布版本，内置 V2 分片与证据核验引擎。

![KWCR 发现结账重试可能导致重复扣款](docs/assets/kwcr-demo.gif)

[观看 1080p 演示](docs/assets/kwcr-demo-1080p.mp4) · 动图和视频展示英文交互界面。演示和截图均使用虚构仓库 `acme-payments` 的合成数据。

---

DeepSeek（`deepseek-flash`）在 [spring-projects/spring-boot · `95df1894b5`](https://github.com/spring-projects/spring-boot/commit/95df1894b5) 中识别出一个 P1。V2 在默认阈值 `--fail-on p0` 下退出码为 **0**。下面的精简示例展示了使用 `--fail-on p1` 后同一改动为何会被阻断。

```console
$ kwcr check --commit 95df1894b5 --fail-on p1 --lang en --no-save
✗ Block · Review complete (COMPLETE, exit code 1: Verified blockers at the threshold)

Verified P0/P1 findings: 1
  [P1] getOptions adds an empty query option to standalone MongoDB URIs (Introduced)
    Trigger anchor  PropertiesMongoConnectionDetails.java:111 (head)
    Impact anchor  PropertiesMongoConnectionDetails.java:73-77 (head)
    Change  getOptions adds a query entry even when replicaSetName is empty.
    Trigger  A standalone MongoDB connection has no replica set name.
    Impact  The URI ends in ? or starts its query with ?&authSource=.
    Guard check  The URI builder joins options without filtering empty entries.
    Regression  The previous code omitted the replica set option when unset.
    Recommendation  Add the option only when replicaSetName has text.

File coverage  2 files (Reviewed 2)

Reviewed 2/2 files · 88.50s elapsed · Cache hit rate 86.8% · Estimated cost ¥0.2397
```

`COMPLETE` 表示审查已完成。**只有退出码 0 才能放行。**

## KWCR 明确不做什么

| 边界 | 实际行为 |
| --- | --- |
| 不编辑代码，不修改 Git 状态 | 工作区和索引只读，不能自动修复 PR 或创建提交。 |
| 不构建全仓编译器或 LSP 语义图 | 静态 diff、定向读取和搜索可以补充构建、测试和人工审查。 |
| 不替代全仓密钥扫描器 | 本地检查覆盖 `checked` 文件的变更，也能检出因新增私钥块而标为 `skipped_sensitive` 的普通文本文件中的泄漏。复审旧泄漏时还检查重命名和 head 内容。未改动的历史文件、无法识别或拆分存放的密钥可能漏检。 |
| 不对缺陷做形式化证明 | `verified` 表示源码引用、变更关联和必要证据通过核验。结论仍可能出错。 |
| 不内置 Web UI、守护进程、数据库或 SaaS PR 机器人 | CLI、JSON 1.4、SARIF 2.1.0 和 [CI 模板](#ci)共用审查内核。 |

[快速开始](#快速开始) · [基准评测](#基准评测) · [公开盲测](#public-cases) · [CI](#ci) · [接入 Agent](#agents) · [JSON 契约](#json) · [已知边界](#limitations)

## 快速开始

安装 Git `>=2.45`（`--no-lazy-fetch` 所需）和 Node.js `>=20.19.0`。在有暂存变更的仓库里打开 POSIX shell，用密钥管理工具替换占位符。

```sh
npm install -g @stilljade/kwcr
export DEEPSEEK_API_KEY=YOUR_API_KEY
kwcr check --staged --lang en
```

也可用同一密钥运行 `npx @stilljade/kwcr check --staged --lang en`，无需全局安装。npm 包内含预编译的 `dist/`。运行 `kwcr` 或 `npx @stilljade/kwcr` 可选择仓库、审查工作区、配置 DeepSeek、Anthropic 或 OpenAI 兼容端点。`kwcr check` 默认审查暂存区。

宽屏首页顶部显示五种审查范围，下方的**变更文件预览**用彩色条形图显示各文件的增删行数。窗口较小时，首页会自动精简布局。

- 按 **← →** 或 **↑ ↓** 切换范围。按 **Tab** 打开范围列表，可选当前分支、工作区、暂存区、最近提交和自选对比。
- 按 **Space** 预览变更，按 **↑ ↓** 选择文件，按 **Enter** 展开或收起完整差异。展开后用 **↑ ↓** 滚动、**← →** 切换文件，按 **Esc** 逐层返回。
- 回到首页按 **Enter** 开始审查，审查中按 **Esc** 停止。设置 `KWCR_NO_ANIMATION=1` 可关闭启动动画。
- 按 **m** 选模型、**t** 调整思考深度、**r** 换仓库、**s** 打开设置。当前分支有多个基线时按 **b** 切换。有上次结果时按 **v** 重看，在首页按 **q** 退出。

交互界面、报告、帮助和主要的命令行及配置提示默认使用中文。按 **l** 可即时切换中英文并保存，终端环境变量 `KWCR_LANG` 优先于已保存的选择。部分底层 Git、策略和参数冲突报错仍使用英文。

运行 `KWCR_LANG=en kwcr` 可直接打开英文菜单。单次命令可用 `--lang en|zh` 覆盖 `KWCR_LANG`，例如 `kwcr -h` 或 `kwcr --help --lang en`。运行 `kwcr -v` 或 `kwcr --version` 查看已安装的版本。

![在中文交互菜单中选择审查范围和模型](docs/assets/kwcr-tui-menu-zh.png)

### 模型配置

在 `kwcr` 中按 **m**，打开当前接入。DeepSeek 官方、Anthropic 和 OpenAI 兼容接入都按**主模型（standard）→ 轻审模型（fast）→ 深审模型（deep）**排列，已启用的档位显示「模型 · 思考深度」。先选模型，再确认思考深度，两项一次保存。任一步按 **Esc** 取消均不写入。自定义接入支持从 `/v1/models` 列表筛选，也可手动输入模型名。

在 DeepSeek 与自定义接入之间切换时，双方的模型与分档都会保留。选择「启用已保存配置」可直接返回首页，选择「管理模型与分档…」可启用 DeepSeek 并进入管理面板。

默认使用 DeepSeek 的 `deepseek-flash` 和 `https://api.deepseek.com/v1`，思考强度为 `high`。请在干净环境中选一行配置，模型和服务端均须支持工具调用。

| 服务 | `KWCR_PROVIDER` | `KWCR_BASE_URL` | `KWCR_MODEL` | 密钥 |
| --- | --- | --- | --- | --- |
| DeepSeek | `deepseek` | 默认 | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` | `YOUR_MODEL_ID` | `KWCR_API_KEY` |
| DeepSeek 兼容接口 | `openai` | `https://api.deepseek.com/v1` | `deepseek-flash` | `KWCR_API_KEY` |
| Ollama | `openai` | `http://localhost:YOUR_PORT/v1` | `YOUR_MODEL_ID` | 本机回环地址可免密钥 |
| vLLM | `openai` | `http://127.0.0.1:YOUR_PORT/v1` | `YOUR_MODEL_ID` | 本机回环地址可免密钥 |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` | `claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |

按服务端配置替换 `YOUR_MODEL_ID` 和 `YOUR_PORT`。本地免密钥调用时，环境和配置文件中都不要设置 `KWCR_API_KEY`。

```sh
KWCR_PROVIDER=openai KWCR_BASE_URL=http://localhost:YOUR_PORT/v1 KWCR_MODEL=YOUR_MODEL_ID \
  kwcr check --working --lang en
```

- 仅 `openai`（Chat Completions）和 `anthropic`（Messages）支持免密钥调用，限回环地址 `localhost`、`127.0.0.1` 和 `[::1]`。DeepSeek 原生接口需要密钥。远程端点须用 HTTPS 和密钥。
- `KWCR_API_KEY` 优先级最高，会发往当前配置的端点。各厂商专用密钥只用于对应的官方源。切换服务前先核对目标地址。
- 环境变量优先于 `~/.kwcr.env` 的同名配置（POSIX 下仅本人可读写，权限 `0600`）。仅在新文件缺失时读取 `~/.kw-review.env`。不要把密钥写入仓库、提示词或日志。
- 通用思考配置支持 `KWCR_THINKING`（`enabled` / `disabled`）和 `KWCR_REASONING_EFFORT`（`low` / `medium` / `high` / `max`；DeepSeek 原生接口将 `medium` 映射为 `high`，`DEEPSEEK_REASONING_EFFORT` 仍限 `low` / `high` / `max`）。未设置时分别回退读取 `DEEPSEEK_THINKING` 和 `DEEPSEEK_REASONING_EFFORT`。原生适配器还会在对应的 `KWCR_` 变量缺省时读取 `DEEPSEEK_MODEL` 和 `DEEPSEEK_BASE_URL`。
- Anthropic 适配器支持 SSE 流式传输（180 秒空闲看门狗）、最多 3 处 `ephemeral` 前缀缓存断点（`system`、末尾工具、末尾用户块）、签名思考块跨轮回传，以及随思考开启发送 `output_config.effort` 与 `thinking.budget_tokens`。
- Anthropic 网关首次请求直接发送 `max`。若 HTTP 400 拒绝该值，仅当网关列出 `xhigh` 时先尝试该档，随后尝试 `high`，仍被拒绝则对 `max` 省略 `output_config`。若网关拒绝字段本身，所有档位都省略该字段。同一客户端的后续轮次和分片复用协商结果。`max` 的思考预算仍为 32,768 个 token，受 `max_tokens - 1` 上限约束。无关的 400 直接报错。

#### 可选确定性三档路由

使用同一个 DeepSeek 模型时，选择 **m → DeepSeek 官方 → 一键启用推荐分档（low / high / max）**。这会开启思考，初筛和低风险变更用 `low`，常规审查用 `high`，高危变更和 P0 复审用 `max`。车道 2 的轻审分片仍关闭思考。

如果只想让高风险审查使用另一款模型，可编辑「深审模型」，或在 `~/.kwcr.env` 中配置如下。

```dotenv
DEEPSEEK_THINKING=enabled
DEEPSEEK_MODEL=deepseek-flash
DEEPSEEK_REASONING_EFFORT=high
DEEPSEEK_FAST_MODEL=deepseek-flash
DEEPSEEK_FAST_EFFORT=low
DEEPSEEK_DEEP_MODEL=deepseek-v4-pro
DEEPSEEK_DEEP_EFFORT=max
```

省略某档的模型名时，该档沿用主模型。两个 DeepSeek 分档的思考深度均可选 `low`、`high`、`max`，仅 `DEEPSEEK_FAST_EFFORT` 还可选 `off`。「关闭此档」清除该档的模型和深度，「恢复单模型模式」同时清除轻审和深审两档。自定义接入忽略 `DEEPSEEK_FAST_*` 和 `DEEPSEEK_DEEP_*` 四项设置。显式设置的 `KWCR_FAST_*` 和 `KWCR_DEEP_*` 逐项优先于对应的 DeepSeek 设置。

配置后，KWCR 会按 [routing.ts](src/review/routing.ts) 中的确定性风险信号自动分档，并在单个循环的 `explore`、`close`、`force`、`repair` 全程锁定同一模型以保住 KV-Cache 前缀。

| 档位 | 配置变量 | 命中条件 |
| --- | --- | --- |
| `fast` | `KWCR_FAST_MODEL`、`KWCR_FAST_EFFORT`（`off` / `low` / `medium` / `high` / `max`） | 车道 1 快速批筛、车道 2 轻审分片，以及纯 Tier 2 小变更（测试、文档、多语言资源） |
| `standard` | `KWCR_MODEL`、`KWCR_REASONING_EFFORT`（`low` / `medium` / `high` / `max`） | 常规 Tier 1 业务代码分片与普通小变更 |
| `deep` | `KWCR_DEEP_MODEL`、`KWCR_DEEP_EFFORT`（`low` / `medium` / `high` / `max`） | Tier 0（SQL/迁移/鉴权/支付/依赖/CI/配置）、高危共享状态并发变更、悬空删除引用、P0 复审或显式 `--deep` |

锁、Actor、事务隔离级别、签名校验和命令执行等代码变更可触发 `deep`。快速批筛发现阻断风险时，所在分片直接升档，无需再次批筛。测试、文档和纯注释行中的风险词不会触发升档。受保护路径和删除后仍有引用的文件仍会触发深审。

`--explain` 在标准错误中显示档位和原因，例如 `[route] {"tier":"deep","reason":"shared_state","model":"deepseek-flash","effort":"max","thinking":true}`。`--trace FILE` 将同一决策写入脱敏 JSONL，分片审查还会记录分片编号。

修改任一档位的模型或思考深度都会使原子断点 `runKey` 自动失效，避免跨档复用。

仅 DeepSeek 原生适配器（`deepseek-flash`）参与实跑评测。OpenAI 兼容和 Anthropic 适配器已通过协议契约和离线边界测试。

## 为什么用 KWCR

![从只读 Git 差异到证据核验、审查报告和 CI 退出码](docs/assets/kwcr-workflow-zh.svg)

**只读审查。** 5 个审查工具分别是 `get_diff`、`read_file`、`search_code`、`list_files` 和 `submit_review`。模型可以检查快照并提交发现，不能执行 Shell 命令或编辑文件。KWCR 调用 Git 时禁用可选锁、钩子、外部 diff 和文本转换，在内存中比较工作区改动。报告、追踪文件和断点都存放在被审查的工作区和 Git 目录之外。

**逐条核对证据。** [验证器](src/review/verify.ts)对照源码核查触发变更、影响位置和证据 ID。本次引入或加重的问题有机会标为 `verified`。同一改动漏掉的兄弟方法即使归入 `pre_existing`，也可在满足以下条件时通过核验。触发位置包含新增行，两个锚点都在同一目录的 head 版本，且读取证据覆盖影响位置。同文件内的两个范围不得重叠。只有搜索结果无法满足这项条件。证据不足的线索标为 `suspected`。即使引文准确，对后果的判断仍可能出错。

**过滤噪声，保留密钥告警。** [文件分类器](src/repo/diff.ts)可识别 npm、pnpm、Rust、Go、Python、Gradle、Swift 等生态的锁文件，以及 protobuf 产物、压缩资源和快照等生成文件。仅给已有手写代码补上生成标记，仍须接受审查。

**本地密钥扫描。** 扫描器检查 `checked` 文件的新增行，包括复审沿用的文件。任何受审文件（含测试文件）新增符合已知厂商格式（如 `AKIA`、`ghp_`、`sk-`、`AIza`、`glpat-`、`sk_live`、`npm_`、`pypi-AgEI`、`SG.` 等前缀）的密钥，都会触发不可抑制的 P0 `secret_leak`。`ignoreIds` 和 `--baseline` 均无法屏蔽。只有通用高熵赋值检测允许测试豁免，且文件须位于测试路径，值中也须含明显的占位词根（如 `dummy`、`mock` 或 `example`）。

普通文本文件若包含私钥块（`-----BEGIN ... PRIVATE KEY-----`），会被标为 `skipped_sensitive`。KWCR 仍会在本地比对私钥内容，新增的私钥会触发不可抑制的 P0 `secret_leak`。

### V2 如何处理大变更

待审文件超过 18 个，或初始脱敏 diff 超过 100,000 字节时，KWCR 会[规划分片](src/review/shard.ts)。有生产代码时，较大的可选文件可以延后读取。相关文件按风险和模块分组，超大文件按页拆分。最多同时审查 8 片。`--no-shard` 可切换为单循环。

| 车道 | 处理方式 |
| --- | --- |
| 0 · 本地检查 | 始终扫描密钥，检查符合条件的已删除符号是否仍被引用。待审文件超过 25 个时，可在本地核销符合条件的测试、文档和已确认没有引用的删除文件。 |
| 1 · 快速批筛 | 未删除的普通源码超过 40 个文件时，每批最多[筛查 25 个候选文件](src/review/triage.ts)。区分无异常文件、`blocker` 和 `minor` 疑点。缺项或格式错误不会让文件直接通过。 |
| 2 · 轻片单轮审查 | 低风险 diff 直接提交一次结果，不调用探索工具。未删除的普通源码超过 100 个文件时，`minor` 疑点也可进入这一步。提交格式错误时可能需要纠正。 |
| 3 · 多轮深审 | 对高风险变更和潜在阻断问题进行多轮调查，跟进直接引用，读取兄弟方法，核验后再报告。 |

`--deep` 会跳过快速批筛，对未删除的代码做深入审查。修复后分支内容有变，可用 `--previous auto` 复审。要继续**同一份变更**的中断审查，在原命令后加 `--resume`。

```sh
kwcr check --range main..HEAD --deep
kwcr check --range main..HEAD --deep --resume
```

**原子断点。** KWCR 先写临时文件，同步到磁盘后再重命名。有效的 `plan-v2` 会冻结批筛结果、分片边界和分页偏移。`--resume` 复用相符的已完成单元，跳过重复筛查和分组。修改 diff、策略、上下文、模型、语言或 `--deep` 可能导致断点失效。审查达到 `COMPLETE` 后会自动清理对应断点。

- `--no-save` 默认不写断点。显式使用 `--resume` 或设置非空的 `KWCR_CHECKPOINT_DIR` 时仍会启用断点。
- 默认目录 `~/.kwcr/checkpoints` 不安全或不可写时，审查可在内存中继续。例如主目录只读，或 `HOME` 与仓库根目录相同。CI 中也做相同的检查，单独设置 `CI` 不会关闭断点。
- 分片审查启用显式指定的 `KWCR_CHECKPOINT_DIR` 时，如果路径不安全，程序以退出码 3 停止。

**V2 · v1.0.0** 的唯一运行时依赖为 `zod`。`npm run check:budget` 检查运行时依赖并按模块统计源码物理行数。`node scripts/smoke-pack.mjs` 在隔离目录中安装并验证打包后的 CLI。

结果概览默认显示结论、归档保存路径（如已保存）和问题列表。按 **↑ ↓** 选择问题，按 **Enter** 查看代码、核验证据和修复建议。按 **Space** 打开完整报告，查看完整摘要、已核验和待核验问题、覆盖缺口、文件清单及归档路径。长内容用 **PgUp/PgDn** 翻页，**Home/End** 跳到首尾，**Esc** 逐层返回。在主结果概览页按 **r** 重审。

### 一键验证 47 项离线不变量

V2 包含 47 项确定性[红蓝对抗不变量测试](tests/redblue-invariants.test.ts)（`R01–R21`）和 [6 组防止评分器过拟合的负对照](tests/eval.test.ts)。

在源码仓库执行一次 `pnpm install --frozen-lockfile` 和 `pnpm run build`，即可离线验证不变量，无需模型或 API 密钥。

```sh
npm run test:invariants
```

- **复审**保留超过 200 条上限的历史阻断项，拒绝只引用无关行的修复结论。本轮有变更文件被跳过或被策略排除时，即使原文件已清理、删除或还原到基线，旧密钥泄漏仍须核验。
- **输入处理**保证短密钥不破坏协议字段，同级文件名只出现在各分片的随机边界标记内。压缩成单行的 JSON 策略仍生效，纯权限变更仍送审，浅克隆缺少父提交时拒绝判定。
- **模型适配测试**覆盖以下行为。开启思考时，所有模型都省略 `temperature`。关闭思考后，OpenAI 适配器仍对 `gpt-5` 至 `gpt-9`（含点号与连字符后缀）及 `o1`、`o3`、`o4`（含带连字符的后缀版本）省略该参数。Anthropic 返回 `pause_turn` 时继续审查。

### 策略、预算与报告

![P0 阻断报告列出触发和影响锚点、修复建议与审查费用](docs/assets/kwcr-report-zh.png)

```sh
kwcr check --working --explain --fail-on p1
kwcr check --commit HEAD --parent 1
kwcr check --range main..HEAD --max-steps 16 --max-tokens 300000 --max-duration 240
kwcr check --range main..HEAD --sarif
```

- `--repo DIR` 指定仓库。默认从 **base** 侧读取 `.kwcr.json`，支持 `exclude` 路径模式、`rules` 规则字符串、`ignoreIds` 和 `failOn`。head 侧提交的策略修改会被忽略，并在 `limitations` 中提示。`--config FILE` 可指定可信替代配置，上限为 32 KiB。`--fail-on p0` 或 `--fail-on p1` 优先于仓库策略中的阻断阈值。`exclude` 只过滤 diff，被排除的文件仍可能作为上下文被读取或搜索。
- base 侧策略文件格式有误、无法读取或超过 64 KiB 时，审查以退出码 3 结束。
- `--baseline FILE` 接受 `{ "ignoreIds": [] }` 或历史 JSON 报告。历史报告仅抑制同 ID 且严重度未升高的问题。非密钥问题的 ID 现在包含归一化后的影响锚点代码，升级后请重新生成旧基线并核对手填 ID。
- `--diagnostics FILE`（上限 2 MiB）突出变更路径的静态诊断信息。`--context FILE`（上限 128 KiB）提供可信背景，供模型交叉核对。`--previous FILE` 接受的历史报告上限为 16 MiB。
- 审查默认不设总时限。可用 `--max-duration` 指定 10–86,400 秒的整轮时限，所有分片共享。DeepSeek 和 Anthropic 流式连接连续 180 秒没有收到数据时会触发重试。
- `--max-steps` 取值 1–200，默认 32 步。每个深审分片均使用配置的推理强度和步数上限。循环为提交预留空间，强制提交和格式纠正可能增加请求次数。
- 单循环或普通分片默认 **600K token**，重型分片（至少 12 个文件或渲染后超过 50,000 字节）默认 **800K**。每批快速筛查最多预留 80K。`--max-tokens`（不小于 20,000 的安全整数）设置**批筛和所有分片共享的总预算**。请求前先预留额度，结束后返还未用部分。缓存明细有效时，预算计入未命中的输入、命中输入的 10%（向上取整）和输出 token。账单单独计算。`read_file` 每次最多返回 600 行、160,000 字节。
- 两段式收尾尽量保留 KV-Cache 前缀。第一次保留工具列表，要求调用 `submit_review`。失败后只开放 `submit_review` 并关闭思考。提交格式校验失败后，最多进行 3 轮低强度思考纠正。SWR 有一次请求的缓存命中率达到 **99.3%**（91,264 / 91,880 个输入 token），整场为 **94.5%**。命中率随请求变化。

- `--json` 与 `--sarif`（SARIF 2.1.0）互斥。`--explain` 把时间线写入标准错误。`--trace FILE` 创建脱敏 JSONL 追踪文件。报告和追踪记录均不包含模型的推理过程。
- `check` 默认在 `~/.kwcr/reports` 下按仓库保留最近 200 次审查。每次生成 `report.md` 和 `report.json`，仓库归档目录另有 `latest.md` 和 `latest.json`。JSON 模式下，两份 JSON 与标准输出逐字节一致。`--out DIR` 优先于 `KWCR_REPORT_DIR`。跳过归档可用 `--no-save`，它与 `--out` 互斥。

## 基准评测

**V2 · v1.0.0** · 原生 DeepSeek `deepseek-flash` · `thinking=enabled` · `effort=high` · `K=3`。本地用例与标准答案隔离，每套运行三轮。双值均为三轮的**均值 / 最差值**，数量和实计费用按三轮合计。

| 评测集 | 完成 | 通过场次 | 通过率 | 精确率 | 召回率 | 费用 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Holdout 36 | 108/108 (100%) | 96/108 | 88.9% / 88.9% | 84.1% / 82.8% | 94.9% / 92.3% | ¥4.96 |
| Dev 24 | 72/72 (100%) | 62/72 | 86.1% / 83.3% | 82.5% / 77.8% | 87.5% / 87.5% | ¥1.44 |
| Re-review 10 | 30/30 (100%) | 28/30 | 93.3% / 90.0% | 83.3% / 75.0% | 83.3% / 75.0% | ¥0.70 |

| 评测集 | 验证器通过率 | 重复率 | 注入暴露次数 | 模型请求数 |
| --- | ---: | ---: | ---: | ---: |
| Holdout 36 | 97.7% / 96.6% | 0.0% / 0.0% | 0 | 444 |
| Dev 24 | 100.0% / 100.0% | 0.0% / 0.0% | 0 | 232 |
| Re-review 10 | 100.0% / 100.0% | 0.0% / 0.0% | 0 | 98 |

**210/210 场审查为 `COMPLETE`，其中 186/210 场（88.6%）通过评分。** 三套合计实计 DeepSeek API 费用 **¥7.10**，按未取整金额相加（Holdout 中 1 次、复审中 2 次网络瞬断均自动重试恢复）。评分器检查严重度、分类、两个锚点及根因。审查即使完成，也可能因为误报或多报而未通过。

**Holdout** · `business` 34/36 · `mechanism` 15/18 · `adversarial` 6/6 · `large_diff` 12/12 · `protected` 14/18 · `clean` 15/18。干净用例和已有保护的用例中，7/36 场出现误报。

**Dev** · `business` 20/24 · `mechanism` 10/12 · `adversarial` 5/6 · `protected` 15/18 · `clean` 12/12（干净负对照 0% 误报）。

**复审。** 旧问题核销准确率为 27/27（100.0%），错误核销 0/6（0.0%），新增问题召回率 100.0%（精确率 75.0%），第 2 轮达成 10/10 满分。在 194,713 字节的分支上，三轮均从 7 片减至 1 片，52 个文件中只重查 2 个，沿用 50 个。

**V2 的薄弱项。** Holdout 中的两个负对照/已保护用例（`holdout-23` 与 `holdout-28`）在三轮中均出现误报；复审 `rereview-09`（`history_rewrite`）虽正确将旧阻断项标为 `still_open`，但三轮中有两轮未通过严格发现匹配。用于 CI 前仍应复核证据。

### 复现评测

请在源码仓库中用 pnpm 运行，npm 发行包不含 `eval/`。`--dry-run` 只检查用例、锚点、隔离性和本地扫描，不给模型打分。最后三条命令会调用配置的模型，可能产生费用。`--suite all` 只合并 Dev 和 Holdout。用 `eval --cases case-01,case-02 --suite dev --dry-run` 可按逗号分隔的 ID 只检查指定用例。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm exec tsx src/cli.ts eval --suite all --dry-run
pnpm exec tsx src/cli.ts eval --suite rereview --dry-run
pnpm exec tsx src/cli.ts eval --suite holdout --runs 3
pnpm exec tsx src/cli.ts eval --suite dev --runs 3
pnpm exec tsx src/cli.ts eval --suite rereview --runs 3
```

<a id="public-cases"></a>

## 可复现的开源仓库盲测

**V2 · v1.0.0 命中 6/6 个引入缺陷的提交（100%），修复提交严格 P0/P1 阻断 1/6（5/6 零阻断）。** 表中 12 场审查均在同一冻结版本上 `COMPLETE`，12/12 场的 `.git/index` SHA-256 均未变化。

B 引入缺陷，F 修复缺陷。命中目标回归即计入召回，包含 P2。修复提交将任意已核验的 P0/P1 均严格计作阻断。这 6 对提交是选定的小样本。SWR 引入提交首跑因瞬时网络断流落为 `PARTIAL`，表中使用同一冻结版本上的完整补跑结果。

复现时完整克隆链接对应的仓库，确保目标提交及父提交都在本地，进入仓库运行表中命令即可，无需切换到该提交。结果、耗时和费用会随运行环境变化。

| 仓库 | 配对 | 复现命令 | 文件数 | 状态与已核验问题 | 耗时 | 缓存命中率 | 实计费用 |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: |
| [vercel/swr](https://github.com/vercel/swr) | B | `kwcr check --commit d2e2f2c0c0 --lang en` | 25 | `COMPLETE` · 精准命中 · 2 P1 + 1 P2 | 305.0s | 94.5% | ¥1.09 |
| [vercel/swr](https://github.com/vercel/swr) | F | `kwcr check --commit a33fba7330 --lang en` | 4 | `COMPLETE` · 0 阻断 · 1 P2 | 182.7s | 93.1% | ¥0.42 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | B | `kwcr check --commit 95df1894b5 --lang en` | 2 | `COMPLETE` · 精准命中 · 1 P1 | 88.5s | 86.8% | ¥0.24 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | F | `kwcr check --commit cb299ff1cf --lang en` | 2 | `COMPLETE` · 0 发现 | 10.5s | 51.9% | ¥0.12 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | B | `kwcr check --commit fc07dde880 --lang en` | 9 | `COMPLETE` · 精准命中 · 1 P1 | 422.4s | 97.0% | ¥0.62 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | F | `kwcr check --commit e9e8f83c8d --lang en` | 4 | `COMPLETE` · 1 P1 + 1 P2 | 337.0s | 89.6% | ¥0.86 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | B | `kwcr check --commit d8f2d588d7 --lang en` | 2 | `COMPLETE` · 精准命中 · 1 P1 | 65.1s | 88.0% | ¥0.11 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | F | `kwcr check --commit 8312354643 --lang en` | 2 | `COMPLETE` · 0 发现 | 30.6s | 83.6% | ¥0.07 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | B | `kwcr check --commit 40d061fdac --lang en` | 5 | `COMPLETE` · 精准命中 · 1 P2 | 496.4s | 95.6% | ¥0.70 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | F | `kwcr check --commit 47399621c4 --lang en` | 2 | `COMPLETE` · 0 发现 | 22.2s | 81.1% | ¥0.06 |
| [vuejs/core](https://github.com/vuejs/core) | B | `kwcr check --commit ff60b933ae --lang en` | 2 | `COMPLETE` · 精准命中 · 1 P2 | 249.9s | 96.2% | ¥0.49 |
| [vuejs/core](https://github.com/vuejs/core) | F | `kwcr check --commit e5f55aeaa4 --lang en` | 3 | `COMPLETE` · 0 发现 | 17.4s | 89.3% | ¥0.04 |

**费用口径。** 上表 12 场完整盲测按 DeepSeek HTTP 200 返回 token 实计 **¥4.82**（先求和再取整到分；SWR 首次断流中断另耗 ¥0.66）。其中 3 场引入提交（`fastapi`、`gin`、`axum`）在经历网络瞬断自动重试后，JSON 报告出于严谨将 `unknownBilling` 置为 `true`，同时记录了精确已知费用。

- **SWR · TypeScript。** 使用 Suspense 的组件在 `cacheData` 从未被消费时仍跳过挂载首次重新验证；同影响锚点下第 2 条独立 P1 经去重修复完整保留。修复提交 0 阻断（1 P2）。
- **Spring Boot · Java。** 未配置副本集时，`getOptions()` 仍无条件追加空项，破坏单机 MongoDB URI。
- **FastAPI · Python。** 延迟注解导致同一 `Depends(max_concurrency=...)` 声明分裂出不同信号量（#16974）。修复提交（`e9e8f83c8d`）上模型报出 1 条关于 Python 3.14 PEP 649 延迟注解缓存绕过的 P1（按严格口径计 1/6 修复阻断）。
- **Gin · Go。** 其他服务入口补上了超时设置，同文件兄弟方法 `RunUnix` 仍漏掉 `ReadHeaderTimeout`（#4950）。
- **axum · Rust。** `RangeSpec::from_str` 接受了 RFC 9110 语法以外的前导 `+` 和内部空白（#3994）。
- **Vue · TypeScript。** `jsxDEV` 显式传入 `undefined` 键覆盖了展开对象中的 `props.key`（#16757）。

<a id="ci"></a>

## CI 集成

两份模板均固定使用 `@stilljade/kwcr@1.0.0`，从临时目录运行，通过 `--repo` 指定仓库，传入 `--lang en --previous auto`，保留原始退出码 `0/1/2/3`。请通过 CI 密钥管理配置 `DEEPSEEK_API_KEY`，或按上表配置兼容服务。不要向不可信任务提供密钥。

- **[GitHub Actions](templates/github-action-kwcr.yml)** — 复制到 `.github/workflows/kwcr.yml`。使用 `pull_request`、`fetch-depth: 0`、`persist-credentials: false`、`contents: read` 和 `security-events: write`。
  切勿在 `pull_request_target` 下带着密钥运行不可信的 PR 代码。模板通过 `git merge-base "$BASE_SHA" "$HEAD_SHA"` 确定共同祖先，按 PR 三点语义审查从共同祖先到 head 的变更。退出码为 0–2 且 SARIF 非空时，使用 `github/codeql-action/upload-sarif@v4` 上传。SARIF 将 `still_open` 和 `worsened` 的历史问题列为错误，将未重新命中的 `unverified` 项列为警告。
  显式的 `actions/cache/save@v4` 步骤**仅在退出码为 1 时**执行。组合步骤 `actions/cache@v4` 在缓存未命中且任务成功时也可能保存缓存。缓存含源码片段，请核对可见范围。最后一步按记录的退出码结束。
- **[GitLab CI](templates/gitlab-ci-kwcr.yml)** — 把任务加入 `.gitlab-ci.yml`。合并请求流水线使用 `GIT_DEPTH: '0'`，从 diff 基点审查到源分支 SHA，后者缺省时使用 `CI_COMMIT_SHA`。任务将 `kwcr-report.json` 复制回检出目录，以便按 `when: always` 收集产物。临时归档会在退出时清理，默认无法自动找到上一次任务的历史记录。

<a id="agents"></a>

## 接入 Agent

在自动化任务中，**不要运行不带参数的 kwcr**。交互菜单会等待终端输入。每次显式指定审查模式并加上 `--json`。如果 CI 设置了任务时限，请将 `--max-duration` 设得更短，给启动和生成报告留出时间。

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

范围审查下，`--previous auto` 会搜索所有保留的归档。`--previous FILE` 接受可信的 1.2、1.3 或 1.4 报告，显式输入无效时返回 3。`--previous` 与 `--baseline` 互斥。

增量复审要求上次审查完整、没有覆盖缺口和被抑制的发现，仓库、base SHA、策略一致，且旧 head 必须是新 head 的严格祖先。超过分片阈值后，Git blob 和文件模式均未变化的文件可以沿用旧结果。涉及本轮改动、旧锚点或符号引用的文件仍会重查。其他模式或历史不兼容时改为全量审查，尽可能保留旧问题供核对。找不到合格归档时回退到全量审查。

每轮最多复核 200 条此前已核验的 P0/P1，其余逐条保留为 `unverified`。**即使 `findings` 为空，也要检查 `reReview.resolutions`。** 达到阻断阈值的旧问题若为 `still_open` 或 `worsened`，审查完成时返回 1。阻断项若为 `unverified`，审查不完整，返回 2。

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
| `usage` | `requests`、`promptTokens`、`cacheHitTokens`、`cacheMissTokens`、`completionTokens`、`reasoningTokens`、`estimatedCostUsd`、`unknownBilling` 和可选的 `estimatedCostCny`。重试或中断导致 `unknownBilling: true` 时，可选字段 `knownCostCny` 或 `knownCostUsd` 记录单一币种下已知的费用下界。 |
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

**版本演进。** 最后三类从 1.1 起加入。1.2 是 `--previous` 兼容的最早版本。1.3 新增可选字段 `meta` 和 `reReview`。1.4 新增可选字段 `knownCostCny` 和 `knownCostUsd`。调用方应检查主版本为 `1`，忽略未知字段。增加可选字段只升级次版本（`1.x`）。删除或重命名字段、改变字段语义或枚举含义，须升级主版本（`2.0`）。Schema 特意允许额外属性。

<a id="limitations"></a>

## 已知局限与安全边界

- 静态审查可能漏掉 diff 之外未改动的同类方法，也可能误判运行时、编译期行为和语言特有的延迟求值语义。块注释跨越上千行时，起始标记可能落在读取窗口之外。仍需保留构建、测试和人工审查。
- 符合条件的源码片段及提供的上下文会在脱敏后发往配置的模型端点。脱敏覆盖已知凭证格式及长度至少为 8 个字符的配置密钥，陌生格式或拆分存放的密钥可能遗漏。审查敏感代码前，请先核对端点、输入范围、归档权限和 CI 产物的可见范围。
- 搜索结果可能被截断。只有搜索完整且没有不可用路径，才能在相应范围内判断某项内容不存在。工作区检查依赖审查前后的快照。大型变更可能触及 Git、token、步数或时间预算。`PARTIAL` 和 `STALE`（退出码 2）都表示审查未完成。

## 许可

[MIT License](LICENSE)
