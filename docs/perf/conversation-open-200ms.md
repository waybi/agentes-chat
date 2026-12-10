# 会话打开 200ms 优化方案

- 状态：v11，review 004 修复；review 005、review 006 均判“有条件通过”（私聊 p95 208.2 未严格过线），review 007 判“通过、无阻断”。review 006 的应修 1–7 已全部修完（1/2/3/7 见 D.15，4/5/6 是本行与下文的订正）；review 006 剩下的建议 2/3/4/5 与 review 007 的应修 1/2、建议 1/2/3/5/6 见 D.16；独立审查的应修 1 见 D.17。v10 的 A 层不是稳定通过：18:27 的 20 样本私聊 p95 211.6、话题 p50 259.1 未过，18:38 的 20 样本五条全过；两次都压线。v11 把首帧从 10 行降到 4 行、话题面板也按首帧窗口挂载、列表不可滚动时自动揭示并补旧页，修掉 PGlite 低队列连续优先和补账把缓存写入当成已读。性能分支 `perf/conversation-open-200ms` 已合并 main `1c17edac60` 并推 origin；审查修复在 `fix/open-review-004`（`a29d6e4e2c`、`bd18b0123d`、`a8915f2111`、`9c17867def`、`95bc411f53`、`3a84597989`、`66510bfc9a`、`250fcc9567`、`bf688eb630`、`2d3b8bfcdb`、`fd33a74553`、`85ccb0a637`，本批 `69f5352e16`、`71a550ee5e`、`1688cb6f93` 与这份文档），2026-12-10 已合并 main。独立审查判“有条件通过”，应修 1 已修，见 D.17。4310/4311 的读数是 12-09 在上一台工作机上实测的（4310 = `7a2934ec8a`，12-09 19:57 启动，dist 入口 `main-CcylbYrK.js`，服务端/网页一致；4311 已停）；12-10 换到 Mac mini 后本机 4310/4311 都没有监听，旧实例未再核对
- 日期：2026-12-07（v1–v7）；2026-12-08（v8、Phase 0 复测、v9、v10、v11）；2026-12-09（review 005、006 的应修与文档）；2026-12-10（review 007 的应修与建议，D.16）
- 代码基线：`0.1.27`，`main`（含本机自定义改动）
- 目标环境：自部署单机（桌面端 → `127.0.0.1:<port>`），PGlite，`SERVER_ROLE=all`
- 相关决策：ADR 0268（首屏一次读取）、ADR 0029（Threads）、ADR 0128（任务管理器）

> 术语：本文的“频道”指 channel，“私聊”指 DM，“话题”指 thread（`?thread=` 打开的线程面板）。“打开”指从点击侧栏/时间线到首屏最后一行消息完成绘制。

## 0. 结论

### v10 收口（历史；2026-12-08，20 样本）

下表是 18:38 那一次。18:27 的同一构建、同一副本另有一次 20 样本没有过：私聊 p95 211.6、话题 p50 259.1（`open-final-2026-12-08.json.json`）。两次都压线，不能据此称“稳定通过”，review 004 因此判了阻断。数据（`perf-out/open-final2-2026-12-08.json.json`，`--runs 20 --toggle 20`，4311 副本）：

| 场景 | n | p50 | p95 | 点击→请求 | 请求→响应 | 响应→行 | 首屏前请求 | 最长任务 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| channel-settled | 20 | 114.7ms | **123.8ms** | 74.5ms | — | — | 11 | 138ms |
| dm-settled | 20 | 184.5ms | **199.6ms** | 26.9ms | 101ms | 50.6ms | 16.2 | 62ms |
| thread-cold | 20 | **249.4ms** | 287.4ms | 38.1ms | 122ms | 90.7ms | 11.4 | 99ms |
| thread-settled（记录） | 20 | 251.4ms | 275.7ms | 39.5ms | 123.3ms | 88.5ms | 11.3 | 95ms |
| toggle | 20 | 123ms | 140.1ms | 104.7ms | — | — | 3.7 | 175ms；关闭 p95 86.4ms |
| panel-nav | 10 | 178ms | 187ms | — | — | — | 0 | — |

对照上一轮（`open-10rows-2026-12-08.json`）：私聊 p50 189.7 / p95 197.4、话题 p50 268.1 / 270.6、频道 115 / 123.2、toggle 120.5 / 141。两轮同机同副本，差异是最后一次把单话题 header 也放进高优先级；`thread-cold` 从 268 回到 249。`thread-settled` 是同一话题关后再开，不属“首次打开”，A 层只作记录；它 251.4ms 与 250ms 线差 1.4ms，在 20 样本的采样波动内。

**A 层判定（仅指 18:38 这一次）**：频道空闲首击、私聊空闲首击、连续开关（含关闭与长任务）、话题首次打开、面板导航五条都在门槛内。`dm-cold` 169.2 / 178.9、`channel-cold` 95.9 / 100.2 只记录。私聊首屏 10 行在 1440×900 下由真实消息填满，没有空屏（`/private/tmp/agentes-phase0/dm-open-10rows.png`，非仓库产物；v11 已改 4 行）。两次基准不能支持“稳定通过”：私聊 199.6 与 211.6、话题 249.4 与 259.1，都在门槛线附近。

### v11 review 004 修复与 4 行复跑（2026-12-08）

review 004 判“不通过”的三条阻断，处理如下：4310 的旧服务端/新网页混搭在 20:25 重启后消失；21:26 又用 fix 分支重建网页，形成新的混搭，收尾时从 main `1c17edac60` 重新构建 `apps/web/dist`，入口 `main-B2rwai-f.js`，服务端/网页恢复一致；A 层只在两次运行中的一次成立，本轮文档已同时记录 18:27 的失败；短消息会话翻不上去的问题，用“首帧后列表不可滚动就自动揭示/补旧页”解决，代码在 `ChannelPage.tsx`，尚未在真实短会话里复现。

应修也一并处理：`dbLane` 加“low 只优先一次”和顺序测试；`catchUpChannel` 改用 `fetchStatus` 判断在途读，缓存写入不再冒充补账；本批 6 个文件过 biome；手机端与网页共用 `MESSAGES_PAGE=30`，只跑了 `chat-speed` 12 项，未做手机首屏实测。

首帧从 10 行降到 4 行；话题面板不再直接整段挂载，也走首帧窗口。20 样本（`perf-out/open-review004-4rows-20.json`，4311 副本，机器负载约 8，非静窗）：

| 场景 | n | p50 | p95 | 点击→请求 | 请求→响应 | 响应→行 | 首屏前请求 | 最长任务 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| channel-settled | 20 | 102ms | **119ms** | 69.5ms | — | — | 10 | 131ms |
| dm-settled | 20 | **160.4ms** | **208.2ms** | 29.5ms | 102.8ms | 28.3ms | 14.6 | 64ms |
| thread-cold | 20 | **188ms** | 232.7ms | 37.8ms | 123.9ms | 25.3ms | 5.6 | 87ms |
| thread-settled（记录） | 20 | 222.1ms | 248ms | 44ms | 143.7ms | 27.2ms | 5.4 | 117ms |
| toggle | 20 | 53.8ms | **57.6ms** | 45ms | — | — | 3.3 | 99ms；关闭 p95 92.1ms |
| panel-nav | 10 | 200ms | 222ms | — | — | — | 0 | 10/10 第一次即导航 |

读数：

- **过 A 层**：频道 p95 119ms；toggle p95 57.6ms、关闭 92.1ms、长任务 99ms；话题首次 p50 188ms、长任务 87ms；面板 10/10。
- **未过 A 层**：私聊 p95 208.2ms，比门槛高 8.2ms。20 条里只有 2 条超过 200（208、210），p50 已从 v10 的 184.5 降到 160.4。同一构建的 10 样本（`open-review004-4rows`）私聊 p95 197.6ms，说明差距在采样与负载边缘，但这次 20 样本不能算通过。
- **首帧 4 行的实际效果**：私聊 1440×900 首屏由 3 条长消息填满，话题面板由 2 条回复填满，没有空屏（`/private/tmp/agentes-phase0/dm-open-4rows.png`、`thread-open-4rows.png`，非仓库产物）。话题 `响应→行` 从 v10 的 90.7ms 降到 25.3ms，是首帧窗口的直接结果。
- **短列表自动补页**有 12 项测试在跑这条路径（`apps/web/test/channel-open.test.tsx`：2 条纯函数判据，加短首页补一页并挂出最早行、失败后先退避、连续失败三次后停手并等人、列表读回来后再给几次、trim 后不重读、滚回底部后可滚才丢旧页、不可滚仍保留、跳转到别处后 trim 可丢旧页、同帧两次只读一页、手动上滑失败不触发放弃），但尚未在真实短会话里复现：现有频道/话题的已加载内容都高于列表高度，浏览器里的这条路径没有触发。只能确认长会话不被它拖慢。

当晚还跑过几组未进主表的对照（都在 4311；负载约 8，最后一行那次约 9）：

| 配置 | 数据 | n | 私聊 p50 | 私聊 p95 | 处理 |
| --- | --- | --- | --- | --- | --- |
| 8 行 | `open-review004.json` | 20 | 185.5ms | 243.2ms | 未采用 |
| 8 行 | `open-review004b.json` | 20 | 185.2ms | 230.6ms | 未采用 |
| 8 行 | `open-review004-8rows.json` | 10 | 173.7ms | 188.9ms | 样本少，只作趋势 |
| 4 行 + `MESSAGES_PAGE=20` | `open-review004-4rows-page20.json` | 20 | 157.3ms | 236.9ms（max 362.4ms） | 有离群，未采用 |
| 话题面板首帧窗口（`FIRST_ROWS` 仍 10） | `open-window-thread-1.json.json` | 20 | 189.9ms | 214.8ms | 负载约 9，未采用 |

所以当晚私聊 p95 不是单点 208.2：20 样本在 8 行、4 行、page20 下分别是 243.2、230.6、208.2、236.9，话题面板首帧窗口（`FIRST_ROWS` 仍 10、负载约 9）那次是 214.8；10 样本是 188.9、197.6。4 行的 p50 最低（160.4），但 p95 仍受负载与采样影响。page20 是 `messages?limit=20` 的另一次配置试验，不能和 4 行 30 条同口径合并。

三行 8 行是同一个构建：12-08 21:26 把 `FIRST_ROWS` 从 10 改成 8 后重建 `apps/web/dist` 并重启 4311 副本，直到 22:0x 改成 4 行并再次重建之间没有再构建过。`open-review004-8rows`（21:40，10 样本）的私聊 `响应→行` p50 是 45.0ms，`open-review004`（21:50）与 `open-review004b`（22:03）两次 20 样本是 50.6ms 与 50.2ms，这 5ms 左右是负载与样本的差异（21:40 那次 load 约 11–13，21:50 那次约 6.7），不是构建不同；v10 那次 10 行构建的 `响应→行` p50 恰好也是 50.6ms，纯属巧合，不能据此说这两份是 10 行。

本节之后 §0 的 v3–Phase 0b 各段是历史记录，按当时口径读；最新判定以本节和 §1 为准。

该部署存在可复现的性能问题，但瓶颈不在 SQL 本身：单接口空载只有 20–60ms，数据量也不是主因（1,794 条消息、88 个频道）。真正拖慢一次打开的是四件事叠在一起：

1. **首屏一次挂载 100 条消息**，并带起大量卡片读取（`include=cards` 只预置最新 40 个文件；已预置的 live 卡片因 `useArtifact` 头部读取 `staleTime: 0`，挂载时仍会后台重读），同时产生 481–625ms 的主线程长任务；
2. **一次打开会发 30+ 个请求**，而 PGlite 是严格单连接串行，所有请求互相排队；
3. **线程面板会再挂载一个完整 `ChannelPage`**，话题首次打开还要等回复列表（频道缓存里只有 root），`useThreadMission` 对没有 mission 的线程也会请求；
4. **侧栏被全窗口遮罩盖住**，面板开着时点侧栏，第一次点击只关闭面板、不导航，表现为“点不动、要点两次”。

### v3 实施后的实测（同一数据库副本、生产构建）

| 场景 | p50 | p95 | 首屏前请求 | 最长任务 |
| --- | --- | --- | --- | --- |
| 频道（整页冷启后点开） | 238ms | 263ms | 17 | 73ms |
| 频道（会话内切换，热） | 105ms | 109ms | 8 | 120ms |
| 私聊（冷启） | 139ms | 141ms | 21 | 115ms |
| 私聊（热） | 133ms | 134ms | 9 | 147ms |
| 话题（首次打开） | 196ms | 197ms | 12.4 | 70ms |
| 话题开→关→再开 | 98ms | 109ms | 8.6 | 127ms |
| 关闭话题 | — | 123ms | — | — |
| 面板开着点侧栏 | 322ms（第一次点击即导航） | 325ms | — | — |

结论：**重复打开/关闭已经达标**（开 98–133ms、关 p95 123ms、不再丢第一次点击）；**私聊与话题首次打开达标**；**频道“整页冷启后第一次点开”仍差 38ms（238ms）**，差在路由分包解析与首屏 100 行的挂载，见附录 D 的未完成项。

### v4 实施后的实测（P1-0 / P1-4 / P0-4 合入后）

同一副本、生产构建、`runs=3`、`toggle=8`（`perf-out/p1-2026-12-07c.md`）。注意：正式实例同时在跑 agent 任务，跨时段的两轮数字不能直接相减；下表只代表这一轮的绝对表现。

| 场景 | p50 | p95 | 首屏前请求 | 最长任务 |
| --- | --- | --- | --- | --- |
| 启动后空闲，第一次点频道（新增场景） | **134ms** | 135ms | 12 | 55ms |
| 频道（整页冷启后立刻点） | 286ms | 286ms | 12.7 | 84ms |
| 频道（热） | 113ms | 114ms | 7 | 116ms |
| 私聊（冷启） | 254ms | 253ms | 19.7 | 76ms |
| 私聊（热） | 134ms | 134ms | 5 | 147ms |
| 话题（首次） | 242ms | 242ms | 11.7 | 79ms |
| 话题开→关→再开 | 113ms | 116ms | 4.3 | 144ms |
| 关闭话题 | — | 74ms | — | — |
| 面板开着点侧栏 | 259ms（第一次点击即导航） | 262ms | — | — |

**v4 读法（对照）**：

- **人手实际的第一击（应用已启动、空闲）是 134ms**，已经在 200ms 内。新增的 `channel-settled` 场景就是为它量的：加载完成后等 2.6s（等 app 自己的近期会话预取跑完）再点。
- “整页冷启后 600ms 内立刻点”仍是 286ms。它和 v3 的 238ms 不是同一时段的对照：这一轮副本启动后立即排了 24 个反思任务、正式实例也在跑 agent，PGlite 的单连接被后台占着；同轮的 `首屏前请求` 从 17 降到 12.7，说明围栏有效，但每个请求变慢了。
- 真正剩下的天花板是**启动期的请求队列**（见 R2/P1-1、P1-3），不是渲染：`channel-settled` 与 `channel-warm` 的长任务仍在 55–116ms，来自 markdown/卡片而不是行数。

### v5 实施后的实测（分包预热 + 剩余围栏）

`runs=3`、`toggle=4`（`perf-out/p1e-2026-12-07.md`）。新增 `dm-settled`、`thread-settled`：应用启动并空闲 2.6s 后，人手真实的一次点击。

| 场景 | p50 | 首屏前请求 | 最长任务 |
| --- | --- | --- | --- |
| 频道，启动后空闲首击 | 100ms | 10 | 138ms |
| 频道（整页冷启后立刻点） | **89ms** | 10 | 205ms |
| 频道（热） | 112ms | 6 | 128ms |
| 私聊，空闲首击 | **142ms** | 15 | 119ms |
| 私聊（冷启立刻点） | 307ms | 17 | 82ms |
| 话题，空闲首击 | 227ms | 11.3 | 92ms |
| 话题（冷启立刻点） | 235ms | 11 | 90ms |
| 话题开→关→再开 | 112ms | 5.3 | 141ms |
| 关闭话题 p95 | 69ms | — | — |
| 面板开着点侧栏 | 264ms（第一次点击即导航） | — | — |

**v5 读法**：

- **频道冷启已达标，甚至快于热开**：侧栏在 idle 时用 `router.preloadRoute` 预读第一个频道的路由（含 613KB 的 `ChannelPage` 分包）与 messages，点击时只剩渲染。这是 v5 最大的一笔。
- **私聊空闲首击 142ms**，达标；冷启立刻点 307ms，仍是启动期请求队列（models、desktop、scopes、runs、cards 等 17 个）挤在单连接上。
- **话题 227–235ms，仍差 25–35ms**：面板打开时读 `threadInfo` + 200 条回复 + 4 个 artifact 版本 + read/reactions，P1-1 聚合或 P1-2 轻量化才能再降。
- 同一实例在不同时段的数字波动很大（冷启场景曾测到 286–430ms），正式实例上跑着 agent 时尤其明显；上表是同一轮内的相对可信值，绝对值按区间看。

v3 的主要空间换时间手段有两条：一是把页面级查询的围栏从“页面首帧”推到“消息行首帧”（`rowsPainted`），让 `messages` 独占 PGlite 的单连接；二是侧栏面板改非模态、关闭不再等路由回退。首屏仍保留 100 条（按评审决策），所以渲染成本只降了目录与卡片读取，没有做窗口化。

### Phase 0 复跑（2026-12-08 01:38–01:49，20 样本）

构建：`c1123056e6` 的干净 worktree（不是带未提交改动的开发工作区），隔离副本 `127.0.0.1:4311`，`--runs 20 --toggle 20`，数据是 12-08 凌晨的生产快照（与 v5 那轮的副本不是同一份）。测时机器 load average 6.6–10.1（WindowServer 43%、浏览器渲染 24%、正式实例约 10%），所以绝对值偏高，看同轮比例与“是否回归”，不当作最终验收。

| 场景 | n | p50 | p95 | 点击→请求 | 请求→响应 | 响应→行 | 请求(绘制前) | 最长任务 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| channel-settled | 20 | 113ms | 145ms | 86ms | — | — | 10 | 206ms |
| channel-cold | 20 | 102ms | 120ms | 78ms | — | — | 10 | 181ms |
| channel-warm | 20 | 115ms | 130ms | 25ms | — | — | 6 | 177ms |
| dm-cold | 20 | 669ms | 950ms | 20ms | 568ms | 83ms | 23.1 | 128ms |
| dm-warm | 20 | 136ms | 155ms | 24ms | — | — | 3 | 177ms |
| dm-settled | 20 | 348ms | 467ms | 24ms | 229ms | 81ms | 22.9 | 168ms |
| thread-cold | 20 | 270ms | 393ms | 42ms | 130ms | 96ms | 11.3 | 137ms |
| thread-settled | 20 | 272ms | 409ms | 46ms | 139ms | 93ms | 11.2 | 168ms |
| panel-nav | 10 | 172ms | 188ms | — | — | — | 0 | — |
| toggle | 20 | 149ms | 236ms | 131ms | — | — | 4.2 | 314ms；关闭 p95 98ms |

读数（按 §1 的 A 层逐条）：

- **通过（A 层门槛）**：频道空闲 p95 145ms；面板开着点侧栏 10 次第一次即导航。
- **未通过（A 层门槛）**：私聊空闲 p95 467ms（门槛 200）；toggle p95 236ms（门槛 200）、关闭 p95 98ms 达标、最长任务 314ms（门槛 200，20 条全部 ≥163ms）；话题 p50 270ms / 272ms（门槛 250）、thread-settled 最长任务 168ms（门槛 150）。toggle 的 20 条样本里，“点击→第一个请求”都超过 80ms、中位数 131ms，149ms 的打开耗时大部分发生在请求发出之前，按 §7 决策门第 3 条属于点击处理本身，不是等待。
- **只记录、不作判定**：频道/私聊各场景的最长任务（频道 206 / 181 / 177ms，私聊 168 / 177 / 128ms）；冷启动的跟踪值 channel 102/120、dm 669/950（p50 ≤300 里私聊明显未达，等 P0-4b）；thread-cold 的 270/393 同时受话题门槛约束，不重复算。
- 与 v5 的比例要按场景拆：频道 1.1×、话题 1.2×、toggle 1.3×、私聊空闲 2.45×、私聊冷启 2.2×，不是统一的 1.2–2 倍。频道首屏前请求还是 10 个，话题 11.2 个；私聊两轮请求种类相同（29 类，单次 32→33 个，只多一个 messages），首屏前从 15 涨到 22.9 是因为消息行出现得更晚、更多请求落进首屏窗口，不是请求变多。所以“先减请求数”不是这一轮私聊未通过的解法，更像等待被负载拉长，要等静窗复跑确认。
- **所以 A 层本轮不算通过，也不能算失败**：机器负载与数据都变了，需要在安静窗口、对最终构建重跑一次。频道与面板导航已经稳定，私聊、toggle、话题要看重跑；话题这一轮也不能据此判定是否回归。

