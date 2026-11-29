# dsh-llm-retry-upstream-400

当模型请求以**上游瞬时故障**结束时，按失败形态等待不同的固定时长，然后自动重跑同一个步骤的 DSH 插件。

```
400: {"message":"Upstream error (request id: 20261105-...)"}   → 等 5 秒重跑
concurrency limit exceeded / 并发数已达上限                     → 等 60 秒重跑
pi-ai stream idle timeout after 300000ms                      → 等 10 秒重跑
Request timed out                                             → 等 60 秒，探通网络才重跑
500 / 502 / 503 / 504 …（服务端错误）                          → 等 2 分钟重跑
```

这些错误都不是“请求本身有错”，但 `@deepseek-ai/dsh-llm-retry` 会按 provider 的 `retryPolicy` 直接放弃：`INVALID_REQUEST` 不在 `retryableCodes` 里，`TIMEOUT`/`SERVER` 虽有重试但只是 500ms 起、指数退避、10 秒封顶的短退避，扛不住这类分钟级抖动。并发上限虽然落在 `RATE_LIMIT` 这类默认可重试码上，但它的恢复窗口是“对端腾出一个并行槽位”，按毫秒级指数退避重跑只会立刻再撞上限，也需要本插件这种固定长等待。本插件补上这一段恢复逻辑。

## 工作方式

`agent/request-error` 是 agent loop 在一步模型请求以失败终态结束时的瀑布流扩展点：监听器返回 `{ kind: 'retry' }` 且不调用 `next()`，loop 就会在同一个未关闭的轮次里重跑失败的步骤（沿用同一份持久化历史）。

本插件只注册一个监听器，带五条规则，**按顺序取第一条命中**：

| 优先级 | 规则 id | 匹配 | 等待 | 额外条件 |
| --- | --- | --- | --- | --- |
| 1 | `concurrency-limit` | 消息命中并发上限文案（`concurrency limit exceeded`、`too many concurrent requests`、`并发数已达上限` …） | `60000ms` | 默认不看状态码/失败码，只按文案 |
| 2 | `idle-timeout` | 消息匹配 `idle time out`（`pi-ai stream idle timeout after 300000ms`） | `10000ms` | 码 ∈ TIMEOUT/TRANSPORT/PI_AI_ERROR |
| 3 | `request-timeout` | 消息匹配 `request timed out` / `request timeout` | `60000ms` | 等待后探网络，探不通**不重试** |
| 4 | `server-error` | HTTP 5xx（先取失败事实的 `status`，没有则从消息文本反推） | `120000ms` | 无 |
| 5 | `upstream-400` | 消息命中 `upstream error (request id`，且码是 `INVALID_REQUEST`、状态是 400 | `5000ms` | 无 |

匹配细节：

- 消息匹配是**大小写不敏感正则**，默认源串可在 `matchPattern` 里改（网关换文案时改这里）。
- `concurrency-limit` 排在最前，是因为“并发上限”的文案经常同时带上 `429`、`invalid request` 甚至 `5xx`，落在别的规则里：被 `request-timeout` 抢走会在探通网络后立刻重撞上限，被 `server-error` 抢走则要白等两分钟。它默认 `statuses: []` / `codes: []`（只按文案判定），因为同一句话会以 429（`RATE_LIMIT`）、503、甚至没有状态码的形式到达；想收紧就配 `statuses: [429]` 或 `codes: [RATE_LIMIT]`，配了之后状态存在且不在列表里才拒绝，状态缺失仍然放行。
- `idle-timeout` / `request-timeout` 还要求失败码属于 `TIMEOUT`、`TRANSPORT`、`PI_AI_ERROR` 之一——pi-ai 的 `classifyPiAiError` 把 `time(?:d)?\s*out` 归为 `TIMEOUT`，把流提前结束归为 `TRANSPORT`，把未识别错误归为 `PI_AI_ERROR`，所以这三类都能接住；`codes: []` 可关掉码过滤。
- `server-error` 的判定：**有状态就用状态**（`500 ≤ status ≤ 599`），没状态才退回看失败码是不是 `SERVER`。这条写死成“状态优先”，是为了避免把一条 400 但文案里带 `5000 tokens` 的请求当成服务端错误重试两分钟。
- `upstream-400` 保持原行为：状态缺失时仍按文案放行（有些适配器会丢 status，严格要求会漏掉本插件存在的理由），只有“状态存在且不是 400”才拒绝。

