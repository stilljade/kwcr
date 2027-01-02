# KWCR · Kuai Wan Code Review

[English](README.md) | 简体中文

`kwcr` v1.3.2 · Node.js ≥20.19.0 · Git ≥2.45 · macOS / Linux / Windows · 1 个生产依赖 · [MIT](LICENSE)

**审查 Git 变更，核对每一条证据。** KWCR 回到源码核验模型引用，标出问题从哪一行引入、在哪里造成影响，再用退出码告诉 CI 能否放行。

![KWCR 发现结账重试可能导致重复扣款](docs/assets/kwcr-demo.gif)

[观看 1080p 演示](docs/assets/kwcr-demo-1080p.mp4) · 动图和视频展示英文交互界面。演示和截图均使用虚构仓库 `acme-payments` 的合成数据。

[快速开始](#快速开始) · [基准评测](#基准评测) · [公开盲测](#public-cases) · [静态检查](#checks) · [CI](#ci) · [接入 Agent](#agents) · [JSON 契约](#json) · [已知边界](#limitations)

## 快速开始

安装 Git `>=2.45`（`--no-lazy-fetch` 所需）和 Node.js `>=20.19.0`。在有暂存变更的仓库里打开 POSIX shell，用密钥管理工具替换占位符。

```sh
npm install -g @stilljade/kwcr
export DEEPSEEK_API_KEY=YOUR_API_KEY
kwcr check --staged --lang en
```

临时使用可运行 `npx @stilljade/kwcr check --staged --lang en`。npm 包自带 `dist/`。`kwcr check` 默认审查暂存区，`kwcr -h` 或 `kwcr --help` 查看帮助，`kwcr -v` 或 `kwcr --version` 查看版本。

### 交互审查

![在中文交互菜单中选择审查范围和模型](docs/assets/kwcr-tui-menu-zh.png)

在终端运行 `kwcr` 或 `npx @stilljade/kwcr`。界面默认中文，按 **l** 可切换并保存语言。`KWCR_LANG=en kwcr` 直接打开英文菜单。单次命令的 `--lang en|zh` 优先于 `KWCR_LANG` 和已保存的设置。

| 界面 | 操作 |
| --- | --- |
| 首页 | 方向键或 **Tab** 选择当前分支、工作区、暂存区、最近提交或自选对比。**b** 切换分支基线，**Enter** 开始，**Esc** 中止，**q** 退出。 |
| 差异 | **Space** 预览，**↑ ↓** 选择文件，**Enter** 展开或收起。展开后用 **↑ ↓** 滚动、**← →** 切换文件，**Esc** 返回。 |
| 设置 | **m** 选模型，**t** 调思考深度，**r** 切仓库，**s** 打开设置。`KWCR_NO_ANIMATION=1` 关闭启动动画。 |
| 意见反馈 | 在首页或设置页按 **f**，选择分类并填写正文。联系方式可留空，按 **Enter** 提交，按 **Esc** 取消。无需配置反馈地址。 |
| 结果 | **↑ ↓** 选问题，**Enter** 看证据，**Space** 打开完整报告。用 **PgUp/PgDn** 翻页、**Home/End** 跳转、**Esc** 返回。结果页按 **r** 重试，首页按 **v** 重看。 |

### 模型配置

选择支持工具调用的服务。DeepSeek 默认使用 `https://api.deepseek.com/v1` 和 `high` 思考深度。按 **m** 选模型，确认深度后一起保存，按 **Esc** 取消。自定义接入可搜索 `/v1/models` 或手填 ID，切换接入会保留各自配置。

| 服务 | `KWCR_PROVIDER` | `KWCR_BASE_URL` | `KWCR_MODEL` | 密钥 |
| --- | --- | --- | --- | --- |
| DeepSeek | `deepseek` | 默认 | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` | `YOUR_MODEL_ID` | `KWCR_API_KEY` |
| DeepSeek 兼容接口 | `openai` | `https://api.deepseek.com/v1` | `deepseek-flash` | `KWCR_API_KEY` |
| Ollama | `openai` | `http://localhost/v1` | `YOUR_MODEL_ID` | 本机回环地址可免密钥 |
| vLLM | `openai` | `http://127.0.0.1/v1` | `YOUR_MODEL_ID` | 本机回环地址可免密钥 |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` | `claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |

本机免密钥使用时，先清除环境和配置文件中的 `KWCR_API_KEY`，再填入服务地址和模型 ID。

```sh
KWCR_PROVIDER=openai KWCR_BASE_URL=http://localhost/v1 KWCR_MODEL=YOUR_MODEL_ID \
  kwcr check --working --lang en
```

- 仅 `openai`（Chat Completions）和 `anthropic`（Messages）支持免密钥调用，限回环地址 `localhost`、`127.0.0.1` 和 `[::1]`。DeepSeek 原生接口需要密钥。远程端点须用 HTTPS 和密钥。
- `KWCR_API_KEY` 优先级最高，会发往当前配置的端点。各厂商专用密钥只用于对应的官方源。切换服务前先核对目标地址。
- 环境变量优先于 `~/.kwcr.env` 的同名配置（POSIX 下仅本人可读写，权限 `0600`）。仅在新文件缺失时读取 `~/.kw-review.env`。不要把密钥写入仓库、提示词或日志。
- `KWCR_THINKING` 可设 `enabled` 或 `disabled`。DeepSeek 也支持 `DEEPSEEK_THINKING`、`DEEPSEEK_MODEL`、`DEEPSEEK_BASE_URL` 和 `DEEPSEEK_REASONING_EFFORT` 作为后备配置。
- Anthropic 使用流式响应，回放签名思考块并缓存提示前缀。网关拒绝 `max` 时，若明确支持 `xhigh` 则先尝试，再试 `high`，最后省略深度字段。其他 HTTP 400 直接停止。

#### 可选确定性三档路由

在 **m → DeepSeek 官方** 启用推荐分档，主模型就会按任务使用 low、high、max 三种深度。要按风险切换模型，可编辑深审档或设置 `~/.kwcr.env`。

```dotenv
DEEPSEEK_THINKING=enabled
DEEPSEEK_MODEL=deepseek-flash
DEEPSEEK_REASONING_EFFORT=high
DEEPSEEK_FAST_MODEL=deepseek-flash
DEEPSEEK_FAST_EFFORT=low
DEEPSEEK_DEEP_MODEL=deepseek-v4-pro
DEEPSEEK_DEEP_EFFORT=max
```

未指定分档模型时沿用主模型。原生深度支持 `low`、`high`、`max`，轻审还支持 `off`。DeepSeek 将通用 `medium` 映射为 `high`。自定义服务忽略 DeepSeek 分档，`KWCR_*` 逐项优先。可关闭指定档位或重置为单模型。

| 档位 | 配置变量 | 命中条件 |
| --- | --- | --- |
| `fast` | `KWCR_FAST_MODEL`、`KWCR_FAST_EFFORT`（`off` / `low` / `medium` / `high` / `max`） | 车道 1 快速批筛、车道 2 轻审分片，以及纯 Tier 2 小变更（测试、文档、多语言资源） |
| `standard` | `KWCR_MODEL`、`KWCR_REASONING_EFFORT`（`low` / `medium` / `high` / `max`） | 常规 Tier 1 业务代码分片与普通小变更 |
| `deep` | `KWCR_DEEP_MODEL`、`KWCR_DEEP_EFFORT`（`low` / `medium` / `high` / `max`） | Tier 0（SQL/迁移/鉴权/支付/依赖/CI/配置）、高危共享状态并发变更、悬空删除引用、P0 复审或显式 `--deep` |

[路由](src/review/routing.ts)在同一轮探索、提交和纠错中保持模型不变。批筛命中阻断项会升级对应分片，轻审分片关闭思考。调整分档后旧检查点失效。

`--explain` 在标准错误输出 `[route]`，显示档位、原因、模型、深度和思考开关。`--trace FILE` 在工作区与 Git 目录外新建脱敏 JSONL 时间线。

<a id="checks"></a>

## 可选静态检查（oracle）

```sh
kwcr check --working --checks --explain
kwcr check --staged --checks --diagnostics lint.log --json
```

**默认关闭。** 仅在信任仓库和本地工具时开启 `--checks`。KWCR 直接调用可执行文件，不经过 shell。检查读取当前工作区，内容可能与暂存区或历史版本不同。

| 符合条件的改动 | 本地命令 |
| --- | --- |
| TypeScript，根目录有 `tsconfig.json` | `tsc --noEmit --pretty false`，优先使用 `node_modules/.bin/tsc`，再查 PATH |
| Python 或类型存根 | `ruff check --output-format=concise --no-fix --`，最多 50 个文件 |
| Go，根目录有 `go.mod` | `go vet`，最多 20 个不同包目录 |

只有经 `exclude` 过滤后仍存在、路径安全且状态为 `checked` 的文件才会触发检查。项目和包级工具可能读取其他文件。KWCR 会移除提到排除路径的诊断行，手动传入的日志也遵守同一规则。
各工具并行运行，**每项限时 15 秒，标准输出与错误输出合计上限 64 KiB**。缺少工具时跳过。解释与跟踪中的 `[oracle]` 记录工具状态、耗时毫秒数、保留行数和总字节数。JSON 报告仍为 1.4。

超过 20 行时优先保留命中变更路径的诊断，没有命中则保留限额内的跨文件错误。结果与 `--diagnostics FILE`（最多 2 MiB）合并脱敏，在 32 KiB 内优先展示变更路径。诊断用于辅助审查，只有核验通过的问题才能阻断已完成的审查。

## 为什么用 KWCR

![从只读 Git 差异到证据核验、审查报告和 CI 退出码](docs/assets/kwcr-workflow-zh.svg)

模型只有五个工具，分别为 `get_diff`、`read_file`、`search_code`、`list_files` 和 `submit_review`。Git 关闭可选锁、钩子、外部差异工具和文本转换，工作区差异在内存中计算。

[确定性上下文切片](src/review/slicer.ts)在字节预算内预加载变更所在的代码段和一跳调用方。每段都有可引用的 `R*` 证据编号。[核验器](src/review/verify.ts)回查触发与影响行、变更关联和引用证据，证据不足的线索标为 `suspected`。

[分类器](src/repo/diff.ts)跳过生成文件和锁文件，已有源码只新增生成标头仍会被审查。本地扫描发现新增的可识别凭证和私钥时，会报不可抑制的 P0 `secret_leak`，测试文件里的厂商密钥也适用。

### V2 如何处理大变更

待审文件超过 18 个或初始差异超过 100,000 字节时，[规划器](src/review/shard.ts)按风险和模块分片，对大文件分页，最多并行 8 片。`--no-shard` 关闭自动分片。

| 车道 | 处理方式 |
| --- | --- |
| 0 · 本地检查 | 始终扫描密钥，检查符合条件的已删除符号是否仍被引用。待审文件超过 25 个时，可在本地核销符合条件的测试、文档和已确认没有引用的删除文件。 |
| 1 · 快速批筛 | 未删除的普通源码超过 40 个文件时，每批最多[筛查 25 个候选文件](src/review/triage.ts)。区分无异常文件、`blocker` 和 `minor` 疑点。缺项或格式错误不会让文件直接通过。 |
| 2 · 轻片单轮审查 | 低风险 diff 直接提交一次结果，不调用探索工具。未删除的普通源码超过 100 个文件时，`minor` 疑点也可进入这一步。提交格式错误时可能需要纠正。 |
| 3 · 多轮深审 | 对高风险变更和潜在阻断问题进行多轮调查，跟进直接引用，读取兄弟方法，核验后再报告。 |

`--deep` 跳过快速批筛。同一变更中断后，在原命令加 `--resume`。保存的 `plan-v2` 固定批筛结论、分片边界与分页偏移，复用匹配的已完成单元，审查完成后清除检查点。输入、语言、模型或深度变化可能使检查点失效。

```sh
kwcr check --range main..HEAD --deep --resume
```

检查点默认写入 `~/.kwcr/checkpoints`。默认路径不安全时改用内存，显式指定的 `KWCR_CHECKPOINT_DIR` 不安全时打开失败。`--no-save` 默认跳过检查点，续跑或设置该变量时例外。

### 策略、预算与报告

![P0 阻断报告列出触发和影响锚点、修复建议与审查费用](docs/assets/kwcr-report-zh.png)

```sh
kwcr check --working --explain --fail-on p1
kwcr check --commit HEAD --parent 1
kwcr check --range main..HEAD --max-steps 16 --max-tokens 300000 --max-duration 240
kwcr check --range main..HEAD --sarif
```

- `--repo DIR` 选择仓库。读取 **base** 侧 `.kwcr.json`（64 KiB）中的 `exclude` 通配规则、`rules`、`ignoreIds` 和 `failOn`。忽略本次提交的策略修改，基线策略无效时返回 3。可用 `--config FILE` 指定可信替代文件（32 KiB）。排除规则过滤差异和诊断，上下文搜索仍可触及差异以外的文件。
- `--context FILE` 提供可信背景（128 KiB）。`--baseline FILE` 接受 `{ "ignoreIds": [] }` 或旧报告，报告可抑制同级或更低级别的同一非密钥问题。`--fail-on p0`（默认）或 `--fail-on p1` 覆盖策略阈值。
- `--max-steps` 限制探索轮数（1–200，默认 32），另有收尾和最多三轮纠错。`--max-duration` 设置分片共享的审查时限（10–86,400 秒，默认不限）。DeepSeek 和 Anthropic 流式响应空闲 180 秒后超时。
- `--max-tokens` 设置批筛与分片共享的预算（至少 20,000）。默认普通循环 600K，重分片 800K。缓存统计有效时，预算计入未命中、命中量的 10% 向上取整及输出令牌，费用另计。
- `--json` 和 `--sarif`（SARIF 2.1.0）二选一。报告不含模型推理过程。默认在 `~/.kwcr/reports` 下按仓库保留 200 次记录，含 `report.md`、`report.json` 和最新副本。`--out DIR` 优先于 `KWCR_REPORT_DIR`。单用 `--no-save` 跳过归档。

DeepSeek（`deepseek-flash`）在 [spring-projects/spring-boot · `95df1894b5`](https://github.com/spring-projects/spring-boot/commit/95df1894b5) 中识别出一个 P1。V2 在默认阈值 `--fail-on p0` 下退出码为 **0**。下面的精简示例展示了使用 `--fail-on p1` 后同一改动为何会被阻断。

```console
$ kwcr check --commit 95df1894b5 --fail-on p1 --lang en --no-save
✗ Block · Review complete (COMPLETE, exit code 1: Verified blockers at the threshold)

Verified P0/P1 findings: 1
  [P1] getOptions adds an empty query option to standalone MongoDB URIs (Introduced)
    Trigger anchor  PropertiesMongoConnectionDetails.java:111 (head)
    Impact anchor  PropertiesMongoConnectionDetails.java:73-77 (head)
    Impact  The URI ends in ? or starts its query with ?&authSource=.
    Regression  The previous code omitted the replica set option when unset.
    Recommendation  Add the option only when replicaSetName has text.
```

`COMPLETE` 表示审查已完成。**只有退出码 0 才能放行。**

## 基准评测

**V2 · v1.0.0** · 原生 DeepSeek `deepseek-flash` · `thinking=enabled` · `effort=high` · `K=3`。本地用例与标准答案隔离，每套运行三轮。双值均为三轮的**均值 / 最差值**，数量和实计费用按三轮合计。

| 评测集 | 完成 | 通过场次 | 通过率 | 精确率 | 召回率 | 费用 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Holdout 36 | 108/108 (100%) | 96/108 | 88.9% / 88.9% | 84.1% / 82.8% | 94.9% / 92.3% | ¥4.96 |
| Dev 24 | 72/72 (100%) | 62/72 | 86.1% / 83.3% | 82.5% / 77.8% | 87.5% / 87.5% | ¥1.44 |
| Re-review 10 | 30/30 (100%) | 28/30 | 93.3% / 90.0% | 83.3% / 75.0% | 83.3% / 75.0% | ¥0.70 |

210 次审查全部完成，186 次通过评分（88.6%，合计 ¥7.10）。Holdout 的干净与受保护用例中有 7/36 次误报。复审正确核销 27/27 条旧问题，6 次检查均无误清。结果仅覆盖原生 DeepSeek。

源码仓可离线运行 47 项[不变量](tests/redblue-invariants.test.ts)（R01–R21）和用例预检，无需密钥。`npm run check:budget` 检查唯一运行时依赖 `zod`。npm 包不含 `eval/`。

```sh
pnpm install --frozen-lockfile
pnpm run build
npm run test:invariants
pnpm exec tsx src/cli.ts eval --suite all --dry-run
pnpm exec tsx src/cli.ts eval --suite rereview --dry-run
```

实测会产生费用，将 `--dry-run` 换成 `--runs 3`。`--suite all` 包含 `dev` 与 `holdout`。复审请单独指定 `--suite rereview`，按编号筛选可用 `--suite dev --cases case-01,case-02`。

<a id="public-cases"></a>

## 可复现的开源仓库盲测

在完整克隆中分别对两列提交运行 `kwcr check --commit SHA --lang en`。v1.0.0 命中全部 6 个目标缺陷，1 个修复提交仍报 P1。12 次完整审查合计 ¥4.82，Git 索引均未变化。

| 仓库 | 引入提交 | 修复提交 | 问题 |
| --- | --- | --- | --- |
| [SWR](https://github.com/vercel/swr) | `d2e2f2c0c0` | `a33fba7330` | Suspense 跳过首次重新验证 |
| [Spring Boot](https://github.com/spring-projects/spring-boot) | `95df1894b5` | `cb299ff1cf` | MongoDB URI 出现空参数 |
| [FastAPI](https://github.com/fastapi/fastapi) | `fc07dde880` | `e9e8f83c8d` | 同一依赖创建多个信号量，修复提交因延迟注解报 P1 |
| [Gin](https://github.com/gin-gonic/gin) | `d8f2d588d7` | `8312354643` | `RunUnix` 漏设 `ReadHeaderTimeout` |
| [axum](https://github.com/tokio-rs/axum) | `40d061fdac` | `47399621c4` | 接受非法范围 |
| [Vue](https://github.com/vuejs/core) | `ff60b933ae` | `e5f55aeaa4` | 未定义的 JSX 键覆盖展开属性中的键 |

<a id="ci"></a>

## CI 集成

模板固定使用 `@stilljade/kwcr@1.0.0`，在临时目录执行 `--previous auto`。通过 CI 密钥管理提供凭证。不可信代码保持 `--checks` 关闭。报告和缓存可能含源码片段。

- [GitHub Actions](templates/github-action-kwcr.yml) 使用 `pull_request`、完整历史与 `git merge-base "$BASE_SHA" "$HEAD_SHA"`。退出码 0–2 时通过 `github/codeql-action/upload-sarif@v4` 上传非空 SARIF，最后按原退出码判定。切勿在 `pull_request_target` 下带密钥运行不可信代码。
- [GitLab CI](templates/gitlab-ci-kwcr.yml) 从合并请求差异基点开始审查，失败时仍收集 `kwcr-report.json`。临时归档不跨任务保留。

## GitLab 与 GitHub 自动审查

在终端菜单按 **s** 再按 **p**，设置主机、令牌和 Webhook 密钥，勾选项目并切换仅预览模式。配置写入仅本人可读写的 `~/.kwcr.env`（0600），环境变量优先。建议用专门的服务账号，并给两个平台分别设置独立的 Webhook 密钥。

| 设置 | GitLab | GitHub |
| --- | --- | --- |
| HTTPS 主机 | `KWCR_GITLAB_HOST`（默认 `gitlab.com`） | `KWCR_GITHUB_HOST`（默认 `github.com`，支持 Enterprise） |
| 访问令牌 | `KWCR_GITLAB_TOKEN` | `KWCR_GITHUB_TOKEN` |
| 共享密钥 | `KWCR_GITLAB_WEBHOOK_SECRET` | `KWCR_GITHUB_WEBHOOK_SECRET` |
| 白名单（JSON 数组） | `KWCR_GITLAB_ALLOWED_PROJECTS`、`KWCR_GITLAB_ALLOWED_GROUPS` | `KWCR_GITHUB_ALLOWED_REPOS` |
| 仅预览（默认 `true`） | `KWCR_GITLAB_DRY_RUN` | `KWCR_GITHUB_DRY_RUN` |

两个平台的白名单初始均为空。列出项目不会开启审查。GitLab 使用 `group:team` 授权整个群组及子群组，撤销继承的权限需移除群组授权。每次 Webhook 操作只调整一个已获准的目标。通过反向代理提供对应平台的 HTTPS 回调地址。

```sh
kwcr platform projects --provider gitlab --json
kwcr platform allow team/service --provider gitlab
kwcr platform review --provider gitlab --project team/service --mr 42 --dry-run
kwcr platform webhook install --provider gitlab --target team/service --url https://review.example.org/webhook/gitlab
kwcr platform allow owner/repo --provider github
kwcr platform webhook install --provider github --target owner/repo --url https://review.example.org/webhook/github
kwcr serve --dry-run --reconcile
```

撤销时先用相同的目标和地址执行 `webhook remove`，再执行 `platform disallow`。仅预览仍会调用模型，可能产生费用。回写评论需将平台的仅预览设为 `false`，并去掉 `--dry-run`。更改配置后重启服务。已完成预览的 SHA 仍会去重，可用 `platform review` 手动复审。

服务默认监听 `127.0.0.1` 的 `8787` 端口，使用 `--host` 和 `--port` 显式调整。请限制 `GET /health` 的访问。每个状态目录只运行一个守护进程，保护好 `~/.kwcr/serve` 下的裸仓镜像和队列数据。启动自动恢复待办任务，`--reconcile` 额外扫描白名单项目的开放请求。可将 `KWCR_SERVE` 设为 JSON 对象，例如 `{"concurrency":3,"maxDailyReviews":50,"skipDraft":true,"maxRetries":3,"retryDelayMs":1000,"failureThreshold":5,"cooldownMs":300000}`。每日额度按 UTC 零点重置，默认 `0` 表示不限量。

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

范围审查下，`--previous auto` 会搜索所有保留的归档。`--previous FILE` 接受可信的 1.2、1.3 或 1.4 报告（最多 16 MiB），显式输入无效时返回 3。`--previous` 与 `--baseline` 互斥。

增量复审要求上轮完整、无覆盖缺口和抑制项，仓库、基线和策略一致，且旧 head 是当前 head 的严格祖先。否则回退全量审查。大变更中，内容和模式均相同且与增量、旧锚点和相关引用无关的文件可以沿用旧结果。

**即使 `findings` 为空也要检查 `reReview.resolutions`。** 每轮复核最多 200 条已核验的 P0/P1，超出部分仍列为 `unverified`。达到阈值的 `still_open` 或 `worsened` 会阻断（1），`unverified` 会使审查无法完成（2）。

<a id="json"></a>

## JSON 契约 · `schemaVersion: "1.4"`

`kwcr check … --json` 生成报告时，标准输出只有一份脱敏的[审查报告](schema/kwcr-report.schema.json)。CLI 抛出异常时，标准错误会输出精简的[错误对象](schema/kwcr-error.schema.json)，包含 `schemaVersion`、`status`（`PARTIAL` 或 `FAILED`）、`exitCode`（2 或 3）和 `message`。两份定义均采用 JSON Schema draft 2020-12。

结合 `summary`、`limitations` 和 `coverage` 判断结果。每条发现含 `triggerAnchor`、`impactAnchor`、`evidenceIds`、保护措施核验和修复建议。可选的 `meta`、`reReview`、`shards`、`suppressedCount` 说明范围与复用情况。

`usage` 记录令牌与估算费用。`unknownBilling` 为真时，`knownCostCny` 或 `knownCostUsd` 可提供已知费用下界。`DEEPSEEK_PRICES` 接受按模型名索引的 JSON，用 `hit`、`miss`、`output` 设置每百万令牌价格，`currency` 可选 `CNY` 或 `USD`。

<a id="limitations"></a>

## KWCR 明确不做什么

KWCR 不编辑代码或创建提交，默认不运行构建。仍需测试、人工审查和全仓密钥扫描。`verified` 结论仍可能有误，截断的搜索无法证明某项不存在。`PARTIAL` 和 `STALE` 均视为未完成。

脱敏后的源码片段、背景和诊断会发往配置的端点。无法识别或分段存放的密钥仍可能泄漏。处理敏感代码前请核对输入范围、目标地址和归档权限。

## 许可

[MIT License](LICENSE)