决策门（§7）：话题三段是点击 45ms、请求→响应 139ms、响应→行 93ms（各段中位数）。这一轮只能算“指向等待最大”，不能当定论：第二段取的是“行出现前最后一个响应”，不区分它属于哪个请求，也包含响应回来后主线程被占用、处理被推迟的时间；而“等待里最大的一笔是首屏 `messages`、单次约 150ms”只有一次时间线采样。待静窗复跑后，按 §7 的四条路确定方向。若结论不变，P1-1 必须连同“首屏只返 30 条、卡片只覆盖这 30 条”一起做——只合接口、不减返回体，省不出那 150ms。

### Phase 0b 静窗复跑（2026-12-08 14:32–14:42，20 样本）

构建仍是 `c1123056e6` 的干净 worktree，同一副本、`--runs 20 --toggle 20`。测时 load average 1 分钟 3.14、5 分钟 4.06，4310 事件循环 p99 8–12ms，没有 agent 在跑；比 Phase 0 的 6.6–10.1 安静，仍包含基准自身的浏览器与副本开销。

| 场景 | n | p50 | p95 | 点击→请求 | 请求→响应 | 响应→行 | 请求(绘制前) | 最长任务 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| channel-settled | 20 | 107.5ms | 114.1ms | 80.6ms | — | — | 10 | 125ms |
| channel-cold | 20 | 89ms | 98.3ms | 69.1ms | — | — | 10 | 148ms |
| channel-warm | 20 | 117.3ms | 124.1ms | 26.5ms | — | — | 6 | 143ms |
| dm-cold | 20 | 462.2ms | 569.8ms | 17.5ms | 373.5ms | 70.9ms | 22.3 | 74ms |
| dm-warm | 20 | 126.8ms | 136.3ms | 28.2ms | — | — | 3 | 146ms |
| dm-settled | 20 | 294.3ms | 323.9ms | 27.4ms | 194.9ms | 67.8ms | 22.7 | 79ms |
| thread-cold | 20 | 240.6ms | 313.2ms | 38.7ms | 116.9ms | 85.6ms | 11.4 | 126ms |
| thread-settled | 20 | 241ms | 257.5ms | 40.1ms | 111.2ms | 90.8ms | 11.2 | 115ms |
| panel-nav | 10 | 171ms | 182ms | — | — | — | 0 | — |
| toggle | 20 | 121.7ms | 137.6ms | 104.2ms | — | — | 3.9 | 185ms；关闭 p95 87.6ms |

读数（按 §1 的 A 层）：

- **通过**：频道空闲 p95 114ms；toggle p95 138ms、关闭 p95 88ms、每次点击都生效、打开期间最长任务 185ms（≤200）；话题首次打开 p50 241ms（≤250）、最长任务 126ms（≤150）；面板开着点侧栏 10/10 第一次即导航。
- **未通过**：私聊空闲 p95 324ms（门槛 200）。这是 A 层唯一的缺口。
- **只记录**：冷启动 channel 89/98、dm 462/570（私聊冷启仍明显高于 300 的跟踪线，等 P0-4b）；话题 p95 257ms 挂在 B 层。
- 私聊的 `请求→响应` 194.9ms 是全部场景里最长的一段；首屏前仍有 22.7 个请求。与 Phase 0 的 348ms 比，这一轮整体变快是机器安静带来的，不能据此说代码变好。
- 话题这一段“请求→响应 111ms + 响应→行 91ms”两段都超过 100ms，按 §7 不是单一方向：等待与渲染都要看。

### Phase 2 第一步：私聊的重复整页读（2026-12-08）

按决策门先查私聊的等待。时间线抓到的第一条证据：一次私聊打开里，同一个 `messages?limit=100&include=cards` 被发了两次——一次是路由 loader / 页面自己的查询，另一次来自实时订阅确认时的 `catchUpChannel`。两次都是整页读，在 PGlite 的一条连接上前后排着；第二条约 137KB，正好把 `请求→响应` 拉到 ~190ms。

改法（`c3e8fdc4f6`）：`catchUpChannel` 先等已经在飞的列表读，读回来了就把它当作这次补账的答案，不再对同一页发第二次直读；失败或没读到的列表才补读。新增回归测试“catching up: a list already reading when it begins is not read again”。client 全量 2321 个测试、全仓 typecheck、边界检查都过。

复测（`perf-out/phase2a-2026-12-08.md`，20 样本，同一副本）：

| 场景 | p50 | p95 | 请求→响应 | 响应→行 | 请求(绘制前) |
| --- | --- | --- | --- | --- | --- |
| channel-settled | 107.5ms | 112.6ms | — | — | 10 |
| dm-settled | 283.9ms | 312.1ms | 187.1ms | 69.9ms | 22.2 |
| thread-settled | 233.7ms | 290.3ms | 105.1ms | 87.3ms | 11.3 |
| toggle | 115.7ms | 144.6ms | — | — | 3.7 |

私聊只从 294.3 / 323.9 降到 283.9 / 312.1（约 10ms），仍然没过 A 层。于是又试了两项，各跑 20 样本：

- `47fa93e5d9` 订阅补账只读最新 10 条：dm-settled 287.3 / 325.4，没有改善。
- `3bfcb6427e` 订阅补账延后 400ms（避开首屏）：dm-settled 285.7 / 304.6，没有改善，且让重连补账晚 0.4 秒。

两项都回退，分支顶端回到 `c3e8fdc4f6`。结论：重复读确实存在并已去掉（首屏前请求从 22.9/22.7 降到 22.2，流量少一整页），但它不是私聊 284ms 的主因。`请求→响应` 这一列取的是“行出现前最后一个响应”，不区分该响应是否首屏所需；私聊首屏自己的 `messages` 单次约 60–100ms（curl 直测），其余时间落在首屏行渲染与同窗口内其他响应上。要再往下走，得进 P1-1 的 `/open`（把首屏几个读合成一个，并把首屏 messages 降到 30 条、卡片只覆盖这 30 条），不是继续在补账上找。

## 1. 目标与判定口径（v10）

合并门槛分两层。A 层是这个分支合并前必须满足的；B 层是整个项目的目标，由后续分支完成、继续跟踪。v7 把“话题 ≤200ms”也写成本分支的合并条件，但补这一差距的 P1-1 又排在别的分支，等于让本分支永远达不到自己的门槛；v8 改掉。

**A 层：待合并性能分支（`perf/conversation-open-200ms` 已并入 main；本批为 `fix/open-review-004`）的合并条件**

| 指标 | 门槛 | 测量方式 |
| --- | --- | --- |
| 频道空闲首击 | p95 ≤ 200ms（20 样本，取第 19 小值） | `channel-settled` |
| 私聊空闲首击 | p95 ≤ 200ms（20 样本） | `dm-settled` |
| 连续开关同一话题 | 20 次都是重新打开：p95 ≤ 200ms、关闭 p95 ≤ 150ms、每次点击都生效；打开期间最长任务 ≤ 200ms | `toggle`，第 1 次是首次打开，先丢弃 |
| 话题首次打开 | p50 ≤ 250ms；打开期间最长任务 ≤ 150ms（改前 481–625ms，v5 为 92ms） | `thread-cold`；`thread-settled` 是关后再开，只记录 |
| 面板开着点侧栏 | 10 次第一次点击都换 URL | `panel-nav` |

**v11 实测状态（4 行，20 样本，非静窗）**：频道 119、toggle 57.6（关闭 92.1、长任务 99）、话题首次 188（长任务 87）、面板导航 10/10 过；私聊 p50 160.4、p95 208.2，比门槛高 8.2ms，A 层尚未严格通过。v10 的 18:38 一次五条都过，但 18:27 私聊 p95 211.6、话题 p50 259.1 未过，所以两次运行合起来也不能称稳定通过。明细见 §0“v11 review 004 修复与 4 行复跑”、D.12、D.13。

**记录项（不设门槛）**：冷启动（`*-cold`）p50 ≤ 300ms 只作跟踪值，p95 只记录；频道/私聊打开期间的长任务也只记录，不设门槛；`channel-warm`/`dm-warm` 这类在同一次会话里的重复打开同样只记录，A 层没有对应的门槛。

**B 层：项目目标（后续分支，不卡本分支合并）**

| 指标 | 目标 | 归属 |
| --- | --- | --- |
| 话题空闲首击 | p50 ≤ 200ms、p95 ≤ 200ms | P1-1 / 面板拆分 |
| 首屏前请求 | 频道/私聊 1 个、话题 2 个 | P1-1 / P1-2 |
| agent 正在工作时打开 | ≤ 500ms，或 1 秒内给出明确的“服务器忙” | P1-6 之后的余量 |

口径说明：

- 冷启动原来是 ≤200ms（v7）。v8 放宽成 p50 ≤300ms，且不进 A 层表、不作为合并门槛：私聊冷启 307ms 仍算未达，不算通过，P0-4b 补种后复测；话题冷启 235ms 在这条线内。这是明确的放宽，不是口径漂移；已按用户授权由助手定下（见 §11）。
- 连续开关的长任务门槛：v7 写“无 >50ms 长任务”，v5 自己就没做到（toggle 72–141ms），v8 校准为 ≤200ms 并保留，不是删掉；这个 200ms 是 v9 新增的门槛，已按用户授权由助手定下（见 §11）。取法是“与打开窗口重叠的长任务”；点击只能在主线程空出来时发出，所以上一次关闭的任务不会跨进下一次打开，本轮那些 163–314ms 的长任务应看作打开自身的。本轮 20 条全部 ≥163ms、6 条 >200ms、最高 314ms，这条不通过。
- 空闲首击只留 p95 一个数。v7 把 p50 和 p95 都写 ≤200ms，是重复。
- 200ms 只对本机 `localhost`、参考数据集成立；跨公网 RTT 另算，不承诺 200ms。
- “打开”不等于“加载完整历史”。v11 起首页读 30 条、首帧只挂 4 行；其余在绘制后按滚动揭示，短列表会自动补满，完整历史仍靠上滑分页。30 条是首页大小，不是首帧行数。
- “没有卡顿”的理想定义是：点击到下一次可交互不超过 100ms、打开期间没有 >50ms 的主线程任务。现实里频道/私聊打开仍有 130–206ms 的长任务（markdown 与卡片渲染），所以 v8 对话题设 ≤150ms、对连续开关设 ≤200ms 的硬门槛，频道/私聊的长任务只记录；连续点击不丢事件仍然算。

## 2. 现状基线（2026-12-07 诊断）

方法：停服务后对数据目录做一致性快照，用同版本源码起隔离实例（`native.ts --data <副本目录>`，改写 `PORT`、临时 `AGENTES_SECRET`、`TELEMETRY=off`），Playwright 登录后点击测量；正式实例只做健康检查，未写入。副本与隔离实例在测完后删除。

### 2.1 单接口空载

| 接口 | 耗时 |
| --- | --- |
| `messages`（100 条，约 380KB） | 57ms |
| `threads?tab=all` | 56ms |
| `threads/{id}` | 36ms |
| `dms` 列表 | 21ms |
| `channels` | 19ms |

说明：单接口不慢，PGlite 的 SQL 也不是慢查询。数据量为 1,794 条消息、88 个频道。

### 2.2 一次打开的实际表现

| 场景 | 结果 |
| --- | --- |
| 打开一个频道 | 34 个 API 请求；各自耗时合计 6.6s；最后一个请求 843ms 才完成；首屏 0.76–0.80s |
| 打开一个私聊 | 36 个请求；合计 7.2–7.6s；首屏 0.4s（首次 0.94s） |
| 首次打开话题 | 481–625ms 长任务；私聊 509ms 长任务 |
| 面板开着时点侧栏私聊 | 第 1 次点击 1003ms，只关闭面板、URL 不变；第 2 次 217ms 才进入 |
| 20 个并发请求下点开话题 | 820ms（空载热态 126–143ms） |

“合计 6.6s”不是 CPU 跑了 6.6 秒，而是 34 个请求每个都被排队拉长；同一个 `messages` 请求空载 57ms，扇出时变成 137–314ms。

### 2.3 请求来源（按代码路径归类）

| 来源 | 典型请求 |
| --- | --- |
| 路由 loader / hover intent | `messages`、`channelMembers`、`threads all`、`threads archived`（`prefetchConversation`，共 4 个） |
| 页面级 hook | `channelMembers`、`threads all`、`threads archived`、`waiting`、`wikiTree`、`settings`、`machines`、`models` |
| 消息内卡片读取 | `include=cards` 只预置最新 40 个文件，超出者挂载即读；已预置的 live 卡片，其头部读取（`staleTime: 0`）挂载时也会后台重读 |
| 线程面板 | `threadInfo`、`threadMessages`、`threadMission`（无 mission 也会请求） |
| 私聊 | 仅冷启动且 DM 不在缓存列表时才有 `dms.open`（POST）；`taskManager`（15 秒轮询） |

34 个请求里，页面级 hook 约 10 个，其余主要是卡片读取、线程/私聊附加请求与全局后台查询。逐项耗时见诊断日志；不同频道（是否有文件、是否有线程）会有出入，但量级一致。

### 2.4 服务端过载

- 诊断前一周的日志中 **56 次** `overloaded: turning new sockets and reads away`；
- 数据库等待最长 **46.5s**（v7 复核；旧记录 43.6s），另有 45.7s、38.9s；
- 事件循环 p99 峰值 **3208.6ms**；
- `apps/server/src/load-shed.ts:79-87` 返回 503，v6 及之前 `retry-after` 随机 5–15 秒（v7 起 1–2 秒，见 P1-6）；
- `packages/client/src/lib/busy-retry.ts:6` 的 `BUSY_RETRIES = 6`，前端静默重试最长约 60–90 秒。

这解释了“有时候完全没有反应”：在 v6 及之前，点击发出的读被 503 后，页面会在后台等 5–15 秒一轮的重试，期间没有任何提示。

### 2.5 P0 实施前后对比（同一副本、生产构建、同一脚本）

| 场景 | 改前 | 改后 p50 | 说明 |
| --- | --- | --- | --- |
| 频道冷开 | 760–800ms，34 个请求 | 238ms，17 个 | 仍含整页冷启的路由分包；会话内切换 105ms |
| 私聊冷开 | 400ms（首次 940ms），36 个请求 | 139ms，21 个 | 冷启不再多发 `dms.open` |
| 话题首次 | 481–625ms 长任务 | 196ms，最长任务 70ms | 只读回复，不再挂整页频道查询 |
| 面板开着点侧栏 | 第 1 击 1003ms 且不导航 | 322ms，第一次即导航 | 非模态 + scoped scrim |
| 连续开/关话题 | 每次关闭 ~500ms（Playwright 计时） | 开 98ms / 关 p95 123ms | 关闭计时改到页面内，排除点击可操作性等待 |

“改前”的数字来自 v2 诊断，脚本与口径不完全一致（旧脚本用 Playwright 点击计时、关闭含可操作性等待），只作量级对照；v3 起统一用 §9.1 的口径。

## 3. 点击一次发生了什么

以频道为例，当前链路是：

1. 点击侧栏 → `markOpen(channelId)` → `Link` 导航；
2. 路由 loader `prefetchChannel` → `prefetchConversation`：`messages` + `channelMembers` + `threads all` + `threads archived`，共 4 个（loader 不等待它们，页面立即出现）；
3. `ChannelPage` 挂载：`useChannels` / `useDms` / `useChannelMembers` / `useMessages` / 两个 `useChannelThreads` / `useWaitingOnMe` / `useWikiTree` / `useSettings` / `useMachines` / `useModels` / `useConsultations`；
4. 所有请求进入 PGlite 的 `dbLane` 双队列（`packages/db/src/pglite.ts`）：频道 `messages` 与单个话题 header 是 high，其余 app HTTP 是 low；同一条 lane 仍严格串行，low 等满 200ms 优先放行一次；
5. `useMessages` 返回 30 条，`Timeline` 首帧只挂 4 行（`FIRST_ROWS`），向上滚动再逐页揭示；
6. 首页 30 条里的文件卡片逐条 `useArtifact`（超出最新 40 个文件的直接读；已预置的 live 卡片，头部读取 `staleTime: 0`，挂载即后台重读），继续挤占队列；
7. 首屏绘制完成，长任务 481–625ms。

话题/私聊还多一层：`ThreadPage` 会再渲染一个完整 `ChannelPage`（`apps/web/src/pages/ThreadPage.tsx:96`），它会把同样的页面级 hook 再挂一遍；话题首次打开时，回复列表不在频道缓存里（`placeholderData` 只有 root），要等 `threadMessages` 返回。`useThreadInfo` / `useThreadMessages` 的 `refetchOnMount: "always"` 在有缓存时只是后台重读、不阻塞绘制，但会占用队列。

## 4. 根因与代码位置

### R1 首屏渲染 100 条 + 卡片补读（影响最大）

- `packages/client/src/api/queries.ts:2187`：`MESSAGES_PAGE = 100`。
- `apps/web/src/pages/ChannelPage.tsx:3731`：`FIRST_ROWS = 30`；`:3773-3777` 先用 30 条，`ready` 后 `setWhole(true)` 一次性渲染剩余 70 条。
- `apps/server/src/routes/app/chat.ts:662`：`include=cards` 只带“最新 40 个文件”的详情。
- `packages/client/src/api/queries.ts:6164-6172`：`useArtifact` 只判断 `Boolean(id)`，没有“是否在视口附近”的条件；行被 React 挂载就会发请求。带版本的读取 `staleTime: Infinity`，**无版本的头部读取 `staleTime: 0`**，而全局 `refetchOnMount` 为默认值，所以 `ArtifactCard.tsx:71` 这类 live 头部读取即使已被 `include=cards` 预置，挂载时仍会后台重读一次。
- `apps/web/src/pages/ChannelPage.tsx:4926`：每个 `TimelineMessage` 都调用 `useDirectory(org.id)`，而 `useDirectory` 在 `apps/web/src/hooks/useDirectory.ts:22-101` 里为每个组件实例重新构建 agent/member/role 的 Map 和 initials。100 行就是 100 次构建 + 400 个 `useQuery` 订阅。

结果：渲染 100 行本身就是长任务；卡片读取形成第二波请求，来源有两类——超出最新 40 个文件的直接读取，以及已预置 live 卡片挂载时的头部重读。两类的占比在实施前用请求日志核实：统计打开一次时 `/artifacts/{id}` 的请求数，并对照该会话的文件卡片数量。

### R2 页面级查询扇出 + PGlite 单连接

`apps/web/src/pages/ChannelPage.tsx` 在 `ChannelView` 里无条件挂载：

| 行 | Hook | 用途 | 打开时是否必需 |
| --- | --- | --- | --- |
| 957 | `useChannelMembers` | 成员列、@ 提及、审批人 | 否，可首屏后 |
| 958 | `useMessages` | 会话消息 | 是 |
| 981 | `useChannelThreads("all")` | 时间线里的线程标记 | 可首屏后 |
| 982 | `useChannelThreads("archived")` | 归档线程计数（`ArchivedThreadsNote`，`:3233-3235`） | 否，可首屏后；时间线标记本身不用它（`:1552` 过滤掉 archived） |
| 2050 | `useWaitingOnMe` | “Esperando você”行 | 否，可首屏后 |
| 2069 | `useTaskManager` | agent 私聊的任务 pill | 否；15 秒轮询整个工作区 |
| 2087 | `useWikiTree` | 输入框 `[[` 链接 | 否，按需 |
| 2548 | `useSettings` | 语音按钮判定 | 否；`useMediaTabs`（`MediaPicker.tsx:49`）还会再调一次 |
| 1329 | `useAgentsMachineId` → `useMachines`（`components/ComputerQueue.tsx:68`） | 计算机队列 | 否，可首屏后 |
| 4579 | `useConsultations` | agent 之间的问答 | 否，可首屏后 |
| `Timeline` `useModels` | 模型标签 | 否，可首屏后 |

`packages/db/src/pglite.ts:224-245` 的 `#inTurn` 把所有 query/transaction 严格串行，并在每个之间 `setImmediate`。所以页面同时发出的请求越多，单个请求越慢；20 个并发时同一个频道从 126–143ms 变成 820ms。

### R3 话题面板的二次挂载与首次回复读取

- `apps/web/src/pages/ThreadPage.tsx:54-59`：`useThreadInfo` + `useThreadMission`；`:96` 再渲染 `ChannelPage`。
- `packages/client/src/api/queries.ts:8289-8302`：`useThreadInfo` 的 `placeholderData` 是 `cachedThreadInfo`，从频道时间线打开时不会出现整块骨架；只有通知、搜索、直链等没有任何频道缓存的路径才会 `isPending`。它的 `refetchOnMount: "always"` 是有意为之（`:8297-8299`：打开线程会先在缓存里清掉 unread，缓存不能被当成新鲜数据）。
- `packages/client/src/api/queries.ts:8323-8337`：`useThreadMessages` 的 `placeholderData` 只放 root，首次打开回复列表要等服务器，`repliesPending` 显示回复骨架。它同样 `refetchOnMount: "always"`（`:8333-8335`：频道未监听期间收到的回复，live 更新过的列表可能缺失）。
- `ThreadPage.tsx:59`：`useThreadMission` 对每个线程都请求，即使 `thread.mission` 为空；多数线程会吃一个 404。