命中之后：

1. 先发一条 `warn` 日志（规则名、provider、turn/step、第几次、上限、等待毫秒数）；
2. 若失败事实里带 provider 给的 `providerRetryAfterMs`（`Retry-After`），等待时长取它与规则 `delayMs` 的**较大者**——provider 更清楚自己的恢复窗口，本插件不替它提前重试；
3. 若这个提示超过 10 分钟（`MAX_PROVIDER_RETRY_AFTER_MS`），不等待、不消耗重试预算，直接 `next()` 交给下游：不能被一个异常的头把轮次挂住几小时；
4. 等待 `delayMs`，**可被轮次取消或插件卸载立即打断**；
5. `request-timeout` 额外跑一次网络探测（见下），探测不通就 `next()` 把失败交回下游处理路径；
6. 等待结束且未取消、探测通过，返回 `{ kind: 'retry' }`。

其余任何失败都原样交给下一个监听器（`next()`），不影响既有策略。

重试预算按 `${规则}:${会话}:${轮次}:${步骤}` 分别计数，所以同一 step 上的 5xx 重试不会吃掉 idle-timeout 的配额。默认预算：`concurrency-limit` 8 次（≈ 8min）、`upstream-400` 12 次、`idle-timeout` 12 次、`request-timeout` 10 次、`server-error` 6 次（≈ 60s / 120s / 10min / 12min）。预算耗尽后插件把失败交回下游，由原来的错误处理路径收尾，不会无限重试。

**监听器默认 prepend**：排在 `dsh-llm-retry` 之前。原因是 `dsh-llm-retry` 对 `RATE_LIMIT`/`TIMEOUT`/`SERVER` 有自己的短退避策略，若它先跑就会用 500ms×5 的重试抢走这些失败，本插件的分钟级等待永远轮不到。prepend 之后，本插件只接管自己声明的那几种形态，其余失败 `next()` 下去照旧交给它。`prepend: false` 可退回原来的顺序。

插件不产生任何模型可见内容：没有提示词片段、没有工具、没有会话事件，重试对模型不可见，请求前缀保持可复用。

## 网络探测（`request-timeout` 用）

`Request timed out` 常常是“本机没网/代理挂了”而不是服务端抖动，所以重试前先确认能不能上网。`networkProbe.method` 四档：

| 方法 | 做法 | 说明 |
| --- | --- | --- |
| `auto`（默认） | 先 TCP，再 ICMP，最后 DNS，**任一成功即视为在线** | 覆盖面最广 |
| `tcp` | 对 `tcpTargets` 逐个 `connect()` | 最可靠：ICMP 在很多云/内网被过滤 |
| `ping` | 调系统的 `ping -n 1`（Windows）/ `-c 1`（POSIX） | 依赖系统二进制与 ICMP 放行 |
| `dns` | 解析 `dnsHosts` | 只能证明解析器可达 |

默认目标：`api.deepseek.com:443`、`1.1.1.1:443`、`223.5.5.5:443`（TCP）；`1.1.1.1`、`223.5.5.5`、`8.8.8.8`（ICMP）；`www.baidu.com`（DNS）。每步 `timeoutMs: 3000`，探测本身也受轮次取消信号约束——turn 被中断就立刻停，不再继续探。

实测：本机在线时 `auto` 在 32ms 内由 `api.deepseek.com:443` 判定在线；把目标换成不可路由地址时按 `timeoutMs` 收敛（300ms 配置实测 303ms）并判为离线。

## 安装

本包是一个**组合包（bundle）**：`package.json` 里声明了 `dsh.bundle.patch`，仓库自带 `cordis.patch.yml`，DSH 自己的插件功能可以直接读这个仓库并安装，不再只有手写 `file:` URL 一条路。

