# AGENTS.md — 博客评论外链管理器

> 面向 AI 编码代理的项目说明。读完本文件即可上手修改本项目。

## 本地安装与运行环境（2026-12-07）

- 开发/自动化用独立数据目录 `~/Library/Application Support/bcm-automation`（权限 700），不是 Chrome 头像里的“个人资料”，不出现在头像菜单，只能靠启动参数进入。启动器：`~/Applications/博客评论管理器 Chrome.app`（内部为 `open -na "Google Chrome" --args --user-data-dir=…`，默认不带任何调试端口）。改代码后在 `chrome://extensions` 卡片点 🔄 即可，不必重装。
- 官方 Chrome 137+ 不能程序化安装本地扩展：`--load-extension` 失效、CDP 的 `Extensions.loadUnpacked` 仅当前会话有效（重启即消失）、策略只允许商店强装。本地已解压扩展必须经 `chrome://extensions` 界面装一次才持久；需要自动化时临时加 `--remote-debugging-port` + `--enable-unsafe-extension-debugging`，仅绑定 127.0.0.1，用完关闭。长期免手动可换 Chrome for Testing。
- 资源清单导入只发 `importResources` 消息（与面板「导入资源清单」同一入口，内部 `parseDelimited` + `mapResourceRows` 后按 `[targetDomain,url]` 合并），不要直写 IndexedDB。CSV 的 `domain` 是资源自身域名，不是同行域名（后者读 `urlTo` / `Discovered From` / `同行域名`），否则 `targetDomain` 为空。
- 验证码、登录与最终 Submit 归人工：检测到验证/登录页停住，不导航、不刷新、不抢焦点，人工在同一窗口处理后再继续；不绕验证码（不打码、不伪造 `navigator.webdriver`、不注入绕过脚本）。
- 上述细节与命令见 `docs/工作台使用流程.md` 的「专用浏览器配置与本地安装」。

## 每日计划与提交确认（2026-12-07）

- 本次在现有工作台增量修改，不引入 Domain/Page/槽位模型。IDB v8 新增 `dailyPlans`，主键 `[projectId,date]`。项目 ID 沿用原主地址；`assistantTask.projectId` 是项目身份，`targetUrl` 是本条实际目标，可以是当天配置的内页。新发布与跳过记录保存 `projectId`；旧记录缺省仍按原 targetUrl 归属，不能自动吞并旧内页项目。
- 每日设置为每个目标 URL 指定数量并自动求和，按项目和本地日期隔离。未设置日期沿用此前最近一次保存的页面、数量和锚文本配置（不读取未来配置），首次默认主地址 10 条；合计上限沿用 100，未完成额度不滚存。进度来自真实提交历史，改计划或删资源不清零，已移出计划目标的提交仍计入总额度。切目标时重新准备内容，提交锁不允许跨目标重用。
- 每日设置的有效修改自动保存到 IDB：添加／删除锚文本即时排队，输入修改防抖保存，串行写入以免旧请求覆盖新词组。状态明确显示保存中、已保存或验证失败未保存；换日期、返回、切页和面板重载按钮先等待保存。无改动只读不另存日期；无效／未填完整的目标行不能保存或静默离开。
- 正常人工发布仅点“已提交，下一条”，`published.status=submitted`，不等待链接出现、不区分成功和待审核，也不自动设置资源 verification=verified。明确无法提交时另记异常/跳过。可选自动提交保留原文档/表单/批次校验，需新文档或本次新增回显证据，稳定且无明确错误才记 submitted；单纯静默不能记账，外链存活交由回查；未知/失败不自动重投。
- 回查首次为提交后 24 小时，另在第 7 天检查。24 小时未见先等第 7 天；从未出现过则未生效，曾出现后缺失则疑似移除。验证码、访问限制、缺失框架或超时显示无法检查，不作失效依据。页面可索引提示不代表 Google 收录。旧回查调度在恢复时兼容迁移，历史时间、备注保留。
- 用户明确点“删除资源”后，按页面 URL 删除 analysis/backlinks 的所有来源归档；不删除同域其他页面、published/publishAttempts 或当天计数。不新增停用/归档流程。回查异常只提供删除入口，不自动删除。

本节覆盖下方此前成功/待审核确认、立即首次回查、hidden 每 12 小时重试和固定单目标的描述；其他提交锁、侧栏关闭停止接续及数据边界继续有效。

## 定时任务可见性（2026-12-07）