结果：有缓存时 `always` 只是后台重读、不阻塞绘制，但它和 `threadMission` 的 404 一样占用 PGlite 队列；首次打开话题的等待主要来自 `threadMessages`（空载 36ms，队列被页面级请求占满时更长），以及面板里第二个 `ChannelPage` 的挂载。

### R4 全窗口遮罩吞掉第一次点击

- `apps/web/src/components/SidePanel.tsx:61-70`：遮罩是 `<button className="thread-panel__scrim" onClick={onClose}>`，与面板一起 portal 到 `<body>`。
- `apps/web/src/components/threads/threads.css:1080-1088`：`position: fixed; inset: 0; z-index: var(--z-scrim)`，注释明确“the sidebar too”。
- `apps/web/src/hooks/useModalSheet.ts:28-43`：把面板之外的所有兄弟节点（含 `#root`）设为 `inert`。

实测第 1 次点击 1003ms 只关闭面板，第 2 次 217ms 才导航——这不是“慢”，是点击被遮罩吃掉了。

### R5 关闭时整棵面板 DOM 克隆

- `apps/web/src/lib/leave.ts:leaveAnimated`：`node.cloneNode(true)`，并为每个子元素记录/恢复滚动位置；面板里有 30–100 条消息时，这是一次同步的主线程成本。
- `SidePanel.tsx:45-50` 在 layout effect 的 cleanup 里调用它；每次关闭都执行。

这会让“重复打开/关闭”在关闭瞬间出现一次可感知的卡顿，尤其是刚打开、DOM 最大的时候。

### R6 503 静默重试

- `apps/server/src/load-shed.ts:79-87`：v6 及之前 `retry-after` 5–15 秒（v7 起 1–2 秒，见 P1-6）。
- `packages/client/src/lib/busy-retry.ts:6`：`BUSY_RETRIES = 6`；`busyRetryDelay` 按服务端时间等待。
- `apps/web/src/app/query-client.ts:26-27`：全局 queries 使用 `retryBusy(...)` 与 `busyRetryDelay`。

被 503 的一次打开，在 v6 及之前前端会静默重试最多 6 次、每次 5–15 秒——页面看起来就是“没反应”，直到重试成功才突然进入。v7 把服务端等待降到 1–2 秒后，同样的 6 次上限最坏约 12 秒；打开类查询另有 `retryOpening` 的 1 次上限。

### R7 数据与部署放大器（不是主因）

- `agent_runs` 表 597MB，其中 TOAST 595MB，只有 484 条 run；数据库总 814MB，而 `messages_2026_12` 只有 5.4MB。历史 transcript 重写留下的 TOAST 膨胀会增加备份、迁移和部分扫描成本。
- 桌面端 WebView 上次上报内存 1.86GB；`~/Library/Logs/chat.agentes.desktop/window.log` 有一条 1646ms 主线程卡顿（2026-12-05 17:09，last: `workspaces_get`）。内存到这个量级后，GC/压缩会放大首屏卡顿。
- 这些不解释单次打开的 34 个请求，但会让相同代码在长时间使用后更慢。

## 5. 目标架构与预算

把打开拆成四层，任何一层都不做“全量”：

```
点击
  L0 头部：从列表行/已缓存 channel 直接渲染（0 请求，同步）
  L1 内容：命中缓存 → 先画（0 请求）；未命中 → 一个 /open 请求
  L2 首屏：只渲染最近 20 条 + 这些行的卡片（已预置的不重读）
  L3 后台：线程标记、成员、wiki、settings、consultations、归档线程 → 首屏后/按需
```

200ms 预算（本机、参考数据）：

| 阶段 | 预算 |
| --- | --- |
| 点击 → 路由/状态切换 | 0–16ms |
| 头部（缓存行） | 16–40ms |
| 一个 `/open`（服务端 p50 50–80ms，含 gzip/解析） | 40–120ms |
| 最近 20–30 行渲染 + 绘制 | 120–190ms |
| 余量 | 10ms |

关键原则：**首屏只做一件事——把消息行画出来；其他全部让路。**（读 100 条，但挂载与首屏只等服务消息的那一个查询。）

## 6. P0：客户端改造（v3 已实施，状态如下）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| P0-1 首屏窗口 | 按 P1 实施 | v3 评审决定 P0 保持 100 条；P1-0 实施为读 100、挂 30；v10 改为读 30、挂 10；v11 再降到挂 4，并给短列表自动补页 |
| P0-2 directory 缓存 | 已实施 | 模块级单条目缓存，按数据引用、`isPending` 与语言比对 |
| P0-3 查询围栏 | 已实施 | 围栏点为 `rowsPainted`（消息行首帧），不是页面首帧；intent 预取已只读 messages（P1-4），空闲预取仍全套，防抖/取消未做 |
| P0-4 话题/私聊 | 已实施（缓存命中） | `useThreadMission` 按需、打开路径加重试；`DmPage` 在 `dms` 列表已缓存时用 `initialData`，真正冷启动仍走 `POST /dms` |
| P0-5 侧栏非模态 | 已实施 | `useMediaQuery("(min-width: 861px)")` + scoped scrim；geometry 规则与 fixture 同步 |
| P0-6 关闭路径 | 已实施 | `GHOST_LIMIT = 1200`，超过不克隆；关闭实测 p95 123ms |
| P0-7 503 重试 | 已实施 | busy 重试 1 次、restart 2 次；busy 最多等 1.5s；服务端 `Retry-After` v7 起 1–2s（P1-6） |

### P0-1 首屏窗口：v3 保持 100 条；v11 改为读 30、挂 4

文件：`packages/client/src/api/queries.ts`、`apps/web/src/pages/ChannelPage.tsx`

v3 评审时产品侧选择“首屏保持 100 条”，所以 v1 提的“只挂载 20–30 条”当时没有实施。v11 定为：`MESSAGES_PAGE = 30`（一次打开只读首页 30 条），`FIRST_ROWS = 4`（首帧只挂 4 行），滚动到顶部再按 `OLDER_PAGE = 50` 取更早的页；列表首帧后如果不可滚动，会自动揭示已加载的行并补旧页，避免短消息会话翻不上去。这样首屏的请求体与挂载量都下降，私聊 p95 208.2 仍没过 200ms 门槛（v10 那次是 199.6；同一构建另一次 10 样本 197.6，均受负载影响），p50 从 184.5 降到 160.4；1440×900 下首屏由 3 条长消息填满，未出现空屏。

```ts
// packages/client/src/api/queries.ts
export const MESSAGES_PAGE = 30;
// apps/web/src/pages/ChannelPage.tsx
const FIRST_ROWS = 4;
```

实测：首帧 4 行的渲染约 28ms（私聊 `响应→行` 28.3ms），不再是 70–120ms 的长任务。首屏之外的内容靠上滑分页，不在首帧挂载；`data-manual-anchor`/`listMover` 的滚动锚定保留，`content-visibility`（`layout.css`）保留。

配套改动：已预置的卡片挂载时不重读

文件：`packages/client/src/api/queries.ts:6164-6172`（`useArtifact`）

现状：无版本的头部读取 `staleTime: 0`，`refetchOnMount` 取默认值，所以被 `include=cards` 预置到缓存里的 live 卡片，挂载时仍会各发一次 `GET …/artifacts/{id}`。

改法：头部读取在被 `seedCards` 预置后的短时间内视为新鲜——`staleTime` 从 `0` 改为 `15_000`（带版本的读取保持 `Infinity`）。卡片之后的更新依赖 socket 事件把新状态写入缓存，不再依赖挂载重读。

风险：若某类卡片的状态变化没有对应的 socket 事件，15 秒内重开会话会短暂显示旧状态。实施前先确认 live 卡片（`LiveBlock`、`ArtifactCard` 的 live 头部）依赖的更新事件都有下发；没有的话只改 `ArtifactCard.tsx:71` 这一处，不动其它调用点。

验收：同一会话关闭后 10 秒内重开，`/artifacts/` 请求数为 0；live 卡片在新版本产生后仍能更新。

### P0-2 行级 `useDirectory` 去重

文件：`apps/web/src/hooks/useDirectory.ts`、`apps/web/src/pages/ChannelPage.tsx:4926`

现状：每个 `TimelineMessage` 都调用 `useDirectory(org.id)`；`useDirectory` 里的 `useMemo` 是组件实例级的，100 行会各自重建 `agentById`、`memberById`、`initials`、`roles` 等 Map。

改法（最小改动）：模块级单条目缓存，按数据引用比较：

```ts
let memo: {
  agents: readonly Agent[] | undefined;
  members: readonly Member[] | undefined;
  roles: readonly OrgRole[] | undefined;
  former: readonly Agent[] | undefined;
  lang: string;
  value: Directory;
} | null = null;

// useDirectory 内，查询之后：
const lang = i18n.language;
if (
  memo &&
  memo.agents === agents.data &&
  memo.members === members.data &&
  memo.roles === roles.data &&
  memo.former === former.data &&
  memo.lang === lang
) {
  return memo.value;
}
const value = buildDirectory(...); // 原来的 useMemo 内容
memo = { agents: agents.data, members: members.data, roles: roles.data, former: former.data, lang, value };
return value;
```

更好的长期做法是 `DirectoryProvider`：在 `org.$orgId.tsx` 布局里算一次，`TimelineMessage` 通过 context 读；但那要改所有调用点，放 P1。先做模块缓存，风险最低。

验收：消息里的名字、颜色、头像、@ 提及不变；首屏长任务明显下降。

### P0-3 页面查询围栏：首屏只留必要查询

文件：`apps/web/src/pages/ChannelPage.tsx`、`packages/client/src/api/queries.ts`、`apps/web/src/components/MediaPicker.tsx`、`apps/web/src/components/threads/ThreadLines.tsx`、`apps/web/src/components/ComputerQueue.tsx`

在 `ChannelView` 增加“首帧已绘制”：

```ts
const [painted, setPainted] = useState(false);
useEffect(() => {
  const id = requestAnimationFrame(() => setPainted(true));
  return () => cancelAnimationFrame(id);
}, [channel.id]);
```

然后按下表加 `enabled`：

| Hook | 现状 | 改为 |
| --- | --- | --- |
| `useChannelThreads("all")` | 无条件 | `listsThreads && painted`；`ThreadLines.tsx:390-394` 的 `ChannelThreadsButton` 也要用同一个 `painted` 门控（按钮计数稍后出现，不能让它把请求提前打出去） |
| `useChannelThreads("archived")` | 无条件 | `listsThreads && painted`（不能删：`ArchivedThreadsNote` 在 `:3233-3235` 用它的计数）；`ChannelThreadsButton` 里的归档查询改为 `enabled: open` |
| `useChannelMembers` | 无条件 | `readable && painted` |
| `useWaitingOnMe` | 无条件 | 增加 `enabled` 参数，传 `isMember && painted` |
| `useWikiTree` | 无条件 | `useWikiTree(org.id, wikiAsked)`；`wikiAsked` 在输入框第一次打开 `[[` 菜单/输入 `[[` 时置位 |
| `useSettings` | 无条件（语音） | 增加 `enabled` 参数；首屏传 `painted && !chrome?.locked`；`useMediaTabs` 也传 `painted` |
| `useTaskManager` | agent 私聊 15s 轮询 | `enabled: tasksAgentId && isMember && painted && document.visibilityState === "visible"`；`pollMs: 60_000`；任务面板打开时才恢复 15s |
| `useAgentsMachineId` | 无条件 | `components/ComputerQueue.tsx:68` 增加 `enabled` 参数（`useAgentsMachineId(agentIds, enabled = true)` 传给 `useMachines`），传 `painted && channelAgents.length > 0` |
| `useConsultations` | 无条件 | `enabled: painted` |
| `useModels`（Timeline） | 挂载即读 | 给 `useModels` 增加 `enabled`，首屏后 `painted` 再读；标签未到时用 id 兜底 |

路由 loader / hover 预取也要收窄：

- `apps/web/src/lib/prefetch.ts:44-66` 的 `prefetchConversation` / `prefetchChannel`：intent 阶段只 `prefetchQuery(messagesQuery(...))`，把 `channelMembers`、`threads all`、`threads archived` 留给首屏后；
- `apps/web/src/components/Sidebar.tsx:1447` 的 hover 预取加 150ms 防抖、最多 1 个在途；快速划过多个频道时取消前一个。

实施记录：围栏没有停在 `painted`（页面首帧），而是停在 `rowsPainted`——`painted && channelMessages.isSuccess` 之后的那一帧。原因是页面首帧往往早于 `messages` 返回，围栏在那一刻放行，十几个查询会抢在 `messages` 前面排进 PGlite 的单连接。改为行首帧后，`messages` 是唯一在首屏前发出的频道查询。

仍未做：`prefetch.ts` 的 intent 预取仍带 `members`/`threads`（每次 hover 都会发），是首屏前请求数停在 17 的原因之一；见附录 D。

验收：在 boot 已就绪、频道列表已缓存的常规打开下，点击到首次绘制之间只发 `messages`（以及 P1 后的 `/open`）一个请求；线程标记、成员、语音按钮等在绘制后出现，不阻塞消息。围栏放行的请求在首次绘制后约一帧内就会发出，所以它们计入“首屏后请求数”，不计入首屏。冷启动直接深链进入时，`channels`/`dms` 仍需等 boot，那是启动路径，单独统计。

### P0-4 话题与私聊：缓存优先，不改 `always` 重读

文件：`apps/web/src/pages/ThreadPage.tsx`、`packages/client/src/api/queries.ts`、`apps/web/src/pages/DmPage.tsx`

1. **话题头部的种子已经存在，不重复做**：`useThreadInfo` 的 `placeholderData` 已是 `cachedThreadInfo`（`queries.ts:8300`），从频道时间线打开时 `info.isPending` 为 false。只有通知、搜索、直链等没有任何频道缓存的路径才会出现整块 `ChannelSkeleton`，这类路径保持现状（它本来就要先读一次）。
2. **`refetchOnMount: "always"` 保留，不改**：`:8297-8299` 与 `:8333-8335` 的注释说明了原因——打开线程会先在缓存里清掉 unread，缓存不能被当成新鲜数据；频道未监听期间收到的回复，live 更新过的列表可能缺失。改成 `unlessBooting` 配合 15–30 秒的 `staleTime`，会让重开的话题在 stale 窗口内完全不刷新，这是正确性回归。有缓存时 `always` 只是后台重读、不阻塞绘制；它的成本交给 P1 的 `after` 增量读（P1-1）和队列调度（P1-3）。
3. **`useThreadMission` 只在线程真有 mission 时读**：`enabled: Boolean(thread?.mission) && !info.isPlaceholderData`。没有 mission 的线程不再吃一个 404。
4. **私聊的列表直通已经存在，只补冷启动**：DM 路由的 loader 已调用 `prefetchDm`（`routes/org.$orgId.dm.agent.$agentId.tsx:19-20`），DM 在缓存列表里时 `prefetch.ts:84-86` 直接写入 `{ channelId }`，不会发 `POST /dms/open`。剩下的缺口是冷启动时 DM 列表尚未缓存：`prefetchDm` 只预取列表就返回，`DmPage` 随后仍会 POST。改法：`DmPage` 在 `dm` 查询未命中时读 `useDms(org.id)`，列表到达且含该 DM 就 `setQueryData(dmKey)`，让 `dms.open` 只在列表确认没有这个 DM 时才发。
5. **`ChannelPage` 在已知 `channel` 时跳过 `useDms`**：`channels.data` 或 `fallback` 已给出频道时，`dms` 查询 `enabled: !channel`，少一个请求。

验收：同一个话题第二次打开，首屏 <50ms（缓存直接绘制），点击到绘制之间只有 `threadInfo`、`threadMessages` 两个请求且都在后台；首次打开只看到回复行的短骨架，回复到达后不跳屏；冷启动打开私聊不再多发 `dms.open`。

### P0-5 侧栏非模态：第一次点击就导航

文件：`apps/web/src/components/SidePanel.tsx`、`apps/web/src/hooks/useModalSheet.ts`、`apps/web/src/components/threads/threads.css`、`scripts/geometry/rules.js`、`scripts/geometry/fixture.html`

桌面端（≥861px）把右侧面板改成“非模态阅读窗”，手机端保持模态：

- `SidePanel` 增加 `desktop = useMediaQuery("(min-width: 861px)")`；`const modal = !desktop || Boolean(container)`。
- `useModalSheet` 增加 `{ modal }` 选项：
  - `modal: true`：保持现状，`#root` inert，焦点进面板；
  - `modal: false`：只把 `.shell__work` 设为 `inert`（面板 portal 在 `<body>`，不受影响），侧栏保持可点击；不强制抢焦点；找不到 `.shell__work`（如 focused 模式）时退回 `#root` 并保持模态。
- 遮罩只盖工作区：`useLayoutEffect` 量 `.sidebar` 的 `right`，设 `scrim.style.left = edge + "px"`；用 `ResizeObserver` 跟随侧栏拖宽/rail 收起（rail 68px）。
- CSS：

```css
.thread-panel__scrim[data-scoped] {
  /* left 由 SidePanel 量出；默认从侧栏右缘开始 */
  right: 0;
  top: 0;
  bottom: 0;
}
```

- 手机（`max-width: 860px`）保持现有全屏遮罩/隐藏逻辑。
- 更新 `scripts/geometry/rules.js:915-941` 与 `fixture.html:7-11,87-88`：桌面面板的 scrim 允许从侧栏右缘开始，不再要求 `left: 0`；把 “bad-floating” 改成“盖住侧栏”为失败，“从侧栏右缘开始”为通过。
- `scripts/geometry/check.ts` 若与 `baseline.json` 比对，规则改完后重新生成基线；`bun test scripts/geometry/check.test.ts` 里关于 scrim 的用例同步调整。
- `SidePanel` 顶部注释（`:14-17`）与 `threads.css:1080` 的说明同步改成“工作区遮罩，侧栏可用”。

验收：面板开着时点侧栏任意会话，第一次点击就导航；Esc 仍关闭；Tab 从面板可以进入侧栏（预期行为），但不会进入被遮罩的工作区；手机行为不变。

### P0-6 关闭路径：不要克隆整棵大面板

文件：`apps/web/src/components/SidePanel.tsx`、`apps/web/src/lib/leave.ts`

在 `SidePanel` 的 cleanup 里按节点数分流：

```ts
const weight = panel?.querySelectorAll("*").length ?? 0;
leaveAnimated(weight > 1200 ? [dim] : [dim, panel]);
```

- 小面板保留完整滑出 + 遮罩淡出；
- 大会话面板只让遮罩淡出，面板立即消失（视觉上仍是“关掉”，但没有同步 clone 成本）；
- 阈值 1200 可先用 800/1200 两档实测再定；目标是关闭期间主线程任务 <16ms。

验收：重复开/关 20 次，关闭时没有 >50ms 任务；面板滚动位置在重新打开时仍按现有逻辑恢复。

### P0-7 503：最多重试 1–2 次，并且明确告诉用户

文件：`packages/client/src/lib/busy-retry.ts`、`apps/web/src/app/query-client.ts`、`packages/client/src/api/queries.ts`

- 给 `retryBusy` 增加可选的 `busyRetries`（默认仍 6，后台查询保持韧性）；
- 打开类查询（`messages`、`threadInfo`、`threadMessages`、`dms.open`）传 `busyRetries: 1`，等待上限 2 秒；
- 第一次 503 后 1 秒内显示内联提示：“服务器忙，正在重试（1/2）”；第二次失败直接显示 `ErrorState` + “重试”按钮，不再静默等到 60–90 秒；
- `load-shed` 的 `retry-after`：v7 已统一改为 1–2 秒（P1-6），不再按请求头区分前台/后台；后台查询的韧性由自身 `retryBusy` 的 6 次上限兜底。

验收：注入 503 时，打开在 ≤2 秒内给出明确反馈；恢复后点“重试”一次成功。

## 7. P1：服务端聚合与调度（给负载留余量）

### P1-0 时间线窗口化（v4 已实施）

保持“读 100 条”，只把挂载行数降到一屏：`ChannelPage` 持有 `windowStart`（首行 key），`windowFrom` 由 key 反查下标，默认 `max(0, len-30)`；`Timeline` 接收 `from`，只挂 `from` 之后的行。滚到距顶两屏内先 `revealMore()`（每次向上补 40 行），补到 0 后才 `loadOlder()` 读更早的页；补行用 `useLayoutEffect` 把 `scrollHeight` 的增量加回 `scrollTop`，并以 key 而不是计数做锚，页前插入不会把正在读的行挤走。

实测（v4，`runs=3`）：频道热 113ms、开关 113ms、关闭 p95 74ms；首屏长任务没有明显下降（55–144ms），因为参考数据里多数频道不足 30 行（1,794 条 / 88 个频道，均值 20），窗口化只在消息多的频道生效。原预期“冷开 238→180ms”没有兑现：冷开的瓶颈已确认是启动期请求队列，不是行渲染。