包内**没有任何安装期 lifecycle 脚本**（没有 `install` / `postinstall` / `prepare`）：bundle 的补丁层由 app-boot 自己拼进组合，装包时不需要跑脚本。这一点是硬约束，原因见下面的“装不上时怎么排查”。

### 方式一：用 DSH 的插件安装（推荐）

```powershell
# 装了 dsh CLI 的环境（dsh 在 PATH 上）：
# 把本仓库作为组合包装进 profile 的依赖，并自动选中为 bundle 层
dsh plugin --profile desktop add E:\mygit\dsh-llm-retry-upstream-400
```

Desktop 版没有把 `dsh` 放到 PATH（`Get-Command dsh` 查不到）时，用同样的动作在图形界面里做：侧边栏**插件**页 → 安装 → 填入本仓库的绝对路径。插件管理器要求给绝对路径、且 `package.json` 必须声明 `dsh.bundle`（本包已满足），否则会以 `not-a-bundle` 拒绝。

`link:` 前缀可选（`add link:E:\mygit\dsh-llm-retry-upstream-400` 同样可用）。本地目录安装时 profile 拿到的是一条 `link:` 依赖，`node_modules/dsh-llm-retry-upstream-400` 只是指向这份 checkout 的符号链接，**不经过打包**，所以 `files` 不会过滤任何东西。安装动作会：

1. 在 profile 的 `package.json` 写入 `"dsh-llm-retry-upstream-400": "link:E:/mygit/dsh-llm-retry-upstream-400"`；
2. 把它追加到 `dsh.profile.bundles`，于是 `cordis.patch.yml` 这一层被拼进组合；
3. 让 `llm-retry-upstream-400` 行以**包名**（而不是绝对路径）解析，仓库搬家后只要重装/重链接就仍然有效。

GitHub 上的同一个仓库（`github:tea12818/dsh-llm-retry-upstream-400`）也能装，但那一步走的是“按 `files` 打包 → 解包 → 跑依赖脚本”的路径，要求仓库里的元数据同时满足两件事：`files` 覆盖 `lib/index.js`、`cordis.patch.yml`、`README.md`、`scripts`；并且没有安装期脚本。`test/package.test.mjs` 就是这两个条件的回归测试（也要先把这类修复 push 上去，GitHub 拉的是远端默认分支）。

组合包装好之后，参数用同目录的脚本写一条覆盖行（脚本名是 `patch`，不是安装期钩子；只在这份 checkout 里手动跑）：

```powershell
node scripts/install.mjs --dry-run              # 先看会改成什么（自动识别 bundle 模式）
npm run patch                                   # 同上，等价写法
node scripts/install.mjs                        # 写入全部四条规则的显式配置
node scripts/install.mjs --server-delay-ms 90000 --server-max-retries 4
node scripts/install.mjs --no-probe             # Request timed out 不再探网络，直接重试
node scripts/install.mjs --uninstall            # 只摘掉覆盖行，依赖和 bundle 选择保留
```

bundle 模式下脚本写的是 `- id: llm-retry-upstream-400 / name: dsh-llm-retry-upstream-400` 的**覆盖行**（patch 层按 id 命中已有行、`config` 整体替换，所以不会二次 insert，也不会 `already queued`）。

### 方式二：直接写成 `file:` URL 行（零依赖、零网络）

不用装包，直接把仓库当模块导入：

```powershell
node scripts/install.mjs --mode file --dry-run
node scripts/install.mjs --mode file
```

这条行是 `name: 'file:///E:/mygit/dsh-llm-retry-upstream-400/lib/index.js'`。优点是不进 `node_modules`、不动 lockfile；代价是仓库移动/改名后行会失效，需要重跑脚本。

Desktop profile 默认开启 HMR，保存 patch 后运行中的实例会重新组合并加载；如果没生效，重启 DSH。

### 装完怎么确认

