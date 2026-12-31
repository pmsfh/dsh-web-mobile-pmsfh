// @ts-check
/**
 * dsh-web-mobile-pmsfh standalone mobile page — rc.1 wire.
 *
 * Wire protocol (DSH v0.1.2-rc.1, Typert Gateway):
 *   unary RPC : POST /api/<namespace>/<method>
 *               { type:'client-request', rpcId, method, payload:{args:{...named}} }
 *               → { type:'server-response', rpcId, result:{ok,value|error} }
 *   live push : WS /api/remote.mux — logical streams over one socket:
 *               open  → { type:'open', streamId, endpoint, payload:{args} }
 *               recv  ← { type:'item'|'error'|'end', streamId, value }
 *               cancel→ { type:'cancel', streamId }
 *               · endpoint '$events' (payload {args:{}}) = global bus:
 *                 {type:'ready',clientId,host} / {type:'emit',event,args} /
 *                 {type:'waterfall',event,eventId,agentId,request} / {type:'cancel',eventId}
 *               · endpoint 'session/follow' = per-session journal stream:
 *                 first item {type:'snapshot',header,cursor,records,hasMore,projections},
 *                 then {type:'event',event:{type,seq,time,data,...}}
 *   answers   : waterfall → POST /api/$events/result
 *               payload {args:{clientId,eventId,outcome:{kind:'result',value}}}
 *   history   : pages come back as records — {type:'event',event} or packed
 *               {type:'chunks',event:{type:'chunkrow/text-chunks'|...,data:{turn,step,index,dt,texts}}}
 *
 * UI phases unchanged: list (workspace-MEMBERSHIP groups, collapsible), chat
 * (markdown + live fold + tool cards + pagination), composer, approvals,
 * model sheet, upload/download via dsh-file routes.
 */