风险：滚动锚定只在 Chromium 自动化里验证过“打开、滚到顶、行数不丢”；Safari/桌面 WebView 的 `overflow-anchor` 行为不同，需要在桌面端手动滚一遍长频道。

### P1-1 的决策门（v8：先测，再决定做不做）

P1-1 是改动面最大的一项：服务端新路由、客户端缓存写入、实时消息的缓存失效，还要兼容旧服务端并在网页与手机两端测试。它在话题上能省多少，取决于 227ms 里“等服务端”占多大。所以先拆，再决定：

Phase 0 只用外部能看到的三个时间段（不改业务代码）：

| 段 | 含义 | 取法 |
| --- | --- | --- |
| 点击→请求 | 点击后到第一个 `/api` 请求离开页面 | `performance.now()` 差 |
| 请求→响应 | 第一个请求发出，到“行出现之前最后一个响应”回来 | `fetch` 的 resolve 时刻 |
| 响应→行 | 那个响应回来，到消息行插入 DOM | MutationObserver |

“响应→挂载”和“挂载→绘制”在应用外面分不开，只能合并成第三段，再配合该窗口内最长的 `longtask` 看。要再细就得在应用里加临时打点，Phase 0 不做。三段的中位数各自来自不同样本，不能相加（话题三段相加 278ms，而 p50 是 272ms）。第二段也有两个限制：它取的是“行出现前最后一个响应”，不区分是哪个请求（第一个请求也不保证是这次打开自己的），而且 `fetch` 的 resolve 记的是响应头到达、正文解析算在第三段；主线程被占用时，响应回来了也要等它空出来。所以第二段不能直接读作“等服务端”，只能当作“从提出请求到行出现之前”的整段。

按这三段，四种结果走四条路：

1. **等待占大头**（第二段 > 100ms）：做 P1-1 `/open`，把首屏几个读合成一个请求，减少排队与往返。
2. **渲染占大头**（第三段 > 100ms，且有长任务）：不做 P1-1；改为拆话题面板——先只画 root 与最新回复，参与者、mission、卡片版本、reactions 全部挪到首屏之后。
3. **点击到请求这一段占大头**（第一段 > 80ms）：问题在点击处理本身（路由、状态、面板初始化），先查这段里同步做了什么，P1-1 和面板拆分都救不了。
4. **三段都不大，但总时长仍高**：说明时间落在采样看不见的地方（绘制、合成、GC、后台任务），去看帧与长任务序列，话题目标留在 B 层继续跟。

无论哪种结果，话题 ≤200ms 都只挂在 B 层，不拦当前分支合并。

第 1 条和第 2 条不互斥：thread-settled 的 20 条样本里有 8 条的第三段也超过 100ms，并且都带长任务。本轮中位数指向第 1 条，但复跑若仍是两段都高，P1-1 与面板拆分要一起排。

**v9 的结论**：Phase 0b 私聊第二段 195ms（第 1 条），话题 111ms / 91ms 两段都高（第 1、2 条都要）。先修了私聊打开时的重复整页读（`c3e8fdc4f6`），只省约 10ms，不够过 A 层；`/open` 聚合、首屏 messages 降到 30 条与卡片只覆盖这 30 条仍是下一步，面板拆分继续挂在 B 层。

### P1-1 `/open` 聚合接口（一个请求打开会话）

按 ADR 0268 的模式新增：

```
GET /api/app/organizations/{orgId}/channels/{channelId}/open?parts=messages,members,threads
GET /api/app/organizations/{orgId}/threads/{threadId}/open?parts=thread,messages
```

返回：

```jsonc
{
  "channel": { /* Channel */ },
  "messages": { "messages": [...], "cards": {...} },
  "members": [...],
  "threads": { "open": [...], "archivedCount": 0, "nextCursor": null },
  "voice": { "messages": true, "available": true, "speechState": "ready" }
}
```

- 每个 part 通过现有路由 `app.request()` 在进程内读取（复用 `bootRoutes` 的 `ask` 模式，`apps/server/src/app.ts:220`），保留原来的鉴权、校验和错误体；session 沿用 boot 的 `sessionOf` 只读一次（否则每个 part 会各读一次）。
- `threads` part 用轻量投影：只取 `id/state/replyCount/lastActivityAt/working/needsYou/unread`，不取 `participants/mission/context/canManage/lastMessage`，避免 `listThreads` 的多个相关子查询；它写入**单独的** `channelThreadMarkers` 缓存键，不塞进 `ThreadInfo` 的 `channelThreads` 键（否则轻量对象缺字段）。完整的 `channelThreads` 仍在首屏后/Threads 弹窗打开时读取。
- `messages` 首屏只返 30 条；`include=cards` 覆盖这 30 条（不超过 40）。
- 客户端 `conversationOpenQuery` 把结果 `seed` 到 `keys.messages`、`keys.channelMembers`、`channelThreadMarkers`；命中缓存/Live 时不再发。
- 旧服务端 404 时客户端自动退回现有接口（灰度/回滚安全）。

预期：冷打开 1 个请求；服务端 50–80ms；渲染 20–30 行 60–100ms；p95 稳定在 200ms 内。

### P1-2 线程列表轻量化 + 归档按需

这一项改的是服务端线程列表查询，收益主要是 agent 工作时少占一点单连接，**不是**话题空闲首击的解。若决策门落在第 2 种结果（挂载/渲染占大头），对应的做法是拆面板，不是这里。

- `packages/engine/src/threads.ts:1371` 的 `listThreads` 增加 `view: "markers"`：去掉 `participants`、`mission`、`context_count`、`canManage` 等只对 Threads 页面/弹窗有用的字段；时间线只需要标记。
- `ChannelThreadsButton` 的完整列表在弹窗打开时才读；归档列表 `enabled: open`。
- `ChannelPage` 的 `archived` 查询改为首屏后读取（见 P0-3）。

### P1-3 PGlite 优先级队列（v6 降为 P2 候选，实验性）

`packages/db/src/pglite.ts` 现在是单 FIFO：

```ts
#inTurn(work) {
  const run = this.#last.then(nextTurn).then(work);
  this.#last = run.catch(() => undefined);
  return run;
}
```

改为两个队列（high：HTTP 前台读；low：agent/worker/后台）用 `AsyncLocalStorage` 标记请求上下文：

- HTTP 中间件 `dbLane.run("high", next)`；
- outbox/agent worker `dbLane.run("low", …)`；
- `#pump` 每轮先取 high，high 为空再取 low；low 等待超过 200ms 提升一级，避免饿死；
- transaction 内的查询不再入队（已在事务内），只保留 `nextTurn` 让出事件循环。

限制：这只能改变“排队顺序”，不能抢占正在执行的长事务。20:43–20:44 的 46.5s 数据库等待要另查长事务/大查询；P2 的 Postgres 才能真并行。

v7 评审结论：分支前的日志里，2026-12-07 20:13:40 事件循环 p99 12.7s，2026-12-06 20:55:27 事件循环 p99 15.5s，20:43:58–20:44:08 数据库等待 45.7–46.5s（事件循环 p99 0–1.1s）；21:56 之后的 4.9–8.4s 与分支构建/基准重叠，不作为独立证据。这说明存在一次连续阻塞，优先级队列抢不进去，降为 P2 候选。阻塞点还没有采样定位：单条长查询或长事务、大对象的序列化、`DurableNodeFS` 的同步落盘（`packages/db/src/pglite.ts:186-194`）都有可能。另有一类过载是数据库排队（12-07 20:43 的 46.5s，事件循环 p99 为 0）：这时循环是空闲的，读请求只是排在同一条队列后面；单连接下读能否插到长事务的语句之间，尚未验证。建议先趁过载抓一次 CPU 采样，再决定投入方向。`takeBridgeResult`（`packages/engine/src/run-tools.ts:457-472`）不必等拆列迁移，可以先改成在 SQL 里删键，省掉 JS 侧的整包读写；生产代码 79 处 `update(agentRuns)`（另有 11 处测试，合计 90 处），其中 36 处在同一条 `.set(...)` 里写 `transcript`；按字段名全量扫 `transcript:` 有 91 处引用，不全是写入。它是不是阻塞点，以采样为准。

验收：agent 工作时，前台读的 p95 从 300ms+ 降到 ≤200ms；后台吞吐不明显下降；没有饿死。

### P1-4 预取调度器

- 侧栏 hover：150ms 防抖、最多 1 个在途、切换目标时取消前一个（AbortController）；
- `prefetchConversation` 拆成 `prefetchFirstPaint`（messages only）与 `prefetchRest`（members、threads all、threads archived）；**已做一半（v4）**：hover/路由/私聊的 intent 预取只读 messages，members 与两个 threads 交给首屏后的围栏；空闲预取（`usePrefetchRecent` 的 `whole`）仍读全套。防抖与在途取消未做；
- 页面隐藏（`document.visibilityState !== "visible"`）不预取。

### P1-5 生产可观测：openMs

`apps/web/src/lib/perf.ts` 的 `markOpen` / `reportPainted` 只在 DEV 构建生效（`perf.ts:8`，`import.meta.env.DEV`），生产构建里是空操作。生产可观测不能直接扩展它：

- 在 `apps/web/src/lib/vitals.ts` 现有的 client vitals 上报里增加 `openMs`：`Sidebar` 点击时记 `performance.now()`，首屏消息行出现后再过一帧 `requestAnimationFrame` 记结束，差值为 `openMs`；
- 记录 `{kind: "channel"|"dm"|"thread", ms, cached}`，按采样上报 p50/p95/max，与 ADR 0268 的 `startup` 一样按平台/构建聚合；
- 本地 `[perf]` 日志保留，生产只在采样时上报数字，不带频道/用户 id。

### P1-6 单进程读拒绝策略（v7 已实施，未重启生效）

`apps/server/src/app.ts:431-438` 在 `event_loop` / `database` 过载时对所有 `/api/app/*` 的非页面 GET 返回 503，`load-shed.ts:79-87` 的 `Retry-After` 在 v6 及之前是 5–15 秒。本机是单进程 PGlite，没有“另一个进程”可去：事件循环恢复后读请求本可以马上完成，被拒后却要再等这么久。本机日志（`~/.agentes/logs/server.log`，时间按 UTC 记录）里过载是常态：2026-12-07 20:12–21:41（本地时间）有十来段，事件循环 p99 最高 12.7s，数据库等待最长 46.5s；21:56–22:16 另有三段（p99 6.0s、8.4s、4.9s，最长一段 83 秒），但那段时间正在构建和跑基准，可能受测试自身影响。过载期间点开会话，表现就是“点几次才进/没反应”。它不解释每次打开都卡一下，也不解释面板开着时第一次点击被吞，这两类由 P0 各项处理。

改法：

- 保留拒读判断，把 `Retry-After` 从 5–15 秒降到 1–2 秒：过载过去之后，客户端不必再白等；
- `LOAD_SHED_EVENT_LOOP_MS`（`packages/config/src/schema.ts:187`）默认 500ms → 2000ms，短暂卡顿不再拒读；
- 不采用“单进程下完全不拒读”或“只在 p99 超过 10 秒时拒”：数据库排队型过载下事件循环 p99 不到 0.5 秒，`dbWaitMs` 却到了 46 秒，不拒读意味着读请求跟着排队；
- 服务端超时只对数据库排队有用，那时事件循环空闲，定时器能触发；事件循环被阻塞时定时器不会触发，等待的上限由 P0-7 的客户端短重试兜底；
- 多实例部署使用同一组值：`Retry-After` 1–2 秒、事件循环阈值 2 秒；代理仍可把重试导向其他进程。
- P0-7 的客户端短重试保留，作为兜底而不是治本。

v7 已改（全局默认，多实例同样生效）：`load-shed.ts` 的 `retryAfterSeconds` 改为 1–2 秒；`schema.ts` 的 `LOAD_SHED_EVENT_LOOP_MS` 默认 500ms → 2000ms，`LOAD_SHED_DB_WAIT_MS` 保持 2000ms；`load-shed.test.ts` 的两处 5–15 秒断言同步改为 1–2 秒。没有加服务端 10 秒超时。本轮只提交代码，没有重启 4310，所以线上仍按旧值运行，重启后才生效。

验收：agent 工作时点开会话，不出现 >5 秒的“服务器忙”空白；503 比例显著下降；前端不出现 60 秒连续重试。

## 8. P2：部署与数据（长期）

### P2-1 换 Postgres，再拆 worker

当前 `DATABASE_URL=pglite:`，`SERVER_ROLE=worker` 会被 `packages/config/src/index.ts:123` 直接拒绝。步骤：

1. 停 4310，备份 `~/.agentes`（至少 `db/` 与 `.env`）。
2. 安装 PostgreSQL 16 + pgvector，建库建用户。
3. 增加一次性导出脚本（`scripts/db/export-pglite.ts`）：按 schema 顺序 `COPY` 到 SQL/CSV；先在副本上演练，校验行数与 `messages` 分区。
4. 设 `DATABASE_URL=postgres://…`，先 `SERVER_ROLE=all` 起单进程，跑迁移、冒烟。
5. 稳定后加一个 `SERVER_ROLE=worker` 进程（同库、`RUN_MIGRATIONS_ON_BOOT=false`），HTTP 仍由 `all` 进程服务；观察 outbox 等待是否下降。

### 10.1 实施记录（2026-12-07，工作区未提交）

| 文件 | 改动 |
| --- | --- |
| `apps/web/src/hooks/useDirectory.ts` | 模块级单条目缓存（agents/members/roles/former + language 比对），`build()` 抽成纯函数 |
| `apps/web/src/pages/ChannelPage.tsx` | 新增 `rowsPainted`（消息行首帧）；成员、两个 threads、waitingOnMe、taskManager、wiki、settings、mediaTabs、machines、consultations、Timeline 的 models 全部围栏到它之后 |
| `packages/client/src/api/queries.ts` | `useSettings`/`useModels`/`useWaitingOnMe` 增加 `enabled`；`useArtifact` 无版本读取 `staleTime` 0→15s；`useMessages`/`useThreadInfo`/`useThreadMessages` 走 `retryOpening` |
| `packages/client/src/lib/busy-retry.ts` | 新增 `retryOpening`/`openingRetryDelay`：busy 只重试 1 次，网络错误最多 4s 内出结果 |
| `apps/web/src/pages/ThreadPage.tsx` | `useThreadMission` 仅在线程真有 mission 时请求 |
| `apps/web/src/pages/DmPage.tsx` | `dms.open` 走 `retryOpening`（冷启动补种未做） |
| `apps/web/src/components/SidePanel.tsx` | 桌面（≥861px）非模态；scrim 从侧栏右缘开始并跟随宽度；`data-scoped` |
| `apps/web/src/hooks/useModalSheet.ts` | 增加 `{ modal }`：非模态只 inert `.shell__work`，不抢焦点 |
| `apps/web/src/lib/leave.ts` | `GHOST_LIMIT = 1200`：超过不克隆退出 ghost |
| `apps/web/src/components/MediaPicker.tsx`、`ComputerQueue.tsx` | 透传 `enabled` |
| `scripts/geometry/rules.js`、`fixture.html` | `floating` 规则支持 scoped scrim，新增一 good/bad 对照 |
| `scripts/perf/open-latency.ts` | 新增基准脚本（见 §9.1） |

校验：`bun run typecheck` 全仓通过；`bun run --filter '@agenteschat/web' build` 通过；web 包 `bun test` 中与会话相关的 4 个文件通过（`mermaid` 的 3 个 unhandled error 是测试运行器既有问题，stash 后在 HEAD 上同样出现）。geometry 校验需要先 capture states，本轮未跑。

回滚：保留 PGlite 目录与旧 `.env`，停 Postgres 进程即可切回。

收益：读写不再被单连接串行；agent 工作时的 503 和 46.5s 数据库等待会显著减少；`SERVER_ROLE=worker` 才真正可用。

### P2-2 `agent_runs` TOAST 清理

`agent_runs` 597MB / TOAST 595MB / 484 条 run，说明历史 transcript 反复重写留下了死元组。步骤：

1. 停机窗口先 `VACUUM (FULL, ANALYZE) agent_runs;`（PGlite 下需独占；先备份）。
2. 增加保留策略：`transcript` 只保留最近 N 天/最近 M 次 run，超期置空或归档到对象存储；run 的元数据保留。
3. 每月检查 `pg_total_relation_size` 与 TOAST，避免再次膨胀。

### P2-3 桌面端内存

WebView 1.86GB + 1646ms stall 是二次放大器。P0 渲染窗口落地后复测；若仍高：

- 限制非当前会话的 `gcTime`（现在 30 分钟，`query-client.ts:12`），例如非 pinned 会话 10 分钟；
- 关闭时释放 `older` 页缓存；
- 用 `Performance.memory` / vitals 观察 heap 曲线，确认不是 DOM 泄漏。

### P2-4 bridge 结果拆列（与 P2-1 同批）

`takeBridgeResult`（`packages/engine/src/run-tools.ts:457-472`）每个 agent turn 先 `SELECT transcript FOR UPDATE`，再 `UPDATE` 整包 transcript，只为清掉两个键。`agent_runs` 597MB / TOAST 595MB 与这种反复整包重写对得上。生产代码 79 处 `update(agentRuns)`（另有 11 处测试，合计 90 处），其中 36 处在同一条 `.set(...)` 里写 `transcript`；这是 schema 迁移，不是低风险小改，和 P2-1 一起排。

步骤：

1. 增加 `bridge_calls` / `bridge_effects` 列或 side table，写入在结果产生处完成；
2. `takeBridgeResult` 改成只读/清这两列，不再读整包 transcript；
3. 迁移旧数据：从 transcript 里抽一次，保留 transcript 作为历史；
4. 用一条大于 1MB 的 transcript 做回归，确认不再整包 UPDATE。

## 9. 验收与测试

### 9.1 自动化基准（`scripts/perf/open-latency.ts`，v3 已实跑）

`playwright-core` 不进仓库依赖：装在任意目录，用 `PLAYWRIGHT_HOME` 指向它；浏览器用本机 Chrome（`CHROME_PATH`）。账号必须已存在于目标实例（脚本只登录，不建号、不改密码）。

```sh
PLAYWRIGHT_HOME=/tmp/perf-tools bun scripts/perf/open-latency.ts \
  --base http://127.0.0.1:<port> --email <账号> --password <密码> \
  --runs 20 --toggle 20 --out perf-out/open-latency
```

Phase 0 的隔离实例（v8）从 `c1123056e6` 的干净 worktree 构建，不能直接用开发工作区（那里有未提交的网页源码改动）：

1. `git worktree add --detach /tmp/<dir>/wt c1123056e6`，在 worktree 里 `bun install --frozen-lockfile`、`bun run --filter '@agenteschat/web' build`；
2. 复制数据目录（`db/`、`files/`），写一份自己的 `.env`：`PORT=4311`、`PUBLIC_URL=http://127.0.0.1:4311`、`TELEMETRY=off`、`WEB_DIR=<worktree>/apps/web/dist`（配置默认值是 `./public`，但 `native.ts` 启动且未设置时解析到 `apps/web` 源码目录、没有 assets，资源全 404，所以必须显式指向 `dist`）；
3. 副本里先 `db check` 确认能打开，再 `password-link <email>` 生成一次性口令链接（服务器停着时做），起服务后用 `POST /api/auth/reset-password` 设口令，脚本用该账号登录；
4. 副本启动会排 24 个反思任务并调用模型：`REFLECT_IDLE_MINUTES=10000`（上限 10080）、`PUSH_SENDER=off`，并把 outbox 里 pending/processing 的 `context.*`、`agent_run.execute` 清掉，等 `stale runs recovered` 的那几条跑完再开测；
5. 4310 上有 agent 在工作时不要跑：构建与基准都抢 CPU，测出来的数偏高，还可能把正在用的实例拖进过载。

| 场景 | 步骤 |
| --- | --- |
| channel-cold | `goto /` → 等侧栏 → 点第一个频道链接 |
| channel-warm | 从该频道切到私聊，再点回频道（query 缓存已热） |
| dm-cold / dm-warm | 同上，点第一个 agent 私聊 |
| thread-cold | 频道页点“话题”按钮 → 点话题列表第一行（走真实入口，不依赖行内标记是否在最近 100 条里） |
| panel-nav | 话题面板开着 → 点侧栏另一个会话，断言第一次点击就换 URL |
| toggle | 同一话题连续开→关 N 次，分别记开、关耗时 |

采集口径（v3 起；v8 加三段与样本数）：

