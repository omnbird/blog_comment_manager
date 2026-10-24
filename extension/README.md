# 博客评论外链管理器 — Chrome MV3 插件

Chrome MV3 扩展：可从 CSV/XLSX 导入或在 Semrush 页面读取同行外链，规则分析候选资源。侧栏按“项目 → 资源 → 发布”操作：AI 生成并填表后，由用户在网页亲自提交、核对结果，再回侧栏登记已发；插件绝不点击网页提交按钮。

## 安装（开发者模式）

1. 打开 `chrome://extensions`，右上角开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选择本目录（`extension/`）
3. 点击工具栏图标打开侧边栏（Side Panel，页面刷新不影响），页脚「设置 AI」选择 OpenRouter 或智谱并填写该服务商的 API Key

## 目录结构

```
extension/
├── manifest.json            # MV3 清单（storage/tabs/scripting/alarms/favicon + <all_urls>）
├── background/
│   ├── service-worker.js    # 消息路由、快照广播、保活 alarm、断点续跑
│   ├── collect.js           # 收集控制器：DOM 抓取表格行→点下一页翻页→「开始分析」逐条访问+规则判定入库
│   └── publish.js           # 发布控制器：识别/生成/填表、人工核对后记账；「换一个」挑未发布资源
├── content/
│   ├── analyzer.js          # 页面分析器：标题/正文/评论表单/评论区信息采集
│   └── publisher.js         # 发布器（无 UI 页面操作）：detect/fill/submit/cleanup/markForm/locateLink
├── lib/
│   ├── config.js            # ★ 所有「待联调」选择器与 URL 模板集中在这里
│   ├── storage.js           # chrome.storage.local 状态镜像（SW 重启可恢复）
│   ├── ai-provider.js      # AI 服务商/密钥/端点路由（OpenRouter、智谱，可扩展）
│   ├── openrouter.js        # 共享的 AI 对话与四角色提示词（兼容原模块路径）
│   ├── i18n.js              # 中/英字典 + applyI18n
│   └── util.js              # 工具（URL 深度抽取、CSV、tab 等待等）
├── sidepanel/               # 五个页面：首页/资源/发布/发现/记录（点工具栏图标打开）
├── options/                 # 设置页：API Key / 四模型 / 发布身份 / 语言
└── _locales/                # 应用名称与描述
```

## 数据源配置（都在 `lib/config.js`）

Semrush 走**面板模式**（已在 dash.3ue.co 联调通过）：先在 dash.3ue.co 点 Semrush 卡片「打开」，
并**停留在**打开的工具页标签（sem.3ue.co）；点「开始收集」时插件校验当前标签必须是该工具页
（否则直接报错）→ 取 URL 里的 `__gmitm` 令牌 → 直达 `/analytics/backlinks/backlinks/?q={域名}`
反向链接报告页 → **纯 DOM 抓取**：读取表格 `a[data-test-source-url]` 行，只保留带「博客」标签
（`[data-test-type="platform"]`）的来源；每抓完一页随机等 3-9 秒 → 点击页面上的「下一页」按钮
（`[data-test-pagination-next-btn]`）→ 等表格刷新后继续，直到最后一页自动结束。
不构造、不重放任何接口请求。
收集全程只用工具页这一个标签；结构化数据（URL/域名/源页面标题/分类标签）存于 IndexedDB
（`bcm-idb` 的 `backlinks` 表，按目标域名归档，唯一持久层，不进 chrome.storage），
收集 Tab 的「导出收集数据 (CSV)」可导出。

| 配置 | 说明 |
|------|------|
| `PROVIDERS.semrush.*` | 面板入口/工具页 host/报告页路径/翻页参数（已填实测值，一般无需改动） |
| `PROVIDERS.ahrefs.backlinksUrlTemplate` | Ahrefs 外链列表页 URL 模板（`{domain}` 占位），待联调，当前留空 |
| `PROVIDERS.ahrefs.apiPatterns` / `paginationSelector` | 同上 |
| `ANALYZE_SELECTORS` / `PUBLISH_SELECTORS` | 已给出 WordPress 通用默认值，特殊站点可增删 |