```powershell
dsh --profile desktop --dump-config | Select-String 'llm-retry-upstream-400' -Context 0,40
```

`--dump-config` 与真正启动走的是同一套组合算法，所以 dump 里出现且只有一行 `llm-retry-upstream-400`，就等于启动时会挂载同一行（config 值以上面这条覆盖行为准）。

没有 `dsh` CLI 时看两处等价证据：

- **插件**页里出现 `dsh-llm-retry-upstream-400` 这一行且状态为启用——它来自 bundle 自己的补丁层，说明组合已经把这条 insert 拼进去了；
- profile 的 `package.json` 里 `dependencies` 有 `link:` 依赖、`dsh.profile.bundles` 里有包名，`node_modules/dsh-llm-retry-upstream-400` 是指向 checkout 的符号链接。

### 装不上时怎么排查（0.2.1 修复的坑）

从 GitHub 装本包时会看到这样一段失败，安装随即结束，profile 里的这条依赖被摘掉：

```
node_modules/dsh-llm-retry-upstream-400 install$ node scripts/install.mjs
node_modules/dsh-llm-retry-upstream-400 install: Error: Cannot find module
  'C:\Users\...\.dsh\profiles\desktop\node_modules\dsh-llm-retry-upstream-400\scripts\install.mjs'
[ELIFECYCLE] Command failed with exit code 1.
```

原因有两层，缺一不可地同时成立才会报错：

1. `package.json` 的 `scripts` 里写了 `"install": "node scripts/install.mjs"`——这是 npm/pnpm 的安装期生命周期钩子，`pnpm add` 一个依赖时会自动执行；
2. `files` 只列了 `lib/index.js`、`cordis.patch.yml`、`README.md`，而 pnpm 装 git / tarball 依赖时是靠 `files` 打包的，包里因此没有 `scripts/install.mjs`。

于是钩子去找一个根本不存在的文件 → `MODULE_NOT_FOUND` → 安装失败。**修法不是把钩子保留下来再补文件，而是删掉钩子**：bundle 的补丁层已经由 `dsh.bundle.patch` 声明，装包阶段没有任何脚本需要跑。0.2.1 起：

- 安装期脚本全部移除（`npm run patch` / `npm run patch:remove` 替代，只在需要写覆盖行时手动跑）；
- `files` 补上 `scripts`，装好的副本里也能直接跑调参脚本；
- 顺带删掉了从未在运行时 import 的 `peerDependencies: @deepseek-ai/cordis`——它只会让 pnpm 打出 `[WARN] Issues with peer dependencies found`（profile 是 `autoInstallPeers: false`，cordis 从 DSH 安装目录解析，profile 的依赖图里本来就没有它）。

另外还有两处历史残留值得清掉：

- 之前为了让它“跑起来”，可能在 profile 的 `pnpm-workspace.yaml` 里加过 `allowBuilds` 条目（本插件不需要任何 build script）。这条留着无害但会一直指向旧 tarball 的 commit，建议删掉；
- 失败的安装会在 profile 里留下半截状态。确认 `package.json` 的 `dependencies` 与 `dsh.profile.bundles` 里都没有 `dsh-llm-retry-upstream-400`，再重新安装。

## 配置

### 顶层

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后插件只记一条 info 日志，不注册监听器。 |
| `prepend` | `true` | 监听器排在 `dsh-llm-retry` 之前；`false` 则排在其后。 |
| `delayMs` | `5000` | `upstream-400` 规则的重跑前等待，`0` 表示立即重跑。 |
| `maxRetries` | `12` | `upstream-400` 规则的重试上限，`0` 表示不重试。 |
| `statuses` | `[400]` | `upstream-400` 参与的 HTTP 状态码；空数组不按状态过滤。 |
| `codes` | `['INVALID_REQUEST']` | `upstream-400` 参与的失败码；空数组不按码过滤。 |
| `matchPattern` | `upstream\s+error\s*\(\s*request\s*id` | `upstream-400` 的正则源串。 |