- **首行插入时刻**用页面内 `MutationObserver` 抓（`[data-message-id]` 的首行 id 变化），不再用轮询：轮询会把“同一帧内发出的围栏查询”误算进首屏；话题面板的 ghost（`[data-leaving]`）被排除，否则关闭后的空壳会被当成已打开。
- 打开耗时 = 点击 → 首行插入；随后两帧 `requestAnimationFrame` 只用于确定“绘制后 1 秒”窗口的起点。
- 三段（v8）：点击→第一个请求发出、第一个请求→行出现前最后一个响应回来、那个响应→行插入。`fetch` 的 resolve 记响应时刻；只有落在行插入之前（`<= paintAt`）的响应用在第二、三段，否则第三段会算出负数。更细的“响应→挂载、挂载→绘制”在应用外分不开（§7 决策门）。
- 首屏前请求 = 首行插入之前发出的 `/api` 请求；首屏后请求 = 插入后 1 秒内。
- 关闭耗时在页面内计时（`scrim.click()` → 面板从 DOM 移除），不用 Playwright 的 `click`：后者会等遮罩淡出结束，把动画算进“关闭”。
- `PerformanceObserver("longtask")` 记首屏窗口内最长任务；输出 JSON + Markdown 到 `--out`（`perf-out/` 不进 git）。没有值的段在场景汇总行里是 `-1`，单个样本里则没有对应字段；文档表里写“—”。
- 样本数（v8）：A 层场景 20 个；`--runs 10` 时 p95 取第 9 小值，`--runs 20` 时取第 19 小值，只容得下 1 个离群值。`--toggle 20` 实际跑 21 次（第一次是首次打开，丢弃后才是 20 次重新打开）。`panel-nav` 最多 10 次（v7 脚本写死 5 次，v8 放开到 `min(10, runs)`）。

局限：`channel-cold` 是“整页重载后第一次点开”，包含路由分包的下载与解析；桌面端正常使用时指针先悬停（`defaultPreload: "intent"`），分包已预取，实际更接近 `channel-warm`。报告里两个数都给。三段只能说明时间落在“点击、等待、其余”哪一堆，不能把“其余”再拆开。

### 9.2 手工验收清单

1. 冷打开频道（boot 已就绪）：首屏 ≤200ms（秒表/录屏），Network 里首屏前只有 `messages`（P1 后只有 `/open`）。
2. 温打开频道：关闭再点，≤50ms，点击到绘制之间 0 个请求。
3. 话题面板开着，点侧栏另一个私聊：第一次点击就进入；URL 立即变化。
4. 连续开/关同一个话题 20 次：没有一次“点了没反应”，没有明显停顿。
5. agent 正在跑时打开频道：≤500ms 出现内容或明确的“服务器忙”，不出现 60 秒空白。
6. Safari/桌面 WebView：向上滚动补行不跳屏；`content-visibility` 的 `data-sized` 行为正常。

### 9.3 回归护栏

- `bun scripts/geometry/check.ts`：更新 scrim 规则后必须通过；
- `apps/web/test/*`：补 `Timeline` 渲染窗口的单元测试（只挂载 20 行；滚动后增加到 60）；
- `bun scripts/bundle-budget.ts`：首屏 JS/CSS 不得因新组件超预算；
- `bun run typecheck`、`bun test`；
- 性能脚本不进 CI（需要真实浏览器/数据），但 PR 描述附一次前后对比。

## 10. 实施顺序、工期、回滚

实施约束：当前工作区有一批未提交的自定义改动（`ArtifactViewer.tsx`、`HtmlFrame.tsx`、`views.tsx`、`apps/web/src/layout.css`、`Drive.stories.tsx`、`artifacts.test.tsx`、`packages/engine/src/context/tools.ts`、`mission-mcp.ts`、`wiki.ts`、`DetailsDialog.tsx`、`components.css`、`DetailsDialog.stories.tsx`）。本方案不要求改这些文件；P0 每项单独 commit，避免与自定义改动混在一起，也方便逐项 revert。

| 阶段 | 分支 | 内容 | 验收 |
| --- | --- | --- | --- |
| S0 | `perf/conversation-open-200ms` | 基准脚本 `scripts/perf/open-latency.ts` + 卡片读取两类来源的请求计数核对 | 改代码前拿到基线报告 |
| S1 | 同上 | P0-1 渲染窗口（含预置卡片不重读）+ P0-2 directory 缓存 + P0-3 查询围栏 | 冷打开 ≤300ms；长任务 <150ms；点击到绘制 ≤1 个请求 |
| S2 | 同上 | P0-4 冷启动补种 + P0-5 侧栏非模态 + P0-6 关闭路径 | p95 ≤200ms；第一次点击即导航；关闭无长任务 |
| S3 | 同上 | P0-7 503 提示 + P1-4 预取调度（只到“只读 messages”那半） | 503 2s 内有提示 |
| **Phase 0（v8，本轮）** | 同上，只改测试工具与文档 | 重跑基准（`--runs 20 --toggle 20`）+ 话题三段拆分 + 文档口径修正 | A 层条件逐项有数；话题 227ms 落在哪一段有结论 |
| **Phase 2a（v9，已并入 main）** | `perf/conversation-open-200ms` | 私聊打开去重复读（`c3e8fdc4f6`）；v10 首页 30 条、首帧 10 行、PGlite 双队列（`1e6847c422`） | 18:38 一次 dm-settled p95 199.6、其余四条过；18:27 另一次私聊/话题未过 |
| **Phase 1（合并后另开）** | `perf/open-200ms-next` | P1-4 防抖与在途取消、P1-5 `openMs`、P0-4b 私聊冷启补种 | 私聊冷启 p50 ≤300ms；openMs 可上报 |
| **Phase 2（有条件，独立分支）** | `perf/thread-open` | 按 §7 决策门：P1-1 `/open`，或话题面板拆分 | 话题 p50/p95 ≤200ms（B 层） |
| **Phase 3（长期，移出本线）** | 各自分支 | P1-2 轻量线程列表、P1-3/P2 的 Postgres 与 `agent_runs` 清理 | 见各条验收 |

分支边界（v10）：重复读修复、首页 30 条、首帧 10 行与 PGlite 双队列留在当前分支；18:38 一次 A 层五条过，v10 合并 main；review 004 指出两次运行只一次成立，v11 继续修。Phase 1 与仍需要的 P1-1（`/open` 已证负收益，方向改为面板拆分/首屏前请求收敛）另开分支；Phase 2 的面板拆分与 P1-1 两个方向按 §7 的结论排。P2 的换库与清理动真实数据，单独排期，不与本线同窗口。

回滚：

- P0 每项独立 commit，可单独 revert；
- `/open` 客户端在 404/错误时自动退回旧接口；
- 非模态面板没有运行时开关（v7 写的 `agentes.perf.modalPanel=1` 在代码里不存在，v8 删掉）：要回退就 `git revert 68e51fa01d` 及其后的焦点修复，再重建网页。当前线上还是旧版网页，非模态面板尚未实际用过；Phase 0 在副本上点过一次、确认“面板开着点侧栏第一次就导航”之后再决定要不要加一个运行时开关，加了要同时补它的测试。
- Postgres 切换保留 PGlite 目录与旧 `.env`，停新进程即可回退。

## 11. 风险与待决

1. **产品/设计确认**：桌面侧栏面板从“模态”改为“非模态阅读窗”已实施（≥861px）；视觉上遮罩从侧栏右缘开始，需要你实际点一遍确认接受。
2. **首屏行数与首页条数**：v3 曾定“保持 100 条”，v10 改为“首页读 30 条、首帧挂 10 行”，v11 再降到 4 行并在短列表上自动补页。私聊 p50 从 312ms 降到 160.4ms；1440×900 下由 3 条长消息填满，没有空屏。再往下压会改变阅读密度，暂不再降。
3. **PGlite 优先级队列（v10 已实施）**：`dbLane` high/low 两队列，频道 `messages` 与单话题 header 走高，其余 app HTTP 走低；low 等满 200ms 提升一次，长事务仍按启动时的 lane 占住整段。尚未做 agent 后台吞吐压力测试，只跑了数据库 37 项与 server 17 项回归。
4. **Postgres 迁移**：本机单用户场景收益有限，但 agent 工作时的 503/46.5s 数据库等待只有换库或拆进程才能根治；需要接受运维成本。
5. **测量代表性**：本方案数据来自隔离副本；v3 的复测仍在副本上，上线前建议在正式实例再跑一遍 `open-latency`（同一账号、同一数据）。Phase 0 这一轮（12-08 01:38–01:49）在本机同时跑着浏览器与系统进程（load average 6–10），绝对值偏高，看同轮内各段的比例；正式验收要在安静窗口、最终构建上重跑，样本 ≥20。
6. **预置卡片 15 秒内不重读**：`staleTime` 已从 0 改为 15s，卡片新鲜度改由 socket 事件维护。上线前要实测：卡片产生新版本时面板是否在事件到达后更新；若某类卡片没有对应事件，退回到只改 `ArtifactCard` 头部读取。
7. **私聊冷启动没有对应任务**（v8 补）：307ms 记为未达，补 P0-4b（冷启补种私有化）放到 Phase 1；若最终决定不作为目标，要在这里写明。
8. **重复开关的长任务门槛 200ms（v10 按 200ms 记账）**：v7 的 ≤50ms 不可达（v5 是 72–141ms），v8 校准为 ≤200ms；话题门槛是 150ms，所以 150ms 也贴近边界。v10 实测 toggle 最长任务 175ms，200ms 是当前稳定的线；150ms 会随机器波动翻红，不采用。
9. **私聊 A 层缺口（v11 仍在收口）**：去除重复整页读后仍 283.9 / 312.1；v10 把首页降到 30 条、首帧降到 10 行，并让 `messages` 在 PGlite 队列里走高，18:38 一次 20 样本得到 p50 184.5 / p95 199.6；v11 降到 4 行后 p50 160.4 / p95 208.2，10 样本 197.6。`/open` 聚合实测多一层请求、私聊反到 306 / 325，已整体回退，不再作为补缺口的手段。
10. **补账读的两项试验（v9，已回退）**：订阅补账只读 10 条（`47fa93e5d9`）与延后 400ms（`3bfcb6427e`）各跑 20 样本，dm-settled 287.3 / 325.4 与 285.7 / 304.6，都没有改善；延后还让重连补账晚 0.4 秒。两项已回退，代码里不留。

**v8 已决**

- 合并门槛分两层：A 层（§1）是当前分支的合并条件，话题 ≤200ms 归 B 层、由 Phase 2 继续跟。
- 冷启动接受 p50 ≤300ms，且不作合并门槛；私聊冷启 307ms 仍算未达，不算通过。
- P1-1 先测后做（§7 决策门）；P1-2 不是话题渲染慢的解，渲染慢走面板拆分。
- 推送：只推 origin（`waybi/agentes-chat`），不推 upstream、不改 main。`perf/conversation-open-200ms` 已在 origin；顶端不写死，以 `git ls-remote --heads origin perf/conversation-open-200ms` 为准。这个克隆的 origin 只跟踪 main，`git branch -vv` 看不出该分支的推送状态。

## 附录 A：关键文件索引

| 文件 | 作用 |
| --- | --- |
| `apps/web/src/pages/ChannelPage.tsx` | 会话主视图；`Timeline`、`ChannelView`、查询挂载 |
| `apps/web/src/pages/ThreadPage.tsx` | 话题面板；二次 `ChannelPage` |
| `apps/web/src/pages/DmPage.tsx` | 私聊入口；`dms.open` |
| `apps/web/src/components/SidePanel.tsx` | 侧栏面板、遮罩、关闭动效 |
| `apps/web/src/hooks/useModalSheet.ts` | 模态/inert/焦点 |
| `apps/web/src/components/threads/threads.css` | scrim 几何 |
| `apps/web/src/lib/leave.ts` | 关闭 ghost 克隆 |
| `apps/web/src/lib/prefetch.ts` | intent 预取范围 |
| `apps/web/src/hooks/useDirectory.ts` | 行级目录构建 |
| `packages/client/src/api/queries.ts` | 查询、分页、缓存、重试 |
| `packages/client/src/lib/busy-retry.ts` | 503 重试 |
| `packages/db/src/pglite.ts` | PGlite `dbLane` 双队列（high/low），同一 lane 串行 |
| `apps/server/src/load-shed.ts` | 过载 503 |
| `apps/server/src/routes/app/chat.ts` | messages + cards |
| `apps/server/src/routes/app/boot.ts` | 聚合读取范式 |
| `packages/engine/src/threads.ts` | `listThreads` 重查询 |
| `scripts/geometry/rules.js` | scrim 几何护栏 |
| `scripts/geometry/check.ts` | 几何规则校验入口 |
| `apps/web/src/components/ComputerQueue.tsx` | `useAgentsMachineId`（`useMachines` 的调用点） |
| `apps/web/src/components/artifacts/ArtifactCard.tsx` | live 卡片的头部读取（`useArtifact` 无版本） |
| `apps/web/src/lib/perf.ts` | dev-only 的点击 → 绘制计时 |
| `apps/web/src/lib/vitals.ts` | client vitals 上报（生产 `openMs` 的落点） |

## 附录 B：首屏请求预算

| 阶段 | 允许的请求 |
| --- | --- |
| P0 落地后，频道冷打开（点击 → 首次绘制） | 目标 `messages` 1 个；实测 17 个（intent 预取 4 个 + 尚未围栏的 pins/follow-ups/talk-asks/active-runs/read 等，见附录 D） |
| P0 落地后，私聊冷打开 | 列表命中：`messages` 1 个；冷启动列表未到：`dms` 列表 + `messages`（`dms.open` 仅在列表里确实没有时） |
| P0 落地后，话题打开 | 首次：`threadInfo` + `threadMessages`；重开：同样两个，但在后台（缓存先绘制）；P1 合并为 1 个 |
| P1 落地后，任意会话 | `/open` 1 个 |
| 首次绘制后（围栏放行） | channelMembers、threads all、threads archived、waitingOnMe、settings、machines、models、consultations、taskManager |
| 按需 | wiki 链接、任务面板、Threads 弹窗的归档列表 |

首屏请求超过预算即视为回归；在 PR 中附 `open-latency` 两个窗口的请求计数。

## 附录 C：v2 修订记录（2026-12-07，按源码评审）

| 项 | v1 | v2 | 依据 |
| --- | --- | --- | --- |
| 线程 `refetchOnMount` | 改为 `unlessBooting` | 保留 `always`，成本交给 P1 | `queries.ts:8297-8299`、`:8333-8335` 的注释：缓存被客户端修改、live 列表可能缺消息 |
| `archived` 线程查询 | 从 `ChannelPage` 删除 | 改为首屏后读取 | `ChannelPage.tsx:3233-3235` 的 `ArchivedThreadsNote` 用其计数 |
| 私聊 `dms.open` | 页面仍先等 POST | 已由 `prefetchDm` 直通，只补冷启动 | `routes/org.$orgId.dm.agent.$agentId.tsx:19-20`、`prefetch.ts:84-86` |
| 话题整块骨架 | 首次打开会出现 | 仅无频道缓存的路径出现，保持现状 | `queries.ts:8300` 的 `cachedThreadInfo` |
| 预取内容 | messages + threads + consultations | messages + members + threads all + threads archived | `prefetch.ts:44-49` |
| 卡片读取来源 | 仅“超出最新 40 个” | 加上已预置 live 卡片的头部重读，并给出改法 | `queries.ts:6164-6172`（`staleTime: 0`）、`ArtifactCard.tsx:71` |
| `useAgentsMachineId` 位置 | `queries.ts` | `components/ComputerQueue.tsx:68` | 源码 |
| 首屏请求数口径 | 1 秒窗口 ≤3 | 点击 → 首次绘制 ≤1（话题 2）；首屏后单独统计 | 围栏在首次绘制后一帧放行，1 秒窗口必然包含它们 |
| 基准计时 | 复用 `perf.ts` | 脚本自计时；生产 `openMs` 落在 `vitals.ts` | `perf.ts:8` 仅 DEV 生效 |
| 工期 | P0 1–2 天 | P0 3–5 天，含 S0 基准脚本 | 涉及文件数与 geometry 改动 |

## 附录 D：v3 修订记录与未完成项（2026-12-07 实施）

### D.1 相对 v2 的实质变化

| 项 | v2 | v3 | 依据 |
| --- | --- | --- | --- |
| P0-1 首屏窗口 | 只挂载 20–30 条 | 保持 100 条，窗口化移 P1 | 评审决策 |
| P0-3 围栏点 | 页面首帧 `painted` | 消息行首帧 `rowsPainted` | 页面首帧早于 `messages`，围栏会提前放行 |
| 基准首行判定 | 轮询 `[data-message-id]` | `MutationObserver` + 首行 id 变化 | 轮询把同帧请求误算进首屏；ghost 面板会被当成已打开 |
| 关闭计时 | Playwright `click` | 页面内 `scrim.click()` → DOM 移除 | Playwright 等淡出结束，500ms 是动画不是卡顿 |
| 话题入口 | 行内 thread marker | 频道头部“话题”按钮 → 列表行 | 最近 100 条里不一定有话题根消息 |
| 实测 | 无 | §2.5、§0 的 v3 表 | 同一副本、生产构建 |

### D.2 未完成（按影响排序，v4 更新）

1. **频道“整页冷启后立刻点”仍 286ms**（v4 同轮实测）：瓶颈已定位为启动期请求队列与单连接，不是行渲染。P1-0 已实施但没有兑现“冷开 180ms”，因为参考库多数频道不足 30 行。真正的解是 P1-1 `/open` 与 P1-3 优先级队列。
2. **首屏前仍有 12–13 个请求**（v3 是 17）：intent 预取已只读 `messages`；`pins`、`follow-ups`、`talk-asks`、`active-runs`、`read`、`speech-key`、`push/web` 仍会在启动帧发出，尚未全部挂到 `rowsPainted`。
3. **DmPage 冷启动补种（已修）**：`DmPage` 在 `dms` 列表已在缓存时用 `initialData` 直接给出 `channelId`，不再等 `dms.open`；列表不在缓存（真正冷启动）时仍走 `POST /dms`。
4. **geometry 校验未跑**：规则与 fixture 已改，需要 `capture.ts` 生成 states 后执行 `bun run check:geometry`。
5. **正式实例复测**：本轮在副本上完成；正式 4310 在重建 dist 后尚未跑基准。
6. **P1-1 / P1-2 / P1-3 / P1-5 与 P2 未动**：服务端聚合、轻量线程列表、PGlite 优先级、openMs 上报、Postgres 迁移、`agent_runs` TOAST 清理、桌面内存，都还是方案状态。
7. **已补（v5）**：`pins`、`follow-ups` 挂到 `rowsPainted`；侧栏 idle 预读第一个频道的路由分包与 messages。首屏前请求从 17 降到 10（频道）。

### D.3 建议的提交拆分

`perf(directory)`、`perf(channel-fence)`、`perf(thread,dm)`、`perf(side-panel)`、`perf(leave)`、`perf(retry)`、`test(geometry)`、`chore(perf-script)` 各一笔；文档单独一笔。工作区里的自定义改动（`ArtifactViewer`、`HtmlFrame`、`views`、`layout.css`、stories、engine 文件、`DetailsDialog` 等）不要混进这些提交。

### D.4 v4 修订记录（2026-12-07 实施）

| 项 | v3 | v4 | 依据 |
| --- | --- | --- | --- |
| 首屏窗口 | 保持 100 行全挂载 | 读 100、挂 30，上滚每次补 40，key 锚定 | P1-0 实施 |
| intent 预取 | messages + members + 两个 threads | 只 messages | `prefetchConversation(..., extras=false)` |
| 私聊冷启 | 只加重试 | 缓存有 `dms` 列表时直接 `initialData` | P0-4 收尾 |
| 基准场景 | 冷/热/话题/开关 | 新增 `channel-settled`（启动后空闲首击） | 区分“人手第一击”和“启动瞬间点” |
| 实测结论 | 冷开 238ms | 人手首击 134ms；启动期点 286ms | `perf-out/p1-2026-12-07c.md` |

### D.5 v5 修订记录（2026-12-07 实施）

| 项 | v4 | v5 | 依据 |
| --- | --- | --- | --- |
| 首个频道路由 | 点击时才读分包 | 侧栏 idle `preloadRoute` + 直接导入页面分包 | 613KB 分包不再计入点击 |
| pins / follow-ups | 挂载即读 | `rowsPainted` 之后再读 | 首屏前请求 12→10 |
| 基准场景 | 冷/热/会话内 | 新增 `dm-settled`、`thread-settled` | 区分启动瞬间与人手第一击 |
| 实测 | 频道冷 286ms | 频道冷 89–98ms；私聊空闲 142ms；话题 227ms | `perf-out/p1e-2026-12-07.md` |

### D.6 v6 评审修复记录（2026-12-07）