- 侧栏底部“定时任务”只读展示所有项目的回查排期，通过 `scheduledTasks:get` 读取真实 Chrome alarm、IDB 排期、当前内存队列和专用标签引用，不触发回查。每日发布仍需显式开始。
- `backlinkScheduler` 经 `save` 持久化到期扫描开始/完成时间与错误；扫描完成不等于逐条回查完成。仅内存中的当前任务显示执行中，重启遗留标签显示待恢复，失败刷新保留旧数据并明确提示过期。

## 已登录后的单评论框（2026-12-09）

- 当前候选表单经 DOM 验证只有可编辑评论框、没有可编辑昵称／邮箱／网址栏时，保存 `manual.formFields`，跳过品牌昵称确认与身份生成，直接按原文准备摘要、评论并填表。未知或未验证字段不能按此放行；登录／验证码仍须人工处理。
- 此类表单默认启用正文链接，不要求已有评论外链样例；用户可关闭本条开关，重检保留选择。正文生成不再由文章与网站用途的自然关联判断拦截，关联较弱也必须提供带链接草稿，由用户提交前检查、修改或删除；仍逐字使用当前实际目标页的有效锚文本：优先用本页配置，内页留空时继承项目首页；两处都没词时提示补充，不自由选词。继承词组不改变链接的实际目标地址。其他表单沿用原证据与手动开关策略。
- 填表前重新核对同一候选的可编辑身份字段，发生变化时要求重检；只填已验证候选，不修改已登录账号或自动注册登录。此节覆盖下方单评论框仍必须身份准备、昵称确认及正文外链证据的旧描述。

## 每日目标锚文本（2026-12-07）

- `dailyPlans.targets` 仅保存单组 `anchors`，内页留空时继承项目首页词组，不把继承结果写回内页配置。旧 `brandAnchors` 读取时合并去重到对应页面的 `anchors`，旧 `brandPercent` 不再生效，保存时移除旧字段。内页仍按所属项目和本地日期配置。
- 首页和每个内页分别保存锚文本组，标签输入支持回车添加、多行粘贴和逐词删除。每次优先从当前目标页的候选词中随机选择；内页留空时从本项目首页词组中选择，允许重复，不限制每日词频。生成、填表和提交监听共用同一组有效词。`published.anchorText` 只记录真实正文链接，不把网址栏或资料页当作正文锚文本。
- 发布名字/昵称优先从当前目标页的 `anchors` 随机选择；计划中的内页未配置词组时，继承该项目首页的词组，昵称和正文锚文本均适用；实际链接仍指向当前目标页。普通评论和资料页均适用，不使用 AI 随机人名；当前页和首页均未配词组时暂停提示设置。邮箱沿用原生成流程，失败回落设置邮箱。
- 身份在表单验证后、摘要和正文生成前准备并持久化，按 `identityResource` 和 `identityTarget` 绑定本条资源与目标。普通评论生成邮箱，资料页使用设置邮箱；重检、重写正文、切换正文链接开关及重复填表均复用身份，换资源或目标重新准备。正文失败不能丢掉已保存身份。
- 评论表单通过后、身份准备前，读取已加载评论的有限样例，优先明确早于 7 天的评论；昵称品牌和正文品牌链接分别由 AI 判断，只展示原样例，不将正文证据替代昵称证据。发现品牌昵称可继续；未发现或证据不足必须暂停，由用户点“仍用品牌名继续”或“跳过此资源”。只读、不翻页，不将日期或缺少品牌等同于审核结论；资料页不适用。确认保存在 `manual.commentReview`，绑定资源、目标、框架文档和样例；变更后重新确认，不修改共享资源有效性。
- 人工确认品牌后，校验原页面和文档，从 `prepareIdentity` 直接继续摘要、正文和填表，不重跑前置样例扫描。身份步骤重新验证已选表单，确认区同步展示后续进度或错误；确认本身不代表已生成或已填表。支持 DiaryPro 的文章／评论分区，明确日文日期与昵称分离。
- 有评论正文外链证据时显示本条“在评论正文中加入推广链接”开关，默认关闭，手动开启才允许正文留链；无证据或资料页隐藏并禁用正文留链。选择保存在 `publishRuntime.manual.includeBodyLink`，重检保留；切换后取消监听接续并清空旧草稿，须重新生成填表。提交中拒绝切换。
- 摘要阶段依据文章和项目网站介绍判断是否有自然、具体且真实的关联，保存在 `manual.promotionAllowed`／`promotionBridge`；不再限于规则／答案主题。先回应原文，后半最多一句顺带提及真实网站用途，不编造功能或个人经历；无关联、依据不足或判断失败时只写普通评论。正文链接仍需外链证据及手动开关许可，纯文本与链接的推广提及合计最多一次。缓存绑定目标地址、网站介绍、关键词和规则版本；昵称和独立网址栏仍按原配置填写。
- 正文留链证据策略不变。生成时规则选词、构建链接时固定词，填表和提交监听前重新校验；监听期间网页改词则暂停。人工已发生的提交如实归档，不能因计划校验失败丢掉真实记录。