(function () {
  'use strict'

  /** @typedef {import('../types.d.ts').SessionListResult} SessionListResult */
  /** @typedef {import('../types.d.ts').DirectoryListResult} DirectoryListResult */
  /** @typedef {import('../types.d.ts').WorkspaceFilesListResult} WorkspaceFilesListResult */
  /** @typedef {import('../types.d.ts').FileUploadResult} FileUploadResult */
  /** @typedef {import('../types.d.ts').SessionFollowFrame} SessionFollowFrame */
  /** @typedef {import('../types.d.ts').SessionSnapshotFrame} SessionSnapshotFrame */
  /** @typedef {import('../types.d.ts').FollowHeader} FollowHeader */
  /** @typedef {import('../types.d.ts').WorkspaceFollowFrame} WorkspaceFollowFrame */
  /** @typedef {import('../types.d.ts').SessionReadFrame} SessionReadFrame */
  /** @typedef {import('../types.d.ts').WorkspaceBaselineValue} WorkspaceBaselineValue */
  /** @typedef {import('../types.d.ts').Workspace} Workspace */
  /** @typedef {import('../types.d.ts').MuxItemFrame} MuxItemFrame */
  /** @typedef {import('../types.d.ts').EventsResultArgs} EventsResultArgs */
  /** @typedef {import('../types.d.ts').RpcError} RpcError */

  // ━━━━━━━━━━━━━━━━━━━━━━ 数据层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【词条表与语言判定】
  // ── i18n ────────────────────────────────────────────────────
  // 语言来源：本机显式选择（设置面板「语言」，见 LANG_KEY）优先；没选过则随
  // 浏览器。判定规则与服务端 pickDocLang 对齐：zh 开头走中文，其余英文，缺省
  // 中文。选过的语言在页面重载后仍生效，独立分发不再强绑浏览器语言。
  // 语言判定与词条表收拢进 I18n 命名空间：zh 被外部十处直接读、T 两百余处，
  // 存档键被语言面板写回时用到，三者一并导出；savedLang 只在判定时用，保持私有。
  // 词条表那一行保持原字面形态不动——i18n 对账测试靠它定位两套词条对象，
  // 改写形态会让那条防线失效。
  var I18n = (function () {
    var LANG_KEY = 'dsh-web-mobile-pmsfh:lang'
    var LANG_COOKIE = 'dsh-web-mobile-pmsfh-lang'
    var savedLang = null
    try { savedLang = localStorage.getItem(LANG_KEY) } catch (e) {}
    // The host renders the first frame before app.js runs, so it cannot read
    // localStorage. Mirror an explicit choice into a same-origin cookie and
    // let the host prefer it; cookie is also a fallback when localStorage was
    // cleared after a previous choice.
    var cookieLang = null
    try {
      var cm = document.cookie.match(/(?:^|;\s*)dsh-web-mobile-pmsfh-lang=(zh|en)(?:;|$)/)
      if (cm) cookieLang = cm[1]
    } catch (e) {}
    var preferred = savedLang === 'en' || savedLang === 'zh' ? savedLang : cookieLang
    if ((savedLang === 'zh' || savedLang === 'en') && savedLang !== cookieLang) {
      try { document.cookie = LANG_COOKIE + '=' + savedLang + '; Path=/; Max-Age=31536000; SameSite=Lax' } catch (e) {}
    }
    var zh = preferred === 'en' ? false
      : preferred === 'zh' ? true
      : (navigator.language || 'zh').toLowerCase().indexOf('zh') === 0
    // index.html 静态标记是 zh-CN 兜底；运行时随语言包对齐，让标签页标题与
    // 读屏发音规则和界面语言一致。
    document.documentElement.lang = zh ? 'zh-CN' : 'en'
    /** @type {Record<string, string>} */
    var T = zh ? {
      title: '会话',
      docTitle: '会话 · 移动版',
      newSession: '新建会话',
      newSheetTitle: '新建',
      newWorkspaceTitle: '新建工作区',
      newWorkspaceHint: '选一个目录，建好后工作区和会话一起创建',
      newSessionHint: '在已有工作区里建',
      createWsAndSession: '创建工作区并开会话',
      wsPendingBadge: '新建',
      wsSection: '工作区',
      wsDefaultName: '默认工作区',
      ungrouped: '未分组',
      permTitle: '权限',
      permReadOnly: '仅可查看',
      permWorkspaceWrite: '工作区内修改',
      permFullAccess: '完全权限',
      permReadOnlyDesc: '只读，无法修改文件',
      permWorkspaceWriteDesc: '可写入工作区与允许的临时目录；越界操作需审批',
      permFullAccessDesc: '完全文件访问，无需审批确认',
      create: '创建会话',
      createWhy: '先选工作区与权限档位',
      createWhyWs: '先选工作区',
      createWhyNewWs: '先新建工作区',
      close: '关闭',
      permFail: '权限设置失败，请重试',
      cmdFail: '指令执行失败',
      cmdListLabel: '指令',
      cmdNoAttach: '该指令不支持附件，请移除附件后重试',
      cmdDescGoal: '设定或查看长任务的当前目标',
      cmdDescPlan: '进入或退出计划模式',
      cmdDescFeedback: '记录对本会话的反馈',
      cmdDescCompact: '压缩较早的对话历史',
      cmdDescPermission: '切换权限预设（沙箱模式与审批策略）',
      cmdDescExport: '下载本会话记录的 ZIP 归档',
      createRetry: '重试创建',
      createFail: '创建失败',
      faTitle: '确认启用完全权限？',
      faDesc: '启用完全权限后，新会话将减少确认步骤，并且可以直接执行更多操作，包括敏感操作、文件修改或外部命令。仅建议在你信任后续任务时使用。',
      faAck: '我已了解风险，并愿意继续',
      faCancel: '取消',
      faEnable: '启用完全权限',
      untitled: '新会话',
      unreadA11y: '未读',
      loading: '加载中…',
      empty: '还没有会话',
      emptyCta: '新建会话',
      retry: '重试',
      chatEmpty: '发消息开始对话\n可以传文件给智能体',
      loadFail: '加载失败，点右上角刷新重试',
      desktop: '进入桌面版',
      connWait: '正在连接',
      connRetry: '正在重连',
      connErr: '连接断开',
      jumpDown: '回到底部',
      justNow: '刚刚',
      minutesAgo: ' 分钟前',
      hoursAgo: ' 小时前',
      daysAgo: ' 天前',
      today: '今天',
      yesterday: '昨天',
      back: '返回',
      refresh: '刷新',
      running: '运行中',
      historyFail: '历史加载失败',
      chatArchived: '会话已归档',
      chatArchivedDesc: '该会话已在桌面端归档，如需查看请在桌面端恢复。',
      chatGone: '会话已不存在',
      chatGoneDesc: '该会话可能已被删除。',
      backToList: '返回会话列表',
      loadOlder: '加载更早的消息',
      thinking: '思考过程',
      thinkingLive: '思考中…',
      stopped: '已停止',
      turnError: '请求出错：',
      unknownError: '未知错误',
      codeCopy: '复制',
      codeCopied: '已复制',
      codeCopyAria: '复制代码',
      codeLabel: '代码',
      compacted: '— 上下文已压缩 —',
      placeholder: '给智能体发消息',
      send: '发送',
      stop: '停止',
      queued: ' 条排队中',
      attach: '附件',
      upload: '添加附件',
      attachTitle: '附件',
      download: '下载工作区文件',
      uploading: '上传中…',
      uploaded: '已添加 ',
      uploadFail: '上传失败',
      attachHint: '附件将随下一条消息发送',
      fileTooBig: '文件过大（上限 8 MB）',
      fileTooBigTag: '超过 8 MB',
      detach: '移除',
      logout: '退出登录',
      logoutTitle: '退出登录？',
      logoutDesc: '退出后需要重新登录才能继续。',
      stopFail: '停止失败，请重试',
      settings: '设置',
      more: '更多',
      composer: '输入区',
      downloadFail: '下载失败',
      downloadStart: '开始下载',
      downloadTooBig: '文件过大，暂不支持下载（上限 8 MB）',
      noFiles: '工作区没有可下载的文件',
      modelLoading: '模型加载中…',
      modelFail: '模型列表不可用',
      modelSwitchFail: '切换模型失败',
      effortFail: '设置推理等级失败',
      modelEmpty: '暂无可用模型',
      modelPick: '选择模型',
      approvalTitle: '需要审批',
      questionsTitle: '需要回答',
      apCmd: '命令',
      apFile: '文件',
      apCopy: '复制',
      apCopied: '已复制',
      apCopyFail: '复制失败',
      apExpand: '展开',
      apCollapse: '收起',
      apMissing: '参数未随审批请求送达，请谨慎允许',
      allow: '允许一次',
      deny: '拒绝',
      answerSend: '提交',
      answerLater: '稍后',
      customHint: '其他（自己输入）',
      pending: '待处理',
      pendingList: '待你处理',
      pendingKindQuestion: '提问',
      pendingKindApproval: '审批',
      pendingOpen: '点开对应会话处理',
      pendingSubmitFail: '提交失败，请重试',
      sendFail: '发送失败',
      rpcTimeout: '请求超时，请重试',
      sessionActions: '会话操作',
      archive: '归档此会话',
      archiveTitle: '归档会话？',
      archiveDesc: '归档后会话从列表移除，移动页暂无恢复入口。',
      archived: '已归档',
      sessionRemoved: '会话已删除',
      archiveFail: '归档失败',
      pin: '置顶',
      unpin: '去顶',
      pinDone: '已置顶',
      unpinDone: '已去顶',
      pinnedMeta: '置顶',
      searchPlaceholder: '搜索会话',
      searchEmpty: '没有匹配的会话',
      dirTitle: '选择工作区目录',
      dirUse: '使用此目录',
      dirNewFolder: '新建文件夹',
      dirCreate: '创建',
      dirFail: '目录加载失败',
      dirEmpty: '（空目录）',
      dirTruncated: '条目过多，仅显示部分',
      wsCreateFail: '工作区创建失败',
      wsRename: '重命名工作区',
      wsRenamed: '已重命名',
      wsRenameFail: '重命名失败',
      wsDelete: '删除工作区',
      wsDeleteDesc: '将把“{name}”从工作区列表中移除。文件夹与会话记录会保留，其会话将显示在“未分组”下。',
      wsDeleted: '工作区已删除',
      wsDeleteFail: '删除失败',
      wsEmpty: '无会话',
      effort: '推理等级',
      effortDefault: 'Default',
      tcArgs: '参数',
      tcResult: '结果',
      save: '保存',
      cancel: '取消',
      // 设置面板「字号与字体」
      fontSetting: '字号与字体',
      fontSize: '字号',
      fontFamily: '字体',
      fontSmaller: '减小字号',
      fontLarger: '增大字号',
      fontSans: '系统',
      fontSerif: '衬线',
      fontMono: '等宽',
      fontPreview: '这段正文会随所选字号变化，用来确认换行与行高。',
      fontMetaBody: '正文',
      fontSaved: '已保存到本机',
      fontReset: '恢复默认',
      // 设置面板「语言」
      langSetting: '语言',
      langHint: '切换后页面会重新加载。',
    } : {
      title: 'Sessions',
      docTitle: 'Sessions · Mobile',
      newSession: 'New session',
      newSheetTitle: 'New',
      newWorkspaceTitle: 'New workspace',
      newWorkspaceHint: 'Pick a folder; the workspace and its session are created together',
      newSessionHint: 'Pick an existing workspace',
      createWsAndSession: 'Create workspace and session',
      wsPendingBadge: 'New',
      wsSection: 'Workspace',
      wsDefaultName: 'Default workspace',
      ungrouped: 'Ungrouped',
      permTitle: 'Permission',
      permReadOnly: 'Read Only',
      permWorkspaceWrite: 'Workspace Write',
      permFullAccess: 'Full access',
      permReadOnlyDesc: 'Read-only, cannot modify files',
      permWorkspaceWriteDesc: 'Write inside the workspace and permitted temporary directories; operations outside the workspace require approval',
      permFullAccessDesc: 'Full file access without approval prompts',
      create: 'Create session',
      createWhy: 'Pick a workspace and a permission level first',
      createWhyWs: 'Pick a workspace first',
      createWhyNewWs: 'Create a workspace first',
      close: 'Close',
      permFail: 'Permission setup failed; try again',
      cmdFail: 'Command failed',
      cmdListLabel: 'Commands',
      cmdNoAttach: 'This command does not accept attachments; remove them and retry',
      cmdDescGoal: 'Set or view the goal for a long-running task',
      cmdDescPlan: 'Enter or leave plan mode',
      cmdDescFeedback: 'Record feedback about this session',
      cmdDescCompact: 'Compact older conversation history',
      cmdDescPermission: 'Switch the permission preset (sandbox mode and approval policy)',
      cmdDescExport: 'Download this Session log as a ZIP archive',
      createRetry: 'Retry creation',
      createFail: 'Failed to create',
      faTitle: 'Enable Full access?',
      faDesc: 'Full access lets new sessions reduce confirmation steps and perform more actions directly, including sensitive operations, file changes, or external commands. Only use it when you trust subsequent tasks.',
      faAck: 'I understand the risks and want to continue',
      faCancel: 'Cancel',
      faEnable: 'Enable Full access',
      untitled: 'New session',
      unreadA11y: 'Unread',
      loading: 'Loading…',
      empty: 'No sessions yet',
      emptyCta: 'New session',
      retry: 'Retry',
      chatEmpty: 'Send a message to start\nattach a file for the agent',
      loadFail: 'Load failed — tap refresh to retry',
      desktop: 'Open desktop version',
      connWait: 'Connecting',
      connRetry: 'Reconnecting',
      connErr: 'Disconnected',
      jumpDown: 'Back to bottom',
      justNow: 'just now',
      minutesAgo: 'm ago',
      hoursAgo: 'h ago',
      daysAgo: 'd ago',
      today: 'Today',
      yesterday: 'Yesterday',
      back: 'Back',
      refresh: 'Refresh',
      running: 'running',
      historyFail: 'Failed to load history',
      chatArchived: 'Session archived',
      chatArchivedDesc: 'This session was archived on the desktop. Restore it there to view it here.',
      chatGone: 'Session not found',
      chatGoneDesc: 'This session may have been deleted.',
      backToList: 'Back to sessions',
      loadOlder: 'Load older messages',
      thinking: 'Thinking',
      thinkingLive: 'Thinking…',
      stopped: 'stopped',
      turnError: 'Request failed: ',
      unknownError: 'Unknown error',
      codeCopy: 'Copy',
      codeCopied: 'Copied',
      codeCopyAria: 'Copy code',
      codeLabel: 'Code',
      compacted: '— context compacted —',
      placeholder: 'Message the agent',
      send: 'Send',
      stop: 'Stop',
      queued: ' queued',
      attach: 'Attach',
      upload: 'Add attachment',
      attachTitle: 'Attachments',
      download: 'Download workspace file',
      uploading: 'Uploading…',
      uploaded: 'Added ',
      uploadFail: 'Upload failed',
      attachHint: 'Attachments are sent with your next message',
      fileTooBig: 'File too large (8 MB limit)',
      fileTooBigTag: 'Over 8 MB',
      detach: 'Remove',
      logout: 'Sign out',
      logoutTitle: 'Sign out?',
      logoutDesc: 'You will need to sign in again to continue.',
      stopFail: 'Stop failed. Try again.',
      settings: 'Settings',
      more: 'More',
      composer: 'Composer',
      downloadFail: 'Download failed',
      downloadStart: 'Download started',
      downloadTooBig: 'File too large to download (8 MB limit)',
      noFiles: 'No downloadable files in the workspace',
      modelLoading: 'Loading models…',
      modelFail: 'Model list unavailable',
      modelSwitchFail: 'Failed to switch model',
      effortFail: 'Failed to set reasoning effort',
      modelEmpty: 'No models available',
      modelPick: 'Select model',
      approvalTitle: 'Approval required',
      questionsTitle: 'Question',
      apCmd: 'Command',
      apFile: 'File',
      apCopy: 'Copy',
      apCopied: 'Copied',
      apCopyFail: 'Copy failed',
      apExpand: 'Expand',
      apCollapse: 'Collapse',
      apMissing: 'Parameters were not delivered with this approval — allow with care',
      allow: 'Allow once',
      deny: 'Deny',
      answerSend: 'Submit',
      answerLater: 'Later',
      customHint: 'Other (type your own)',
      pending: 'Pending',
      pendingList: 'Waiting for you',
      pendingKindQuestion: 'Question',
      pendingKindApproval: 'Approval',
      pendingOpen: 'Open the conversation to handle it',
      pendingSubmitFail: 'Submit failed, please retry',
      sendFail: 'Send failed',
      rpcTimeout: 'Request timed out, please retry',
      sessionActions: 'Session actions',
      archive: 'Archive this session',
      archiveTitle: 'Archive session?',
      archiveDesc: 'The session leaves the list once archived; there is no restore entry on mobile yet.',
      archived: 'Archived',
      sessionRemoved: 'Session was deleted',
      archiveFail: 'Archive failed',
      pin: 'Pin to top',
      unpin: 'Unpin',
      pinDone: 'Pinned to top',
      unpinDone: 'Unpinned',
      pinnedMeta: 'Pinned',
      searchPlaceholder: 'Search sessions',
      searchEmpty: 'No matching sessions',
      dirTitle: 'Pick workspace folder',
      dirUse: 'Use this folder',
      dirNewFolder: 'New folder',
      dirCreate: 'Create',
      dirFail: 'Failed to load folder',
      dirEmpty: '(empty folder)',
      dirTruncated: 'Too many entries — only part shown',
      wsCreateFail: 'Failed to create workspace',
      wsRename: 'Rename workspace',
      wsRenamed: 'Renamed',
      wsRenameFail: 'Rename failed',
      wsDelete: 'Delete workspace',
      wsDeleteDesc: 'This removes “{name}” from the workspace list. The folder and session logs will be kept. Its sessions will appear under Ungrouped.',
      wsDeleted: 'Workspace deleted',
      wsDeleteFail: 'Delete failed',
      wsEmpty: 'no sessions',
      effort: 'Effort',
      effortDefault: 'Default',
      tcArgs: 'Arguments',
      tcResult: 'Result',
      save: 'Save',
      cancel: 'Cancel',
      fontSetting: 'Font & size',
      fontSize: 'Text size',
      fontFamily: 'Font',
      fontSmaller: 'Decrease text size',
      fontLarger: 'Increase text size',
      fontSans: 'System',
      fontSerif: 'Serif',
      fontMono: 'Monospace',
      fontPreview: 'This preview follows the selected size, so you can check wrapping and line height.',
      fontMetaBody: 'Body text',
      fontSaved: 'Saved on this device',
      fontReset: 'Reset to default',
      langSetting: 'Language',
      langHint: 'The page reloads to apply your choice.',
    }
    return { zh: zh, T: T, LANG_KEY: LANG_KEY }
  })()

  // 外部沿用短名，行为与收拢前完全一致。
  var zh = I18n.zh
  var T = I18n.T
  var LANG_KEY = I18n.LANG_KEY

  // 【markdown 渲染器与链接白名单】
  // ── markdown (vendored markdown-it 14.3.3; raw HTML disabled) ─────
  // vendor 固定在 14 线收官版 14.3.3：14.1.0 落后三个带安全修复的版本（linkify
  // inline rule 高 CPU 回归、fuzzy link 替换与链接引用定义的二次复杂度，其中
  // CVE-2026-111758 默认选项即可触发）；升级由 19 条载荷矩阵与 20k 星号 500ms
  // 渲染护栏钉住。15 是破坏性大版本（linkify-it 6、包布局改 dist），另开评估。
  /** @type {any} */
  var md = null
  try {
    if (window.markdownit) {
      md = window.markdownit({ html: false, linkify: true, breaks: false })
      // CommonMark closes `**` only before whitespace/punctuation, so Chinese
      // `**词**是…` would leak literal stars; the CJK-friendly plugin relaxes
      // that rule for CJK punctuation/characters.
      var cjk = window.markdownitCjkFriendly
      if (cjk) md.use(cjk.default || cjk)
      // Defence in depth: only web/mail links may become anchors/images.
      md.validateLink = /** @param {*} url @returns {boolean} */ function (url) { return /^(https?:|mailto:)/i.test(String(url || '')) }
      // 外链图片不当图片加载：回复里的 ![](https://…) 会变成可点的链接，避免
      // 追踪像素暴露访问者 IP。validateLink 已拒掉同源/data 图片；这里对
      // 任何非 http(s) 图片也返回空串，保证不会出现裸 <img>。
      md.renderer.rules.image = function (/** @type {any} */ tokens, /** @type {any} */ idx, /** @type {any} */ options, /** @type {any} */ env, /** @type {any} */ self) {
        var token = tokens[idx]
        var src = token.attrGet('src') || ''
        if (!/^https?:/i.test(src)) return ''
        var alt = self.renderInlineAsText(token.children || [], options, env)
        return '<a href="' + md.utils.escapeHtml(src) + '" target="_blank" rel="noopener noreferrer">' + md.utils.escapeHtml(alt || src) + '</a>'
      }
      // 外链在新标签打开（#34-3）：当前页导航会丢掉会话视图与面板状态。
      // rel 阻断 window.opener；mailto 交给系统处理，不另开标签。
      // 规则键是 link_open（markdown-it 按 token 名分发，没有 link 键）。
      md.renderer.rules.link_open = function (/** @type {any} */ tokens, /** @type {any} */ idx, /** @type {any} */ options, /** @type {any} */ env, /** @type {any} */ self) {
        var href = tokens[idx].attrGet('href') || ''
        if (/^https?:/i.test(href)) {
          tokens[idx].attrSet('target', '_blank')
          tokens[idx].attrSet('rel', 'noopener noreferrer')
        }
        return self.renderToken(tokens, idx, options)
      }
      // 代码块一键复制：移动页没有桌面端的代码块工具栏，给每个围栏代码块与
      // 缩进代码块加一条标题行（语言名 + 复制按钮）。按默认规则渲染后整块包进
      // .md-code；点击由 chat.box 上的事件委托处理，流式重绘 innerHTML 后
      // 不需要重新绑定。语言名来自围栏 info 首词，必须转义后再进 HTML。
      var wrapCodeRule = function (/** @type {any} */ base, /** @type {any} */ langOf) {
        return function (/** @type {any} */ tokens, /** @type {any} */ idx, /** @type {any} */ options, /** @type {any} */ env, /** @type {any} */ self) {
          var out = base(tokens, idx, options, env, self)
          var lang = md.utils.escapeHtml(String(langOf(tokens[idx]) || ''))
          return '<div class="md-code">' +
            '<div class="md-code-bar">' +
            '<span class="md-code-lang">' + lang + '</span>' +
            '<button class="md-code-copy" type="button" aria-label="' + md.utils.escapeHtml(T.codeCopyAria) + '">' + md.utils.escapeHtml(T.codeCopy) + '</button>' +
            '</div>' +
            out.replace(/\n$/, '') +
            '</div>\n'
        }
      }
      md.renderer.rules.fence = wrapCodeRule(md.renderer.rules.fence, function (/** @type {any} */ token) {
        var info = String(token.info || '').trim().split(/\s+/)[0]
        return info || T.codeLabel
      })
      md.renderer.rules.code_block = wrapCodeRule(md.renderer.rules.code_block, function () { return T.codeLabel })
    }
  } catch (e) {
    console.error('[md init]', e)
    // 初始化失败降级为纯文本渲染（renderMd 返回 null，消息按换行保留展示），不弹
    // toast：首屏一次性提示噪音大于收益，已有用例钉住降级路径（#40-4 维持）。
  }
  /** @param {*} text @returns {string | null} */
  function renderMd(text) {
    if (!md) return null
    try { return md.render(text) } catch (e) { return null }
  }

  // 【DOM 元素工厂与空值归一】
  // ── tiny DOM helpers ────────────────────────────────────────
  /** @param {string} tag @param {string | null} [cls] @param {string | null} [text] @returns {any} generic element factory — callers narrow by usage */
  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined) n.textContent = text
    return n
  }
  /** @param {any} s @returns {string} */
  function asString(s) { return String(s == null ? '' : s) }

  // ━━━━━━━━━━━━━━━━━━━━━━ 传输层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【一元 RPC 与端点表】
  // ── RPC layer ───────────────────────────────────────────────
  // rc.1: endpoint = <namespace>/<method>; payload always {args:{named}}.
  // Call sites keep the rc.2-era names/args; this table translates.
  // 收拢为 Rpc 命名空间：端点表、两个包装函数、默认超时与 rpc / isRpcTimeout 只在
  // 这一层互相引用，体内保持裸名；外部调用点一律走 Rpc.<名字>。
  // 导出表只留外部真用到的四个：rpc、isRpcTimeout、rpcId、UPLOAD_TIMEOUT_MS；
  // ENDPOINTS、wrapReq、wrapSelf、RPC_TIMEOUT_MS 保持私有。
  // 体内引用的 toast / T / gotoLogin 都是函数声明或启动期常量，hoisting 覆盖，顺序无碍。
  var Rpc = (function () {
    /** Fresh client-side id for one unary RPC or composer message. @returns {string} */
    function rpcId() {
      if (crypto.randomUUID) return crypto.randomUUID()
      return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
    }

    /** controller 方法：args.request 包装。 @param {Record<string, unknown>} p @returns {Record<string, unknown>} */
    function wrapReq(p) { return { request: p } }
    /** 直接命名参数。 @param {Record<string, unknown>} p @returns {Record<string, unknown>} */
    function wrapSelf(p) { return p }
    /** @typedef {import('../types.d.ts').EndpointEntry} EndpointEntry */
    /** @type {Object.<string, EndpointEntry>} */
    var ENDPOINTS = {
      'session.list': ['session/list', function (p) { return { _request: p || {} } }],
      'session.create': ['session/create', wrapReq],
      'session.prompt': ['session/prompt', wrapReq],
      'session.cancel': ['session/cancel', wrapReq],
      'session.selectModel': ['session/selectModel', wrapReq],
      'session.events': ['session/events', wrapReq],
      'session.state': ['session/state', wrapReq],
      'workspace.create': ['workspace/create', wrapReq],
      'workspace.rename': ['workspace/rename', wrapReq],
      'workspace.delete': ['workspace/delete', wrapReq],
      'workspace.archiveSession': ['workspace/archiveSession', wrapReq],
      'host.listDirectory': ['directoryPicker/list', function (p) { return p || {} }],
      'host.createDirectory': ['directoryPicker/createDirectory', wrapSelf],
      'commands/execute': ['commands/execute', wrapSelf],
      'commands/list': ['commands/list', wrapSelf],
      'fileUploads/upload': ['fileUploads/upload', wrapSelf],
      'workspaceFiles/list': ['workspaceFiles/list', wrapSelf],
      'workspaceFiles/readBytes': ['workspaceFiles/readBytes', wrapSelf],
      '$events/result': ['$events/result', wrapSelf],
    }

    /** 一元 RPC 的默认等待上限；到点按超时处理。 */
    var RPC_TIMEOUT_MS = 60000
    /** 附件上传单独放宽：上限 8 MB 的文件转 base64 约 10.7 MB，弱网下 60 秒传不完。 */
    var UPLOAD_TIMEOUT_MS = 300000

    /**
     * Unary RPC via POST /api/<endpoint>. Result shapes per method live in
     * ../types.d.ts (SessionListResult, DirectoryListResult, FileUploadResult, …).
     * @param {string} method ENDPOINTS key, or a raw `<namespace>/<method>` when unmapped
     * @param {Record<string, unknown>} [payload] named args, translated by the endpoint table
     * @param {number} [timeoutMs] 该调用的等待上限，缺省 RPC_TIMEOUT_MS
     * @returns {Promise<any>} the response envelope's `value` on ok; throws Error with `.code` otherwise
     */
    function rpc(method, payload, timeoutMs) {
      var map = ENDPOINTS[method] || [method, wrapSelf]
      var endpoint = map[0]
      // 弱网下不让请求无限期挂着：到点中止连接并提示一次，调用方照常收到拒绝。
      // 抛出的错误带 timeout 标记：自带失败提示的调用方据此跳过，同一次超时只弹一条。
      var ctrl = new AbortController()
      var timer = setTimeout(function () { ctrl.abort(); toast(T.rpcTimeout) }, timeoutMs || RPC_TIMEOUT_MS)
      var settle = function () { clearTimeout(timer) }
      var timedOut = function () {
        var te = /** @type {Error & {timeout?: boolean}} */ (new Error('rpc timeout'))
        te.timeout = true
        return te
      }
      return fetch('/api/' + endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: rpcId(), method: endpoint, payload: { args: map[1](payload || {}) } }),
        signal: ctrl.signal,
      }).then(function (r) {
        if (r.status === 401) { settle(); gotoLogin(); throw new Error('unauthorized') }
        if (!r.ok) { settle(); throw new Error('HTTP ' + r.status) }
        // 超时窗口覆盖整个回包：响应头到了不算完，body 读完才清定时器（#37-2）。
        // body 阶段被中止时 json() 抛的是 AbortError，不带标记，调用方会再弹一次
        // 失败提示——按 signal 状态转成带 timeout 标记的错误，与头阶段的收口一致。
        return r.json().then(function (full) { settle(); return full }, function (e) {
          settle()
          throw ctrl.signal.aborted ? timedOut() : e
        })
      }, function (e) {
        settle()
        if (!ctrl.signal.aborted) throw e
        throw timedOut()
      }).then(function (full) {
        var res = full && full.result
        if (!res) throw new Error('bad envelope')
        if (!res.ok) {
          var e = new Error((res.error && res.error.message) || 'rpc error')
          ;(/** @type {Error & {code?: string}} */ (e)).code = res.error && res.error.code
          throw e
        }
        return res.value
      })
    }

    /** rpc() 超时抛出的错误带 timeout 标记；自带失败提示的调用方据此跳过自己的提示。 */
    function isRpcTimeout(/** @type {any} */ e) { return !!(e && e.timeout === true) }
    return {
      rpcId: rpcId,
      UPLOAD_TIMEOUT_MS: UPLOAD_TIMEOUT_MS,
      rpc: rpc,
      isRpcTimeout: isRpcTimeout,
    }
  })()

  // 【WebSocket 连接与逻辑流】
  // ── remote.mux: logical streams over one WebSocket ──────────
  // Internal event bus keeps the rc.2 handler registry shape: real frames and
  // probe-injected synthetic frames share the same dispatch.
  /** @type {Object.<string, Array<(a: any, b: any) => void>>} */
  var muxHandlers = Object.create(null)
  /** @param {string} type @param {(a: any, b: any) => void} fn */
  function onMux(type, fn) { (muxHandlers[type] = muxHandlers[type] || []).push(fn) }
  /** @param {string} type @param {*} [a] @param {*} [b] */
  function dispatchBus(type, a, b) {
    var hs = muxHandlers[type]
    if (!hs) return
    for (var i = 0; i < hs.length; i++) {
      try { hs[i](a, b) } catch (e) { console.error('[mux handler]', e) }
    }
  }

  var muxRetry = 0
  // 空操作帧：协议里 cancel 对未知 streamId 是静默丢弃；网关把「收到任何帧」
  // 都算对端活跃，慢链路下载大快照时靠它保住 heartbeat 窗口。
  var MUX_KEEPALIVE_FRAME = '{"type":"cancel","streamId":"__mobile_keepalive"}'
  var MUX_KEEPALIVE_MS = 1200
  // 连接稳定存活满这个时长才清零重连退避；短命连接继续递增，避免重连风暴。
  var MUX_HEALTHY_MS = 10000
  // 首屏快照只取最近 20 条消息（宿主默认 50），减少弱网首包体积；更早的用「加载更早」。
  var FOLLOW_MAX_MESSAGES = 20
  var muxOpen = false
  var muxEverOpen = false
  /** @type {'wait' | 'on' | 'bad'} 连接灯状态：连接中 / 已连接 / 连不上 */
  var connState = 'wait'
  var muxFails = 0          // 本次断开后累计的失败次数（onopen 清零）
  var downSince = 0         // 本次断开起始时刻（ms），onopen 清零
  /** @type {any} 下一次重连的定时器 */
  var muxTimer = null
  /** @type {any} 断开满 10 秒时重新判定的定时器 */
  var downTimer = null
  /** @type {WebSocket | null} */
  var muxWs = null
  /** @type {any} connection status text element */
  var connEl = null
  /** @type {string | null} $events ready 帧给的 clientId（waterfall 应答用） */
  var eventsClientId = null      // $events ready 帧给的 clientId（waterfall 应答用）
  var pendingClearOnReady = false // 重连后旧的 eventId 失效，ready 到达时清空待处理表
  var STREAM_EVENTS = 'ev'       // $events 的 streamId
  /** @type {string | null} 当前聊天会话的 session/follow streamId */
  var followStreamId = null      // 当前聊天会话的 session/follow streamId
  /** @type {Object.<string, boolean>} 本连接内已告警过的全局流（每个 streamId 只告警一次） */
  var streamWarned = Object.create(null)
  /** 本连接内 workspace/follow 流是否已重开过一次（防错误循环） */
  var wsStreamRetried = false
  var STREAM_READ = 'rd'        // sessionStatus/follow 的 streamId（宿主会话阅读状态）
  var readingSupported = true   // 宿主没有该流（0.2.2）时置 false，退回页面内兜底
  /** @type {Object.<string, boolean>} 进入会话时阅读基线还没到，先记下待标已读 */
  var ackQueue = Object.create(null)
  /** @type {Object.<string, boolean>} 在途的标已读请求，防同一会话重复发送 */
  var ackInFlight = Object.create(null)

  /** 判断错误是否表示宿主没有 sessionStatus/follow 端点（0.2.2）。
   * @param {any} err @returns {boolean} */
  function readingStreamMissing(/** @type {any} */ err) {
    if (!err || typeof err !== 'object') return false
    var code = typeof err.code === 'string' ? err.code : ''
    var message = typeof err.message === 'string' ? err.message : ''
    if (/unknown endpoint|endpoint not found|no such endpoint|no active Remote method exports|has no callable method|definition was withdrawn/i.test(message)) {
      return true
    }
    return code === 'gateway/method-unavailable' || code === 'gateway/definition-unavailable'
      || code === 'gateway/unknown-endpoint'
  }
  /**
   * 全局流（$events / workspace/follow / sessionStatus/follow）的 error 帧。
   * 每条流每连接只告警一次；workspace/follow 失败时重开一次（归档集只能从它的
   * baseline 拿，0.2.2 宿主没有 workspace 的一元刷新接口），再失败保持「全在
   * 未分组」降级。
   * 0.2.2 没有会话阅读状态流：只有明确缺少端点（旧宿主）才切到页面内兜底；
   * 临时错误保留当前记录，等下一次 onopen 重开（不永久关闭该功能）。
   * @param {string} streamId @param {any} err
   */
  function onStreamError(streamId, err) {
    if (!streamWarned[streamId]) {
      streamWarned[streamId] = true
      console.warn('[stream]', streamId, err)
    }
    if (streamId === STREAM_READ) {
      if (!readingSupported || !readingStreamMissing(err)) return
      readingSupported = false
      state.reading = Object.create(null)
      ackQueue = Object.create(null)
      if (state.view === 'list') refreshUnreadDots()
      return
    }
    if (streamId !== STREAM_WS || wsStreamRetried) return
    wsStreamRetried = true
    openStream(STREAM_WS, 'workspace/follow', {})
  }

  /** @param {'wait' | 'on' | 'bad'} state */
  function setConn(state) {
    var prev = connState
    connState = state
    muxOpen = state === 'on'
    if (!connEl) return
    // 正常连接不显示任何东西；首次加载还没失败前也保持安静，避免闪一下「正在连接」。
    // 连接中/断开才出现文字提示：断过线是「正在重连」，从未连上的失败是「正在连接」，
    // 彻底断开或浏览器离线是「连接断开」。
    var show = state !== 'on' && (state === 'bad' || prev === 'bad' || muxEverOpen || muxFails > 0 || downSince > 0)
    var label = state === 'bad' ? T.connErr : (muxEverOpen ? T.connRetry : T.connWait)
    connEl.className = 'conn' + (state === 'on' ? '' : state === 'bad' ? ' bad' : ' wait')
    connEl.hidden = !show
    connEl.textContent = show ? label : ''
    if (show) {
      connEl.setAttribute('aria-label', label)
      connEl.title = label
    } else {
      connEl.removeAttribute('aria-label')
      connEl.removeAttribute('title')
    }
  }
  function clearDownTimer() {
    if (downTimer) { clearTimeout(downTimer); downTimer = null }
  }
  // 断开满 10 秒且至少两次重试失败，或浏览器明确离线 → 红灯；否则黄灯。
  function downState() {
    return (!navigator.onLine || (muxFails >= 2 && Date.now() - downSince >= 10000)) ? 'bad' : 'wait'
  }
  function onMuxDown() {
    if (!downSince) downSince = Date.now()
    muxFails++
    setConn(downState())
    // 失败次数先到、时间未到：到 10 秒时再判一次，避免红灯迟迟不亮。
    clearDownTimer()
    downTimer = setTimeout(function () {
      if (!muxOpen) setConn(downState())
    }, Math.max(0, 10000 - (Date.now() - downSince)))
  }

  /** @param {Record<string, unknown>} obj frame to send on the mux socket, if open */
  function wsSend(obj) {
    try { muxWs && muxWs.readyState === 1 && muxWs.send(JSON.stringify(obj)) } catch (e) {}
  }
  /** @param {string} streamId @param {string} endpoint @param {Record<string, unknown>} [args] */
  function openStream(streamId, endpoint, args) {
    wsSend({ type: 'open', streamId: streamId, endpoint: endpoint, payload: { args: args || {} } })
  }
  /** @param {string} streamId */
  function closeStream(streamId) {
    wsSend({ type: 'cancel', streamId: streamId })
  }

  // 当前聊天会话的 follow 流（快照=尾部窗口，之后逐事件推送）
  /** @param {string} sessionId */
  function openFollow(sessionId) {
    if (followStreamId) closeStream(followStreamId)
    followStreamId = 'sf-' + sessionId
    openStream(followStreamId, 'session/follow', { request: { address: { kind: 'session', sessionId: sessionId }, maxMessages: FOLLOW_MAX_MESSAGES } })
  }
  function closeFollow() {
    if (followStreamId) { closeStream(followStreamId); followStreamId = null }
  }

  function connectMux() {
    if (muxTimer) { clearTimeout(muxTimer); muxTimer = null }
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    /** @type {WebSocket} */
    var ws
    try {
      ws = new WebSocket(proto + '//' + location.host + '/api/remote.mux')
    } catch (e) { onMuxDown(); scheduleMux(); return }
    muxWs = ws
    /** @type {any} */
    var keepaliveTimer = null
    /** @type {any} */
    var healthyTimer = null
    function stopConnTimers() {
      if (keepaliveTimer) { clearTimeout(keepaliveTimer); keepaliveTimer = null }
      if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null }
    }
    function scheduleKeepalive() {
      keepaliveTimer = setTimeout(function () {
        keepaliveTimer = null
        if (ws !== muxWs || ws.readyState !== 1) return
        try { ws.send(MUX_KEEPALIVE_FRAME) } catch (e) {}
        scheduleKeepalive()
      }, MUX_KEEPALIVE_MS)
    }
    if (connState !== 'on') setConn('wait')
    ws.onopen = function () {
      if (ws !== muxWs) return // 旧 socket 的迟到事件
      var wasDown = muxEverOpen && !muxOpen
      muxFails = 0
      downSince = 0
      clearDownTimer()
      setConn('on')
      muxEverOpen = true
      pendingClearOnReady = wasDown
      // 连接稳定存活满 MUX_HEALTHY_MS 才清零退避；刚开就断的连接继续累计。
      if (healthyTimer) clearTimeout(healthyTimer)
      healthyTimer = setTimeout(function () {
        healthyTimer = null
        if (ws === muxWs && ws.readyState === 1) muxRetry = 0
      }, MUX_HEALTHY_MS)
      scheduleKeepalive()
      // 新连接从头算：全局流的告警去重与 workspace/follow 的一次性重开都按连接计。
      streamWarned = Object.create(null)
      wsStreamRetried = false
      openStream(STREAM_EVENTS, '$events', {})
      openStream(STREAM_WS, 'workspace/follow', {})
      if (readingSupported) openStream(STREAM_READ, 'sessionStatus/follow', {})
      // 重连语义：流重开 = 快照重基线（官方契约 reopen+refetch 的 rc.1 形态）；
      // 已归档会话不重开 follow（归档提示页，重连不应把历史画回来）。
      if (state.view === 'chat' && chat && chat.id && !state.archived[chat.id]) openFollow(chat.id)
      else if (wasDown) scheduleRefresh(true)
    }
    ws.onmessage = function (ev) {
      if (ws !== muxWs) return
      var f
      try { f = JSON.parse(ev.data) } catch (e) { return }
      if (!f || !f.streamId) return
      if (f.type === 'error') {
        if (followStreamId && f.streamId === followStreamId) return onFollowError(f.error)
        // 全局流的 error 帧此前静默丢弃：workspace/follow 被拒时归档集永远未知，
        // 列表只能按「全在未分组」兜底，用户不知道原因（#37-4）。0.2.2 宿主没有
        // workspace 的一元刷新接口，只能重开一次流；再失败只告警并保持降级。
        onStreamError(f.streamId, f.error)
        return
      }
      if (f.type !== 'item') return
      try {
        // README 文档化的调试钩子：环形保留最近 200 条，长会话不无限增长。
        var fr = (window.__frames = window.__frames || [])
        fr.push((f.value && f.value.type) + ':' + (f.value && (f.value.agentId || (f.value.event && f.value.event.type) || '')))
        if (fr.length > 200) fr.splice(0, fr.length - 200)
      } catch (e) {}
      if (f.streamId === STREAM_EVENTS) return onEventsFrame(f.value)
      if (f.streamId === STREAM_WS) return onWorkspaceFrame(f.value)
      if (f.streamId === STREAM_READ) return onReadingFrame(f.value)
      if (followStreamId && f.streamId === followStreamId) return onFollowFrame(f.value)
    }
    ws.onclose = function () {
      stopConnTimers()
      if (ws !== muxWs) return
      onMuxDown()
      followStreamId = null
      eventsClientId = null
      checkAuth()
      scheduleMux()
    }
    ws.onerror = function () { try { ws.close() } catch (e) {} }
  }
  function scheduleMux() {
    if (muxTimer) return // 同一时间只排一个重连
    var d = Math.min(15000, 800 * Math.pow(1.6, muxRetry++))
    muxTimer = setTimeout(connectMux, d)
  }
  function reconnectMux() {
    if (muxTimer) { clearTimeout(muxTimer); muxTimer = null }
    var old = muxWs
    connectMux() // 新 socket 成为 muxWs，旧 socket 的迟到事件按身份判断忽略
    if (old && old !== muxWs) { try { old.close() } catch (e) {} }
  }
  window.addEventListener('offline', function () {
    clearDownTimer()
    setConn('bad')
  })
  window.addEventListener('online', function () {
    if (muxOpen) return
    muxRetry = 0
    muxFails = 0
    downSince = 0
    clearDownTimer()
    setConn('wait')
    reconnectMux()
  })

  // 【全局总线帧分发】
  // ── $events 全局总线帧 ──────────────────────────────────────
  /** @param {any} v */
  function onEventsFrame(v) {
    if (!v || typeof v.type !== 'string') return
    if (v.type === 'ready') {
      eventsClientId = v.clientId
      if (pendingClearOnReady) { pendingClearOnReady = false; clearPendingBusy() }
      return
    }
    if (v.type === 'cancel') { dispatchBus('waterfall/cancel', v.eventId); return }
    if (v.type === 'waterfall') {
      // 审批/提问：应答走 $events/result（见 answerWaterfall）
      dispatchBus(v.event, v.request, { clientId: eventsClientId, eventId: v.eventId, agentId: v.agentId })
      return
    }
    if (v.type === 'emit') { dispatchBus(v.event, v.args); return }
  }

  // 【会话快照与增量帧】
  // ── 会话 follow 流帧（session/follow）────────────────────────
  /**
   * Snapshot frames replace the visible tail window. Live events folded after
   * the previous snapshot are not part of `records` when their seq sits past
   * the snapshot cursor; carry them over so a later rebuild (loadOlder) does
   * not drop messages the user already saw.
   * @param {any[]} prev
   * @param {any[]} records
   * @param {any} cursor
   * @returns {any[]}
   */
  function mergeSnapshotEvents(prev, records, cursor) {
    var list = Array.isArray(records) ? records : []
    // 没有切点就判断不了哪些是快照之后的实时事件；猜错会把旧事件叠一遍，
    // 宁可只信快照。
    if (typeof cursor !== 'number') return list
    var seen = Object.create(null)
    for (var i = 0; i < list.length; i++) {
      var e = list[i] && list[i].event
      if (e && typeof e.seq === 'number') seen[e.seq] = true
    }
    /** @type {any[]} */
    var carried = []
    for (var j = 0; j < prev.length; j++) {
      var pe = prev[j] && prev[j].event
      if (!pe || typeof pe.seq !== 'number') continue
      // 只搬快照切点之后、且快照里没有的事件（按 seq 去重，不靠“最大 seq”猜边界）。
      if (pe.seq <= cursor || seen[pe.seq]) continue
      carried.push(prev[j])
    }
    if (!carried.length) return list
    var merged = list.concat(carried)
    // 实时事件可能比快照里的事件更早，拼回去要按 seq 排一次。
    merged.sort(function (a, b) {
      var as = a && a.event && typeof a.event.seq === 'number' ? a.event.seq : Infinity
      var bs = b && b.event && typeof b.event.seq === 'number' ? b.event.seq : Infinity
      return as - bs
    })
    return merged
  }

  /** @param {SessionFollowFrame} v */
  function onFollowFrame(v) {
    if (!v || !chat || !followStreamId) return
    var sid = followStreamId.slice(3)
    if (v.type === 'snapshot') {
      if (state.view !== 'chat' || chat.id !== sid) return
      chat.followError = null
      chat.unavailable = null
      var incoming = Array.isArray(v.records) ? v.records : []
      var firstRec = incoming.length ? incoming[0] && incoming[0].event : null
      var lastRec = incoming.length ? incoming[incoming.length - 1] && incoming[incoming.length - 1].event : null
      var snapKey = (typeof v.cursor === 'number' ? v.cursor : '') + '|' + incoming.length + '|' +
        (firstRec && typeof firstRec.seq === 'number' ? firstRec.seq : '') + '|' +
        (lastRec && typeof lastRec.seq === 'number' ? lastRec.seq : '')
      chat.events = mergeSnapshotEvents(chat.events || [], incoming, v.cursor)
      chat.cursor = typeof v.cursor === 'number' ? v.cursor : 0
      chat.hasMore = !!v.hasMore
      chat.projections = (v.projections && v.projections.values) || null
      // Snapshot projections are the title source for a cold hash entry: the
      // session list (and its titles cache) has not loaded in that path, and
      // replayed session/title events are deliberately skipped.
      if (chat.projections && typeof chat.projections.title === 'string' && chat.projections.title) {
        state.titles[sid] = chat.projections.title
      }
      if (chat.events.length) {
        var first = chat.events[0] && chat.events[0].event
        chat.baseSeq = first && typeof first.seq === 'number' ? first.seq : null
      }
      var headerRunning = runningOfHeader(v.header)
      if (headerRunning !== undefined) applyChatRunning(headerRunning)
      // 重连收到同一份尾部快照（同一游标、同一窗口）时不重画整棵树，
      // 避免每次重连整页闪一下；实时状态仍照常校正（模型席位与运行态
      // 可能仅凭 projections / header 变化，跳过重建时也要刷新）。
      if (chat.box && chat.renderedSnapshotKey === snapKey) {
        if (state.titles[sid]) {
          var h1 = document.querySelector('.hd h1')
          if (h1) h1.textContent = state.titles[sid]
        }
        paintModelSeat()
        refreshChatRunning(sid)
        return
      }
      onChatSnapshot()
      chat.renderedSnapshotKey = snapKey
      refreshChatRunning(sid)
      return
    }
    if (v.type === 'event') {
      // 复用旧总线帧形状，走统一的 seq 去重 + 折叠
      dispatchBus('session/event', { sessionId: sid, event: v.event })
      return
    }
  }
  /**
   * 快照头的运行态（旧宿主字段）。0.2.2 起快照头是 SessionHeader，只有
   * version/id/createdAt/cwd/isSeeded 这类身份字段，没有 running/status——
   * 此时返回 undefined：保留现有运行态，再由 refreshChatRunning() 向宿主
   * 读一次真实状态，避免把运行中的会话画成空闲。
   * @param {FollowHeader} [h] @returns {boolean | undefined}
   */
  function runningOfHeader(h) {
    if (!h) return undefined
    if (h.running === true) return true
    if (h.status === 'running') return true
    if (h.running === false) return false
    if (typeof h.status === 'string') return false
    return undefined
  }

  /**
   * 向宿主读一次被动状态（session/state，0.2.2-rc.1 起均有），校正当前会话
   * 的运行态。快照不带运行态时靠它；带令牌，迟到的回包不得覆盖期间到达的
   * turn/start、turn/end 或 api-session/status。
   * @param {string} sid
   */
  function refreshChatRunning(/** @type {string} */ sid) {
    var me = chat
    if (!me || me.id !== sid) return
    var token = (me.runningSeq = (me.runningSeq || 0) + 1)
    Rpc.rpc('session.state', { sessionId: sid }).then(function (/** @type {any} */ v) {
      if (!chat || chat !== me || chat.runningSeq !== token) return
      if (!v || typeof v.running !== 'boolean') return
      applyChatRunning(v.running)
    }).catch(function (e) { console.error('[state]', e) })
  }

  /**
   * 写入当前会话运行态并重画输入区（含思考占位）。每次调用都推进令牌，
   * 让在途的 session/state 回包作废。
   * @param {boolean} running
   */
  function applyChatRunning(/** @type {boolean} */ running) {
    if (!chat) return
    chat.runningSeq = (chat.runningSeq || 0) + 1
    if (chat.running === running) return
    chat.running = running
    paintComposer()
  }

  // 【工作区基线与增量帧】
  // ── 工作区 follow 流（workspace/follow）：baseline + 增量 ────
  var STREAM_WS = 'ws'
  // 归档互斥的统一清理：归档集合变化后清掉置顶里的陈旧 id 并落盘。
  // 本机归档（archiveSession）与跨设备同步（baseline / archived 帧）
  // 都走这里，置顶偏好不引用任何已归档会话。
  function pruneArchivedPins() {
    var changed = false
    for (var id in state.pinned) {
      if (state.archived[id]) {
        delete state.pinned[id]
        changed = true
      }
    }
    if (changed) savePinned()
  }
  /** @param {WorkspaceBaselineValue} [b] */
  function applyWorkspaceBaseline(b) {
    // 基线缺失（null / undefined）是契约违反，不是「没有工作区」：保留现有列表与
    // 归档集，只标记基线已到，避免一次坏帧把工作区清空（#37-5）。items 为空数组
    // 是合法状态（用户删光了），照常应用。
    if (b == null) { state.wsReady = true; return }
    // 非数组 items / archivedSessionIds 同样按坏帧处理：不覆盖当前状态。
    if (!Array.isArray(b.items)) { state.wsReady = true; return }
    if (b.archivedSessionIds !== undefined && !Array.isArray(b.archivedSessionIds)) {
      state.wsReady = true; return
    }
    state.workspaces = b.items
    state.archived = Object.create(null)
    var ids = b.archivedSessionIds || []
    for (var i = 0; i < ids.length; i++) state.archived[ids[i]] = true
    pruneArchivedPins()
    rebuildMemberOf()
    pruneCollapsedWorkspaces()
    state.wsReady = true
    maybeShowArchivedChat()
  }
  function rebuildMemberOf() {
    state.memberOf = Object.create(null)
    for (var wi = 0; wi < state.workspaces.length; wi++) {
      var ws = state.workspaces[wi]
      var ids = Array.isArray(ws.sessionIds) ? ws.sessionIds : []
      for (var si = 0; si < ids.length; si++) state.memberOf[ids[si]] = ws.workspaceId
    }
    // 本页刚建、服务端投影尚未包含的会话保留本地归属（#38-2）：出现在任一投影或
    // 归档集里就算服务端接手了，登记随之移除；removed 帧命中时另行移除。
    for (var sid in state.createdHere) {
      if (state.archived[sid] || state.memberOf[sid]) delete state.createdHere[sid]
      else state.memberOf[sid] = state.createdHere[sid]
    }
  }
  /** @param {WorkspaceFollowFrame} v */
  function onWorkspaceFrame(v) {
    if (!v || typeof v.type !== 'string') return
    if (v.type === 'baseline') {
      applyWorkspaceBaseline(v.value)
      // 首屏：会话已到、基线刚到，直接渲染（此时归档集合才完整），
      // 不再等 600ms 的去抖刷新，避免加载态多停一拍。直渲染与后台刷新
      // 共用焦点保护：重连重基线时正在输入不被打断。
      if (state.view === 'list' && state.sessions.length) {
        clearWsFallback()
        captureSearchFocus()
        renderList()
      }
      else scheduleRefresh(true)
      return
    }
    if (v.type === 'upsert') {
      var w = v.workspace
      // 缺 workspaceId 的工作区进不了 remove / order 的对账，推入即幽灵组（#37-6）。
      if (!w || typeof w.workspaceId !== 'string' || !w.workspaceId) return
      var at = -1
      for (var i = 0; i < state.workspaces.length; i++) if (state.workspaces[i].workspaceId === w.workspaceId) at = i
      if (at >= 0) {
        // 部分 upsert 可能不带 sessionIds；保留旧归属，坏值同样不覆盖。
        var old = state.workspaces[at]
        if (!Array.isArray(w.sessionIds)) {
          w = Object.assign({}, w, { sessionIds: Array.isArray(old.sessionIds) ? old.sessionIds : [] })
        }
        state.workspaces[at] = w
      } else {
        if (!Array.isArray(w.sessionIds)) w = Object.assign({}, w, { sessionIds: [] })
        state.workspaces.push(w)
      }
      rebuildMemberOf(); pruneCollapsedWorkspaces(); scheduleRefresh(true); return
    }
    if (v.type === 'remove') {
      // 缺 workspaceId / 空串 / 非字符串是坏帧，忽略而不是动整个列表。
      if (typeof v.workspaceId !== 'string' || !v.workspaceId) return
      state.workspaces = state.workspaces.filter(function (x) { return x.workspaceId !== v.workspaceId })
      rebuildMemberOf(); pruneCollapsedWorkspaces(); scheduleRefresh(true); return
    }
    if (v.type === 'order') {
      // 畸形帧防御：缺 workspaceIds 时在 onmessage 回调里抛 TypeError（#37-3）。
      if (!Array.isArray(v.workspaceIds)) return
      var rank = Object.create(null)
      for (var oi = 0; oi < v.workspaceIds.length; oi++) rank[v.workspaceIds[oi]] = oi
      state.workspaces.sort(function (a, b) { return (rank[a.workspaceId] === undefined ? 999 : rank[a.workspaceId]) - (rank[b.workspaceId] === undefined ? 999 : rank[b.workspaceId]) })
      scheduleRefresh(true); return
    }
    if (v.type === 'archived') {
      // 非数组归档集是坏帧：保留当前归档集，不能把已归档会话放回列表。
      if (!Array.isArray(v.archivedSessionIds)) return
      state.archived = Object.create(null)
      var ids = v.archivedSessionIds
      for (var ai = 0; ai < ids.length; ai++) state.archived[ids[ai]] = true
      pruneArchivedPins()
      maybeShowArchivedChat()
      scheduleRefresh(true); return
    }
  }

  // ━━━━━━━━━━━━━━━━━━━━━━ 数据层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【全局状态与折叠置顶存档】
  // ── state ───────────────────────────────────────────────────
  /** @typedef {import('../types.d.ts').AppState} AppState */
  /** @type {AppState} */
  var state = {
    sessions: [],
    byId: Object.create(null),
    titles: Object.create(null),
    archived: Object.create(null), // sessionId -> true (workspace.list baseline)
    workspaces: [],               // workspace.list items (workspaceId/path/title/sessionIds)
    memberOf: Object.create(null), // sessionId -> workspaceId (official grouping key)
    createdHere: Object.create(null), // sessionId -> workspaceId：本页创建、服务端工作区投影尚未包含时的归属兜底（#38-2）
    collapsed: Object.create(null), // group key -> true (folded group)
    pinned: Object.create(null),  // sessionId -> true（本机置顶偏好，见 PIN_KEY）
    searchQuery: '',              // 列表搜索词（页面内临时态，不落盘）
    drafts: Object.create(null),  // sessionId -> composer text; survives a reconnect
    commands: Object.create(null),  // sessionId -> commands/list 清单（进会话拉一次） rebuild
    view: 'list',
    wsReady: false, // workspace/follow baseline applied (archived ids known)
    font: { px: 14, family: 'sans' }, // 正文字号（整数 px）+ 字体族（本机偏好，见 FONT_KEY）
    modelCatalog: null,
    reading: Object.create(null), // sessionId -> SessionReadState（宿主未读/已读记录）
    localUnread: Object.create(null), // 0.2.2 兜底：页面内记下的「运行结束未看」
    attachments: Object.create(null),
    uploads: Object.create(null), // sessionId -> { name }：上传中的占位 chip（成功/失败即清）
  }

  // 会话阅读状态：宿主 sessionStatus/follow 的 baseline/changed 是唯一真值，决定行首
  // 绿灯（运行结束未查看）。0.2.2 没有这个流，读取失败后退回页面内记忆（只覆盖页面
  // 开着时看到的运行结束）。
  /** @param {string} id @returns {number} */
  function completedTurnOf(id) {
    var rec = state.reading[id]
    return rec && typeof rec.completedTurn === 'number' ? rec.completedTurn : 0
  }
  /** @param {string} id @returns {boolean} */
  function isUnread(id) {
    if (!readingSupported) return !!state.localUnread[id]
    var rec = state.reading[id]
    return !!(rec && (rec.manualUnread || rec.completedTurn > rec.readTurn))
  }
  /** 列表行首圆点就地刷新，避免整页重建丢滚动位置与焦点。 */
  function refreshUnreadDots() {
    var rows = document.querySelectorAll('.srow[data-sid]')
    for (var i = 0; i < rows.length; i++) {
      /** @type {any} */
      var row = rows[i]
      var dot = row.querySelector('.dot')
      if (!dot) continue
      var unread = isUnread(/** @type {string} */ (row.getAttribute('data-sid') || ''))
      if (unread) dot.classList.add('unread')
      else dot.classList.remove('unread')
      if (typeof row.__ariaBase === 'string') {
        row.setAttribute('aria-label', row.__ariaBase + (unread ? ' ' + T.unreadA11y : ''))
      }
    }
  }
  /** 向宿主要求把会话标为已读；0.2.2 只清本页兜底标记。 @param {string} id */
  function markRead(id) {
    if (!readingSupported) { delete state.localUnread[id]; return }
    if (!isUnread(id) || ackInFlight[id]) return
    ackInFlight[id] = true
    Rpc.rpc('sessionStatus/mark', { sessionId: id, action: { type: 'read', throughTurn: completedTurnOf(id) } })
      .then(function () { delete ackInFlight[id] }, function (e) {
        delete ackInFlight[id]
        console.warn('[reading]', e)
      })
  }
  /** 页面可见且窗口聚焦时才自动标读（对齐宿主官方客户端口径）。 */
  function canAutoRead() {
    return document.visibilityState === 'visible' && document.hasFocus()
  }
  /** 可见且聚焦恢复后，补发排队中或会话内等待的自动标读。 */
  function flushPendingRead() {
    if (!canAutoRead()) return
    for (var qid in ackQueue) {
      if (!state.reading[qid]) continue
      delete ackQueue[qid]
      markRead(qid)
    }
    if (state.view === 'chat' && chat && chat.id && !state.archived[chat.id]) markRead(chat.id)
  }
  /** 用户点进会话：立刻标读；阅读基线未到或页面不可见时先排队，条件满足后补发。 @param {string} id */
  function readOnEnter(id) {
    if (state.archived[id]) return
    if (!readingSupported) { delete state.localUnread[id]; return }
    if (!state.reading[id] || !canAutoRead()) { ackQueue[id] = true; return }
    delete ackQueue[id]
    markRead(id)
  }
  /** 0.2.2 兜底：页面开着时看到一次运行结束（且不在看该会话）就记未读。 @param {string} id */
  function markLocalUnread(id) {
    if (readingSupported || !id || state.localUnread[id]) return
    if (chat && chat.id === id && state.view === 'chat') return
    state.localUnread[id] = true
    if (state.view === 'list') refreshUnreadDots()
  }
  /** @param {any} raw @returns {import('../types.d.ts').SessionReadState | null} */
  function normalizeReadingState(raw) {
    if (!raw || typeof raw !== 'object') return null
    if (typeof raw.sessionId !== 'string' || !raw.sessionId) return null
    if (typeof raw.completedTurn !== 'number' || !isFinite(raw.completedTurn) || raw.completedTurn < 0) return null
    if (typeof raw.readTurn !== 'number' || !isFinite(raw.readTurn) || raw.readTurn < 0) return null
    if (typeof raw.manualUnread !== 'boolean') return null
    if (raw.failed !== undefined && typeof raw.failed !== 'boolean') return null
    return {
      sessionId: raw.sessionId,
      completedTurn: raw.completedTurn,
      failed: raw.failed === true,
      readTurn: raw.readTurn,
      manualUnread: raw.manualUnread,
    }
  }
  /** sessionStatus/follow 帧：baseline 整体替换记录，changed 更新单条。 @param {SessionReadFrame} v */
  function onReadingFrame(v) {
    if (!v || typeof v.type !== 'string') return
    if (v.type === 'baseline') {
      if (!Array.isArray(v.items)) return // 坏帧不覆盖现有记录
      state.reading = Object.create(null)
      var items = v.items
      for (var i = 0; i < items.length; i++) {
        var it = normalizeReadingState(items[i])
        if (it) state.reading[it.sessionId] = it
      }
      // 进入会话时基线还没到的，现在补标；页面不可见/未聚焦时留在队列等恢复。
      for (var qid in ackQueue) {
        if (!state.reading[qid]) { delete ackQueue[qid]; continue }
        if (!canAutoRead()) continue
        delete ackQueue[qid]
        markRead(qid)
      }
      if (state.view === 'list') refreshUnreadDots()
      return
    }
    if (v.type === 'changed') {
      var rec = normalizeReadingState(v.state)
      if (!rec) return
      state.reading[rec.sessionId] = rec
      // 正在看这条会话且页面可见聚焦：立刻标读；隐藏时留到恢复后补标。
      if (chat && chat.id === rec.sessionId && state.view === 'chat' && canAutoRead()) {
        delete ackQueue[rec.sessionId]
        markRead(rec.sessionId)
      }
      if (state.view === 'list') refreshUnreadDots()
    }
  }
  document.addEventListener('visibilitychange', flushPendingRead)
  window.addEventListener('focus', flushPendingRead)

  /** @param {any} s @returns {string} */
  function sessionTitle(s) {
    var t = state.titles[s.sessionId]
    if (t == null) t = s.projections && s.projections.values && s.projections.values.title
    return t || T.untitled
  }

  // 【时间格式化纯函数】
  // ── 时间格式化（纯函数）─────────────────────────────────
  // 四个函数只读 T 与 zh，不碰 DOM 也不碰可变状态；依赖 chat 与 DOM 的
  // anchorTime 留在下面「in-chat time anchors」分节里，只通过 Time.<名字>() 取格式。
  var Time = (function () {
    /** @param {number} ts @returns {string} */
    function relTime(ts) {
      if (typeof ts !== 'number' || !isFinite(ts)) return ''
      var diff = Date.now() - ts
      var m = Math.floor(diff / 60000)
      if (m < 1) return T.justNow
      if (m < 60) return m + T.minutesAgo
      var h = Math.floor(m / 60)
      if (h < 24) return h + T.hoursAgo
      return Math.floor(h / 24) + T.daysAgo
    }

    function localDay(/** @type {number} */ ts) {
      var d = new Date(ts)
      return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()
    }
    function fmtDay(/** @type {number} */ ts) {
      var now = new Date()
      var d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      if (ts >= d0) return T.today
      if (ts >= d0 - 86400000) return T.yesterday
      var d = new Date(ts)
      var md = zh ? (d.getMonth() + 1) + '月' + d.getDate() + '日'
                  : (d.getMonth() + 1) + '/' + d.getDate()
      return d.getFullYear() !== now.getFullYear()
        ? (zh ? d.getFullYear() + '年' + md : d.getFullYear() + ' ' + md) : md
    }
    function fmtHM(/** @type {number} */ ts) {
      var d = new Date(ts)
      var h = d.getHours(), m = d.getMinutes()
      return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m
    }
    return {
      relTime: relTime,
      localDay: localDay,
      fmtDay: fmtDay,
      fmtHM: fmtHM,
    }
  })()

  // Message anchor: advance the cursor and drop a centered separator when
  // the calendar day flips or the gap since the previous anchor exceeds
  // 30 minutes. A null time never anchors (e.g. session head rows), so the
  // feature degrades silently on events without a timestamp.
  function anchorTime(/** @type {number|null} */ t) {
    if (!chat || t == null) return
    var prev = chat.lastAnchor
    chat.lastAnchor = t
    if (prev == null) return
    if (Time.localDay(prev) !== Time.localDay(t)) {
      logAppend(el('div', 'tsep', Time.fmtDay(t)))
    } else if (t - prev > 1800000) {
      // Same-day gap: label with the clock time so consecutive rows never
      // repeat the same day word ("昨天 ×3" would read as a glitch).
      logAppend(el('div', 'tsep', Time.fmtHM(t)))
    }
  }

  /** @param {string} [p] @returns {string} */
  function baseName(p) {
    if (!p) return T.wsDefaultName
    var parts = String(p).replace(/\/+$/, '').split('/')
    return parts[parts.length - 1] || p
  }

  // Group fold state persists across reloads (localStorage, keyed by cwd).
  var COLLAPSE_KEY = 'dsh-web-mobile-pmsfh:collapsed'
  function loadCollapsed() {
    try {
      var raw = localStorage.getItem(COLLAPSE_KEY)
      var arr = raw ? JSON.parse(raw) : []
      if (!Array.isArray(arr)) return
      for (var i = 0; i < arr.length; i++) state.collapsed[arr[i]] = true
    } catch (e) {}
  }
  function saveCollapsed() {
    try {
      var keys = []
      for (var k in state.collapsed) if (state.collapsed[k]) keys.push(k)
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify(keys))
    } catch (e) {}
  }
  // 工作区删除/基线更新后清掉已不存在的工作区折叠键；ungrouped 是特殊桶，
  // 不随工作区列表变化。
  function pruneCollapsedWorkspaces() {
    var allowed = Object.create(null)
    for (var i = 0; i < state.workspaces.length; i++) allowed[state.workspaces[i].workspaceId] = true
    allowed.ungrouped = true
    var changed = false
    for (var k in state.collapsed) {
      if (!allowed[k]) { delete state.collapsed[k]; changed = true }
    }
    if (changed) saveCollapsed()
  }
  loadCollapsed()

  // 置顶偏好同样只存本机：服务端没有置顶位，跨设备同步不做（与折叠一致）。
  // 存 id 数组；加载时逐个过滤空值，坏数据整体忽略（宁可不置顶，不抛错）。
  var PIN_KEY = 'dsh-web-mobile-pmsfh:pinned'
  function loadPinned() {
    try {
      var raw = localStorage.getItem(PIN_KEY)
      var arr = raw ? JSON.parse(raw) : []
      if (!Array.isArray(arr)) return
      for (var i = 0; i < arr.length; i++) if (arr[i]) state.pinned[String(arr[i])] = true
    } catch (e) {}
  }
  function savePinned() {
    try {
      var keys = []
      for (var k in state.pinned) if (state.pinned[k]) keys.push(k)
      localStorage.setItem(PIN_KEY, JSON.stringify(keys))
    } catch (e) {}
  }
  loadPinned()

  // 【字号字体本机偏好】
  // ── font prefs（设置面板「字号与字体」）──────────────────────
  // 纯本机偏好：移动页暂未接入宿主设置，落 localStorage。正文字号（整数
  // px）除以基准换算成 CSS 变量 --font-scale，全部阅读内容按同一倍率等比
  // 缩放；字体族换 --font-family。app.css 里只有阅读内容引用这两个变量，
  // 页头、面板等固定区保持裸 px 与系统字体。字体栈与基准字号只在 app.css
  // 写一次（--font-<id> 与 --font-base）：这里只存 px 与字体 id，按 var()
  // 引用、从 CSS 读回基准，不存第二份（读不到时的兜底 15 与样式表同值，
  // 测试对账）。读档校验：px 必须是 10–22 的整数、字体只认三个枚举；
  // 旧五档倍率存档按迁移表换成整数 px，字号无效回默认 14、字体无效回 sans。
  var FONT_KEY = 'dsh-web-mobile-pmsfh:font'
  /** 正文字号范围：与官方网页端一致（dsh-client-ui-theme 的 text 规格），整数 px 步进 */
  var FONT_MIN_PX = 10
  var FONT_MAX_PX = 22
  var FONT_DEFAULT_PX = 14
  /** 旧版五档倍率 → 整数 px 的迁移表（倍率 × 15px 基准就近取整）；存档带 px 字段即新格式
   * @type {Record<string, number>} */
  var FONT_LEGACY_SCALES = { 0.875: 13, 1: 15, 1.125: 17, 1.25: 19, 1.375: 21 }
  /** 字体 id，同时是 app.css 里 --font-<id> 的后缀 */
  var FONT_FAMILIES = ['sans', 'serif', 'mono']
  /** @returns {number} 正文基准 px，读 app.css 的 --font-base；样式表未就绪或值不是 px 时回 15 */
  function fontBasePx() {
    return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--font-base')) || 15
  }
  var FONT_BASE_PX = fontBasePx()
  /** @returns {{ px: number, family: string }} */
  function fontDefaults() { return { px: FONT_DEFAULT_PX, family: 'sans' } }
  function loadFontPrefs() {
    var out = fontDefaults()
    try {
      var raw = localStorage.getItem(FONT_KEY)
      if (!raw) return out
      var v = JSON.parse(raw)
      if (!v || typeof v !== 'object') return out
      var legacy = false
      if (typeof v.px === 'number' && v.px === Math.round(v.px) && v.px >= FONT_MIN_PX && v.px <= FONT_MAX_PX) {
        out.px = v.px
      } else if (typeof v.scale === 'number' && FONT_LEGACY_SCALES[String(v.scale)] !== undefined) {
        // 旧五档倍率存档：按迁移表换算成整数 px（旧 scale=1 迁到 15px 而非新默认 14）
        legacy = true
        out.px = FONT_LEGACY_SCALES[String(v.scale)]
      } else if (v.px !== undefined || v.scale !== undefined) {
        // 字号字段存在但无效（越界 / 非整数 / 不认识的档位）：回默认 14，存档重写
        legacy = true
      }
      for (var j = 0; j < FONT_FAMILIES.length; j++) if (FONT_FAMILIES[j] === v.family) out.family = v.family
      if (legacy) localStorage.setItem(FONT_KEY, JSON.stringify(out))
    } catch (e) {}
    return out
  }
  function saveFontPrefs() {
    try { localStorage.setItem(FONT_KEY, JSON.stringify(state.font)) } catch (e) {}
  }
  // 只改 CSS 变量，不动 DOM：所有缩放区选择器都是 calc(Npx * var(--font-scale))。
  // 换算基准保持 15px：--font-scale = px / 15，其余阅读内容按比例同步缩放。
  // 字体只写 var(--font-<id>) 引用，字体栈本身不离开 app.css。
  function applyFontPrefs() {
    var rootStyle = document.documentElement.style
    rootStyle.setProperty('--font-scale', String(state.font.px / FONT_BASE_PX))
    rootStyle.setProperty('--font-family', 'var(--font-' + state.font.family + ')')
  }
  // 词条用点访问而不过 T[key]：test/i18n-keys 靠静态用点对账两套词典。
  /** @param {string} id */
  function fontFamilyLabel(id) {
    return id === 'serif' ? T.fontSerif : id === 'mono' ? T.fontMono : T.fontSans
  }
  // 「16px」；字体非系统时追加「· 衬线」
  function fontPrefLabel() {
    var label = state.font.px + 'px'
    if (state.font.family !== 'sans') label += ' · ' + fontFamilyLabel(state.font.family)
    return label
  }
  function fontIsCustom() {
    return state.font.px !== FONT_DEFAULT_PX || state.font.family !== 'sans'
  }
  state.font = loadFontPrefs()
  applyFontPrefs()

  // ━━━━━━━━━━━━━━━━━━━━━━ 视图层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【页头与连接指示】
  // ── shared header ───────────────────────────────────────────
  /** @param {string} title @param {any} [opts] @returns {any} */
  function renderHead(title, opts) {
    opts = opts || {}
    var hd = el('div', 'hd')
    hd.setAttribute('role', 'banner')
    if (opts.back) {
      var back = el('button', 'back', '‹')
      back.setAttribute('aria-label', T.back)
      back.addEventListener('click', function () { backToList() })
      hd.appendChild(back)
    }
    // 标题块：会话页在标题下方多一行模型入口（opts.model = 会话 id），列表页只有
    // 标题。模型入口原先在输入区独占一行，320 宽弹出键盘后聊天区被压到约三分之一。
    var titleBox = el('div', 'hd-title')
    titleBox.appendChild(el('h1', null, title))
    if (opts.model) {
      var modelBtn = el('button', 'hd-model', T.modelPick)
      modelBtn.setAttribute('type', 'button')
      modelBtn.addEventListener('click', function () { openModelSheet(opts.model) })
      titleBox.appendChild(modelBtn)
    }
    hd.appendChild(titleBox)
    connEl = el('span', 'conn')
    connEl.setAttribute('role', 'status')
    setConn(connState)
    hd.appendChild(connEl)
    var pend = el('button', 'pending')
    var pendN = pendingItems().length
    pend.hidden = pendN === 0
    var pendLabel = T.pending + (pendN ? ' ' + pendN : '')
    pend.textContent = pendLabel
    pend.setAttribute('aria-label', pendLabel)
    pend.addEventListener('click', openPendingSheet)
    hd.appendChild(pend)
    if (opts.refresh) {
      var rf = el('button', null)
      rf.appendChild(Icons.refreshIcon())
      rf.setAttribute('aria-label', T.refresh)
      rf.addEventListener('click', loadList)
      hd.appendChild(rf)
    }
    if (opts.add) {
      var add = el('button', null)
      add.appendChild(Icons.plusIcon())
      add.setAttribute('aria-label', T.newSession)
      add.addEventListener('click', createSession)
      hd.appendChild(add)
    }
    if (opts.menu) {
      var mn = el('button', null, '⋯')
      mn.setAttribute('aria-label', menuLabel())
      mn.addEventListener('click', openSettingsSheet)
      hd.appendChild(mn)
    }
    paintPendingBadge()
    return hd
  }

  // ━━━━━━━━━━━━━━━━━━━━━━ 交互层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【登录门认证与登出跳转】
  // ── auth：登录门会话辅助 ────────────────────────────────────
  // 移动页在登录门之后：未登录时导航会被 302 到登录页，但页面内的 fetch/WS
  // 只会收到 401。门禁插件没有统一的登录/登出契约，宿主按包名识别后把 id
  // 写在 <html data-gate="…"> 上（lib/gates.js）；这里按表走各家的登出与
  // 登录页。未识别（含反向代理类门禁）或不在表里的门禁：隐藏退出登录，
  // 过期时重载当前地址，由门禁自己 302 到登录页。
  var Gates = (function () {
    /** @typedef {{ logout: string, after: string | null, login: (next: string) => string | null, status?: string }} GateAdapter */
    // dsh-auth-gateway 按部署子路径拼登录/登出地址（根路径部署为 ""）；其余门禁
    // 的固定路径在根路径下，不用这个前缀。
    var gwBase = ''
    try { gwBase = typeof window.__dshAuthGatewayBasePath__ === 'string' ? window.__dshAuthGatewayBasePath__ : '' } catch (e) {}
    /** @type {Record<string, GateAdapter>} */
    var TABLE = {
      // logout：确认后 POST 的地址；after：登出完成后的整页落点（null 表示重载
      // 当前地址）；login：会话过期后去的登录页（null 表示重载当前地址，由门禁
      // 在导航上渲染登录页）；status：只有提供同形响应的门禁才配轮询。
      'auth-gate': {
        logout: '/auth/logout?next=' + encodeURIComponent('/dsh-web-mobile-pmsfh/'),
        after: '/dsh-web-mobile-pmsfh/',
        login: function (next) { return '/auth/login?next=' + encodeURIComponent(next) },
        status: '/auth/status',
      },
      'dsh-login': { logout: '/api/auth/logout', after: '/login', login: function () { return '/login' } },
      'web-startup-auth': { logout: '/api/auth/logout', after: '/login', login: function () { return '/login' } },
      'dsh-remote': { logout: '/auth/logout', after: '/', login: function () { return '/' } },
      'auth-gateway': {
        logout: gwBase + '/login/logout',
        after: gwBase + '/login',
        login: function () { return gwBase + '/login' },
      },
      frontgate: {
        logout: '/__gate/logout',
        after: '/__gate/login',
        login: function (next) { return '/__gate/login?next=' + encodeURIComponent(next) },
      },
      'webui-auth': {
        logout: '/dsh-webui-auth/logout',
        after: '/dsh-webui-auth/login',
        login: function (next) { return '/dsh-webui-auth/login?next=' + encodeURIComponent(next) },
      },
    }
    var id = ''
    try { id = String(document.documentElement.getAttribute('data-gate') || '') } catch (e) {}
    return { id: id, adapter: Object.prototype.hasOwnProperty.call(TABLE, id) ? TABLE[id] : null }
  })()
  var authRedirecting = false
  var lastAuthCheck = 0
  function gotoLogin() {
    if (authRedirecting) return
    authRedirecting = true
    // hash 里的会话深链也要带回登录门，登录后回到原会话而不是列表。
    var next = (location.pathname || '/dsh-web-mobile-pmsfh/') + (location.hash || '')
    var a = Gates.adapter
    var url = a ? a.login(next) : null
    if (url) location.href = url
    else location.reload()
  }
  function logoutGate() {
    var a = Gates.adapter
    if (!a) return
    var after = a.after
    // 退出期间关掉 401 抢跳：登出清掉 cookie 后，仍在路上的请求会回 401，
    // 它们走的 gotoLogin 会和这里的 location.replace 抢导航（落到带 next
    // 的登录页，每次不一致）。退出落点只由本函数决定。
    authRedirecting = true
    fetch(a.logout, { method: 'POST', credentials: 'same-origin', redirect: 'manual' })
      .catch(function () {})
      .then(function () {
        if (after) location.replace(after)
        else location.reload()
      })
  }
  function checkAuth() {
    var a = Gates.adapter
    if (!a || !a.status) return
    if (Date.now() - lastAuthCheck < 10000) return
    lastAuthCheck = Date.now()
    fetch(a.status, { headers: { accept: 'application/json' }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (v) { if (v && v.authenticated === false) gotoLogin() })
      .catch(function () {})
  }
  // ━━━━━━━━━━━━━━━━━━━━━━ 视图层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【设置面板与字号语言页】
  // S2: 会话页的面板里有会话操作（归档当前会话），读屏名与标题跟随入口叫
  // 「更多」；列表页同一面板只有设置项，保持「设置」。判据用 state.view——
  // 聊天首帧快照到达前 chat 还没建好，跟着 currentChatId 会把读屏名播成
  // 「设置」；二级页返回键也用它跟随。
  function menuLabel() {
    return state.view === 'chat' ? T.more : T.settings
  }
  // 设置面板：标题 + 「字号与字体」（二级页入口，右侧显示当前字号）+ 「退出登录」。
  function openSettingsSheet() {
    openSheet(function (/** @type {any} */ sheet) { renderSettingsSheet(sheet) }, menuLabel())
  }
  /** @param {any} sheet */
  function renderSettingsSheet(sheet) {
    sheet.textContent = ''
    sheet.__sheetBack = null
    retargetSheet(sheet, menuLabel())
    sheet.appendChild(el('div', 'sheet-title', menuLabel()))
    var font = el('button', 'sheet-item si-row')
    font.setAttribute('type', 'button')
    font.appendChild(el('span', 'si-label', T.fontSetting))
    font.appendChild(el('span', 'si-value' + (fontIsCustom() ? ' is-custom' : ''), fontPrefLabel()))
    var chev = el('span', 'si-chev', '›')
    chev.setAttribute('aria-hidden', 'true')
    font.appendChild(chev)
    font.addEventListener('click', function () { renderFontSheet(sheet) })
    sheet.appendChild(font)
    // 语言：一级入口行 + 二级单选页（与字号与字体同款）；点选后落 localStorage
    // 并重载页面，让启动判定按新语言走一遍（词条表是启动时定死的，原地换不安全）。
    var lang = el('button', 'sheet-item si-row')
    lang.setAttribute('type', 'button')
    lang.appendChild(el('span', 'si-label', T.langSetting))
    lang.appendChild(el('span', 'si-value', zh ? '中文' : 'English'))
    var langChev = el('span', 'si-chev', '›')
    langChev.setAttribute('aria-hidden', 'true')
    lang.appendChild(langChev)
    lang.addEventListener('click', function () { renderLangSheet(sheet) })
    sheet.appendChild(lang)
    // S2: 会话页的 ⋯ 菜单给当前会话可见的会话操作——置顶与归档原本都只活在
    // 列表长按里，触屏用户没有发现路径；列表页没有「当前会话」，这两行不
    // 出现。放在退出登录之前，字号与语言的行序保持不变。
    var cur = currentChatId()
    if (cur) {
      var pin = iconItem('sheet-item', Icons.pinIcon(), state.pinned[cur] ? T.unpin : T.pin)
      pin.addEventListener('click', function () {
        closeSheet()
        togglePinSession(cur)
      })
      sheet.appendChild(pin)
      var ar = iconItem('sheet-item', Icons.archiveIcon(), T.archive)
      ar.addEventListener('click', function () {
        closeSheet()
        archiveSession(cur)
      })
      sheet.appendChild(ar)
    }
    // 只有识别到的门禁才给退出入口：未识别（含反向代理类门禁）时不能假设
    // 谁的登出接口，宁可隐藏也不放一个点了没反应的按钮。
    if (Gates.adapter) {
      var out = el('button', 'sheet-item danger', T.logout)
      out.addEventListener('click', function () {
        // 登出丢掉的是整个会话上下文，误触不可逆：先过确认弹层（复用确认框管线，
        // 与删除工作区同款），取消则留在设置面板。确认后再提交。
        confirmDialog(T.logoutTitle, T.logoutDesc, T.logout, function () {
          // 不能用原生 form POST：本页带 Referrer-Policy: no-referrer，Chrome 对这种页面
          // 的表单提交会发 Origin: null，DSH 0.3 的来源检查把它当跨站请求直接 403，退出
          // 就静默失效（0.2.2 由门禁外层处理，没有这层检查）。同源 fetch 照带 cookie，
          // 登出后整页导航回登录页。
          logoutGate()
        })
      })
      sheet.appendChild(out)
    }
  }
  // 原地切换子页（设置 ⇄ 字号与字体）：对话框的可访问名称挂在 .sheet 壳上，
  // 跟着内容换；焦点挪回壳上，读屏会重新播报面板名。
  /** @param {any} sheet @param {string} label */
  function retargetSheet(sheet, label) {
    var box = sheet.parentNode
    if (!box) return
    box.setAttribute('aria-label', label)
    try { box.focus({ preventScroll: true }) } catch (/** @type {any} */ e) { box.focus() }
  }
  // 字号与字体：设置面板的二级页，复用同一面板壳原地重渲染（模型面板同款）。
  // 点按即生效并落盘，面板不关，方便对着预览逐步试；面板自身字号与字体固定。
  /** @param {any} sheet */
  function renderFontSheet(sheet) {
    sheet.textContent = ''
    sheet.scrollTop = 0
    // 登记给面板壳：Esc 先退回设置页（openSheet 的 onEscape），再按一次才关。
    sheet.__sheetBack = function () { renderSettingsSheet(sheet) }
    retargetSheet(sheet, T.fontSetting)

    var nav = el('div', 'sheet-nav')
    var back = el('button', 'sheet-back', '‹ ' + menuLabel())
    back.setAttribute('type', 'button')
    // S16: 字形 ‹ 是装饰前缀，aria-label 让读屏只播报面板名。
    back.setAttribute('aria-label', menuLabel())
    back.addEventListener('click', function () { renderSettingsSheet(sheet) })
    nav.appendChild(back)
    nav.appendChild(el('div', 'sheet-nav-title', T.fontSetting))
    sheet.appendChild(nav)

    // 预览：标题栏与按钮固定，正文随字号（纯装饰，读屏跳过）
    var pv = el('div', 'fs-preview')
    pv.setAttribute('aria-hidden', 'true')
    var pvHd = el('div', 'fs-pv-hd')
    pvHd.appendChild(el('span', 'fs-pv-title', T.title))
    pvHd.appendChild(el('span', 'fs-pv-menu', '⋯'))
    pv.appendChild(pvHd)
    pv.appendChild(el('div', 'fs-pv-body', T.fontPreview))
    var pvFt = el('div', 'fs-pv-ft')
    pvFt.appendChild(el('span', 'fs-pv-btn', T.send))
    pv.appendChild(pvFt)
    sheet.appendChild(pv)

    var meta = el('div', 'fs-meta')
    meta.appendChild(document.createTextNode(T.fontMetaBody + ' '))
    meta.appendChild(el('b', null, ''))
    sheet.appendChild(meta)

    sheet.appendChild(el('div', 'sheet-sec', T.fontSize))
    // 与官方网页端一致的 -/+ 步进：点按步长 1px，到界禁用；触控目标 44×44。
    var step = el('div', 'fs-step')
    step.setAttribute('role', 'group')
    step.setAttribute('aria-label', T.fontSize)
    var minus = el('button', 'fs-step-btn', '−')
    minus.setAttribute('type', 'button')
    minus.setAttribute('aria-label', T.fontSmaller)
    minus.setAttribute('data-step', '-1')
    minus.addEventListener('click', function () { stepFont(-1, sheet) })
    // 读数不另加 aria-live：每次步进后保存状态行（role=status）都会播报
    // 「已保存 · Npx」，读数再播一次就成了双报。
    var pxRead = el('span', 'fs-px', state.font.px + 'px')
    var plus = el('button', 'fs-step-btn', '+')
    plus.setAttribute('type', 'button')
    plus.setAttribute('aria-label', T.fontLarger)
    plus.setAttribute('data-step', '1')
    plus.addEventListener('click', function () { stepFont(1, sheet) })
    step.appendChild(minus)
    step.appendChild(pxRead)
    step.appendChild(plus)
    sheet.appendChild(step)

    sheet.appendChild(el('div', 'sheet-sec', T.fontFamily))
    var chips = el('div', 'effort-row')
    chips.setAttribute('role', 'radiogroup')
    chips.setAttribute('aria-label', T.fontFamily)
    for (var j = 0; j < FONT_FAMILIES.length; j++) {
      (function (id) {
        var b = el('button', 'effort-chip fs-chip')
        b.setAttribute('type', 'button')
        b.setAttribute('role', 'radio')
        b.setAttribute('data-family', id)
        var aa = el('span', 'fs-chip-aa', 'Aa')
        aa.setAttribute('aria-hidden', 'true')
        b.appendChild(aa)
        b.appendChild(el('span', 'fs-chip-name', fontFamilyLabel(id)))
        b.addEventListener('click', function () { setFontFamily(id, sheet) })
        chips.appendChild(b)
      })(FONT_FAMILIES[j])
    }
    sheet.appendChild(chips)
    wireRadioGroup(chips)

    var foot = el('div', 'fs-foot')
    var status = el('span', 'fs-status')
    status.setAttribute('role', 'status')
    var reset = el('button', 'fs-reset', T.fontReset)
    reset.setAttribute('type', 'button')
    reset.addEventListener('click', function () { resetFontPrefs(sheet) })
    foot.appendChild(status)
    foot.appendChild(reset)
    sheet.appendChild(foot)
    syncFontSheet(sheet, false)
  }
  // radiogroup 的方向键：左右上下循环切，焦点跟随并选中（radio 的自动激活
  // 语义），走的是各选项自己的 click 入口，与手指点选同一条路径。
  /** @param {any} group */
  function wireRadioGroup(group) {
    group.addEventListener('keydown', function (/** @type {any} */ ev) {
      var items = group.querySelectorAll('[role="radio"]')
      var from = -1
      for (var i = 0; i < items.length; i++) if (items[i] === ev.target.closest('[role="radio"]')) from = i
      if (from < 0) return
      var to = -1
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') to = (from + 1) % items.length
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') to = (from - 1 + items.length) % items.length
      if (to < 0) return
      ev.preventDefault()
      items[to].focus()
      items[to].click()
    })
  }
  // 读数、两端禁用态、字体选中态与保存状态随当前偏好同步（步进 / 换字体 /
  // 恢复默认后调用）。字体组用 roving tabindex：只有选中项占一个 Tab 位，
  // 其余靠方向键到达；步进按钮是两个普通 Tab 位。
  // saved：本次是否真的写入了存档；刚打开面板时为 false，状态行留空。
  /** @param {any} sheet @param {boolean} saved */
  function syncFontSheet(sheet, saved) {
    if (!sheet.isConnected) return
    var pxRead = sheet.querySelector('.fs-px')
    if (pxRead) {
      pxRead.textContent = state.font.px + 'px'
    }
    var minus = sheet.querySelector('.fs-step-btn[data-step="-1"]')
    if (minus) minus.disabled = state.font.px <= FONT_MIN_PX
    var plus = sheet.querySelector('.fs-step-btn[data-step="1"]')
    if (plus) plus.disabled = state.font.px >= FONT_MAX_PX
    var chips = sheet.querySelectorAll('.fs-chip')
    for (var j = 0; j < chips.length; j++) {
      var on2 = chips[j].getAttribute('data-family') === state.font.family
      chips[j].classList.toggle('on', on2)
      chips[j].setAttribute('aria-checked', on2 ? 'true' : 'false')
      chips[j].tabIndex = on2 ? 0 : -1
    }
    var px = sheet.querySelector('.fs-meta b')
    if (px) px.textContent = state.font.px + 'px'
    var st = sheet.querySelector('.fs-status')
    if (st) st.textContent = saved ? T.fontSaved + ' · ' + fontPrefLabel() : ''
  }
  /** @param {number} dir @param {any} sheet */
  function stepFont(dir, sheet) {
    var next = Math.min(FONT_MAX_PX, Math.max(FONT_MIN_PX, state.font.px + dir))
    if (next === state.font.px) return // 到界：按钮已禁用，这里兜底不重写存档
    state.font.px = next
    commitFontPrefs(sheet)
  }
  /** @param {string} id @param {any} sheet */
  function setFontFamily(id, sheet) {
    if (state.font.family === id) return
    state.font.family = id
    commitFontPrefs(sheet)
  }
  /** @param {any} sheet */
  function resetFontPrefs(sheet) {
    state.font = fontDefaults()
    commitFontPrefs(sheet)
  }
  // 改动生效（CSS 变量）+ 落盘 + 刷新面板选中态，三处写入口共用。
  /** @param {any} sheet */
  function commitFontPrefs(sheet) {
    applyFontPrefs()
    saveFontPrefs()
    syncFontSheet(sheet, true)
    // #47-3: 在底部看最新时切档，内容高度变化会把视口抬离底部（长会话
    // 实测 177px）。stick 是明确的粘底意图，调字号后重新钉住；不在
    // 底部（正在翻历史）时不强行拉回。
    if (chat && state.view === 'chat' && chat.stick) scrollBottom(chat.box)
  }

  // 语言：设置面板的二级页（复用字号页的面板壳与 radiogroup 机制）。语言名用
  // 各自的语言书写（中文 / English），不随当前界面语言翻译——这是语言选择器
  // 的通行惯例，切到不认识的文字反而找不到回程。点选即落盘并重载页面；重载由
  // 调用方（浏览器）完成，这里不原地换词条表。
  /** @param {any} sheet */
  function renderLangSheet(sheet) {
    sheet.textContent = ''
    sheet.scrollTop = 0
    // 登记给面板壳：Esc 先退回设置页，再按一次才关。
    sheet.__sheetBack = function () { renderSettingsSheet(sheet) }
    retargetSheet(sheet, T.langSetting)

    var nav = el('div', 'sheet-nav')
    var back = el('button', 'sheet-back', '‹ ' + menuLabel())
    back.setAttribute('type', 'button')
    // S16: 字形 ‹ 是装饰前缀，aria-label 让读屏只播报面板名。
    back.setAttribute('aria-label', menuLabel())
    back.addEventListener('click', function () { renderSettingsSheet(sheet) })
    nav.appendChild(back)
    nav.appendChild(el('div', 'sheet-nav-title', T.langSetting))
    sheet.appendChild(nav)

    sheet.appendChild(el('div', 'sheet-note', T.langHint))

    var opts = el('div', null)
    opts.setAttribute('role', 'radiogroup')
    opts.setAttribute('aria-label', T.langSetting)
    var LANGS = [
      { id: 'zh', name: '中文' },
      { id: 'en', name: 'English' },
    ]
    for (var i = 0; i < LANGS.length; i++) {
      (function (l) {
        var b = el('button', 'lang-opt')
        b.setAttribute('type', 'button')
        b.setAttribute('role', 'radio')
        b.setAttribute('data-lang', l.id)
        var dot = el('span', 'lang-opt-dot')
        dot.setAttribute('aria-hidden', 'true')
        b.appendChild(dot)
        b.appendChild(el('span', 'lang-opt-name', l.name))
        b.addEventListener('click', function () { setUiLang(l.id) })
        opts.appendChild(b)
      })(LANGS[i])
    }
    sheet.appendChild(opts)
    wireRadioGroup(opts)
    syncLangSheet(sheet)
  }
  // 选中态随生效语言同步（roving tabindex：只有选中项占一个 Tab 位）。没显式
  // 选过语言时也高亮浏览器语言对应的项——一级入口行的读数显示的就是生效值，
  // 两处口径一致；此时点它仍是 no-op，不会替用户落存档。
  /** @param {any} sheet */
  function syncLangSheet(sheet) {
    if (!sheet.isConnected) return
    var current = zh ? 'zh' : 'en'
    var opts = sheet.querySelectorAll('.lang-opt')
    for (var i = 0; i < opts.length; i++) {
      var on = opts[i].getAttribute('data-lang') === current
      opts[i].classList.toggle('on', on)
      opts[i].setAttribute('aria-checked', on ? 'true' : 'false')
      opts[i].tabIndex = on ? 0 : -1
    }
  }
  /** @param {string} id */
  function setUiLang(id) {
    if ((zh ? 'zh' : 'en') === id) return // 已是生效语言：不写存档、不重载
    try { localStorage.setItem(LANG_KEY, id) } catch (e) {}
    // The server reads this cookie for the next first frame; localStorage alone
    // is invisible until app.js runs.
    try { document.cookie = 'dsh-web-mobile-pmsfh-lang=' + id + '; Path=/; Max-Age=31536000; SameSite=Lax' } catch (e) {}
    location.reload()
  }

  // 【图标工厂】
  // Header icons are inline SVG, not text glyphs: the visible ink of '⟳' and
  // '＋' sits at font-dependent offsets inside their em boxes (Android vs iOS
  // vs desktop fonts all differ), which produced a 1–2px misalignment that
  // flex-centering could not fix. SVG geometry is identical on every font.
  // 收拢为 Icons 命名空间：14 个图标工厂与 SVG_NS / svgIcon / svgPath 三个底层
  // 助手只在这块内部互相引用，外部 16 处调用点一律走 Icons.<名字>()。
  var Icons = (function () {
    var SVG_NS = 'http://www.w3.org/2000/svg'
    /** @param {(svg: any) => void} build @param {number} [size] @returns {any} */
    function svgIcon(build, size) {
      var svg = /** @type {SVGElement} */ (document.createElementNS(SVG_NS, 'svg'))
      size = size || 22
      svg.setAttribute('viewBox', '0 0 24 24')
      svg.setAttribute('width', String(size))
      svg.setAttribute('height', String(size))
      svg.setAttribute('fill', 'none')
      svg.setAttribute('stroke', 'currentColor')
      svg.setAttribute('stroke-width', '2')
      svg.setAttribute('stroke-linecap', 'round')
      svg.setAttribute('stroke-linejoin', 'round')
      // 全仓 13 处图标都是装饰性墨迹，语义由相邻文字/aria-label 承载——
      // 工厂统一挂 aria-hidden，读屏不再逐个念出图形本身。
      svg.setAttribute('aria-hidden', 'true')
      svg.style.display = 'block'
      build(svg)
      return svg
    }
    /** @param {any} svg @param {string} d @returns {any} */
    function svgPath(svg, d) {
      var p = document.createElementNS(SVG_NS, 'path')
      p.setAttribute('d', d)
      svg.appendChild(p)
    }
    function refreshIcon() {
      // Ring radius 7 (14px) + arrow, whole glyph smaller than the 16px plus so
      // the ring+arrowhead mass reads equal to the cross (user: refresh looked bigger).
      return svgIcon(function (svg) {
        svgPath(svg, 'M19 12a7 7 0 1 1-7-7c1.9 0 3.8 0.8 5.2 2.1L19 8')
        svgPath(svg, 'M19 4v4h-4')
      })
    }
    function plusIcon() {
      return svgIcon(function (svg) {
        // 16px across.
        svgPath(svg, 'M4 12h16')
        svgPath(svg, 'M12 4v16')
      })
    }

    // S4: emoji 在 iOS / Android / 桌面字形各异且带彩色，与单色 UI 格格不入；
    // 余下的 emoji 点位全部换成与页头同款的 24 viewBox、2px 描边线性图标。
    function paperclipIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48')
      })
    }
    function chatIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z')
      })
    }
    function archiveIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z')
        svgPath(svg, 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8')
        svgPath(svg, 'M10 12h4')
      })
    }
    function pinIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M12 17v5')
        svgPath(svg, 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z')
      })
    }
    // 停止方块是实心 rect，不走 svgPath；画布缩到 14 贴住原 ■ 字形的视觉
    // 大小（#34-6）。保持 return svgIcon 形态，icon-paths 防线按返回形态判定。
    function stopIcon() {
      return svgIcon(function (svg) {
        var rect = document.createElementNS(SVG_NS, 'rect')
        rect.setAttribute('x', '7')
        rect.setAttribute('y', '7')
        rect.setAttribute('width', '10')
        rect.setAttribute('height', '10')
        rect.setAttribute('rx', '1.5')
        rect.setAttribute('fill', 'currentColor')
        svg.appendChild(rect)
      }, 14)
    }
    function pencilIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z')
      })
    }
    function trashIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M3 6h18')
        svgPath(svg, 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6')
        svgPath(svg, 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2')
        svgPath(svg, 'M10 11v6')
        svgPath(svg, 'M14 11v6')
      })
    }
    function folderIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z')
      })
    }
    function folderPlusIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z')
        svgPath(svg, 'M12 10v6')
        svgPath(svg, 'M9 13h6')
      })
    }
    function uploadIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4')
        svgPath(svg, 'm17 8-5-5-5 5')
        svgPath(svg, 'M12 3v12')
      })
    }
    function downloadIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4')
        svgPath(svg, 'm7 10 5 5 5-5')
        svgPath(svg, 'M12 15V3')
      })
    }
    function alertIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3')
        svgPath(svg, 'M12 9v4')
        svgPath(svg, 'M12 17h.01')
      })
    }
    function arrowUpIcon() {
      return svgIcon(function (svg) {
        svgPath(svg, 'M12 19V5')
        svgPath(svg, 'm5 12 7-7 7 7')
      })
    }
    return {
      refreshIcon: refreshIcon,
      plusIcon: plusIcon,
      paperclipIcon: paperclipIcon,
      chatIcon: chatIcon,
      archiveIcon: archiveIcon,
      pinIcon: pinIcon,
      stopIcon: stopIcon,
      pencilIcon: pencilIcon,
      trashIcon: trashIcon,
      folderIcon: folderIcon,
      folderPlusIcon: folderPlusIcon,
      uploadIcon: uploadIcon,
      downloadIcon: downloadIcon,
      alertIcon: alertIcon,
      arrowUpIcon: arrowUpIcon,
    }
  })()
  /** @param {string} cls @param {any} icon @param {string} text @returns {any} 面板选项行：前置图标 + 文字 */
  function iconItem(cls, icon, text) {
    var b = el('button', cls + ' with-ico')
    b.appendChild(icon)
    b.appendChild(document.createTextNode(' ' + text))
    return b
  }

  // 【列表渲染与分组】
  // ── list view ───────────────────────────────────────────────
  // 工作区基线未到时先不渲染列表：归档会话 id 只在 workspace/follow 的
  // baseline 里，提前渲染会让已归档会话闪一下再消失（2026-11-12 实测）。
  /** @type {any} */
  var wsFallbackTimer = null
  function clearWsFallback() {
    if (wsFallbackTimer) { clearTimeout(wsFallbackTimer); wsFallbackTimer = null }
  }
  // 列表整页重建（后台刷新、重连 baseline 帧）前的焦点保护：用户正聚焦
  // 搜索框输入时，先记下值、焦点与选区，renderList 重建后原样还回去，输入
  // 不被打断（值直接取 DOM：输入法组词或程序设值时 state 可能落后于框内
  // 所见）。两条重建路径都走这里，还原段在 renderList 里。
  /** @type {{ value: string, start: number, end: number } | null} */
  var pendingSearchSel = null
  function captureSearchFocus() {
    var searchEl = /** @type {any} */ (document.querySelector('.search-input'))
    if (searchEl && document.activeElement === searchEl) {
      pendingSearchSel = {
        value: searchEl.value,
        start: searchEl.selectionStart,
        end: searchEl.selectionEnd,
      }
    }
  }
  function loadList() {
    if (state.view !== 'list') return // chat owns the DOM; list reloads on return
    clearWsFallback()
    captureSearchFocus()
    renderListLoading()
    // 工作区数据由 workspace/follow 流喂进 state（baseline+增量，掉线重开重基线）；
    // 会话列表走一元 RPC。工作区流失败只表现为「全在未分组」，列表照出。
    Rpc.rpc('session.list', {}).then(function (/** @type {SessionListResult} */ v) {
      if (state.view !== 'list') return // a chat opened mid-flight; never stomp it
      if (!v || !Array.isArray(v.items)) throw new Error('invalid session list')
      var prevById = state.byId
      state.sessions = v.items
      state.byId = Object.create(null)
      for (var i = 0; i < state.sessions.length; i++) {
        var s = state.sessions[i]
        state.byId[s.sessionId] = s
        // 0.2.2 兜底：刷新时上一轮还在运行、这一轮已结束 → 记未读。
        if (prevById[s.sessionId] && prevById[s.sessionId].running && !s.running) markLocalUnread(s.sessionId)
        // 服务端最近一次告知的标题也是真值（#38-1）：added 帧钉住的初始标题不能压住
        // 首条消息后生成的标题。titles 自此是「服务端最近一次告知」的缓存，与
        // 会话页 session/title 帧的写入互斥于视图，无竞态。
        var pv = s.projections && s.projections.values
        var pt = pv && pv.title
        if (typeof pt === 'string' && pt) state.titles[s.sessionId] = pt
      }
      if (!state.wsReady) {
        // 基线没到，归档集合未知，先保持加载态；1.5 秒兜底按「全在未分组」出列表。
        wsFallbackTimer = setTimeout(function () {
          wsFallbackTimer = null
          if (state.view === 'list') renderList()
        }, 1500)
        return
      }
      renderList()
    }).catch(function (e) {
      console.error('[list]', e)
      if (state.view === 'list') renderListError()
    })
  }

  function renderListLoading() {
    /** @type {any} */
    var app = document.getElementById('app')
    app.textContent = ''
    app.appendChild(renderHead(T.title, { refresh: true, add: true, menu: true }))
    app.appendChild(el('div', 'loading', T.loading))
  }

  function renderListError() {
    pendingSearchSel = null // 焦点还原没有落点，作废
    /** @type {any} */
    var app = document.getElementById('app')
    app.textContent = ''
    app.appendChild(renderHead(T.title, { refresh: true, add: true, menu: true }))
    app.appendChild(el('div', 'err', T.loadFail))
  }

  // Long-press (>=500ms hold, <=10px drift) fires onFire once. Returns a
  // handle whose wasFired() stays true briefly after finger-up, so the
  // element's click handler can swallow the trailing synthesized tap.
  /** @param {any} node @param {() => void} onFire */
  function attachLongPress(node, onFire) {
    /** @type {any} long-press timer id */
    var lpT = null
    var sx = 0
    var sy = 0
    var fired = false
    node.addEventListener('touchstart', function (/** @type {any} */ ev) {
      var t = ev.touches[0]
      sx = t.clientX; sy = t.clientY
      fired = false
      clearTimeout(lpT)
      lpT = setTimeout(function () {
        // 长按计时中列表可能被重渲染（搜索、activity 刷新），节点已从文档摘除
        // 就不再弹面板（#39-5）——旧节点的坐标对新列表是错位的。
        if (!node.isConnected) return
        fired = true
        if (navigator.vibrate) navigator.vibrate(10)
        onFire()
      }, 500)
    }, { passive: true })
    node.addEventListener('touchmove', function (/** @type {any} */ ev) {
      var t = ev.touches[0]
      if (Math.abs(t.clientX - sx) > 10 || Math.abs(t.clientY - sy) > 10) clearTimeout(lpT)
    }, { passive: true })
    node.addEventListener('touchend', function () {
      clearTimeout(lpT)
      if (fired) setTimeout(function () { fired = false }, 400)
    }, { passive: true })
    node.addEventListener('touchcancel', function () { clearTimeout(lpT) }, { passive: true })
    return { wasFired: function () { return fired } }
  }

  // O1: the grabber strip only *looked* draggable — now it is. Follow the
  // finger downward; past the 96px threshold a release closes with the same
  // slide-out, below it the sheet snaps back up. The strip stays aria-hidden:
  // keyboard and screen readers close via the ✕ button and Esc, this is a
  // pointer-only enhancement.
  /** @param {any} box @param {() => void} onClose */
  function attachDragDismiss(box, onClose) {
    var handle = box.querySelector('.sheet-grabber')
    if (!handle) return
    // Auto-opened shells (approval prompts, the pending list, question cards)
    // mount with the grabber right under the finger; ignore pointerdown for
    // the first 500ms so the tail of the opening gesture cannot start a drag
    // and dismiss an unanswered panel — the same grace window the row sheet
    // already applies to mask clicks.
    var mountedAt = Date.now()
    /** @type {any} active pointer id, null while no finger is down */
    var pid = null
    var sy = 0
    var dy = 0
    handle.addEventListener('pointerdown', function (/** @type {any} */ ev) {
      if (pid !== null) return
      if (Date.now() - mountedAt < 500) return
      pid = ev.pointerId
      sy = ev.clientY
      dy = 0
      box.style.transition = 'none'
      try { handle.setPointerCapture(ev.pointerId) } catch (/** @type {any} */ e) { /* capture is best-effort */ }
    })
    handle.addEventListener('pointermove', function (/** @type {any} */ ev) {
      if (ev.pointerId !== pid) return
      dy = Math.max(0, ev.clientY - sy)
      box.style.transform = 'translateY(' + dy + 'px)'
    })
    var end = function (/** @type {any} */ ev) {
      if (ev.pointerId !== pid) return
      pid = null
      box.style.transition = ''
      if (dy >= 96) {
        box.style.transform = 'translateY(100%)'
        setTimeout(onClose, 220) // let the slide-out play before unmounting
      } else {
        box.style.transform = ''
      }
      dy = 0
    }
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }

  // 键盘与读屏的等价入口：聚焦行后按「菜单键」或 Shift+F10 打开同一个操作面板
  // （长按仍是触屏路径）。
  /** @param {any} node @param {() => void} open */
  function attachRowMenuKey(node, open) {
    node.setAttribute('aria-haspopup', 'menu')
    node.addEventListener('keydown', function (/** @type {any} */ ev) {
      if (ev.key === 'ContextMenu' || (ev.shiftKey && ev.key === 'F10')) {
        ev.preventDefault()
        open()
      }
    })
  }

  // 只在应用自己接管长按的地方屏蔽浏览器原生菜单：会话条目、工作区分组标题，
  // 以及弹层打开时的遮罩（此时原生菜单会盖住归档面板）。列表空白处和页头不拦，
  // 用户仍可用浏览器的分享、重新加载等菜单（2026-11-18 真机反馈）。
  document.addEventListener('contextmenu', function (/** @type {any} */ ev) {
    var t = ev.target
    if (t && t.closest && t.closest('.srow, .ws-head, .mask')) ev.preventDefault()
  })

  function renderList() {
    /** @type {any} */
    var app = document.getElementById('app')
    app.textContent = ''
    app.appendChild(renderHead(T.title, { refresh: true, add: true, menu: true }))
    // O3: 列表搜索框，head 之下、滚动列表之上的一行固定输入。输入路径只
    // 重建下面的列表主体（fillList），本节点不重建——焦点与输入法的组词
    // 都不被打断；后台刷新整页重建后，焦点与选区也还原回来。搜索词是页
    // 面内临时态，不落盘：进会话再返回列表仍保留过滤，整页刷新后清空。
    var searchRow = el('div', 'search-row')
    searchRow.setAttribute('role', 'search')
    var searchInput = el('input', 'search-input')
    searchInput.type = 'search'
    searchInput.placeholder = T.searchPlaceholder
    searchInput.setAttribute('aria-label', T.searchPlaceholder)
    searchInput.setAttribute('autocomplete', 'off')
    searchInput.value = state.searchQuery || ''
    searchInput.addEventListener('input', function () {
      state.searchQuery = searchInput.value
      var list = document.querySelector('.list')
      if (!list) return
      list.textContent = ''
      fillList(list)
    })
    searchRow.appendChild(searchInput)
    app.appendChild(searchRow)
    // 刚被后台刷新整页重建：值、焦点与选区还给搜索框（用户没点到别处时）。
    if (pendingSearchSel && document.activeElement === document.body) {
      if (searchInput.value !== pendingSearchSel.value) {
        searchInput.value = pendingSearchSel.value
        state.searchQuery = pendingSearchSel.value
      }
      searchInput.focus()
      try { searchInput.setSelectionRange(pendingSearchSel.start, pendingSearchSel.end) } catch (e) {}
      pendingSearchSel = null
    }
    var list = el('div', 'list')
    list.setAttribute('role', 'main')
    fillList(list)
    app.appendChild(list)
  }

  // 列表主体：行筛选（可见性 → 置顶档 → 搜索词）、工作区分组与空态。
  // 搜索输入路径只重跑本函数，搜索行节点保持原样。
  /** @param {any} list */
  function fillList(list) {
    // Hide blank sessions, archived sessions AND subagent sessions (official
    // sidebar semantics: subagent runs belong to their parent conversation and
    // never get a top-level row; archived stay in workspace accounting only).
    var rows = state.sessions.filter(function (s) {
      return !s.blank && !state.archived[s.sessionId] && !s.origin && !s.parentSessionId
    })
    // 置顶档位：组内 pinned 浮在前，两档各自按最近更新排序。服务端没有
    // 置顶位，档位只由本机偏好决定；搜索不改变这条规则（两者可叠加）。
    rows.sort(function (a, b) {
      var pa = state.pinned[a.sessionId] ? 0 : 1
      var pb = state.pinned[b.sessionId] ? 0 : 1
      if (pa !== pb) return pa - pb
      return (b.updatedAt || 0) - (a.updatedAt || 0)
    })
    // 搜索按会话标题过滤（大小写不敏感的子串匹配）。标题客户端就有
    // （session.list 的 projections），不需要服务端配合。
    var query = String(state.searchQuery || '').trim().toLowerCase()
    var searching = query !== ''
    if (searching) {
      rows = rows.filter(function (s) {
        return sessionTitle(s).toLowerCase().indexOf(query) >= 0
      })
    }

    if (searching && rows.length === 0) {
      // 搜索无结果：安静提示，不给重按钮——清掉搜索词即可复原。
      list.appendChild(el('div', 'search-empty', T.searchEmpty))
      return
    }

    if (rows.length === 0 && state.workspaces.length === 0) {
      var em = el('div', 'empty')
      var big = el('div', 'big')
      big.appendChild(Icons.chatIcon())
      em.appendChild(big)
      em.appendChild(el('div', null, T.empty))
      // B1: the first screen should offer the primary action, not just point
      // at the header's ＋ — mirror it with a real button.
      var emptyBtn = el('button', 'btn-primary empty-cta', T.newWorkspaceTitle)
      emptyBtn.setAttribute('type', 'button')
      emptyBtn.addEventListener('click', function () { openNewSheet() })
      em.appendChild(emptyBtn)
      list.appendChild(em)
    } else {
      // Group by workspace MEMBERSHIP (workspace.list sessionIds) — the same
      // key the official grouping surface uses — not by cwd. Non-member
      // sessions trail in an "Ungrouped" bucket (official order: last).
      var gIdx = Object.create(null)
      var groups = []
      for (var gi0 = 0; gi0 < state.workspaces.length; gi0++) {
        var ws0 = state.workspaces[gi0]
        gIdx[ws0.workspaceId] = { key: ws0.workspaceId, name: ws0.title || baseName(ws0.path), items: [] }
      }
      /** @type {any} */
      var ungrouped = { key: 'ungrouped', name: T.ungrouped, items: [] }
      for (var i = 0; i < rows.length; i++) {
        var s = rows[i]
        var g = gIdx[state.memberOf[s.sessionId]] || ungrouped
        g.items.push(s)
      }
      for (var gi = 0; gi < state.workspaces.length; gi++) {
        var gp = gIdx[state.workspaces[gi].workspaceId]
        gp.ws = state.workspaces[gi]
        groups.push(gp) // v2.5: empty workspaces render too (with a hint)
      }
      if (ungrouped.items.length) groups.push(ungrouped)
      for (var gi = 0; gi < groups.length; gi++) {
        (function (g) {
          // 搜索时零匹配的组整组不渲染（含空工作区与未分组桶）——结果页
          // 只剩有匹配的组，不用数「这组为什么是空的」。
          if (searching && !g.items.length) return
          var box = el('div', 'ws-group')
          // 搜索覆盖折叠：用户明确在找东西，折叠组里的匹配行照样要出现；
          // 清掉搜索词后回到原来的折叠状态（state.collapsed 未被改动）。
          var folded = !searching && !!state.collapsed[g.key]
          // Collapsible group header, mirrors the official sidebar's fold UX:
          // chevron + name; while folded it also shows the session count.
          var head = el('button', 'ws-head')
          var chev = el('span', 'ws-chev' + (folded ? ' fold' : ''), '›')
          chev.setAttribute('aria-hidden', 'true')
          head.appendChild(chev)
          head.appendChild(el('span', 'ws-name', g.name))
          if (folded) head.appendChild(el('span', 'ws-count', String(g.items.length)))
          if (g.ws) {
            // S2: 工作区的重命名与删除同样只活在长按里——名字右侧补「⋯」
            // 打开同一个面板；未分组桶不是工作区，没有可管理的动作。
            var wsMenu = el('span', 'ws-menu', '⋯')
            wsMenu.setAttribute('aria-hidden', 'true')
            wsMenu.addEventListener('click', function (/** @type {any} */ ev) {
              ev.stopPropagation()
              ev.preventDefault()
              if (headLp.wasFired()) return
              openWorkspaceSheet(g.ws)
            })
            head.appendChild(wsMenu)
          }
          head.setAttribute('aria-expanded', folded ? 'false' : 'true')
          head.addEventListener('click', function () {
            if (headLp.wasFired()) return // long-press already opened the ws sheet
            // 搜索结果页的组是强制展开的展示态：组头点击不改写折叠偏好，
            // 清掉搜索词后回到用户原来的折叠状态。
            if (searching) return
            if (state.collapsed[g.key]) delete state.collapsed[g.key]
            else state.collapsed[g.key] = true
            saveCollapsed()
            renderList()
          })
          // Workspace groups: long-press the header for rename/delete (the
          // Ungrouped bucket is not a workspace and has nothing to manage).
          var headLp = g.ws
            ? attachLongPress(head, function () { openWorkspaceSheet(g.ws) })
            : { wasFired: function () { return false } }
          if (g.ws) attachRowMenuKey(head, function () { openWorkspaceSheet(g.ws) })
          box.appendChild(head)
          if (!searching && !g.items.length && !folded) {
            // Empty workspaces are visible since v2.5 (just-created ones must
            // not look lost) — a quiet hint instead of rows. While folded the
            // hint is hidden too (the folded header's count badge is enough),
            // and the search results page hides creation prompts entirely.
            box.appendChild(el('div', 'ws-empty-hint', T.wsEmpty))
            // B1 covers the common first screen too: workspace exists but no
            // sessions yet — the group hint alone is a dead end without the
            // action. It is a quiet text link, not the first screen's primary
            // button: several empty workspaces stack, and a column of heavy
            // buttons reads as the main thing to do on the page.
            var gCta = el('button', 'ws-empty-cta', T.emptyCta)
            gCta.setAttribute('type', 'button')
            gCta.addEventListener('click', function () {
              if (g.ws) openCreateSheet(g.ws.workspaceId, null, null, 'session')
              else openNewSheet()
            })
            box.appendChild(gCta)
          }
          for (var j = 0; j < g.items.length; j++) {
            (function (s) {
              var row = el('button', 'srow')
              row.setAttribute('data-sid', s.sessionId)
              var unread = isUnread(s.sessionId)
              row.appendChild(el('span', 'dot' + (unread ? ' unread' : '')))
              var body = el('span', 'body')
              body.appendChild(el('div', 't', sessionTitle(s)))
              // meta 尾缀与「运行中」同款：置顶档在时间后追加，读屏的可访问
              // 名称随之逐段断开（标题、分隔、时间、运行中、置顶）。
              var metaParts = []
              var rel = Time.relTime(s.updatedAt)
              if (rel) metaParts.push(rel)
              if (s.running) metaParts.push(T.running)
              if (state.pinned[s.sessionId]) metaParts.push(T.pinnedMeta)
              var meta = metaParts.join(' · ')
              if (meta) {
                // #41-2：标题与时间之间的分隔是 white-space:pre 的空格 span——
                // flex 容器不渲染纯空白文本节点（不生成匿名 item），空格自己占
                // 一个 item 才保得住可见宽度；textContent 不变，可见文本仍是
                // 「标题 时间」，与空格分隔的 aria-label 逐字一致（axe 的
                // mismatch 以此为准）。
                body.appendChild(el('span', 't-sep', ' '))
                body.appendChild(el('div', 'm', meta))
              }
              row.appendChild(body)
              var go = el('span', 'go', '⋯')
              go.setAttribute('aria-hidden', 'true')
              row.appendChild(go)
              // S16: 可见文本里标题与时间并排一行「Alpha 刚刚」（#41-2），读屏按
              // 可访问名称播报；running/置顶缀仍在 aria-label 与可见文本的 meta
              // 尾部同步出现。没有时间时不留悬空分隔符。未读状态只进 aria-label，
              // 不增加可见文字。
              var ariaBase = sessionTitle(s) + (meta ? ' ' + meta : '')
              row.__ariaBase = ariaBase
              row.setAttribute('aria-label', ariaBase + (unread ? ' ' + T.unreadA11y : ''))
              row.addEventListener('click', function () {
                if (rowLp.wasFired()) return // long-press already acted
                location.hash = '#/s/' + encodeURIComponent(s.sessionId)
              })
              // Long-press (>=500ms, no significant move) opens the row sheet
              // (archive); the trailing synthesized tap is swallowed once.
              var rowLp = attachLongPress(row, function () { openSessionSheet(s) })
              attachRowMenuKey(row, function () { openSessionSheet(s) })
              // S2: 「⋯」是长按面板的可见入口——点它开同一个面板，不再让
              // 新用户去猜长按；拦住冒泡，行本身的点击仍是进入会话。
              go.addEventListener('click', function (/** @type {any} */ ev) {
                ev.stopPropagation()
                ev.preventDefault()
                if (rowLp.wasFired()) return
                openSessionSheet(s)
              })
              box.appendChild(row)
            })(g.items[j])
          }
          if (folded) box.classList.add('folded')
          list.appendChild(box)
        })(groups[gi])
      }
    }

    var dl = el('a', 'desktop-link', T.desktop)
    dl.href = '/'
    dl.addEventListener('click', function (/** @type {any} */ ev) {
      ev.preventDefault()
      // Session-scoped escape: next fresh visit defaults back to mobile.
      try { sessionStorage.setItem('dsh-web-mobile-pmsfh:desktop', '1') } catch (e) {}
      try { localStorage.removeItem('dsh-web-mobile-pmsfh:desktop') } catch (e) {}
      location.href = '/'
    })
    list.appendChild(dl)
  }

  // ━━━━━━━━━━━━━━━━━━━━━━ 交互层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【会话行面板与归档】
  // ── session row sheet (long-press): archive ─────────────────
  // 归档共用路径：列表的长按面板与会话页菜单都走这里。回包整体替换归档集；
  // 从会话页归档的是当前会话，列表里已没有它，同页替换回列表路由——深链
  // 进来的会话历史栈里没有应用内上一条，history.back() 会退到应用外把页
  // 面卸载（250ms 兜底来不及救），所以这里不用返回键的后退路径。
  function archiveSession(/** @type {any} */ id) {
    // 归档加确认（#34-1）：移动页没有已归档视图或恢复入口，误触代价与删除
    // 工作区同级；列表长按面板与会话页菜单两条入口都在这里汇合。
    confirmDialog(T.archiveTitle, T.archiveDesc, T.archive, function () { archiveSessionNow(id) })
  }

  // 归档的执行段：入口确认走上面的确认框；权限落定中途取消的空会话清理
  // 不再二次确认（用户刚取消一个面板，再弹确认是打断），直接执行。
  /** @param {any} id @param {{ silent?: boolean }} [opts] silent：孤儿清理不弹「已归档」（#38-3） */
  function archiveSessionNow(/** @type {any} */ id, opts) {
    Rpc.rpc('workspace.archiveSession', { sessionId: id }).then(function (v) {
      // 回包缺 archivedSessionIds 或非数组是坏回包：保留本地归档集，不清掉已知归档。
      if (!v || !Array.isArray(v.archivedSessionIds)) return
      var ids = v.archivedSessionIds
      state.archived = Object.create(null)
      for (var i = 0; i < ids.length; i++) state.archived[ids[i]] = true
      // 与归档互斥：被归档的会话不再出现在列表里，置顶偏好不留陈旧项
      // （列表面板与会话页菜单两条入口都汇到这里，一处清理覆盖两侧）。
      pruneArchivedPins()
      // 用户主动归档才提示；创建取消时的孤儿清理不是他做的决定，不弹。
      if (!(opts && opts.silent)) toast(T.archived)
      if (state.view === 'list') renderList()
      else if (state.view === 'chat' && chat && chat.id === id) {
        history.replaceState(null, '', '#/')
        route()
      }
    }).catch(function (e) {
      console.error('[archive]', e)
      if (!Rpc.isRpcTimeout(e)) toast(T.archiveFail)
    })
  }

  function openSessionSheet(/** @type {any} */ s) {
    openSheet(function (/** @type {any} */ sheet) {
      // Menu caption is fixed (a raw session title reads like page content);
      // the actual session title stays as a secondary line for confirmation.
      sheet.appendChild(el('div', 'sheet-title', T.sessionActions))
      sheet.appendChild(el('div', 'ws-sub', sessionTitle(s)))
      // 置顶在归档之前：高频低危动作在前，标签按当前状态切换（置顶 ⇄ 去顶）。
      var pin = iconItem('sheet-item', Icons.pinIcon(), state.pinned[s.sessionId] ? T.unpin : T.pin)
      pin.addEventListener('click', function () {
        closeSheet()
        togglePinSession(s.sessionId)
      })
      sheet.appendChild(pin)
      var ar = iconItem('sheet-item', Icons.archiveIcon(), T.archive)
      ar.addEventListener('click', function () {
        closeSheet()
        archiveSession(s.sessionId)
      })
      sheet.appendChild(ar)
    }, T.sessionActions)
  }

  // 置顶共用路径：列表的会话操作面板与会话页菜单都走这里。列表页立即重排
  // （置顶档浮到组顶）；会话页不动列表 DOM，返回列表时按同一偏好渲染。
  function togglePinSession(/** @type {any} */ id) {
    if (state.pinned[id]) delete state.pinned[id]
    else state.pinned[id] = true
    savePinned()
    toast(state.pinned[id] ? T.pinDone : T.unpinDone)
    if (state.view === 'list') renderList()
  }

  // 【工作区面板与重命名删除】
  // ── workspace sheet (long-press group header): rename/delete ─
  function openWorkspaceSheet(/** @type {any} */ ws) {
    openSheet(function (/** @type {any} */ sheet) {
      sheet.appendChild(el('div', 'sheet-title', ws.title || baseName(ws.path)))
      sheet.appendChild(el('div', 'ws-sub', ws.path))

      var rn = iconItem('sheet-item', Icons.pencilIcon(), T.wsRename)
      rn.addEventListener('click', function () { renderRename(sheet, ws) })
      sheet.appendChild(rn)

      var del = iconItem('sheet-item danger', Icons.trashIcon(), T.wsDelete)
      del.addEventListener('click', function () {
        closeSheet()
        confirmDialog(T.wsDelete, T.wsDeleteDesc.replace('{name}', ws.title || baseName(ws.path)), T.wsDelete, function () {
          Rpc.rpc('workspace.delete', { workspaceId: ws.workspaceId }).then(function () {
            toast(T.wsDeleted)
            if (state.view === 'list') loadList()
          }).catch(function (e) {
            console.error('[ws delete]', e)
            if (!Rpc.isRpcTimeout(e)) toast(T.wsDeleteFail)
          })
        })
      })
      sheet.appendChild(del)
    }, ws.title || baseName(ws.path))
  }

  function renderRename(/** @type {any} */ sheet, /** @type {any} */ ws) {
    sheet.textContent = ''
    sheet.appendChild(el('div', 'sheet-title', T.wsRename))
    var inp = el('input', 'q-custom')
    inp.value = ws.title || ''
    inp.setAttribute('aria-label', T.wsRename)
    sheet.appendChild(inp)
    var acts = el('div', 'sheet-actions')
    var cancel = el('button', 'btn-ghost', T.cancel)
    cancel.addEventListener('click', function () { openWorkspaceSheet(ws) })
    var save = el('button', 'btn-primary', T.save)
    save.disabled = !(ws.title || '').trim()
    inp.addEventListener('input', function () { save.disabled = !inp.value.trim() })
    save.addEventListener('click', function () {
      var title = inp.value.trim()
      if (!title) return
      save.disabled = true
      // 回包可能迟到：期间用户可能已关掉面板或打开了另一个面板（#39-1）。
      // 记下发起时的面板，回包只在还是它的时候收尾。
      var thenSheet = sheetEl
      Rpc.rpc('workspace.rename', { workspaceId: ws.workspaceId, title: title }).then(function () {
        toast(T.wsRenamed)
        if (sheetEl === thenSheet) closeSheet()
        if (state.view === 'list') loadList()
      }).catch(function (e) {
        console.error('[ws rename]', e)
        save.disabled = false
        if (!Rpc.isRpcTimeout(e)) toast(T.wsRenameFail)
      })
    })
    acts.appendChild(cancel)
    acts.appendChild(save)
    sheet.appendChild(acts)
    setTimeout(function () { inp.focus() }, 60)
  }

  // Generic confirm dialog (workspace delete gate). Official wording comes
  // from the caller; the danger action needs an explicit confirm tap.
  function confirmDialog(/** @type {any} */ title, /** @type {any} */ desc, /** @type {any} */ actionLabel, /** @type {any} */ onYes) {
    var shell = openModalShell({ label: title, confirm: true })
    var mask = shell.mask
    var box = shell.content
    box.appendChild(el('div', 'cs-confirm-title', title))
    box.appendChild(el('div', 'cs-confirm-desc', desc))
    var actions = el('div', 'sheet-actions')
    var cancel = el('button', 'btn-ghost', T.cancel)
    cancel.addEventListener('click', function () { modalClose(mask) })
    var ok = el('button', 'btn-primary btn-danger', actionLabel)
    ok.addEventListener('click', function () { modalClose(mask); onYes() })
    actions.appendChild(cancel)
    actions.appendChild(ok)
    box.appendChild(actions)
  }

  // 【新建流程与权限落定】
  // ── new-session sheet (workspace + permission; v2.5 adds inline
  //    workspace creation via directory browser, drops the Ungrouped
  //    create option) ─────────────────────────────────────────────
  // One sheet settles both session attributes up front, mirroring the
  // official desktop surface (workspace picker beside the permission
  // selector). Differences from desktop, by user design decision:
  //   - permission defaults to workspace-write so confirming a fresh
  //     session is one tap on Create; the other presets stay one tap
  //     away. (The old "must pick explicitly" note here and the former
  //     'default' badge contradicted both the code and the README —
  //     the default is the intended behavior, so they are gone.)
  //   - agentPreset (mode) is never offered — sessions always start in
  //     the system-standard preset (isDefault), passed explicitly.
  var PERMS = [
    { value: 'read-only', descKey: 'permReadOnlyDesc' },
    { value: 'workspace-write', descKey: 'permWorkspaceWriteDesc' },
    { value: 'danger-full-access', descKey: 'permFullAccessDesc', risky: true },
  ]

  function permLabel(/** @type {any} */ value) {
    // Same product labels as the official UI in both languages; the wire
    // values (read-only / workspace-write / danger-full-access) never change.
    // 标签住在词条表（i18n-keys 守卫对账）；wire 值不在表内时按原文显示。
    switch (value) {
      case 'read-only': return T.permReadOnly
      case 'workspace-write': return T.permWorkspaceWrite
      case 'danger-full-access': return T.permFullAccess
      default:
        // 未知 wire 值：中文显示原文，英文沿用旧的首字母大写展示（与改动前一致）。
        if (zh) return String(value)
        return String(value).split('-').map(function (/** @type {any} */ w) { return w.charAt(0).toUpperCase() + w.slice(1) }).join(' ')
    }
  }

  function createSession() {
    openNewSheet()
  }

  // 新建入口：先选「新建工作区」还是「新建会话」。零工作区时没有可选会话，
  // 直接进新建工作区流程。
  function openNewSheet() {
    if (state.wsReady && !state.workspaces.length) { openCreateSheet(null, null, null, 'workspace'); return }
    openSheet(function (/** @type {any} */ sheet) {
      sheet.appendChild(el('div', 'sheet-title', T.newSheetTitle))
      var wsBtn = el('button', 'sheet-item')
      wsBtn.appendChild(el('div', null, T.newWorkspaceTitle))
      wsBtn.appendChild(el('div', 'ws-sub', T.newWorkspaceHint))
      wsBtn.addEventListener('click', function () {
        closeSheet()
        openCreateSheet(null, null, null, 'workspace')
      })
      sheet.appendChild(wsBtn)
      var sesBtn = el('button', 'sheet-item')
      sesBtn.appendChild(el('div', null, T.newSession))
      sesBtn.appendChild(el('div', 'ws-sub', T.newSessionHint))
      sesBtn.addEventListener('click', function () {
        closeSheet()
        openCreateSheet(null, null, null, 'session')
      })
      sheet.appendChild(sesBtn)
    }, T.newSheetTitle)
  }

  // v2.5: sessions MUST belong to a workspace — the "Ungrouped" create option
  // is gone; the sheet instead offers an inline directory browser that
  // registers a new workspace. host.pickDirectory is unusable on this
  // headless deployment (it pops a native OS dialog nobody can click), so
  // browsing goes through host.listDirectory / host.createDirectory +
  // workspace.create, mirroring the official desktop directory browser.
  // preselectWsId/keepPerm carry the user's choices across the round trip
  // through the directory browser (perm would otherwise be lost).
  /**
   * @param {any} preselectWsId
   * @param {any} keepPerm
   * @param {any} [pendingWs]
   * @param {string} [mode] 'workspace' = 新建工作区流程；默认 'session' = 选已有工作区
   */
  function openCreateSheet(/** @type {any} */ preselectWsId, /** @type {any} */ keepPerm, /** @type {any} */ pendingWs, /** @type {any} */ mode) {
    // A session only BELONGS to a workspace when created with workspaceId —
    // passing cwd alone leaves it unaffiliated (renders as "Ungrouped").
    // rc.1: 工作区清单直接读 workspace/follow 流喂的 state（开机即 baseline，
    // 增量实时），无需再发一次性 RPC。
    // pendingWs：目录浏览器选好、尚未落库的目录（{ pendingPath }）。工作区在
    // 「创建会话」确认时才真正创建，取消面板不留空工作区。
    var kind = mode === 'workspace' ? 'workspace' : 'session'
    // 权限默认「工作区内修改」：必选项不再强制多点一次，想改再点。
    /** @type {any} */
    var chosen = { ws: pendingWs ? { pendingPath: pendingWs.pendingPath } : null, perm: keepPerm || 'workspace-write' } // ws: payload fragment; perm: preset value
    // buildSheet 每次重建节点；落定失败的重试要跨重建引用最新按钮。
    /** @type {any} */ var createBtn = null
    /** @type {any} */ var createHint = null
    /** @type {any} */ var createdSid = null // 权限落定失败后已建的会话：重试只重落权限，不再新建
    /** @type {any} */ var createdWsId = null // 本次新建的工作区：取消/建失败时回滚
    /** @type {boolean} */ var landed = false // 落定成功置位：之后 closeSheet 是正常进入，不算取消
    /** @type {boolean} */ var cancelled = false // 面板被关：在途请求回来后按取消清理，别再导航
    /** @type {boolean} */ var creating = false // 在途守卫：双击/连点不再重复建会话
    var hooks = {
      onCreated: function (/** @type {any} */ sid) { createdSid = sid },
      onWorkspaceCreated: function (/** @type {any} */ wid) { createdWsId = wid },
      onLanded: function () { landed = true },
      // 取消状态与孤儿清理经 hooks 进出：doCreate/createSessionIn/landPerm
      // 是模块级函数，读不到面板闭包里的 cancelled/createdSid/createdWsId。
      isCancelled: function () { return cancelled },
      // 取消清理的统一收口（#34 二轮-1）：归档已建的会话、回滚本次新建的工作
      // 区；标记取走即清，调用两次也只各发一次 RPC。
      cancelCleanup: function () {
        var sid = createdSid; createdSid = null
        var wid = createdWsId; createdWsId = null
        if (sid) archiveSessionNow(sid, { silent: true })
        // 回滚失败保持静默（#37-9）：这是用户已离开的清理动作，弹提示只会让他困惑
        // 「我没删过东西」；服务端留下一个空工作区的代价由下一次手动删除兜底。
        if (wid) Rpc.rpc('workspace.delete', { workspaceId: wid }).catch(function (/** @type {any} */ e2) { console.error('[ws rollback]', e2) })
      },
      // 落定失败留在面板（#34-2）：按钮变重试，提示行常驻说明（toast 会消失）。
      // 会话已建在原工作区，切了工作区重试也不会生效——把工作区选项锁住。
      onLandFail: function () {
        creating = false
        if (!createBtn || !createHint) return
        createBtn.disabled = false
        createBtn.textContent = T.createRetry
        createHint.textContent = T.permFail
        createHint.style.display = ''
        if (sheetEl) {
          var wss = sheetEl.querySelectorAll('.cs-ws')
          for (var i = 0; i < wss.length; i++) wss[i].disabled = true
        }
      },
      // session.create 或 workspace.create 失败：恢复创建钮，留在面板可再试。
      onCreateFail: function () {
        creating = false
        if (createBtn && !cancelled) createBtn.disabled = false
      },
    }
    buildSheet(state.workspaces)

    function buildSheet(/** @type {any} */ wss) {
      openSheet(function (/** @type {any} */ sheet) {
        if (kind === 'workspace' && !(chosen.ws && chosen.ws.pendingPath)) {
          // 新建工作区：先选目录，选完再回这里显示待创建项与权限。
          renderDirBrowser(sheet)
          return
        }
        sheet.appendChild(el('div', 'sheet-title', kind === 'workspace' ? T.newWorkspaceTitle : T.newSession))
        if (kind === 'session') sheet.appendChild(el('div', 'cs-section', T.wsSection))
        var preselectBtn = null
        var preselectWs = null
        /** @type {any} */
        var pendingBtn = null
        if (chosen.ws && chosen.ws.pendingPath) {
          // 待创建项：只显示目录名，点「创建会话」时才落库。
          pendingBtn = el('button', 'sheet-item cs-ws')
          pendingBtn.setAttribute('aria-pressed', 'false')
          pendingBtn.appendChild(el('div', null, baseName(chosen.ws.pendingPath) + ' · ' + T.wsPendingBadge))
          pendingBtn.appendChild(el('div', 'ws-sub', chosen.ws.pendingPath))
          pendingBtn.addEventListener('click', function () {
            pickWs(pendingBtn, { pendingPath: chosen.ws.pendingPath }, chosen.ws.pendingPath)
          })
          sheet.appendChild(pendingBtn)
        }
        if (kind === 'session') {
          for (var i = 0; i < wss.length; i++) {
            (function (ws) {
              var b = el('button', 'sheet-item cs-ws')
              b.setAttribute('aria-pressed', 'false')
              b.appendChild(el('div', null, ws.title || baseName(ws.path)))
              b.appendChild(el('div', 'ws-sub', ws.path))
              b.addEventListener('click', function () { pickWs(b, { workspaceId: ws.workspaceId }, ws.path) })
              sheet.appendChild(b)
              if (preselectWsId && ws.workspaceId === preselectWsId) { preselectBtn = b; preselectWs = ws }
            })(wss[i])
          }
        }

        var permHead = el('div', 'cs-section')
        permHead.appendChild(el('span', null, T.permTitle))
        sheet.appendChild(permHead)
        for (var j = 0; j < PERMS.length; j++) {
          (function (p) {
            // C4: the Full access option carries the risk tone on its label
            // (the confirm gate and acknowledgment checkbox already exist).
            var b = el('button', 'sheet-item cs-perm' + (p.risky ? ' cs-perm-risky' : ''))
            b.setAttribute('aria-pressed', 'false')
            b.appendChild(el('div', null, permLabel(p.value)))
            b.appendChild(el('div', 'ws-sub', T[p.descKey]))
            b.addEventListener('click', function () { pickPerm(b, p.value) })
            sheet.appendChild(b)
          })(PERMS[j])
        }

        var createBtn2 = el('button', 'btn-primary cs-create')
        createBtn = createBtn2
        createBtn2.disabled = true
        createBtn2.textContent = kind === 'workspace' ? T.createWsAndSession : T.create
        createBtn2.addEventListener('click', function () {
          if (!chosen.perm || creating) return
          // 在途守卫：点击即禁用，失败/落定失败由 hooks 恢复（#34 复审-2）。
          creating = true
          createBtn2.disabled = true
          // 面板不再在点击时就关（#34-2）：权限落定成功才关面板进会话，
          // 失败留在面板重试；重试复用同一 sessionId，不再新建。
          if (createdSid) { landPerm(createdSid, chosen.perm, hooks); return }
          doCreate(chosen, hooks)
        })
        // C3: state why the create button is disabled instead of leaving a
        // silent grey control; the hint clears as soon as it unlocks.
        var createHint2 = el('div', 'cs-create-hint', T.createWhy)
        createHint = createHint2
        sheet.appendChild(createHint2)
        sheet.appendChild(createBtn2)
        // 权限落定中途关面板（把手/Esc/遮罩/返回）视为取消：置位标记，在途
        // 请求回来后在各自 await 点清理（归档刚建的会话/回滚新建的工作区），
        // 不再导航；无在途请求时这里直接清尾，别把孤儿会话留在服务端。
        // 落定成功路径由 landed 短路，不会走到这里（#34-2、#34 复审-1）。
        sheetEl.__sheetCancel = function () {
          if (landed) return // 落定成功后的关面板是正常进入，不算取消
          cancelled = true
          // 会话与本次新建的工作区一并清理（#34 二轮-1）：cleanup 幂等。
          hooks.cancelCleanup()
        }
        // Auto-select the freshly created workspace AFTER createBtn exists
        // (pickWs touches createBtn via refresh()). A pending directory is
        // preselected the same way but only materializes on create.
        if (pendingBtn) {
          pickWs(pendingBtn, { pendingPath: chosen.ws.pendingPath }, chosen.ws.pendingPath)
        } else if (preselectBtn && preselectWs) {
          pickWs(preselectBtn, { workspaceId: preselectWs.workspaceId }, preselectWs.path)
        }
        if (chosen.perm) markPerm()
        refresh()

        function pickWs(/** @type {any} */ btn, /** @type {any} */ payload, /** @type {any} */ path) {
          // 落定失败后的重试只作用于已建的旧会话（#34 复审-8）：切工作区不
          // 会有任何效果，直接忽略（选项已被 onLandFail 整排禁用，双保险）。
          if (createdSid) return
          chosen.ws = payload
          chosen.wsPath = path
          mark(btn, 'cs-ws')
          refresh()
        }
        function pickPerm(/** @type {any} */ btn, /** @type {any} */ value) {
          if (value === 'danger-full-access') {
            confirmFullAccess(function () {
              chosen.perm = value
              mark(btn, 'cs-perm')
              refresh()
            })
            return
          }
          chosen.perm = value
          mark(btn, 'cs-perm')
          refresh()
        }
        function markPerm() {
          // Restore the kept perm's highlight after returning from the
          // directory browser (rows are rebuilt, so re-mark by value).
          var all = sheet.querySelectorAll('.cs-perm')
          for (var k = 0; k < all.length; k++) {
            var label = all[k].firstChild ? all[k].firstChild.textContent : ''
            var on = label === permLabel(chosen.perm)
            all[k].classList.toggle('active', on)
            all[k].setAttribute('aria-pressed', on ? 'true' : 'false')
          }
        }
        function mark(/** @type {any} */ btn, /** @type {any} */ cls) {
          var all = sheet.querySelectorAll('.' + cls)
          for (var k = 0; k < all.length; k++) {
            all[k].classList.remove('active')
            all[k].setAttribute('aria-pressed', 'false')
          }
          btn.classList.add('active')
          btn.setAttribute('aria-pressed', 'true')
        }
        function refresh() {
          createBtn.disabled = !chosen.ws || !chosen.perm
          // Review: state WHAT is missing — entering from an empty-group CTA
          // has the workspace preselected, so a blanket "pick both" lie; with
          // zero workspaces there is nothing to pick, point at creating one.
          // (perm always has its default, so it is never the missing part.)
          if (!chosen.ws) {
            createHint.textContent = state.workspaces.length ? T.createWhyWs : T.createWhyNewWs
          }
          createHint.style.display = createBtn.disabled ? '' : 'none'
        }
      }, kind === 'workspace' ? T.newWorkspaceTitle : T.newSession)
    }

    // Directory browser rendered INSIDE the same sheet (no nested mask):
    // list one level, drill down, go up via crumbs, create child folders,
    // and register the current directory as a workspace.
    function renderDirBrowser(/** @type {any} */ sheet) {
      loadDir(null) // null = host home directory

      function loadDir(/** @type {any} */ path) {
        sheet.textContent = ''
        sheet.appendChild(el('div', 'sheet-title', T.dirTitle))
        sheet.appendChild(el('div', 'sheet-empty', T.loading))
        Rpc.rpc('host.listDirectory', path ? { path: path } : {}).then(function (/** @type {DirectoryListResult} */ v) {
          paintListing(v)
        }).catch(function (e) {
          console.error('[dir]', e)
          sheet.textContent = ''
          sheet.appendChild(el('div', 'sheet-title', T.dirTitle))
          sheet.appendChild(el('div', 'sheet-empty', T.dirFail))
          var back = el('button', 'btn-ghost cs-create', T.close)
          back.addEventListener('click', function () {
            // 目录读不到时回不去“上一步”（再进目录还是会失败），直接关面板重试。
            closeSheet()
          })
          sheet.appendChild(back)
        })
      }

      function paintListing(/** @type {any} */ v) {
        sheet.textContent = ''
        sheet.appendChild(el('div', 'sheet-title', T.dirTitle))
        sheet.appendChild(el('div', 'ws-sub dir-path', v.path))

        if (v.crumbs.length > 1) {
          var parent = v.crumbs[v.crumbs.length - 2]
          var up = iconItem('sheet-item dir-row', Icons.arrowUpIcon(), parent.name || '/')
          up.addEventListener('click', function () { loadDir(parent.path) })
          sheet.appendChild(up)
        }

        var count = 0
        for (var i = 0; i < v.entries.length; i++) {
          (function (e) {
            if (e.hidden) return // dot-led dirs stay out by default (official default)
            count++
            var row = iconItem('sheet-item dir-row', Icons.folderIcon(), e.name)
            row.addEventListener('click', function () { loadDir(e.path) })
            sheet.appendChild(row)
          })(v.entries[i])
        }
        if (count === 0) sheet.appendChild(el('div', 'sheet-empty', T.dirEmpty))
        if (v.truncated) sheet.appendChild(el('div', 'cs-note', T.dirTruncated))

        // New child folder: inline name form, created via host.createDirectory.
        var nfBtn = iconItem('sheet-item dir-row', Icons.folderPlusIcon(), T.dirNewFolder)
        /** @type {any} inline new-folder form element */
        var nfForm = null
        nfBtn.addEventListener('click', function () {
          if (nfForm) return
          nfForm = el('div', 'dir-newform')
          var inp = el('input', 'q-custom')
          inp.placeholder = T.dirNewFolder
          inp.setAttribute('aria-label', T.dirNewFolder)
          nfForm.appendChild(inp)
          var mk = el('button', 'btn-primary dir-mk', T.dirCreate)
          mk.addEventListener('click', function () {
            var name = inp.value.trim()
            // Server enforces the same rule; fail fast client-side.
            if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) return
            mk.disabled = true
            Rpc.rpc('host.createDirectory', { path: v.path, name: name }).then(function () {
              loadDir(v.path) // re-list to surface the new folder
            }).catch(function (e) {
              console.error('[mkdir]', e)
              mk.disabled = false
              if (!Rpc.isRpcTimeout(e)) toast(T.dirFail)
            })
          })
          nfForm.appendChild(mk)
          nfBtn.parentNode.insertBefore(nfForm, nfBtn.nextSibling)
          setTimeout(function () { inp.focus() }, 60)
        })
        sheet.appendChild(nfBtn)

        var use = el('button', 'btn-primary cs-create', T.dirUse)
        use.addEventListener('click', function () {
          // 只选目录，不落库：回新建会话面板显示待创建项，点「创建会话」时才
          // workspace.create；取消面板不会留下空工作区。
          openCreateSheet(null, chosen.perm, { pendingPath: v.path }, 'workspace')
        })
        // 钉在滚动区底部（.dir-use，sticky）：目录多时不用滚到底就能确认。
        var useBar = el('div', 'dir-use')
        useBar.appendChild(use)
        sheet.appendChild(useBar)
      }
    }
  }

  // Full access keeps the official risk gate: an explicit acknowledge
  // dialog before the preset can be applied (desktop wording, verbatim).
  function confirmFullAccess(/** @type {any} */ onYes) {
    var shell = openModalShell({ label: T.faTitle, confirm: true })
    var mask = shell.mask
    var box = shell.content
    box.appendChild(el('div', 'cs-confirm-title', T.faTitle))
    box.appendChild(el('div', 'cs-confirm-desc', T.faDesc))
    var ack = el('label', 'cs-ack')
    var cb = el('input', 'cs-ack-box')
    cb.type = 'checkbox'
    ack.appendChild(cb)
    ack.appendChild(el('span', null, T.faAck))
    box.appendChild(ack)
    var actions = el('div', 'sheet-actions')
    var cancel = el('button', 'btn-ghost')
    cancel.textContent = T.faCancel
    var enable = el('button', 'btn-primary')
    enable.textContent = T.faEnable
    enable.disabled = true
    cb.addEventListener('change', function () { enable.disabled = !cb.checked })
    cancel.addEventListener('click', function () { modalClose(mask) })
    enable.addEventListener('click', function () { modalClose(mask); onYes() })
    actions.appendChild(cancel)
    actions.appendChild(enable)
    box.appendChild(actions)
  }

  function doCreate(/** @type {any} */ chosen, /** @type {any} */ hooks) {
    var sel = chosen.ws
    if (sel && sel.pendingPath) {
      // 目录是临时选择：确认建会话时才落库；会话建失败则回滚刚建的工作区。
      Rpc.rpc('workspace.create', { path: sel.pendingPath }).then(function (r) {
        var ws = r && r.workspace
        if (!ws || !ws.workspaceId) { toast(T.wsCreateFail); if (hooks && hooks.onCreateFail) hooks.onCreateFail(); return }
        // 取消检查（#34 复审-1）：面板已关、会话未建——回滚本次新建的工作区
        // （onWorkspaceCreated 还没调、标记未置，用局部 id 直接删）。
        // 回滚失败保持静默，取舍同 cancelCleanup 的那条注释（#37-9）。
        if (hooks.isCancelled()) {
          Rpc.rpc('workspace.delete', { workspaceId: ws.workspaceId }).catch(function (e2) { console.error('[ws rollback]', e2) })
          if (hooks && hooks.onCreateFail) hooks.onCreateFail()
          return
        }
        hooks.onWorkspaceCreated(ws.workspaceId)
        return createSessionIn(ws.workspaceId, chosen, true, hooks)
      }).catch(function (e) { console.error('[ws create]', e); if (!Rpc.isRpcTimeout(e)) toast(T.wsCreateFail); if (hooks && hooks.onCreateFail) hooks.onCreateFail() })
      return
    }
    createSessionIn(sel ? sel.workspaceId : undefined, chosen, false, hooks)
  }

  // workspaceId 为空时建的是无归属会话（保留旧行为）；rollbackWs 表示工作区是
  // 本次刚建的，会话失败要删掉它，别留下空工作区。
  function createSessionIn(/** @type {any} */ workspaceId, /** @type {any} */ chosen, /** @type {boolean} */ rollbackWs, /** @type {any} */ hooks) {
    // Mode is fixed to the standard system preset — never a user choice on
    // the mobile surface (desktop offers four presets; mobile stays standard).
    /** @type {any} */
    var payload = { agentPreset: 'standard' }
    if (workspaceId) payload.workspaceId = workspaceId
    Rpc.rpc('session.create', payload).then(function (v) {
      if (!v || !v.sessionId) { if (hooks && hooks.onCreateFail) hooks.onCreateFail(); return }
      var sid = v.sessionId
      // 取消检查（#34 复审-1）：面板已关、会话刚落地——归档它防孤儿；本次
      // 刚建的工作区一并回滚（标记已在置位时由 cleanup 或这里取走，幂等）。
      if (hooks.isCancelled()) {
        archiveSessionNow(sid, { silent: true })
        hooks.cancelCleanup()
        if (hooks && hooks.onCreateFail) hooks.onCreateFail()
        return
      }
      // 本地乐观写入的归属（#38-2）：服务端工作区投影要到下一个 upsert 才包含新会话，
      // 期间任何工作区帧都会重建 memberOf，记下映射让重建保留它。
      if (workspaceId) { state.memberOf[sid] = workspaceId; state.createdHere[sid] = workspaceId }
      if (hooks && hooks.onCreated) hooks.onCreated(sid)
      // Land the permission BEFORE opening the chat, so the first message the
      // user types can never outrun the preset switch. 落定成功才关面板（#34-2）。
      landPerm(sid, chosen.perm, hooks)
    }).catch(function (e) {
      console.error('[create]', e)
      if (!Rpc.isRpcTimeout(e)) toast(T.createFail)
      // 会话建失败：回滚本次新建的工作区（#34 二轮-1 收口，幂等）。
      if (rollbackWs && workspaceId) hooks.cancelCleanup()
      if (hooks && hooks.onCreateFail) hooks.onCreateFail()
    })
  }

  // Permission lands via the commands RPC, not session.prompt — slash lines
  // sent through session.prompt are NOT intercepted and reach the model as
  // plain text (burns tokens, no effect). commands/execute applies the preset
  // cleanly: permission/preset event only, no turn. 0.2.2: attachment field is
  // `submittedAttachments` (rc.1 called it `images`). 失败 resolve false，去留
  // 由调用方决定（#34-2：留在面板重试），这里只 toast 一次。
  function applyPerm(/** @type {any} */ sid, /** @type {any} */ preset) {
    return Rpc.rpc('commands/execute', { agentId: sid, line: '/permission ' + preset, submittedAttachments: [] }).then(
      function (/** @type {any} */ v) {
        var r = v && v.result
        if (!r || r.kind !== 'success') {
          console.error('[permission]', (r && r.text) || r || v)
          toast(T.permFail)
          return false
        }
        return true
      },
      function (/** @type {any} */ e) {
        console.error('[permission]', e)
        if (!Rpc.isRpcTimeout(e)) toast(T.permFail)
        return false
      })
  }

  // 权限落定成功才关面板进会话（#34-2）：第一条消息永远跑在选定权限下。
  // 失败留在面板给重试（重试复用同一 sessionId，不再新建）；落定前的空会话
  // 由创建面板登记的 __sheetCancel 在关闭时归档。
  function landPerm(/** @type {any} */ sid, /** @type {any} */ perm, /** @type {any} */ hooks) {
    applyPerm(sid, perm).then(function (ok) {
      // 取消检查（#34 复审-1）：面板已关——归档在关面板时已做过的话这里幂等
      // 跳过；绝不再导航进已归档会话，本次新建的工作区一并回滚（二轮-1）。
      if (hooks.isCancelled()) { hooks.cancelCleanup(); return }
      if (!ok) { if (hooks && hooks.onLandFail) hooks.onLandFail(); return }
      if (hooks && hooks.onLanded) hooks.onLanded()
      closeSheet()
      // replaceState + route：与归档回列表同一体例，不依赖 hashchange 派发。
      history.replaceState(null, '', '#/s/' + encodeURIComponent(sid))
      route()
    })
  }

  // ━━━━━━━━━━━━━━━━━━━━━━ 视图层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【聊天窗口状态与折叠辅助】
  // ══════════════════ chat view (phase 2) ═════════════════════
  //
  // Fold state per open chat: history window + live stitching by seq.
  //   chat.events   folded {event, view} entries in seq order
  //   chat.maxSeq   largest folded seq; live frames at or below it are dupes
  //   chat.baseSeq  smallest seq in the window (loadOlder anchor)
  //   chat.hasMore  older pages exist
  //   chat.steps    live step bubbles keyed 'turn:step'
  //   chat.cards    tool cards keyed by callId
  /** @typedef {import('../types.d.ts').ChatState} ChatState */
  /** @type {ChatState} */
  var chat = /** @type {any} */ (null)

  // #47-1: 快照本身已带全量事件，瓶颈不在数据量在 DOM——首屏只折叠尾部窗口
  // （条数计），窗口外的历史留在 chat.events 内存里，滚动近顶时按批补 fold；
  // 再配 .chat-log > * 的 content-visibility:auto 兜底离屏渲染成本。
  var FOLD_WINDOW = 200
  var FOLD_BATCH = 100

  // A chunk event past index 0 continues a step that started earlier — folding
  // from here would cut an assistant message in half. The window start walks
  // back to the step boundary (bounded, so one giant step can't drag the whole
  // history back in).
  function chunkMidEvent(/** @type {any} */ ev) {
    if (!ev) return false
    var d = ev.data || {}
    if (ev.type === 'chunkrow/text-chunks' || ev.type === 'chunkrow/reasoning-chunks') return d.index > 0
    if (ev.type === 'assistant/chunk' && d.chunk) {
      return d.chunk.index > 0 && (d.chunk.type === 'text-delta' || d.chunk.type === 'reasoning-delta')
    }
    return false
  }

  function foldWindowStart() {
    var start = Math.max(0, chat.events.length - FOLD_WINDOW)
    // 回退不设上限（复核发现：超窗 step 只显示尾部 400 条分片，正文声称的
    // 「不截断」与上限矛盾）——超长 step 整段折入，接受一次性渲染成本。
    while (start > 0 && chunkMidEvent(chat.events[start] && chat.events[start].event)) start--
    return start
  }

  // Every node folded from an event enters the log through here: while a
  // history batch is being folded backwards (foldBack / loadOlder), nodes
  // insert before chat.foldBefore instead of appending — the 7 former
  // appendChild calls (separators, live bubbles, tool cards, user messages,
  // compaction notes, the thinking row) would otherwise drop live chunks and
  // anchors at the tail, out of order. The older button and the empty note
  // are structural: both are written only while no batch is in progress.
  function logAppend(/** @type {HTMLElement} */ node) {
    if (chat.foldBefore) chat.log.insertBefore(node, chat.foldBefore)
    else chat.log.appendChild(node)
  }

  // 折出可见消息后空态行就没有存在意义。页首不是 user 时走不到 user/message
  // 分支里的摘除逻辑（复核发现：分页两条 assistant 开头，空态行留在消息下面），
  // 每批折叠完统一到这里处理；空态行若正当前插锚点，先把锚点挪到下一节点。
  function dropEmptyNote() {
    var en = chat.log.querySelector('.empty-note')
    if (!en || !chat.log.querySelector('.msg')) return
    if (chat.foldBefore === en) chat.foldBefore = /** @type {any} */ (en.nextElementSibling)
    en.remove()
  }

  function textOfBlocks(/** @type {any} */ content) {
    if (typeof content === 'string') return content
    if (!content || !content.length) return ''
    var out = []
    for (var i = 0; i < content.length; i++) {
      var b = content[i]
      if (b && b.type === 'text' && b.text) out.push(b.text)
    }
    return out.join('\n')
  }
  function reasoningOfBlocks(/** @type {any} */ content) {
    if (!content || !content.length) return ''
    var out = []
    for (var i = 0; i < content.length; i++) {
      var b = content[i]
      if (b && b.type === 'reasoning' && b.text) out.push(b.text)
    }
    return out.join('\n')
  }
  /** @param {any} content @returns {any[]} */
  function fileBlocksOf(/** @type {any} */ content) {
    if (!content || !content.length) return []
    var out = []
    for (var i = 0; i < content.length; i++) {
      var b = content[i]
      if (b && b.type === 'file') out.push(b)
    }
    return out
  }
  /** @param {any[]} files @returns {string} */
  function userFileLabel(files) {
    var names = []
    for (var i = 0; i < files.length; i++) {
      var b = files[i] || {}
      var name = b.name || b.fileName || b.filename
      if (typeof name === 'string' && name) names.push(name)
    }
    if (names.length) return names.join('\n')
    return T.attachTitle
  }

  // ━━━━━━━━━━━━━━━━━━━━━━ 交互层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【聊天滚动跟随】
  // ── scroll follow (stick-to-bottom) ────────────────────────
  // A distance threshold alone loses the chase during fast streams: one big
  // delta pushes content past the threshold and following stops mid-answer.
  // Instead keep an explicit intent flag: programmatic scrolls never clear it,
  // only a real upward gesture does; coming back near the bottom re-arms it.
  function gapToBottom(/** @type {any} */ box) {
    return box.scrollHeight - box.scrollTop - box.clientHeight
  }
  // 用户声明「减少动态效果」时，回底是定位操作不是动画：立即跳到底，
  // 不做 smooth 滚动（流式期间被 smooth 拖着走，等待更久）。
  function prefersReducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    } catch (/** @type {any} */ e) { return false }
  }
  // 贴底后的布局稳定复查：content-visibility:auto 的消息在真正滚进视口前按
  // contain-intrinsic-size（64px）占位计高，刚追加或刚重画时 scrollHeight 偏小；
  // 设过一次 scrollTop 后浏览器不会因为内容变高再补滚动事件，所以由这里逐帧
  // 复查高度，直到连续几帧不变；用户上滑把 stick 置假就立刻收手。
  var PIN_STABLE_FRAMES = 4
  var PIN_MAX_FRAMES = 120
  /** @type {number} */
  var pinSeq = 0
  /** @param {any} box */
  function settleBottom(box) {
    var seq = ++pinSeq
    var lastH = -1
    var stable = 0
    var frames = 0
    function step() {
      if (seq !== pinSeq) return
      if (!chat || chat.box !== box || chat.stick === false) return
      var h = box.scrollHeight
      if (h !== lastH) {
        lastH = h
        stable = 0
        chat.ignoreScrollUntil = Date.now() + 180
        box.scrollTop = h
      } else {
        stable++
      }
      frames++
      if (stable < PIN_STABLE_FRAMES && frames < PIN_MAX_FRAMES) requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }
  /** @type {any} */
  var chatLogObserver = null
  // content-visibility 的排版（以及晚到的字体、图片）会让高度在复查窗口之外又变；
  // 挂 ResizeObserver 兜底：高度一变，只要还处于贴底意图就重新贴底；用户上滑后
  // stick=false 不打扰。（jsdom 没有 ResizeObserver，按能力检测跳过。）
  /** @param {any} log */
  function observeChatLog(log) {
    if (typeof ResizeObserver !== 'function') return
    if (!chatLogObserver) {
      chatLogObserver = new ResizeObserver(function () {
        if (!chat || !chat.box || chat.stick === false) return
        scrollBottom(chat.box)
      })
    }
    chatLogObserver.disconnect()
    chatLogObserver.observe(log)
  }
  /** @param {any} box @param {any} [smooth] */
  function scrollBottom(box, smooth) {
    if (!box) return
    if (chat) chat.ignoreScrollUntil = Date.now() + 180
    if (smooth && !prefersReducedMotion() && box.scrollTo) box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
    else box.scrollTop = box.scrollHeight
    settleBottom(box)
  }
  function maybeScroll(/** @type {any} */ box) {
    if (!box || !chat || chat.stick === false) return
    scrollBottom(box)
  }
  function paintJump() {
    if (!chat || !chat.jump) return
    var on = chat.stick === false && gapToBottom(chat.box) > 160
    chat.jump.classList.toggle('on', on)
    positionJump()
  }
  // The jump button is fixed above the composer; its height changes with
  // attachments and multi-line drafts, so the old fixed 102px could overlap
  // the input row. Re-anchor to the real composer top after every growth.
  function positionJump() {
    if (!chat || !chat.jump) return
    var composer = document.querySelector('.composer')
    if (!composer) { chat.jump.style.bottom = '102px'; return }
    var top = composer.getBoundingClientRect().top
    var bottom = document.documentElement.clientHeight - Math.round(top) + 8
    chat.jump.style.bottom = (top > 0 && isFinite(bottom) ? bottom : 102) + 'px'
  }
  function onChatScroll() {
    if (!chat || !chat.box) return
    if (Date.now() < (chat.ignoreScrollUntil || 0)) return
    chat.stick = gapToBottom(chat.box) < 48
    paintJump()
    // #47-1: 滚近顶部时把内存里未折叠的历史补一批进来（约 1.5 屏内）。
    // 程序回底不会落到这里：scrollBottom 设了 ignoreScrollUntil。
    var edge = Math.max(600, chat.box.clientHeight * 1.5)
    if (chat.box.scrollTop < edge) foldBack(FOLD_BATCH)
  }

  // ━━━━━━━━━━━━━━━━━━━━━━ 视图层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【流式步骤气泡与工具卡】
  function stepKey(/** @type {any} */ turn, /** @type {any} */ step) { return turn + ':' + step }

  // Create or reuse the live assistant bubble for one step.
  function stepBubble(/** @type {any} */ turn, /** @type {any} */ step, /** @type {any} */ time) {
    var key = stepKey(turn, step)
    var st = chat.steps[key]
    if (st) return st
    if (typeof time === 'number') anchorTime(time)
    var node = el('div', 'msg assistant live')
    var body = el('div', 'md')
    node.appendChild(body)
    logAppend(node)
    st = { node: node, body: body, texts: Object.create(null), reasoning: Object.create(null), reasonEl: null, raf: 0 }
    chat.steps[key] = st
    // S10: 首个助手字节落地——assistant/chunk 与 assistant/message 都
    // 汇聚到这一步，置位后占位即可回收（live 与历史重放同路）。
    // #47-2: 历史重放不写实时态——旧历史的助手字节不得回收当前占位。
    if (!chat.replaying) {
      chat.sawAssistantThisTurn = true
      refreshThinking()
    }
    return st
  }

  function liveText(/** @type {any} */ st) {
    var idx = Object.keys(st.texts).sort(function (a, b) { return Number(a) - Number(b) })
    var out = []
    for (var i = 0; i < idx.length; i++) out.push(st.texts[idx[i]])
    return out.join('')
  }
  function liveReasoning(/** @type {any} */ st) {
    var idx = Object.keys(st.reasoning).sort(function (a, b) { return Number(a) - Number(b) })
    var out = []
    for (var i = 0; i < idx.length; i++) out.push(st.reasoning[idx[i]])
    return out.join('')
  }

  // D2: deltas arrive in bursts; coalesce live repaints to one per animation
  // frame so long streams do not re-parse the whole text (renderMd + innerHTML)
  // on every delta — O(n²) on mobile otherwise. The final message still
  // renders once, in finalizeStep.
  function paintLiveStep(/** @type {any} */ st) {
    if (st.raf) return // a repaint is already scheduled; it will pick up all buffered deltas
    st.raf = requestAnimationFrame(function () {
      st.raf = 0
      paintLiveStepNow(st)
    })
  }
  function paintLiveStepNow(/** @type {any} */ st) {
    // Same markdown pipeline as the final message (html:false, validateLink),
    // so literals like **bold** don't flash raw and get replaced wholesale on
    // finalize. The raw-text fallback (markdown-it unavailable) keeps
    // pre-wrap via the .raw class; the markdown path drops it so soft
    // newlines collapse exactly like the final render.
    var txt = liveText(st)
    var html = renderMd(txt)
    if (html) {
      st.body.classList.remove('raw')
      st.body.innerHTML = html
    } else {
      st.body.classList.add('raw')
      st.body.textContent = txt
    }
    var r = liveReasoning(st)
    if (r) {
      if (!st.reasonEl) {
        var det = el('details', 'reasoning')
        det.appendChild(el('summary', null, T.thinkingLive))
        st.reasonEl = el('div', 'reasoning-body')
        det.appendChild(st.reasonEl)
        st.node.insertBefore(det, st.body)
        st.reasonDet = det
      }
      st.reasonEl.textContent = r
    }
    syncStepChrome(st, liveText(st), !!r)
  }

  /**
   * Steps that carried only reasoning (or only tool calls) would otherwise
   * show an empty assistant body hanging under the reasoning fold — that is
   * the blank gap users see between two collapsed "思考过程" rows. `bare`
   * hides the markdown body when there is nothing to show but the fold
   * (assistant messages carry no bubble chrome since S3 made them full-width);
   * `empty` removes the node entirely when neither text nor reasoning exists.
   */
  function syncStepChrome(/** @type {any} */ st, /** @type {any} */ text, /** @type {any} */ hasReason) {
    st.node.classList.toggle('bare', !text && hasReason)
    st.node.classList.toggle('empty', !text && !hasReason)
  }

  function finalizeStep(/** @type {any} */ turn, /** @type {any} */ step, /** @type {any} */ message, /** @type {any} */ interrupted, /** @type {any} */ time) {
    var key = stepKey(turn, step)
    var st = chat.steps[key]
    if (!st) st = stepBubble(turn, step, time)
    // Drop any coalesced repaint still pending, or it would overwrite the
    // authoritative final render one frame later.
    if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0 }
    var text = textOfBlocks(message && message.content)
    var reason = reasoningOfBlocks(message && message.content)
    var html = text ? renderMd(text) : null
    if (html) { st.body.innerHTML = html; st.body.classList.remove('raw') }
    else { st.body.textContent = text; st.body.classList.toggle('raw', !!text) } // 渲染器缺席时沿用 live 的纯文本 pre-wrap
    if (reason) {
      // 思考折叠首次用到时才建（生成中可能已用「思考中」标题建过）；定稿后由这里接管。
      var rEl = st.reasonEl
      if (!rEl) {
        var det = el('details', 'reasoning')
        det.appendChild(el('summary', null, T.thinking))
        rEl = /** @type {HTMLElement} */ (el('div', 'reasoning-body'))
        det.appendChild(rEl)
        st.node.insertBefore(det, st.body)
        st.reasonDet = det
        st.reasonEl = rEl
      } else if (st.reasonDet) {
        var sum = st.reasonDet.querySelector('summary')
        if (sum) sum.textContent = T.thinking
      }
      rEl.textContent = reason
    }
    st.node.classList.remove('live')
    syncStepChrome(st, text, !!reason)
    if (interrupted) st.node.appendChild(el('div', 'stopped', T.stopped))
    delete chat.steps[key]
  }

  function argsSummary(/** @type {any} */ name, /** @type {any} */ argsStr) {
    var a
    try { a = JSON.parse(argsStr) } catch (e) { return '' }
    if (!a || typeof a !== 'object') return ''
    // terminal_send carries its command in `text`, not `command`; mirror the
    // same rule approvalArgOf uses so terminal cards are not left blank.
    var cmd = name === 'terminal_send' ? a.text : a.command
    if (typeof cmd === 'string') return cmd
    if (typeof a.path === 'string') return a.path
    if (typeof a.file_path === 'string') return a.file_path
    if (typeof a.query === 'string') return a.query
    if (typeof a.url === 'string') return a.url
    if (typeof a.pattern === 'string') return a.pattern
    return ''
  }

  function toolCard(/** @type {any} */ callId) {
    var c = chat.cards[callId]
    if (c) return c
    var node = el('div', 'tcard')
    var head = el('button', 'tc-head')
    var ico = el('span', 'tc-ico', '⚙')
    ico.setAttribute('aria-hidden', 'true')
    var nm = el('span', 'tc-name', '')
    var sum = el('span', 'tc-sum', '')
    var stEl = el('span', 'tc-st', '…')
    head.appendChild(ico); head.appendChild(nm); head.appendChild(sum); head.appendChild(stEl)
    var body = el('div', 'tc-body')
    body.hidden = true
    head.setAttribute('aria-expanded', 'false')
    head.addEventListener('click', function () {
      body.hidden = !body.hidden
      head.setAttribute('aria-expanded', body.hidden ? 'false' : 'true')
    })
    node.appendChild(head); node.appendChild(body)
    logAppend(node)
    c = { node: node, name: nm, sum: sum, st: stEl, body: body, args: '', tool: '' }
    chat.cards[callId] = c
    return c
  }

  // 展开区「参数」：字符串字段直接显示原文（编辑的 old/new 文本不转义换行），
  // 其余值按 JSON 缩进展开；解析不了的 arguments 原样显示。空对象返回 null。
  function toolArgsBox(/** @type {string} */ argsStr) {
    /** @type {any} */
    var a = null
    try { a = JSON.parse(argsStr) } catch (e) { a = null }
    if (a && typeof a === 'object' && !Array.isArray(a)) {
      var box = el('div', 'tc-args')
      var keys = Object.keys(a)
      for (var i = 0; i < keys.length; i++) {
        var v = a[keys[i]]
        if (v === undefined) continue
        var kv = el('div', 'tc-kv')
        kv.appendChild(el('span', 'tc-k', keys[i]))
        var vp = el('pre', null)
        vp.textContent = typeof v === 'string' ? v : JSON.stringify(v, null, 2)
        kv.appendChild(vp)
        box.appendChild(kv)
      }
      if (box.children.length) return box
    }
    var raw = (argsStr || '').trim()
    if (raw && raw !== '{}') {
      var pre = el('pre', null)
      pre.textContent = raw
      return pre
    }
    return null
  }

  // 工具事件可能分两笔到达（call 后有 result），也可能重放；参数区按 callId
  // 覆盖重画，结果区另画，顺序固定为「参数 → 结果」。
  function paintToolArgs(/** @type {any} */ card) {
    if (card.argNodes) {
      for (var i = 0; i < card.argNodes.length; i++) card.argNodes[i].remove()
      card.argNodes = null
    }
    var box = toolArgsBox(card.args)
    if (!box) return
    var label = el('div', 'tc-label', T.tcArgs)
    card.body.insertBefore(box, card.body.firstChild)
    card.body.insertBefore(label, card.body.firstChild)
    card.argNodes = [label, box]
  }

  // Extract the parameter line an approval may show, mirroring the official
  // client's commandOf: terminal_send reads args.text, others read args.command;
  // plus one mobile-side extra — a path/file_path line for file-touching tools.
  /** @param {string} tool @param {string} argsStr @returns {{kind:'cmd'|'file', text:string} | null} */
  function approvalArgOf(tool, argsStr) {
    /** @type {any} */
    var a
    try { a = JSON.parse(argsStr) } catch (e) { return null }
    if (!a || typeof a !== 'object') return null
    var cmd = tool === 'terminal_send' ? a.text : a.command
    if (typeof cmd === 'string' && cmd) return { kind: 'cmd', text: cmd }
    if (typeof a.path === 'string' && a.path) return { kind: 'file', text: a.path }
    if (typeof a.file_path === 'string' && a.file_path) return { kind: 'file', text: a.file_path }
    return null
  }

  function paintToolResult(/** @type {any} */ card, /** @type {any} */ text, /** @type {any} */ isError) {
    card.st.textContent = isError ? '✗' : '✓'
    card.st.classList.add(isError ? 'bad' : 'ok')
    card.node.classList.add(isError ? 'bad' : 'done')
    var t = (text || '').trim()
    if (t.length > 4000) t = t.slice(0, 4000) + '\n…'
    if (t) {
      if (card.resNodes) {
        for (var i = 0; i < card.resNodes.length; i++) card.resNodes[i].remove()
      }
      var label = el('div', 'tc-label', T.tcResult)
      var pre = el('pre', 'tc-result')
      pre.textContent = t
      card.body.appendChild(label)
      card.body.appendChild(pre)
      card.resNodes = [label, pre]
    }
  }

  // 【事件折叠与整树渲染】
  // Fold one entry (history {event, view} or live mux frame) into the DOM.
  function turnErrorText(/** @type {any} */ reason) {
    var raw = reason && reason.error && reason.error.message
    if (typeof raw !== 'string' || !raw.trim()) return T.unknownError
    var text = raw.trim()
    var status = ''
    var m = /^(\d{3}):\s*([\s\S]+)$/.exec(text)
    if (m) { status = m[1]; text = m[2].trim() }
    for (var i = 0; i < 4; i++) {
      var parsed = null
      try { parsed = JSON.parse(text) } catch (e) { break }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) break
      var next = ''
      if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') next = parsed.error.message
      else if (typeof parsed.message === 'string') next = parsed.message
      if (!next) break
      next = next.trim()
      if (next.indexOf('data:') === 0) next = next.slice(5).trim()
      if (!next) break
      text = next
    }
    if (text.charAt(0) === '{') return raw.trim()
    return (status ? status + ' ' : '') + text
  }

  function foldEvent(/** @type {any} */ entry) {
    var ev = entry && entry.event ? entry.event : entry
    if (!ev || !ev.type) return
    var d = ev.data || {}
    switch (ev.type) {
      // rc.1 历史打包行：text/reasoning 增量按 run 打包（seq0 起连续成员共享
      // index），展开等价于逐条 delta 落进同一个 step 泡。tool-call-chunks
      // 不用展开——工具卡片由独立的 tool/call 事件携带。
      case 'chunkrow/text-chunks': {
        var stp = stepBubble(d.turn, d.step, ev.time)
        stp.texts[d.index] = (stp.texts[d.index] || '') + (d.texts || []).join('')
        paintLiveStep(stp)
        break
      }
      case 'chunkrow/reasoning-chunks': {
        var str = stepBubble(d.turn, d.step, ev.time)
        str.reasoning[d.index] = (str.reasoning[d.index] || '') + (d.texts || []).join('')
        paintLiveStep(str)
        break
      }
      case 'chunkrow/tool-call-chunks': break
      case 'user/message': {
        // Only human prompts render as bubbles. Injected context (runtime
        // snapshots, policy notices, AGENTS.md, cron notices) carries
        // source.kind 'plugin' — showing it as a user bubble both leaks
        // internals and breaks the user/assistant visual split.
        var kind = d.source && d.source.kind
        if (kind && kind !== 'user') break
        // S10: 历史里没有 turn/* 标记也能对上——真人消息即新回合，
        // 重置本回合标志，后续回合占位才能再次出现。
        // #47-2: 历史重放不写实时态（标志与滚动跟随都归尾部真实状态）。
        if (!chat.replaying) chat.sawAssistantThisTurn = false
        var ut = textOfBlocks(d.content)
        var files = fileBlocksOf(d.content)
        // A file-only prompt is valid from the composer (no text block); render
        // its file blocks as a user row instead of dropping the whole turn.
        var display = ut
        if (files.length) display = (ut ? ut + '\n' : '') + userFileLabel(files)
        if (display) {
          var en = chat.box.querySelector('.empty-note')
          if (en) {
            // #47-2: 空态行若正充当前插锚点（翻页/补 fold 批的首个节点），锚点先
            // 顺移到它的下一位——摘掉之后 insertBefore 再引用它会抛 NotFoundError。
            if (chat.foldBefore === en) chat.foldBefore = /** @type {any} */ (en.nextElementSibling)
            en.remove()
          }
          var ts = typeof ev.time === 'number' ? ev.time : null
          if (ts != null) anchorTime(ts)
          var ub = el('div', 'msg user', display)
          if (ts != null) ub.appendChild(el('span', 'mt', Time.fmtHM(ts)))
          logAppend(ub)
          if (!chat.replaying) maybeScroll(chat.box)
        }
        break
      }
      case 'assistant/chunk': {
        var c = d.chunk
        if (!c) break
        var st = stepBubble(d.turn, d.step, ev.time)
        if (c.type === 'text-delta') {
          st.texts[c.index] = (st.texts[c.index] || '') + c.text
          paintLiveStep(st)
          if (!chat.replaying) maybeScroll(chat.box)
        } else if (c.type === 'reasoning-delta') {
          st.reasoning[c.index] = (st.reasoning[c.index] || '') + c.text
          paintLiveStep(st)
          if (!chat.replaying) maybeScroll(chat.box)
        }
        break
      }
      case 'assistant/message': {
        finalizeStep(d.turn, d.step, d.message, d.interrupted, ev.time)
        if (!chat.replaying) maybeScroll(chat.box)
        break
      }
      case 'tool/call': {
        var card = toolCard(d.callId)
        card.name.textContent = asString(d.name)
        card.tool = asString(d.name)
        card.args = d.arguments || ''
        card.sum.textContent = argsSummary(d.name, card.args)
        paintToolArgs(card)
        break
      }
      case 'tool/result': {
        // 0.3: the tool result message keeps toolCallId on the message itself and
        // its text blocks directly in message.content; 0.2 nested them under
        // content[0] (ToolResultBlock). Accept both shapes — reading only the old
        // one left every card on 0.3 stuck at '…' with an empty expanded body.
        var tmsg = d.message || {}
        var blocks = tmsg.content
        var rb = blocks && blocks[0]
        var nested = !!(rb && rb.toolCallId != null)
        var bid = tmsg.toolCallId != null ? tmsg.toolCallId : (nested ? rb.toolCallId : null)
        if (bid == null) break
        var isErr = !!d.error || !!tmsg.isError || (nested && !!rb.isError)
        var rc = toolCard(bid)
        paintToolResult(rc, textOfBlocks(nested ? rb.content : blocks), isErr)
        if (!chat.replaying) maybeScroll(chat.box)
        break
      }
      case 'session/title': {
        // #47-2: 旧历史里的标题不得覆写当前会话标题（快照 projections 与
        // live 标题才是最新值），重放路径整个跳过。
        if (!chat.replaying && d.title && chat.id) {
          state.titles[chat.id] = d.title
          var h1 = document.querySelector('.hd h1')
          if (h1) h1.textContent = d.title
        }
        break
      }
      case 'compaction/summary': {
        logAppend(el('div', 'chatnote', T.compacted))
        break
      }
      case 'turn/start': {
        // #47-2: 历史里的回合边界不重放实时态——running 与输入区按钮是
        // 尾部真实状态，旧历史的 turn/* 不得改写。
        if (!chat.replaying) {
          // S10: 新回合从零起算——上一回合的助手消息不再压制占位。
          chat.sawAssistantThisTurn = false
          applyChatRunning(true)
          paintComposer()
        }
        break
      }
      case 'turn/end': {
        var reason = d.reason
        if (reason && reason.kind === 'error') {
          var errNote = el('div', 'chatnote chatnote-error', T.turnError + turnErrorText(reason))
          logAppend(errNote)
          if (!chat.replaying) maybeScroll(chat.box)
        }
        if (!chat.replaying) {
          applyChatRunning(false)
          paintComposer()
        }
        break
      }
      default: break // step markers, request/*, todo/write: not rendered
    }
  }

  /**
   * A static history replay feeds `chunkrow/*` frames through paintLiveStep(),
   * which paints plain text while streaming. Once the replay is done the text
   * is final, so upgrade the replayed bubbles to markdown in one pass instead
   * of leaving `**`/`##` literals on screen.
   *
   * #47-2: only steps created by the batch just folded (`keysBefore` holds the
   * keys that existed before it) — the full set would also strip `.live` from
   * a bubble that is streaming right now. Pending rAF repaints of upgraded
   * steps are cancelled: this pass writes the authoritative final render.
   */
  function renderHistoricalSteps(/** @type {string[]} */ keysBefore) {
    var keys = Object.keys(chat.steps)
    for (var i = 0; i < keys.length; i++) {
      if (keysBefore.indexOf(keys[i]) >= 0) continue
      var st = chat.steps[keys[i]]
      if (!st || !st.body) continue
      if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0 }
      var text = liveText(st)
      var reason = liveReasoning(st)
      if (reason && !st.reasonEl) {
        // 历史定稿的思考折叠：首建时即用定稿标题（「思考过程」），与
        // finalizeStep 的接管语义一致，不留「思考中…」标题在历史泡上。
        var det = el('details', 'reasoning')
        det.appendChild(el('summary', null, T.thinking))
        st.reasonEl = el('div', 'reasoning-body')
        det.appendChild(st.reasonEl)
        st.node.insertBefore(det, st.body)
        st.reasonDet = det
      }
      if (reason && st.reasonEl) st.reasonEl.textContent = reason
      syncStepChrome(st, text, !!st.reasonEl)
      if (text) {
        var html = renderMd(text)
        if (html) { st.body.innerHTML = html; st.body.classList.remove('raw') }
        else { st.body.classList.add('raw'); st.body.textContent = text } // rAF 已取消，纯文本回落由这里兜底
      }
      st.node.classList.remove('live')
    }
  }

  function fullRenderChat() {
    chat.log.textContent = ''
    chat.steps = Object.create(null)
    chat.cards = Object.create(null)
    chat.lastAnchor = null
    // S10: 整树重建后按事件重放还原本回合标志——起算前先清零，
    // 历史（含压缩页）里的真人消息与助手输出会各自落位。
    chat.sawAssistantThisTurn = false
    chat.maxSeq = chat.cursor || 0
    // 重连重建时旧按钮节点已随整树移除，引用一并作废。
    chat.olderBtn = null
    // #47-1: 只折叠尾部窗口，窗口外的历史留在内存（foldStart 记下标），
    // 滚动近顶按批补 fold；「加载更早」只在积压清完后出现（foldStart===0），
    // 否则分页取回的新页会插到未折叠积压上方，顺序错乱。
    chat.foldStart = foldWindowStart()
    if (chat.hasMore && chat.foldStart === 0) {
      var older = el('button', 'older', T.loadOlder)
      older.addEventListener('click', loadOlder)
      chat.log.appendChild(older)
      chat.olderBtn = older
    }
    chat.replaying = true
    for (var i = 0; i < chat.events.length; i++) {
      var ev = chat.events[i] && chat.events[i].event
      // maxSeq 必须遍历全量 events 求最大：窗口外的旧事件也要算，否则
      // live 去重会漏、旧事件会被当新事件重放。
      if (ev && typeof ev.seq === 'number' && ev.seq > chat.maxSeq) chat.maxSeq = ev.seq
      if (i >= chat.foldStart) foldEvent(chat.events[i])
    }
    chat.replaying = false
    chat.foldBefore = null
    // 重放时 stepBubble 跳过置位，sawAssistantThisTurn 仍为清零态；running
    // 会话重进时 refreshThinking 靠它决定是否补「思考中」占位（复核发现：
    // 快照里已有助手输出仍显示占位）。从尾部推导：最后一条 user/turn-start
    // 之后有 assistant 输出就置真。
    chat.sawAssistantThisTurn = assistantAfterLastUserTurn()
    renderHistoricalSteps([])
    refreshThinking()
    scrollBottom(chat.box)
  }

  // 尾部扫描「当前回合是否已有助手输出」：从最后一条真人 user/message 或
  // turn/start 起算，其后任何 assistant 消息、分片或打包历史 chunkrow 都算
  // （二审发现：chunkrow 同样走 stepBubble，漏了会在 running 重进时误补占位）；
  // 注入上下文的 user/message（source.kind=plugin）不是回合边界，不停扫
  // （assistant 输出夹在注入上下文后面同样成立）；tool/系统事件不停扫。
  function assistantAfterLastUserTurn() {
    for (var i = chat.events.length - 1; i >= 0; i--) {
      var ev = chat.events[i] && chat.events[i].event
      if (!ev) continue
      var t = ev.type
      if (t === 'assistant/message' || t === 'assistant/chunk' || t === 'chunkrow/text-chunks' || t === 'chunkrow/reasoning-chunks') return true
      if (t === 'turn/start') return false
      if (t === 'user/message') {
        var d = /** @type {any} */ (ev.data || {})
        var kind = d.source && d.source.kind
        if (!kind || kind === 'user') return false
        continue
      }
    }
    return false
  }

  /**
   * #47-1: 折叠 [start, foldStart) 的一批历史事件并前插。用户滚到近顶时
   * 由 onChatScroll 调用；批内走 replaying 守卫（不写实时态、不跟随滚动），
   * 结束后按 scrollHeight 差补偿 scrollTop，视口内容原地不动。
   */
  function foldBack(/** @type {number} */ count) {
    if (!chat || chat.foldStart <= 0) return
    var end = chat.foldStart
    var start = Math.max(0, end - count)
    while (start > 0 && chunkMidEvent(chat.events[start] && chat.events[start].event)) start--
    if (start >= end) return
    /** @type {any} */ var firstFolded = chat.log.firstElementChild
    var keysBefore = Object.keys(chat.steps)
    // 复核发现（#47-1 二轮）：补偿用的 scrollHeight 差在 content-visibility 下
    // 会被占位估值带偏——新折的历史节点从未渲染，按 64px 占位计高，真实渲染
    // 后（长消息 ~180px）视口会跳一截，批越大跳得越多。量测与补偿全程挂
    // measure（fillViewport 同款：按真实尺寸渲染），oldH 与补偿用同一基准，
    // 视口才真的原地不动。
    // measure 只摘自己挂的那层：fillViewport 判定「是否不足一屏」期间外层已
    // 挂着 measure，foldBack 再挂/再摘会让外层第二轮 while 判定退回 CV 占位
    // 高度，误判「已经可滚动」提前停住（复核发现，尾部无可视消息时积压不可达）。
    var ownedMeasure = !chat.log.classList.contains('measure')
    chat.log.classList.add('measure')
    var oldH = chat.box.scrollHeight
    var oldTop = chat.box.scrollTop
    try {
      chat.foldBefore = firstFolded
      chat.replaying = true
      for (var i = start; i < end; i++) foldEvent(chat.events[i])
      chat.replaying = false
      dropEmptyNote()
      chat.foldBefore = null
      chat.foldStart = start
      renderHistoricalSteps(keysBefore)
      // 积压清完且还有更早的分页时，「加载更早」从这里开始接管。
      if (start === 0 && chat.hasMore && !chat.olderBtn) {
        var older = el('button', 'older', T.loadOlder)
        older.addEventListener('click', loadOlder)
        chat.log.insertBefore(older, chat.log.firstChild)
        chat.olderBtn = older
      }
      refixBoundaryAnchor(firstFolded, end)
      refreshThinking()
      // 程序滚动不改变 stick 意图，也不触发误判。
      chat.ignoreScrollUntil = Date.now() + 180
      chat.box.scrollTop = chat.box.scrollHeight - oldH + oldTop
    } finally {
      if (ownedMeasure) chat.log.classList.remove('measure')
    }
  }

  /**
   * #47-1: 尾部窗口折出来的内容不足一屏时没有滚动条，而补 fold 只由滚动触发，
   * 更早的历史就到不了（尾部全是注入上下文时，屏上只有空态行）。首屏渲染后
   * 内容仍不足一屏且还有未折叠的积压，就继续按批补，直到出现滚动条或积压
   * 补完为止；每批照常补偿 scrollTop，视口停在底部不动。
   *
   * content-visibility:auto 下还没渲染过的节点按占位估值计高，短消息会被高估——
   * 刚重排完就量，会把「不足一屏」误判成「已经可滚动」。判定期间挂上 measure，
   * 让日志里的节点按真实尺寸渲染，量完放开。
   */
  function fillViewport() {
    if (!chat || !chat.box) return
    chat.log.classList.add('measure')
    try {
      while (chat.foldStart > 0 && chat.box.scrollHeight <= chat.box.clientHeight) {
        var before = chat.foldStart
        foldBack(FOLD_BATCH)
        if (chat.foldStart === before) return
      }
    } finally {
      chat.log.classList.remove('measure')
    }
  }

  /**
   * #47-2: 前插批完成后，重判「本批末条 ↔ 原有首条」边界的时间分隔锚。
   * 原首条前的旧锚按更早的 prev 判定，前插后作废——摘掉重算；本批的
   * lastAnchor 是批内最后一条带时间事件的时间。
   */
  function refixBoundaryAnchor(/** @type {any} */ firstFolded, /** @type {number} */ endIdx) {
    if (!chat || !firstFolded || !firstFolded.isConnected) return
    var prev = firstFolded.previousElementSibling
    if (prev && prev.classList.contains('tsep')) prev.remove()
    var tn = null
    for (var i = endIdx; i < chat.events.length; i++) {
      var ev = chat.events[i] && chat.events[i].event
      if (ev && typeof ev.time === 'number') { tn = ev.time; break }
    }
    var ta = chat.lastAnchor
    if (tn == null || ta == null) return
    if (Time.localDay(ta) !== Time.localDay(tn)) {
      firstFolded.parentNode.insertBefore(el('div', 'tsep', Time.fmtDay(tn)), firstFolded)
    } else if (tn - ta > 1800000) {
      firstFolded.parentNode.insertBefore(el('div', 'tsep', Time.fmtHM(tn)), firstFolded)
    }
  }

  // ━━━━━━━━━━━━━━━━━━━━━━ 交互层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【斜杠命令清单与描述】
  /** 内建六条的描述走 i18n（官方英文原文/中文贴意），插件自定义命令用清单原文。 */
  /** 内建六条按 definitionId 识别（scoped 同名命令会覆盖内建名，按 name 匹配会套错描述）。 */
  /** @type {Record<string, {descKey: string}>} */
  var BUILTIN_DESC = {
    '@deepseek-ai/dsh-command-goal': { descKey: 'cmdDescGoal' },
    '@deepseek-ai/dsh-plan-mode': { descKey: 'cmdDescPlan' },
    '@deepseek-ai/dsh-command-feedback': { descKey: 'cmdDescFeedback' },
    '@deepseek-ai/dsh-command-compact': { descKey: 'cmdDescCompact' },
    '@deepseek-ai/dsh-permission-presets': { descKey: 'cmdDescPermission' },
    '@deepseek-ai/dsh-session-log-export': { descKey: 'cmdDescExport' },
  }
  function commandDesc(/** @type {any} */ c) {
    var e = c.definitionId ? BUILTIN_DESC[c.definitionId] : null
    return e ? T[e.descKey] : c.description
  }
  /** 按会话拉一次命令清单；失败静默：补全不弹，行首斜杠按普通文本发送（与宿主一致）。 */
  function loadCommands(/** @type {any} */ sid) {
    if (!sid) return
    Rpc.rpc('commands/list', { agentId: sid }).then(function (list) {
      state.commands[sid] = Array.isArray(list) ? list : []
      // 清单可能晚于用户的「/」到达：补派一次 input 事件让已开输入框刷新弹层。
      if (chat && chat.id === sid && chat.input) chat.input.dispatchEvent(new Event('input', { bubbles: true }))
    }).catch(function (e) { console.warn('[commands]', e) })
  }
  // 【打开会话、分页加载与错误态】
  function openChat(/** @type {any} */ id) {
    /** @type {any} */
    var app = document.getElementById('app')
    app.textContent = ''
    var s = state.byId[id]
    var title = state.titles[id] || (s ? sessionTitle(s) : T.untitled)
    loadCommands(id)

    // 元素字段在快照或输入区建好之前为空，建好之后才会被读；类型按读的那一侧写。
    chat = /** @type {ChatState} */ (/** @type {any} */ ({
      id: id, box: null, events: [], hasMore: false, baseSeq: null, cursor: 0,
      maxSeq: 0, steps: Object.create(null), cards: Object.create(null), olderBtn: null,
      lastAnchor: null, foldStart: 0, replaying: false, foldBefore: null,
      projections: null, running: !!(s && s.running),
      stick: true, ignoreScrollUntil: 0, jump: null,
      thinking: null, sawAssistantThisTurn: false,
      app: app, s: s, followError: null, unavailable: null,
      input: null, sendBtn: null, attachRow: null, queueChip: null, queueCount: 0,
      modelBtn: null,
    }))
    // 已归档会话（入口即知）：不打开 follow 流，直接给归档提示与回列表出口。
    if (state.archived[id]) { renderChatUnavailable(); return }
    readOnEnter(id)
    var hd = renderHead(title, { back: true, menu: true, model: id })
    app.appendChild(hd)
    app.appendChild(el('div', 'loading', T.loading))
    chat.modelBtn = hd.querySelector('.hd-model')
    // rc.1: 历史+实时同源——session/follow 流首帧快照即尾部窗口，之后逐事件推送
    openFollow(id)
  }

  // follow 快照到达（首开或重连重基线）：整树重建聊天 DOM
  function onChatSnapshot() {
    var app = chat.app
    var id = chat.id
    var s = chat.s
    chat.followError = null
    chat.unavailable = null
    // cursor 是日志切点（含被打包包走的 chunk 事件），maxSeq 从切点起算防重
    if (typeof chat.cursor === 'number' && chat.cursor > chat.maxSeq) chat.maxSeq = chat.cursor
    app.textContent = ''
    var hd = renderHead(state.titles[id] || (s ? sessionTitle(s) : T.untitled), { back: true, menu: true, model: id })
    app.appendChild(hd)
    chat.modelBtn = hd.querySelector('.hd-model')
    chat.box = el('div', 'chat')
    // 会话页主体当 main（#41-3）；消息历史另设内层 .chat-log 承担 log 语义
    // （#41-4）——axe 不认同元素的多 role（"main log" 会整串失效），两个语义
    // 必须分元素。显式 aria-live=off：分片到达时逐节点播报会碎，一次性播报按
    // 裁定维持（README 已知限制）。
    chat.box.setAttribute('role', 'main')
    chat.log = el('div', 'chat-log')
    chat.log.setAttribute('role', 'log')
    chat.log.setAttribute('aria-live', 'off')
    chat.box.appendChild(chat.log)
    observeChatLog(chat.log)
    chat.box.addEventListener('scroll', onChatScroll, { passive: true })
    chat.box.addEventListener('click', onChatClick)
    app.appendChild(chat.box)
    chat.stick = true
    chat.ignoreScrollUntil = 0
    // 回到底部：44×44 命中区由按钮自身承担（fixed 钮的 ::before 外扩在真实
    // Chromium 的 hit-testing 里右/下方向不生效，实测复现过），视觉 40 圆由
    // 内部 glyph 承担，视觉尺寸不变（#34 二轮-2）。
    chat.jump = el('button', 'jump-wrap')
    var jumpGlyph = el('span', 'jump-glyph', '↓')
    jumpGlyph.setAttribute('aria-hidden', 'true')
    chat.jump.appendChild(jumpGlyph)
    chat.jump.setAttribute('aria-label', T.jumpDown)
    chat.jump.addEventListener('click', function () {
      if (!chat) return
      chat.stick = true
      scrollBottom(chat.box, true)
      paintJump()
    })
    app.appendChild(chat.jump)
    fullRenderChat()
    fillViewport()
    // System events (preset/policy/inbox) fold to nothing visible — judge
    // emptiness by rendered messages, not the raw event count.
    if (!chat.box.querySelector('.msg')) {
      // B2: centered via the .empty-note class (auto margins against the
      // flex-column .chat) instead of pinning near the top (~15%).
      chat.log.appendChild(el('div', 'chatnote empty-note', T.chatEmpty))
    }
    buildComposer(app, id)
    paintModelSeat()
    paintPendingBadge()
    maybeShowBusy()
  }

  /** 当前会话打不开的原因：归档优先，其次按错误码区分已不存在与一般失败。 @returns {'archived' | 'gone' | 'fail' | null} */
  function chatUnavailableKind() {
    if (!chat) return null
    if (state.archived[chat.id]) return 'archived'
    if (!chat.followError) return null
    var code = chat.followError.code
    return code === 'session/not-found' || code === 'subagent/not-found' ? 'gone' : 'fail'
  }

  /** 回会话列表：替换当前历史条目，系统返回键不会又落回打不开的会话。 */
  function goToList() {
    history.replaceState(null, '', '#/')
    route()
  }

  /** 会话打不开的整页提示：归档 / 已不存在 / 一般失败；都带返回会话列表。 */
  function renderChatUnavailable() {
    if (!chat || state.view !== 'chat') return
    var kind = chatUnavailableKind()
    if (!kind) return
    chat.unavailable = kind
    var app = chat.app
    app.textContent = ''
    // 冷启动深链拿不到会话标题：归档 / 已不存在用自己的状态名兜底，别顶着「新会话」。
    var title = state.titles[chat.id] || (chat.s ? sessionTitle(chat.s)
      : kind === 'archived' ? T.archived : kind === 'gone' ? T.sessionRemoved : T.untitled)
    app.appendChild(renderHead(title, { back: true, menu: true }))
    var errBox = el('div', 'err')
    errBox.appendChild(el('div', 'err-msg',
      kind === 'archived' ? T.chatArchived : kind === 'gone' ? T.chatGone : T.historyFail))
    if (kind === 'archived' || kind === 'gone') {
      errBox.appendChild(el('div', 'err-desc', kind === 'archived' ? T.chatArchivedDesc : T.chatGoneDesc))
    }
    // 弱网一次失败不该逼用户退回列表再进：一般失败就地重试，重建骨架并重开
    // follow 流（输入草稿在 state.drafts，不受重建影响）。归档与已不存在重试无意义。
    if (kind === 'fail') {
      var retry = el('button', 'err-retry', T.retry)
      retry.addEventListener('click', function () { if (chat) openChat(chat.id) })
      errBox.appendChild(retry)
    }
    var back = el('button', 'err-back', T.backToList)
    back.addEventListener('click', goToList)
    errBox.appendChild(back)
    app.appendChild(errBox)
  }

  function onFollowError(/** @type {any} */ err) {
    console.error('[follow]', err)
    if (!chat || state.view !== 'chat') return
    chat.followError = err && typeof err === 'object' ? err : { message: String(err == null ? '' : err) }
    renderChatUnavailable()
  }

  /** 基线或归档帧把当前会话标成已归档时，停流并换成归档提示（含正在看的历史）。 */
  function maybeShowArchivedChat() {
    if (state.view !== 'chat' || !chat || !state.archived[chat.id]) return
    if (chat.unavailable === 'archived') return
    closeFollow()
    renderChatUnavailable()
  }

  function loadOlder() {
    if (!chat || chat.baseSeq == null || chat.loadingOlder || !chat.cursor) return
    chat.loadingOlder = true
    var me = chat // 迟到的分页响应只许写回发起它的会话
    if (chat.olderBtn) chat.olderBtn.textContent = T.loading
    Rpc.rpc('session.events', {
      address: { kind: 'session', sessionId: chat.id },
      throughSeq: chat.cursor,
      beforeSeq: chat.baseSeq,
      maxMessages: 20,
    }).then(function (v) {
      if (chat !== me) return
      var older = Array.isArray(v && v.records) ? v.records : []
      if (older.length) {
        var ownedMeasure = !chat.log.classList.contains('measure')
        chat.log.classList.add('measure')
        var oldH = chat.box.scrollHeight
        var oldTop = chat.box.scrollTop
        chat.events = older.concat(chat.events)
        var first = older[0] && older[0].event
        chat.baseSeq = first && typeof first.seq === 'number' ? first.seq : chat.baseSeq
        chat.hasMore = !!(v && v.hasMore)
        // #47-2: 只折叠新页并前插，不再 fullRenderChat 整树重放——翻页长任务
        // 随消息总数线性增长的根源。按钮只在积压清完（foldStart===0）时存在，
        // 所以这里必然整页折叠，foldStart 保持 0。
        // 补偿期间挂 measure（同 foldBack，oldH 与补偿同基准）：CV 占位会把
        // scrollHeight 差带偏，真实渲染后视口跳一截。
        chat.lastAnchor = null
        /** @type {any} */ var firstFolded = chat.olderBtn ? chat.olderBtn.nextElementSibling : chat.log.firstElementChild
        var keysBefore = Object.keys(chat.steps)
        try {
          chat.foldBefore = firstFolded
          chat.replaying = true
          for (var i = 0; i < older.length; i++) foldEvent(older[i])
          chat.replaying = false
          dropEmptyNote()
          chat.foldBefore = null
          renderHistoricalSteps(keysBefore)
          if (!chat.hasMore && chat.olderBtn) chat.olderBtn.remove()
          refixBoundaryAnchor(firstFolded, older.length)
          refreshThinking()
          chat.box.scrollTop = chat.box.scrollHeight - oldH + oldTop
        } finally {
          if (ownedMeasure) chat.log.classList.remove('measure')
        }
      } else {
        chat.hasMore = false
        if (chat.olderBtn) chat.olderBtn.remove()
      }
    }).catch(function (e) {
      console.error('[older]', e)
      // 失败要可见：超时 rpc() 已提示过一次，其余错误就地 toast；
      // 按钮文案随即恢复，可立刻再试（loadingOlder 在下方统一复位）。
      if (chat === me && !Rpc.isRpcTimeout(e)) toast(T.historyFail)
      if (me.olderBtn) me.olderBtn.textContent = T.loadOlder
    })
      .then(function () { if (chat === me) me.loadingOlder = false })
  }

  // Live frames for the open chat: seq-dedup stitch.
  onMux('session/event', function (f) {
    if (!chat || state.view !== 'chat' || f.sessionId !== chat.id) return
    var ev = f.event
    if (!ev || typeof ev.seq !== 'number') return
    if (ev.seq <= chat.maxSeq) return
    chat.maxSeq = ev.seq
    // Keep the model in sync with the DOM: fullRenderChat() rebuilds from
    // chat.events, so live frames must land there too (loadOlder otherwise
    // drops every message received after the snapshot).
    chat.events.push({ event: ev })
    foldEvent(f)
  })

  // ═══════════════ phase 3: composer / sheets / answers ════════════════

  // 【即时提示】
  // ── toast ───────────────────────────────────────────────────
  /** @type {any} */
  var toastTimer = null
  /** @param {any} text @param {any} [kind] */
  function toast(text, kind) {
    /** @type {any} */
    var t = document.querySelector('.mtoast')
    if (!t) {
      t = el('div', 'mtoast')
      t.setAttribute('role', 'status')
      document.body.appendChild(t)
    }
    t.textContent = text
    t.classList.toggle('mtoast-error', kind === 'error')
    // 贴着输入区的上沿：附件行、队列 chip、多行输入都会把输入区撑高，固定偏移
    // 会盖住它们（刚加的附件 chip 首当其冲）。列表页没有输入区，清掉内联值，
    // 沿用样式表里的默认偏移。
    var composerEl = document.querySelector('.composer')
    if (composerEl) {
      t.style.bottom = (document.documentElement.clientHeight - Math.round(composerEl.getBoundingClientRect().top) + 8) + 'px'
    } else {
      t.style.bottom = ''
    }
    t.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(function () { t.classList.remove('show') }, 2500)
  }

  // 【弹层壳与焦点圈定】
  // ── shared modal shell（C2：六处 mask 统一收口）──────────────
  // Grabber, Escape, focus trapping (background and covered shells go
  // inert, Tab cycles inside), and focus return on close all live here;
  // call sites pass content and close semantics only.
  /** @type {any} */
  var modalStack = [] // open shells; the last entry is the interactive one

  // Bottom sheets are fixed to the layout viewport by default; with the soft
  // keyboard open that can put their bottom actions behind it. Re-anchor the
  // mask to the visual viewport and cap the sheet's height while it is open.
  /** @param {any} shell */
  function fitModalToViewport(shell) {
    if (!shell || !shell.mask) return
    var vv = window.visualViewport
    var h = vv && isFinite(vv.height) ? vv.height : window.innerHeight
    var top = vv && isFinite(vv.offsetTop) ? vv.offsetTop : 0
    if (!isFinite(h) || h <= 0) return
    shell.mask.style.top = Math.round(top) + 'px'
    shell.mask.style.height = Math.round(h) + 'px'
    shell.mask.style.bottom = 'auto'
    if (shell.box && shell.box.classList && shell.box.classList.contains('sheet')) {
      shell.box.style.maxHeight = Math.max(240, Math.round(h * 0.72)) + 'px'
    }
  }

  /** @param {any} opts { label: string, confirm: bool, maskClose: bool, onClose: fn, onEscape: fn } */
  function openModalShell(/** @type {any} */ opts) {
    var prevFocus = document.activeElement
    var mask = el('div', 'mask')
    mask.__modalMask = true
    var box = el('div', opts.confirm ? 'cs-confirm' : 'sheet')
    var content = box
    if (!opts.confirm) {
      // Bottom sheets carry a grabber strip (C1) plus an explicit close
      // button — the grabber is decorative, and Esc is keyboard-only, so
      // touch screen-reader users need a real labelled control to exit.
      // Content re-renders (textContent = '') stay inside the wrapper, so
      // the grabber and close button survive them.
      var grabber = el('div', 'sheet-grabber')
      grabber.setAttribute('aria-hidden', 'true')
      box.appendChild(grabber)
      var closeBtn = el('button', 'sheet-close', '✕')
      closeBtn.setAttribute('type', 'button')
      closeBtn.setAttribute('aria-label', T.close)
      closeBtn.addEventListener('click', function () {
        if (shell.onClose) shell.onClose()
        else modalClose(mask)
      })
      box.appendChild(closeBtn)
      content = el('div', 'sheet-content')
      box.appendChild(content)
    }
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-modal', 'true')
    // Accessible name: an explicit label lives on the box itself, so content
    // re-renders (textContent = '' — directory browser, rename, model sheet
    // refresh) cannot orphan it the way an aria-labelledby pointing into the
    // panel content could.
    if (opts.label) box.setAttribute('aria-label', asString(opts.label))
    box.tabIndex = -1
    /** @type {any} */
    var shell = { mask: mask, box: box, content: content, prevFocus: prevFocus, onClose: opts.onClose || null, onEscape: opts.onEscape || null, viewportListener: null }
    // O1: the grabber strip is a drag-to-dismiss handle; it closes through
    // the same semantics as the ✕ button and the mask tap (custom onClose
    // first, plain unmount otherwise).
    attachDragDismiss(box, function () {
      if (shell.onClose) shell.onClose()
      else modalClose(mask)
    })
    if (opts.maskClose !== false) {
      mask.addEventListener('click', function (/** @type {any} */ ev) {
        if (ev.target !== mask) return
        if (shell.onClose) shell.onClose()
        else modalClose(mask)
      })
    }
    modalStack.push(shell)
    syncModalInert()
    mask.appendChild(box)
    document.body.appendChild(mask)
    fitModalToViewport(shell)
    shell.viewportListener = function () { fitModalToViewport(shell) }
    if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
      window.visualViewport.addEventListener('resize', shell.viewportListener)
      window.visualViewport.addEventListener('scroll', shell.viewportListener)
    }
    window.addEventListener('resize', shell.viewportListener)
    // Bring keyboard/AT focus into the dialog; the panel is not a text
    // field so this does not pop the soft keyboard.
    setTimeout(function () {
      if (modalStack[modalStack.length - 1] !== shell) return
      try { box.focus({ preventScroll: true }) } catch (/** @type {any} */ e) { box.focus() }
    }, 30)
    return shell
  }

  function modalClose(/** @type {any} */ mask) {
    var idx = -1
    for (var i = 0; i < modalStack.length; i++) { if (modalStack[i].mask === mask) { idx = i; break } }
    if (idx < 0) { mask.remove(); return } // defensive: not a shell
    var shell = modalStack[idx]
    modalStack.splice(idx, 1)
    if (shell.viewportListener) {
      if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') {
        window.visualViewport.removeEventListener('resize', shell.viewportListener)
        window.visualViewport.removeEventListener('scroll', shell.viewportListener)
      }
      window.removeEventListener('resize', shell.viewportListener)
    }
    shell.mask.remove()
    // Un-inert BEFORE returning focus: focusing into a subtree that is
    // still inert is silently ignored.
    syncModalInert()
    var pf = shell.prevFocus
    if (pf && pf !== document.body && pf.isConnected) {
      try { pf.focus({ preventScroll: true }) } catch (/** @type {any} */ e) { pf.focus() }
    }
  }

  // Only the topmost shell stays interactive; everything below (covered
  // shells, the page) goes inert + aria-hidden.
  function syncModalInert() {
    var top = modalStack.length ? modalStack[modalStack.length - 1] : null
    for (var i = 0; i < modalStack.length; i++) setInertState(modalStack[i].mask, modalStack[i] !== top)
    var kids = document.body.children
    for (var k = 0; k < kids.length; k++) {
      /** @type {any} */
      var node = kids[k]
      if (node.__modalMask) continue
      // Toast 是面板打开时唯一的即时反馈（上传中、复制成功…）：别把它一起
      // inert/aria-hidden，否则读屏听不到。
      if (node.classList && node.classList.contains('mtoast')) continue
      setInertState(node, !!top)
    }
  }

  /** @param {any} node @param {any} off */
  function setInertState(node, off) {
    if (off) { node.inert = true; node.setAttribute('aria-hidden', 'true') }
    else { node.inert = false; node.removeAttribute('aria-hidden') }
  }

  document.addEventListener('keydown', function (/** @type {any} */ ev) {
    if (!modalStack.length) return
    var shell = modalStack[modalStack.length - 1]
    if (ev.key === 'Escape') {
      ev.preventDefault()
      // onEscape：有分层内容的壳用它只退一层；没有则与关闭按钮同路。
      if (shell.onEscape) shell.onEscape()
      else if (shell.onClose) shell.onClose()
      else modalClose(shell.mask)
      return
    }
    if (ev.key !== 'Tab') return
    var focusables = []
    var nodes = shell.box.querySelectorAll('button, [href], input, select, textarea, [tabindex]')
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i]
      if (n.tabIndex < 0 || n.disabled || n.getAttribute('aria-hidden') === 'true') continue
      if (!(n.offsetWidth || n.offsetHeight || n.getClientRects().length)) continue
      focusables.push(n)
    }
    if (!focusables.length) {
      ev.preventDefault()
      try { shell.box.focus({ preventScroll: true }) } catch (/** @type {any} */ e) { shell.box.focus() }
      return
    }
    var first = focusables[0]
    var last = focusables[focusables.length - 1]
    var active = document.activeElement
    var inside = !!active && active !== shell.box && shell.box.contains(active)
    if (ev.shiftKey) {
      if (!inside || active === first) { ev.preventDefault(); last.focus() }
    } else {
      if (!inside || active === last) { ev.preventDefault(); first.focus() }
    }
  })

  // 【通用底部面板】
  // ── generic bottom sheet ────────────────────────────────────
  /** @type {any} */
  var sheetEl = null
  var sheetOpenedAt = 0
  function closeSheet() {
    if (sheetEl) {
      // 落定中途关面板的清理钩子（创建面板登记：取消时归档空会话）。
      var cancel = sheetEl.__sheetCancel
      sheetEl.__sheetCancel = null
      if (cancel) cancel()
      modalClose(sheetEl); sheetEl = null
    }
  }
  function openSheet(/** @type {any} */ build, /** @type {any} */ label) {
    closeSheet()
    var shell = openModalShell({
      label: label,
      onClose: closeSheet,
      maskClose: false,
      // Esc 只退一层：内容若是二级页（renderFontSheet 在 .sheet-content 上登记
      // __sheetBack），先回上一页；关闭按钮与背景点击仍是整页关闭。
      onEscape: function () {
        var back = shell.content.__sheetBack
        if (back) back()
        else closeSheet()
      },
    })
    sheetOpenedAt = Date.now()
    shell.mask.addEventListener('click', function (/** @type {any} */ ev) {
      // The synthesized click trailing a long-press lands on the mask at the
      // press point — swallow it or the sheet would close on finger lift.
      if (Date.now() - sheetOpenedAt < 500) return
      if (ev.target === shell.mask) closeSheet()
    })
    sheetEl = shell.mask
    build(shell.content)
    return shell.content
  }

  // 【输入区与发送】
  // ── composer ────────────────────────────────────────────────
  // chat.composer fields live on the chat object: input, sendBtn, queueChip,
  // modelBtn, queueCount, running.
  // S10: turn/start 到首个助手字节之间，界面过去唯一的动静是发送钮变 ■，
  // 看起来像没反应。running 且本回合还没有任何助手消息时显示一行「思考中…」
  // 三点占位（文案复用思考折叠的 thinkingLive 词条；reduced-motion 下静态），
  // 助手消息落地或回合结束即回收。判据是 sawAssistantThisTurn 标志而非
  // DOM——按「整个会话」查历史会在第二回合起恒假，占位就再也出不来；
  // 标志随真人消息/turn/start 归零、随助手字节置位，重放路径同路复原。
  function refreshThinking() {
    if (!chat || !chat.box) return
    var want = !!chat.running && !chat.sawAssistantThisTurn
    if (want) {
      if (!chat.thinking || !chat.thinking.isConnected) {
        var thinkRow = el('div', 'thinking')
        thinkRow.setAttribute('role', 'status')
        var dots = el('span', 'dots')
        dots.setAttribute('aria-hidden', 'true')
        dots.appendChild(el('i'))
        dots.appendChild(el('i'))
        dots.appendChild(el('i'))
        thinkRow.appendChild(dots)
        thinkRow.appendChild(el('span', 'thinking-text', T.thinkingLive))
        logAppend(thinkRow)
        chat.thinking = thinkRow
        maybeScroll(chat.box)
      }
    } else if (chat.thinking) {
      if (chat.thinking.isConnected) chat.thinking.remove()
      chat.thinking = null
    }
  }
  function paintComposer() {
    if (!chat || !chat.sendBtn) return
    var hasText = chat.input && chat.input.value.trim().length > 0
    var hasAttach = !!(chat.id && attachList(chat.id).length)
    if (chat.running) {
      // 停止钮由字形 ■ 换成 SVG（#34-6）：textContent 赋值顺带清掉旧节点。
      chat.sendBtn.textContent = ''
      chat.sendBtn.appendChild(Icons.stopIcon())
      chat.sendBtn.setAttribute('aria-label', T.stop)
      chat.sendBtn.disabled = false
      chat.sendBtn.classList.add('stopping')
    } else {
      chat.sendBtn.textContent = '↑'
      chat.sendBtn.setAttribute('aria-label', T.send)
      chat.sendBtn.disabled = !hasText && !hasAttach
      chat.sendBtn.classList.remove('stopping')
    }
    if (chat.queueChip) {
      chat.queueChip.hidden = !chat.queueCount
      if (chat.queueCount) chat.queueChip.textContent = chat.queueCount + T.queued
    }
    refreshThinking()
  }

  // 输入框随内容长高；重建（重连快照）恢复草稿时也要走同一条路径。
  function autoGrowInput(/** @type {any} */ input) {
    input.style.height = 'auto'
    // scrollHeight 不含边框，而 textarea 是 border-box：补回边框高度，
    // 否则输入框天然比内容矮 2px，右侧会常驻一条滚动条。
    input.style.height = Math.min(input.scrollHeight + input.offsetHeight - input.clientHeight, 120) + 'px'
  }

  function buildComposer(/** @type {any} */ app, /** @type {any} */ sessionId) {
    var wrap = el('div', 'composer')
    wrap.setAttribute('role', 'region')
    wrap.setAttribute('aria-label', T.composer)
    var chip = el('div', 'queue-chip')
    chip.hidden = true
    wrap.appendChild(chip)

    var attachRow = el('div', 'c-attach-row')
    attachRow.hidden = true
    wrap.appendChild(attachRow)

    var row = el('div', 'c-row')
    var attachBtn = el('button', 'c-attach')
    attachBtn.appendChild(Icons.paperclipIcon())
    attachBtn.setAttribute('aria-label', T.attach)
    attachBtn.addEventListener('click', function () { openAttachSheet(sessionId) })

    var input = el('textarea', 'c-input')
    input.rows = 1
    input.placeholder = T.placeholder
    input.setAttribute('aria-label', T.placeholder)
    // 草稿按会话留在内存：断线重连会整页重建，输入到一半的文字不能丢。
    input.value = state.drafts[sessionId] || ''
    if (input.value) autoGrowInput(input)
    input.addEventListener('input', function () {
      state.drafts[sessionId] = input.value
      autoGrowInput(input)
      paintComposer()
      positionJump()
      updateSlashPop()
    })

    // 斜杠指令补全：行首 `/token` 触发，前缀过滤；弹层浮在输入区上方。
    var slashPop = el('div', 'slash-pop')
    slashPop.style.display = 'none'
    slashPop.setAttribute('role', 'listbox')
    slashPop.setAttribute('aria-label', T.cmdListLabel)
    input.setAttribute('aria-autocomplete', 'list')
    var slashActive = 0
    /** @type {any[]} */
    var slashList = []
    function hideSlashPop() {
      slashPop.style.display = 'none'
      slashPop.innerHTML = ''
      slashActive = 0
      slashList = []
      input.removeAttribute('aria-activedescendant')
    }
    function updateSlashPop() {
      var m = /^\/([a-z0-9-]*)$/i.exec(input.value)
      var all = m ? state.commands[sessionId] || [] : []
      if (!all || !all.length) { hideSlashPop(); return }
      var q = m ? m[1].toLowerCase() : ''
      var list = q ? all.filter(function (/** @type {any} */ c) { return c.name.indexOf(q) === 0 }) : all.slice()
      if (!list.length) { hideSlashPop(); return }
      slashList = list
      slashActive = Math.min(slashActive, list.length - 1)
      slashPop.innerHTML = ''
      list.forEach(function (/** @type {any} */ c, /** @type {number} */ idx) {
        var item = el('button', 'slash-item')
        item.type = 'button'
        item.id = 'slash-item-' + idx
        item.setAttribute('role', 'option')
        item.appendChild(el('div', 'slash-name', '/' + c.name))
        item.appendChild(el('div', 'slash-desc', commandDesc(c)))
        if (c.input && c.input.hint) item.appendChild(el('div', 'slash-hint', c.input.hint))
        // 桌面鼠标按下不夺输入框焦点；触屏不拦 touchstart——拦了会取消合成
        // click（点选失效）并挡掉弹层内的触摸滚动，焦点由 pickSlash 收尾拉回。
        item.addEventListener('mousedown', function (/** @type {any} */ ev) { ev.preventDefault() })
        item.addEventListener('click', function () { pickSlash(c) })
        if (idx === slashActive) {
          item.classList.add('is-active')
          item.setAttribute('aria-selected', 'true')
          input.setAttribute('aria-activedescendant', item.id)
        }
        slashPop.appendChild(item)
      })
      slashPop.style.display = 'block'
    }
    function pickSlash(/** @type {any} */ c) {
      input.value = '/' + c.name + ' '
      state.drafts[sessionId] = input.value
      hideSlashPop()
      autoGrowInput(input)
      paintComposer()
      positionJump()
      input.focus()
    }
    function slashOpen() { return slashPop.style.display !== 'none' }
    input.addEventListener('blur', function () { setTimeout(hideSlashPop, 120) })
    input.addEventListener('keydown', function (/** @type {any} */ ev) {
      if (ev.key === 'Escape' && slashOpen()) { ev.preventDefault(); hideSlashPop() }
    })
    // 弹层开着时上下键换高亮（Enter 选中在发送守卫里，优先于发送）。
    input.addEventListener('keydown', function (/** @type {any} */ ev) {
      if (!slashOpen() || ev.isComposing || ev.keyCode === 229) return
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return
      ev.preventDefault()
      var items = slashPop.querySelectorAll('.slash-item')
      if (!items.length) return
      slashActive = (slashActive + (ev.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
      for (var i = 0; i < items.length; i++) {
        items[i].classList.toggle('is-active', i === slashActive)
        if (i === slashActive) {
          items[i].setAttribute('aria-selected', 'true')
          input.setAttribute('aria-activedescendant', items[i].id)
        } else items[i].removeAttribute('aria-selected')
      }
      items[slashActive].scrollIntoView({ block: 'nearest' })
    })

    var sendBtn = el('button', 'c-send', '↑')
    sendBtn.disabled = true
    // O2: the tap path and the desktop Enter path share one sender, so the
    // draft clear, attachment flush and queueing can never fork between them.
    /** 行首 `/name` 命中当前会话的命令清单则返回描述符；未命中返回 null（走普通发送）。 */
    function matchCommand(/** @type {string} */ text) {
      var m = /^\/([a-z][a-z0-9-]*)(?:\s|$)/i.exec(text)
      if (!m) return null
      var list = state.commands[sessionId] || []
      var name = m[1].toLowerCase()
      for (var i = 0; i < list.length; i++) {
        if (list[i].name === name) return list[i]
      }
      return null
    }

    /** 行首命中命令清单的发送：走 commands/execute（宿主不拦截 prompt 里的斜杠
     * 行，当纯文本发出去只会烧 token 不生效）。执行结果按 CommandExecution 的
     * success / error 文案回显；附件清理与 prompt 发送同规则（只摘本次带走的）。 */
    function runCommand(/** @type {any} */ cmd, /** @type {string} */ text, /** @type {any[]} */ atts) {
      // 未声明 input.attachments 的命令拒收附件：留在输入区让用户处理后重试。
      if (atts.length && !(cmd.input && cmd.input.attachments)) { toast(T.cmdNoAttach); return }
      var sentAtts = atts.slice()
      input.value = ''
      state.drafts[sessionId] = ''
      input.style.height = 'auto'
      Rpc.rpc('commands/execute', {
        agentId: sessionId,
        line: text,
        submittedAttachments: atts.map(function (a) { return { type: 'file', receiptId: a.receiptId } }),
      }).then(function (/** @type {any} */ v) {
        var r = v && v.result
        if (!r || r.kind !== 'success') {
          toast((r && r.text) || T.cmdFail, 'error')
          // 业务失败（含缺少 result）不消耗用户输入：输入区空着才回填，新输入不覆盖；
          // 本次附件留在候选区，便于原地重试。
          if (!input.value) {
            input.value = text
            state.drafts[sessionId] = text
            autoGrowInput(input)
          }
          paintAttachChips(sessionId)
          if (chat && chat.id === sessionId) paintComposer()
          return
        }
        if (r.text) toast(r.text)
        var live = attachList(sessionId)
        for (var ri = live.length - 1; ri >= 0; ri--) {
          if (sentAtts.indexOf(live[ri]) >= 0) live.splice(ri, 1)
        }
        paintAttachChips(sessionId)
        if (chat && chat.id === sessionId) paintComposer()
      }).catch(function (e) {
        console.error('[command]', e)
        if (!Rpc.isRpcTimeout(e)) toast(T.cmdFail)
        // 没发出去的文字放回输入框；用户若已开始打新的，不覆盖。
        if (!input.value) {
          input.value = text
          state.drafts[sessionId] = text
          autoGrowInput(input)
          paintComposer()
        }
      })
      paintComposer()
    }

    function sendComposerMessage() {
      var text = input.value.trim()
      var atts = attachList(sessionId)
      if (!text && !atts.length) return
      var slashCmd = matchCommand(text)
      if (slashCmd) { runCommand(slashCmd, text, atts); return }
      var sentAtts = atts.slice()
      input.value = ''
      state.drafts[sessionId] = ''
      input.style.height = 'auto'
      var tz
      try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone } catch (e) {}
      var content = []
      if (text) content.push({ type: 'text', text: text })
      for (var ai = 0; ai < atts.length; ai++) content.push({ type: 'file', receiptId: atts[ai].receiptId })
      // Sending means the user wants to watch the reply: re-arm follow and
      // jump to the bottom even if they had scrolled up to read earlier turns.
      if (chat) { chat.stick = true; scrollBottom(chat.box) }
      Rpc.rpc('session.prompt', {
        requestId: Rpc.rpcId(),   // 客户端铸造的消息 id（服务端落在同名 user 消息上）
        sessionId: sessionId,
        mode: 'queue',
        content: content,
        clientTimeZone: tz,
      }).then(function () {
        // 只摘掉本条消息带走的附件：回执到达前用户新加/移除的附件不能
        // 被整体清空，否则新附件既没发送也从输入区消失。
        var live = attachList(sessionId)
        for (var ri = live.length - 1; ri >= 0; ri--) {
          if (sentAtts.indexOf(live[ri]) >= 0) live.splice(ri, 1)
        }
        paintAttachChips(sessionId)
        if (chat && chat.id === sessionId) paintComposer()
      }).catch(function (e) {
        console.error('[prompt]', e)
        // 中止只取消客户端等待，不撤销服务端入队：服务端若已收下这条消息，重发会重复入队；
        // 60 秒对入队回执很宽裕，这里不做 requestId 去重。
        // 超时提示 rpc() 已弹过，只对其它失败弹「发送失败」。toast 全局单例（#39-6
        // 维持）：失败可能来自后台仍在跑的上一条消息（草稿已按 sessionId 回填），
        // 不带会话上下文的提示可接受，逐会话排队的复杂度不值。
        if (!Rpc.isRpcTimeout(e)) toast(T.sendFail)
        // 没发出去的文字放回输入框；用户若已开始打新的，不覆盖。
        if (!input.value) {
          input.value = text
          state.drafts[sessionId] = text
          autoGrowInput(input)
          paintComposer()
        }
      })
      paintComposer()
    }
    sendBtn.addEventListener('click', function () {
      if (chat && chat.running) {
        // 停迟了不会失败（#39-3 维持，已核 0.2.2 宿主）：session.cancel 对已结束的
        // 回合不报错——agent.cancel 在 idle 时是空操作、controller 仍返回 accepted；
        // 只有会话未挂载（session/not-found）或子代理归属才报错。正常竞态无需静默。
        Rpc.rpc('session.cancel', { sessionId: sessionId }).catch(function (e) {
          console.error('[cancel]', e)
          // 停止失败必须可见：用户以为停了，实际还在跑。超时已有统一提示。
          if (!Rpc.isRpcTimeout(e)) toast(T.stopFail)
        })
        return
      }
      sendComposerMessage()
    })
    // O2: desktop keyboards get Enter-to-send. pointer: fine splits the
    // mouse/trackpad world from touch screens, whose virtual keyboards keep
    // Enter as newline; Shift+Enter stays a newline everywhere, Enter inside
    // an IME composition picks a candidate rather than sends (Safari fires
    // this keydown after compositionend with isComposing already false, so
    // keyCode 229 is the remaining tell), and while a reply runs the send
    // button is a stop button, so Enter does nothing.
    input.addEventListener('keydown', function (/** @type {any} */ ev) {
      if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229) return
      // 补全弹层开着时回车=选中当前项，换行/发送都让位（触屏键盘同样生效）。
      if (slashOpen()) {
        ev.preventDefault()
        if (slashList[slashActive]) pickSlash(slashList[slashActive])
        return
      }
      var mq = window.matchMedia && window.matchMedia('(pointer: fine)')
      if (!mq || !mq.matches) return
      ev.preventDefault()
      if (chat && chat.running) return
      sendComposerMessage()
    })

    wrap.appendChild(slashPop)
    row.appendChild(attachBtn)
    row.appendChild(input)
    row.appendChild(sendBtn)
    wrap.appendChild(row)

    app.appendChild(wrap)
    chat.input = input
    chat.sendBtn = sendBtn
    chat.attachRow = attachRow
    chat.queueChip = chip
    chat.queueCount = 0
    paintComposer()
    paintAttachChips(sessionId)

    // Model label for the header seat: rc.1 起目录（session/modelCatalog）与当前
    // 模型（follow 快照 projections.modelSelection）分家，两者凑齐再落字。
    // 席位本身（chat.modelBtn）由页头 renderHead 建，这里只取目录。
    state.modelCatalog = null
    loadModelCatalog().then(function (v) {
      state.modelCatalog = v
      paintModelSeat()
    }).catch(function (e) { console.error('[models]', e) }) // 席位失败不打扰用户，但 then 里的异常要可见
  }

  // 当前模型 = follow 快照投影 modelSelection 的 next||lastUsed
  function currentModelSel() {
    var ms = chat && chat.projections && chat.projections.modelSelection
    var sel = ms && (ms.next || ms.lastUsed)
    return sel && sel.model ? sel : null
  }

  // 0.2.3-alpha.4 起模型目录从 session/modelCatalog 迁到 models/catalog；旧宿主
  // 仍只有旧端点。首次探测成功后记住可用端点，后续只打这一条。未命中只认
  // 404 / not-found，鉴权失败与超时不回退，避免把真故障打成两倍请求。
  /** @type {string | null} */
  var modelCatalogEndpoint = null
  /** @param {any} e @returns {boolean} */
  function isMissingEndpoint(e) {
    var msg = e && e.message ? String(e.message) : ''
    return !!e && (e.code === 'gateway/not-found' || e.code === 'gateway/unknown-endpoint' || /^HTTP 404$/.test(msg) || /not found|unknown endpoint/i.test(msg))
  }
  /** @returns {Promise<any>} */
  function loadModelCatalog() {
    var endpoints = modelCatalogEndpoint ? [modelCatalogEndpoint] : ['models/catalog', 'session/modelCatalog']
    /** @param {number} i @returns {Promise<any>} */
    function attempt(i) {
      return Rpc.rpc(endpoints[i], {}).then(function (v) {
        modelCatalogEndpoint = endpoints[i]
        return v
      }, function (e) {
        if (i + 1 < endpoints.length && isMissingEndpoint(e)) return attempt(i + 1)
        throw e
      })
    }
    return attempt(0)
  }

  function paintModelSeat() {
    if (!chat || !chat.modelBtn) return
    var cur = currentModelSel()
    if (!cur) { chat.modelBtn.textContent = T.modelPick; return }
    var seat = modelSeatLabel(cur, (state.modelCatalog && state.modelCatalog.groups) || [])
    // 目录失败时回退显示原始 model id（模型面板另有错误态与重试），不加占位文案（#40-3 维持）。
    chat.modelBtn.textContent = seat || cur.model
  }

  // 【附件上传与工作区文件下载】
  // ── attach sheet: chat attachment OR workspace download ──────
  // 0.2.2 官方接口：fileUploads/upload 把文件作为聊天附件暂存，receiptId 随
  // 下一条 prompt 的 content file-part 发送；workspaceFiles/list|readBytes
  // 读取工作区文件（scope = 当前会话 id，path 相对工作区根，'' 为根）。
  // 上传与下载共用同一条单文件上限，避免移动端一次把大文件全量读进内存。
  var MAX_FILE_BYTES = 8 * 1024 * 1024

  function attachList(/** @type {any} */ sessionId) {
    var m = state.attachments
    if (!m[sessionId]) m[sessionId] = []
    return m[sessionId]
  }

  function paintAttachChips(/** @type {any} */ sessionId) {
    if (!chat || chat.id !== sessionId || !chat.attachRow) return
    var list = attachList(sessionId)
    var up = state.uploads[sessionId]
    var row = chat.attachRow
    row.textContent = ''
    row.hidden = list.length === 0 && !up
    for (var i = 0; i < list.length; i++) {
      (function (item, idx) {
        var chip = el('span', 'c-chip')
        chip.appendChild(el('span', 'c-chip-name', asString(item.name || 'attachment')))
        var x = el('button', 'c-chip-x', '×')
        x.setAttribute('aria-label', T.detach)
        x.addEventListener('click', function () {
          list.splice(idx, 1)
          paintAttachChips(sessionId)
          paintComposer()
        })
        chip.appendChild(x)
        row.appendChild(chip)
      })(list[i], i)
    }
    // 上传中的占位 chip：没有 receiptId，不可移除；成功后由
    // pickAndUpload 替换为正式附件，失败时移除并提示。
    if (up) {
      var chip = el('span', 'c-chip c-chip-uploading')
      chip.appendChild(el('span', 'c-chip-name', T.uploading + ' ' + asString(up.name || 'attachment')))
      row.appendChild(chip)
    }
    positionJump()
  }

  function openAttachSheet(/** @type {any} */ sessionId) {
    openSheet(function (/** @type {any} */ sheet) {
      // 占位 chip 按 sessionId 单键存放，一次只传一个：上传期间把「上传」
      // 入口置灰，否则后传的会盖住先传的占位，快文件完成再把慢文件的反馈清掉。
      var busy = !!state.uploads[sessionId]
      var up = iconItem('sheet-item', Icons.uploadIcon(), busy ? T.uploading : T.upload)
      up.disabled = busy
      up.addEventListener('click', function () { closeSheet(); pickAndUpload(sessionId) })
      var down = iconItem('sheet-item', Icons.downloadIcon(), T.download)
      down.addEventListener('click', function () { closeSheet(); openDownloadSheet(sessionId) })
      sheet.appendChild(up)
      sheet.appendChild(down)
      sheet.appendChild(el('div', 'sheet-note', T.attachHint))
    }, T.attachTitle)
  }

  // 分块转 base64：readAsDataURL 会先造一份带前缀的完整字符串，再 split 出第二份，
  // 8 MB 文件在低端机上瞬时有三份全文。这里用 32 KB 分块 btoa，只在最后拼一次。
  // 必须是 3 的倍数：每块单独 btoa 时，除最后一块外不能出现 '=' 填充，
  // 否则拼接后的字符串在第一个 '=' 处就解不完整了。
  var B64_CHUNK = 0x7ffe // 32766 = 3 × 10922
  /** @param {any} file @param {(b64: string) => void} onOk @param {() => void} onFail */
  function fileToBase64(file, onOk, onFail) {
    var fr = new FileReader()
    fr.onload = function () {
      try {
        var bytes = new Uint8Array(/** @type {ArrayBuffer} */ (fr.result))
        var parts = []
        for (var i = 0; i < bytes.length; i += B64_CHUNK) {
          var chunk = bytes.subarray(i, Math.min(i + B64_CHUNK, bytes.length))
          parts.push(btoa(String.fromCharCode.apply(null, Array.from(chunk))))
        }
        onOk(parts.join(''))
      } catch (e) { onFail() }
    }
    fr.onerror = onFail
    fr.readAsArrayBuffer(file)
  }

  /** 上传结束（无论成败）清掉占位 chip 并重绘附件行。 */
  function clearUpload(/** @type {any} */ sessionId) {
    if (state.uploads[sessionId]) {
      state.uploads[sessionId] = null
      paintAttachChips(sessionId)
    }
  }

  function pickAndUpload(/** @type {any} */ sessionId) {
    var inp = document.createElement('input')
    inp.type = 'file'
    inp.addEventListener('change', function () {
      /** @type {any} */
      var f = inp.files && inp.files[0]
      if (!f) return
      if (f.size > MAX_FILE_BYTES) { toast(T.fileTooBig); return }
      // 上传最长可等 300 秒，转瞬即逝的 toast 撑不住这么长的窗口：
      // 在附件行放一个上传中的占位 chip，成功替换为正式附件、失败移除。
      state.uploads[sessionId] = { name: f.name }
      paintAttachChips(sessionId)
      fileToBase64(f, function (b64) {
        Rpc.rpc('fileUploads/upload', { agentId: sessionId, request: { data: b64, name: f.name } }, Rpc.UPLOAD_TIMEOUT_MS)
          .then(function (/** @type {FileUploadResult} */ v) {
            b64 = '' // 请求体已交出，尽早释放这份全文
            if (!v || !v.receiptId) { clearUpload(sessionId); toast(T.uploadFail); return }
            clearUpload(sessionId)
            attachList(sessionId).push({ receiptId: v.receiptId, name: f.name })
            paintAttachChips(sessionId)
            paintComposer()
            toast(T.uploaded + f.name)
          })
          // 超时提示 rpc() 已弹过，只对其它失败弹「上传失败」。
          .catch(function (e) {
            b64 = ''; console.error('[upload]', e)
            clearUpload(sessionId)
            if (!Rpc.isRpcTimeout(e)) toast(T.uploadFail)
          })
      }, function () { clearUpload(sessionId); toast(T.uploadFail) })
    })
    inp.click()
  }

  // ── workspaceFiles: 0.4 的 location 绝对路径形态，旧宿主回退 path ──
  /** @type {'auto' | 'location' | 'legacy'} */
  var wsFilesMode = 'auto'
  /** 会话的绝对根目录：优先 session.list 的 cwd，退回所在工作区 path。 @param {string} id @returns {string} */
  function sessionRootPath(id) {
    var s = state.byId[id]
    if (s && typeof s.cwd === 'string' && s.cwd) return s.cwd
    var wid = state.memberOf[id] || state.createdHere[id]
    for (var i = 0; i < state.workspaces.length; i++) {
      var w = state.workspaces[i]
      if (!w || typeof w.path !== 'string' || !w.path) continue
      if ((wid && w.workspaceId === wid) || (!wid && Array.isArray(w.sessionIds) && w.sessionIds.indexOf(id) >= 0)) return w.path
    }
    return ''
  }
  /** 拼绝对路径（保留根目录自带的路径分隔符风格）。 @param {string} root @param {string} name @returns {string} */
  function joinRootPath(root, name) {
    if (!root || !name) return root || name || ''
    var win = root.indexOf('\\') >= 0 && root.indexOf('/') < 0
    var sep = win ? '\\' : '/'
    var base = root
    while (base.length > 1 && (base.slice(-1) === '/' || base.slice(-1) === '\\')) base = base.slice(0, -1)
    if (base === '/' || base === '\\') return base + name
    return base + sep + name
  }
  /** 网关参数错误码：新版参数落到旧宿主时会回 arguments-invalid，反向亦然。 @param {any} e @returns {boolean} */
  function isWsFilesArgError(e) {
    var code = e && e.code
    return code === 'gateway/arguments-invalid' || code === 'gateway/input-invalid' || code === 'gateway/bad-request'
  }
  /** 列工作区文件：0.4 用 location 绝对路径；旧宿主回退 path '.'。 @param {string} sessionId @returns {Promise<WorkspaceFilesListResult>} */
  function listWorkspaceFiles(sessionId) {
    var root = sessionRootPath(sessionId)
    var legacyArgs = { workspaceFileScopeId: sessionId, path: '.' }
    if (wsFilesMode === 'legacy' || !root) {
      return Rpc.rpc('workspaceFiles/list', legacyArgs).then(function (/** @type {WorkspaceFilesListResult} */ v) {
        if (wsFilesMode === 'auto') wsFilesMode = 'legacy'
        return v
      })
    }
    var newArgs = { workspaceFileScopeId: sessionId, location: { path: root } }
    if (wsFilesMode === 'location') return Rpc.rpc('workspaceFiles/list', newArgs)
    return Rpc.rpc('workspaceFiles/list', newArgs).then(function (/** @type {WorkspaceFilesListResult} */ v) {
      wsFilesMode = 'location'
      return v
    }, function (e) {
      if (!isWsFilesArgError(e)) throw e
      wsFilesMode = 'legacy'
      return Rpc.rpc('workspaceFiles/list', legacyArgs)
    })
  }
  /** readBytes 参数：按已判定的宿主形态取 location 绝对路径或旧 path。 @param {string} sessionId @param {string} name @returns {Record<string, unknown>} */
  function wsFilesReadArgs(sessionId, name) {
    var root = sessionRootPath(sessionId)
    if (wsFilesMode !== 'legacy' && root) {
      return { workspaceFileScopeId: sessionId, location: { path: joinRootPath(root, name) }, options: {} }
    }
    return { workspaceFileScopeId: sessionId, path: name, options: {} }
  }

  function openDownloadSheet(/** @type {any} */ sessionId) {
    // 先开一个 loading 面板：列表请求在弱网下可能等满 60 秒，用户点“下载”
    // 后不能只看到面板消失。回包只允许写回仍然属于这次请求的同一面板。
    var sheet = openSheet(function (/** @type {any} */ s) {
      s.appendChild(el('div', 'sheet-empty', T.loading))
    }, T.download)
    var stillCurrent = function () {
      return !!sheet && sheet.isConnected && !!sheetEl && sheetEl.contains(sheet)
    }
    listWorkspaceFiles(sessionId)
      .then(function (/** @type {WorkspaceFilesListResult} */ v) {
        if (!stillCurrent()) return
        // 回包期间用户可能已经离开会话（#39-2）：文件面板只属于这次会话的上下文，
        // 不在列表页凭空弹出；已经打开的面板也收掉，别把 loading 留在列表上。
        if (state.view !== 'chat' || !chat || chat.id !== sessionId) { closeSheet(); return }
        var entries = Array.isArray(v && v.entries) ? v.entries : []
        var files = entries.filter(function (/** @type {any} */ e) { return e && e.type === 'file' })
        sheet.textContent = ''
        if (!files.length) { sheet.appendChild(el('div', 'sheet-empty', T.noFiles)); return }
        for (var i = 0; i < files.length; i++) {
          (function (f) {
            var tooBig = typeof f.size === 'number' && Number.isFinite(f.size) && f.size > MAX_FILE_BYTES
            var it = el('button', 'sheet-item', asString(f.name))
            if (tooBig) {
              it.appendChild(el('span', 'sheet-note-inline', ' ' + T.fileTooBigTag))
              it.addEventListener('click', function () { toast(T.downloadTooBig) })
            } else {
              it.addEventListener('click', function () {
                closeSheet()
                downloadFile(sessionId, f.name)
              })
            }
            sheet.appendChild(it)
          })(files[i])
        }
      })
      .catch(function (e) {
        console.error('[wslist]', e)
        if (!stillCurrent()) return
        if (!Rpc.isRpcTimeout(e)) toast(T.downloadFail)
        sheet.textContent = ''
        sheet.appendChild(el('div', 'sheet-empty', T.downloadFail))
        var retry = el('button', 'btn-primary model-err-retry', T.retry)
        retry.setAttribute('type', 'button')
        retry.addEventListener('click', function () {
          if (!stillCurrent()) return
          closeSheet()
          openDownloadSheet(sessionId)
        })
        sheet.appendChild(retry)
      })
  }

  function downloadFile(/** @type {any} */ sessionId, /** @type {any} */ name) {
    // 大文件走 multipart 流式下载，点击到浏览器落地有可见间隔：立即给一条
    // 开始反馈，失败另有「下载失败」跟进，避免用户以为没点上。
    toast(T.downloadStart)
    // readBytes 走 multipart/form-data：metadata 是 JSON 信封，字节在独立 part 里
    // （envelope.attachments[0].part），不是普通 JSON 响应。
    // 等待上限与上传对齐（Rpc.UPLOAD_TIMEOUT_MS）：到点中止并提示，服务端无响应时
    // 「开始下载」不再是最后一条反馈；响应到达即解除，之后读流不再计时。
    var ctrl = new AbortController()
    var timer = setTimeout(function () { ctrl.abort(); toast(T.downloadFail) }, Rpc.UPLOAD_TIMEOUT_MS)
    fetch('/api/workspaceFiles/readBytes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: Rpc.rpcId(), method: 'workspaceFiles/readBytes',
        payload: { args: wsFilesReadArgs(sessionId, name) },
      }),
      signal: ctrl.signal,
    })
      .then(function (r) {
        clearTimeout(timer)
        if (r.status === 401) { gotoLogin(); throw new Error('unauthorized') }
        if (!r.ok) throw new Error('HTTP ' + r.status)
        var ct = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
        if (ct !== 'multipart/form-data') {
          return r.json().then(function (full) {
            var res = full && full.result
            if (!res || !res.ok) throw new Error((res && res.error && res.error.message) || 'rpc error')
            var v = res.value
            if (!v || typeof v.data !== 'string') throw new Error('unsupported response')
            var bin = atob(v.data)
            var arr = new Uint8Array(bin.length)
            for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
            return arr
          })
        }
        return r.formData().then(function (body) {
          var fields = new Map()
          body.forEach(function (value, key) { fields.set(key, value) })
          var meta = JSON.parse(fields.get('metadata'))
          var res = meta && meta.result
          if (!res || !res.ok) throw new Error((res && res.error && res.error.message) || 'rpc error')
          var att = (meta.attachments || [])[0]
          var blob = att && fields.get(att.part)
          if (!blob || typeof blob.arrayBuffer !== 'function') throw new Error('missing attachment part')
          return blob.arrayBuffer().then(function (/** @type {any} */ buf) { return new Uint8Array(buf) })
        })
      })
      .then(function (bytes) {
        // 下载落盘与视图无关：用户回列表后回包到达，文件照常保存（浏览器级动作，
        // 不弹任何面板——面板守卫在 openDownloadSheet）。
        var blob = new Blob([bytes], { type: 'application/octet-stream' })
        var u = URL.createObjectURL(blob)
        var a = document.createElement('a')
        a.href = u
        a.download = name
        a.rel = 'noopener'
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(function () { URL.revokeObjectURL(u) }, 1500)
      })
      .catch(function (e) {
        clearTimeout(timer)
        console.error('[download]', e)
        // 超时已由定时器提示过；中止只取消等待，不重复提示。
        if (!ctrl.signal.aborted) toast(T.downloadFail)
      })
  }

  // 【模型与推理等级面板】
  // ── model sheet ─────────────────────────────────────────────
  // Composer model-seat label: "model · effort". rc.1: cur 来自投影
  // （{provider,model,reasoningEffort?}），目录 groups 只用来解析 effort 显示名。
  function modelSeatLabel(/** @type {any} */ cur, /** @type {any} */ groups) {
    if (!cur || !cur.model) return null
    var label = cur.model
    var reasoning = null
    for (var gi = 0; gi < groups.length && !reasoning; gi++) {
      var g = groups[gi]
      if (g.id !== cur.provider) continue
      var models = g.models || []
      for (var mi = 0; mi < models.length; mi++) {
        var m = models[mi]
        if ((m.model || m.id) === cur.model && m.reasoning) { reasoning = m.reasoning; break }
      }
    }
    if (reasoning) {
      var eff = cur.reasoningEffort !== undefined
        ? cur.reasoningEffort
        : reasoning.defaultEffort
      if (eff !== undefined) {
        var nm = null
        for (var ei = 0; ei < reasoning.efforts.length; ei++) {
          if (reasoning.efforts[ei].id === eff) { nm = reasoning.efforts[ei].name; break }
        }
        label = label + ' · ' + (nm || eff)
      }
    }
    return label
  }

  // 供应商显示名：目录里的 id 常是内部 slug。先查已知名，再按词表美化，
  // 保证第三方实例配置的供应商（OpenAI / Anthropic / 本地网关等）也不露出裸 id。
  function providerLabel(/** @type {any} */ g) {
    if (!g) return ''
    /** @type {Record<string, string>} */
    var known = {
      'deepseek-official': 'DeepSeek', 'deepseek-ai': 'DeepSeek', 'deepseek-account': 'DeepSeek',
      'llm-deepseek': 'DeepSeek', deepseek: 'DeepSeek',
      'minimax-cn': 'MiniMax', minimax: 'MiniMax',
      kimicode: 'Kimi', kimi: 'Kimi', moonshot: 'Moonshot',
      anthropic: 'Anthropic', 'anthropic-messages': 'Anthropic', claude: 'Claude',
      openai: 'OpenAI', 'openai-completions': 'OpenAI', 'openai-responses': 'OpenAI',
      'azure-openai': 'Azure OpenAI', azure: 'Azure',
      'google-generative-ai': 'Google', google: 'Google', gemini: 'Gemini',
      qwen: 'Qwen', dashscope: 'DashScope', alibaba: 'Alibaba',
      siliconflow: 'SiliconFlow', openrouter: 'OpenRouter',
      groq: 'Groq', mistral: 'Mistral', xai: 'xAI', grok: 'Grok',
      together: 'Together', fireworks: 'Fireworks', deepinfra: 'DeepInfra',
      perplexity: 'Perplexity', cohere: 'Cohere', cerebras: 'Cerebras', sambanova: 'SambaNova',
      ollama: 'Ollama', lmstudio: 'LM Studio', vllm: 'vLLM', local: 'Local',
      zhipu: 'Zhipu', glm: 'GLM', baichuan: 'Baichuan',
      volcengine: 'Volcengine', doubao: 'Doubao', ark: 'Ark',
      hunyuan: 'Hunyuan', ernie: 'Ernie', baidu: 'Baidu',
      stepfun: 'StepFun', spark: 'Spark', sensetime: 'SenseTime', yi: 'Yi', '01ai': '01.AI'
    }
    var id = String(g.id || '')
    var name = typeof g.name === 'string' ? g.name.trim() : ''
    var lc = id.toLowerCase()
    if (known[lc]) return known[lc]
    var nc = name.toLowerCase()
    // name 是自带大小写/空格/中文的展示名时直接用它；全小写 slug 继续走词表。
    if (name && name !== id && !/^[a-z0-9._-]+$/.test(name)) return name
    if (name && known[nc]) return known[nc]
    var words = String(id || name).split(/[-_.\s]+/).filter(Boolean)
    if (!words.length) return id || name
    var out = words.map(function (w) {
      var lw = w.toLowerCase()
      if (known[lw]) return known[lw]
      if (/^[0-9]+$/.test(w)) return w
      return lw.charAt(0).toUpperCase() + lw.slice(1)
    })
    return out.join(' ')
  }

  function openModelSheet(/** @type {any} */ sessionId) {
    openSheet(function (/** @type {any} */ sheet) {
      renderModelSheet(sheet, sessionId)
    }, T.modelPick)
  }

  // 模型与推理等级分两页：列表页只选模型，选中后（或点当前模型）进第二页选
  // 等级。等级区不再挂在长列表最末尾，模型再多也在首屏就能看到。
  function renderModelSheet(/** @type {any} */ sheet, /** @type {any} */ sessionId) {
    // 从等级页返回时接着进页前的列表滚动位置；首次打开为 0。
    var keepTop = typeof sheet.__modelTop === 'number' ? sheet.__modelTop : sheet.scrollTop
    sheet.__modelTop = null
    sheet.__sheetBack = null
    retargetSheet(sheet, T.modelPick)
    sheet.textContent = ''
    sheet.appendChild(el('div', 'sheet-empty', T.modelLoading))
    loadModelCatalog().then(function (v) {
        if (!sheet.isConnected) return // sheet closed or replaced meanwhile
        state.modelCatalog = v || state.modelCatalog
        sheet.textContent = ''
        var groups = (v && v.groups) || []
        var cur = currentModelSel()
        var any = false
        for (var gi = 0; gi < groups.length; gi++) {
          var grp = groups[gi]
          var models = grp.models || []
          if (!models.length) continue
          // 按供应商归类：每组前加一行来源名
          sheet.appendChild(el('div', 'sheet-sec', asString(providerLabel(grp))))
          for (var mi = 0; mi < models.length; mi++) {
            (function (g, m) {
              any = true
              var label = m.name || m.model || m.id
              var active = cur && cur.provider === g.id && cur.model === (m.model || m.id)
              var it = el('button', 'sheet-item' + (active ? ' active' : ''), asString(label))
              it.setAttribute('aria-pressed', active ? 'true' : 'false')
              it.addEventListener('click', function () {
                // 当前模型不发起切换：有推理等级就进等级页，没有就照旧关面板。
                if (active) {
                  if (modelEffortChoices(m)) openModelEffort(sheet, sessionId, g, m)
                  else closeSheet()
                  return
                }
                // 先切模型（不带等级，宿主落 adapter 默认）；成功后该模型有等级
                // 就进等级页，没有就直接关面板收工。
                var thenSheet = sheetEl
                Rpc.rpc('session.selectModel', {
                  sessionId: sessionId,
                  provider: g.id,
                  model: m.model || m.id,
                }).then(function (r) {
                  // 宿主契约（0.2.2，已核源码）：成功必返回 selected，失败走异常，
                  // 不存在 selected 为假的成功路径（#39-4 维持）。
                  if (r && r.selected && chat && chat.id === sessionId) {
                    chat.projections = chat.projections || {}
                    chat.projections.modelSelection = { next: r.selected, lastUsed: (chat.projections.modelSelection || {}).lastUsed || null }
                    paintModelSeat()
                    if (!sheet.isConnected) return
                    if (modelEffortChoices(m)) openModelEffort(sheet, sessionId, g, m)
                    else if (sheetEl === thenSheet) closeSheet()
                  }
                }).catch(function (e) {
                  console.error('[selectModel]', e)
                  // 切换失败只报错：面板本来就没关，留在原处可直接重试。
                  if (!Rpc.isRpcTimeout(e)) toast(T.modelSwitchFail)
                })
              })
              sheet.appendChild(it)
            })(groups[gi], models[mi])
          }
        }
        if (!any) {
          // Upstream review: a successful response with no models is NOT a
          // failure — say so plainly and skip the retry (pointless until
          // the host gets models configured).
          sheet.appendChild(el('div', 'sheet-empty', T.modelEmpty))
          return
        }
        sheet.scrollTop = keepTop
      }).catch(function (e) {
        // 面板可能已经被关掉或换成别的面板：只认这一份内容节点还在不在。
        if (!sheet.isConnected) return
        renderModelError(sheet, sessionId, e)
      })
  }

  /** 该模型有没有可选的推理等级（adapter 无默认时「Default」也算一档）。 */
  function modelEffortChoices(/** @type {any} */ m) {
    if (!m || !m.reasoning) return false
    var r = m.reasoning
    return !!((r.efforts && r.efforts.length) || r.defaultEffort === undefined)
  }

  // 推理等级页（模型列表的二级页）：只放当前模型的等级，模型再多也在首屏。
  // 返回（含 Esc）回模型列表并接着原来的滚动位置；点当前档直接关，选别的档
  // 成功才关，失败留在原地可再点（与旧行为一致）。
  function openModelEffort(/** @type {any} */ sheet, /** @type {any} */ sessionId, /** @type {any} */ group, /** @type {any} */ model) {
    if (typeof sheet.__modelTop !== 'number') sheet.__modelTop = sheet.scrollTop
    sheet.__sheetBack = function () { renderModelSheet(sheet, sessionId) }
    retargetSheet(sheet, T.effort)
    sheet.textContent = ''
    sheet.scrollTop = 0

    var nav = el('div', 'sheet-nav')
    var back = el('button', 'sheet-back', '‹ ' + T.modelPick)
    back.setAttribute('type', 'button')
    back.setAttribute('aria-label', T.modelPick)
    back.addEventListener('click', function () { renderModelSheet(sheet, sessionId) })
    nav.appendChild(back)
    nav.appendChild(el('div', 'sheet-nav-title', T.effort))
    sheet.appendChild(nav)

    var label = asString(model.name || model.model || model.id)
    var provider = providerLabel(group)
    sheet.appendChild(el('div', 'sheet-note', provider ? provider + ' · ' + label : label))

    var cur = currentModelSel()
    var selProvider = cur && cur.provider !== undefined ? cur.provider : group.id
    var selModel = cur && cur.model ? cur.model : (model.model || model.id)
    var efforts = model.reasoning.efforts || []
    var effOpts = []
    if (model.reasoning.defaultEffort === undefined) {
      effOpts.push({ effort: undefined, label: T.effortDefault })
    }
    for (var ei = 0; ei < efforts.length; ei++) {
      effOpts.push({ effort: efforts[ei].id, label: efforts[ei].name })
    }
    var effNow = cur && cur.reasoningEffort !== undefined
      ? cur.reasoningEffort
      : model.reasoning.defaultEffort
    var effRow = el('div', 'effort-row')
    for (var oi = 0; oi < effOpts.length; oi++) {
      (function (opt) {
        var on = opt.effort === effNow
        var chip = el('button', 'effort-chip' + (on ? ' on' : ''), asString(opt.label))
        chip.setAttribute('aria-pressed', on ? 'true' : 'false')
        chip.addEventListener('click', function () {
          if (on) { closeSheet(); return } // already effective
          // 结果确定后才关面板：失败时留在面板里，换一档可直接再试；
          // 成功路径与旧行为一致（选完等级面板关闭）。
          /** @type {any} */
          var payload = { sessionId: sessionId, provider: selProvider, model: selModel }
          if (opt.effort !== undefined) payload.reasoningEffort = opt.effort
          // 与 rename 同一口径（#39-1）：回包期间面板可能已被关掉或换成了
          // 另一个面板，只在还是发起时的面板上收尾。
          var thenSheet = sheetEl
          Rpc.rpc('session.selectModel', payload).then(function (r) {
            if (r && r.selected && chat && chat.id === sessionId) {
              chat.projections = chat.projections || {}
              chat.projections.modelSelection = { next: r.selected, lastUsed: (chat.projections.modelSelection || {}).lastUsed || null }
              paintModelSeat()
            }
            if (sheetEl === thenSheet) closeSheet()
          }).catch(function (e) {
            console.error('[selectModel effort]', e)
            // 此前的 toast 是「模型列表不可用」，语义错位；超时已有统一提示。
            if (!Rpc.isRpcTimeout(e)) toast(T.effortFail)
          })
        })
        effRow.appendChild(chip)
      })(effOpts[oi])
    }
    sheet.appendChild(effRow)
  }

  // B3: model sheet failure gets a cause line and a retry action instead of
  // a bare text dead-end. Re-renders through renderModelSheet so the loading
  // state shows again while the retry is in flight.
  /** @param {any} sheet @param {any} sessionId @param {any} err */
  function renderModelError(sheet, sessionId, err) {
    sheet.textContent = ''
    var box = el('div', 'sheet-empty model-err')
    var errIco = el('div', 'model-err-ico')
    errIco.appendChild(Icons.alertIcon())
    box.appendChild(errIco)
    box.appendChild(el('div', 'model-err-text', T.modelFail))
    var cause = err && err.message ? err.message : ''
    if (cause && cause !== 'rpc error') box.appendChild(el('div', 'model-err-cause', cause))
    var retry = el('button', 'btn-primary model-err-retry', T.retry)
    retry.setAttribute('type', 'button')
    retry.addEventListener('click', function () { renderModelSheet(sheet, sessionId) })
    box.appendChild(retry)
    sheet.appendChild(box)
  }

  // 【审批与提问待处理队列】
  // ── approvals / questions（rc.1：$events waterfall）──────────
  // waterfall 帧是 per-connection 的：帧到的时候用户不在那个会话，旧逻辑直接
  // return，服务端就一直等。现在一律先进全局待处理表（key = eventId），顶栏显示
  // 计数，点开对应会话再弹框；「稍后」只关面板，条目留到应答或 cancel。
  function answerWaterfall(/** @type {any} */ meta, /** @type {any} */ value) {
    return Rpc.rpc('$events/result', {
      clientId: meta.clientId,
      eventId: meta.eventId,
      outcome: { kind: 'result', value: value },
    })
  }

  /** @type {any} */
  var answerEl = null // current approval/question modal
  /** @type {string | null} */
  var answerId = null // eventId the open modal belongs to
  /** @type {Object.<string, any>} unanswered waterfall frames, key = eventId */
  var pendingBusy = Object.create(null)
  var pendingSeq = 0 // fallback eventId for synthetic probe frames

  function closeAnswer() {
    if (answerEl) { modalClose(answerEl); answerEl = null; answerId = null }
  }

  function pendingItems() {
    var out = []
    for (var k in pendingBusy) out.push(pendingBusy[k])
    out.sort(function (a, b) { return a.at - b.at })
    return out
  }

  /** agentId 通常就是 sessionId；列表里若有显式映射则按它归位。 */
  /** @param {string} agentId @returns {string | null} */
  function resolveSessionId(agentId) {
    if (!agentId) return null
    if (state.byId[agentId]) return agentId
    for (var i = 0; i < state.sessions.length; i++) {
      var s = state.sessions[i]
      if (s && (s.sessionId === agentId || s.agentId === agentId)) return s.sessionId
    }
    return agentId
  }

  /** @param {string} sessionId @param {string} agentId @returns {string} */
  function sessionTitleOf(sessionId, agentId) {
    var id = sessionId || agentId
    var s = id ? state.byId[id] : null
    return state.titles[id] || (s ? sessionTitle(s) : (agentId || T.untitled))
  }

  function paintPendingBadge() {
    var btns = document.querySelectorAll('.hd .pending')
    var n = pendingItems().length
    for (var i = 0; i < btns.length; i++) {
      var b = /** @type {any} */ (btns[i])
      b.hidden = n === 0
      var label = T.pending + (n ? ' ' + n : '')
      if (b.textContent !== label) b.textContent = label
      if (b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label)
    }
  }

  function queueBusy(/** @type {string} */ kind, /** @type {any} */ req, /** @type {any} */ meta) {
    if (!meta) return null
    var eventId = meta.eventId || ('probe-' + (++pendingSeq))
    var clientId = meta.clientId || 'probe-client'
    var entry = pendingBusy[eventId]
    if (!entry) {
      entry = {
        kind: kind, eventId: eventId, clientId: clientId,
        agentId: meta.agentId, sessionId: resolveSessionId(meta.agentId),
        request: req || {}, at: Date.now(),
      }
      pendingBusy[eventId] = entry
    } else {
      entry.request = req || entry.request
      entry.sessionId = resolveSessionId(meta.agentId) || entry.sessionId
    }
    paintPendingBadge()
    return entry
  }

  function dropBusy(/** @type {any} */ eventId) {
    if (!eventId || !pendingBusy[eventId]) return
    delete pendingBusy[eventId]
    if (answerId === eventId) closeAnswer()
    paintPendingBadge()
  }

  /** 重连后旧连接的 eventId 全部失效：清空实时队列。DSH 网关会把仍未答的
   * 请求重新推给新连接（ready 之后），页面收到后会重新入队。 */
  function clearPendingBusy() {
    for (var k in pendingBusy) delete pendingBusy[k]
    closeAnswer()
    paintPendingBadge()
  }

  function submitBusy(/** @type {any} */ entry, /** @type {any} */ value) {
    closeAnswer()
    answerWaterfall(entry, value).then(function () {
      dropBusy(entry.eventId)
    }).catch(function (e) {
      console.error('[answer]', e)
      // 超时提示 rpc() 已弹过，只对其它失败弹「提交失败」；条目留在待处理表，稍后可重答。
      if (!Rpc.isRpcTimeout(e)) toast(T.pendingSubmitFail)
    })
  }

  function currentChatId() {
    return (state.view === 'chat' && chat && chat.id) ? chat.id : null
  }

  function maybeShowBusy() {
    if (answerEl) return
    var cur = currentChatId()
    if (!cur) return
    var items = pendingItems()
    for (var i = 0; i < items.length; i++) {
      if (items[i].sessionId === cur || items[i].agentId === cur) { showBusy(items[i]); return }
    }
  }

  function busyExcerpt(/** @type {any} */ item) {
    var req = item.request || {}
    if (item.kind === 'approval') return String(req.toolName || '')
    var qs = req.questions || []
    var q = qs[0] && qs[0].question ? String(qs[0].question) : ''
    return q.length > 80 ? q.slice(0, 80) + '…' : q
  }

  function gotoBusy(/** @type {any} */ item) {
    var target = item.sessionId || item.agentId
    if (!target) return
    if (currentChatId() === target) { maybeShowBusy(); return }
    location.hash = '#/s/' + encodeURIComponent(target)
  }

  function openPendingSheet() {
    var items = pendingItems()
    if (!items.length) return
    if (items.length === 1) { gotoBusy(items[0]); return }
    closeAnswer()
    var shell = openModalShell({ label: T.pendingList, onClose: closeAnswer })
    var sheet = shell.content
    var mask = shell.mask
    sheet.appendChild(el('div', 'sheet-title', T.pendingList))
    sheet.appendChild(el('div', 'sheet-body', T.pendingOpen))
    for (var i = 0; i < items.length; i++) {
      (function (item) {
        var row = el('button', 'sheet-item')
        row.appendChild(el('div', null, sessionTitleOf(item.sessionId, item.agentId)))
        row.appendChild(el('div', 'ws-sub', (item.kind === 'approval' ? T.pendingKindApproval : T.pendingKindQuestion) + ' · ' + busyExcerpt(item)))
        row.addEventListener('click', function () { closeAnswer(); gotoBusy(item) })
        sheet.appendChild(row)
      })(items[i])
    }
    answerEl = mask
  }

  function showBusy(/** @type {any} */ entry) {
    if (entry.kind === 'approval') showApproval(entry)
    else showQuestion(entry)
  }

  function showApproval(/** @type {any} */ entry) {
    var req = entry.request || {}
    closeAnswer()
    var shell = openModalShell({ label: T.approvalTitle, onClose: closeAnswer })
    var mask = shell.mask
    var sheet = shell.content
    sheet.appendChild(el('div', 'sheet-title', T.approvalTitle))

    var body = el('div', 'sheet-body ap-body')
    // Presentation copy: localised displayReason first (interface language,
    // falling back to en — the protocol guarantees an `en` entry), then the
    // raw reason; both absent leaves title + tool line to carry the meaning.
    var dr = req.displayReason
    var reason = dr && typeof dr === 'object'
      ? asString(dr[zh ? 'zh' : 'en'] || dr.en || '')
      : ''
    if (!reason && req.reason) reason = asString(req.reason)
    if (reason) body.appendChild(el('div', 'ap-reason', reason))
    body.appendChild(el('div', 'ap-tool', asString(req.toolName)))

    // Correlated parameters: only when the approval carries a callId, look the
    // tool call up in the live chat (chat.cards is keyed by callId). Absent
    // card means the parameters never reached this client — say so, and only
    // then; a callId-less ask or a parameterless tool stays silent.
    if (req.callId != null && req.callId !== '') {
      var card = chat && chat.cards[req.callId]
      if (card) {
        var arg = approvalArgOf(card.tool, card.args)
        if (arg) {
          var argText = arg.text
          var argIsFile = arg.kind === 'file'
          var wrap = el('div', 'ap-args-wrap')
          var head = el('div', 'ap-args-head')
          head.appendChild(el('span', 'ap-args-label', argIsFile ? T.apFile : T.apCmd))
          var copy = el('button', 'ap-copy', T.apCopy)
          copy.setAttribute('type', 'button')
          copy.addEventListener('click', function () { copyText(argText) })
          head.appendChild(copy)
          wrap.appendChild(head)
          var pre = el('pre', 'ap-args', argText)
          wrap.appendChild(pre)
          body.appendChild(wrap)
        }
      } else {
        body.appendChild(el('div', 'ap-missing', T.apMissing))
      }
    }
    sheet.appendChild(body)

    // S9: an approval is a high-risk gate — the visual weight must not push
    // the user toward allowing. Deny takes the filled primary button, allow
    // steps down to the outlined secondary; positions stay put.
    var acts = el('div', 'sheet-actions')
    var deny = el('button', 'btn-primary', T.deny)
    deny.addEventListener('click', function () { submitBusy(entry, 'rejected') })
    var allow = el('button', 'btn-ghost', T.allow)
    allow.addEventListener('click', function () { submitBusy(entry, 'allowed-once') })
    acts.appendChild(deny); acts.appendChild(allow)
    sheet.appendChild(acts)
    answerEl = mask
    answerId = entry.eventId

    // Collapse long commands after 3 lines: measure once the pre is laid out,
    // offer expand/collapse only when it actually overflows.
    var pre2 = sheet.querySelector('.ap-args')
    if (pre2) {
      pre2.classList.add('clamp')
      if (pre2.scrollHeight > pre2.clientHeight + 1) {
        var expand = el('button', 'ap-expand', T.apExpand)
        expand.setAttribute('type', 'button')
        expand.setAttribute('aria-expanded', 'false')
        expand.addEventListener('click', function () {
          var open = pre2.classList.toggle('clamp') === false
          expand.setAttribute('aria-expanded', open ? 'true' : 'false')
          expand.textContent = open ? T.apCollapse : T.apExpand
        })
        pre2.parentNode.appendChild(expand)
      }
    }
  }

  /**
   * 消息区点击委托：代码块复制按钮在每次流式重绘时都会重建，所以监听器挂在
   * 不随重绘变化的 chat.box 上，按最近的 .md-code 取代码文本。
   * @param {any} ev
   */
  function onChatClick(ev) {
    var target = ev && ev.target
    var btn = target && target.closest ? target.closest('.md-code-copy') : null
    if (!btn) return
    var block = btn.closest('.md-code')
    var code = block && block.querySelector('pre code')
    if (!code) return
    copyText(code.textContent, function () { flashCopied(btn) })
  }

  /** @type {WeakMap<object, any>} */
  var copiedTimers = new WeakMap()
  /** 复制成功后按钮短暂显示「已复制」，再回到「复制」。 @param {any} btn */
  function flashCopied(btn) {
    var prev = copiedTimers.get(btn)
    if (prev) clearTimeout(prev)
    btn.textContent = T.codeCopied
    btn.setAttribute('aria-label', T.codeCopied)
    copiedTimers.set(btn, setTimeout(function () {
      copiedTimers.delete(btn)
      btn.textContent = T.codeCopy
      btn.setAttribute('aria-label', T.codeCopyAria)
    }, 1600))
  }

  /** @param {string} text @param {() => void} [onDone] */
  function copyText(text, onDone) {
    var done = function () { toast(T.apCopied); if (onDone) onDone() }
    var fail = function () { toast(T.apCopyFail) }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { legacyCopy(text) ? done() : fail() })
    } else {
      legacyCopy(text) ? done() : fail()
    }
  }

  /** @param {string} text @returns {boolean} */
  function legacyCopy(text) {
    try {
      var ta = el('textarea', 'ap-copy-ta')
      ta.value = text
      document.body.appendChild(ta)
      ta.select()
      var ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch (e) { return false }
  }

  function showQuestion(/** @type {any} */ entry) {
    var qs = (entry.request && entry.request.questions) || []
    closeAnswer()
    /** @type {Object.<string, any>} */
    var picks = {} // question id -> { selected: [], custom: '' }
    var shell = openModalShell({ label: T.questionsTitle, onClose: closeAnswer })
    var mask = shell.mask
    var sheet = shell.content
    for (var qi = 0; qi < qs.length; qi++) {
      (function (q) {
        picks[q.id] = { selected: [], custom: '' }
        var block = el('div', 'q-block')
        if (q.header) block.appendChild(el('div', 'q-head', asString(q.header)))
        block.appendChild(el('div', 'q-text', asString(q.question)))
        if (q.detail) block.appendChild(el('div', 'q-detail', asString(q.detail)))
        var opts = q.options || []
        if (opts.length) {
          var optBox = el('div', 'q-opts')
          for (var oi = 0; oi < opts.length; oi++) {
            (function (opt) {
              var chip = el('button', 'q-opt', asString(opt.label))
              chip.setAttribute('role', q.multiSelect ? 'checkbox' : 'radio')
              chip.setAttribute('aria-checked', 'false')
              chip.addEventListener('click', function () {
                var sel = picks[q.id].selected
                var at = sel.indexOf(opt.label)
                if (q.multiSelect) {
                  if (at >= 0) sel.splice(at, 1); else sel.push(opt.label)
                } else {
                  sel.length = 0
                  if (at < 0) sel.push(opt.label)
                }
                var chips = optBox.children
                for (var ci = 0; ci < chips.length; ci++) {
                  var picked = sel.indexOf(opts[ci].label) >= 0
                  chips[ci].classList.toggle('on', picked)
                  chips[ci].setAttribute('aria-checked', picked ? 'true' : 'false')
                }
                syncSubmitState()
              })
              optBox.appendChild(chip)
            })(opts[oi])
          }
          block.appendChild(optBox)
        }
        var custom = el('input', 'q-custom')
        custom.placeholder = T.customHint
        custom.setAttribute('aria-label', T.customHint)
        custom.addEventListener('input', function () {
          picks[q.id].custom = custom.value
          syncSubmitState()
        })
        block.appendChild(custom)
        sheet.appendChild(block)
      })(qs[qi])
    }
    var acts = el('div', 'sheet-actions')
    var later = el('button', 'btn-ghost', T.answerLater)
    later.addEventListener('click', closeAnswer) // 条目留在待处理表，顶栏计数仍可见
    var ok = el('button', 'btn-primary', T.answerSend)
    // 带选项的问题既未选也未填写「其他」时禁用「提交」：完全空着的答案多半
    // 是误触，且答案不可追回；「稍后回答」不受影响。填写「其他」或选中选项
    // 即解锁。没有选项（纯自定义输入）的问题不阻塞提交。
    ok.disabled = hasUnpickedRequired()
    ok.addEventListener('click', function () {
      var answers = []
      for (var qi2 = 0; qi2 < qs.length; qi2++) {
        var q2 = qs[qi2]
        var p = picks[q2.id]
        /** @type {any} */
        var item = { id: q2.id, selected: p.selected }
        if (p.custom && p.custom.trim()) item.custom = p.custom.trim()
        answers.push(item)
      }
      submitBusy(entry, { answers: answers })
    })
    function hasUnpickedRequired() {
      for (var qi3 = 0; qi3 < qs.length; qi3++) {
        var p = picks[qs[qi3].id]
        // 与提交侧「非空 custom」同一判断：trim 后有内容即算作答
        if ((qs[qi3].options || []).length && !p.selected.length && !(p.custom && p.custom.trim())) return true
      }
      return false
    }
    function syncSubmitState() { ok.disabled = hasUnpickedRequired() }
    acts.appendChild(later); acts.appendChild(ok)
    sheet.appendChild(acts)
    answerEl = mask
    answerId = entry.eventId
  }

  onMux('approval/request', function (req, meta) {
    if (!meta) return
    var entry = queueBusy('approval', req, meta)
    if (entry) maybeShowBusy()
  })

  onMux('user-questions/request', function (req, meta) {
    if (!meta) return
    var entry = queueBusy('question', req, meta)
    if (entry) maybeShowBusy()
  })

  onMux('waterfall/cancel', function (eventId) {
    dropBusy(eventId)
  })

  // 注意：rc.1 队列深度暂无流式来源（旧 session/queue 事件退役）——
  // queue chip 保持隐藏，不显示错误数字（已知降级，见技能参考）

  // ━━━━━━━━━━━━━━━━━━━━━━ 传输层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【列表活性事件刷新】
  // ── mux-driven list refresh ─────────────────────────────────
  // rc.1：列表活性事件 = $events 总线的 api-session/*（added/removed/
  // activity/status/error）。标题等投影变化随刷新重拉自然生效。
  /** @type {any} */
  var refreshTimer = null
  /** @param {boolean} [_force] ignored — kept for the historical `scheduleRefresh(true)` call sites */
  function scheduleRefresh(_force) {
    // 600ms 去抖（#38-6 维持）：去抖窗口内到达的帧直接丢弃，不另排一次——若被丢的帧比
    // 在途回包新（回包快照早于该帧），这次更新要等下一帧或手动刷新才生效。activity
    // 帧密集时无感；低频事件（另一设备改名）可能迟一拍，换来的是不叠加在途请求。
    if (state.view !== 'list') return
    if (refreshTimer) return
    refreshTimer = setTimeout(function () { refreshTimer = null; loadList() }, 600)
  }
  onMux('api-session/added', function (args) {
    var s = args && args[0]
    if (s && s.sessionId) {
      var t = s.projections && s.projections.values && s.projections.values.title
      if (typeof t === 'string' && t) state.titles[s.sessionId] = t
    }
    scheduleRefresh()
  })
  // removed 的参数是 sessionId 字符串（宿主签名 'api-session/removed'(sessionId)）。
  // 命中的会话清理本页缓存（#38-5）：标题、草稿、上传占位、附件、创建登记与
  // 本机置顶；collapsed 是工作区键，在工作区 remove/基线更新时另行清理。
  onMux('api-session/removed', function (args) {
    var id = args && args[0]
    if (typeof id === 'string' && id) {
      delete state.titles[id]
      delete state.drafts[id]
      delete state.uploads[id]
      delete state.attachments[id]
      delete state.commands[id]
      delete state.createdHere[id]
      delete state.reading[id]
      delete state.localUnread[id]
      delete ackQueue[id]
      if (state.pinned[id]) { delete state.pinned[id]; savePinned() }
      // 当前打开的会话被删（多半是另一设备）：follow 流只会走错误态、重试也会失败，
      // 回列表并说明原因（#38-7）。
      if (chat && chat.id === id && state.view === 'chat') {
        history.replaceState(null, '', '#/')
        route() // 回列表分支自己 loadList，不再排一次刷新
        toast(T.sessionRemoved)
        return
      }
    }
    scheduleRefresh()
  })
  onMux('api-session/activity', scheduleRefresh)
  // 运行态变化（turn 起止等）的权威信号：列表页照旧去抖刷新；会话页直接把
  // 当前会话的输入区与思考占位切到运行/空闲（args = [sessionId, running]）。
  onMux('api-session/status', function (/** @type {any} */ args) {
    var id = args && args[0]
    var running = !!(args && args[1])
    if (typeof id === 'string' && state.byId[id]) {
      var wasRunning = !!state.byId[id].running
      state.byId[id].running = running
      // 0.2.2 兜底：看到运行从有到无且当时没在会话里，记未读。
      if (wasRunning && !running) markLocalUnread(id)
    }
    if (chat && chat.id === id && state.view === 'chat') applyChatRunning(running)
    scheduleRefresh()
  })

  // ━━━━━━━━━━━━━━━━━━━━━━ 交互层 ━━━━━━━━━━━━━━━━━━━━━━

  // 【页内路由与返回】
  // ── routing ─────────────────────────────────────────────────
  // 页内返回走真实的历史后退：旧写法 location.hash='#/' 是往历史里
  // 「前进」一条，系统返回键会把用户重新带回会话页，列表 ⇄ 会话来回
  // 循环。无历史可退（深链直达）时后退不产生 hashchange，超时后落回
  // 原地替换到列表的同页内导航兜底。
  function backToList() {
    var from = location.hash
    var moved = false
    var onHash = function () { moved = true }
    window.addEventListener('hashchange', onHash)
    history.back()
    setTimeout(function () {
      window.removeEventListener('hashchange', onHash)
      if (moved || location.hash !== from) return
      history.replaceState(null, '', '#/')
      route()
    }, 250)
  }
  function route() {
    // 切视图不关面板（#39-7 维持）：模态壳已把背景 inert，面板开着时用户碰不到
    // 底下的列表/会话；hash 变化多由程序触发（回列表、进会话），强关面板反而
    // 打断用户的输入。面板内的 RPC 各自带视图/面板守卫。
    closeAnswer()
    var h = location.hash || '#/'
    var m = h.match(/^#\/s\/(.+)$/)
    if (m) {
      // 手改成畸形编码（如 %E0%A4%A）时 decodeURIComponent 会抛 URIError，路由中断
      // 停在旧视图；按无会话处理，落回列表。
      var sid
      try { sid = decodeURIComponent(m[1]) } catch (e) { history.replaceState(null, '', '#/'); route(); return }
      // 离开列表：没落地的搜索焦点还原作废（回来时不该被抢焦点）。
      pendingSearchSel = null
      state.view = 'chat'
      chat = /** @type {any} */ (null)
      openChat(sid)
    } else {
      state.view = 'list'
      chat = /** @type {any} */ (null)
      closeFollow()
      // 会话页的 toast 还在显示时切回列表，清掉按输入区上沿算出的内联偏移，
      // 不然这条提示会带着会话页的位置在半空停留到消失。
      /** @type {any} */
      var toastEl = document.querySelector('.mtoast')
      if (toastEl) toastEl.style.bottom = ''
      loadList()
    }
  }
  window.addEventListener('hashchange', route)

  // 【探针调试钩子】
  // ── debug hook for probes: inject a synthetic mux frame ─────
  // Used by the Playwright probes to exercise approval/question modals
  // (real gated tools are not guaranteed to ask in every deployment).
  window.__dshwm = {
    dispatch: function (/** @type {any} */ type, /** @type {any} */ frame, /** @type {any} */ meta) {
      var hs = muxHandlers[type] || []
      if (typeof meta === 'string') meta = { clientId: meta, agentId: chat && chat.id }
      for (var i = 0; i < hs.length; i++) hs[i](frame, meta || null)
    },
    pending: function () { return pendingItems() },
    toast: function (/** @type {any} */ text) { toast(text) },
    encodeFile: function (/** @type {any} */ file, /** @type {any} */ ok, /** @type {any} */ fail) {
      fileToBase64(file, ok, fail)
    },
  }

  // 【启动与视口适配】
  // ── boot ────────────────────────────────────────────────────
  // Soft-keyboard fit: keep #app pinned to the VISUAL viewport height so the
  // composer rides above the keyboard (Chrome also honors the meta's
  // interactive-widget; this covers engines that don't).
  function fitViewport() {
    var h = window.visualViewport ? window.visualViewport.height : window.innerHeight
    /** @type {any} */
    var app = document.getElementById('app')
    if (app) app.style.height = Math.round(h) + 'px'
    positionJump()
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitViewport)
  }
  window.addEventListener('resize', fitViewport)
  fitViewport()

  // 标签页标题与界面语言对齐（index.html 里的中文 title 是首帧兜底）。
  // 「移动版」后缀用于区分桌面 DSH 标签页；H1 用 T.title 不带后缀。
  document.title = T.docTitle
  connectMux()
  route()
})()