| 项 | 结论 | 依据 |
| --- | --- | --- |
| 频道切频道是否绕过围栏 | 不成立：`InPlaceProvider` 以 `channel.id` 为 key，切频道即整棵重挂，`rowsPainted` 回到 false | `ChannelPage.tsx:824-830`；key 在外层，不在 `ChannelView` 自身 |
| 跳到窗口外的已加载消息 | 成立并修复：`found` 只看“已加载”，窗口外的行没挂载，高亮找不到却标记完成；现在先把窗口起点移到目标附近再高亮 | `ChannelPage.tsx` 的 `focusAt` / `windowFrom` / `jumpTo` |
| 非模态面板关闭后的焦点 | 修复：关闭时若焦点落到 body、遮罩或面板内，归还给打开者；`.shell__work` 不存在时不再把 `#root` 设 inert | `useModalSheet.ts` |
| 侧栏预热未清理 | 修复：cleanup 取消 idle/timeout，并阻止已取消的回调再预取 | `Sidebar.tsx` |
| 基准默认连 4310 | 修复：默认改为 4311，并在脚本头注明绝不指向正在使用的实例 | `scripts/perf/open-latency.ts` |
| 测试缺口 | 补了 `retryOpening` / `openingRetryDelay`、`leave.ts` 节点上限、`useDirectory` 共享缓存三组单测 | `packages/client/test/busy-retry-lib.test.ts`、`apps/web/test/leave.test.ts`、`apps/web/test/directory-cache.test.tsx` |
| 文档状态 | §6 的 P0-1/P0-4 已与附录对齐；两段“读法”按 v4/v5 标注；附录按 D.1→D.6 排序 | 本文 |

说明：v6 的数字仍是 v5 那一轮（`perf-out/p1e-2026-12-07.md`）；跳转修复与非模态焦点属于行为修复，未改变打开耗时。`perf-out/` 被 `.gitignore` 排除，表格里的数字是它的摘录，原始样本留在本机。

### D.7 v7 修正记录（2026-12-07，503 与评审计数）

| 项 | 结论 | 依据 |
| --- | --- | --- |
| 日志时区 | 之前把 `13:56Z` 读成本地 13:56，实际是 21:56；21:56、22:00、22:15 三段与分支构建（21:46:38 首提交）和基准测试重叠，不再作为独立证据 | `~/.agentes/logs/server.log` 的 `time` 字段带 `Z` |
| 过载仍是常态 | 分支前的 12-07 20:13:40 事件循环 p99 12.7s、20:16:24 8.5s、20:43:58–20:44:08 数据库等待 45.7–46.5s、21:41:05 12.1s；12-06 20:55:27 为 15.5s；更早 12-07 19:23:06 到 32.5s | 同上 |
| 503 策略 | 保留拒读；`Retry-After` 5–15s → 1–2s；`LOAD_SHED_EVENT_LOOP_MS` 默认 500ms → 2000ms；`LOAD_SHED_DB_WAIT_MS` 保持 2000ms；不加服务端 10s 超时；这是全局默认，多实例同样生效 | `apps/server/src/load-shed.ts`、`packages/config/src/schema.ts:187`、`apps/server/test/load-shed.test.ts` |
| “单进程不拒读” | 收回：数据库排队时事件循环空闲，不拒读会让读请求跟着等几十秒，比 1–2s 的 503 更糟 | 20:43–20:44 的 46.5s dbWait 与 0–1.1s 事件循环 |
| P1-3 计数 | 生产代码 `update(agentRuns)` 79 处（全在 engine；另有 11 处测试，合计 90）；其中 36 处在同一条 `.set(...)` 里写 `transcript`；按字段名全量扫 `transcript:` 有 91 处引用，不全是写入；评审说的 471 是含测试/生成产物的误计 | `grep -rn "update(agentRuns)"` 与 `.set(...)` 块统计 |
| P1-3 结论 | 优先级队列不能抢占单条长查询/长事务，降为 P2 候选；先抓 CPU 采样，再决定 | 见 P1-3 |
| P2-4 | 新增 bridge 字段拆列，和 P2-1 的 Postgres 迁移同批；`takeBridgeResult` 可先改成 SQL 里删键 | 见 P2-4 |
| 服务 | 本轮只提交分支，没有重启 4310，也没有重建 `apps/web/dist`；线上仍是 main 构建与旧阈值 | `launchd` 未动 |

验证：`bun test apps/server/test/load-shed.test.ts packages/config/src/index.test.ts` 44 项通过；`bun run typecheck` 全仓通过；`bun run docs:env` 重新生成 `.env.example`。

### D.8 v8 修正记录（2026-12-08，Phase 0）

| 项 | 结论 | 依据 |
| --- | --- | --- |
| 合并门槛 | 分两层：A 层是当前分支的合并条件（§1），话题 ≤200ms 归 B 层、由 Phase 2 跟；v7 让本分支永远达不到自己的门槛 | §1 |
| 冷启动 | 放宽到 p50 ≤300ms、不作合并门槛；私聊冷启 307ms（本轮 669ms）仍算未达，补 P0-4b | §1、Phase 0 表 |
| P1-1 | 改成有条件：先按 §7 的三段拆分定方向；本轮只算指向“等待最大”，还不能定论，必须连同首屏 30 条一起做 | Phase 0 表、`perf-out/phase0-2026-12-08.json` |
| P1-2 定位 | 写清它是服务端线程列表查询、改善 agent 余量，不是话题渲染慢的解；渲染慢走“拆面板” | §7 P1-2 |
| 回滚开关 | 删掉代码里不存在的 `agentes.perf.modalPanel=1`，回滚改为 `git revert 68e51fa01d` 及后续焦点修复 | §10 回滚 |
| 基准脚本 | 加三段（点击→请求、请求→响应、响应→行），只取 `<= paintAt` 的响应；`--toggle N` 实际跑 N+1 次并丢弃首次；`panel-nav` 上限从 5 提到 `min(10, runs)` | `scripts/perf/open-latency.ts` |
| Phase 0 构建 | `c1123056e6` 的干净 worktree + 12-08 快照副本 + 4311；副本要设 `WEB_DIR` 指向 `apps/web/dist`，否则资源 404；`REFLECT_IDLE_MINUTES=10000` 防止启动即排 24 个反思任务 | §9.1 步骤 |
| Phase 0 结果 | A 层未通过（私聊 p95 467ms、toggle p95 236ms、toggle 最长任务 314ms、话题 p50 270/272ms 未达 250ms 线、thread-settled 长任务 168ms）；频道与面板导航通过。机器 load 6.6–10.1，需安静窗口重跑 | `perf-out/phase0-2026-12-08.md` |
| 推送 | 只推 origin（`waybi/agentes-chat`），不推 upstream、不动 main；`perf/conversation-open-200ms` 已在 origin，顶端以 `ls-remote` 为准 | `git ls-remote --heads origin` |

### D.9 v8 审查修正（2026-12-08，001 批次，结论“有条件通过”）

| 审查意见 | 处理 | 落点 |
| --- | --- | --- |
| 阻断 1：重复开关的长任务门槛被静默删除 | 接受。门槛恢复为“打开期间最长任务 ≤200ms”（取法见 §1；点击只能在主线程空出来时发出，关闭任务不会跨进来），v7 的 ≤50ms 在 v5 就做不到，这次是校准不是删除；200ms 待你确认（§11 第 8 条）。本轮不通过：20 条全部 ≥163ms、6 条 >200ms、最高 314ms | §1 表、§1 口径说明、Phase 0 读数 |
| 阻断 2：“话题不回归”标签与数字相反 | 接受。改为“未通过”：thread-cold 270ms、thread-settled 272ms（原始 269.9 / 272.3，门槛 250），thread-settled 最长任务 168（门槛 150）；§0 写明这一轮受负载影响、不能判定回归 | §0 读数、D.8 |
| 阻断 3：私聊变慢的原因写反 | 接受。两轮请求种类相同（29 类，单次 32→33，只多一个 messages），首屏前 15→22.9 是行出现更晚、更多请求落进窗口，不是请求变多；删掉“多了卡片/版本读取”“先减请求数”的因果说法 | §0 读数、§0 决策门段 |
| 冷启动在 A 层表里又说不是门槛 | 接受。移出 A 层表，改“记录项（不设门槛）”；Phase 0 补记 dm-cold 669/950 | §1 |
| “通过”栏混入非门槛项 | 接受。频道长任务、冷启 p95 移出“通过”，改列“只记录、不作判定” | §0 读数 |
| 决策门写成定论 | 接受。改为“本轮只算指向等待最大”，定论留给静窗复跑；D.8 同步 | §0、D.8 |
| “messages 约 150ms”只有一次采样 | 接受。标注“一次时间线采样”，不写成结论 | §0 决策门段 |
| 第二段被当作“等服务端” | 接受。在 §7 决策门补两条限制：不区分请求归属、resolve 只到响应头且含主线程占用 | §7 决策门 |
| `§7.0` 没有对应小节（7 处） | 接受。全部改为“§7 决策门” | 全文 |
| `WEB_DIR` 默认值写错 | 接受。配置默认 `./public`，但 `native.ts` 未设置时解析到 `apps/web` 源码目录；必须显式指 `dist` | §9.1 |
| 推送状态写旧 | 接受。当时改为顶端 `7a30f1e9be`，并写明该克隆 `git branch -vv` 看不出、要用 `ls-remote`；D.10 起不再写死 hash | §11、D.8 |
| 时间范围 01:38–02:00 / 01:38–01:49 不一致 | 接受。统一为数据文件结束时刻 01:38–01:49 | §11 |
| 比例“1.2–2 倍”不准确 | 接受。按场景拆：频道 1.1、话题 1.2、toggle 1.3、私聊空闲 2.45、私聊冷启 2.2 | §0 读数 |
| toggle 未通过原因未写 | 接受。补：20 条样本第一段（点击→请求）都 >80ms、中位数 131ms，打开耗时 149ms 里大部分发生在请求发出之前，属点击处理本身 | §0 读数 |
| `POST /api/auth/reset-password` 未核实 | 说明：Phase 0 实际跑过并返回 200，随后用该账号登录成功；它是认证库挂载的路由，源码里搜不到实现属正常。凭据不留档（见 D.10） | §9.1 |

### D.10 v8 审查修正（2026-12-08，002 批次，“有条件通过”）

| 审查意见 | 处理 | 落点 |
| --- | --- | --- |
| 阻断 1：文档里出现像口令的字符串 | 接受。删掉那一行里的凭据；该口令只存在于这一个文档提交，已用重写分支历史的方式一并清掉。副本已换新口令并验证登录（旧口令随即失效；新口令只在本机 `/private/tmp` 下，不进仓库、不留档）。托管端可能短暂保留旧对象，但旧口令已不可用 | D.9、分支历史 |
| 应修 1：`§7 决策门` 有一段重复两遍 | 接受。删掉重复的一份 | §7 决策门 |
| 应修 2：分支顶端又写死、又写旧 | 接受。§11 与 D.8 都不再写具体 hash，改为“以 `git ls-remote --heads origin perf/conversation-open-200ms` 为准” | §11、D.8 |
| 应修 3：决策门第 1、2 条可以同时成立 | 接受。补一句：thread-settled 20 条里有 8 条第三段也超过 100ms 且带长任务；复跑若仍两段都高，P1-1 与拆面板一起排 | §7 决策门 |
| 应修 4：D.9 描述比正文多一句 | 接受。§0 补“话题这一轮不能据此判定是否回归”，D.9 的描述与正文对齐 | §0 读数 |
| 应修 5：200ms 是新做的决定 | 接受。§1 标注为 v9 新增门槛；v11 起按用户授权由助手定下，按 200ms 记账 | §1、§11 |
| 建议 1：最长任务只列了四个数 | 接受。补齐六个场景：频道 206/181/177、私聊 168/177/128ms | §0 读数 |
| 建议 2：关闭尾巴的说法不成立 | 接受。点击只能在主线程空出来时发出，关闭任务跨不进来；删掉该说法，改为“这些长任务应看作打开自身的” | §1 表、§1 口径说明、D.9 |
| 建议 4：`-1` 的说法只对汇总行成立 | 接受。改为“场景汇总行没有值时是 -1；单个样本里没有对应字段” | §9.1 |

### D.11 v9 实施记录（2026-12-08：Phase 0b、私聊去重复读、两项回退）

| 项 | 结果 | 落点 |
| --- | --- | --- |
| Phase 0b 静窗复跑 | 20 样本，load 3.14/4.06；频道、toggle、话题首次打开、面板导航过 A 层，私聊 p95 324 未过 | §0 Phase 0b |
| 私聊重复整页读 | 时间线抓到同一页两次读（路由/页面查询 + 订阅确认补账），改为等已在飞的读、跳过二次直读；`c3e8fdc4f6` | §0 Phase 2 第一步 |
| 复测 `c3e8fdc4f6` | dm-settled 283.9 / 312.1（原 294.3 / 323.9），只省约 10ms，仍不过 A 层 | §0 Phase 2 第一步、`phase2a-2026-12-08` |
| 补账只读最新 10 条 | 20 样本 287.3 / 325.4，无改善；回退 `47fa93e5d9` | §11 第 10 条 |
| 补账延后 400ms | 20 样本 285.7 / 304.6，无改善且重连补账变慢；回退 `3bfcb6427e` | §11 第 10 条 |
| 分支顶端 | 回到 `c3e8fdc4f6`；A 层未过，未合并、未动 main | §1、§10 |

### D.12 v10 实施记录（2026-12-08：A 层收口）

| 项 | 结果 | 落点 |
| --- | --- | --- |
| P1-1 `/open` 聚合 | 实测负收益：私聊 settled 306.3 / 325.4，`/open` 到 78ms 才发出，外层多一次 session/排队；已整体回退，代码与测试不留 | `perf-out/open-p11-2026-12-08.*` |
| 首页 30 条 | `MESSAGES_PAGE` 100 → 30；10 样本私聊 cold 263.4 / 274.3、settled 277.6 / 285.4，相对 100 条明显下降，但仍差 A 层 | `perf-out/open-30-2026-12-08.*` |
| PGlite 双队列 | `dbLane` high/low；第一版把所有 app HTTP 标 high 无效（竞争请求同为 high），第二版只让 `messages` 走高，私聊 settled 203.2 / 219.8 | `perf-out/open-lane-2026-12-08.*`、`open-lane2-2026-12-08.*` |
| 首帧 10 行 | 15 行 204.2 未过；10 行 20 样本私聊 189.7 / 197.4，首次过 A 层（仅 18:38 那一次；18:27 的同一构建未过，见 §0）；话题同轮 268.1 / 270.6 | `perf-out/open-10rows-2026-12-08.*` |
| 单话题 header 高优先级 | `/threads/{id}` 与 `messages` 同走 high；话题首次从 268 回到 249.4，私聊 184.5 / 199.6，A 层五条全过（仅 18:38 那一次） | `perf-out/open-final2-2026-12-08.*` |
| 10 行首屏观感 | 1440×900 私聊打开由真实消息填满，无空屏；截图为临时产物，不入库 | `/private/tmp/agentes-phase0/dm-open-10rows.png` |
| 回归 | 全仓 typecheck、边界检查通过；`packages/db/test` 37 项（2 skip）、`channel.test.tsx` + `cache-message.test.ts` 37 项、`app.test.ts` + `native.test.ts` 17 项全过 | 本机 |
| 提交 | `1e6847c422 perf(open): first frame draws 10 rows, reads 30; PGlite two lanes` | 分支 `perf/conversation-open-200ms` |
| 合并 main | 分支并入 main，main `1c17edac60`，origin/main 同 hash；分支 `8519410ac7` 仍在 origin | §11、`git log` |
| 4310 重启 | 20:24 从 main 重建 `apps/web/dist`；20:25 launchd `kickstart -k chat.agentes.server`，pid `73327`，0.1.29，health 200，入口 `main-B2rwai-f.js` | 本机 |
| 4311 副本 | 当晚 pid `94514`（后换过），数据 `/private/tmp/agentes-phase0/data`，健康 200，跑 fix 分支代码；现已停 | 本机 |

### D.13 v11 实施记录（2026-12-08：review 004 修复）

| 项 | 结果 | 落点 |
| --- | --- | --- |
| 阻断 1：4310 网页先行、服务端旧代码 | 20:25 重启后一度一致；21:26 又用 fix 分支重建网页，形成新的混搭。v11 收尾时从 main `1c17edac60` 重新构建 `apps/web/dist`，入口回到 `main-B2rwai-f.js`，4310 服务端/网页恢复一致；文档不再写“干净构建” | §0 状态、D.12 |
| 阻断 2：A 层只在两次运行中的一次成立 | 接受。§0 同时写 18:27 失败与 18:38 通过；v11 4 行复跑私聊 208.2 仍差 8.2ms，不称通过 | §0、§1 |
| 阻断 3：短消息会话首屏可能翻不上去 | 首帧后若列表不可滚动，先 `revealMore()` 挂出已读行，再在 `olderState === "idle"` 时 `loadOlder()`，直到可滚动或历史读完；代码在 `ChannelPage.tsx`。有 6 项测试覆盖，真实短会话仍未复现 | `ChannelPage.tsx`、`channel-open.test.tsx`、§0 |
| 应修：`dbLane` 没有测试、low 可能整批跑完 | `#lowGoesFirst`：low 等满 200ms 只优先一次，下一次走 high；新增 `pglite-lanes.test.ts`，顺序 `low1 → low2 → high → low3`（这条顺序测试当时守不住修复：其余回合在第一回合结束后才入队，main 的规则也得到同样顺序；review 006 应修 7 已改写，见 D.15） | `packages/db/src/pglite.ts`、测试 |
| 应修：`catchUpChannel` 用 `dataUpdatedAt` 误判已读 | 快照时记 `fetching`；只有本来就在读的列表，才可用新 `dataUpdatedAt` 代替补账；缓存写入不再算已读。新增 cache-write 测试 | `packages/client/src/api/queries.ts`、测试 |
| 应修：本批 lint | 6 个文件 `biome check` 通过；`app.ts` import 顺序、`queries.ts` 逗号运算符已修 | 本机 |
| 应修：文档四处失真 | 状态行曾写“已合并 main + fix 分支”；D.14 收尾时改为“网页 dist 在 22:44 从 main 重建、服务端/网页一致”。toggle 长任务 175 明确是 v10 那次；冷启/首帧数字更新；D.12 补 main 合并与 4310 重启；`MESSAGES_PAGE=30` 注明手机端共用、只跑 12 项测试 | 本文 |
| 首帧 10 → 4 行 | 私聊 p50 184.5 → 160.4，`响应→行` 50.6 → 28.3；话题 `响应→行` 90.7 → 25.3；1440×900 私聊由 3 条长消息填满，话题面板由 2 条回复填满 | `perf-out/open-review004-4rows-20.*`、截图 |
| 20 样本结果 | 频道 102 / 119、私聊 160.4 / 208.2、话题 188 / 232.7（长任务 87）、toggle 53.8 / 57.6（关闭 92.1、长任务 99）、面板 10/10；私聊 p95 差 8.2ms，A 层未严格通过 | §0、`open-review004-4rows-20` |
| 10 样本 | 同构建私聊 p95 197.6、p50 157.3；样本少，只作趋势 | `open-review004-4rows` |
| 回归 | 全仓 typecheck、边界检查；`packages/client/test` 2357 通过、`packages/db/test` 38（2 skip）、server `app+native` 17、mobile `chat-speed` 12；`channel.test.tsx` 25 也在前者批次里通过 | 本机 |
| 提交 | `a29d6e4e2c fix(web): mount four rows at an open and fill a short first screen`；`bd18b0123d fix(client,db): keep one queued page read before low work, and catch up by a list's own read` | `fix/open-review-004` |
| 未完成 | fix 分支已推 origin（HEAD 以 `git ls-remote --heads origin fix/open-review-004` 为准），但未合并 main；review 未重写；DM 还差一次静窗 20 样本；短列表自动补页未真实复现；手机首屏未实测 | 本文、§10 |

### D.14 v11 收口（2026-12-09：review 005 应修 1/2/4 与文档）

review 005 判“有条件通过”：A 层 5 条过 4 条，私聊 p95 208.2 差 8.2ms；条件是在合并当天或之后补一次安静窗口 20 样本、文档不得写“A 层通过”、应修 1 的两条无界循环先修或作为合并后第一笔。

| 项 | 结果 | 落点 |
| --- | --- | --- |
| 应修 1：失败无退避 | `loadOlder` 失败后记 `olderRetryAt = now + 1s`，自动补页等到期再重试；不再按帧重发 | `ChannelPage.tsx`、`channel-open.test.tsx` |
| 应修 1：trim 拉锯 | 首屏靠 older 页填充时保留它们；不可滚列表也不清 older，避免每约 10 秒重读同一页、重置 `windowStart` | `ChannelPage.tsx`、`channel-open.test.tsx` |
| 应修 4：自动补页没有测试 | 新增 3 项：短首页补一页并挂出最早行、失败后先退避再只重试一次、trim 后不重读 | `apps/web/test/channel-open.test.tsx` |
| 应修 2：在途读失败/取消 | 新增 2 项反例：在途读失败、被取消都不算已读，补账回退直读并保留读到的消息；`packages/client/test` 2359 过 0 失败 | `packages/client/test/cache-message.test.ts` |
| 文档：v10 p50 | 三处 185.5 → 184.5（§0、§6、D.13） | 本文 |
| 文档：4310 状态 | 22:50 前后 → 22:44 从 main 重建；删除“当前仍是 main 服务端 + fix 网页”的旧状态。此后 4310 已换成 `7a2934ec8a`（12-09 19:57 重启），见状态行与 D.15 | §0 状态、§0 v11 |
| 文档：v10 数据文件 | `.json` → `.json.json`（`open-final-2026-12-08.json.json`、`open-final2-2026-12-08.json.json`） | §0 |
| 文档：对照入册 | 补 8 行两次 20 样本（243.2 / 230.6）、8 行 10 样本（188.9）、page20（236.9、max 362.4） | §0 |
| 未完成 | 应修 2 的“读早于订阅建立”窗口仍在，review 判其窄且本修复仍优于旧版；静窗 20 样本未跑；review 的建议项未逐条处理 | `review.md`、本文 |