## 发布接续与回查（2026-12-05）

- 用户已授权可选自动提交：工作台显式“开始本轮”后，`manual` 监听人工网页 Submit 后自动接续，`auto` 点击当前已验证并填好的候选表单提交入口。默认 manual、每轮 10 条，可设 1–100；成功与待审核均计数，达到上限停止。未开始本轮时保留原来的人工结果保存操作。
- 提交前持久化 `publishAttempts`（IDB v7，主键 `[url,targetUrl]`）；刷新/SPA 后跨框架读取新增结果信号，45 秒内未明确确认则暂停，不能仅凭页面刷新或 DOM 静默判成功。验证码/登录在自动模式暂停；失败/未知不自动重投，不写成功历史。旧 `pub:decision` 仍只允许 skip，自动提交仅走有批次和文档校验的新入口。
- 关闭侧栏、切换项目、停止接续或重启不自动调度下一条；当前已经点击的提交继续只读收尾。提交中不允许扩展复用/导航原标签页；停止与点击并发时，事务更新保留真实提交状态。
- `published.backlinkCheck` 保存本地回查信息；人工结果与链接 visible/hidden/pending 分开。首次检查、hidden 每 12 小时最多补查 3 次、所有记录第 7 天检查；`bcm-backlink-checks` 独立 alarm 运行，重启补查。检查使用专用非激活标签，持久保存标签引用；全部数据仍在本机 IDB / chrome.storage，不跨机同步、不上传服务器。
- 回查跨框架识别当前项目目标 URL 的真实 HTTP(S) 链接，排除编辑器/表单草稿，保留原始 rel 证据；frame 关联使用窗口握手，不能用 iframe.src 等同于重定向后的 URL。主页面 meta 提供 indexability 证据，不读取 X-Robots-Tag，不代表 Google 收录。Google site: 仅人工打开，不抓取结果。
- CSV 固定九列 `page_url,domain,published_at,target_url,status,rel_type,page_indexable,checked_at,note`，UTF-8 BOM；发布时间为本地带时区分钟，检查时间为 ISO UTC 毫秒。回查更新不得改发布时间/覆盖用户备注。超过 2000 条提示导出，用户导出后可清理 90 天前的回查信息，保留发布历史与防重依据。

本节覆盖下方此前“始终人工 Submit”、IDB v6 和不支持提交接续的描述。

## 当前界面与发布流程（2026-10-24）

- 主入口为“发布项目 / 资源库 / 添加资源”，不再使用五个并列 Tab。工作台属于项目内页，项目设置、发布记录和日志使用对话框；常用内容不使用 `details` 折叠。
- 所有项目共用一个资源库，项目仅分别保存发布结果、备注、跳过记录、`lastResourceUrl` 与 `lastTabId`；IDB 当前为 v6，新增的 `projects` / `projectSkips` 保持兼容。
- 发布从侧栏连续调度，底部操作栏固定可见。`pub:ready` 在正文可读时就开始准备，不等待网页 `complete`；`pub:cancel` 取消本条 `operationId`，取消信号贯穿 AI 请求与页面调用，迟到结果不能覆盖下一条。
- **网页 Submit 始终由用户亲自点击**。`pub:decision` 仅允许跳过，旧的自动提交/探测分支不再是可达流程。`pub:markPublished` 按人工选择保存成功/待审核；失败与跳过写 `projectSkips`，不写成功发布历史。资源失效修改所有归档的 `enabled`，对所有项目生效。
- 见 `docs/工作台使用流程.md`。下文涉及旧版发布 Tab、Submit 自动探测和数据库 v4 的历史描述，以本节及当前代码为准。


## 项目概述

这是一个 **Chrome MV3 浏览器扩展**（无构建步骤的纯 JavaScript），一款 SEO 外链建设辅助工具「博客评论外链管理器」。核心业务链路：