联调方法（新增数据源时）：在数据源外链列表页打开 DevTools → Network → XHR，找到返回外链数据的
请求，把 URL 关键词填进 `apiPatterns`；若页面有传统「下一页」按钮，右键检查拿选择器填进
`paginationSelector`；没有则优先考虑 `pagination: { mode: 'api' }` 重放接口翻页。

## 使用流程

1. **设置 AI**：可选 OpenRouter（保留旧 Key/四角色模型，默认 `z-ai/glm-5.3-flash`）或智谱官方直连（独立 Key/模型，默认 `glm-5.3-flash`）。切换后只使用选中服务商的 Key；四角色模型分别保存。智谱「测试连接」会发送一次短对话并消耗少量 token，需在智谱开放平台取得 API Key；无需向扩展提供网站登录密码。再设置发布身份（昵称/邮箱/默认网址）。
2. **收集 → 分析（两步独立）**：先在 dash.3ue.co 点 Semrush「打开」并停留在工具页；输入同行域名点「开始收集」——只抓外链数据（自动只保留带「博客」标签的来源，每页间隔 5-10s，收完自动结束，可导出 CSV）；再点「开始分析」——才对数据集逐条访问页面做规则判定（要登录跳过 / 无评论表单不入库 / 有表单命中），命中入库「博客评论资源」
3. **资源库**：在「资源」页查看 IndexedDB `analysis` 表的候选（`ready/captcha`），可选择并打开网页、启停资源或导出 CSV；选择并打开不会提交评论
4. **项目与发布**：选择/新建项目（按目标网址分别保存进度）→ 从资源页选一个候选页面，或启动连续准备 → 插件生成评论并填表后停住 → 用户**在网页上亲自提交并核对成功或待审核** → 回侧栏点「已在网页提交，记为已发」才计入项目进度并在连续模式继续下一条。结果不确定可停止核实；「跳过本条」不会增加已发数量，但会在当前项目保存已跳过的 URL，重开后不再自动准备；已发与已跳过分别计数。工作方式（单条/连续）也随项目保留，重新启动连续准备时从尚未处理的资源重新筛选，不自动重放关闭时正在等待人工核对的那一页；旧版本未记录的跳过无法补算，已发布记录不受影响。连续准备时项目进度仍能查看，点「停止并返回项目」后才可切换项目；停止不清除历史、不关闭当前网页。关闭侧栏不会继续调度下一条。资源无效时在发布页「更多资源操作」停用当前网址：按钮会显示写入中/已停用，资源页同步显示「已停用」，不能继续准备；资源页可搜索、预览或重新启用该网址（包含现存的所有同行归档），不删除发布历史。
5. **日志**：收集/发布/AI/系统四类日志实时滚动

> 开发调试：侧边栏页脚的 **↻** 按钮可随时重新加载插件（`chrome.runtime.reload()`，状态都在 storage 里，重载后收集队列可续跑）。核心纯函数的单测在仓库 `test/` 目录，运行 `node --test test/*.test.mjs`。

## 说明

- MV3 service worker 会被回收：日志/设置/助手会话等状态落 `chrome.storage.local`，大数据量表（backlinks / analysis / published）只存 IndexedDB（唯一持久层）；`chrome.alarms` 每 30 秒唤醒续跑收集队列；发布由助手页对当前标签页驱动，无后台循环
- AI 调用按设置的服务商发送：OpenRouter 或智谱 `https://open.bigmodel.cn/api/paas/v4/chat/completions`。旧数据默认仍走 OpenRouter；切换保留另一服务商的 Key/模型。表单识别/摘要使用 JSON 输出，评论生成纯文本；未来可通过 `lib/ai-provider.js` 增加 DeepSeek 等服务商。密钥只存在 `chrome.storage.local`，不进入状态快照。