### `concurrencyLimit`

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后并发上限不再被本插件接管（会落回 `dsh-llm-retry` 的短退避）。 |
| `delayMs` | `60000` | 重跑前等待（一分钟）。对端腾出并行槽位通常在秒级，但按分钟等一次比毫秒级连撞更省配额。 |
| `maxRetries` | `8` | 重试上限（≈ 8 分钟）。 |
| `statuses` | `[]` | 可选的状态码白名单；**默认空 = 不看状态码**。 |
| `codes` | `[]` | 可选的失败码白名单；**默认空 = 不看失败码**。 |
| `matchPattern` | 见下 | 并发上限文案的正则源串。 |

默认 `matchPattern` 覆盖这些写法（大小写不敏感）：

```
concurrency limit exceeded            provider concurrency cap reached
too many concurrent requests          maximum concurrent requests reached
concurrent requests limit (10)        并发数已达上限
您的并发数已超过限制                    已达并发上限
```

它**不会**误吞别的形态：`rate limit exceeded`（普通限流）、`upstream error (request id`、`Request timed out`、`500: internal error` 都不匹配，仍由各自规则接管。

### `idleTimeout`

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后 idle 超时不再被本插件接管。 |
| `delayMs` | `10000` | 重跑前等待。 |
| `maxRetries` | `12` | 重试上限。 |
| `codes` | `['TIMEOUT','TRANSPORT','PI_AI_ERROR']` | 参与匹配的失败码；空数组不按码过滤。 |
| `matchPattern` | `idle[\s_-]*time[\s_-]*out` | 匹配 `pi-ai stream idle timeout after 300000ms`。 |

### `requestTimeout`

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后 `Request timed out` 不再被本插件接管。 |
| `delayMs` | `60000` | 重跑前等待（一分钟）。 |
| `maxRetries` | `10` | 重试上限。 |
| `codes` | `['TIMEOUT','TRANSPORT','PI_AI_ERROR']` | 参与匹配的失败码。 |
| `matchPattern` | `request[\s_-]*tim(?:e|ed)?[\s_-]*out` | 匹配 `Request timed out` / `request timeout`。 |
| `probe` | `true` | 等待后是否先探网络；探不通就不重试。 |

### `serverError`

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后 5xx 不再被本插件接管。 |
| `delayMs` | `120000` | 重跑前等待（两分钟）。 |
| `maxRetries` | `6` | 重试上限。 |
| `codes` | `['SERVER']` | **消息里读不到状态时**用作回退判定的失败码。 |
| `minStatus` | `500` | 参与匹配的最低状态码。 |
| `maxStatus` | `599` | 参与匹配的最高状态码（必须大于 `minStatus`）。 |

### `networkProbe`

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `method` | `auto` | `auto` / `tcp` / `ping` / `dns`。 |
| `timeoutMs` | `3000` | 单个探测步骤的超时。 |
| `tcpTargets` | `['api.deepseek.com:443','1.1.1.1:443','223.5.5.5:443']` | TCP 探测目标，必须是 `host:port`。 |
| `pingTargets` | `['1.1.1.1','223.5.5.5','8.8.8.8']` | ICMP 目标。 |
| `dnsHosts` | `['www.baidu.com']` | DNS 探测目标。 |

未知键、越界数值、非法正则、非法 `host:port`、`minStatus >= maxStatus` 都会让插件在加载时报错，而不是静默忽略。嵌套节的未知键也会单独报出完整路径，例如 `unknown key "idleTimeout.delay"`、`unknown key "concurrencyLimit.delay"`。

只写顶层那五条旧键时行为完全不变（`delayMs`/`maxRetries`/`statuses`/`codes`/`matchPattern` 仍只作用于 `upstream-400`），新规则按各自默认值生效。

`providerRetryAfterMs`（provider 从 `Retry-After` 头读出的毫秒数）不是配置项，而是失败事实自带的字段：任何一条规则命中时，等待时长都会取 `max(规则 delayMs, providerRetryAfterMs)`；超过 600000ms（10 分钟）的上限则直接放弃重试、交给下游，且不消耗重试预算。