1. **收集**：输入同行站点域名，复用用户已打开的 Semrush 工具页（经 dash.3ue.co 共享面板），纯 DOM 抓取反向链接表格（`a[data-test-source-url]` 行，只保留「博客」标签来源），点页面「下一页」按钮自动翻页，随机间隔 3-9 秒。不构造、不重放任何接口请求。
2. **分析**：对外链逐条访问页面，**纯规则判定**（不经 AI）：要求登录 → 跳过；有评论表单或可编辑的资料页网址表单 → 作为候选入资源库（验证码记 captcha）。评论作者网址入 `seeds`，可选择从已导入的博客清单补扫种子；开启滚雪球后按深度 1–3、总域名上限 20 依次抓取/分析（需预先打开 Semrush 工具页），默认关闭。资料页仅是候选，不保证免登录或外链公开可见。
3. **发布**：侧栏助手驱动，资源库点 ↗ /「换一个」或「批量准备」逐条打开到**当前激活标签页** → 选任务 → AI 摘要/评论/识别表单/填表 → **等待人工 Submit / Skip，绝不自动点击提交**。批量仅由侧栏调度，错误或提交结果不确定时停住，不跨页继续；关闭侧栏后不再调度下一步骤（已经发出的当前步骤可能正常收尾）。Submit 后**探测页面结果**（成功/需审核/失败/无法判定），仅成功/审核写 published。

原始设计依据在 `docs/插件界面描述.md`（UI 复刻参考文档）。

## 技术栈与运行方式

- **纯 JavaScript ES Module**，无 package.json、无打包器、无 npm 依赖。唯一外部服务是 OpenRouter API。
- 入口清单：`extension/manifest.json`（MV3，`default_locale: zh_CN`，最低 Chrome 111）。
- 权限：`storage / tabs / scripting / alarms / favicon / sidePanel` + `host_permissions: <all_urls>`。
- 安装/调试：`chrome://extensions` 开开发者模式 → 「加载已解压的扩展程序」→ 选 `extension/` 目录。侧边栏页脚的 ↻ 按钮可热重载（`chrome.runtime.reload()`）。
- **无部署流程**：目前是本地开发者模式加载，未发布到 Chrome Web Store。

## 目录结构与模块划分

```
extension/
├── manifest.json            # MV3 清单
├── background/
│   ├── service-worker.js    # 消息路由（switch on msg.type）、状态快照广播、alarms 保活、断点续跑
│   ├── collect.js           # CollectController：DOM 抓取外链 → 翻页 → 「开始分析」逐条访问 + 规则判定入库（不经 AI）
│   └── publish.js           # PublishAssistant：助手页步骤对当前激活标签页执行（识别/生成/填表/提交），「换一个」挑未发布资源
├── content/                 # 由 background 用 scripting 注入，不走 manifest content_scripts
│   ├── analyzer.js          # window.__BCM_ANALYZE__：采集标题/正文/评论表单/评论区信息
│   └── publisher.js         # window.__BCM_PUB__：无 UI 页面操作 detect/fill/submit/cleanup/markForm/locateLink（IIFE，非 ESM）；全框架注入（评论框可能在 iframe 里），不再向页面注入任何浮层 DOM
├── lib/
│   ├── config.js            # ★ 所有「待联调」的选择器、URL 模板、默认值集中在这里，联调只改这个文件
│   ├── storage.js           # chrome.storage.local 内存镜像 + 日志操作 + 旧数据迁移（资源数据全在 IDB）
│   ├── idb.js               # IndexedDB 轻量封装（库 bcm-idb v4，stores: backlinks / analysis / published / templates / seeds）
│   ├── openrouter.js        # OpenRouter 客户端 + 四个 AI 角色（classify/formDetect/commentGen/discover）
│   ├── i18n.js              # 中/英字典（MESSAGES）+ applyI18n
│   ├── util.js              # URL 处理、CSV（带 BOM）、资源清单解析（parseDelimited/mapResourceRows）、tab 等待等纯函数
│   └── xlsx.js              # 零依赖 xlsx 读取（ZIP + DecompressionStream），资源清单导入用
├── sidepanel/               # 侧边栏主界面（panel.html/css/js）：收集/助手/日志/资源库四 Tab，点工具栏图标打开；「助手」Tab 是发布主操作台
├── options/                 # 设置页：API Key / 四模型 / 发布身份 / 语言 / 标题与摘要语言 / AI 超时
└── _locales/                # 仅扩展名称与描述（zh_CN / en）
docs/                        # 设计文档（插件界面描述.md）
test/                        # Node 自带 node:test 单测（见下）
```

## 架构要点（改代码前必读）