### D.15 review 006 应修 1–7（2026-12-09，`fix/open-review-004`，未合并 main）

review 006（`perf-out/handoff/review.md`，12-09 21:35）判“有条件通过”、本批无阻断，列出应修 1–7 与建议 1–5。本批把应修 1–7 全部修完，仍未合并 main。

| 应修 | 处理 | 落点 |
| --- | --- | --- |
| 1：`status === "success"` 判据没有测试 | 新增反例：在途读期间缓存写入把 `dataUpdatedAt` 推高，随后该读失败——断言直读 1 次、列表为 `m1 m3 m2`。去掉 `queries.ts` 的 status 判据后 16 条里恰好这一条失败 | `packages/client/test/cache-message.test.ts`、`250fcc9567` |
| 2：失败退避 1 秒、无上限、无提示 | `OLDER_RETRY_MAX = 3`：失败三次后停手，显示失败药丸并等人点按钮再试；切换会话/话题复位计数。新增“连续失败后放弃”用例，把上限改成 1000 该用例失败 | `ChannelPage.tsx`、`channel-open.test.tsx`、`bf688eb630` |
| 3：`canDropOlder` 的“列表可滚”那一半没有测试 | 新增两条：滚上再滚回底部后，可滚的列表丢掉旧页并重新补页；不可滚的列表保留旧页。把 `canDropOlder` 改成只看 `autoFillOlder` 后第二条失败 | `channel-open.test.tsx`、`2d3b8bfcdb` |
| 4：“8 行”标签与数据是否同一构建 | 核对本会话的命令记录后确认标签是对的：21:26 改 `FIRST_ROWS` 10→8 后重建并重启 4311，到 22:0x 改 4 行之前没有再构建，三次运行是同一个 8 行构建；`响应→行` 45.0 与 50.6 / 50.2 的差是负载与样本差异。结论已写进 §0 | §0、`perf-out/open-review004*.json` |
| 5：4310 状态与文档不符 | 重新实测并改写：4310 pid `74031`，12-09 19:57:20 启动，代码 `7a2934ec8a`（= origin/main），health 200；`apps/web/dist` 12-09 20:27 构建，入口 `main-CcylbYrK.js`；4311 无监听 | 状态行、D.14 |
| 6：文档多处仍写旧状态 | 状态行补本批提交与 4310 现状；§6 修正“p95 从 199.6 降到 208.2”的方向；D.12 补“仅 18:38 那一次”与 4311 已停；§0 与 D.13 阻断 3 改为“有 6 项测试、真实短会话未复现”；D.13 注明顺序测试当时守不住修复；`open-window-thread-1.json.json`（21:18，20 样本，话题面板首帧窗口、`FIRST_ROWS` 仍 10，负载约 9，私聊 189.9 / 214.8）入册 | 本文 |
| 7：队列顺序测试守不住修复 | 改写：low1 用事务占住 lane（不占事件循环），low2 / low3 / high 在它等待时入队，期望 `low1 → low2 → high → low3`；把 `pglite.ts` 的 `lowFirst` 改回 main 规则后失败（得到 `low1 low2 low3 high`） | `packages/db/test/pglite-lanes.test.ts`、`fd33a74553` |

失败药丸的实现取舍：复用既有类名 `.channel__older` / `.channel__older-pill` 与既有但此前无人使用的 i18n 键 `channel.loadOlder`（pt-BR “Carregar mensagens anteriores”），按钮用 kit `Button variant="link"`，未新增 i18n 键、未新增 CSS，`olderFailed` 时隐藏 `DatePill` 以免两枚浮层重叠。手机端已有对应实现（`OlderRow failed` + `RetryLine`）。若要明确的“加载失败”措辞，需要新增 i18n 键并补齐全部 ready locale。

回归：全仓 typecheck、`check:boundaries`、改动 4 个文件 `biome check` 通过；`apps/web/test` 的 `channel-open`（6）、`channel`、`chat-fluidity`、`long-sessions` 与 `packages/db/test` 共 82 过、2 skip、0 失败；`packages/client/test` 2360 过、0 失败。

未处理（按 review 006 的真实编号；本批之前的清单把编号错位并漏了两条，已订正）：建议 2（`trimNow` 在 `scroller.current` 为空时 `canDropOlder` 为 `null`，older 页不再被清）、建议 3（`autoFillOlder` 的复位点仍只有会话/话题切换与滚动）、建议 4（自动补页与”调整范围”同帧可能各调一次 `loadOlder`）、建议 5（`apps/web/test` 全量”失败数 6 → 73”未能复现）；应修 2 的”在途读早于订阅建立”窗口仍在。另有三件不在 review 006 建议编号里的事：静窗 20 样本私聊未复跑（现有 20 样本 p95 没有一次 ≤200）、手机端首屏未实测、真实浏览器短会话未复现。合并 main 的门槛未定：review 006 建议等静窗 20 样本，另一份 `review-006-parallel.md` 答”可以合并”。以下为 review 006 当时的状态；建议 2/3/4/5 的处理见 D.16。

### D.16 review 006 建议 2/3/4/5 与 review 007（2026-12-10，`fix/open-review-004`，本批）

review 007（`perf-out/handoff/review.md`，12-10 01:16 复测 `66510bfc9a..85ccb0a637`）判“通过、无阻断”，列应修 1/2 与建议 1–6。本批把 review 006 剩下的建议 2/3/4/5 与 review 007 的应修 1/2、建议 1/2/3/5/6 做完；建议 4（手机端与网页端阈值不同）写成记录，不改代码。

| 项 | 处理 | 落点 |
| --- | --- | --- |
| 006 建议 2：`scroller.current` 为空时 `canDropOlder` 为 `null`，旧页不再被清 | 抽出并导出纯函数 `olderPagesMayGo(autoFilled, el)`（`!autoFilled && (!el \|\| el.scrollHeight > el.clientHeight + 1)`），`trimNow` 改用它：没有列表时也允许清旧页（没有东西要保护）。两条纯函数用例守它 | `ChannelPage.tsx`、`channel-open.test.tsx` |
| 006 建议 3：`autoFillOlder` 的复位点仍只有会话/话题切换与滚动 | 在四个只置假 `stick` 的位置补上复位：长回答被按住、focus 命中、跳转命中已在屏的消息、落在已读位置。新增“跳转到别处后 trim 可丢旧页”用例；去掉 `jumpTo` 的复位后旧页留着（`m-0` 仍在、60 行） | 同上 |
| 006 建议 4：自动补页与“调整范围”同帧可能各调一次 `loadOlder` | `olderAsking` ref 守卫：一帧内两次提问只发一次读，`.finally` 复位。去掉守卫后同帧两次滚动发 3 次读（期望 2） | 同上 |
| 006 建议 5：全量“失败数 6 → 73”未能复现 | 全量重跑并与 `85ccb0a637` 基线逐条对照：没有复现，本批也没有引入新失败，见下文“回归” | `apps/web/test` 全量日志 |
| 007 应修 1：本批没有 `request.md` | 写本批范围 `perf-out/handoff/request.md`（`perf-out/` 不入库） | `perf-out/handoff/` |
| 007 应修 2：D.15 的“未处理”清单编号错位且漏两条 | 已订正为 review 006 的真实编号，并补上建议 2 与建议 5；不在编号里的三件事单列 | D.15 |
| 007 建议 1：失败药丸写的是“加载更早的消息”，且失败时看不到日期 | 药丸改为 `errorText(t, error)` + kit `Button variant="link"` 的 `common.retry`（pt-BR “Tentar de novo”）；未新增 i18n 键。`olderFailed` 时仍隐藏 `DatePill`（同一位置只放一枚浮层），这是取舍不是遗漏 | `ChannelPage.tsx` |
| 007 建议 2：手动上滑的失败也计入 `olderRetries` | `loadOlder(limit, auto)`：只有首屏补页（`auto`）计入 `OLDER_RETRY_MAX` 并退避；手动上滑失败不计数、不退避。新增“手动失败不出现放弃药丸”用例（逐轮断言药丸为空、计数停在 6） | 同上 |
| 007 建议 3：放弃后不会自愈 | 列表读回来（`messages.dataUpdatedAt` 变化）时复位 `olderFailed`/`olderRetries`/`olderError`，首屏再给三次。新增“列表读回来再给几次”用例；把复位关掉后该用例失败（期望 >3、实得 3） | 同上 |
| 007 建议 4：手机端与网页端阈值不同，文档没写 | 见下文 | 本文 |
| 007 建议 5：`.channel__older` 的 CSS 注释仍只写“加载中” | 注释改为同时说明加载中药丸与失败药丸 | `layout.css` |
| 007 建议 6：表格引导句“负载约 8”与新行“约 9”；`:64` 概括句没带 214.8 | 引导句改为“都在 4311；负载约 8，最后一行那次约 9”；概括句补上 `open-window-thread-1` 的 214.8 | §0 |

手机端与网页端的阈值差异（007 建议 4）：网页端首屏补页失败后 1 秒退避、连续三次失败后停手并显示失败药丸（`OLDER_RETRY_MS = 1_000`、`OLDER_RETRY_MAX = 3`）；手机端 `useChatData` 第一次失败就 `setOlderFailed(true)` 并显示 `RetryLine`。两边都只影响“首屏补页”这条自动路径；手动上滑的失败两边都不放弃（本批把网页端对齐到这一点）。差异是历史实现留下的，本批不对齐：若要对齐，需要在手机端补退避与上限，属于另一批。

“在途读早于订阅建立”窗口（006 应修 2、007 仍列为未关闭但不要求）：本批不关，两条路径各有代价。① 客户端在 subscribed 路径不再让在途读顶替、并读一个 `recent` 小窗：每次打开多一个请求，直接压在 200ms 指标上。② 服务端在 `subscribed` 帧里带频道最新消息 id 作游标，列表已含该 id 就不读：零额外 HTTP 请求、还能省掉手机端每次订阅的 recent 读，但属于协议变更、需要 ADR。现状（`fetching` 快照顶替）严格优于 `dataUpdatedAt` 版本、窗口窄，建议走 ②，不在本批实施。

回归：`channel-open.test.tsx` 12 过 0 败；全仓 `typecheck`（12 个包）、`check:boundaries`、三个改动文件 `biome check` 全过。`apps/web/test` 全量 488 个文件分批跑完（每批单独进程，避免单进程卡死拖掉整轮）：5206 过、95 败，失败集中在 24 个文件（`desktop-sign-in` 15、`live-slides` 12、`desktop-owner` 12、`live-canvas-tools` 8、`live-conversation` 7、`live-page` 7、`github-orgs` 6、`dm-header` 5、`live-spreadsheet` 5，其余每个 1–2 条）。把这 24 个文件作为一组在 `85ccb0a637` 基线工作副本上重跑：两边都是 358 条里 188 过、170 败、1 error，失败集合逐条相同（两边差集都为空）。同一组文件放进同一个进程会互相干扰，所以这一次的数字比 95 高，但两边完全一致。`header-search.test.tsx`（跑完 4 条后卡住）与 `jump-window.test.tsx`（一条不出）在基线上同样卡住，不是本批引入；`jev.test.tsx` 与 `new-event.test.tsx` 在分批时被打断，单独重跑两边都是 17 过、6 skip、0 败。结论：review 006 建议 5 里的“失败数 6 → 73”没有复现。严格说，基线对照覆盖的是这 24 个既有失败文件这一组，通过的文件没有在基线重跑，所以证据支持的是“既有失败集合内没有引入新失败”。

回归里的一条新发现：把断言从节点改成计数。`expect(document.querySelector(...)).toBeNull()` 失败时，bun 会把整个列表节点打印出来，而列表在这个状态下一直在重绘，打印永远回不来——进程吃满 CPU、不退出、stdout 也不 flush。带步骤标记重跑后，最后一步停在“等完 800ms”，卡在两条 `expect` 上——这一次卡住的直接原因就是它；此前把原因归到 `waitFor` 空转的判断没有再复现。本批把 `channel-open.test.tsx` 里所有 `document.querySelector(...)` 的存在性断言改成计数（`rowsOf(id)`、`pills()`），失败只打印一个数字；改完后同一个失败在 1.2 秒内正常报出。两条按 name 找按钮的 `getByRole` 断言仍在（`:188`、`:198`），变异失败时仍会打印整列 DOM——独立审查实测 2.4 秒内报出，没有卡死。

变异验证（确认新用例守得住修复）：M1 去掉 `olderAsking` 守卫 → “同帧两次只读一页”失败（期望 2、实得 3）；M2 去掉 `if (!auto) return;` → 手动失败从第 3 次起出现放弃药丸；M3 去掉 `jumpTo` 的 `autoFillOlder` 复位 → `m-0` 仍在、60 行（干净版 `m-0` 已丢、30 行）；M4 把复位 effect 改成 `if (true) return;` → “列表读回来”失败（期望 >3、实得 3）；M5 药丸文案改回 `channel.loadOlder` → 失败的是“连续失败后放弃”与“列表读回来再给几次”两条（都按 name 找 “Tentar de novo” 按钮）；“手动失败不出现放弃药丸”不守这一条，它守的是药丸不出现。独立审查逐项复验了 M1–M4，与本段一致。

### D.17 独立审查与应修（2026-12-10，`fix/open-review-004`）

独立审查（只读，11:14–11:24，审 `85ccb0a637..71a550ee5e`，结论与全部命令在 `perf-out/handoff/review.md`）判“有条件通过”：没有阻断级缺陷，1 条应修 + 文档 2 处与事实不符。审查方复跑 `channel-open` 12 过 0 败，并逐项复验了 M1–M4，与 D.16 一致。

应修 1（已修，`1688cb6f93`）：`adjustFirst`（「Ajustar trecho」范围定位）effect 是第二个 `auto=false` 调用点。失败时 `.catch` 把 `olderState` 置回 `idle`，`olderState` 又在 effect 的依赖里，于是它按网络往返节奏自动重问——不计数、不退避，也没有放弃药丸。基线同一 effect 也会重问（重问是既有行为），但基线的失败计入 `OLDER_RETRY_MAX` 并最终给出药丸；本批把这条路径的计数与药丸一起去掉了。修法：该调用点改为 `loadOlder(OLDER_PAGE, true)`，并在 effect 守卫里加 `if (olderFailed) return;`（依赖补 `olderFailed`），放弃后只剩药丸按钮会再问。这是代码路径判断，没有真实浏览器实测；`apps/web/test` 里没有任何用例覆盖 adjust 路径，所以这条修复没有测试守着。

文档订正（审查指出，均已改）：① M5 的落点——失败的是“连续失败后放弃”与“列表读回来再给几次”，不是“手动失败不出现放弃药丸”；② “所有把节点交给 matcher 的断言改成计数”不准确，两条 `getByRole` 按钮断言仍在；③ “本批没有引入新的失败”补上证据范围（只覆盖 24 个既有失败文件组）；④ D.15 的“未处理”段标明那是 review 006 当时的状态。另按建议 6 放宽了复位 effect 的注释：唤醒它的是任何一次成功的列表读，不只是重连或重新拉取。

未采纳的建议：④ 收紧 `olderPagesMayGo` 的 `!el` 分支——收紧等于把 review 006 建议 2 改回去，而放开的代价只是列表重新可见时重拉一次；⑤ 给“手动失败不出现放弃药丸”补“失败不计入 `olderRetries`”的可观测断言——需要一条能在手动失败之后再触发自动路径的用例，本批没做；⑦ `olderAsking` 在请求悬挂时永久为真——与基线 `olderState = "loading"` 悬挂等价，不是本批新增。

审查方无法核实的三件事（原文已写明）：review 006/007 的原文不在本机，007 应修 2 所称“编号错位并漏两条”无法判定；全量套件、typecheck/biome、4310 读数按只读约束未复跑；手机端阈值差异的描述由协作者核对。

### D.18 订阅游标、两个测试缺口与 mini 上的实测（2026-12-10，`fix/subscribed-cursor`，本批）

范围 `c12966cd41..8cfc0b1de2`，两个提交：`db484f6e23`（两个测试缺口）、`8cfc0b1de2`（订阅游标与 ADR 0279）。本批在 mini 上做，工作副本 `/Users/ouweibing/agentes-fix-007`；`perf-out/` 不入库，产物路径写在下面。

#### ④ 关闭“在途读早于订阅建立”的窗口（D.16 记的路径 ②）

D.16 把两条路径的代价写清楚并建议走 ②，本批实施：

| 落点 | 改动 |
| --- | --- |
| `apps/server/src/realtime/ws.ts` | 新增导出 `latestMessageId(db, orgId, channelId)`：频道最新**顶层**、未删除消息，一次索引 `limit 1` 查询（`order by created_at desc, id desc`），失败返回 `null`；三处 `subscribed` 帧都带 `latestMessageId`。口径与频道消息列表 `listMessages` 的顶层范围相同；侧栏与收件箱的预览还会额外排除本人 routine 消息、静默通知与 `mediaAfter`，所以“与会话列表同口径”这句话偏宽，改成这一句 |
| `packages/client/src/realtime/connection.ts` | `ServerFrame` 拆成 `subscribed`（`latestMessageId?: string \| null`）与 `unsubscribed`；`onSubscribed(channelId, latestMessageId)`，派发处 `frame.latestMessageId ?? null` |
| `packages/client/src/api/queries.ts` | `catchUpChannel` 新增 `upTo`：在途读落地后，频道自己的列表已含该 id 就不读，不含就读（有游标时在途读**不再**顶替）；无游标（resync、超大 `message.created`、旧服务端）行为不变 |
| `apps/web/src/realtime/context.tsx` | `resync(upTo?)` → `catchUpLists(..., upTo)` |
| `apps/mobile/src/features/chat/live.ts` | `catchUpChannel(..., { upTo: latestMessageId })`：手机端每次订阅的 recent 读，在列表已是最新时省掉 |
| `docs/adr/0279-…md` | Status: Proposed，含 Context / 4 条 Decision / Consequences；`docs/adr/README.md` 表尾追加一行 |

游标只管频道自己的列表：话题面板的列表可能恰好把频道最新顶层消息当作根消息，而它的回复是另一回事，所以话题列表照旧读（ADR 0279 决策 3，有一条用例守它）。

**真实浏览器 A/B（本批最硬的证据）**：同一份脚本（`/tmp/perf-tools/session.mjs`）对 4311（main，旧代码）与 4312（分支代码 + 分支 dist）各跑一次窗口场景——打开会话的那次读在服务端**立刻**应答（快照早）、页面 2.5 秒后才收到；页面自己的 `subscribe` 帧延迟 1.5 秒（服务端确认晚）；在两者之间用 API 说一句话。这句话不会作为事件到达（新旧代码都一样），只有知道服务端确认时最新消息是什么的补账才能找到它。**每侧只跑了一次（n=1）**：它证明的是“窗口在 main 上复现、在本分支上关闭”，不是概率意义上的对比。

| 实例 | `subscribed` 帧 | 确认后的补账读 | 这句话出现在列表里 |
| --- | --- | --- | --- |
| 4311（main） | 无 `latestMessageId` | 0 次 | **否**（窗口复现） |
| 4312（本批） | `latestMessageId` = 那句话的 id | 1 次（@2573ms） | **是** |

同一次会话的其余读数（4312，合成数据、mini；数字取自产物 `perf-out/session-2026-12-10/session-4312.json`，不是被重跑覆盖前的那一轮）：冷打开点击→行 393.9ms、首屏 31 行、稳定后 52 行；热打开 483.3ms、首屏 81 行、稳定后 107 行；打开期间说的一句话作为事件落地；每次打开的 `subscribed` 帧都带游标，安静窗口里确认后**没有**额外的 messages 读（另一次读是首屏补页的 `before=` 读，不是补账）。截图 `perf-out/session-2026-12-10/session-4312-*.png`（4311 同名）。

一处既有的潜在抖动（本批未改）：`catchUpChannel` 用 `state.dataUpdatedAt > before` 判断“在途读落地”。缓存写与读落地落在同一毫秒时这个判断为假，会多发一次读。生产上一次读要几毫秒，但新写的“无游标”用例在整文件跑时正好撞上（多发一次读 → 用例挂住 30 秒）。用例里给缓存写留了 5 毫秒（`packages/client/test/freshness.test.ts:322` 是 `setTimeout(r, 5)`；注释里写的是“a millisecond”，代码是 5）；生产判断保持原样，不把范围扩到本批之外。