## 与 `dsh-llm-retry` 的关系

`dsh-llm-retry` 是 provider 路由上的重试执行器，策略写在每个 provider 的 `retryPolicy` 里。本插件是同一瀑布流里**排它前面**的补充规则：

- 目标错误码不在 provider 的 `retryableCodes` 里 → `dsh-llm-retry` 会 `next()` 放弃，本插件在它之前就已接手。
- provider 配置成 `mode: always` → 本插件仍先跑；它不认的失败原样 `next()` 下去，由 `always` 策略继续。
- 对 `RATE_LIMIT`/`TIMEOUT`/`SERVER` 这类两边都想要的失败，prepend 保证本插件的分钟级等待优先；想交回 `dsh-llm-retry` 的指数退避，把对应规则 `enabled: false` 即可（并发上限就是典型例子：关掉 `concurrencyLimit.enabled` 后它会退回 `RATE_LIMIT` 的短退避）。
- 也可以不用本插件，直接把 provider 的 `retryableCodes` 加上 `INVALID_REQUEST`、把 `backoff` 调大；代价是所有 400（模型不存在、参数错误等）都会被重试，而且没有一个“探不通网络就不重试”的闸门。

## 验证

```powershell
# 打包契约：files 覆盖运行时文件、无安装期脚本、零运行时依赖（7 项）
node test/package.test.mjs

# 单元测试：默认值、规则分类、各自预算、网络探测策略、取消、卸载、非法配置（36 项）
node test/plugin.test.mjs

# 集成测试：在真实 Cordis 运行时上挂载插件并派发 agent/request-error 瀑布流（12 项）
node test/integration.test.mjs

# 三者连跑
npm test

# 校验 patch 文件结构（需要 ref/js-yaml，随仓库提供）；bundle / file 两种行都认
node scripts/validate-patch.mjs "$env:DSH_PROFILE_DIR\cordis.patch.yml" --expect-row
```

`ref/` 是从本机 DeepSeek Harness 安装包里抽出的 Cordis / js-yaml 副本，只供离线测试使用，不参与插件运行；插件自身零运行时依赖（网络探测只用 Node 内置的 `node:net`、`node:dns`、`node:child_process`）。想重新抽取时用 `tools/asar.mjs`。

真实环境验证：出现对应错误后，运行日志里会出现下列之一，同一轮次在等待后重新发起请求。

```
llm-retry-upstream-400: upstream 400 from provider "yjs" at turn 1 step 1; retry 1/12 in 5000ms
llm-retry-upstream-400: provider concurrency limit from provider "yjs" at turn 1 step 1; retry 1/8 in 60000ms
llm-retry-upstream-400: pi-ai stream idle timeout from provider "yjs" at turn 1 step 1; retry 1/12 in 10000ms
llm-retry-upstream-400: request timed out from provider "yjs" at turn 1 step 1; retry 1/10 in 60000ms, the network probe gates the retry
llm-retry-upstream-400: server-side failure from provider "yjs" at turn 1 step 1; retry 1/6 in 120000ms
llm-retry-upstream-400: network reachable via tcp api.deepseek.com:443; retrying the request-timeout failure
llm-retry-upstream-400: network probe failed after the 60000ms wait (tcp api.deepseek.com:443 → fail, ping 1.1.1.1 → fail, dns www.baidu.com → fail); delegating the failure without retrying
llm-retry-upstream-400: provider asked to wait 3600000ms for the concurrency-limit failure of provider "yjs", beyond the 600000ms ceiling; delegating instead of retrying
```

## 文件结构