- **持久化分两层**：
  - `chrome.storage.local`（key `bcm_store`）存小状态：settings / collectState / assistantTask / publishRuntime / lastPublish / logs。`lib/storage.js` 的 `state` 是它的内存镜像，**变更后必须 `save(...keys)`**；`save` 是合并写入（先 get 再展开），不要绕过它直接写 storage。旧版的任务队列（`tasks` / `activeTaskId`）已随「发布」Tab 移除，`load()` 里有一次性清理。
  - **IndexedDB（`bcm-idb` v4）是大数据表的唯一持久层**，不进 chrome.storage、不进内存态：`backlinks`（主键 `[targetDomain, url]`）、`analysis`（同主键；命中结论 ready/captcha 的记录即「可用资源」，含 `enabled` 启停标记，默认启用）、`published`（已发过的外链，主键 `[url, targetUrl]`，Submit 后**探测结果**为 ok/pending 时写入——`status`/`failReason` 记探测结论，失败与无法判定不写、保留人工确认（避免把审核/垃圾评论当成功）；「标注为已发过」手动写时 `status='manual'`。不要求页面在资源库中，手动打开的资源页同样落库；记录的 `targetDomain` 同行网站域名取助手页「定位同行网站」输入框的值，空则回落会话 refDomain；资源库「已发布」标记与「换一个」的筛选都按当前任务判定——published 表中存在 `[url, 当前任务目标地址]` 记录才算已发布，目标地址缺省回落到设置里的身份网址）、`templates`（「当前任务」模板，主键 `name`，助手页顶部可存/选/删，同名覆盖即编辑）。绑定页面时若同 `[url, targetUrl]` 已发布过会在助手页状态行提示。资源库 UI 直读 `analysis` 表，行内删除按钮（`deleteLibraryResource`）同时删 analysis 与 backlinks 记录（只删 analysis 的话该外链会回到「队列中」，下次分析重跑回库），published 发布历史保留；v1 的 `resources` 表已废弃（升级时已发布记录自动迁入 `published` 后删表），旧版 chrome.storage 双写的 backlinks 由 `storage.js` 里的一次性迁移函数搬到 IDB。资源库还支持**导入外部资源清单**（`importResources` 消息，面板解析 CSV/TSV/XLSX 后按 `[targetDomain, url]` upsert 进 analysis 表；`lib/util.js` 的 `parseDelimited`/`mapResourceRows` 与 `lib/xlsx.js` 的零依赖 xlsx 读取负责解析，已存在记录保留 `enabled` 启停标记），用来吃第三方工具/别人分享的清单、绕开 Semrush 单点依赖。