#### ⑤ 两个测试缺口

| 缺口 | 用例 | 结果 |
| --- | --- | --- |
| `adjustFirst` 修复无用例 | `?adjust=<threadId>` 打开、更早页全部失败 → 药丸出现（≥3 次问）且之后不再自动问 | 过 |
| 手动失败不计入 `olderRetries` 缺可观测断言 | `openShort(true)`（更早页一开始就失败），在首屏退避的 1 秒窗口内手动上滑 2 次 → 3 次失败后仍无药丸，随后首屏自己的 3 次才出药丸 | 过 |

`channel-open.test.tsx` 整文件 14 过 0 败。写第二条时踩到两点，都写进了用例：整文件跑时必须先 `listSizeFromTheStart()`（否则窗口不展开，滚动事件走 `revealMore()` 而不是 `loadOlder()`，行数停在 `FIRST_ROWS`），以及 `localStorage.clear()`（前面用例留下的已读位置会让会话不在末尾打开，而不末尾打开就不补首屏）。

#### ② 静窗 20 样本基准（合成数据、mini、4311、新 dist）

产物：`perf-out/open-mini-seed-2026-12-10.json` / `.md`（每样本 `urls` 与三段拆分）。**这些是合成数据、mini、4311 副本上的读数，不能与历史 v10 真实实例的数字直接比较**；种子数据由仓库自带脚本生成（`/tmp/seed.log`：12 agents、40 channels、12315 messages written；4311 的频道接口返回 40 个频道，另有 12 个 agent 私聊），账号 `ana@example.com` 手工补了一条 credential 记录才能邮箱登录。

| 场景 | p50 | p95 | max |
| --- | --- | --- | --- |
| channel-settled | 92.8ms | 102.1ms | 102.3ms |
| channel-cold | 83.7ms | 104.9ms | 186.4ms |
| channel-warm | 116ms | 147.8ms | 209.4ms |
| dm-cold | 325.1ms | 684.4ms | 1222.9ms |
| dm-warm | 112.3ms | 120.9ms | 123.4ms |
| dm-settled | 404.9ms | 502.9ms | 519.5ms |
| thread-cold | 130.7ms | 145.1ms | 156.7ms |
| thread-settled | 140.8ms | 157.7ms | 235.8ms |
| panel-nav（10 次） | 223ms | 228ms | 235ms |
| toggle（20 次） | 52.4ms | 68ms | 103.2ms（关闭 p95 97.8ms） |

dm-settled 首样本绘制前的 35 个请求：messages×3、link-preview×3、active-runs×2、threads×2，其余各 1（models / agents/:id/desktop / speech-key / push/web / approvals / consultations / agents/:id / agents/:id/access / usage / artifacts / channels/:id/read / pins / follow-ups / members）。

#### ③ 真实浏览器短会话与手机端

真实浏览器（headed Chrome，1440×900）短会话在 4312 上做完，读数见 ④ 的表：冷/热打开都有行、没有空屏、打开期间说的话落地、每次确认帧都带游标、安静窗口里确认后没有额外读。

手机端首屏**在 mini 上做不了**：`apps/mobile/package.json` 只有 `react-native-webview`、没有 `react-native-web`，本机没有 Xcode（`xcrun simctl` 无输出）。同一页在 390×844 的网页端读数是 4312 = 121 行、4311 = 100 行，但那是网页端，不是手机端自己的应用，不能当作手机端首屏实测。

#### ① dist 与 4310

`apps/web/dist` 重建后 4310 用新 dist 跑在 4310 端口。两个坑记在这里：服务端端口键是 `PORT`（`packages/config/src/schema.ts:108`），仓库 `.env` 里的 `HOST_PORT=3100` 不是服务端端口，用 `--env-file=../../.env` 起会监听 3000；第一个实例占着 `.local-pglite` 锁时第二个实例报 `DatabaseInUseError`，`kill -TERM` 无效、`kill -9` 才结束。4310 最终用专用环境文件 `/tmp/env-4310` 起（`PORT=4310`、`PUBLIC_URL`、`EXTRA_TRUSTED_ORIGINS`、`WEB_DIR`、pglite 数据夹）。**注意：mini 的 `.local-pglite` 是空库，用户真实数据在已掉线的 MacBook 上**——4310 现在指向空库实例，是否沿用这个端口需要用户决定。

#### 回归

- 全仓 `typecheck`（17 个包）全过；`biome check` 8 个改动文件干净。
- `apps/server/test/ws.test.ts` 22 过 0 败（含新用例：话题回复不成为游标、重复订阅带同一游标）；`packages/client/test` 全量 2364 过 0 败（`freshness` 11 过 0 败，含 4 条游标用例）；`apps/web/test/channel-open.test.tsx` 14 过 0 败；`apps/web/test/live.test.ts` 52 过 0 败。
- `apps/web/test` 里实时相关的 7 个文件（realtime-freshness、chat-live、live-conversation、thread-realtime、row-freshness、channel、live-placement）同进程跑是 136 过 7 败；把改动暂存后在干净 main 上跑同样 7 个文件，失败集合逐条相同（都是 `live-placement` 的 7 条），单跑 `live-placement` 是 19 过 0 败——同进程互相干扰，不是本批引入。
- 未跑：全量 `apps/web/test`、全量 `apps/server/test`（本批只跑改动覆盖到的文件）。

### D.19 独立审查（review 008）与三条应修（2026-12-10，`fix/subscribed-cursor`）

审查范围 `c12966cd41..ba13f1ad5f`，由独立审查方只读完成（10 次变异验证全部还原，结束时工作副本干净、HEAD 未变）。结论**有条件通过**：游标本身（重点 1、2、4）正确，没有漏读场景；列 3 条应修 + 8 条建议。原文 `perf-out/handoff/review-008.md`（不入库）。三条应修已在本批修完，提交 `e47395ac0c`。

#### 应修 1：游标读的空档里被 drop，不能再确认

`latestMessageId(...)` 是 `await`，空档里可能发生服务端 drop（归档、周期复检、单频道撤销——只发 `unsubscribed`，不关连接）。危险交错：客户端先收 `unsubscribed` 排上重订，随后迟到的 `subscribed` 清掉重订并把 `confirmed` 置真；客户端以为已订阅而服务端已无监听，游标命中时又跳过补账读，事件静默丢失。修法：三处发帧前复核 `ws.readyState === 1 && ws.data.subscriptions.has(channelId)`，不满足就不发帧。

新用例 `a channel dropped while its cursor is read is not confirmed afterwards (ADR 0279)`：`heldChannelChecks` 多接一个 `holdsCursor` 参数把游标查询也按住，订阅建立后在游标窗口内发 `channel.archived` 组织事件，断言该频道只收到 `{ type: "unsubscribed", reason: "archived" }`。把复核改成 `if (true)` 用例即红（收到 5 帧而不是 1 帧）。

连带改动（**改了既有用例的期望**）：`a channel subscribed while the periodic membership check runs stays subscribed` 原来要求每对 subscribe/unsubscribe 都得到 2 帧。现在订阅在游标读期间被取消就不再确认——频道已经不存在，确认它就是谎报——循环改为等 `unsubscribed`，仍然断言“没有 `error`、没有带 reason 的 `unsubscribed`、最后一次 subscribe 被确认”。

#### 应修 2：游标用例的第二个断言是空断言

`next` 从已持有的帧里找且不消费帧，第二个断言立刻命中第一帧，路径 ①② 的游标实际没有覆盖。改为用例内 `nextNew(from, pred)`，只看 mark 之后到达的帧。变异验证：把“已订阅早退”那处游标改成 `"WRONG-SITE1"`，用例现在会失败（改前是 1 pass）。

#### 应修 3：`Ajustar trecho` 用例不守 `adjustFirst`（只守住了两半）

原用例的药丸与“不再自问”都来自首屏补页自己的三次失败，与 `adjustFirst` 无关（审查的四种变异全绿）。重写为“更早页全部失败 → 三次后出药丸 → 之后不再自问”，断言 `olderCalls === 3` 且之后不再增长。变异复验：

| 变异 | 结果 |
| --- | --- |
| a：`adjustFirst` 改回 `loadOlder(OLDER_PAGE)`（不计入上限） | 红 |
| b：去掉 `if (olderFailed) return;` | 红 |
| d：整个 `adjustFirst` effect 停用 | **仍绿** |

d 不红的原因已定位：调整段不渲染消息行（实测 `.ac-msg` 为 0 行），列表永远不可滚动，所以首屏补页在调整段里也会一直问，并且先到三次上限出药丸；两条路径的请求签名完全相同（`limit=50` + 同一个 `before`），测试无法在 API 层区分。用例注释里写明了这一点。**计数（a）与停止（b）这两半守住了，“effect 本身在问”这一半没有守住**；要守住需要生产侧给调整段的问一个可区分的信号，本批没做。

#### 回归

`apps/server/test/ws.test.ts` 23 过 0 败（116 断言，新增 1 条）；`apps/web/test/channel-open.test.tsx` 14 过 0 败（211 断言）；全仓 `typecheck` 过；3 个改动文件 `biome check` 干净。

#### 建议 8 条的处置

已订正 D.18 的 6 处：① 口径措辞（与 `listMessages` 顶层范围同口径，不是“与会话列表同口径”）；② 1227/1263 行读数改回产物里的值（冷 393.9ms/31/52、热 483.3ms/81/107、网页端 390×844 是 4312=121 行、4311=100 行）；③ “1 毫秒”改为 5 毫秒（`freshness.test.ts:322` 是 `setTimeout(r, 5)`）；④ client 全量 2364；⑦ A/B 每侧 n=1 已在正文标注；⑧ 种子规模改为 12315 条消息、40 个频道（另有 12 个 agent 私聊），依据 `/tmp/seed.log` 与 4311 的频道接口。

未采纳的两条（留作后续）：⑤ web/mobile 两处接线（`resync(upTo)`、`useChatLive` 传 `upTo`）没有任何测试，grep 不到 `latestMessageId`/`upTo`/`onSubscribed`/`catchUpLists`；⑥ 游标命中的隐含前提“列表含最新消息 ⇒ 最新页完整”没有代码守护。

### D.20 审查建议 ⑤⑥ 与应修 3 的另一半（分支 `fix/review-008-followups`）

三件都只改测试与注释，没有改生产行为。

#### ⑤ web/mobile 两处接线补测试

web（`apps/web/test/realtime-freshness.test.tsx`，新增 3 条）：确认帧之后数“无 `threadId` 且无 `before`”的频道读。

| 用例 | 断言 |
| --- | --- |
| a list that holds the cursor reads nothing when the server confirms | 游标命中 → 0 次读 |
| a list that lacks the cursor reads what it missed | 游标未命中 → 有读，且那句话落地 |
| an old server's confirmation, without a cursor, still reads | 无游标 → 照旧读 |

变异验证：把 `context.tsx` 的 `catchUpLists(api, qc, streams, orgId, channelId, upTo)` 去掉 `upTo`，第一条即红（另外两条仍绿——它们守的是“该读的时候读”）。

mobile：**没有补上**。两条路都走不通：手机端没有 RN 渲染器也没有 `renderHook`，行为测试做不了；仓库的 ratchet 又明确不让新增“读源码当断言”的手机测试（`apps/web/test/text-pin-ratchet.test.ts` 的 `no new phone test reads the app's source as text`——基线里 240 个旧文件留着，新文件即红；我按审查建议写好并加固的那条一跑全量就把它跑红了，已撤）。所以 `live.ts` 里把 `upTo: latestMessageId` 传下去那一行**没有覆盖**；帧 → connection → `onSubscribed` 这一段由 web 用例覆盖。要补只有两条路：把接线抽成 `logic.ts` 的纯函数再测，或更新 ratchet 基线（`UPDATE_RATCHETS=1`，基线会多一个文件）。

#### 应修 3 的另一半：让用例守住 `adjustFirst` 本身

D.19 里变异 d（整个 effect 停用）仍绿。做法是测试侧把首屏补页排除掉，不动生产代码：

- 调整段加 `&m=m-100`（一条已在首屏里的消息）：`opensAtEnd` 因此为假（`ChannelPage.tsx:1775`），首屏补页 effect 的第一道守卫 `if (!opensAtEnd || …) return;` 直接返回，一次都不问；`adjustFirst` 的守卫不看 `opensAtEnd`，照旧问。
- （**已作废**，见 D.21 应修 2）失败的读延迟 30ms 再抛：让“问 → 失败”之间真的渲染一次 `olderState: loading`，effect 的依赖因此变化、才会再问。调整段的问原本靠首屏补页的 `olderRetryTick` 驱动补问；补页停用后，状态若被 React 合并成一次渲染，effect 不会重跑——实测会停在 2 次。现在 `adjustFirst` 有自己的退避，测试里不再有延迟。
- 等“失败的药丸”而不是“任何药丸”：`.channel__older` 在 `olderState === "loading"` 时也渲染，用 `pills()` 会把在途的转圈当药丸，断言会提前通过。

结果：`olderCalls === 3`、出药丸、之后 2.5 秒不再增长。变异复验（全部红）：

| 变异 | 结果 |
| --- | --- |
| a：`adjustFirst` 改回 `loadOlder(OLDER_PAGE)` | 红（不出药丸） |
| b：去掉 `if (olderFailed) return;` | 红（出药丸后继续问） |
| d：整个 `adjustFirst` effect 停用 | 红（不出药丸） |

顺带发现（**已修**，见 D.21 应修 2）：调整段 + `?m=`（焦点消息）时 `opensAtEnd` 为假，首屏补页不再驱动 `olderRetryTick`，`adjustFirst` 的重试链因此断在第 2 次问上——真实的链接（`?adjust=…&m=…`）会停在两次问、没有药丸。

#### ⑥ 游标命中的隐含前提

前提：列表含最新消息 ⇒ 列表就是最新页、完整。成立的原因：`around` 页与更早页都写在 `keys.olderPages`（`["org", orgId, "older-pages", channelId]`，不在频道前缀下），不写 `keys.messages`；最新页的读才写它。**但 socket 事件原本也会**：一条顶层消息就能把空键写成单行列表——review-009 复现了这条路径，修法见 D.21 应修 1。

守护（`apps/web/test/channel-open.test.tsx` 新增 1 条 `the cursor's premise`）：打开 120 条的会话并跳到 `?m=m-10`，断言 `keys.messages` 仍是 30 行、末行 `m-119`、不含 `m-10`，而 `m-10` 那行在屏幕上（围绕页确实读了）。变异验证：在 `showAround` 里加一行把 `page` 写进 `keys.messages`，用例即红（收到 110 行而不是 30 行）。

同时在 `catchUpChannel` 的游标分支注释里写明了这个前提与它的依据，并指向该用例。**没有加生产侧的硬校验**（例如要求 `queryKey.length === 5`）：今天 `messages` 前缀下只有频道自己的列表一个键，加了会改变“哪些查询会被补账读”的语义，留给将来真出现第二个键时再定。

#### 回归

`channel-open.test.tsx` 15 过 0 败（新增 2 条、改写 1 条）；`realtime-freshness.test.tsx` 10 过 0 败（新增 3 条）；`packages/client/test/freshness.test.ts` 11 过 0 败；全仓 `typecheck` 过；4 个改动文件 `biome check` 干净。**断言数不再写**：`waitFor` 轮询会重复调 `expect`（review-009 测到 200–202，与这里原先写的 203 不符）。

### D.21 review-009 的两条应修与采纳的建议（同一分支 `fix/review-008-followups`）

独立审查（organizer `o_000xWKmhiNS`，只读，范围 `becd8db21d..6fb90ae4b1`，结论在 `perf-out/handoff/review-009.md`）判**有条件通过**：三件本身都成立（它复现了我全部 5 个变异，另外把 `resync()` 与 `connection.ts` 交帧两环分别改坏，web① 都红；adjust 单独 10 次、整文件 3 次不抖），列 2 条应修 + 若干建议。两条应修都已修完。

#### 应修 1：前提守护只守住了 `around` 读路径，socket 写路径会违反前提

它用对照组复现：列表的读失败后，一条顶层 `message.created` 把空键写成单行列表（`cacheMessage` 原本只对**话题**消息有“无数据先 refetch”的守卫），随后带游标的确认帧让 `catchUpChannel` 跳过补账读——同一前置状态下不带游标会读（列表修成 4 行）、带游标不读（停在 1 行）。它验过两个候选判据：`status === "success"` 无效（socket 写会把 status 置成 success）；`keptLive(...)` 能堵住，但会打掉两条现有契约用例。

修法（从写的一侧根治，不动游标判据）：`cacheMessage` 的守卫从“仅话题”扩到“顶层消息也一样”——列表键没有数据、也没有在途读时，事件与发送**不**凭空造列表，先 `refetchQueries({ type: "active" })`；只有 catch-up 自己读回来的页可以开列表（新参数 `{ fromRead: true }`，`catchUpChannel` 传入）。话题侧行为不变。

新用例（`packages/client/test/freshness.test.ts`）`a list a live message started from nothing is not taken for the newest page: the confirmation reads`：读失败 → 事件落下 → 列表仍无数据 → 确认带游标 → 补账读发生，且 catch-up 的页把列表填成 `["m-1","m-2"]`。变异验证：把守卫改回“仅话题”，用例即红。

#### 应修 2：adjust 用例的绿依赖测试里的 30ms 延迟

去掉延迟后只问 2 次、无药丸（`adjustFirst` 没有自己的退避，靠 `olderState` loading→idle 触发重跑；快速失败时两次更新被 React 合并、依赖没变就断链——测试与生产断链是同一个机制）。

修法（生产侧）：`adjustFirst` effect 自己排退避——`olderRetryAt` 未到就 `setTimeout(() => setOlderRetryTick((n) => n + 1), wait)`，依赖加上 `olderRetryTick`；到点才 `loadOlder(OLDER_PAGE, true)`。测试里的 30ms 延迟删掉，并加一条断言“三次问之间至少隔 500ms”（退避是 1 秒）。

变异复验（全部红）：a `loadOlder(OLDER_PAGE)`、b 去掉 `if (olderFailed) return;`、d 整个 effect 停用、**e 去掉自己的退避**（原来绿，现在红）。D.20 里“调整段 + `?m=` 断在第 2 次问、没有药丸”那个缺口随之修掉。

#### 采纳的建议

- mobile 文本断言：**撤掉**。按审查建议加固完（不写死 `offSubscribed`、显式断言结束标记、空白归一化）后跑全量，`apps/web/test/text-pin-ratchet.test.ts` 的 `no new phone test reads the app's source as text` 立刻红——仓库不让新增读源码的手机测试。所以 mobile 接线仍无测试，两条出路见 D.20 ⑤。
- premise 用例补上更早页那一半（`the cursor's premise: an older page read on scroll-up stays out of the list's key`）：补页读回更早页后，`keys.messages` 仍是 30 行、末行 `m-119`。变异验证：`loadOlder` 把页写进 `keys.messages` → 红。
- D.20 的断言数删掉（`waitFor` 轮询会重复调 `expect`，审查测到 200–202，与写的 203 不符）。

未采纳：给游标判据加生产侧硬校验（`keptLive`/键长）——写的一侧已经堵住，判据再收窄会打掉两条契约用例。

#### 回归

改动文件：`apps/web/test/channel-open.test.tsx` 16 过 0 败；`apps/web/test/realtime-freshness.test.tsx` 10 过 0 败；`packages/client/test/freshness.test.ts` 12 过 0 败；`apps/web/test/text-pin-ratchet.test.ts` 2 过 0 败（撤掉手机测试之后）。client 全量 2365 过 0 败；mobile 全量 3572 过 0 败（少掉的就是撤掉的那一条）；全仓 `typecheck` 过；5 个改动文件 `biome check` 干净。

web 全量（`bun test apps/web/test`）**一次跑不完**：跑到 `header-search` 之后挂住不再输出，本分支与干净 main（worktree `agentes-fix-007` @ `57494805f5`）挂在同一处。分两批对照，两边失败**逐条相同**：

| 批次 | 本分支 | 干净 main |
| --- | --- | --- |
| 挂住前跑到的 210 个文件 | 21 条 | 21 条（同一批用例） |
| 剩下 278 个文件单独跑 | 694 条（2274 过 / 6 跳 / 1 error） | 694 条（2269 过 / 6 跳 / 1 error） |

两批的失败清单用 `comm` 逐条比对，差集都是空的（分支多出的 5 条用例全过）。这 694 条是同进程互相干扰（`TypeError: undefined is not an object (evaluating 'socket.open')` 56 次、找不到 `[data-testid="editor"]` 等）：单独跑 `live-conversation` / `live-page` / `settings-nav` / `message-markdown` 都是全绿；单独跑 `message-links` 与 `import-flow` 各有 1 条失败，干净 main 上同样失败、同一用例。本批唯一新增过的那条（ratchet）已经随手机测试撤掉而消失。