| 路径 | 作用 |
| --- | --- |
| `lib/index.js` | 插件本体（纯 ESM，零依赖）：配置校验、五条规则、可取消等待、网络探测、重试决策 |
| `package.json` | 包身份 + `dsh.bundle.patch` 声明——插件管理器据此把它当成可安装的组合包；不含安装期 lifecycle 脚本 |
| `cordis.patch.yml` | bundle 层：安装后被 app-boot 拼进组合的那一条 insert 行（按包名解析） |
| `scripts/install.mjs` | 手动写/摘 profile patch 层的受管块（`npm run patch`）；自动识别 bundle 模式（覆盖行）与 file 模式（`file:` URL 行），自动备份。**不是**安装期钩子，装包时不会执行 |
| `scripts/validate-patch.mjs` | 离线校验 patch 结构与插件行（bundle 行与 file 行都校验）；配置校验直接调用插件自己的 `normalizeConfig`，schema 不会与运行时脱节 |
| `test/package.test.mjs` | 打包契约测试（7 项）：`files` 覆盖运行时文件、无安装期脚本、零运行时依赖 |
| `test/plugin.test.mjs` | 单元测试（36 项） |
| `test/integration.test.mjs` | 真实 Cordis 运行时集成测试（12 项） |
| `tools/asar.mjs` | 从 `app.asar` 列举/抽取参考文件的小工具 |

## 已知边界

- 只在 agent loop 的步骤边界重试；直接调用 `ctx.llm.stream()` 的消费者仍是单次尝试。
- 重启进程后重试预算清零（计数保存在内存里），一次崩溃的轮次本来也不会被恢复执行。
- 匹配的是消息文本、失败码与状态码；网关若改变错误文案，需要调整对应的 `matchPattern`。`concurrency-limit` 尤其依赖文案：它只认“并发”语义，普通限流（`rate limit exceeded`）不在其中，需要时把它的 `matchPattern` 扩写或改用 `codes`/`statuses` 收窄。
- `concurrency-limit` 是“等一分钟再试”，不是排队：provider 若把并发上限和长恢复窗口一起给出，本插件按 `providerRetryAfterMs` 取较大值等待，但最长只等到 10 分钟；超过就放弃，让失败的轮次正常收尾。
- 反过来说，provider 的 `Retry-After` 小于规则 `delayMs` 时不会被采纳（取较大值），所以并发上限永远至少等一分钟；觉得太久就把 `concurrencyLimit.delayMs` 调小。
- `server-error` 覆盖 5xx 全段，包含 `504`；若某个 provider 用 5xx 表达不可重试的语义，把该规则关掉或用 `minStatus`/`maxStatus` 收窄。
- 网络探测只回答“本机能不能上网”，不判断**目标 provider 是否可达**；需要更强的判断就把 `tcpTargets` 换成 provider 的域名与端口。
- `ping` 策略依赖系统 `ping` 二进制（Windows 用 `-n/-w`，POSIX 用 `-c/-W`）；容器里没有 `ping` 时该策略恒为 fail，`auto` 会自动落到 TCP/DNS。
- `lib/index.js` 为纯 ESM、无运行时依赖；`file:` 模式的行在仓库移动或改名后失效（重跑脚本即可），bundle 模式则是 `link:` 依赖，仓库移动后需要重新 `add`/`install` 一次。
- 仓库以 `link:` 装进 profile 时，宿主会把它当成本地包；改 `lib/index.js` 需要重启 DSH 才会加载新代码（HMR 只重载 patch 与 bundle 组合，不重载已导入的模块实例）。
- 把本包当 bundle 装进 profile 后，bundle 层与 patch 层各提到一次同一个 id 时，**patch 层必须是覆盖行**（`id` + `name` + `config`，不含 `insert`）；再 insert 一次会让该 id 在组合里出现两次。
- GitHub（`github:owner/repo`）安装与本地目录安装不是同一条路：前者按 `files` 打包再解包，`ref/`、`test/`、`tools/` 不会进包，只有 `lib/index.js`、`cordis.patch.yml`、`scripts/`、`README.md` 和 `package.json` 会；后者是 `link:` 符号链接，checkout 里有什么就能用什么。想跑测试就从 checkout 跑，不要指望装的副本里有 `test/`。
- 装包阶段（pnpm）只认 `package.json` 里那几个生命周期脚本名。`patch` / `patch:remove` 是普通脚本，`pnpm add` 不会执行；需要写覆盖行时得自己手动跑一次。