- **滚雪球种子**：`seeds` 主键域名，保留来源 URL/深度/扫描时间/已查时间；`collectState.domainQueue`/`pendingDomain`/`snowball` 落在 chrome.storage。分析外链时提取作者网址；`scanLibrarySeeds` 可扫描已导入且尚未扫描的博客资源（一次最多 200 页，只提取，不改分析结论），不自动开启滚雪球。仅勾选「自动滚雪球」并开始新的收集才自动逐域名跑，单轮至多 20 域名，深度 1–3；停止时禁用接续。旧 v3 IDB 升级至 v4 只新增表，不删除旧数据。
- **MV3 service worker 随时被回收**：所有状态落盘后才能丢；`chrome.alarms`（`bcm-tick`，30 秒）负责唤醒续跑收集/扫描队列及滚雪球空闲过渡态，并把卡住的 `stopping` 收尾为 `idle`；`onInstalled`/`onStartup` 做断点续跑。发布无后台循环；批量准备仅由侧栏调度（关闭后不再发下一步骤，不自动续批量），单条会话 publishRuntime 落盘。
- **UI ↔ 后台通信**：sidepanel 用 `sendMessage` RPC（`getSnapshot`、`startCollect`、`setAssistantTask`、`setSettings` 等；助手页交互 `pub:step`/`pub:decision`/`pickNextResource` 也来自 sidepanel 的「助手」Tab）；**「定位同行网站」例外**：它是只读视觉辅助，由面板直接向当前标签页主框架注入 publisher.js 执行 `locateLink`（不经后台，避免 SW 回收丢响应把按钮卡死在「正在定位」，带 `LIMITS.locateTimeoutMs` 超时兜底；域名为空时面板直查 IDB analysis 表按 URL 取同行域名，与后台 bind 口径一致）。后台状态推送走 `chrome.runtime.sendMessage` 单向广播（`stateChanged` 快照），**不用 port 长连接**——无连接状态，SW 回收重启后新实例照样送达，面板关着时静默丢弃、打开时由 `init()` 的 `getSnapshot` 追平。**设置的唯一写入口是 `setSettings` 消息**，options 页也不得直接写 storage（会被后台内存态覆盖）。
- **助手页（发布主操作台）**：操作对象 = 浏览器当前激活的标签页（面板用 `chrome.tabs.query` + onActivated/onUpdated 跟踪，仅 http/https 可注入）。顶部「当前任务」配置区（`assistantTask`，字段失焦即存；模板下拉选择即填充并保存），下方步骤按钮/字段复制/定位同行网站/换一个/Submit/Skip 全部作用于当前标签页。后台 `PublishAssistant` 收到步骤时取激活 tab，`publishRuntime.resourceUrl` 与该 tab URL 不一致则重新绑定（全框架注入 + 纯规则页面检测：验证码/登录/表单，只提示不阻断）；面板按快照 `publish.resourceUrl` 与当前标签页一致才算「绑定」——字段区仅绑定时展示、Submit/Skip 仅绑定且 `stage === 'awaiting_review'` 解锁、「自动填写表单」需 `manual.comment` 已生成。Submit **先探测结果再记账**：`publisher.js` 的 `submit()` 点提交并把评论正文/提交选择器带回后台，等待 `LIMITS.submitProbeDelayMs` 后由 `probeSubmitResult()` 重注入（页面已跳转则回退主框架）跑 `probeSubmit` 采集信号（`SUBMIT_HINTS` 分类的成功/审核/失败提示、评论区是否出现该评论、评论是否仍在输入框、表单是否还在），`lib/util.js` 的 `classifySubmitResult()` 映射成 `ok/pending/failed/unknown`——**ok/pending 才写 published 表**（pending 打「需审核」备注且不再重试）并作废已提交评论（强制重新生成防误重复提交），failed/unknown 不写 published（避免「换一个」当已发布跳过）并保留表单待人工确认；页面不在资源库时同时补录进 analysis 表当资源（ready，按同行域名归档，同 url 已有记录或缺同行域名则跳过），同时把这次发布记进 `lastPublish`（url/目标地址/任务名/时间/状态/备注）。**评论正文内嵌链接之外，网址栏也会填当前任务的目标地址**（`identity.website = targetUrl`，`linkMethod==='comment_body'` 时由 `publisher.js` 跳过网址栏），否则靠网址栏留链的站将拿不到外链。「将当前资源添加到资源库」按钮（`pub:addResource`）不经过发布流程、按同口径手动补录当前标签页——同行域名取「定位同行网站」右侧输入框的值（必填，空则拒绝），同 url 已在资源库则拒绝重复添加；「标注为已发过」按钮（`pub:markPublished`）不经提交流程，直接往 published 表补一条记录（主键 [当前标签页 url, 当前任务目标地址]，同行域名取输入框、空则回落会话 refDomain，同主键已有记录或目标地址为空则拒绝）；助手页底部「备注」按钮就是给 `lastPublish` 打标记（如「有审核」「失败」），**与当前标签页解耦**——提交后随时可改，并尽力同步 published 表的 comment 字段；「换一个」（`pickNextResource`）把当前标签页导航到资源库未发布过的下一条资源（ready 优先于 captcha，同档按命中时间新→旧）。步骤按钮看门狗在面板侧：`aiTimeoutMs * 3 + 30000` 未回包提示可重试。
- **收集统计口径**：四项统计均为跨轮次累积口径——空闲时（`getSnapshot` 触发，3 秒去抖）从 IndexedDB 重新计算：已发现=backlinks 条数、已分析=analysis 条数、队列中=backlinks 里未分析的、博客评论资源=analysis 中 ready/captcha 条数（与资源库筛选一致）（见 `service-worker.js` 的 `refreshCollectStatsFromIdb`）；「开始收集/开始分析」也从同一基线起算，分析运行中每处理完一条即调 `syncStatsFromIdb` 从 IndexedDB 重新对账四项统计（不增量累加，显示值恒等于表口径）；收集模式下「队列中」随抓取新入档逐条 +1。
- **AI 调用**：全走 OpenRouter `/chat/completions`，`chatJSON` 要求 `json_object` 输出并有脏输出兜底提取；四个角色模型可在设置页分别配置，默认 `z-ai/glm-5.3-flash`；调用间有 `aiDelayMs` 节流；单次请求有 `aiTimeoutMs` 超时（默认 20s，设置页按秒配置，5-300s 收敛），超时用 AbortController 主动中止——请求挂死会把助手页步骤按钮永久卡住（面板侧另有 aiTimeoutMs*3+30s 看门狗兜底）。所有请求带 `reasoning: { effort: 'low' }`（GLM 这类思考模型默认推理很长，会把 `max_tokens` 吃光导致 `content` 为空、`finish_reason: length`），且各角色的 `maxTokens` 预算已按「思考 + 正文」留足。发布时先用 `summarizeArticle`（复用 classify 模型）把可能截断的正文提炼成标题+摘要并识别文章语言（标题/摘要的输出语言由 `settings.summaryLang` 决定，默认中文，设置页可改），评论生成/身份生成统一吃摘要，**评论语言跟随文章语言**（`generateComment` 的 `articleLang` 参数，识别不到时仅要求与文章一致）；摘要缓存于 `rt.manual.summary`/`sumTitle`/`artLang`，反复生成评论不重复总结；摘要失败退回原标题+原始摘录。助手页有独立「获取标题与摘要」步骤按钮，结果（含文章语言）连同评论/身份一起经 `rt.manual` 落盘、随快照展示在助手页上（各字段带复制按钮）；评论语言跟随文章，用户未必读得懂，因此生成评论时附带一次 `translateComment` 译文（目标语言同 summaryLang，纯文本剥掉 HTML，存 `rt.manual.translation`、仅助手页展示不填表；文章语言与阅读语言一致时跳过，失败仅记日志）。评论内嵌链接用 `{{LINK:锚文本}}` 占位符，由 `buildCommentWithLink` 替换为 `<a>`；链接是硬性要求（不带链接的评论无效）：提示词要求必须输出占位符且与摘要论点自然融合，模型未输出占位符时加强措辞重试一次，仍无则 `generateComment` 抛错——助手页状态行报错，可直接再点一次重新生成。
- **数据源联调**：Semrush 走「面板模式」（已联调通过）：用户需先在 dash.3ue.co 打开工具并停留在 `sem.3ue.co` 标签，插件校验当前标签后取 URL 里的 `__gmitm` 令牌直达报告页。Ahrefs 是「直连模式」占位（`backlinksUrlTemplate` 等留空待联调）。新增数据源时只改 `lib/config.js` 的 `PROVIDERS`。

