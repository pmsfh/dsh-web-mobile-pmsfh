# dsh-web-mobile-pmsfh

**简体中文** | [English](README.en.md)

DeepSeek Harness 的移动端页面插件：移动设备打开主站自动进入，会话、对话、
附件、审批都在这个为窄屏设计的独立界面里完成；不动桌面端界面，也不改主仓库代码。

它在 `/dsh-web-mobile-pmsfh/` 路径下挂一套独立的移动页，直接调 DSH 自己的接口，不加载官方前端，也不改官方代码。

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![topic](https://img.shields.io/badge/topic-dsh--plugin-amber)](https://github.com/topics/dsh-plugin)
[![npm](https://img.shields.io/npm/v/dsh-web-mobile-pmsfh.svg)](https://www.npmjs.com/package/dsh-web-mobile-pmsfh)
[![dsh](https://img.shields.io/badge/dsh-0.2.2%20~%200.4-5B6EF5)](https://github.com/deepseek-ai/deepseek-harness)

## 功能概览

- **会话**：按工作区分组折叠，另有「未分组」；新建、重命名、删除工作区（重命名与删除在工作区名右侧「⋯」或长按；删除只从列表移除，目录与会话记录保留，会话转入「未分组」）；长按会话或点行右侧「⋯」打开会话操作面板，可置顶 / 去顶与归档，会话页右上菜单也可对当前会话置顶与归档——置顶行浮到所在分组顶部（时间仍按最近更新排），偏好保存在本机浏览器，归档会话自动清除置顶（含其他设备归档的同步）；列表顶部搜索框按会话标题过滤（搜索时忽略分组折叠，搜索结果页点分组头不改折叠偏好，零匹配的分组整组隐藏）；顶栏加号与空态按钮先选「新建工作区」或「新建会话」——新建工作区经内联目录浏览器选目录，确认后工作区与会话一起创建，新建会话只选已有工作区；权限默认「工作区内修改」（仅可查看 / 工作区内修改 / 完全权限，完全权限选项以风险色标示、启用前需确认风险，创建按钮禁用时提示原因）；没有工作区时只提供新建工作区；打开已归档或已不存在的会话链接时说明原因，并提供返回会话列表的按钮；会话运行结束后未点开时行首显示常亮绿灯，点开后熄灭（页面不可见或未聚焦时不会自动标为已读，回到会话且可见、聚焦后补标）
- **对话**：流式输出、思考过程折叠、上下文压缩提示；markdown 与代码块渲染，代码块可一键复制，生成中可停止，上翻按页加载更早消息，贴底跟随与一键回到底部；空会话时提示语在消息区居中
- **斜杠指令**：输入框行首输入 `/` 弹出本会话的指令清单（名称加描述，前缀过滤，回车或点选回填）；行首命中指令的发送走指令执行通道，不进模型；未声明附件支持的指令带附件发送会被拦下提示
- **附件**：移动设备上选文件，先上传拿到凭证再随下一条消息发送，走官方对话附件通道；单文件上限 8 MB，发送前可移除，不落工作区
- **审批**：越界操作弹出审批卡，可选允许一次、拒绝、稍后，也可自行输入后提交；卡片展示说明文案与关联工具调用的命令或文件，长内容折叠可展开，一键复制
- **待处理提醒**：提问与审批不论你停在哪个页面都会进顶栏「待处理」计数；点开对应会话处理，「稍后」关掉面板后仍可回来继续。页面关闭或断线后重新打开，DSH 会把仍未处理的请求重新送到页面
- **模型**：会话内切换模型与推理等级；加载失败显示原因并可直接重试
- **文件**：工作区文件列表与下载，只读
- **界面**：中英双语，未选择时跟随浏览器，设置面板内「语言」可切换中文 / English 并保存在本机浏览器（切换后页面重新加载）；深浅色跟随系统；软键盘弹出时输入框骑在键盘上方，桌面键鼠下输入框 Enter 发送、Shift+Enter 换行；弹层统一焦点管理——打开时背景不可交互，Tab 与 Esc 有界，关闭后焦点回到原处，底部面板带顶部把手（可向下拖拽关闭）与显式关闭按钮，对话框以面板标题为可访问名称；顶栏正常不显示连接状态，连接异常时出现文字提示（正在连接 / 正在重连 / 连接断开）；列表底部「进入桌面版」只对本次浏览生效，切换后右下角出现「📱」浮标可返回移动版；设置面板内「字号与字体」可把对话正文、会话列表与输入框设为 10–22px 整数步进的字号（默认 14px，用 − / + 调整）并切换系统 / 衬线 / 等宽字体，面板选项行的文字也随字号等比缩放（字体仍是系统字体），页头、按钮与面板壳的尺寸不变，设置保存在本机浏览器；沿用 DSH 登录状态，过期有引导，可退出登录

## 快速开始

环境要求：DSH `0.2.2` 至 `0.4` 全部版本，含预发布（见「兼容性」）；DSH 0.3 / 0.4 自身要求 Node.js `^24.22.3` 或 `>=26.13.1`，插件本身要求 Node.js ≥ 24；`dsh plugin`
需要 pnpm，经 corepack 启用或全局安装：

```bash
corepack enable
```

或

```bash
npm i -g pnpm
```

装好后，两种方式选一种安装；安装完成后重启 DSH 服务，重启命令按实际部署方式调整。

### 方式一：从 npm 安装

适合直接使用，能收到新版本的更新提示：

```bash
dsh plugin --profile web add dsh-web-mobile-pmsfh
```

### 方式二：从源码安装

适合自行修改；克隆目录需保留，更新时在目录内拉取：

```bash
git clone https://github.com/renlang119/dsh-web-mobile-pmsfh.git
dsh plugin --profile web add ./dsh-web-mobile-pmsfh
```

`dsh plugin` 命令安装到 `dsh web` 启动的服务端；DSH 桌面客户端自行管理插件，要在桌面端使用，在客户端的设置 → 插件页里安装。

如果本机 npm 指向国内镜像，无法安装这个包，在命令后面加
`--registry=https://registry.npmjs.org`。

重启命令示例：

```bash
sudo systemctl restart dsh-web
```

首次访问：用移动设备打开主站会自动跳转，也可以直接开
`https://<域名>/dsh-web-mobile-pmsfh/`；如果没跳转，检查这次浏览是否点过「进入桌面版」——那是会话级偏好（sessionStorage），关闭页面重新打开即恢复默认。

## 兼容性

| DSH | 状态 |
| --- | --- |
| `0.2.2` 系列（`0.2.2-rc.1` 至 `0.2.2`） | 已适配，`rc.1` / `rc.2` / `rc.3` / `rc.4` / `rc.5` 实测 |
| `0.2.3` 系列（alpha 预发布至正式版） | 声明范围内；`0.2.3-alpha.3` 实测通过，登录门改由 DSH 路由鉴权放行；早期 alpha 与正式版未实测，正式版发布后复测 |
| `0.3` 系列（alpha 预发布至 rc） | 声明范围内；`0.3.0-rc.1` / `0.3.0-rc.2` 已在临时隔离实例实测通过；后续 0.3.x 未逐个实测 |
| `0.4` 系列（alpha 预发布至 rc） | 声明范围内；`0.4.0-rc.1` 已完成接口适配并在隔离实例实测通过（默认 30/30、扩展 33/33），其余 0.4 预发布未逐一实测 |
| `0.5.0` 及以后 | 不在声明范围，端点签名可能变动 |

安装时按 `package.json` 的 `engines.dsh`（`>=0.2.2-rc.1 <0.5.0-0`）核对 DSH 版本，预发布同样纳入匹配；各 DSH 版本对 Node.js 的要求以 DSH 自身声明为准。

会话行首的未读绿灯依赖 DSH 的 `sessionStatus/follow` / `sessionStatus/mark`（0.2.3 起提供）；0.2.2 没有该接口，改为页面内本地判定，只覆盖页面打开期间看到的运行结束，刷新或关页后不保留。

浏览器兼容：官方桌面页在 Chromium 125–128 上会为模型菜单、上下文用量面板和会话悬停预览卡启用定位兼容修复；Chromium 129 及以上不受影响。Chromium 124 及更早没有 CSS 锚点定位，官方桌面页本身不在支持范围，请改用移动页或升级浏览器。其他菜单仅缺少贴边翻转兜底。

## 技术栈

Node.js 24+ · DeepSeek Harness `0.2.2` ~ `0.4` · Cordis 插件 · 原生 JavaScript
（无构建）· markdown-it

移动页是单页原生 JS 应用，不加载官方前端、不走打包器；运行时没有额外依赖，
克隆后即可运行。

## 项目结构

```text
dsh-web-mobile-pmsfh/
├─ lib/
│  ├─ index.js        host 侧：静态路由与登录门校验
│  └─ html-locale.js  首帧 HTML 的中英标题与 lang
├─ client/client.js   桌面端：窄屏设备跳转与旧浏览器定位回退
├─ mobile/            移动页
│  ├─ index.html
│  ├─ app.js / app.css
│  └─ vendor/         markdown-it 与 CJK 标点兼容补丁
├─ test/              自动化测试（node:test）
├─ tools/
│  ├─ browser-smoke.mjs  无凭证浏览器冒烟（CI）
│  └─ e2e/            发布前真实冒烟脚本，不进 CI
├─ .github/           CI 检查
├─ cordis.patch.yml   插件挂载配置
├─ types.d.ts         协议与数据形状定义
└─ tsconfig.json      仅类型检查，不产出构建物
```

## 架构

插件分三个部分，全部落在插件目录内，主仓库零改动；`cordis.patch.yml`
把插件插入 profile 层栈完成挂载：

| 组件 | 职责 |
| --- | --- |
| `lib/index.js` | host 侧：注册 `/dsh-web-mobile-pmsfh/` 下的静态路由，全部置于 DSH 登录门之后——0.2.3+ 由 DSH 路由鉴权放行后再进 handler（页面入口的顶层导航降级给登录门守卫，由它 302 到登录页），0.2.2 回退到 `connection.admit` 校验 |
| `lib/html-locale.js` | host 侧：优先按本机语言 cookie，否则按 `Accept-Language` 选定首帧 HTML 的 `lang` 与标题，与页面自身的语言判定一致 |
| `client/client.js` | 桌面端注入：把触屏窄屏（coarse pointer 且视口 ≤ 768px）从官方界面跳转过来；在 Chromium 125–128 上为官方页补充模型菜单、上下文用量面板和悬停预览卡的定位回退 |
| `mobile/` | 独立移动页：原生 JS 单页应用，不加载官方前端、不走打包器 |

移动页与 DSH 的通信全部走 DSH 自身的 wire 协议（Typert Gateway），没有插件私有端点：

- `POST /api/<method>`：一元 RPC（会话、工作区、模型、文件等操作）
- `WS /api/remote.mux`：帧复用长连接（会话日志流、工作区基线、事件总线）
- `POST /api/$events/result`：审批与问答应答

5 条资源路由，另加 1 条裸路径 302 跳转：

| 路径 | 内容 |
| --- | --- |
| `/dsh-web-mobile-pmsfh/` | 移动页 |
| `/dsh-web-mobile-pmsfh/app.js` | 页面脚本 |
| `/dsh-web-mobile-pmsfh/app.css` | 页面样式 |
| `/dsh-web-mobile-pmsfh/vendor/markdown-it.min.js` | markdown 渲染 |
| `/dsh-web-mobile-pmsfh/vendor/markdown-it-cjk-friendly.min.js` | CJK 标点下的 `**` 处理 |

页面文件与 vendor 文件每次请求都从磁盘读取，统一 `no-cache` 加内容哈希 ETag（内容不变时 304），插件更新并重启 dsh-web 后立即生效，升级 vendor 也不需要改文件名或加版本参数。登录校验或文件读取失败时（401/403/405/404/500/503）回纯文本并带 `no-store`，校验服务不可用与文件读不到这两类会写进 DSH 日志。

## DSH 接口依赖

移动页直接调用下列 DSH 内部接口（`session/follow`、`workspace/follow`、
`sessionStatus/follow` 与 `$events` 走 mux 长连接，其余走一元 RPC）：

| 接口 | 用途 |
| --- | --- |
| `session/list`/`session/create`/`session/prompt`/`session/cancel` | 列表、创建、发消息、停止 |
| `session/selectModel` / `models/catalog` / `session/modelCatalog` | 模型与推理等级选择；模型目录优先 `models/catalog`，旧宿主回退 `session/modelCatalog` |
| `session/events` / `session/follow` | 历史分页与实时日志流 |
| `workspace/create` / `workspace/rename` / `workspace/delete` | 工作区管理 |
| `workspace/archiveSession` / `workspace/follow` | 会话归档与工作区基线流 |
| `sessionStatus/follow` / `sessionStatus/mark` | 会话已读状态订阅与标已读（行首绿灯来源） |
| `directoryPicker/list` / `directoryPicker/createDirectory` | 新建工作区的内联目录浏览器 |
| `commands/list` | 会话指令清单（斜杠补全弹层与发送路由的数据源） |
| `commands/execute` | 指令执行：行首斜杠命令的发送路由与权限档位设置 |
| `fileUploads/upload` | 附件上传，返回凭证随下一条消息发送 |
| `workspaceFiles/list` / `workspaceFiles/readBytes` | 工作区文件列表与下载 |
| `$events/result` | 审批与问答应答 |

0.4 起 `workspaceFiles/list` 与 `workspaceFiles/readBytes` 改用 `location` 绝对路径参数（旧版本用 `path`）；移动页先按 0.4 调用，遇到参数错误自动回退旧形态。

模型目录自 0.2.3-alpha.4 起从 `session/modelCatalog` 迁到 `models/catalog`；移动页先试 `models/catalog`，仅在端点缺失（404 / not-found）时回退旧端点，鉴权失败与超时不回退。

这些是 DSH 内部接口，没有稳定承诺：校验服务不可用时返回 503，不放行；
端点签名变动会导致相应功能不可用，需要等插件适配（见「兼容性」）。

## 质量

- **类型**：`types.d.ts` 定义协议与数据形状，源码带 `@ts-check`，
  `tsc --noEmit` 全绿
- **语法**：`npm test` 编译 app.js 与 vendor，并校验 CSS、词条、资源引用与宿主路由
- **静态资源**：按内容哈希发 ETag，重复访问返回 304，升级后立即生效
- **无构建链**：仓库即运行物，没有安装与构建步骤

## 安全

- 不自带账号体系：未登录访问插件页被 DSH 登录校验拦下（401）；校验服务不可用时返回 503，不放行
- 经反向代理对外暴露时，在代理层加认证（Basic Auth / OIDC / mTLS），不要把 DSH 端口直接暴露公网
- 模型输出经 markdown-it 渲染（`html: false`），链接限定
  `http/https/mailto`；HTML 响应带 CSP、nosniff、no-referrer 与
  `X-Frame-Options: DENY`
- 实时连接（WebSocket）依赖浏览器按 CSP3 语义把 `connect-src 'self'`
  解释为覆盖同源 ws/wss；iOS 15 及更早的 WebKit 不支持这一解释，连接被
  CSP 拦下时页面只显示连接异常并按退避重试，列表与会话不会自动更新——
  不把 CSP 放宽到显式 `ws:` / `wss:`（会放开任意主机），受影响环境的
  用户请升级系统浏览器
- 回复里的图片一律不加载：外域图片按纯链接渲染（`img-src` 只放行
  `self` 与 `data:`），同源/data 图片保持原始 markdown 文本；避免追踪像素把
  访问者 IP 暴露给第三方图床

## 自检与排查

- 打不开插件页、被带回 DSH 登录页：未登录或会话过期，先在主站登录
- 插件页返回 503（正文 `authentication unavailable`，与 DSH 自带的 503 一致）：DSH
  登录校验服务不可用，插件拒绝放行并写一行 DSH 日志，先恢复 DSH 本体；升级到
  `0.2.3` 系列后插件页与静态资源返回 503 而主站正常，说明插件版本早于 `0.2.3` 适配，
  先更新插件
- 手机打开主站没有进移动页：本次浏览点过「进入桌面版」（会话级偏好，
  sessionStorage），关闭页面重新打开即恢复默认；切到桌面版的手机右下角有「📱」浮标，点它回移动版
- 会话列表能开但模型列表不可用：DSH 后端模型服务异常，看 DSH 自身日志
- 升级 DSH 后插件页打不开或行为异常：内部接口签名可能变动，对照「兼容性」确认适配版本，等插件适配新版

## 已知限制

- 本插件不提供网络连接能力：不做端口转发、内网穿透，也不代转流量。移动页挂在
  DSH 同一地址下，不单独监听端口，能否打开与 DSH 主站一致。DSH 在公网可访问的，
  移动设备接任意网络打开同一地址即可；只在内网部署的，移动设备需接入同一内网；
  只在本机运行的，只能在本机访问。在本机部署 DSH 或使用桌面版时，桌面浏览器
  默认不会进入移动页，要测试移动页面需自行开启设备模拟或安装移动模拟器。
- 不列子代理会话（与桌面端一致：子代理不占顶层行）
- 待处理提醒：页面关闭或断线后重新打开，DSH 会重放仍未处理的提问与审批；DSH 进程重启会中止那一轮，需重新发起
- 附件走官方对话附件通道，不写入工作区；工作区文件只读
- 附件上传与工作区文件下载单个文件上限均为 8 MB；超限附件提示后不会上传；宿主给出文件大小的超限工作区文件会在列表标注，点击只提示、不开始下载
- 生成中发送钮变为停止；下一条消息要等本轮结束，界面不显示队列深度
- 依赖 DSH 内部接口，没有稳定承诺：端点签名变动会使相应功能不可用，
  需等插件适配
- CSP 未启用 Trusted Types：聊天正文经 markdown-it 渲染后由 app.js 的
  innerHTML 赋值上屏，安全依赖渲染前白名单（validateLink）与转义，而非
  运行时策略；渲染链具备 trusted-types 适配前不开 require-trusted-types-for
- 回合结束没有一次性的读屏播报：消息区带 `role=log` 但显式关闭了实时播报
  （`aria-live=off`），流式分片不逐节点打断读屏；回合完成时读屏不会自动
  报「已完成」，需要手动浏览消息区。触发口径（定稿、空回合、重放历史、
  子代理）等真机读屏验证后再评估补播报
- 登录门禁的登录与退出接口没有统一约定：宿主只识别 dsh-auth-gate、dsh-login、dsh-web-startup-auth、dsh-remote、dsh-auth-gateway、dsh-frontgate、dsh-webui-auth 七家，按各自接口退出登录并回跳登录页；其他门禁（含反向代理认证）不显示「退出登录」，会话过期时重新加载当前地址交给门禁处理。门禁的退出登录只结束它自己的会话，通过 DSH 访问链接、二维码或设备配对建立的登录不会因此撤销
- 建议单用户使用：DSH 本身没有多账号区分，多用户共用要自己在外面做隔离

## 更新

从 npm 安装的，更新到新版本后重启：

```bash
dsh plugin --profile web add dsh-web-mobile-pmsfh@latest
sudo systemctl restart dsh-web
```

从源码安装的，在克隆目录拉取最新代码后重启：

```bash
git pull
sudo systemctl restart dsh-web
```

## 卸载

从 `web` profile 移除插件后重启：

```bash
dsh plugin --profile web remove dsh-web-mobile-pmsfh
sudo systemctl restart dsh-web
```

## 开发

本地开发用 Node.js 24（仓库带 `.nvmrc`，`nvm use` 即可），建议使用独立的 `DSH_HOME`
与端口，避免影响生产数据：

```bash
DSH_HOME=~/.dsh-test dsh --profile web --no-open --port 3099
```

- 无构建链：仓库即运行产物，改动落盘后重启 dsh-web 即生效（页面文件每次请求都从磁盘读）
- 检查：`npm run typecheck`（`tsc --noEmit`，`@ts-check` 逐文件生效）、
  `npm test`（语法、CSS、词条、资源引用与宿主路由）与
  `npm run smoke:browser`（无凭证浏览器冒烟，覆盖 320/390 浅暗、附件面板与审批主按钮对比度）
- 调试钩子：页面暴露 `__dshwm.dispatch()`，可向 mux 注入合成帧，用于演练审批与问答弹窗；`__frames` 记录收到的帧类型序列（仅保留最近 200 条），`__dshwm.pending()` 返回当前待处理条目
- 软键盘适配：`#app` 以 visualViewport 高度为准钉高，配合
  `interactive-widget=resizes-content` meta，保证输入框骑在键盘上方
- 词典集中在 `mobile/app.js` 顶部的 `T` 对象，中英两套键值对照，改界面文案时两套都要动

实现要点：静态资源按内容哈希发 ETag，重复访问返回 304；内置依赖与页面文件同为
`no-cache`，升级立即生效。

## 许可证

[MIT](LICENSE) © 2026 renlang119