## 构建与测试命令

无构建步骤。测试用 Node 自带 runner，零依赖：

```bash
# 在仓库根目录运行全部测试（107 个用例）
node --test test/*.test.mjs

# 单个文件
node --test test/util.test.mjs
```

注意：`node --test test/`（目录形式）在当前 Node 24 环境下会报 `Cannot find module`，请用上面的 glob 形式。

## 测试策略

- 测试在仓库根目录 `test/`，只测**纯函数与状态逻辑**，不模拟浏览器/DOM。
- `test/stubs.mjs` 提供共享的内存版 IndexedDB 最小桩；个别测试文件内还有几行的 `chrome.storage` / `fetch` 桩（内存 Map / 假响应），只为让纯逻辑能跑，不是浏览器模拟。
- 已有覆盖：util（CSV/URL/域名匹配/`parseDelimited`/`mapResourceRows` 清单导入映射/`classifySubmitResult` 提交结果判定）、xlsx（`unescapeXml`/`colIndex`/sharedStrings 与工作表 XML 解码 + 合成 ZIP 端到端读取）、storage（日志上限/save 合并写/旧版任务队列数据一次性清理）、openrouter（JSON 容错/分类归一化/Key 校验）、i18n（中英 key 对齐/插值）、config（「待联调项留空」契约/`SUBMIT_HINTS` 三类提示契约）、service-worker（IDB 口径统计刷新/快照资源派生/资源启停/快照 publish 助手页扩展字段/setAssistantTask）、collect（statsBaseline 四项统计与 IDB 存量同口径/跨框架分析结果合并）、templates（模板保存/同名覆盖/删除/名称校验）、publish（markPublished 写 published 含同行域名与 status/ensureAnalysisResource 资源库补录与跳过条件/addCurrentResource 手动补录的必填域名与去重）、迁移（chrome.storage backlinks → IDB；IDB v1→v2 resources 已发布记录 → published；IDB v3→v4 新增 seeds 保留旧表）。
- collect 新增 profile 判定、跨框架作者链接合并、种子落库/去重/深度限制、资源库种子扫描排队和滚雪球接续；publish 新增批量候选筛选。新增纯逻辑时应同步加测试到对应 `test/*.test.mjs`；涉及 DOM/浏览器 API 的逻辑不进单测。

## 代码风格约定

- 注释、日志文案、提交信息均使用**中文**；代码标识符用英文。新代码请沿用此惯例。
- `lib/` 下的模块为 ES Module；`content/` 脚本是 IIFE（注入后挂 `window.__BCM_*__`，带幂等守卫 `if (window.__BCM_...__) return;`）。
- 文件头部普遍有一段块注释说明模块职责，新文件请保持。
- 选择器、URL 模板、可调参数一律放 `lib/config.js`，不要散落到业务代码里；「待联调」项留空并在 config 测试中有契约约束。
- UI 文案走 `lib/i18n.js` 的 `MESSAGES` 字典（zh/en 双语，key 必须两边对齐，有测试保证）；content 脚本为纯无 UI 页面操作，不含界面文案。
- 错误处理偏好：可恢复异常记日志（`addLog(src, msg, level, url)`，src ∈ collect/publish/ai/system）并继续，不向用户抛原始堆栈。

## 安全注意事项

- OpenRouter API Key 存于 `chrome.storage.local`（settings.openrouterKey），仅用于 `openrouter.ai` 请求的 Authorization 头；快照只暴露 `hasKey` 布尔值，不回传 Key 本体。
- `host_permissions: <all_urls>` 是业务必需（要注入任意博客页面填表），引入新权限时需同样克制并说明理由。
- 收集只做被动 DOM 读取和点击页面已有按钮，**不构造/重放数据源的接口请求**，新增数据源时保持这一原则。
- 仓库无密钥文件；不要把任何 Key 提交进代码或文档。

## 发布准备顺序（2026-10-24 更新）

文章先遍历明确正文容器（含 DiaryPro `.diary .text`），未命中时回退主内容或整页副本；所有路径都先剔除已知评论区、导航和表单，禁止原样使用 `document.body.innerText`。Blogger `/comment/` 明确的独立评论页不得作为原文；若识别到唯一原文链接，可只读用户已打开且地址和文档稳定的原文标签，不自动开页／导航。未取得正文时只禁止 AI 摘要和评论生成，清除旧的未验证摘要和草稿；仍检测表单，通过品牌检查后准备并填写昵称、邮箱及网址，评论由用户在网页自行填写，不覆盖网页已有评论草稿。本条不启用自动提交或接续监听，人工提交后正常确认记账。`manual.articleVerified` 标记取得可用文章文本；资料页不受文章要求约束。

慢网速下，页面可读不等于评论表单已就绪。页面就绪和同文档表单等待分别最多 60 秒；表单未出现、尚不可编辑、框架暂未注入时按 1 秒间隔纯规则重试，不重复调用 AI，不刷新或点击未知入口。每次探测前后核对固定文档和激活标签，切页、取消、验证码或登录立即停止等待；验证页不聚焦、展开或标记表单。表单出现即可继续，不等待全部图片／广告加载完。

自动准备与重试先执行 checkForm（纯规则定位已展开且可编辑的字段，不调用 AI），再 detectForm（小段候选表单 AI 识别及实际字段校验），通过后才 summarize / genComment / fill。未找到表单就停住，用户展开 Comment / Reply 后重试，不自动点击不确定的网页入口。fill 使用同一候选表单并重新校验，不能全局跨表单填字段。资料页跳过摘要和评论。已验证独立网址栏时 generateComment 不要求正文链接；comment_body 才要求链接占位符并至多重试一次。本节覆盖上文旧版步骤顺序和所有评论都必须正文内嵌链接的描述。

## 评论正文留链策略（2026-10-24 用户确认）

正文是否生成链接，以已加载评论的真实外部链接元素为依据，独立网址栏不再决定正文策略：有证据标注“已有评论含可点击外链”并生成正文链接；没证据生成普通文本（不含 HTML 或裸网址）。仅扫描已知评论正文，不计作者/头像/Reply/站内/编辑器链接或 HTML 字样，不调用 AI、不翻页。结果存 analysis.commentLinks 并按 URL 全局共用。资料页继续只填身份和网址。本节覆盖此前“无网址栏就必须正文留链”的策略。

## 资源验证状态联动（2026-10-24）

用户确认主状态为待验证、已验证、已失效；新导入或扫描到的新 URL 默认待验证。登录/验证码/审核是独立的共享条件。人工保存发布结果 ok 自动设置共享 annotations.verification=verified；pending 同时设置 moderation=yes。项目发布记录仍按 [url,targetUrl] 独立，失败/跳过不自动验证，不自动恢复失效资源。资源库拆成验证状态和发布条件两个筛选器，移除“未失效”筛选入口。
