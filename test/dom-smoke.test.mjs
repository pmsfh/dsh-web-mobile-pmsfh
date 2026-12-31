// 行为冒烟：用 jsdom 载入真实 index.html + app.css + app.js，桩掉 fetch/WebSocket，
// 覆盖列表分组、聊天折叠与弹层交互。此前这些路径只在目标机手工点过。
// app.css 以内联 <style> 注入：app.js 启动时要从样式表读回正文基准（--font-base）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { JSDOM, VirtualConsole } from 'jsdom'

const html = fs.readFileSync(new URL('../mobile/index.html', import.meta.url), 'utf8')
const appSource = fs.readFileSync(new URL('../mobile/app.js', import.meta.url), 'utf8')
const cssSource = fs.readFileSync(new URL('../mobile/app.css', import.meta.url), 'utf8')
const mdSource = fs.readFileSync(new URL('../mobile/vendor/markdown-it.min.js', import.meta.url), 'utf8')
const cjkSource = fs.readFileSync(new URL('../mobile/vendor/markdown-it-cjk-friendly.min.js', import.meta.url), 'utf8')
const appPath = fileURLToPath(new URL('../mobile/app.js', import.meta.url))
const mdPath = fileURLToPath(new URL('../mobile/vendor/markdown-it.min.js', import.meta.url))
const cjkPath = fileURLToPath(new URL('../mobile/vendor/markdown-it-cjk-friendly.min.js', import.meta.url))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeout = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error('waitFor timeout')
}

function makeWebSocketClass() {
  return class FakeWebSocket {
    static instances = []
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.onopen = null
      this.onmessage = null
      this.onclose = null
      this.onerror = null
      this.constructor.instances.push(this)
    }
    send(payload) {
      this.sent.push(JSON.parse(payload))
    }
    close() {
      this.readyState = 3
      if (this.onclose) this.onclose({})
    }
    open() {
      this.readyState = 1
      if (this.onopen) this.onopen({})
    }
    error() {
      if (this.onerror) this.onerror({})
    }
    emit(streamId, value) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'item', streamId, value }) })
    }
  }
}

const SESSIONS = [
  { sessionId: 's1', updatedAt: 100, blank: false, running: true, projections: { values: { title: 'Alpha' } } },
  { sessionId: 's2', updatedAt: 90, blank: false, projections: { values: { title: 'Beta' } } },
  { sessionId: 's3', updatedAt: 80, blank: true },
  { sessionId: 's4', updatedAt: 70, blank: false, origin: 'subagent', parentSessionId: 's1' },
  { sessionId: 's5', updatedAt: 60, blank: false, projections: { values: { title: 'Archived' } } },
  { sessionId: 's6', updatedAt: 50, blank: false, projections: { values: { title: 'Loose' } } },
]
const WORKSPACES = [
  { workspaceId: 'w1', title: 'W One', path: '/w1', sessionIds: ['s1', 's2', 's3', 's5'] },
  { workspaceId: 'w2', title: 'Empty', path: '/w2', sessionIds: [] },
]
const ARCHIVED = ['s5']

// opts.storage：app.js 跑之前先写进 localStorage 的键值（测本机偏好的读档路径）。
// opts.cssVars：app.js 跑之前先写到 <html> 行内样式的 CSS 变量（覆盖样式表里的值）。
// opts.rpcHang：路径后缀列表，命中的 RPC 永不返回，直到 fetch 收到中止信号。
// opts.longTimerMs：把 app.js 里 60 秒及以上的定时器缩到这个毫秒数（只用来测超时）。
// opts.timerLog：数组，记下 app.js 每个 setTimeout 的原始时长（用来分辨不同请求的上限）。
// opts.noMarkdown：不注入 vendor 的 markdown-it，测 app.js 的纯文本回落路径。
function createApp(opts = {}) {
  const errors = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (error) => errors.push(error))
  const dom = new JSDOM(html, {
    url: 'https://pmdsh.cc/dsh-web-mobile-pmsfh/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
  })
  const { window } = dom
  window.console.error = (...args) => errors.push(args.map(String).join(' '))
  window.addEventListener('error', (event) => errors.push(String(event.message)))
  window.addEventListener('unhandledrejection', (event) => errors.push(`rejection:${String(event.reason)}`))

  const calls = []
  const hang = opts.rpcHang || []
  // opts.rpc：按路径后缀给 RPC 返回自定义 value；返回 { __error } 则模拟业务错误。
  const RPC = opts.rpc || {}
  window.fetch = async (url, init = {}) => {
    const path = String(url)
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ path, body, signal: init.signal })
    if (hang.some((suffix) => path.endsWith(suffix))) {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new window.DOMException('aborted', 'AbortError')))
      })
    }
    let value = {}
    if (path.endsWith('/api/session/list')) value = { items: opts.sessions || SESSIONS }
    else if (path.endsWith('/api/session/models')) value = { groups: [] }
    else if (path.endsWith('/api/commands/execute')) value = { commandId: 'cmd-1', result: { kind: 'success' } }
    const custom = Object.keys(RPC).find((suffix) => path.endsWith(suffix))
    if (custom) {
      const out = RPC[custom](body)
      if (out && out.__status) {
        return {
          ok: false,
          status: out.__status,
          headers: { get: () => null },
          json: async () => ({}),
        }
      }
      if (out && out.__error) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ result: { ok: false, error: typeof out.__error === 'string' ? { message: out.__error } : out.__error } }),
        }
      }
      value = out
    }
    // 新版端点默认 404，让存量用例继续走 session/modelCatalog 回退；新用例
    // 显式桩 /api/models/catalog 才走主路径。
    if (!custom && path.endsWith('/api/models/catalog')) {
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        json: async () => ({}),
      }
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ result: { ok: true, value } }),
    }
  }
  const WS = makeWebSocketClass()
  window.WebSocket = WS
  // 宿主按检测到的门禁给 <html data-gate> 打标（见 lib/gates.js）；这里默认按
  // 现用的 auth-gate 测，传 opts.gate 覆盖（null 或 'unknown' 测隐藏退出入口）。
  if (opts.gate !== null) window.document.documentElement.setAttribute('data-gate', opts.gate === undefined ? 'auth-gate' : String(opts.gate))
  for (const [key, value] of Object.entries(opts.storage || {})) window.localStorage.setItem(key, value)
  // jsdom 默认不取外链样式表：把真实 app.css 内联进去，getComputedStyle 才有东西可读。
  // opts.css === false 时不内联：测样式表未就绪、app.js 读不到基准的那条路径。
  if (opts.css !== false) {
    const style = window.document.createElement('style')
    style.textContent = cssSource
    window.document.head.appendChild(style)
  }
  for (const [name, value] of Object.entries(opts.cssVars || {})) window.document.documentElement.style.setProperty(name, value)
  const context = dom.getInternalVMContext()
  if (opts.longTimerMs || opts.timerLog || opts.reconnectMs) {
    // 只缩短长定时器（rpc 的超时），记下原始时长再缩。opts.reconnectMs 把重连退避
    // （800ms 起、上限 15s）与断开满 10 秒的红灯判定这类中等定时器也缩到指定值，
    // 只在测断线链路时开；配合 opts.mockNow 推进 Date.now（红灯判定读真实时钟）。
    context.__timerLog = opts.timerLog || []
    const long = opts.longTimerMs ? `ms >= 60000 ? ${Number(opts.longTimerMs)} : ms` : 'ms'
    const scaled = opts.reconnectMs ? `ms >= 300 && ms < 60000 ? ${Number(opts.reconnectMs)} : (${long})` : long
    vm.runInContext(`(function () { var real = setTimeout; setTimeout = function (fn, ms) { __timerLog.push(ms); return real(fn, ${scaled}) } })()`, context)
  }
  if (opts.mockNow) {
    context.__now = Date.now()
    vm.runInContext('(function () { Date.now = function () { return __now } })()', context)
  }
  if (!opts.noMarkdown) {
    vm.runInContext(mdSource, context, { filename: mdPath })
    vm.runInContext(cjkSource, context, { filename: cjkPath })
  }
  vm.runInContext(appSource, context, { filename: appPath })

  const ws = WS.instances[0]
  assert.ok(ws, 'app should open one mux socket')
  if (!opts.manualOpen) {
    ws.open()
    ws.emit('ev', { type: 'ready', clientId: 'client-1' })
    ws.emit('ws', { type: 'baseline', value: { items: opts.workspaces || WORKSPACES, archivedSessionIds: ARCHIVED } })
  }

  return { dom, window, document: window.document, ws, calls, errors, tick: (ms) => { if (opts.mockNow) context.__now += ms } }
}

// 记下 toast 先后显示过的文字：toast 复用同一个 .mtoast 元素，只改它的文本节点。
function watchToasts(app) {
  const texts = []
  const node = (m) => (m.type === 'characterData' ? m.target : m.addedNodes[0])
  const observer = new app.window.MutationObserver((records) => {
    for (const m of records) {
      const n = node(m)
      if (n && n.nodeType === 3 && n.parentElement && n.parentElement.classList.contains('mtoast')) texts.push(n.textContent)
    }
  })
  observer.observe(app.document.body, { subtree: true, childList: true, characterData: true })
  return texts
}

async function openChat(app, id = 's1') {
  app.window.history.replaceState(null, '', `#/s/${id}`)
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.ws.sent.some((frame) => frame.streamId === `sf-${id}`))
}

function emitSnapshot(app, records, id = 's1', cursor = 10) {
  app.ws.emit(`sf-${id}`, {
    type: 'snapshot',
    header: { running: false },
    cursor,
    hasMore: false,
    projections: { values: {} },
    records,
  })
}

async function openChatWithCard(app) {
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const now = Date.now()
  emitSnapshot(app, [
    {
      event: {
        seq: 1, type: 'tool/call', time: now,
        data: { callId: 'c1', name: 'terminal_send', arguments: JSON.stringify({ text: 'echo hi' }) },
      },
    },
  ])
  await waitFor(() => app.document.querySelectorAll('.tcard').length === 1)
}

test('list groups by workspace and hides archived, blank and subagent sessions', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const titles = [...app.document.querySelectorAll('.srow .t')].map((node) => node.textContent)
  assert.deepEqual(titles, ['Alpha', 'Beta', 'Loose'])
  assert.equal(app.document.querySelectorAll('.srow .dot.run').length, 0, 'running sessions no longer show a breathing dot')
  assert.equal(app.document.querySelectorAll('.srow .dot.unread').length, 0)

  const groups = [...app.document.querySelectorAll('.ws-group')].map((node) => ({
    name: node.querySelector('.ws-name').textContent,
    rows: node.querySelectorAll('.srow').length,
  }))
  assert.deepEqual(groups, [
    { name: 'W One', rows: 2 },
    { name: 'Empty', rows: 0 },
    { name: 'Ungrouped', rows: 1 },
  ])
  assert.equal(app.document.querySelectorAll('.ws-empty-hint').length, 1)
  assert.equal(app.document.querySelectorAll('.ws-empty-cta').length, 1)
  assert.equal(app.document.querySelectorAll('.ws-group .empty-cta').length, 0, 'an empty group carries a light link, not the first screen\'s primary button')
  assert.deepEqual(app.errors, [])
})

test('an empty workspace path falls back to the localized default name', async (t) => {
  const workspaces = [{ workspaceId: 'w0', title: '', path: '', sessionIds: ['s1'] }]
  const en = createApp({ workspaces })
  t.after(() => en.dom.window.close())
  await waitFor(() => en.document.querySelector('.ws-head'))
  assert.equal(en.document.querySelector('.ws-name').textContent, 'Default workspace')

  const zh = createApp({ storage: { 'dsh-web-mobile-pmsfh:lang': 'zh' }, workspaces })
  t.after(() => zh.dom.window.close())
  await waitFor(() => zh.document.querySelector('.ws-head'))
  assert.equal(zh.document.querySelector('.ws-name').textContent, '默认工作区')
  assert.deepEqual(en.errors, [])
  assert.deepEqual(zh.errors, [])
})

test('side-origin sessions stay out of the list', async (t) => {
  const side = { sessionId: 's-side', updatedAt: 40, blank: false, origin: 'side', parentSessionId: 's1', projections: { values: { title: 'Side fork' } } }
  // 没有 parentSessionId 的 side 是防御面：旧过滤只看 origin !== 'subagent'，
  // 会把它当成顶层会话放出来；新规则按「有任何 origin 就不进列表」收口。
  const orphan = { sessionId: 's-side-orphan', updatedAt: 39, blank: false, origin: 'side', projections: { values: { title: 'Side orphan' } } }
  const app = createApp({ sessions: [...SESSIONS, side, orphan] })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  assert.ok(!app.document.body.textContent.includes('Side fork'))
  assert.ok(!app.document.body.textContent.includes('Side orphan'))
  assert.deepEqual(app.errors, [])
})

test('chat snapshot folds messages, markdown and tool cards', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)

  const now = Date.now()
  app.ws.emit('sf-s1', {
    type: 'snapshot',
    header: { running: false },
    cursor: 10,
    hasMore: false,
    projections: { values: {} },
    records: [
      {
        event: {
          seq: 1, type: 'user/message', time: now,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
        },
      },
      {
        event: {
          seq: 2, type: 'assistant/chunk', time: now,
          data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '**answer**' } },
        },
      },
      {
        event: {
          seq: 3, type: 'assistant/message', time: now,
          data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '**answer**' }] } },
        },
      },
      {
        event: {
          seq: 4, type: 'tool/call', time: now,
          data: { callId: 'c1', name: 'terminal_send', arguments: JSON.stringify({ text: 'echo hi' }) },
        },
      },
      {
        event: {
          seq: 5, type: 'tool/result', time: now,
          // 0.3.0-rc.4 实测形状：toolCallId 在外层 message 上，文本块直接在 message.content。
          data: { message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'done' }] } },
        },
      },
    ],
  })

  await waitFor(() => app.document.querySelectorAll('.msg').length >= 2)
  assert.match(app.document.querySelector('.msg.user').textContent, /hello/)
  assert.ok(app.document.querySelector('.msg.assistant .md strong'))
  assert.equal(app.document.querySelector('.tcard .tc-sum').textContent, 'echo hi')
  assert.equal(app.document.querySelector('.tcard .tc-result').textContent, 'done')
  assert.equal(app.document.querySelector('.tcard .tc-st').textContent, '✓')
  // 展开后参数与结果都在：参数按字段名 + 原文显示，结果带小节名。
  const head = app.document.querySelector('.tcard .tc-head')
  head.click()
  const body = app.document.querySelector('.tcard .tc-body')
  assert.equal(body.hidden, false)
  assert.deepEqual([...body.querySelectorAll('.tc-label')].map((n) => n.textContent), ['Arguments', 'Result'])
  assert.equal(app.document.querySelector('.tcard .tc-k').textContent, 'text')
  assert.ok(body.textContent.includes('echo hi'))
  assert.ok(body.textContent.includes('done'))

  app.window.__dshwm.dispatch('session/event', {
    sessionId: 's1',
    event: {
      seq: 20, type: 'assistant/chunk', time: now,
      data: { turn: 2, step: 1, chunk: { type: 'text-delta', index: 0, text: 'live **bold**' } },
    },
  })
  await waitFor(() => app.document.querySelectorAll('.msg.assistant.live').length === 1)
  app.window.__dshwm.dispatch('session/event', {
    sessionId: 's1',
    event: {
      seq: 21, type: 'assistant/message', time: now,
      data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'live **bold**' }] } },
    },
  })
  await waitFor(() => app.document.querySelectorAll('.msg.assistant.live').length === 0)
  assert.ok(app.document.querySelectorAll('.msg.assistant .md strong').length >= 2)
  assert.deepEqual(app.errors, [])
})

test('a legacy nested tool result block still fills the card', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const now = Date.now()
  emitSnapshot(app, [
    { event: { seq: 1, type: 'tool/call', time: now, data: { callId: 'c1', name: 'read_file', arguments: JSON.stringify({ file_path: '/a/b.md', flags: { lines: 3 } }) } } },
    { event: { seq: 2, type: 'tool/result', time: now, data: { message: { content: [{ toolCallId: 'c1', content: [{ type: 'text', text: 'old style' }] }] } } } },
  ])
  await waitFor(() => app.document.querySelector('.tcard'))
  assert.equal(app.document.querySelector('.tcard .tc-result').textContent, 'old style')
  assert.equal(app.document.querySelector('.tcard .tc-st').textContent, '✓')
  // 非字符串参数按 JSON 缩进展开
  assert.ok(app.document.querySelector('.tcard .tc-args').textContent.includes('"lines": 3'))
  assert.equal(app.document.querySelector('.tcard .tc-k').textContent, 'file_path')
  assert.deepEqual(app.errors, [])
})

test('a live tool result fills a pending card and a failed one is marked', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  app.window.__dshwm.dispatch('session/event', { sessionId: 's1', event: { seq: 11, type: 'tool/call', time: Date.now(), data: { callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'rm nope' }) } } })
  await waitFor(() => app.document.querySelector('.tcard'))
  assert.equal(app.document.querySelector('.tcard .tc-st').textContent, '…')
  assert.equal(app.document.querySelector('.tcard .tc-k').textContent, 'command')
  app.window.__dshwm.dispatch('session/event', { sessionId: 's1', event: { seq: 12, type: 'tool/result', time: Date.now(), data: { message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'No such file' }] } } } })
  await waitFor(() => app.document.querySelector('.tcard .tc-st').textContent === '✗')
  assert.ok(app.document.querySelector('.tcard.bad'))
  assert.equal(app.document.querySelector('.tcard .tc-result').textContent, 'No such file')
  assert.deepEqual(app.errors, [])
})

test('a hung RPC is cut off at the timeout and the page says so; a timely one is not', async (t) => {
  // 快照建好输入区就会拉模型目录（POST /api/session/modelCatalog）；这一次永不返回。
  const hung = createApp({ rpcHang: ['/api/session/modelCatalog'], longTimerMs: 20 })
  t.after(() => hung.dom.window.close())
  await waitFor(() => hung.document.querySelectorAll('.srow').length === 3)
  await openChat(hung)
  emitSnapshot(hung, [])
  await waitFor(() => hung.document.querySelector('.mtoast.show'))
  assert.equal(hung.document.querySelector('.mtoast').textContent, 'Request timed out, please retry')
  const call = hung.calls.find((c) => c.path.endsWith('/api/session/modelCatalog'))
  assert.ok(call.signal, 'the request carries an abort signal')
  assert.equal(call.signal.aborted, true, 'the fetch was aborted, not just reported')

  // 按时返回的请求把定时器清掉了：同样的压缩时长下不会冒出超时提示。
  const timely = createApp({ longTimerMs: 20 })
  t.after(() => timely.dom.window.close())
  await waitFor(() => timely.document.querySelectorAll('.srow').length === 3)
  await openChat(timely)
  emitSnapshot(timely, [])
  await waitFor(() => timely.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)
  assert.equal(timely.document.querySelector('.mtoast.show'), null)
  assert.equal(timely.calls.find((c) => c.path.endsWith('/api/session/modelCatalog')).signal.aborted, false)
  assert.deepEqual(timely.errors, [])
  // 模型目录的超时与其它调用点一样留一条 console 记录（席位本身仍静默，不弹第二条提示）。
  assert.deepEqual(hung.errors.filter((e) => !String(e).startsWith('[models]')), [])
})

test('an upload waits its own 300 seconds, and its timeout is announced once', async (t) => {
  const timerLog = []
  const app = createApp({ rpcHang: ['/api/fileUploads/upload'], longTimerMs: 20, timerLog })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)
  const toasts = watchToasts(app)

  // pickAndUpload 自建一个 file input 并点开系统选择器：截下这个 input，绕过对话框直接塞文件。
  const realCreate = app.document.createElement.bind(app.document)
  let picker = null
  app.document.createElement = (tag, ...rest) => {
    const n = realCreate(tag, ...rest)
    if (tag === 'input') { picker = n; n.click = () => {} }
    return n
  }
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Add attachment')).click()
  await waitFor(() => picker)
  app.document.createElement = realCreate
  Object.defineProperty(picker, 'files', { value: [new app.window.File(['hello'], 'a.txt')] })
  const timersBefore = timerLog.length
  picker.dispatchEvent(new app.window.Event('change'))

  const upload = () => app.calls.find((c) => c.path.endsWith('/api/fileUploads/upload'))
  await waitFor(() => upload())
  // 上传一启动就在附件行占位（不再只有转瞬即逝的 toast），失败后占位移除。
  const uploadingChip = () => app.document.querySelector('.c-chip-uploading')
  await waitFor(() => uploadingChip() && uploadingChip().textContent.includes('a.txt'))
  assert.ok(upload().signal, 'the upload carries an abort signal')
  // 上传的上限是 300 秒，不是其余一元请求的 60 秒。
  assert.deepEqual(timerLog.slice(timersBefore).filter((ms) => ms >= 60000), [300000])
  await waitFor(() => upload().signal.aborted)
  await sleep(60)
  // 超时提示 rpc() 已弹过，上传的 catch 不再叠一条「上传失败」；占位 chip 已清。
  assert.deepEqual(toasts, ['Request timed out, please retry'])
  assert.equal(uploadingChip(), null, 'the placeholder chip is removed once the upload settles')
  assert.deepEqual(app.errors.filter((e) => !String(e).startsWith('[upload]')), [])
})

test('while an upload is in flight the attach sheet greys out its upload entry, and re-enables it once settled', async (t) => {
  // 上传窗口留 1.5 秒：够在它挂起期间开面板验证置灰，之后超时中止走「结束后恢复」。
  const app = createApp({ rpcHang: ['/api/fileUploads/upload'], longTimerMs: 1500 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)

  const realCreate = app.document.createElement.bind(app.document)
  const pickers = []
  app.document.createElement = (tag, ...rest) => {
    const n = realCreate(tag, ...rest)
    if (tag === 'input') { pickers.push(n); n.click = () => {} }
    return n
  }
  const item = (text) => [...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes(text))
  const uploadCalls = () => app.calls.filter((c) => c.path.endsWith('/api/fileUploads/upload')).length

  app.document.querySelector('.c-attach').click()
  await waitFor(() => item('Add attachment'))
  assert.equal(item('Add attachment').disabled, false)
  item('Add attachment').click()
  await waitFor(() => pickers.length === 1)
  Object.defineProperty(pickers[0], 'files', { value: [new app.window.File(['hello'], 'slow.bin')] })
  pickers[0].dispatchEvent(new app.window.Event('change'))
  await waitFor(() => uploadCalls() === 1 && app.document.querySelector('.c-chip-uploading'))

  // 占位按会话单键存放，一次只传一个：上传进行中再开面板，「上传」入口置灰改口，
  // 点了不再弹第二个系统选择器；「下载」照常可用。
  app.document.querySelector('.c-attach').click()
  await waitFor(() => item('Uploading…'))
  const greyed = item('Uploading…')
  assert.equal(greyed.disabled, true)
  assert.equal(item('Add attachment'), undefined)
  assert.equal(item('Download workspace file').disabled, false)
  greyed.click()
  await sleep(60)
  assert.equal(pickers.length, 1, 'a disabled entry never opens a second picker')
  assert.equal(uploadCalls(), 1, 'so no second upload can take over the placeholder')
  assert.ok(app.document.querySelector('.c-chip-uploading'), 'the in-flight placeholder is untouched')
  app.document.querySelector('.sheet-close').click()

  // 上传结束（这里是超时中止）占位清掉，入口恢复。
  await waitFor(() => !app.document.querySelector('.c-chip-uploading'), 5000)
  app.document.createElement = realCreate
  app.document.querySelector('.c-attach').click()
  await waitFor(() => item('Add attachment'))
  assert.equal(item('Add attachment').disabled, false)
  assert.equal(item('Uploading…'), undefined)
  assert.deepEqual(app.errors.filter((e) => !String(e).startsWith('[upload]')), [])
})

test('a successful upload swaps the placeholder chip for a real attachment', async (t) => {
  const app = createApp({ rpc: { '/api/fileUploads/upload': () => ({ receiptId: 'r1' }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await sleep(120)

  const realCreate = app.document.createElement.bind(app.document)
  let picker = null
  app.document.createElement = (tag, ...rest) => {
    const n = realCreate(tag, ...rest)
    if (tag === 'input') { picker = n; n.click = () => {} }
    return n
  }
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Add attachment')).click()
  await waitFor(() => picker)
  app.document.createElement = realCreate
  Object.defineProperty(picker, 'files', { value: [new app.window.File(['hello'], 'b.txt')] })
  picker.dispatchEvent(new app.window.Event('change'))

  const uploadingChip = () => app.document.querySelector('.c-chip-uploading')
  await waitFor(() => uploadingChip() && uploadingChip().textContent.includes('b.txt'))
  const chips = () => [...app.document.querySelectorAll('.attach-row .c-chip, [class*="attach"] .c-chip, .c-chip')]
  await waitFor(() => !uploadingChip() && chips().some((c) => c.textContent.includes('b.txt') && c.querySelector('.c-chip-x')))
  // 正式附件带移除按钮，占位不带（receiptId 未到手时无从移除）。
  assert.ok(chips().find((c) => c.textContent.includes('b.txt') && c.querySelector('.c-chip-x')), 'settled chip is removable')
  assert.deepEqual(app.errors, [])
})

test('a failed follow stream offers an in-place retry that reopens the chat', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)

  // 流错误帧：mux 直接回 { type:'error', streamId, error }。
  app.ws.onmessage({ data: JSON.stringify({ type: 'error', streamId: 'sf-s1', error: { message: 'boom' } }) })
  const retry = () => app.document.querySelector('.err .err-retry')
  await waitFor(() => retry() && retry().textContent === 'Retry')
  assert.ok(app.document.querySelector('.err').textContent.includes('Failed to load history'))
  const back = app.document.querySelector('.err .err-back')
  assert.ok(back, 'the error block offers a way back to the list')
  assert.equal(back.textContent, 'Back to sessions')

  const followSent = () => app.ws.sent.filter((f) => f.endpoint === 'session/follow').length
  const before = followSent()
  retry().click()
  // 重试重开会话骨架（loading 态）并重开 follow 流。
  await waitFor(() => followSent() > before)
  assert.ok(app.document.querySelector('.loading'), 'retry shows the loading state again')
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  assert.equal(app.document.querySelector('.err'), null, 'the error block is gone after a successful retry')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[follow]')), [])
})

test('a session that no longer exists says so and offers back to the list', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  app.ws.onmessage({ data: JSON.stringify({ type: 'error', streamId: 'sf-s1', error: { code: 'session/not-found', message: 'session "s1" not found', details: { sessionId: 's1' } } }) })
  const err = () => app.document.querySelector('.err')
  await waitFor(() => err() && err().textContent.includes('Session not found'))
  assert.ok(err().textContent.includes('may have been deleted'))
  assert.equal(app.document.querySelector('.err .err-retry'), null, 'a gone session offers no pointless retry')
  const back = app.document.querySelector('.err .err-back')
  assert.ok(back && back.textContent === 'Back to sessions')
  back.click()
  await waitFor(() => app.window.location.hash === '#/' && app.document.querySelectorAll('.srow').length === 3)
  assert.deepEqual([...app.document.querySelectorAll('.srow .t')].map((n) => n.textContent), ['Alpha', 'Beta', 'Loose'])
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[follow]')), [])
})

test('a load failure upgrades to the archived notice once the archive set syncs', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  app.ws.onmessage({ data: JSON.stringify({ type: 'error', streamId: 'sf-s1', error: { message: 'boom' } }) })
  await waitFor(() => app.document.querySelector('.err') && app.document.querySelector('.err').textContent.includes('Failed to load history'))
  assert.ok(app.document.querySelector('.err .err-retry'), 'a generic failure still retries')
  assert.ok(app.document.querySelector('.err .err-back'), 'a generic failure can go back')

  app.ws.emit('ws', { type: 'archived', archivedSessionIds: ['s5', 's1'] })
  await waitFor(() => app.document.querySelector('.err') && app.document.querySelector('.err').textContent.includes('Session archived'))
  assert.ok(app.document.querySelector('.err').textContent.includes('archived on the desktop'))
  assert.equal(app.document.querySelector('.err .err-retry'), null, 'archived sessions drop the retry')
  assert.ok(app.document.querySelector('.err .err-back'))
  assert.ok(app.ws.sent.some((f) => f.type === 'cancel' && f.streamId === 'sf-s1'), 'the failed follow stream is closed')
})

test('opening an archived session from a restored link shows the archived notice without opening a stream', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.window.history.replaceState(null, '', '#/s/s5')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelector('.err'))
  assert.ok(app.document.querySelector('.err').textContent.includes('Session archived'))
  assert.equal(app.document.querySelector('.err .err-retry'), null)
  assert.equal(app.ws.sent.some((f) => f.endpoint === 'session/follow'), false, 'no follow stream for an archived session')
  const back = app.document.querySelector('.err .err-back')
  assert.ok(back && back.textContent === 'Back to sessions')
  back.click()
  await waitFor(() => app.window.location.hash === '#/' && app.document.querySelectorAll('.srow').length === 3)
  assert.deepEqual([...app.document.querySelectorAll('.srow .t')].map((n) => n.textContent), ['Alpha', 'Beta', 'Loose'])
  assert.deepEqual(app.errors, [])
})

test('archiving the open session replaces the loaded conversation with the archived notice', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  app.ws.emit('ws', { type: 'archived', archivedSessionIds: ['s5', 's1'] })
  await waitFor(() => app.document.querySelector('.err') && app.document.querySelector('.err').textContent.includes('Session archived'))
  assert.equal(app.document.querySelector('.c-input'), null, 'the composer is gone')
  assert.equal(app.document.querySelector('.err .err-retry'), null)
  assert.ok(app.document.querySelector('.err .err-back'))
  assert.ok(app.ws.sent.some((f) => f.type === 'cancel' && f.streamId === 'sf-s1'), 'the open follow stream is closed')

  // 在途快照/事件帧不得把已归档会话的内容画回来。
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: false }, cursor: 11, hasMore: false, projections: { values: {} }, records: [] })
  assert.equal(app.document.querySelector('.c-input'), null)
  assert.ok(app.document.querySelector('.err').textContent.includes('Session archived'))

  app.document.querySelector('.err .err-back').click()
  await waitFor(() => app.window.location.hash === '#/' && app.document.querySelectorAll('.srow').length === 2)
  assert.deepEqual([...app.document.querySelectorAll('.srow .t')].map((n) => n.textContent), ['Beta', 'Loose'], 'the archived session stays out of the list')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[follow]')), [])
})

test('a failed "load older" toasts, restores the button and stays retryable', async (t) => {
  let pageCalls = 0
  const app = createApp({ rpc: { '/api/session/events': () => { pageCalls++; return { __error: 'boom' } } } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // hasMore:true + cursor 才会渲染「加载更早」按钮（emitSnapshot 写死 hasMore:false，这里手动发）。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: true,
    projections: { values: {} },
    records: [{ event: { type: 'message', seq: 8, data: { role: 'user', content: 'hi' } } }],
  })
  await waitFor(() => app.document.querySelector('.older'))

  const toasts = watchToasts(app)
  const older = () => app.document.querySelector('.older')
  older().click()
  await waitFor(() => toasts.includes('Failed to load history'))
  // 按钮立刻恢复文案与可点状态：不卡「加载中…」，再点一次发出第二次分页请求。
  await waitFor(() => older().textContent === 'Load older messages')
  older().click()
  await waitFor(() => pageCalls === 2)
  assert.deepEqual(toasts, ['Failed to load history'], 'each failure announces once')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[older]')), [])
})

// ── #47 渲染性能防线：尾部窗口 / 近顶补 fold / 翻页前插 / 重放守卫 ──────
// 记录构造：seq 连续的 user/assistant 交替消息，时间戳每条 +1s——连续且同日，
// 不触发时间分隔锚，.msg 计数才与事件数一一对应。
function msgRecords(from, count) {
  const out = []
  for (let i = 0; i < count; i++) {
    const seq = from + i
    const ts = 1700000000000 + seq * 1000
    if (seq % 2 === 1) {
      out.push({ event: { seq, type: 'user/message', time: ts, data: { content: 'u' + seq, source: { kind: 'user' } } } })
    } else {
      out.push({ event: { seq, type: 'assistant/message', time: ts, data: { turn: Math.ceil(seq / 2), step: 1, message: { content: [{ type: 'text', text: 'a' + seq }] } } } })
    }
  }
  return out
}

// 稀疏记录：visible(seq) 为真的 seq 渲染成可见消息，其余是注入上下文（折叠后不产生
// 节点）——摆出「尾部窗口事件不少、可见内容很少」的会话。时间戳同样连续且同日。
function sparseRecords(count, visible) {
  const out = []
  for (let seq = 1; seq <= count; seq++) {
    const human = visible(seq)
    out.push({
      event: {
        seq, type: 'user/message', time: 1700000000000 + seq * 1000,
        data: { content: (human ? 'u' : 'injected context ') + seq, source: { kind: human ? 'user' : 'plugin' } },
      },
    })
  }
  return out
}

// jsdom 没有布局：滚动数值挂在 HTMLElement 原型桩上、只对 .chat 生效（每个用例各建
// 一个 window，互不串）。.chat 要到快照到达才建出来，而首屏渲染那一刻就要读到数值，
// 所以不挂在实例上——发快照之前先装。scrollHeight 按 .msg 计数 ×50 估算，older 按钮、
// 空态行、时间锚不算，补偿断言才稳定；scrollTop 的写入与真实浏览器一样夹在
// [0, scrollHeight - clientHeight]，不足一屏时写什么都是 0。
function stubScrollBox(app, clientHeight = 800) {
  const proto = app.window.HTMLElement.prototype
  const isChat = (node) => node.classList && node.classList.contains('chat')
  const state = { top: 0 }
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get() { return isChat(this) ? clientHeight : 0 } })
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get() { return isChat(this) ? app.document.querySelectorAll('.chat-log .msg').length * 50 : 0 },
  })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get() { return isChat(this) ? state.top : 0 },
    set(v) {
      if (isChat(this)) state.top = Math.max(0, Math.min(v, this.scrollHeight - clientHeight))
    },
  })
  return state
}

const scrollEvt = (app) => new app.window.Event('scroll')

// 可控高度的滚动桩：模拟 content-visibility:auto 的「先按占位计高、真实排版
// 落地后变高」——height 由用例改，top 与真实浏览器一样夹在 [0, height - client]。
function stubGrowingScrollBox(app, clientHeight, height) {
  const proto = app.window.HTMLElement.prototype
  const isChat = (node) => node.classList && node.classList.contains('chat')
  const st = {
    height,
    top: 0,
    setHeight(v) { st.height = v },
  }
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get() { return isChat(this) ? clientHeight : 0 } })
  Object.defineProperty(proto, 'scrollHeight', { configurable: true, get() { return isChat(this) ? st.height : 0 } })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get() { return isChat(this) ? st.top : 0 },
    set(v) { if (isChat(this)) st.top = Math.max(0, Math.min(v, st.height - clientHeight)) },
  })
  return st
}

test('a long history folds only the tail window on first paint', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 内容超过一屏（200 条 ×50 > 800）：首屏到此为止，余下的积压等滚动。
  stubScrollBox(app)
  // 600 条事件（300 对问答）：窗口 200 → 只折叠尾部 200 条，全量重放会是 600 条。
  emitSnapshot(app, msgRecords(1, 600), 's1', 600)
  await waitFor(() => app.document.querySelectorAll('.msg').length === 200)
  assert.equal(app.document.querySelectorAll('.msg').length, 200, 'the tail window is all that folds')
  assert.ok(app.document.querySelector('.msg').textContent.includes('u401'), 'the window opens at a message boundary, not mid-turn')
  const msgs = [...app.document.querySelectorAll('.msg')]
  assert.ok(msgs[msgs.length - 1].textContent.includes('a600'), 'the newest message is intact at the tail')
  assert.equal(app.document.querySelector('.older'), null, 'the button waits for the backlog to clear even when hasMore')
  assert.deepEqual(app.errors, [])
})

test('a tail window shorter than the screen keeps folding until the history scrolls', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 700 条事件、每条可见消息 50px、视口 800px：尾部窗口（501–700）只折出 4 条消息
  // （200px），不足一屏；积压里每补一批（100 条）多出 4 条（200px）。第 3 批后正好
  // 一屏，仍没有滚动条；第 4 批才出现——补到那里为止，最后一批积压留给滚动。
  const state = stubScrollBox(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 700, hasMore: true,
    projections: { values: {} },
    records: sparseRecords(700, (seq) => seq % (seq > 500 ? 50 : 25) === 0),
  })
  await waitFor(() => app.document.querySelectorAll('.msg').length === 20)
  const msgs = [...app.document.querySelectorAll('.msg')]
  assert.equal(msgs.length, 20, 'folding goes on while the content is no taller than the screen, then stops')
  assert.ok(msgs[0].textContent.includes('u125'), 'the folded batches land on top in order')
  assert.ok(msgs[msgs.length - 1].textContent.includes('u700'), 'the tail stays intact at the bottom')
  assert.equal(app.document.querySelector('.older'), null, 'the remaining backlog still waits for scrolling')
  assert.equal(state.top, 20 * 50 - 800, 'the view stays pinned to the bottom while older history lands above')
  assert.deepEqual(app.errors, [])
})

test('a backlog with nothing visible is folded to the end on first paint so older pages stay reachable', async (t) => {
  const app = createApp({ rpc: { '/api/session/events': () => ({ records: msgRecords(1, 4), hasMore: false }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 300 条全是注入上下文：怎么补都不会出现滚动条，积压只能补完。补完之后
  // 「加载更早」接管——屏上是空态行，而会话里其实有更早的消息。
  stubScrollBox(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 300, hasMore: true,
    projections: { values: {} },
    records: sparseRecords(300, () => false),
  })
  await waitFor(() => app.document.querySelector('.older'))
  assert.equal(app.document.querySelectorAll('.msg').length, 0)
  assert.ok(app.document.querySelector('.chat-log .empty-note'), 'nothing visible is folded, so the empty note stays')
  assert.equal(app.document.querySelector('.chat-log').firstElementChild, app.document.querySelector('.older'), 'the button sits on top of the log')
  app.document.querySelector('.older').click()
  await waitFor(() => app.document.querySelectorAll('.msg').length === 4)
  assert.equal(app.document.querySelector('.empty-note'), null, 'the empty note leaves once a visible message is folded in')
  assert.equal(app.document.querySelector('.older'), null, 'hasMore=false removes the button')
  assert.deepEqual(app.errors, [])
})

test('scrolling near the top folds a backlog batch and keeps the viewport anchored', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 400 条 user 消息：首屏 200 条，200 条积压；hasMore:true 但积压未清 → 无按钮。
  // 桩要在快照之前装好：200 条 ×50 超过一屏，首屏才停在窗口上。
  const state = stubScrollBox(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 400, hasMore: true,
    projections: { values: {} },
    records: msgRecords(1, 400),
  })
  // 每批 100 条都是整段重渲染；全量并行时这里实测从 ~0.6s 拖到 2.3s，默认 2s 会偶发超时。
  await waitFor(() => app.document.querySelectorAll('.msg').length === 200, 5000)
  assert.equal(app.document.querySelector('.older'), null, 'the backlog owns the top edge first')
  await sleep(200) // scrollBottom 的程序滚动窗口过期后再触发手势
  state.top = 300
  app.document.querySelector('.chat').dispatchEvent(scrollEvt(app))
  await waitFor(() => app.document.querySelectorAll('.msg').length === 300, 5000)
  assert.equal(state.top, 300 + 100 * 50, 'scrollTop compensates for the folded batch')
  // 视口锚定：补 fold 之前的首条（u201，窗口起点）在补完后仍紧贴折叠点下方。
  const msgs1 = [...app.document.querySelectorAll('.msg')]
  assert.ok(msgs1[100].textContent.includes('u201'), 'the old first message stays right below the fold point')
  await sleep(220) // 第一批补偿也走程序滚动，等它的忽略窗口过期
  state.top = 200
  app.document.querySelector('.chat').dispatchEvent(scrollEvt(app))
  await waitFor(() => app.document.querySelectorAll('.msg').length === 400, 5000)
  assert.equal(state.top, 200 + 100 * 50, 'the second batch compensates the same way')
  assert.equal(app.document.querySelectorAll('.tsep').length, 0, 'continuous timestamps never drop anchors mid-batch')
  // 积压清完（foldStart=0）且 hasMore → 按钮从这里开始接管。
  await waitFor(() => app.document.querySelector('.older'))
  assert.deepEqual(app.errors, [])
})

test('loading older prepends the fetched page without rebuilding the tree', async (t) => {
  const bodies = []
  const app = createApp({
    rpc: {
      '/api/session/events': (body) => {
        bodies.push(body)
        return { records: msgRecords(9, 6), hasMore: false }
      },
    },
  })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 24, hasMore: true,
    projections: { values: {} },
    records: msgRecords(15, 10),
  })
  await waitFor(() => app.document.querySelector('.older'))
  const before = [...app.document.querySelectorAll('.msg')]
  assert.equal(before.length, 10)
  app.document.querySelector('.older').click()
  await waitFor(() => app.document.querySelectorAll('.msg').length === 16)
  const after = [...app.document.querySelectorAll('.msg')]
  for (let i = 0; i < before.length; i++) {
    assert.ok(after[i + 6].isSameNode(before[i]), 'existing nodes keep their identity — no replay')
  }
  assert.ok(after[0].textContent.includes('u9'), 'the fetched page lands on top in order')
  assert.ok(after[5].textContent.includes('a14'))
  assert.ok(after[6].textContent.includes('u15'), 'the boundary stays in sequence')
  assert.equal(app.document.querySelector('.older'), null, 'hasMore=false removes the button')
  const args = bodies[0].payload.args.request
  assert.equal(args.beforeSeq, 15, 'pagination anchors at the window base')
  assert.equal(args.maxMessages, 20)
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[older]')), [])
})

test('loading older under an empty note keeps the prepend working and drops the note', async (t) => {
  const T0 = 1700000000000
  const injected = (seq) => ({ event: { seq, type: 'user/message', time: T0, data: { source: { kind: 'plugin' }, content: 'injected context' } } })
  const app = createApp({ rpc: { '/api/session/events': () => ({ records: msgRecords(1, 4), hasMore: false }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 窗口里全是不可见的注入上下文：空态行在屏，「加载更早」是日志的首个节点。
  // 空态行因此成了前插锚点——取回的页里有可见消息时，锚点必须先让位。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 3, hasMore: true,
    projections: { values: {} },
    records: [injected(1), injected(2), injected(3)],
  })
  await waitFor(() => app.document.querySelector('.older'))
  assert.ok(app.document.querySelector('.chat-log .empty-note'), 'a window without visible messages shows the empty note')
  app.document.querySelector('.older').click()
  await waitFor(() => app.document.querySelectorAll('.msg').length === 4)
  assert.equal(app.document.querySelector('.empty-note'), null, 'the empty note leaves once a visible message is folded in')
  const msgs = [...app.document.querySelectorAll('.msg')]
  assert.ok(msgs[0].textContent.includes('u1'), 'the fetched page still lands on top')
  assert.ok(msgs[3].textContent.includes('a4'), 'the page keeps its order')
  assert.equal(msgs[0].previousElementSibling, null, 'nothing stale is left above the fetched page')
  assert.equal(app.document.querySelector('.older'), null, 'hasMore=false removes the button')
  assert.deepEqual(app.errors, [])
})

test('replaying older history never touches the live tail state', async (t) => {
  const T0 = 1700000000000
  const older = [
    { event: { seq: 2, type: 'session/title', time: T0, data: { title: 'outdated title' } } },
    { event: { seq: 3, type: 'user/message', time: T0, data: { content: 'q1', source: { kind: 'user' } } } },
    { event: { seq: 4, type: 'assistant/message', time: T0, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'old reply' }] } } } },
    { event: { seq: 5, type: 'turn/end', time: T0, data: {} } },
    { event: { seq: 6, type: 'user/message', time: T0, data: { content: 'q2', source: { kind: 'user' } } } },
    { event: { seq: 7, type: 'assistant/message', time: T0, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'old reply 2' }] } } } },
    { event: { seq: 8, type: 'turn/end', time: T0, data: {} } },
  ]
  const app = createApp({ rpc: { '/api/session/events': () => ({ records: older, hasMore: false }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 尾部只有 turn/start：running 会话等首个助手字节，占位在屏。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: true }, cursor: 20, hasMore: true,
    projections: { values: {} },
    records: [{ event: { seq: 20, type: 'turn/start', time: T0, data: {} } }],
  })
  await waitFor(() => app.document.querySelector('.thinking'))
  const sendLabel = () => app.document.querySelector('.c-send').getAttribute('aria-label')
  assert.equal(sendLabel(), 'Stop')
  app.document.querySelector('.older').click()
  await waitFor(() => app.document.querySelectorAll('.msg').length >= 3)
  assert.ok(app.document.querySelector('.thinking'), 'the placeholder survives the replay')
  assert.equal(sendLabel(), 'Stop', 'the composer stays in the running state')
  assert.equal(app.document.querySelector('.hd h1').textContent, 'Alpha', 'stale titles do not overwrite')
  assert.equal(app.document.querySelectorAll('.msg.live').length, 0, 'replayed bubbles are upgraded to final renders')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[older]')), [])
})

test('folding a short tail on first paint never touches the live tail state', async (t) => {
  const T0 = 1700000000000
  const at = (seq, type, data) => ({ event: { seq, type, time: T0 + seq * 1000, data } })
  const injected = (seq) => at(seq, 'user/message', { content: 'injected context ' + seq, source: { kind: 'plugin' } })
  // 1200 条：尾部窗口（1001–1200）几乎全是注入上下文，末尾是当前回合的 turn/start；
  // 积压每 100 条的开头是一组旧回合（过期标题、提问、回答、回合结束）。
  const records = []
  for (let seq = 1; seq <= 1000; seq++) {
    const m = (seq - 1) % 100
    if (m === 0) records.push(at(seq, 'session/title', { title: 'outdated title' }))
    else if (m === 1) records.push(at(seq, 'user/message', { content: 'q' + seq, source: { kind: 'user' } }))
    else if (m === 2) records.push(at(seq, 'assistant/message', { turn: seq, step: 1, message: { content: [{ type: 'text', text: 'a' + seq }] } }))
    else if (m === 3) records.push(at(seq, 'turn/end', {}))
    else records.push(injected(seq))
  }
  for (let seq = 1001; seq < 1200; seq++) records.push(injected(seq))
  records.push(at(1200, 'turn/start', {}))
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const state = stubScrollBox(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: true }, cursor: 1200, hasMore: false,
    projections: { values: {} },
    records,
  })
  // 尾部只折出占位行，不足一屏：首屏连补 9 批（18 条消息，900px 超过视口），剩一批积压。
  await waitFor(() => app.document.querySelectorAll('.msg').length === 18)
  const liveIntact = () => {
    assert.equal(app.document.querySelector('.c-send').getAttribute('aria-label'), 'Stop', 'the composer stays in the running state')
    assert.ok(app.document.querySelector('.thinking'), 'the placeholder for the current turn survives')
    assert.equal(app.document.querySelector('.hd h1').textContent, 'Alpha', 'stale titles do not overwrite')
    assert.equal(app.document.querySelectorAll('.msg.live').length, 0, 'replayed bubbles are upgraded to final renders')
  }
  liveIntact()
  // 滚动触发的补 fold 走的是同一条守卫。
  await sleep(220)
  state.top = 100
  app.document.querySelector('.chat').dispatchEvent(scrollEvt(app))
  await waitFor(() => app.document.querySelectorAll('.msg').length === 20)
  liveIntact()
  assert.deepEqual(app.errors, [])
})

test('font-size changes keep a bottom-stuck view pinned and never drag history back', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, msgRecords(1, 4), 's1', 4)
  await waitFor(() => app.document.querySelectorAll('.msg').length === 4)
  const box = app.document.querySelector('.chat')
  // 固定布局桩：scrollHeight 恒 10000 → 粘底即 scrollTop 被写到 10000。
  Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 800 })
  Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 10000 })
  const state = { top: 0 }
  Object.defineProperty(box, 'scrollTop', {
    configurable: true,
    get: () => state.top,
    set: (v) => { state.top = v },
  })
  state.top = 9200
  app.document.querySelector('.chat').dispatchEvent(scrollEvt(app))
  await sleep(220) // scrollBottom 的程序滚动窗口过期
  app.document.querySelector('.hd button[aria-label="More"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  app.document.querySelector('.sheet .si-row').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .fs-step-btn').length === 2)
  app.document.querySelector('.sheet .fs-step-btn[data-step="1"]').click()
  assert.equal(state.top, 10000, 'a pinned view re-pins to the bottom after the change')
  // 正在翻历史（不在底部）时切档：视口不被强行拉回。先等切 1.125 档的
  // 忽略窗口与再钉 rAF 都走完，再把视口摆到历史位置触发手势——顺序不能
  // 反：rAF 的再钉发生在手势翻转 stick 之前，会覆盖提前摆好的 scrollTop。
  await sleep(220)
  state.top = 2000
  app.document.querySelector('.chat').dispatchEvent(scrollEvt(app))
  app.document.querySelector('.sheet .fs-step-btn[data-step="-1"]').click()
  assert.equal(state.top, 2000, 'an unpinned view is left alone')
  assert.deepEqual(app.errors, [])
})

// content-visibility:auto 下没排版过的消息按 64px 占位，scrollHeight 在真实
// 高度落地前偏小；设过一次 scrollTop 后浏览器不会再补滚动事件。这几条钉住
// 「布局稳定后再贴一次底」：重建与实时追加两条路径都要回到真实底部，且不能
// 把上滑读历史的视口拉回来。
test('a snapshot whose messages lay out taller than their placeholder still lands on the true bottom', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const st = stubGrowingScrollBox(app, 700, 1000)
  emitSnapshot(app, msgRecords(1, 20), 's1', 20)
  await waitFor(() => app.document.querySelectorAll('.msg').length === 20)
  assert.equal(st.top, 300, 'the first pass pins against the placeholder height')
  st.setHeight(3200)
  await sleep(150)
  assert.equal(st.top, 2500, 'the view re-pins to the real bottom once layout settles')
  assert.deepEqual(app.errors, [])
})

test('a live reply taller than its placeholder is followed to its end instead of staying at the sent message', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const st = stubGrowingScrollBox(app, 700, 900)
  emitSnapshot(app, msgRecords(1, 19), 's1', 19)
  await waitFor(() => app.document.querySelectorAll('.msg').length === 19)
  await sleep(150) // 首屏的复查窗口走完，模拟用户正停在底部看回复
  assert.equal(st.top, 200)
  // 新回复先按占位高度记一笔，随后真实排版撑高。
  st.setHeight(900 + 64)
  app.ws.emit('sf-s1', {
    type: 'event',
    event: {
      seq: 20, type: 'assistant/message', time: Date.now(),
      data: { turn: 10, step: 1, message: { content: [{ type: 'text', text: 'a20' }] } },
    },
  })
  await waitFor(() => app.document.querySelectorAll('.msg').length === 20)
  assert.equal(st.top, 264, 'the first pass only knows the placeholder')
  st.setHeight(3400)
  await sleep(150)
  assert.equal(st.top, 2700, 'the view catches up with the real height of the reply')
  assert.deepEqual(app.errors, [])
})

test('a view scrolled up to read history is not dragged to the bottom when layout grows', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const st = stubGrowingScrollBox(app, 700, 1400)
  emitSnapshot(app, msgRecords(1, 19), 's1', 19)
  await waitFor(() => app.document.querySelectorAll('.msg').length === 19)
  await sleep(220) // 程序滚动的忽略窗口过期后再摆视口
  st.top = 0
  app.document.querySelector('.chat').dispatchEvent(scrollEvt(app))
  st.setHeight(1400 + 64)
  app.ws.emit('sf-s1', {
    type: 'event',
    event: {
      seq: 20, type: 'assistant/message', time: Date.now(),
      data: { turn: 10, step: 1, message: { content: [{ type: 'text', text: 'a20' }] } },
    },
  })
  await waitFor(() => app.document.querySelectorAll('.msg').length === 20)
  st.setHeight(3600)
  await sleep(150)
  assert.equal(st.top, 0, 'an unpinned view stays where the reader left it')
  assert.deepEqual(app.errors, [])
})

test('a late layout change observed on the log re-pins only a bottom-stuck view', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  const observers = []
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; this.targets = []; observers.push(this) }
    observe(el) { this.targets.push(el) }
    disconnect() { this.targets = [] }
  }
  app.window.ResizeObserver = FakeResizeObserver
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const st = stubGrowingScrollBox(app, 700, 900)
  emitSnapshot(app, msgRecords(1, 4), 's1', 4)
  await waitFor(() => app.document.querySelector('.chat-log'))
  assert.equal(observers.length, 1, 'one observer is shared by rebuilds')
  assert.equal(observers[0].targets.length, 1)
  assert.equal(observers[0].targets[0], app.document.querySelector('.chat-log'))
  await sleep(220)
  // 字体 / 图片 / content-visibility 在复查窗口之外把内容撑高：观察者补一次贴底。
  st.setHeight(2000)
  observers[0].cb([])
  assert.equal(st.top, 1300, 'a taller layout re-pins a bottom-stuck view')
  // 用户上滑读历史后，同样的高度变化不应把视口拉回底部。
  await sleep(220)
  st.top = 100
  app.document.querySelector('.chat').dispatchEvent(scrollEvt(app))
  st.setHeight(2600)
  observers[0].cb([])
  assert.equal(st.top, 100, 'an unpinned view is left alone')
  // 重建换了新的日志节点：同一个观察者改盯新节点。
  emitSnapshot(app, msgRecords(1, 4), 's1', 5)
  await waitFor(() => app.document.querySelectorAll('.msg').length === 4)
  assert.equal(observers.length, 1)
  assert.equal(observers[0].targets[0], app.document.querySelector('.chat-log'))
  assert.deepEqual(app.errors, [])
})


test('a timed-out send is announced once and the text goes back in the composer', async (t) => {
  const app = createApp({ rpcHang: ['/api/session/prompt'], longTimerMs: 20 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)
  const toasts = watchToasts(app)

  const input = app.document.querySelector('.c-input')
  input.value = '发不出去的话'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => app.document.querySelector('.c-send').disabled === false)
  await sleep(60)
  // 超时提示 rpc() 已弹过，发送的 catch 不再叠一条「发送失败」；文字照常放回输入框。
  assert.deepEqual(toasts, ['Request timed out, please retry'])
  assert.equal(input.value, '发不出去的话')
  assert.deepEqual(app.errors.filter((e) => !String(e).startsWith('[prompt]')), [])
})

test('a timed-out approval answer is announced once and stays pending for a retry', async (t) => {
  const app = createApp({ rpcHang: ['/api/$events/result'], longTimerMs: 20 })
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)
  const toasts = watchToasts(app)

  app.window.__dshwm.dispatch(
    'approval/request',
    { toolName: 'terminal_send', reason: 'run the probe', callId: 'c1' },
    { clientId: 'client-1', eventId: 'ap1', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.sheet'))
  await sleep(80)
  app.document.querySelector('.sheet-actions .btn-primary').click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  await sleep(60)
  // 超时提示 rpc() 已弹过，应答的 catch 不再叠一条「提交失败」。
  assert.deepEqual(toasts, ['Request timed out, please retry'])
  // 条目留在待处理表：顶栏计数还在，点开能重答。
  assert.equal(app.document.querySelector('.hd .pending').hidden, false)
  assert.deepEqual(app.errors.filter((e) => !String(e).startsWith('[answer]')), [])
})

test('approval modal shows the command, traps focus and answers once', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)

  app.window.__dshwm.dispatch(
    'approval/request',
    { toolName: 'terminal_send', reason: 'run the probe', callId: 'c1' },
    { clientId: 'client-1', eventId: 'ap1', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.sheet'))
  await sleep(80)

  assert.equal(app.document.querySelector('.sheet').getAttribute('aria-label'), 'Approval required')
  assert.equal(app.document.querySelector('.ap-tool').textContent, 'terminal_send')
  assert.equal(app.document.querySelector('.ap-args').textContent, 'echo hi')
  assert.equal(app.document.getElementById('app').inert, true)
  assert.ok(app.document.activeElement.closest('.sheet'))

  app.document.querySelector('.sheet-actions .btn-primary').click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  await waitFor(() => app.document.querySelector('.hd .pending').hidden === true)
  const answer = app.calls.find((call) => call.path.includes('$events/result'))
  assert.ok(answer)
  assert.equal(answer.body.payload.args.outcome.kind, 'result')
  // 主按钮是「拒绝」：点主按钮走的已是 rejected 路径。
  assert.equal(answer.body.payload.args.outcome.value, 'rejected')
  assert.equal(app.document.getElementById('app').inert, false)
  assert.equal(app.document.querySelector('.hd .pending').hidden, true)
  assert.deepEqual(app.errors, [])
})

test('approval keeps Deny on the primary button with Allow once as the secondary', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)

  app.window.__dshwm.dispatch(
    'approval/request',
    { toolName: 'terminal_send', reason: 'run the probe', callId: 'c1' },
    { clientId: 'client-1', eventId: 'ap1', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.sheet'))
  await sleep(80)

  const primary = app.document.querySelector('.sheet-actions .btn-primary')
  const ghost = app.document.querySelector('.sheet-actions .btn-ghost')
  assert.equal(primary.textContent, 'Deny')
  assert.equal(ghost.textContent, 'Allow once')

  ghost.click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  await waitFor(() => app.document.querySelector('.hd .pending').hidden === true)
  const answer = app.calls.find((call) => call.path.includes('$events/result'))
  assert.ok(answer)
  assert.equal(answer.body.payload.args.outcome.value, 'allowed-once')
  assert.deepEqual(app.errors, [])
})

test('question modal submits selected answers', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)

  app.window.__dshwm.dispatch(
    'user-questions/request',
    {
      questions: [{
        id: 'q1',
        header: 'Pick',
        question: 'Pick one',
        multiSelect: false,
        options: [{ label: 'A' }, { label: 'B' }],
      }],
    },
    { clientId: 'client-1', eventId: 'q1', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.q-text'))
  assert.equal(app.document.querySelector('.q-text').textContent, 'Pick one')

  const first = app.document.querySelector('.q-opt')
  assert.equal(first.getAttribute('role'), 'radio')
  assert.equal(first.getAttribute('aria-checked'), 'false')
  first.click()
  assert.equal(first.getAttribute('aria-checked'), 'true')
  assert.equal(app.document.querySelectorAll('.q-opt')[1].getAttribute('aria-checked'), 'false')
  app.document.querySelector('.sheet-actions .btn-primary').click()
  await waitFor(() => !app.document.querySelector('.sheet'))

  const answer = app.calls.find((call) => call.path.includes('$events/result'))
  assert.ok(answer)
  assert.deepEqual(answer.body.payload.args.outcome.value.answers[0].selected, ['A'])
  assert.deepEqual(app.errors, [])
})

test('Escape closes the modal and restores background interactivity', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)

  app.window.__dshwm.dispatch(
    'approval/request',
    { toolName: 'terminal_send', reason: 'run the probe', callId: 'c1' },
    { clientId: 'client-1', eventId: 'ap2', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.sheet'))
  await sleep(80)
  assert.equal(app.document.getElementById('app').inert, true)

  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(app.document.getElementById('app').inert, false)
  assert.deepEqual(app.errors, [])
})

test('long press opens the session action sheet', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const row = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Alpha')
  const touch = new app.window.Event('touchstart', { bubbles: true })
  Object.defineProperty(touch, 'touches', { value: [{ clientX: 10, clientY: 10 }] })
  row.dispatchEvent(touch)
  await sleep(560)
  await waitFor(() => app.document.querySelector('.sheet-title'))

  assert.equal(app.document.querySelector('.sheet-title').textContent, 'Session actions')
  const actions = [...app.document.querySelectorAll('.sheet-item')].map((node) => node.textContent)
  assert.ok(actions.some((text) => text.includes('Archive this session')))
  assert.deepEqual(app.errors, [])
})

test('icon buttons and sheet items carry inline SVG glyphs instead of emoji text', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // 列表页先长按会话行：归档项带 SVG 图标。
  const row = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Alpha')
  const touch = new app.window.Event('touchstart', { bubbles: true })
  Object.defineProperty(touch, 'touches', { value: [{ clientX: 10, clientY: 10 }] })
  row.dispatchEvent(touch)
  await sleep(560)
  await waitFor(() => app.document.querySelector('.sheet-title'))
  const archive = [...app.document.querySelectorAll('.sheet .sheet-item')]
    .find((node) => node.textContent.includes('Archive this session'))
  assert.ok(archive)
  assert.ok(archive.querySelector('svg'))
  // 工厂统一挂 aria-hidden：装饰性图标不进读屏树。
  assert.equal(archive.querySelector('svg').getAttribute('aria-hidden'), 'true')
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))

  // 进会话：附件按钮是回形针 SVG，附件面板两行同样。
  await openChat(app)
  const now = Date.now()
  emitSnapshot(app, [
    { event: { seq: 1, type: 'tool/call', time: now, data: { callId: 'c1', name: 'terminal_send', arguments: JSON.stringify({ text: 'echo hi' }) } } },
  ])
  await waitFor(() => app.document.querySelector('.tcard'))

  const attach = app.document.querySelector('.c-attach')
  assert.ok(attach.querySelector('svg'))
  assert.equal(attach.querySelector('svg').getAttribute('aria-hidden'), 'true')
  attach.click()
  await waitFor(() => app.document.querySelector('.sheet'))
  const items = [...app.document.querySelectorAll('.sheet .sheet-item')]
  assert.equal(items.length, 2)
  for (const item of items) {
    assert.ok(item.querySelector('svg'), `missing svg: ${item.textContent}`)
    assert.equal(item.querySelector('svg').getAttribute('aria-hidden'), 'true')
    assert.ok(!/[📎⇪⇩]/.test(item.textContent))
  }
  assert.deepEqual(app.errors, [])
})

test('session rows expose an accessible name joining title and time', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const row = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Alpha')
  const label = row.getAttribute('aria-label') || ''
  assert.ok(label.startsWith('Alpha '))
  assert.ok(label.includes('ago'))
  assert.ok(label.includes('running'))
  // #41-2：可见文本（标题 空格 时间一行）与 aria-label 逐字一致——空格文本
  // 节点补在 .t 与 .m 之间，axe 的 label-content-name-mismatch 以此消除。
  assert.equal(row.querySelector('.body').textContent, label)
  // 装饰字形不进读屏树。
  assert.equal(row.querySelector('.go').getAttribute('aria-hidden'), 'true')
  assert.equal(app.document.querySelector('.ws-chev').getAttribute('aria-hidden'), 'true')
  assert.deepEqual(app.errors, [])
})

test('tapping the row menu glyph opens the session sheet without navigating', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const row = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Alpha')
  row.querySelector('.go').click()
  await waitFor(() => app.document.querySelector('.sheet-title'))

  assert.equal(app.document.querySelector('.sheet-title').textContent, 'Session actions')
  assert.ok([...app.document.querySelectorAll('.sheet .sheet-item')]
    .some((node) => node.textContent.includes('Archive this session')))
  // 「⋯」拦住冒泡：行的点击仍是进入会话，这里停留在列表页。
  assert.equal(app.window.location.hash, '')
  assert.ok(app.document.querySelector('.srow'), 'still on the list page')
  assert.deepEqual(app.errors, [])
})

test('workspace headers expose a menu glyph for rename and delete; the ungrouped bucket has none', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // W One 与 Empty 是真实工作区，各带一个「⋯」；未分组桶没有可管理的动作。
  const menus = [...app.document.querySelectorAll('.ws-menu')]
  assert.equal(menus.length, 2)
  assert.equal(menus[0].getAttribute('aria-hidden'), 'true')
  // ⋯ 只开管理面板，不能触发组头的折叠点击：aria-expanded 保持展开。
  // 每次都重新查询——折叠会重渲染列表，旧节点引用看不到新状态。
  assert.equal(app.document.querySelector('.ws-head').getAttribute('aria-expanded'), 'true')
  menus[0].click()
  await waitFor(() => app.document.querySelector('.sheet-title'))
  assert.equal(app.document.querySelector('.ws-head').getAttribute('aria-expanded'), 'true')

  const actions = [...app.document.querySelectorAll('.sheet .sheet-item')].map((node) => node.textContent)
  assert.ok(actions.some((text) => text.includes('Rename workspace')))
  assert.ok(actions.some((text) => text.includes('Delete workspace')))
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(app.document.querySelector('.ws-head').getAttribute('aria-expanded'), 'true')
  assert.deepEqual(app.errors, [])
})

test('the list search box filters rows by title, reports empty matches and keeps the input node', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const input = app.document.querySelector('.search-input')
  assert.ok(input, 'the list page has a search input')
  assert.equal(input.getAttribute('aria-label'), 'Search sessions')
  input.focus()
  input.value = 'alp'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 1)
  assert.equal(app.document.querySelector('.srow .t').textContent, 'Alpha')
  // 输入路径只重建列表主体：搜索行节点保持原样，焦点与输入法组词不打断。
  assert.equal(app.document.querySelector('.search-input'), input, 'the input node is reused')
  assert.equal(app.document.activeElement, input)

  input.value = 'zzz'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelector('.search-empty'))
  assert.equal(app.document.querySelectorAll('.srow').length, 0)
  assert.equal(app.document.querySelector('.search-empty').textContent, 'No matching sessions')

  // 清空复原：组结构回到全量，提示行消失。
  input.value = ''
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  assert.ok(!app.document.querySelector('.search-empty'))
  assert.deepEqual(app.errors, [])
})

test('search matches inside folded groups and hides groups without matches', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // 先折叠 W One：折叠态的行还在 DOM 里（display:none 隐藏），组头带计数。
  app.document.querySelector('.ws-head').click()
  await waitFor(() => app.document.querySelector('.ws-group.folded'))
  assert.ok(app.document.querySelector('.ws-count'), 'folded header shows the session count')

  // 搜索覆盖折叠：折叠组里的匹配行照样出现，折叠态的计数徽标不渲染；
  // state.collapsed 没被改动，清掉搜索词后回到折叠态。
  const input = app.document.querySelector('.search-input')
  input.value = 'beta'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 1)
  assert.equal(app.document.querySelector('.srow .t').textContent, 'Beta')
  assert.ok(!app.document.querySelector('.ws-group.folded'), 'search overrides the fold')
  assert.ok(!app.document.querySelector('.ws-count'))

  // 零匹配的组整组隐藏：空工作区（Empty）与未分组桶（Loose 不匹配）都不渲染。
  const heads = [...app.document.querySelectorAll('.ws-head')].map((node) => node.textContent)
  assert.equal(heads.length, 1)
  assert.ok(heads[0].includes('W One'))
  assert.ok(!heads.some((text) => text.includes('Empty')))

  input.value = ''
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelector('.ws-group.folded'))
  assert.equal(app.document.querySelectorAll('.srow').length, 3)
  assert.deepEqual(app.errors, [])
})

test('search-mode group header clicks leave the fold preference untouched', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // 折叠 W One → 搜索 beta → 搜索态点组头是空操作 → 清空后仍折叠。
  app.document.querySelector('.ws-head').click()
  await waitFor(() => app.document.querySelector('.ws-group.folded'))

  const input = app.document.querySelector('.search-input')
  input.value = 'beta'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 1)
  assert.ok(!app.document.querySelector('.ws-group.folded'), 'search expands folded groups')
  assert.equal(app.document.querySelector('.ws-head').getAttribute('aria-expanded'), 'true')

  // 搜索态的组头点击不改写折叠偏好，也不触发整页重渲染。
  const headBefore = app.document.querySelector('.ws-head')
  headBefore.click()
  assert.equal(app.document.querySelector('.ws-head'), headBefore, 'no re-render in search mode')

  input.value = ''
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await waitFor(() => app.document.querySelector('.ws-group.folded'))
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:collapsed')), ['w1'])
  assert.deepEqual(app.errors, [])
})

test('a background refresh restores the search input focus and selection', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const input = app.document.querySelector('.search-input')
  input.focus()
  input.value = 'alp'
  input.setSelectionRange(1, 2)
  // 后台 mux 活性事件：整页重建后焦点与选区还回搜索框，输入不被打断。
  app.window.__dshwm.dispatch('api-session/activity', null)
  await waitFor(() => {
    const node = app.document.querySelector('.search-input')
    return node && node !== input && app.document.activeElement === node
  }, 3000)
  const rebuilt = app.document.querySelector('.search-input')
  assert.notEqual(rebuilt, input, 'the page was rebuilt by the refresh')
  assert.equal(rebuilt.value, 'alp', 'the typed value survives the rebuild')
  assert.equal(rebuilt.selectionStart, 1, 'the selection start is restored')
  assert.equal(rebuilt.selectionEnd, 2, 'the selection end is restored')
  assert.deepEqual(app.errors, [])
})

test('a reconnect baseline frame restores the search input focus and selection', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const input = app.document.querySelector('.search-input')
  input.focus()
  input.value = 'alp'
  input.setSelectionRange(1, 2)
  // 重连重基线：baseline 帧在列表页直渲染（不经 loadList），与后台刷新
  // 共用焦点保护——重连时正在输入不被打断。
  app.ws.emit('ws', { type: 'baseline', value: { items: WORKSPACES, archivedSessionIds: ARCHIVED } })
  await waitFor(() => {
    const node = app.document.querySelector('.search-input')
    return node && node !== input && app.document.activeElement === node
  }, 3000)
  const rebuilt = app.document.querySelector('.search-input')
  assert.notEqual(rebuilt, input, 'the page was rebuilt by the baseline frame')
  assert.equal(rebuilt.value, 'alp', 'the typed value survives the rebuild')
  assert.equal(rebuilt.selectionStart, 1, 'the selection start is restored')
  assert.equal(rebuilt.selectionEnd, 2, 'the selection end is restored')
  assert.deepEqual(app.errors, [])
})

test('returning from a chat keeps the search filter', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const input = app.document.querySelector('.search-input')
  input.value = 'alp'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 1)

  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  // 返回列表：搜索词保留，列表继续按它过滤（有意行为，文档与此一致）。
  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 1)
  const back = app.document.querySelector('.search-input')
  assert.ok(back, 'the list page has the search row again')
  assert.equal(back.value, 'alp', 'the search query survives the round trip')
  assert.equal(app.document.querySelector('.srow .t').textContent, 'Alpha')
  assert.deepEqual(app.errors, [])
})

test('pinning floats a session above its group, marks the meta line and persists', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // 组内原序按最近更新：Alpha(100) 在 Beta(90) 前，Loose 在未分组桶。
  const titles = () => [...app.document.querySelectorAll('.srow .t')].map((node) => node.textContent)
  assert.deepEqual(titles(), ['Alpha', 'Beta', 'Loose'])

  // ⋯ 打开 Beta 的会话操作面板 → 置顶项带图标，点击后面板关闭、行浮到组顶。
  const betaRow = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Beta')
  betaRow.querySelector('.go').click()
  await waitFor(() => app.document.querySelector('.sheet-title'))
  const pin = [...app.document.querySelectorAll('.sheet .sheet-item')]
    .find((node) => node.textContent.includes('Pin to top'))
  assert.ok(pin, 'the sheet offers a pin item')
  assert.ok(pin.querySelector('svg'))
  assert.equal(pin.querySelector('svg').getAttribute('aria-hidden'), 'true')
  pin.click()
  await waitFor(() => !app.document.querySelector('.sheet'))

  assert.deepEqual(titles(), ['Beta', 'Alpha', 'Loose'])
  const betaRow2 = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Beta')
  assert.ok(betaRow2.querySelector('.m').textContent.includes('Pinned'), 'meta says Pinned')
  assert.ok((betaRow2.getAttribute('aria-label') || '').includes('Pinned'), 'accessible name follows the meta')
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')), ['s2'])
  assert.deepEqual(app.errors, [])
})

test('the pin preference loads from storage and unpinning restores the recency order', async (t) => {
  const app = createApp({ storage: { 'dsh-web-mobile-pmsfh:pinned': JSON.stringify(['s2']) } })
  t.after(() => app.dom.window.close())
  // 读档路径：启动时 s2 已置顶，首屏直接浮到组顶。
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const titles = () => [...app.document.querySelectorAll('.srow .t')].map((node) => node.textContent)
  assert.deepEqual(titles(), ['Beta', 'Alpha', 'Loose'])

  // 已置顶会话的面板标签是「去顶」，点击复原最近更新序并清掉落盘。
  const betaRow = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Beta')
  betaRow.querySelector('.go').click()
  await waitFor(() => app.document.querySelector('.sheet-title'))
  const unpin = [...app.document.querySelectorAll('.sheet .sheet-item')]
    .find((node) => node.textContent.includes('Unpin'))
  assert.ok(unpin, 'a pinned session offers Unpin')
  unpin.click()
  await waitFor(() => !app.document.querySelector('.sheet'))

  await waitFor(() => titles()[0] === 'Alpha')
  assert.deepEqual(titles(), ['Alpha', 'Beta', 'Loose'])
  const betaRow2 = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Beta')
  assert.ok(!betaRow2.querySelector('.m').textContent.includes('Pinned'))
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')), [])
  assert.deepEqual(app.errors, [])
})

test('archiving a pinned session clears its pin (mutual exclusion)', async (t) => {
  // 回包整体替换归档集：带上基线里已归档的 s5，避免把它洗回列表。
  const app = createApp({ rpc: { '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s2', 's5'] }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // 先置顶 Beta（Beta 浮到组顶、落盘），再从同一个面板归档它。
  const betaRow = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Beta')
  betaRow.querySelector('.go').click()
  await waitFor(() => app.document.querySelector('.sheet-title'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')]
    .find((node) => node.textContent.includes('Pin to top')).click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  await waitFor(() => app.document.querySelectorAll('.srow .t')[0].textContent === 'Beta')
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')), ['s2'])

  const betaRow2 = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Beta')
  betaRow2.querySelector('.go').click()
  await waitFor(() => app.document.querySelector('.sheet-title'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')]
    .find((node) => node.textContent.includes('Archive this session')).click()
  // 归档先过确认框（#34-1），确认后才发 RPC。
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  await waitFor(() => !app.document.querySelector('.sheet'))

  // 行随归档消失，置顶偏好不留陈旧项。
  await waitFor(() => app.document.querySelectorAll('.srow').length === 2)
  const titles = [...app.document.querySelectorAll('.srow .t')].map((node) => node.textContent)
  assert.ok(!titles.includes('Beta'))
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')), [])
  assert.deepEqual(app.errors, [])
})

test('a malformed archive response keeps the local archive set', async (t) => {
  const responses = [{}, { archivedSessionIds: 'oops' }]
  const app = createApp({ rpc: { '/api/workspace/archiveSession': () => responses.shift() } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const archiveCalls = () => app.calls.filter((c) => c.path.endsWith('/api/workspace/archiveSession'))
  const archiveBeta = async () => {
    const row = [...app.document.querySelectorAll('.srow')].find((node) => node.querySelector('.t').textContent === 'Beta')
    row.querySelector('.go').click()
    await waitFor(() => app.document.querySelector('.sheet-title'))
    ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((node) => node.textContent.includes('Archive this session')).click()
    await waitFor(() => app.document.querySelector('.cs-confirm'))
    const before = archiveCalls().length
    app.document.querySelector('.cs-confirm .btn-primary').click()
    await waitFor(() => archiveCalls().length > before)
  }
  await archiveBeta()
  await sleep(80)
  assert.equal([...app.document.querySelectorAll('.srow')].some((r) => r.textContent.includes('Archived')), false, 'missing archivedSessionIds keeps the archive set')
  assert.ok([...app.document.querySelectorAll('.srow')].some((r) => r.textContent.includes('Beta')), 'the session stays visible until the host confirms')
  await archiveBeta()
  await sleep(80)
  assert.equal([...app.document.querySelectorAll('.srow')].some((r) => r.textContent.includes('Archived')), false, 'a non-array archivedSessionIds keeps the archive set')
  assert.ok([...app.document.querySelectorAll('.srow')].some((r) => r.textContent.includes('Beta')), 'the second malformed response leaves the list unchanged')
  assert.deepEqual(app.errors, [])
})

test('server archive updates prune stale pins and persist the cleanup', async (t) => {
  // s5 在启动基线里已归档：读档的置顶偏好先被清理陈旧项并落盘（只剩 s2）；
  // 随后服务端 archived 帧再归档 s2（另一台设备归档的），同样清理并落盘。
  const app = createApp({
    storage: { 'dsh-web-mobile-pmsfh:pinned': JSON.stringify(['s2', 's5']) },
  })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')), ['s2'])

  const titles = () => [...app.document.querySelectorAll('.srow .t')].map((node) => node.textContent)
  app.ws.emit('ws', { type: 'archived', archivedSessionIds: ['s2', 's5'] })
  await waitFor(() => app.document.querySelectorAll('.srow').length === 2)
  assert.ok(!titles().includes('Beta'), 'the newly archived session leaves the list')
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')), [])
  assert.deepEqual(app.errors, [])
})

test('the chat page menu pins the open session and the list reflects it', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  app.document.querySelector('.hd button[aria-label="More"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  const rows = [...app.document.querySelectorAll('.sheet .sheet-item')]
  assert.ok(rows[2].textContent.includes('Pin to top'), 'the chat menu pins the open session')
  rows[2].click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(app.window.location.hash, '#/s/s1', 'pinning stays in the chat')

  // 回到列表：置顶已生效——Alpha 本就最新，改验落盘与 meta 标识。
  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const alphaRow = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Alpha')
  assert.ok(alphaRow.querySelector('.m').textContent.includes('Pinned'))
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')), ['s1'])
  assert.deepEqual(app.errors, [])
})

test('the session page menu archives the open session and returns to the list', async (t) => {
  const app = createApp({ rpc: { '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s1', 's5'] }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  // 会话页入口读屏名与面板标题是「更多」（面板里含会话操作）；列表页同一
  // 面板仍是「设置」（既有用例守住）。
  const menuBtn = app.document.querySelector('.hd button[aria-label="More"]')
  assert.ok(menuBtn, 'chat header exposes the More entry')
  menuBtn.click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  assert.equal(app.document.querySelector('.sheet').getAttribute('aria-label'), 'More')
  assert.equal(app.document.querySelector('.sheet-title').textContent, 'More')
  // 会话页菜单比列表页多两行会话操作——「置顶」与「归档此会话」，紧挨退
  // 出登录之前；列表页没有当前会话，那一侧仍只有三行（既有用例守住）。
  const rows = [...app.document.querySelectorAll('.sheet .sheet-item')]
  assert.equal(rows.length, 5)
  assert.ok(rows[2].textContent.includes('Pin to top'))
  assert.ok(rows[2].querySelector('svg'))
  assert.equal(rows[2].querySelector('svg').getAttribute('aria-hidden'), 'true')
  assert.ok(rows[3].textContent.includes('Archive this session'))
  assert.ok(rows[3].querySelector('svg'))
  assert.equal(rows[3].querySelector('svg').getAttribute('aria-hidden'), 'true')

  rows[3].click()
  // 归档先过确认框（#34-1）。
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  // 归档的是当前会话：面板关掉后退回列表，Alpha 消失、Beta 与未分组仍在。
  await waitFor(() => app.document.querySelector('.ws-head'), 3000)
  const titles = [...app.document.querySelectorAll('.srow .t')].map((node) => node.textContent)
  assert.ok(!titles.includes('Alpha'))
  assert.ok(titles.includes('Beta'))
  assert.ok(titles.includes('Loose'))
  const archive = app.calls.find((c) => c.path.endsWith('/api/workspace/archiveSession'))
  assert.ok(archive, 'the archive RPC went out once')
  assert.equal(archive.body.payload.args.request.sessionId, 's1')
  assert.deepEqual(app.errors, [])
})

test('archiving a deep-linked session replaces the route back to the list without navigating back', async (t) => {
  const app = createApp({ rpc: { '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s1', 's5'] }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // 深链：openChat 用 replaceState 落在 #/s/s1，历史栈里没有应用内上一条。
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  // 打桩 history.back：后退会落到应用外的历史条目把页面卸载，归档回列表
  // 必须走同页 replaceState，不能碰它。
  const backs = []
  const nativeBack = app.window.history.back
  app.window.history.back = function () { backs.push(app.window.location.hash) }

  app.document.querySelector('.hd button[aria-label="More"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  const rows = [...app.document.querySelectorAll('.sheet .sheet-item')]
  assert.equal(rows.length, 5)
  rows[3].click()
  // 归档先过确认框（#34-1）。
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  await waitFor(() => app.document.querySelector('.ws-head'), 3000)
  assert.equal(backs.length, 0, 'archiving must not call history.back')
  assert.equal(app.window.location.hash, '#/')
  const titles = [...app.document.querySelectorAll('.srow .t')].map((node) => node.textContent)
  assert.ok(!titles.includes('Alpha'))
  assert.ok(titles.includes('Beta'))
  assert.ok(titles.includes('Loose'))
  app.window.history.back = nativeBack
  assert.deepEqual(app.errors, [])
})

test('the chat header menu is labelled More before the first snapshot arrives', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // openChat 只等 session/follow 流打开，首帧快照还没发；这时头部 ⋯ 已经
  // 要按会话页播报「更多」，不能等快照到达后整树重渲染才改。
  await openChat(app)
  assert.ok(app.document.querySelector('.hd button[aria-label="More"]'), 'loading chat already labels the menu More')
  assert.equal(app.document.querySelector('.hd button[aria-label="Settings"]'), null)
  assert.deepEqual(app.errors, [])
})

test('a running turn with no assistant output shows a thinking placeholder', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)

  // 会话事件走 session/event 分发（turn/* 不是 waterfall 帧）。
  const dispatchEvent = (seq, type, data) => app.window.__dshwm.dispatch(
    'session/event',
    { sessionId: 's1', event: { seq, type, time: Date.now(), data } },
  )
  dispatchEvent(20, 'turn/start', {})
  await waitFor(() => app.document.querySelector('.thinking'))
  assert.equal(app.document.querySelector('.thinking .thinking-text').textContent, 'Thinking…')
  assert.equal(app.document.querySelectorAll('.thinking .dots i').length, 3)
  // 读屏能听到「思考中」——占位行本身是 status 区。
  assert.equal(app.document.querySelector('.thinking').getAttribute('role'), 'status')

  dispatchEvent(21, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'hello' } })
  await waitFor(() => !app.document.querySelector('.thinking'))
  assert.ok(app.document.querySelector('.msg.assistant'))

  // 回合结束后不重现。
  dispatchEvent(22, 'turn/end', {})
  await sleep(30)
  assert.equal(app.document.querySelector('.thinking'), null)
  assert.deepEqual(app.errors, [])
})

test('a follow-up turn in a session with assistant history shows the placeholder again', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)

  // 首回合的助手消息在历史里——第二回合的占位不能被它压制。
  const now = Date.now()
  emitSnapshot(app, [
    { event: { seq: 1, type: 'user/message', time: now, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
    { event: { seq: 2, type: 'assistant/chunk', time: now, data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'answer' } } } },
    { event: { seq: 3, type: 'assistant/message', time: now, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'answer' }] } } } },
  ])
  await waitFor(() => app.document.querySelectorAll('.msg.assistant').length >= 1)
  assert.equal(app.document.querySelector('.thinking'), null, 'idle history carries no placeholder')

  // 后续回合：真人消息 + turn/start。
  const dispatchEvent = (seq, type, data) => app.window.__dshwm.dispatch(
    'session/event',
    { sessionId: 's1', event: { seq, type, time: Date.now(), data } },
  )
  dispatchEvent(20, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'again' }] })
  dispatchEvent(21, 'turn/start', {})
  await waitFor(() => app.document.querySelector('.thinking'))
  assert.equal(app.document.querySelector('.thinking').getAttribute('role'), 'status')

  // 新回合的助手字节落地即回收；历史里的旧助手泡仍在。
  dispatchEvent(22, 'assistant/chunk', { turn: 2, step: 1, chunk: { type: 'text-delta', index: 0, text: 'second' } })
  await waitFor(() => !app.document.querySelector('.thinking'))
  assert.ok(app.document.querySelectorAll('.msg.assistant').length >= 2)

  dispatchEvent(23, 'turn/end', {})
  await sleep(30)
  assert.equal(app.document.querySelector('.thinking'), null)
  assert.deepEqual(app.errors, [])
})

test('markdown keeps raw HTML, javascript: and data: links inert', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)

  const payload = [
    '**bold** and [ok](https://example.com)',
    '<img src=x onerror="window.__xss=1">',
    '[js](javascript:alert(1))',
    '[data](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '![pic](https://example.com/a.png)',
  ].join('\n')
  emitSnapshot(app, [
    {
      event: {
        seq: 1, type: 'assistant/message', time: Date.now(),
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: payload }] } },
      },
    },
  ])

  await waitFor(() => app.document.querySelector('.msg.assistant .md'))
  const markdown = app.document.querySelector('.msg.assistant .md')
  assert.ok(markdown.querySelector('strong'))
  assert.equal(markdown.querySelector('a[href="https://example.com"]').textContent, 'ok')
  assert.equal(markdown.querySelectorAll('img').length, 0)
  const remote = markdown.querySelector('a[href="https://example.com/a.png"]')
  assert.ok(remote, 'remote image renders as a plain link')
  assert.equal(remote.textContent, 'pic')
  assert.equal(markdown.querySelectorAll('a[href^="javascript:"]').length, 0)
  assert.equal(markdown.querySelectorAll('a[href^="data:"]').length, 0)
  assert.match(markdown.textContent, /<img src=x/)
  assert.equal(app.window.__xss, undefined)
  assert.deepEqual(app.errors, [])
})

test('code blocks get a language label and a one-tap copy button', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  const copied = []
  Object.defineProperty(app.window.navigator, 'clipboard', {
    value: { writeText: (text) => { copied.push(text); return Promise.resolve() } },
    configurable: true,
  })
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const payload = [
    '```js',
    'const a = 1 < 2',
    'console.log("hi")',
    '```',
    '',
    '    indented code',
    '',
    '```',
    'plain fence',
    '```',
    '',
    '```<img src=x onerror="window.__codeX=1">',
    'evil info',
    '```',
  ].join('\n')
  emitSnapshot(app, [
    { event: { seq: 1, type: 'assistant/message', time: Date.now(), data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: payload }] } } } },
  ])
  await waitFor(() => app.document.querySelectorAll('.msg.assistant .md .md-code').length === 4)
  const blocks = [...app.document.querySelectorAll('.msg.assistant .md .md-code')]
  assert.deepEqual(
    blocks.map((b) => b.querySelector('.md-code-lang').textContent),
    ['js', 'Code', 'Code', '<img'],
    'language label: fence info head, or the generic label when absent',
  )
  const btn = blocks[0].querySelector('.md-code-copy')
  assert.ok(btn, 'copy button rendered')
  assert.equal(btn.getAttribute('type'), 'button')
  assert.equal(btn.getAttribute('aria-label'), 'Copy code')
  assert.equal(btn.textContent, 'Copy')
  btn.click()
  await waitFor(() => copied.length === 1)
  assert.equal(copied[0], 'const a = 1 < 2\nconsole.log("hi")\n', 'copies the exact code text')
  assert.equal(btn.textContent, 'Copied')
  assert.equal(btn.getAttribute('aria-label'), 'Copied')
  assert.equal(app.document.querySelector('.mtoast').textContent, 'Copied')
  assert.equal(app.document.querySelectorAll('.msg.assistant .md img').length, 0, 'fence info stays text, never HTML')
  assert.equal(app.window.__codeX, undefined)
  assert.deepEqual(app.errors, [])
})

test('a streaming code block can be copied before the turn ends, in the chosen language', async (t) => {
  const T0 = 1700000000000
  const app = createApp({ storage: { 'dsh-web-mobile-pmsfh:lang': 'zh' } })
  t.after(() => app.dom.window.close())
  const copied = []
  Object.defineProperty(app.window.navigator, 'clipboard', {
    value: { writeText: (text) => { copied.push(text); return Promise.resolve() } },
    configurable: true,
  })
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  const send = (seq, type, data) => app.window.__dshwm.dispatch(
    'session/event',
    { sessionId: 's1', event: { seq, type, time: T0, data } },
  )
  send(20, 'turn/start', {})
  send(21, 'assistant/chunk', { turn: 1, step: 1, chunk: { index: 0, type: 'text-delta', text: '```\n实时输出\n```\n' } })
  await waitFor(() => app.document.querySelector('.msg.assistant.live .md-code-copy'))
  const liveBtn = app.document.querySelector('.msg.assistant.live .md-code-copy')
  assert.equal(liveBtn.getAttribute('aria-label'), '复制代码')
  assert.equal(liveBtn.textContent, '复制')
  liveBtn.click()
  await waitFor(() => copied.length === 1)
  assert.equal(copied[0], '实时输出\n')
  assert.equal(liveBtn.textContent, '已复制')
  // 定稿后正文重绘，复制按钮仍可用（事件委托挂在不重绘的 chat.box 上）。
  send(22, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '```\n最终输出\n```' }] } })
  await waitFor(() => !app.document.querySelector('.msg.assistant.live'))
  const finalBtn = app.document.querySelector('.msg.assistant .md-code-copy')
  assert.ok(finalBtn, 'finalized code block keeps its copy button')
  assert.equal(finalBtn.textContent, '复制')
  finalBtn.click()
  await waitFor(() => copied.length === 2)
  assert.equal(copied[1], '最终输出\n')
  assert.deepEqual(app.errors, [])
})

// ── 字号与字体（设置面板二级页）────────────────────────────────
// 界面语言跟随 navigator.language，jsdom 下是 en-US，断言用英文词条。
const FONT_KEY = 'dsh-web-mobile-pmsfh:font'
const cssVar = (app, name) => app.document.documentElement.style.getPropertyValue(name)
// 行内变量写的是 var(--font-<id>) 引用；解析后的字体栈从 computed style 取。
const cssComputed = (app, name) => app.window.getComputedStyle(app.document.documentElement).getPropertyValue(name)
const key = (app, target, k) => target.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: k, bubbles: true }))
const tabStops = (root, selector) => [...root.querySelectorAll(selector)].filter((node) => node.tabIndex === 0).map((node) => node.dataset.scale || node.dataset.family || node.dataset.lang || node.dataset.step)

async function openFontPanel(app) {
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  app.document.querySelector('.sheet .si-row').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .fs-step-btn').length === 2)
  return app.document.querySelector('.sheet')
}

test('settings sheet lists the font entry above sign-out and re-renders in place', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))

  const sheet = app.document.querySelector('.sheet')
  assert.equal(sheet.getAttribute('aria-label'), 'Settings')
  const rows = [...sheet.querySelectorAll('.sheet-item')]
  assert.equal(rows.length, 3)
  assert.ok(rows[0].classList.contains('si-row'), 'font entry comes first')
  assert.equal(rows[0].querySelector('.si-label').textContent, 'Font & size')
  assert.ok(rows[1].classList.contains('si-row'), 'language entry sits between font and sign-out')
  assert.equal(rows[1].querySelector('.si-label').textContent, 'Language')
  // 语言读数显示生效语言本身（jsdom 默认 en-US → English），不随词条翻译。
  assert.equal(rows[1].querySelector('.si-value').textContent, 'English')
  assert.equal(rows[2].textContent, 'Sign out')
  assert.equal(rows[0].querySelector('.si-value').textContent, '14px')
  assert.equal(rows[0].querySelector('.si-value.is-custom'), null)
  assert.equal(cssVar(app, '--font-scale'), String(14 / 15))

  rows[0].click()
  await waitFor(() => sheet.querySelectorAll('.fs-step-btn').length === 2)
  assert.equal(app.document.querySelectorAll('.sheet').length, 1, 'same shell — no second dialog')
  assert.equal(sheet.getAttribute('aria-label'), 'Font & size')
  assert.equal(app.document.activeElement, sheet, 'focus lands on the re-labelled dialog')
  assert.equal(sheet.querySelector('.sheet-nav-title').textContent, 'Font & size')
  assert.equal(sheet.querySelector('.sheet-back').textContent, '‹ Settings')
  // 与官方网页端一致的 -/+ 步进：两个触控钮（可访问名称）夹一个整数 px 读数。
  assert.deepEqual(
    [...sheet.querySelectorAll('.fs-step-btn')].map((node) => [
      node.getAttribute('data-step'), node.getAttribute('aria-label'), node.disabled,
    ]),
    [['-1', 'Decrease text size', false], ['1', 'Increase text size', false]],
  )
  assert.equal(sheet.querySelector('.fs-step').getAttribute('role'), 'group')
  assert.equal(sheet.querySelector('.fs-px').textContent, '14px')
  assert.deepEqual(
    [...sheet.querySelectorAll('.fs-chip')].map((node) => [
      node.getAttribute('data-family'), node.getAttribute('aria-checked'), node.textContent,
    ]),
    [['sans', 'true', 'AaSystem'], ['serif', 'false', 'AaSerif'], ['mono', 'false', 'AaMonospace']],
  )
  assert.equal(sheet.querySelector('.fs-meta b').textContent, '14px')
  // Nothing has been written yet: the status line stays empty until a real change.
  assert.equal(sheet.querySelector('.fs-status').textContent, '')
  assert.equal(sheet.querySelector('.fs-status').getAttribute('role'), 'status')
  // Roving tabindex on the family group; both stepper buttons are plain Tab stops.
  assert.deepEqual(tabStops(sheet, '.fs-chip'), ['sans'])
  assert.deepEqual(tabStops(sheet, '.fs-step-btn'), ['-1', '1'])

  // Stepping is 1px each way and every change is written at once.
  sheet.querySelector('.fs-step-btn[data-step="1"]').click()
  assert.equal(cssVar(app, '--font-scale'), '1')
  assert.equal(sheet.querySelector('.fs-px').textContent, '15px')
  assert.equal(app.window.localStorage.getItem(FONT_KEY), '{"px":15,"family":"sans"}')
  sheet.querySelector('.fs-step-btn[data-step="-1"]').click()
  assert.equal(cssVar(app, '--font-scale'), String(14 / 15))
  assert.equal(app.window.localStorage.getItem(FONT_KEY), '{"px":14,"family":"sans"}')
  // Re-picking the current family stays a no-op.
  sheet.querySelector('.fs-chip[data-family="sans"]').click()
  assert.equal(app.window.localStorage.getItem(FONT_KEY), '{"px":14,"family":"sans"}')

  sheet.querySelector('.sheet-back').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  assert.equal(app.document.querySelectorAll('.fs-step-btn').length, 0)
  assert.equal(sheet.getAttribute('aria-label'), 'Settings')
  assert.deepEqual(app.errors, [])
})

// ── 语言（设置面板二级页）────────────────────────────────────
// jsdom 的 navigator.language 是 en-US：无存档时界面走英文、English 项高亮。
const LANG_KEY = 'dsh-web-mobile-pmsfh:lang'
async function openLangPanel(app) {
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  const rows = app.document.querySelectorAll('.sheet .sheet-item')
  rows[1].click()
  await waitFor(() => app.document.querySelectorAll('.sheet .lang-opt').length === 2)
  return app.document.querySelector('.sheet')
}

// 重载证据：jsdom 不支持真实导航，location.reload() 调用会以 Not implemented
// jsdomError 的形式冒进 errors——正好用它证明「真的调了 reload」。
const navErrors = (app) => app.errors.filter((e) => String((e && e.message) || e).includes('navigation'))
const otherErrors = (app) => app.errors.filter((e) => !String((e && e.message) || e).includes('navigation'))

test('language panel: picking the other language persists it and reloads the page', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())

  const sheet = await openLangPanel(app)
  assert.equal(sheet.getAttribute('aria-label'), 'Language')
  assert.equal(sheet.querySelector('.sheet-nav-title').textContent, 'Language')
  assert.equal(sheet.querySelector('.sheet-note').textContent, 'The page reloads to apply your choice.')
  assert.deepEqual(
    [...sheet.querySelectorAll('.lang-opt')].map((node) => [
      node.getAttribute('data-lang'), node.getAttribute('role'), node.getAttribute('aria-checked'),
      node.querySelector('.lang-opt-name').textContent,
    ]),
    [
      ['zh', 'radio', 'false', '中文'],
      ['en', 'radio', 'true', 'English'],
    ],
  )
  assert.deepEqual(tabStops(sheet, '.lang-opt'), ['en'])

  // 点当前生效语言：no-op——不写存档、不重载（与字号页点当前档同款）。
  sheet.querySelector('.lang-opt[data-lang="en"]').click()
  assert.equal(app.window.localStorage.getItem(LANG_KEY), null)
  assert.equal(navErrors(app).length, 0)
  assert.deepEqual(otherErrors(app), [])

  // 点另一语言：写入存档并触发重载，界面语言在新一轮启动时生效。
  sheet.querySelector('.lang-opt[data-lang="zh"]').click()
  assert.equal(app.window.localStorage.getItem(LANG_KEY), 'zh')
  await waitFor(() => navErrors(app).length === 1)
  assert.deepEqual(otherErrors(app), [])
})

test('a saved language wins over the browser at boot, both for wording and html lang', async (t) => {
  const app = createApp({ storage: { [LANG_KEY]: 'zh' } })
  t.after(() => app.dom.window.close())

  // 存档优先于浏览器语言：词条表整体切到中文，面板文案与语言行读数对齐。
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  assert.equal(app.document.documentElement.lang, 'zh-CN')
  app.document.querySelector('.hd button[aria-label="设置"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  const rows = app.document.querySelectorAll('.sheet .sheet-item')
  assert.equal(rows[1].querySelector('.si-label').textContent, '语言')
  assert.equal(rows[1].querySelector('.si-value').textContent, '中文')

  rows[1].click()
  await waitFor(() => app.document.querySelectorAll('.sheet .lang-opt').length === 2)
  const sheet = app.document.querySelector('.sheet')
  assert.equal(sheet.querySelector('.sheet-note').textContent, '切换后页面会重新加载。')
  assert.deepEqual(tabStops(sheet, '.lang-opt'), ['zh'])

  sheet.querySelector('.lang-opt[data-lang="en"]').click()
  assert.equal(app.window.localStorage.getItem(LANG_KEY), 'en')
  await waitFor(() => navErrors(app).length === 1)
  assert.deepEqual(otherErrors(app), [])
})

test('an unknown stored language falls back to the browser language at boot', async (t) => {
  const app = createApp({ storage: { [LANG_KEY]: 'fr' } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // 非法存档按浏览器语言回退（en-US → English）；index.html 静态兜底是 zh-CN，
  // 启动后覆写成 en，正好证明读档路径生效。boot 不改写存档本身。
  assert.equal(app.document.documentElement.lang, 'en')
  assert.equal(app.window.localStorage.getItem(LANG_KEY), 'fr')
  const sheet = await openLangPanel(app)
  assert.deepEqual(tabStops(sheet, '.lang-opt'), ['en'])
  assert.deepEqual(app.errors, [])
})

test('picking a size or family applies at once, keeps the panel open and persists', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  const sheet = await openFontPanel(app)

  sheet.querySelector('.fs-step-btn[data-step="1"]').click()
  sheet.querySelector('.fs-step-btn[data-step="1"]').click()
  assert.equal(cssVar(app, '--font-scale'), String(16 / 15))
  assert.equal(app.window.localStorage.getItem(FONT_KEY), '{"px":16,"family":"sans"}')
  assert.equal(app.document.querySelector('.sheet'), sheet, 'panel stays open for preview')
  assert.equal(app.document.getElementById('app').inert, true)
  assert.equal(sheet.querySelector('.fs-px').textContent, '16px')
  assert.equal(sheet.querySelector('.fs-meta b').textContent, '16px')
  assert.equal(sheet.querySelector('.fs-status').textContent, 'Saved on this device · 16px')

  sheet.querySelector('.fs-chip[data-family="serif"]').click()
  assert.deepEqual(tabStops(sheet, '.fs-chip'), ['serif'])
  // JS only names the family; the stack itself comes from the stylesheet.
  assert.equal(cssVar(app, '--font-family'), 'var(--font-serif)')
  assert.equal(cssComputed(app, '--font-family'), cssComputed(app, '--font-serif'))
  assert.match(cssComputed(app, '--font-family'), /Songti SC/)
  assert.equal(app.window.localStorage.getItem(FONT_KEY), '{"px":16,"family":"serif"}')
  assert.equal(sheet.querySelectorAll('.fs-chip.on').length, 1)
  assert.equal(sheet.querySelector('.fs-chip.on').getAttribute('data-family'), 'serif')
  assert.equal(sheet.querySelector('.fs-status').textContent, 'Saved on this device · 16px · Serif')

  // Back on the settings page the entry row mirrors the new setting.
  sheet.querySelector('.sheet-back').click()
  const value = app.document.querySelector('.sheet .si-value')
  assert.equal(value.textContent, '16px · Serif')
  assert.ok(value.classList.contains('is-custom'))

  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(cssVar(app, '--font-scale'), String(16 / 15), 'closing the panel keeps the setting')
  assert.deepEqual(app.errors, [])
})

test('saved font prefs apply at boot; legacy scales migrate and bad values fall back', async (t) => {
  const good = createApp({ storage: { [FONT_KEY]: '{"px":19,"family":"mono"}' } })
  t.after(() => good.dom.window.close())
  assert.equal(cssVar(good, '--font-scale'), String(19 / 15), 'applied while app.js boots')
  assert.match(cssComputed(good, '--font-family'), /ui-monospace/)
  const sheet = await openFontPanel(good)
  assert.equal(sheet.querySelector('.fs-px').textContent, '19px')
  assert.equal(sheet.querySelector('.fs-chip.on').getAttribute('data-family'), 'mono')
  // Saved earlier, not in this visit: opening the panel alone never claims a save.
  assert.equal(sheet.querySelector('.fs-status').textContent, '')
  assert.deepEqual(tabStops(sheet, '.fs-chip'), ['mono'])
  assert.deepEqual(good.errors, [])

  // 旧五档倍率存档按迁移表换成整数 px（倍率 × 15 基准就近取整）并按新格式重写。
  for (const [scale, px] of [[0.875, 13], [1, 15], [1.125, 17], [1.25, 19], [1.375, 21]]) {
    const app = createApp({ storage: { [FONT_KEY]: JSON.stringify({ scale, family: 'sans' }) } })
    t.after(() => app.dom.window.close())
    await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
    assert.equal(cssVar(app, '--font-scale'), String(px / 15), `scale ${scale} -> ${px}px`)
    assert.equal(app.window.localStorage.getItem(FONT_KEY), JSON.stringify({ px, family: 'sans' }), 'rewritten in the new format')
    assert.equal(app.document.querySelector('.sheet .si-value'), null, 'settings sheet not open yet')
  }

  // [stored value, expected settings-row label]: px must be an integer within 10–22,
  // family one of the three ids; each field falls back on its own. Numeric-ish
  // size fields rewrite the archive at boot; unparseable junk is left untouched.
  const dirty = [
    ['{"px":9,"family":"comic"}', '14px', true],
    ['{"px":23,"family":"serif"}', '14px · Serif', true],
    ['{"px":15.5,"family":"sans"}', '14px', true],
    ['{"px":"15","family":"sans"}', '14px', true],
    ['{"scale":1.07,"family":"serif"}', '14px · Serif', true],
    ['{not json', '14px', false],
    ['[]', '14px', false],
    ['null', '14px', false],
  ]
  for (const [raw, label, rewritten] of dirty) {
    const app = createApp({ storage: { [FONT_KEY]: raw } })
    t.after(() => app.dom.window.close())
    await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
    app.document.querySelector('.hd button[aria-label="Settings"]').click()
    await waitFor(() => app.document.querySelector('.sheet .si-value'))
    assert.equal(app.document.querySelector('.sheet .si-value').textContent, label, raw)
    assert.equal(cssVar(app, '--font-family'), label.endsWith('Serif') ? 'var(--font-serif)' : 'var(--font-sans)')
    const stored = app.window.localStorage.getItem(FONT_KEY)
    if (rewritten) assert.equal(stored, JSON.stringify({ px: 14, family: label.endsWith('Serif') ? 'serif' : 'sans' }), `boot rewrites: ${raw}`)
    else assert.equal(stored, raw, `boot leaves junk alone: ${raw}`)
    assert.deepEqual(app.errors, [])
  }
})

test('stepping stops at both ends: the boundary button is disabled and tapping it changes nothing', async (t) => {
  const app = createApp({ storage: { [FONT_KEY]: '{"px":20,"family":"sans"}' } })
  t.after(() => app.dom.window.close())
  const sheet = await openFontPanel(app)
  const minus = () => sheet.querySelector('.fs-step-btn[data-step="-1"]')
  const plus = () => sheet.querySelector('.fs-step-btn[data-step="1"]')
  const read = () => sheet.querySelector('.fs-px').textContent
  const tap = (node) => node.dispatchEvent(new app.window.MouseEvent('click', { bubbles: true }))

  // Up to 22px: + goes disabled there, and a forced click on it neither moves
  // the readout nor rewrites the archive (the handler also clamps as a backstop).
  plus().click()
  plus().click()
  assert.equal(read(), '22px')
  assert.equal(plus().disabled, true)
  assert.equal(minus().disabled, false)
  const storedAtMax = app.window.localStorage.getItem(FONT_KEY)
  tap(plus()) // disabled buttons swallow real clicks; bypass to prove the clamp
  assert.equal(read(), '22px')
  assert.equal(cssVar(app, '--font-scale'), String(22 / 15))
  assert.equal(app.window.localStorage.getItem(FONT_KEY), storedAtMax)

  // Down to 10px: - goes disabled there, same guarantees.
  for (let i = 0; i < 12; i++) minus().click()
  assert.equal(read(), '10px')
  assert.equal(minus().disabled, true)
  assert.equal(plus().disabled, false)
  const storedAtMin = app.window.localStorage.getItem(FONT_KEY)
  tap(minus())
  assert.equal(read(), '10px')
  assert.equal(cssVar(app, '--font-scale'), String(10 / 15))
  assert.equal(app.window.localStorage.getItem(FONT_KEY), storedAtMin)

  // Moving away from the end re-enables the boundary button.
  plus().click()
  assert.equal(minus().disabled, false)
  assert.equal(plus().disabled, false)
  assert.equal(read(), '11px')
  assert.deepEqual(app.errors, [])
})

test('reset returns to defaults, writes them back and keeps the panel open', async (t) => {
  const app = createApp({ storage: { [FONT_KEY]: '{"px":21,"family":"serif"}' } })
  t.after(() => app.dom.window.close())
  const sheet = await openFontPanel(app)
  assert.equal(sheet.querySelector('.fs-px').textContent, '21px')

  sheet.querySelector('.fs-reset').click()
  assert.equal(cssVar(app, '--font-scale'), String(14 / 15))
  assert.equal(cssVar(app, '--font-family'), 'var(--font-sans)')
  assert.deepEqual(tabStops(sheet, '.fs-chip'), ['sans'])
  assert.equal(app.window.localStorage.getItem(FONT_KEY), '{"px":14,"family":"sans"}')
  assert.equal(app.document.querySelector('.sheet'), sheet)
  assert.equal(sheet.querySelector('.fs-px').textContent, '14px')
  assert.equal(sheet.querySelector('.fs-chip.on').getAttribute('data-family'), 'sans')
  assert.equal(sheet.querySelector('.fs-meta b').textContent, '14px')
  assert.equal(sheet.querySelector('.fs-status').textContent, 'Saved on this device · 14px')
  assert.deepEqual(app.errors, [])
})

test('the base size falls back to 15px when --font-base cannot be read', async (t) => {
  // 两条读不到的路径：样式表未就绪（变量不存在），值在但不是 px（parseFloat 得 NaN）。
  const unreadable = [
    ['stylesheet missing', createApp({ css: false })],
    ['value is not px', createApp({ cssVars: { '--font-base': 'inherit' } })],
  ]
  for (const [, app] of unreadable) {
    t.after(() => app.dom.window.close())
    // 前提：这个环境里确实读不出数字，否则下面的断言测的不是兜底。
    const read = parseFloat(cssComputed(app, '--font-base'))
    assert.ok(Number.isNaN(read), `--font-base must not parse as a number here, got ${read}`)
    const sheet = await openFontPanel(app)
    // 基准读不到时兜 15px：px 是绝对值，读数与换算都不受影响，也不漏 NaN。
    assert.equal(sheet.querySelector('.fs-px').textContent, '14px')
    assert.equal(cssVar(app, '--font-scale'), String(14 / 15))
    assert.equal(sheet.querySelector('.fs-meta b').textContent, '14px')
    assert.ok(!/NaN/.test(sheet.textContent), `no NaN leaks into the panel: ${sheet.textContent}`)
    sheet.querySelector('.sheet-back').click()
    await waitFor(() => app.document.querySelector('.sheet .si-row'))
    assert.equal(app.document.querySelector('.sheet .si-value').textContent, '14px')
    assert.deepEqual(app.errors, [])
  }
})

test('arrow keys step through the family group and the whole panel keeps its Tab order', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  const sheet = await openFontPanel(app)
  const chip = (family) => sheet.querySelector(`.fs-chip[data-family="${family}"]`)

  // The stepper buttons take taps only (no arrow-key semantics, same as the
  // official desktop); arrow keys below cover the family group alone.

  // Family group: ArrowRight picks the next family, ArrowLeft the previous one, both wrap.
  chip('sans').focus()
  key(app, chip('sans'), 'ArrowRight')
  assert.equal(app.document.activeElement, chip('serif'))
  assert.equal(chip('serif').getAttribute('aria-checked'), 'true')
  assert.equal(cssVar(app, '--font-family'), 'var(--font-serif)')
  assert.deepEqual(tabStops(sheet, '.fs-chip'), ['serif'])
  key(app, chip('serif'), 'ArrowLeft')
  assert.equal(cssVar(app, '--font-family'), 'var(--font-sans)')
  key(app, chip('sans'), 'ArrowLeft')
  assert.equal(cssVar(app, '--font-family'), 'var(--font-mono)', 'left from the first wraps to the last')
  key(app, chip('mono'), 'ArrowDown')
  assert.equal(cssVar(app, '--font-family'), 'var(--font-sans)')
  key(app, chip('sans'), 'ArrowUp')
  assert.equal(cssVar(app, '--font-family'), 'var(--font-mono)')

  // A keyboard pick is a real save, exactly like tapping.
  assert.equal(sheet.querySelector('.fs-status').textContent, 'Saved on this device · 14px · Monospace')
  assert.equal(app.window.localStorage.getItem(FONT_KEY), '{"px":14,"family":"mono"}')
  assert.equal(app.document.querySelector('.sheet'), sheet, 'panel stays open')
  // Tab order across the whole panel: close, back, one stop per group, reset.
  assert.deepEqual(
    [...sheet.querySelectorAll('button')].filter((node) => node.tabIndex === 0).map((node) => node.classList[0]),
    ['sheet-close', 'sheet-back', 'fs-step-btn', 'fs-step-btn', 'effort-chip', 'fs-reset'],
  )
  assert.deepEqual(app.errors, [])
})

test('Escape steps back from the font page before it closes the panel', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  const sheet = await openFontPanel(app)
  const escape = () => app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

  // First Esc: back to the settings page, same shell, nothing closed.
  escape()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  assert.equal(app.document.querySelector('.sheet'), sheet, 'same shell — still open')
  assert.equal(sheet.querySelectorAll('.fs-step-btn').length, 0)
  assert.equal(sheet.getAttribute('aria-label'), 'Settings')
  assert.equal(app.document.getElementById('app').inert, true)

  // Second Esc: closes, as on any other panel.
  escape()
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(app.document.getElementById('app').inert, false)

  // The close button is not a back button: on the font page it closes the whole panel.
  await openFontPanel(app)
  sheet.querySelector('.sheet-close').click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(app.document.getElementById('app').inert, false)
  assert.deepEqual(app.errors, [])
})

test('the base text size lives in the stylesheet alone; readouts and rendering follow it', async (t) => {
  const app = createApp({ cssVars: { '--font-base': '16px' } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet .si-row'))
  assert.equal(app.document.querySelector('.sheet .si-value').textContent, '14px')
  app.document.querySelector('.sheet .si-row').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .fs-step-btn').length === 2)
  const sheet = app.document.querySelector('.sheet')
  // px 是绝对值：--font-base 只影响换算倍率，读数与正文实际大小都是 14px。
  assert.equal(sheet.querySelector('.fs-px').textContent, '14px')
  assert.equal(sheet.querySelector('.fs-meta b').textContent, '14px')
  assert.equal(app.window.getComputedStyle(app.document.body).fontSize, '14px', 'body text is sized from the same value')

  sheet.querySelector('.fs-step-btn[data-step="1"]').click()
  assert.equal(sheet.querySelector('.fs-status').textContent, 'Saved on this device · 15px')
  assert.equal(app.window.getComputedStyle(app.document.body).fontSize, '15px')
  assert.deepEqual(app.errors, [])
})

// ── 新建工作区：选目录只是暂存，确认建会话时才落库 ──────────────
const DIR_LIST = {
  path: '/home/ubuntu',
  crumbs: [{ name: 'home', path: '/home' }],
  entries: [{ name: 'proj', path: '/home/ubuntu/proj', hidden: false }],
  truncated: false,
}
const createCalls = (app) => app.calls.filter((c) => c.path.endsWith('/api/workspace/create'))
const deleteCalls = (app) => app.calls.filter((c) => c.path.endsWith('/api/workspace/delete'))

async function openNewSheet(app) {
  await waitFor(() => app.document.querySelector('.srow') || app.document.querySelector('.empty-cta'))
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
}

// 入口选择页 →「新建工作区」→ 目录浏览器 →「使用此目录」→ 待创建面板
async function openFolderPicker(app) {
  await openNewSheet(app)
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New workspace')).click()
  await waitFor(() => app.document.querySelector('.sheet .dir-row'))
  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Use this folder')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-ws.active'))
}

test('picking a folder only stages the workspace; creating the session materializes it', async (t) => {
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': () => DIR_LIST,
    '/api/workspace/create': () => ({ workspace: { workspaceId: 'w9', path: '/home/ubuntu', title: 'ubuntu' } }),
    '/api/session/create': () => ({ sessionId: 's9' }),
  } })
  t.after(() => app.dom.window.close())
  await openFolderPicker(app)
  assert.equal(createCalls(app).length, 0, 'picking a folder must not write a workspace yet')
  assert.match(app.document.querySelector('.sheet .cs-ws.active').textContent, /ubuntu/)
  assert.match(app.document.querySelector('.sheet .cs-perm.active').textContent, /Workspace Write/, 'permission defaults to workspace write')
  assert.equal(app.document.querySelector('.sheet .cs-perm.active .ws-sub').textContent, 'Write inside the workspace and permitted temporary directories; operations outside the workspace require approval')
  assert.deepEqual(
    [...app.document.querySelectorAll('.sheet .cs-perm > div:first-child')].map((node) => node.textContent),
    ['Read Only', 'Workspace Write', 'Full access'],
    'permission labels come from the locale table verbatim',
  )

  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Create workspace and session')).click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/create')))
  const wsCall = createCalls(app)[0]
  const sesCall = app.calls.find((c) => c.path.endsWith('/api/session/create'))
  assert.equal(wsCall.body.payload.args.request.path, '/home/ubuntu')
  assert.equal(sesCall.body.payload.args.request.workspaceId, 'w9')
  assert.ok(app.calls.indexOf(wsCall) < app.calls.indexOf(sesCall), 'workspace is created before the session')
  assert.deepEqual(app.errors, [])
})

test('leaving the create sheet after picking a folder leaves nothing behind', async (t) => {
  const app = createApp({ rpc: { '/api/directoryPicker/list': () => DIR_LIST } })
  t.after(() => app.dom.window.close())
  await openFolderPicker(app)
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(createCalls(app).length, 0)
  assert.equal(deleteCalls(app).length, 0)
  assert.deepEqual(app.errors, [])
})

test('a zh new-session sheet shows the three permission labels from the locale table', async (t) => {
  const app = createApp({
    storage: { 'dsh-web-mobile-pmsfh:lang': 'zh' },
    rpc: { '/api/directoryPicker/list': () => DIR_LIST },
  })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.srow'))
  app.document.querySelector('.hd button[aria-label="新建会话"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('新建工作区')).click()
  await waitFor(() => app.document.querySelector('.sheet .dir-row'))
  app.document.querySelector('.sheet .cs-create').click()
  await waitFor(() => app.document.querySelector('.sheet .cs-ws.active'))
  assert.deepEqual(
    [...app.document.querySelectorAll('.sheet .cs-perm > div:first-child')].map((node) => node.textContent),
    ['仅可查看', '工作区内修改', '完全权限'],
    'zh permission labels come from the locale table verbatim',
  )
  assert.equal(app.document.querySelector('.sheet .cs-perm.active .ws-sub').textContent, '可写入工作区与允许的临时目录；越界操作需审批')
  assert.deepEqual(app.errors, [])
})

test('a failed session removes the workspace it just created', async (t) => {
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': () => DIR_LIST,
    '/api/workspace/create': () => ({ workspace: { workspaceId: 'w9', path: '/home/ubuntu' } }),
    '/api/session/create': () => ({ __error: 'boom' }),
  } })
  t.after(() => app.dom.window.close())
  await openFolderPicker(app)
  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Create workspace and session')).click()
  await waitFor(() => deleteCalls(app).length === 1)
  assert.equal(deleteCalls(app)[0].body.payload.args.request.workspaceId, 'w9')
})

test('archiving asks for confirmation and cancelling sends nothing', async (t) => {
  const app = createApp({ rpc: { '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s2'] }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const pickArchive = () => {
    ;[...app.document.querySelectorAll('.srow')]
      .find((node) => node.querySelector('.t').textContent === 'Beta').querySelector('.go').click()
    return waitFor(() => app.document.querySelector('.sheet-title')).then(() =>
      [...app.document.querySelectorAll('.sheet .sheet-item')]
        .find((node) => node.textContent.includes('Archive this session')).click())
  }

  await pickArchive()
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  assert.match(app.document.querySelector('.cs-confirm-title').textContent, /Archive session\?/)
  // 取消：面板已关、确认框收起，RPC 不发。
  app.document.querySelector('.cs-confirm .btn-ghost').click()
  await waitFor(() => !app.document.querySelector('.cs-confirm'))
  await sleep(40)
  assert.equal(app.calls.some((c) => c.path.endsWith('/api/workspace/archiveSession')), false, 'cancel sends nothing')

  await pickArchive()
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/archiveSession')))
  assert.deepEqual(app.errors, [])
})

test('a failed permission landing keeps the sheet open and retries the same session', async (t) => {
  let permOk = false
  const app = createApp({ rpc: {
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/commands/execute': () => (permOk ? { commandId: 'cmd-1', result: { kind: 'success' } } : { __error: 'perm boom' }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.srow'))
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-create'))
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  await waitFor(() => !app.document.querySelector('.cs-create').disabled)
  app.document.querySelector('.cs-create').click()
  await waitFor(() => app.document.querySelector('.cs-create').textContent === 'Retry creation', 3000)

  // 落定失败：面板还开着、没有跳转、按钮变重试，会话只建过一次。
  assert.ok(app.document.querySelector('.sheet .cs-create'), 'the sheet stays open on failure')
  assert.equal(app.document.location.hash, '', 'no navigation before the permission lands')
  assert.equal(app.document.querySelector('.cs-create').textContent, 'Retry creation')
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/session/create')).length, 1, 'the session is created once')

  // 重试成功：复用同一 sessionId 只重落权限，不再新建；导航进会话等 follow 首帧。
  permOk = true
  app.document.querySelector('.cs-create').click()
  await waitFor(() => app.document.location.hash === '#/s/s9', 3000)
  await waitFor(() => app.ws.sent.some((f) => f.streamId === 'sf-s9'))
  app.ws.emit('sf-s9', { type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await waitFor(() => app.document.querySelector('.c-input'), 3000)
  assert.equal(app.document.location.hash, '#/s/s9', 'navigation happens after the permission lands')
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/session/create')).length, 1, 'the retry reuses the same session')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[permission]')), [])
})

test('a permission command that resolves with an error result keeps the sheet open', async (t) => {
  const app = createApp({ rpc: {
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/commands/execute': () => ({ commandId: 'cmd-1', result: { kind: 'error', text: 'preset rejected' } }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.srow'))
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-create'))
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  await waitFor(() => !app.document.querySelector('.cs-create').disabled)
  app.document.querySelector('.cs-create').click()
  await waitFor(() => {
    const b = app.document.querySelector('.cs-create')
    return b && b.textContent === 'Retry creation'
  }, 3000)

  assert.ok(app.document.querySelector('.sheet .cs-create'), 'the sheet stays open on an error result')
  assert.equal(app.document.location.hash, '', 'no navigation before the permission lands')
  assert.equal(app.document.querySelector('.cs-create').textContent, 'Retry creation')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[permission]')), [])
})

test('closing the sheet during permission landing archives the orphan session', async (t) => {
  const app = createApp({ rpc: {
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/commands/execute': () => ({ __error: 'perm boom' }),
    '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s9'] }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.srow'))
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-create'))
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  await waitFor(() => !app.document.querySelector('.cs-create').disabled)
  app.document.querySelector('.cs-create').click()
  await waitFor(() => app.document.querySelector('.cs-create').textContent === 'Retry creation', 3000)
  assert.ok(app.document.querySelector('.sheet'), 'precondition: the sheet is open on failure')

  // 中途关面板视为取消：刚建的空会话被归档，不留在服务端；重试入口随面板关掉。
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/archiveSession')))
  const archive = app.calls.find((c) => c.path.endsWith('/api/workspace/archiveSession'))
  assert.equal(archive.body.payload.args.request.sessionId, 's9', 'the orphan session is archived')
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/session/create')).length, 1)
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[permission]')), [])
})

// ── 取消窗口收口（#34 复审-1）：在途请求回来后按取消清理，绝不再导航 ──

test('closing the sheet while the permission is landing archives instead of navigating', async (t) => {
  const app = createApp({ rpc: {
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/commands/execute': () => ({ commandId: 'cmd-1', result: { kind: 'success' } }),
    '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s9'] }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.srow'))
  // 延迟桩：commands/execute 挂起，落定中途关面板。
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/commands/execute')) await gate
    return real(url, init)
  }
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-create'))
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  await waitFor(() => !app.document.querySelector('.cs-create').disabled)
  app.document.querySelector('.cs-create').click()
  // gate 在 harness 的 calls.push 之前，等待信号用「创建钮已禁用」+ 短暂
  // 让路（session.create 无延迟，onCreated 的微任务此时已落地）。
  await waitFor(() => app.document.querySelector('.cs-create').disabled)
  await sleep(50)

  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/archiveSession')))
  release()
  await sleep(80)
  assert.equal(app.document.location.hash, '', 'no navigation into the archived session')
  assert.equal(app.document.querySelector('.c-input'), null, 'the archived session never opens')
  const archives = app.calls.filter((c) => c.path.endsWith('/api/workspace/archiveSession'))
  assert.equal(archives.length, 1, 'the orphan is archived exactly once')
  assert.deepEqual(app.errors, [])
})

test('closing the sheet while the session is being created archives it on return', async (t) => {
  const app = createApp({ rpc: {
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/commands/execute': () => ({ commandId: 'cmd-1', result: { kind: 'success' } }),
    '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s9'] }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.srow'))
  // 延迟桩：session.create 挂起，会话未落地时关面板。
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/session/create')) await gate
    return real(url, init)
  }
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-create'))
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  await waitFor(() => !app.document.querySelector('.cs-create').disabled)
  app.document.querySelector('.cs-create').click()
  // gate 在 harness 的 calls.push 之前，等待信号用「创建钮已禁用」。
  await waitFor(() => app.document.querySelector('.cs-create').disabled)
  // 让 session.create 的挂起与 Esc 的同步链彻底分层（DBG 实证的时序）。
  await sleep(50)

  // 此刻 createdSid 还没值，关面板无从归档——会话回来后在取消检查里归档。
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(50)
  release()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/archiveSession')), 3000)
  await sleep(60)
  assert.equal(app.document.location.hash, '', 'no navigation after a cancelled create')
  const archives = app.calls.filter((c) => c.path.endsWith('/api/workspace/archiveSession'))
  assert.equal(archives.length, 1, 'the just-created session is archived exactly once')
  assert.deepEqual(app.errors, [])
})

test('closing the sheet while the workspace is being created rolls the workspace back', async (t) => {
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': () => DIR_LIST,
    '/api/workspace/create': () => ({ workspace: { workspaceId: 'w9', path: '/home/ubuntu' } }),
  } })
  t.after(() => app.dom.window.close())
  // 延迟桩：workspace.create 挂起，工作区未落地时关面板。
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/workspace/create')) await gate
    return real(url, init)
  }
  await openFolderPicker(app)
  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Create workspace and session')).click()
  // gate 在 harness 的 calls.push 之前，等待信号用「创建钮已禁用」。
  await waitFor(() => app.document.querySelector('.cs-create').disabled)

  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  release()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/delete')))
  await sleep(60)
  assert.equal(app.calls.some((c) => c.path.endsWith('/api/session/create')), false, 'no session is created after cancel')
  assert.equal(app.document.location.hash, '', 'no navigation after a cancelled create')
  assert.deepEqual(app.errors, [])
})

test('cancelling a pending-path create rolls the workspace back with the session', async (t) => {
  // 工作区已落地、会话已建、权限落定挂起时关面板（#34 二轮-1）：会话归档
  // 与工作区回滚各恰好一次，不再导航。
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': () => DIR_LIST,
    '/api/workspace/create': () => ({ workspace: { workspaceId: 'w9', path: '/home/ubuntu' } }),
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s9'] }),
  } })
  t.after(() => app.dom.window.close())
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/commands/execute')) await gate
    return real(url, init)
  }
  await openFolderPicker(app)
  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Create workspace and session')).click()
  await waitFor(() => app.document.querySelector('.cs-create').disabled)
  await sleep(60) // workspace.create 与 session.create 均为即时桩，此刻都已落地

  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/archiveSession')))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/delete')))
  release()
  await sleep(80)
  assert.equal(app.document.location.hash, '', 'no navigation into the cancelled create')
  assert.equal(app.document.querySelector('.c-input'), null, 'the archived session never opens')
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/workspace/archiveSession')).length, 1, 'the session is archived exactly once')
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/workspace/delete')).length, 1, 'the workspace is rolled back exactly once')
  assert.deepEqual(app.errors, [])
})

test('double-clicking create sends the session RPC once', async (t) => {
  const app = createApp({ rpc: {
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/commands/execute': () => ({ commandId: 'cmd-1', result: { kind: 'success' } }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.srow'))
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-create'))
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  await waitFor(() => !app.document.querySelector('.cs-create').disabled)
  // 同 tick 连点两次：在途守卫 + disabled 挡住第二次（#34 复审-2）。
  app.document.querySelector('.cs-create').click()
  app.document.querySelector('.cs-create').click()
  await sleep(80)
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/session/create')).length, 1, 'the second click is swallowed')
  assert.deepEqual(app.errors, [])
})

// 触控 44×44 的 CSS 静态钉（#34 复审-3）：browser-smoke 只能量到可达场景
// （返回/菜单/附件/发送/组头），pending、工具卡头、加载更早、附件删除这类
// 要特定内容才出现的控件，用规则文本钉住手法与数值。
test('the touch-target floor pins every control touched this round', async (t) => {
  const css = fs.readFileSync(new URL('../mobile/app.css', import.meta.url), 'utf8')
  const pin = (re, name) => assert.match(css, re, `${name} 的 44×44 手法被改动`)
  pin(/\.hd button::before \{ content: ''; position: absolute; inset: -2px; \}/, '页头按钮')
  pin(/\.hd \.pending::before \{[\s\S]*?top: -4px;[\s\S]*?left: -7px;[\s\S]*?right: -7px;/, '待应答计数')
  pin(/\.jump-wrap \{[\s\S]*?width: 44px;[\s\S]*?height: 44px;/, '回到底部钮')
  pin(/\.c-attach::before \{ content: ''; position: absolute; inset: -2px; \}/, '附件钮')
  pin(/\.c-send::before \{ content: ''; position: absolute; inset: -2px; \}/, '发送钮')
  pin(/\.dir-mk::before \{ content: ''; position: absolute; inset: -2px 0; \}/, '新建目录钮')
  pin(/\.fs-reset::before \{ content: ''; position: absolute; inset: -2px 0; \}/, '字体重置钮')
  pin(/\.c-chip-x \{[\s\S]*?min-width: 44px;[\s\S]*?min-height: 44px;/, '附件删除钮')
  pin(/\.ws-head \{[\s\S]*?min-height: 44px;/, '工作区组头')
  pin(/\.tc-head \{[\s\S]*?min-height: 44px;/, '工具卡头')
  pin(/\.older \{[\s\S]*?min-height: 44px;/, '加载更早')
  pin(/\.md-code-copy \{[\s\S]*?min-height: 44px;[\s\S]*?min-width: 72px;/, '代码块复制钮')
})

test('external links open in a new tab with rel guards, mailto stays inline', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChat(app)
  emitSnapshot(app, [
    { event: { seq: 3, type: 'assistant/message', time: Date.now(), data: { turn: 1, step: 1, message: { content: [
      { type: 'text', text: 'see [docs](https://e.com/a) and ![pic](https://e.com/p.png) and [mail](mailto:a@b.c)' },
    ] } } } },
  ])
  await waitFor(() => app.document.querySelector('.msg.assistant .md a[target="_blank"]'))
  const links = [...app.document.querySelectorAll('.msg.assistant .md a')]
  const docs = links.find((a) => a.getAttribute('href') === 'https://e.com/a')
  const pic = links.find((a) => a.getAttribute('href') === 'https://e.com/p.png')
  const mail = links.find((a) => a.getAttribute('href') === 'mailto:a@b.c')
  assert.ok(docs && pic && mail, 'all three render as anchors')
  for (const a of [docs, pic]) {
    assert.equal(a.getAttribute('target'), '_blank', `${a.getAttribute('href')} opens a new tab`)
    assert.equal(a.getAttribute('rel'), 'noopener noreferrer', `${a.getAttribute('href')} carries rel guards`)
  }
  assert.equal(mail.getAttribute('target'), null, 'mailto stays in-page')
  assert.deepEqual(app.errors, [])
})

test('a new workspace always comes with a session', async (t) => {
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': () => DIR_LIST,
    '/api/workspace/create': () => ({ workspace: { workspaceId: 'w9', path: '/home/ubuntu' } }),
    '/api/session/create': () => ({ sessionId: 's9' }),
  } })
  t.after(() => app.dom.window.close())
  await openFolderPicker(app)
  assert.equal(app.document.querySelector('.sheet .cs-create-only'), null, 'no workspace-only action')
  assert.deepEqual(
    [...app.document.querySelectorAll('.sheet .cs-create')].map((b) => b.textContent),
    ['Create workspace and session'],
  )
  app.document.querySelector('.sheet .cs-create').click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/create')))
  assert.equal(createCalls(app).length, 1)
  assert.deepEqual(app.errors, [])
})

test('an existing-workspace session never offers workspace creation', async (t) => {
  const app = createApp({ rpc: { '/api/session/create': () => ({ sessionId: 's9' }) } })
  t.after(() => app.dom.window.close())
  await openNewSheet(app)
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-ws'))
  assert.equal(app.document.querySelector('.sheet .cs-ws-new'), null, 'no workspace-creation entry in this flow')
  assert.equal(app.document.querySelectorAll('.sheet .cs-ws').length, 2)
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Create session')).click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/create')))
  assert.equal(createCalls(app).length, 0)
  assert.deepEqual(app.errors, [])
})

test('with no workspace the only entry is the workspace flow', async (t) => {
  const app = createApp({ workspaces: [], sessions: [], rpc: { '/api/directoryPicker/list': () => DIR_LIST } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.empty-cta'))
  assert.equal(app.document.querySelector('.empty-cta').textContent, 'New workspace')
  app.document.querySelector('.empty-cta').click()
  await waitFor(() => app.document.querySelector('.sheet .dir-row'))
  assert.equal(app.document.querySelectorAll('.sheet .cs-ws').length, 0)
  assert.equal(app.document.querySelector('.sheet .cs-ws-new'), null)
  assert.deepEqual(app.errors, [])
})

test('a failed directory listing closes the sheet instead of looping', async (t) => {
  const app = createApp({ rpc: { '/api/directoryPicker/list': () => ({ __error: 'boom' }) } })
  t.after(() => app.dom.window.close())
  await openNewSheet(app)
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New workspace')).click()
  await waitFor(() => app.document.querySelector('.sheet .btn-ghost'))
  assert.match(app.document.querySelector('.sheet .btn-ghost').textContent, /Close/)
  const before = app.calls.filter((c) => c.path.endsWith('/api/directoryPicker/list')).length
  app.document.querySelector('.sheet .btn-ghost').click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/directoryPicker/list')).length, before)
})

test('a reconnect snapshot keeps the composer draft', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  const input = app.document.querySelector('.c-input')
  input.value = '半截草稿'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))

  // 重连：同一条 follow 流重发快照，整棵树重建
  emitSnapshot(app, [{
    event: {
      seq: 1, type: 'user/message', time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
    },
  }])
  await waitFor(() => app.document.querySelectorAll('.msg.user').length === 1)

  assert.equal(app.document.querySelector('.c-input').value, '半截草稿')
  assert.equal(app.document.querySelector('.c-send').disabled, false)
  assert.deepEqual(app.errors, [])
})

test('sending clears the draft so a rebuild does not bring it back', async (t) => {
  const app = createApp({ rpc: { '/api/session/prompt': () => ({ ok: true }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  const input = app.document.querySelector('.c-input')
  input.value = '要发的话'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => input.value === '')

  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  assert.equal(app.document.querySelector('.c-input').value, '')
  assert.deepEqual(app.errors, [])
})

test('a failed send puts the text back in the composer', async (t) => {
  const app = createApp({ rpc: { '/api/session/prompt': () => ({ __error: 'boom' }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  const input = app.document.querySelector('.c-input')
  input.value = '发不出去的话'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => input.value === '发不出去的话')

  assert.equal(app.document.querySelector('.c-send').disabled, false)
  // 重建后草稿也还在
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  assert.equal(app.document.querySelector('.c-input').value, '发不出去的话')
})

test('file bytes encode to base64 across chunk boundaries', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())

  const small = new app.window.File(['hello world'], 'a.txt')
  const smallB64 = await new Promise((resolve, reject) => {
    app.window.__dshwm.encodeFile(small, resolve, () => reject(new Error('encode failed')))
  })
  assert.equal(smallB64, 'aGVsbG8gd29ybGQ=')

  const bytes = new Uint8Array(100000).fill(65)
  const big = new app.window.File([bytes.buffer], 'big.bin')
  const bigB64 = await new Promise((resolve, reject) => {
    app.window.__dshwm.encodeFile(big, resolve, () => reject(new Error('encode failed')))
  })
  const decoded = Buffer.from(bigB64, 'base64')
  assert.equal(decoded.length, bytes.length)
  assert.equal(decoded[0], 65)
  assert.equal(decoded[bytes.length - 1], 65)
})

test('a toast stays readable while a sheet is open', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  ;[...app.document.querySelectorAll('.hd button')].find((b) => /Settings|设置/.test(b.getAttribute('aria-label') || '')).click()
  await waitFor(() => app.document.querySelector('.sheet'))
  assert.equal(app.document.getElementById('app').getAttribute('aria-hidden'), 'true', 'background is hidden from assistive tech')

  app.window.__dshwm.toast('上传中')
  const toast = app.document.querySelector('.mtoast')
  assert.equal(toast.textContent, '上传中')
  assert.equal(toast.hasAttribute('aria-hidden'), false, 'toast is not hidden from assistive tech')
  assert.notEqual(toast.inert, true)
})

test('a toast rides above the composer and drops back to the stylesheet offset on the list', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // 列表页没有输入区：不留内联偏移，位置沿用样式表的默认值。
  app.window.__dshwm.toast('已归档')
  const toast = app.document.querySelector('.mtoast')
  assert.equal(toast.style.bottom, '')

  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.composer'))
  // jsdom 没有布局：给出视口高度与输入区上沿，toast 底边应落在上沿之上 8px，
  // 而不是样式表里按默认高度写死的 96px。
  const composer = app.document.querySelector('.composer')
  composer.getBoundingClientRect = () => ({ top: 512.4, height: 100 })
  Object.defineProperty(app.document.documentElement, 'clientHeight', { value: 844, configurable: true })
  app.window.__dshwm.toast('上传中')
  assert.equal(toast.style.bottom, '340px', '844 - 512 + 8: pinned to the composer top')

  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelector('.composer') === null)
  // 会话页的 toast 还在显示时切回列表：不再次调用 toast，路由本身也要清掉
  // 内联偏移，否则这条提示会带着会话页的位置在半空停留到消失。
  assert.equal(toast.style.bottom, '', 'route clears the inline offset before the next toast')
  app.window.__dshwm.toast('已归档')
  assert.equal(toast.style.bottom, '', 'back on the list the inline offset is cleared')
})

test('a snapshot keeps live events newer than its cursor without duplicating', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  app.ws.emit('sf-s1', {
    type: 'event',
    event: { seq: 11, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'live' }] } },
  })
  await waitFor(() => app.document.querySelectorAll('.msg.user').length === 1)

  // 重连快照：cursor 仍停在 10，records 只带回 seq 12
  emitSnapshot(app, [{
    event: { seq: 12, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'snap' }] } },
  }], 's1', 10)
  await waitFor(() => app.document.querySelectorAll('.msg.user').length === 2)

  const texts = [...app.document.querySelectorAll('.msg.user')].map((n) => n.firstChild.textContent)
  assert.deepEqual(texts, ['live', 'snap'])
  assert.deepEqual(app.errors, [])
})

test('a snapshot without a cursor does not replay old live events', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))

  app.ws.emit('sf-s1', {
    type: 'event',
    event: { seq: 11, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'live' }] } },
  })
  await waitFor(() => app.document.querySelectorAll('.msg.user').length === 1)

  emitSnapshot(app, [], 's1', null)
  assert.equal(app.document.querySelectorAll('.msg.user').length, 0, 'unknown cursor means trust the snapshot only')
  assert.deepEqual(app.errors, [])
})

test('workspace and permission choices expose their pressed state', async (t) => {
  const app = createApp({ rpc: { '/api/directoryPicker/list': () => DIR_LIST } })
  t.after(() => app.dom.window.close())
  await openFolderPicker(app)

  const ws = app.document.querySelector('.sheet .cs-ws')
  assert.equal(ws.getAttribute('aria-pressed'), 'true', 'staged folder is selected')
  const perms = [...app.document.querySelectorAll('.sheet .cs-perm')]
  assert.deepEqual(perms.map((b) => b.getAttribute('aria-pressed')), ['false', 'true', 'false'])

  perms[0].click()
  assert.deepEqual(perms.map((b) => b.getAttribute('aria-pressed')), ['true', 'false', 'false'])
  assert.deepEqual(app.errors, [])
})

test('tool card header reports its expanded state', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)
  const head = app.document.querySelector('.tc-head')
  assert.equal(head.getAttribute('aria-expanded'), 'false')
  head.click()
  assert.equal(head.getAttribute('aria-expanded'), 'true')
  head.click()
  assert.equal(head.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(app.errors, [])
})

test('session rows and workspace headers open their menu from the keyboard', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const row = app.document.querySelector('.srow')
  assert.equal(row.getAttribute('aria-haspopup'), 'menu')
  row.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }))
  await waitFor(() => app.document.querySelector('.sheet'))
  assert.match(app.document.querySelector('.sheet').textContent, /Archive this session/)
  app.document.querySelector('.sheet-close').click()
  await waitFor(() => !app.document.querySelector('.sheet'))

  const head = app.document.querySelector('.ws-head')
  head.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }))
  await waitFor(() => app.document.querySelector('.sheet'))
  assert.match(app.document.querySelector('.sheet').textContent, /Rename workspace/)
  assert.deepEqual(app.errors, [])
})

// ── 面板与输入区布局 ──────────────────────────────────────────────

test('the model entry sits under the header title, not on a composer row of its own', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 骨架阶段：席位已在页头，没有模型信息时显示「选择模型」。
  let seat = app.document.querySelector('.hd .hd-model')
  assert.ok(seat, 'the model entry is part of the header')
  assert.equal(seat.parentNode.className, 'hd-title')
  assert.equal(seat.previousElementSibling.tagName, 'H1')
  assert.equal(seat.textContent, 'Select model')
  assert.equal(app.document.querySelector('.c-meta'), null)
  assert.equal(app.document.querySelector('.c-model'), null)
  // 命中区守护：席位必须横向铺满标题块整行——`.hd .hd-model` 规则块内不得有
  // 收缩交叉轴的声明（此前 align-self: flex-start 让席位按内容宽收缩，短模型名
  // 命中区不足 44px，标题一侧还有一条会打开模型面板的隐形热区）。
  const hdModelBlock = cssSource.match(/\.hd \.hd-model\s*\{([^}]*)\}/)
  assert.ok(hdModelBlock, 'the .hd .hd-model rule block is in the stylesheet')
  assert.equal(hdModelBlock[1].includes('align-self'), false, 'the seat must not shrink to its content width')

  // 快照重建整棵树后席位仍在页头，并落上快照里的模型名；输入区没有多出一行。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'p', model: 'm1' } } } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.c-input'))
  seat = app.document.querySelector('.hd .hd-model')
  assert.equal(seat.textContent, 'm1')
  assert.equal(app.document.querySelector('.c-meta'), null)
  assert.equal(app.document.querySelector('.c-model'), null)
  assert.equal(app.document.querySelector('.composer').children.length, 4, 'queue chip, slash popup, attach row, input row — nothing else')

  seat.click()
  await waitFor(() => app.document.querySelector('.sheet'))
  assert.equal(app.document.querySelector('.sheet').getAttribute('aria-label'), 'Select model')
  assert.deepEqual(app.errors, [])
})

test('the empty-workspace action is a light link that opens the session sheet for that workspace', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const group = [...app.document.querySelectorAll('.ws-group')]
    .find((node) => node.querySelector('.ws-name').textContent === 'Empty')
  const cta = group.querySelector('.ws-empty-cta')
  assert.ok(cta, 'the empty group carries the light link')
  assert.equal(cta.textContent, 'New session')
  assert.equal(cta.classList.contains('btn-primary'), false, 'not a primary button')
  assert.equal(cta.classList.contains('empty-cta'), false, 'the first screen keeps its own CTA class')
  assert.ok(group.querySelector('.ws-empty-hint').compareDocumentPosition(cta) & app.window.Node.DOCUMENT_POSITION_FOLLOWING, 'the link follows the hint')

  cta.click()
  await waitFor(() => app.document.querySelector('.sheet .cs-ws.active'))
  assert.match(app.document.querySelector('.sheet .cs-ws.active').textContent, /Empty/)
  assert.equal(app.document.querySelector('.sheet .cs-ws-new'), null, 'no workspace-creation entry from here')
  assert.deepEqual(app.errors, [])
})

test('the folder picker keeps its confirm button at the bottom of the scrolling area, bound to the current folder', async (t) => {
  const NESTED = {
    path: '/home/ubuntu/proj',
    crumbs: [{ name: 'home', path: '/home' }, { name: 'ubuntu', path: '/home/ubuntu' }, { name: 'proj', path: '/home/ubuntu/proj' }],
    entries: [],
    truncated: false,
  }
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': (body) => (body && body.payload && body.payload.args && body.payload.args.path ? NESTED : DIR_LIST),
    '/api/workspace/create': (body) => ({ workspace: { workspaceId: 'w9', path: body.payload.args.request.path } }),
    '/api/session/create': () => ({ sessionId: 's9' }),
  } })
  t.after(() => app.dom.window.close())
  await openNewSheet(app)
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New workspace')).click()
  await waitFor(() => app.document.querySelector('.sheet .dir-row'))
  // 「使用此目录」包在钉底的条里，条是滚动内容的最后一项。
  let bar = app.document.querySelector('.sheet .dir-use')
  assert.ok(bar, 'the confirm button has its own sticky bar')
  assert.equal(bar.parentNode.className, 'sheet-content')
  assert.equal(bar.parentNode.lastElementChild, bar)
  assert.equal(bar.children.length, 1)
  assert.ok(bar.querySelector('.btn-primary.cs-create'), 'the bar carries the confirm button')
  assert.equal(app.document.querySelectorAll('.sheet .cs-create').length, 1)

  // 进入子目录后整块重绘：条还在，按钮指向当前目录。
  ;[...app.document.querySelectorAll('.sheet .dir-row')].find((b) => b.textContent.includes('proj')).click()
  await waitFor(() => app.document.querySelector('.sheet .dir-path') && app.document.querySelector('.sheet .dir-path').textContent === '/home/ubuntu/proj')
  bar = app.document.querySelector('.sheet .dir-use')
  assert.ok(bar, 'the bar survives the re-render (rebuilt with the listing)')
  assert.equal(app.document.querySelector('.sheet .sheet-content').lastElementChild, bar)
  bar.querySelector('.cs-create').click()
  await waitFor(() => app.document.querySelector('.sheet .cs-ws.active'))
  assert.match(app.document.querySelector('.sheet .cs-ws.active').textContent, /proj/)
  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Create workspace and session')).click()
  await waitFor(() => createCalls(app).length === 1)
  assert.equal(createCalls(app)[0].body.payload.args.request.path, '/home/ubuntu/proj')
  assert.deepEqual(app.errors, [])
})

// ── 失败反馈小修包（PR-B：S13/S17/S18/O6/O7/O8） ─────────────────

test('a 401 inside a session returns to login with the session hash in next', async (t) => {
  const app = createApp({ rpc: {
    'workspaceFiles/list': () => ({ entries: [{ name: 'a.txt', type: 'file' }] }),
    'workspaceFiles/readBytes': () => ({ __status: 401 }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  const realEncode = app.window.encodeURIComponent
  const targets = []
  app.window.encodeURIComponent = (value) => {
    if (typeof value === 'string' && value.startsWith('/dsh-web-mobile-pmsfh/')) targets.push(value)
    return realEncode(value)
  }
  t.after(() => { app.window.encodeURIComponent = realEncode })
  app.document.querySelector('.sheet .sheet-item').click()
  await waitFor(() => targets.length > 0)
  assert.deepEqual(targets, ['/dsh-web-mobile-pmsfh/#/s/s1'], 'an expired session login keeps the current session deep link')
})

test('sign-out asks for confirmation before sending the logout request', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // 登出走同源 fetch POST（原生 form 在 0.3 会带 Origin: null 被 403），记录请求。
  const real = app.window.fetch.bind(app.window)
  const logouts = []
  app.window.fetch = (url, init = {}) => {
    if (String(url).includes('/auth/logout')) logouts.push({ url: String(url), init })
    return real(url, init)
  }

  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].at(-1).click()
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  assert.equal(logouts.length, 0, 'nothing is sent before the confirm')
  assert.match(app.document.querySelector('.cs-confirm-title').textContent, /Sign out/)

  // 取消：弹层关掉，留在设置面板，依旧没有请求。
  app.document.querySelector('.cs-confirm .btn-ghost').click()
  await waitFor(() => !app.document.querySelector('.cs-confirm'))
  assert.ok(app.document.querySelector('.sheet'), 'the settings sheet stays open on cancel')
  assert.equal(logouts.length, 0)

  // 再来一次并确认：这次才发登出请求。
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].at(-1).click()
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  await waitFor(() => logouts.length === 1)
  assert.match(logouts[0].url, /\/auth\/logout\?next=%2Fdsh-web-mobile-pmsfh%2F/)
  assert.equal(logouts[0].init.method, 'POST')
  assert.equal(logouts[0].init.credentials, 'same-origin')
  assert.equal(logouts[0].init.redirect, 'manual')
  // jsdom 对同地址的 location.replace 静默忽略，整页浏览器导航留给真实浏览器 e2e 验。
  assert.deepEqual(app.errors, [])
})

test('sign-out is hidden when the host detected no supported gate', async (t) => {
  for (const gate of [null, 'unknown-gate']) {
    const app = createApp({ gate })
    t.after(() => app.dom.window.close())
    await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
    app.document.querySelector('.hd button[aria-label="Settings"]').click()
    await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
    const items = [...app.document.querySelectorAll('.sheet .sheet-item')]
    assert.equal(items.length, 2, `${gate}: font and language only`)
    assert.equal(items.some((b) => b.textContent.includes('Sign out')), false, `${gate}: no sign-out row`)
    assert.equal(app.document.querySelector('.sheet .sheet-item.danger'), null)
    assert.deepEqual(app.errors, [])
  }
})

// 每家门禁的登出接口：确认后 POST 到各自路径，方法、凭据与重定向语义一致。
const LOGOUT_CASES = [
  ['dsh-login', '/api/auth/logout'],
  ['web-startup-auth', '/api/auth/logout'],
  ['dsh-remote', '/auth/logout'],
  ['auth-gateway', '/login/logout'],
  ['frontgate', '/__gate/logout'],
  ['webui-auth', '/dsh-webui-auth/logout'],
]
for (const [gate, endpoint] of LOGOUT_CASES) {
  test(`sign-out uses the ${gate} endpoint`, async (t) => {
    const app = createApp({ gate })
    t.after(() => app.dom.window.close())
    await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
    const real = app.window.fetch.bind(app.window)
    const logouts = []
    app.window.fetch = (url, init = {}) => {
      if (String(url) === endpoint) logouts.push({ url: String(url), init })
      return real(url, init)
    }
    app.document.querySelector('.hd button[aria-label="Settings"]').click()
    await waitFor(() => app.document.querySelector('.sheet .sheet-item.danger'))
    app.document.querySelector('.sheet .sheet-item.danger').click()
    await waitFor(() => app.document.querySelector('.cs-confirm'))
    app.document.querySelector('.cs-confirm .btn-primary').click()
    await waitFor(() => logouts.length === 1)
    assert.equal(logouts[0].init.method, 'POST')
    assert.equal(logouts[0].init.credentials, 'same-origin')
    assert.equal(logouts[0].init.redirect, 'manual')
  })
}

test('a 401 during sign-out does not hijack the logout redirect', async (t) => {
  const app = createApp({ gate: 'frontgate', rpc: {
    'workspaceFiles/list': () => ({ entries: [{ name: 'a.txt', type: 'file' }] }),
    'workspaceFiles/readBytes': () => ({ __status: 401 }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))

  // 登出请求挂起：确认后页面停在「退出中」，模拟响应还没回来的窗口。
  const real = app.window.fetch.bind(app.window)
  let release = null
  const held = new Promise((resolve) => { release = resolve })
  const logouts = []
  app.window.fetch = (url, init = {}) => {
    if (String(url) === '/__gate/logout') {
      logouts.push(String(url))
      return held.then(() => ({ ok: false, status: 302, headers: { get: () => null }, json: async () => ({}) }))
    }
    return real(url, init)
  }

  app.document.querySelector('.hd button[aria-label="More"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item.danger'))
  app.document.querySelector('.sheet .sheet-item.danger').click()
  await waitFor(() => app.document.querySelector('.cs-confirm .btn-primary'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  await waitFor(() => logouts.length === 1)

  // 登出后 cookie 已清，仍在路上的 RPC 回 401：它走的 gotoLogin 不能抢导航。
  const realEncode = app.window.encodeURIComponent
  const targets = []
  app.window.encodeURIComponent = (value) => {
    if (typeof value === 'string' && value.startsWith('/dsh-web-mobile-pmsfh/')) targets.push(value)
    return realEncode(value)
  }
  t.after(() => { app.window.encodeURIComponent = realEncode })
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  app.document.querySelector('.sheet .sheet-item').click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('workspaceFiles/readBytes')))
  await sleep(30)
  assert.deepEqual(targets, [], 'the 401 does not build a competing login redirect')

  // 登出响应回来，唯一一次导航来自退出落点。
  release()
  await waitFor(() => navErrors(app).length >= 1)
  assert.equal(navErrors(app).length, 1)
})

test('only auth-gate polls the auth status endpoint after a dropped socket', async (t) => {
  const gated = createApp()
  t.after(() => gated.dom.window.close())
  await waitFor(() => gated.document.querySelectorAll('.srow').length === 3)
  gated.ws.onclose({})
  await waitFor(() => gated.calls.some((c) => c.path.endsWith('/auth/status')))

  const other = createApp({ gate: 'dsh-login' })
  t.after(() => other.dom.window.close())
  await waitFor(() => other.document.querySelectorAll('.srow').length === 3)
  const before = other.calls.length
  other.ws.onclose({})
  await sleep(50)
  assert.equal(other.calls.slice(before).some((c) => c.path.includes('/auth/status')), false)
})

test('the danger confirm button and the stop button resolve to --danger-fill through the cascade', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].at(-1).click()
  await waitFor(() => app.document.querySelector('.cs-confirm .btn-danger'))
  // 基础规则直接绑 --danger-fill（两套令牌都是 #dc2626），不靠媒体块里的覆盖，
  // 级联里没有源序可输：contrast.test 只读声明，这里读真实计算值。
  assert.equal(app.window.getComputedStyle(app.document.querySelector('.cs-confirm .btn-danger')).backgroundColor, 'rgb(220, 38, 38)')

  // 停止钮同一令牌：回合进行中发送钮变为停止图形（SVG）。
  await openChat(app)
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: true }, cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await waitFor(() => app.document.querySelector('.c-send.stopping'))
  assert.equal(app.window.getComputedStyle(app.document.querySelector('.c-send.stopping')).backgroundColor, 'rgb(220, 38, 38)')
  assert.deepEqual(app.errors, [])
})

test('the model catalog reads models/catalog first on 0.2.3-alpha.4', async (t) => {
  const app = createApp({ rpc: {
    '/api/models/catalog': () => ({ groups: [{ id: 'prov1', models: [{ id: 'm1', name: 'Model One', model: 'm1' }] }] }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  assert.match(app.document.querySelector('.sheet .sheet-item').textContent, /Model One/)
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/models/catalog')).length, 1)
  assert.ok(!app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')), 'the new endpoint hit means no legacy probe')
  assert.deepEqual(app.errors, [])
})

test('the model catalog falls back to session/modelCatalog when the new endpoint is missing', async (t) => {
  const app = createApp({ rpc: {
    '/api/models/catalog': () => ({ __status: 404 }),
    '/api/session/modelCatalog': () => ({ groups: [{ id: 'prov1', models: [{ id: 'm1', name: 'Model One', model: 'm1' }] }] }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  assert.match(app.document.querySelector('.sheet .sheet-item').textContent, /Model One/)
  assert.ok(app.calls.some((c) => c.path.endsWith('/api/models/catalog')))
  assert.ok(app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  assert.deepEqual(app.errors, [])
})

test('a missing model catalog shows the retry state instead of a dead loading row', async (t) => {
  const app = createApp({ rpc: {
    '/api/models/catalog': () => ({ __status: 404 }),
    '/api/session/modelCatalog': () => ({ __status: 404 }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelector('.model-err-text'))
  assert.equal(app.document.querySelector('.model-err-text').textContent, 'Model list unavailable')
  assert.ok(app.document.querySelector('.model-err-retry'))
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[models]')), [])
})

test('a failed model switch toasts and keeps the model sheet open', async (t) => {
  const app = createApp({ rpc: {
    'session/modelCatalog': () => ({ groups: [{ id: 'prov1', models: [{ id: 'm1', name: 'Model One', model: 'm1' }] }] }),
    'session/selectModel': () => ({ __error: 'boom' }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  const toasts = watchToasts(app)

  app.document.querySelector('.sheet .sheet-item').click()
  await waitFor(() => toasts.length > 0)
  assert.equal(toasts[0], 'Failed to switch model')
  assert.ok(app.document.querySelector('.sheet'), 'the sheet stays open so the switch can be retried')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[selectModel]')), [])
})

test('a failed effort pick toasts the effort message and stays in the sheet', async (t) => {
  const app = createApp({ rpc: {
    'session/modelCatalog': () => ({ groups: [{ id: 'prov1', models: [{
      id: 'm1', name: 'Model One', model: 'm1',
      reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    }] }] }),
    'session/selectModel': () => ({ __error: 'boom' }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  // 快照带上当前模型选中态（provider/model/effort 与目录对齐）。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'prov1', model: 'm1', reasoningEffort: 'low' } } } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.hd .hd-model') && app.document.querySelector('.hd .hd-model').textContent === 'm1')
  app.document.querySelector('.hd .hd-model').click()
  // 两页式：列表页点当前模型（m1）进推理等级页。
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  assert.equal(app.document.querySelectorAll('.effort-chip').length, 0, 'the list page no longer carries the effort row')
  app.document.querySelector('.sheet .sheet-item').click()
  await waitFor(() => app.document.querySelectorAll('.effort-chip').length === 2)
  const toasts = watchToasts(app)

  ;[...app.document.querySelectorAll('.effort-chip')].find((c) => c.textContent === 'High').click()
  await waitFor(() => toasts.length > 0)
  assert.equal(toasts[0], 'Failed to set reasoning effort', 'the effort failure says so, not “model list unavailable”')
  assert.ok(app.document.querySelector('.sheet'), 'the sheet stays open so another effort can be picked')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[selectModel effort]')), [])
})

test('picking a model opens its effort page in place of the list and picking an effort closes the sheet', async (t) => {
  const calls = []
  const app = createApp({ rpc: {
    'session/modelCatalog': () => ({ groups: [{ id: 'prov1', name: 'Provider One', models: [
      { id: 'm1', name: 'Model One', model: 'm1', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      { id: 'm2', name: 'Model Two', model: 'm2', reasoning: { defaultEffort: 'fast', efforts: [{ id: 'fast', name: 'Fast' }, { id: 'deep', name: 'Deep' }] } },
    ] }] }),
    'session/selectModel': (body) => {
      calls.push(body.payload.args.request)
      return { selected: { provider: 'prov1', model: 'm2' } }
    },
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'prov1', model: 'm1', reasoningEffort: 'low' } } } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.hd .hd-model') && app.document.querySelector('.hd .hd-model').textContent === 'm1 · Low')
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .sheet-item').length === 2)
  assert.equal(app.document.querySelectorAll('.effort-chip').length, 0, 'the list page carries no effort row')
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Model Two')).click()
  await waitFor(() => app.document.querySelectorAll('.effort-chip').length === 2)
  assert.deepEqual(calls[0], { sessionId: 's1', provider: 'prov1', model: 'm2' }, 'the model switch lands first without an effort')
  assert.equal(app.document.querySelectorAll('.sheet-item').length, 0, 'the model list gives way to the effort page')
  assert.equal(app.document.querySelector('.sheet-nav-title').textContent, 'Effort')
  assert.equal(app.document.querySelector('.sheet-back').textContent, '‹ Select model')
  assert.equal(app.document.querySelector('.sheet-note').textContent, 'Provider One · Model Two')
  assert.deepEqual([...app.document.querySelectorAll('.effort-chip')].map((c) => c.textContent), ['Fast', 'Deep'])
  assert.equal(app.document.querySelector('.effort-chip.on').textContent, 'Fast', 'the adapter default is marked for the new model')
  ;[...app.document.querySelectorAll('.effort-chip')].find((c) => c.textContent === 'Deep').click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.deepEqual(calls[1], { sessionId: 's1', provider: 'prov1', model: 'm2', reasoningEffort: 'deep' })
  assert.deepEqual(app.errors, [])
})

test('switching to a model without effort options closes the sheet once the switch lands', async (t) => {
  const calls = []
  const app = createApp({ rpc: {
    'session/modelCatalog': () => ({ groups: [{ id: 'prov1', name: 'Provider One', models: [
      { id: 'm1', name: 'Model One', model: 'm1', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      { id: 'm2', name: 'Plain Model', model: 'm2' },
    ] }] }),
    'session/selectModel': (body) => {
      calls.push(body.payload.args.request)
      return { selected: { provider: 'prov1', model: 'm2' } }
    },
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'prov1', model: 'm1', reasoningEffort: 'low' } } } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.hd .hd-model') && app.document.querySelector('.hd .hd-model').textContent === 'm1 · Low')
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .sheet-item').length === 2)
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Plain Model')).click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.deepEqual(calls, [{ sessionId: 's1', provider: 'prov1', model: 'm2' }])
  assert.equal(app.document.querySelector('.hd .hd-model').textContent, 'm2', 'the seat shows the new model')
  // 当前模型本身没有等级选项：再点它照旧直接关面板。
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelector('.sheet-item.active'))
  app.document.querySelector('.sheet-item.active').click()
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.equal(calls.length, 1, 'tapping the active model sends no request')
  assert.deepEqual(app.errors, [])
})

test('the active model opens its effort page and back returns to the list at the same scroll position', async (t) => {
  const app = createApp({ rpc: {
    'session/modelCatalog': () => ({ groups: [{ id: 'prov1', name: 'Provider One', models: [
      { id: 'm1', name: 'Model One', model: 'm1', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      { id: 'm2', name: 'Model Two', model: 'm2' },
    ] }] }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'prov1', model: 'm1', reasoningEffort: 'high' } } } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.hd .hd-model') && app.document.querySelector('.hd .hd-model').textContent === 'm1 · High')
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .sheet-item').length === 2)
  const sheetContent = app.document.querySelector('.sheet-content')
  let top = 0
  Object.defineProperty(sheetContent, 'scrollTop', { configurable: true, get: () => top, set: (v) => { top = v } })
  top = 140 // 列表滚到中途，点当前模型进等级页
  app.document.querySelector('.sheet-item.active').click()
  await waitFor(() => app.document.querySelectorAll('.effort-chip').length === 2)
  assert.equal(app.document.querySelector('.sheet-nav-title').textContent, 'Effort')
  assert.equal(app.document.querySelector('.sheet-note').textContent, 'Provider One · Model One')
  assert.equal(app.document.querySelector('.effort-chip.on').textContent, 'High', 'the current effort is marked')
  assert.equal(top, 0, 'the effort page opens at the top')
  // Esc 先退回模型列表（面板不关），列表恢复进等级页前的滚动位置。
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => app.document.querySelectorAll('.sheet .sheet-item').length === 2)
  assert.equal(top, 140, 'back restores the list scroll position')
  assert.equal(app.document.querySelectorAll('.effort-chip').length, 0)
  assert.equal(app.document.querySelector('.sheet').getAttribute('aria-label'), 'Select model')
  // 再进一次，这次点返回按钮，同样回到列表。
  app.document.querySelector('.sheet-item.active').click()
  await waitFor(() => app.document.querySelectorAll('.effort-chip').length === 2)
  app.document.querySelector('.sheet-back').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .sheet-item').length === 2)
  // 列表页再按 Esc 才关面板。
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))
  assert.deepEqual(app.errors, [])
})

test('a failed stop toasts instead of staying silent', async (t) => {
  const app = createApp({ rpc: { 'session/cancel': () => ({ __error: 'boom' }) } })
  t.after(() => app.dom.window.close())
  await openChat(app, 's1')
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: true }, cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await waitFor(() => app.document.querySelector('.c-send.stopping svg'))
  const stopBtn = app.document.querySelector('.c-send.stopping')
  const rect = stopBtn.querySelector('rect')
  assert.ok(rect, 'the stop button draws a filled square, not a text glyph')
  assert.ok(!stopBtn.textContent.includes('■'), 'no raw glyph fallback remains')
  // 几何钉死（#34 复审-7）：坐标改错不再放行。
  assert.equal(rect.getAttribute('x'), '7')
  assert.equal(rect.getAttribute('y'), '7')
  assert.equal(rect.getAttribute('width'), '10')
  assert.equal(rect.getAttribute('height'), '10')
  assert.equal(rect.getAttribute('rx'), '1.5')
  const toasts = watchToasts(app)

  app.document.querySelector('.c-send').click()
  await waitFor(() => toasts.length > 0)
  assert.equal(toasts[0], 'Stop failed. Try again.')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[cancel]')), [])
})

test('scroll-to-bottom jumps instantly under prefers-reduced-motion', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChat(app)
  emitSnapshot(app, [
    { event: { seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } } },
  ])
  await waitFor(() => app.document.querySelector('.chat .msg'))
  // smooth 分支只有真的支持 scrollTo 才走得到：桩一个记录器。
  const box = app.document.querySelector('.chat')
  const scrolls = []
  box.scrollTo = (o) => scrolls.push(o)
  let reduce = true
  app.window.matchMedia = (q) => ({ matches: reduce && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} })

  app.document.querySelector('.jump-wrap').click()
  await sleep(20)
  assert.deepEqual(scrolls, [], 'no smooth scroll is requested under reduced motion')
  assert.equal(box.scrollTop, box.scrollHeight, 'the box lands at the bottom right away')

  // 恢复动态效果：回底回到 smooth 滚动（top 指向滚动高度，jsdom 无布局恒 0）。
  reduce = false
  app.document.querySelector('.jump-wrap').click()
  assert.equal(scrolls.length, 1, 'smooth scrolling is back when motion is allowed')
  assert.equal(scrolls[0].behavior, 'smooth')
  assert.equal(scrolls[0].top, box.scrollHeight)
  assert.deepEqual(app.errors, [])
})

test('the question modal disables submit until every optioned question has a pick', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)
  app.window.__dshwm.dispatch(
    'user-questions/request',
    {
      questions: [
        { id: 'q9a', header: 'Pick', question: 'Pick one', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q9b', question: 'Free text only', options: [] },
      ],
    },
    { clientId: 'client-1', eventId: 'q9', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.q-text'))

  const okBtn = app.document.querySelector('.sheet-actions .btn-primary')
  assert.equal(okBtn.disabled, true, 'submit starts disabled while the optioned question has no pick')
  okBtn.click()
  await sleep(20)
  assert.equal(app.calls.filter((c) => c.path.includes('$events/result')).length, 0, 'no answer goes out while disabled')

  app.document.querySelector('.q-opt').click()
  assert.equal(okBtn.disabled, false, 'a pick unlocks submit')
  okBtn.click()
  await waitFor(() => app.calls.some((c) => c.path.includes('$events/result')))
  const answer = app.calls.find((c) => c.path.includes('$events/result'))
  assert.deepEqual(answer.body.payload.args.outcome.value.answers[0].selected, ['A'])
  assert.deepEqual(app.errors, [])
})

test('a non-empty custom answer unlocks submit on optioned questions', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)
  app.window.__dshwm.dispatch(
    'user-questions/request',
    {
      questions: [{
        id: 'q10',
        header: 'Pick',
        question: 'Pick one',
        multiSelect: false,
        options: [{ label: 'A' }, { label: 'B' }],
      }],
    },
    { clientId: 'client-1', eventId: 'q10', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.q-text'))

  const okBtn = app.document.querySelector('.sheet-actions .btn-primary')
  const input = app.document.querySelector('.q-custom')
  assert.equal(input.getAttribute('aria-label'), 'Other (type your own)')
  assert.equal(okBtn.disabled, true, 'starts disabled with no pick and no custom text')

  input.value = 'boot from the rescue image'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  assert.equal(okBtn.disabled, false, 'a non-empty custom answer unlocks submit')

  input.value = '   '
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  assert.equal(okBtn.disabled, true, 'whitespace-only custom text does not unlock submit')

  input.value = 'boot from the rescue image'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  okBtn.click()
  await waitFor(() => app.calls.some((c) => c.path.includes('$events/result')))
  const answer = app.calls.find((c) => c.path.includes('$events/result'))
  assert.deepEqual(answer.body.payload.args.outcome.value.answers[0].selected, [])
  assert.equal(answer.body.payload.args.outcome.value.answers[0].custom, 'boot from the rescue image')
  assert.deepEqual(app.errors, [])
})

test('an oversized workspace file is marked and blocked before any read', async (t) => {
  const LIMIT = 8 * 1024 * 1024
  const app = createApp({ rpc: {
    'workspaceFiles/list': () => ({ entries: [
      { name: 'ok.txt', type: 'file', size: 1024 },
      { name: 'edge.bin', type: 'file', size: LIMIT },
      { name: 'huge.bin', type: 'file', size: LIMIT + 1 },
    ] }),
    'workspaceFiles/readBytes': () => ({ data: btoa('x') }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelectorAll('.sheet .sheet-item').length === 3)
  const items = [...app.document.querySelectorAll('.sheet .sheet-item')]
  const item = (name) => items.find((b) => b.textContent.includes(name))
  assert.equal(item('ok.txt').textContent.includes('Over 8 MB'), false, 'a small file carries no limit tag')
  assert.equal(item('edge.bin').textContent.includes('Over 8 MB'), false, 'a file exactly at the 8 MB limit is allowed')
  assert.match(item('huge.bin').textContent, /Over 8 MB/, 'an oversized file is marked in the list')
  const toasts = watchToasts(app)
  item('huge.bin').click()
  await waitFor(() => toasts.length > 0)
  assert.equal(toasts[0], 'File too large to download (8 MB limit)', 'clicking the oversized file explains the limit')
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/workspaceFiles/readBytes')).length, 0, 'no full read starts for an oversized file')
  assert.ok(app.document.querySelector('.sheet'), 'the file list stays open after the blocked click')
  assert.deepEqual(app.errors, [])
})

test('downloading a workspace file announces that it started', async (t) => {
  const app = createApp({ rpc: {
    'workspaceFiles/list': () => ({ entries: [{ name: 'a.txt', type: 'file' }] }),
    'workspaceFiles/readBytes': () => ({ __error: 'boom' }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  const toasts = watchToasts(app)

  app.document.querySelector('.sheet .sheet-item').click()
  await waitFor(() => toasts.length > 0)
  assert.equal(toasts[0], 'Download started', 'the click is acknowledged right away')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[download]')), [])
})

// ── 助手消息全宽（S3）─────────────────────────────────────────────
// jsdom 无真实布局，宽度与滚动条在 Chromium 探针里量；这里守规则块绑定，
// 防止气泡宽度或 chrome 改动悄悄回退（88% 上限必须只属于用户气泡）。

test('assistant messages go full-width without bubble chrome; the 88% cap is user-only', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const baseBlock = cssSource.match(/^\.msg \{([^}]*)\}/m)
  assert.ok(baseBlock, 'the .msg base rule block exists')
  assert.equal(baseBlock[1].includes('max-width'), false, 'the 88% cap must not sit on the shared base')
  const userBlock = cssSource.match(/^\.msg\.user \{([^}]*)\}/m)
  assert.ok(userBlock, 'the .msg.user rule block exists')
  assert.ok(userBlock[1].includes('max-width: 88%'), 'the user bubble keeps the 88% cap')
  const assistantBlock = cssSource.match(/^\.msg\.assistant \{([^}]*)\}/m)
  assert.ok(assistantBlock, 'the .msg.assistant rule block exists')
  assert.ok(assistantBlock[1].includes('align-self: stretch'), 'assistant messages stretch like tool cards')
  assert.equal(assistantBlock[1].includes('background'), false, 'no bubble surface on assistant messages')
  assert.equal(assistantBlock[1].includes('border'), false, 'no bubble border on assistant messages')
  assert.equal(assistantBlock[1].includes('min-width'), false, 'the short-message width floor is gone with the bubble')
  // 纯推理步骤的空壳清理：bare 不再需要 drop chrome（没有 chrome 可丢），
  // 只保留隐藏正文的规则。
  assert.equal(cssSource.includes('.msg.assistant.bare {'), false, 'the retired bare chrome block is gone')
  // 滚动提示：宽表格与代码块横向滚动必须有可见线索。锚定带 height 声明的
  // 滚动条规则块——-thumb 变体（无 height）不算数，删掉 table 分支即挂红。
  assert.ok(/\.md pre::-webkit-scrollbar[^{]*\{[^}]*height:[^}]*\}/.test(cssSource), 'the code-block scrollbar rule exists')
  assert.ok(/\.md table::-webkit-scrollbar[^{]*\{[^}]*height:[^}]*\}/.test(cssSource), 'the table scrollbar rule exists')
  assert.ok(cssSource.includes('scrollbar-width: thin'), 'Firefox gets a thin scrollbar hint too')
  // 拇指颜色钉住 --text3（≥3:1 对比度）：换回 --border 之类低对比令牌即挂红。
  assert.ok(/::-webkit-scrollbar-thumb[^{]*\{[^}]*background:\s*var\(--text3\)/.test(cssSource), 'the scrollbar thumb paints with the text3 token')
  assert.ok(cssSource.includes('scrollbar-color: var(--text3) transparent'), 'Firefox scrollbar-color syncs the same text3 token')
  assert.deepEqual(app.errors, [])
})

test('dragging the sheet grabber follows the finger, snaps back below the threshold and closes past it', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  const row = [...app.document.querySelectorAll('.srow')]
    .find((node) => node.querySelector('.t').textContent === 'Alpha')
  row.querySelector('.go').click()
  await waitFor(() => app.document.querySelector('.sheet'))

  const grabber = app.document.querySelector('.sheet-grabber')
  const box = app.document.querySelector('.sheet')
  assert.ok(grabber && box, 'bottom sheets carry a grabber strip')

  // 开场保护：面板挂壳后的前 500ms 不接受拖拽起点。自动弹出的面板（审批、
  // 待处理列表、提问卡）把手正好落在手指下，开壳手势的尾巴不得把尚未应答
  // 的面板拖走——同一宽限窗先例是行面板对遮罩点击的 500ms 保护。
  grabber.dispatchEvent(new app.window.PointerEvent('pointerdown', { pointerId: 9, clientY: 500, bubbles: true }))
  grabber.dispatchEvent(new app.window.PointerEvent('pointermove', { pointerId: 9, clientY: 630, bubbles: true }))
  assert.equal(box.style.transform, '', 'a drag starting inside the 500ms grace window is ignored')
  assert.ok(app.document.querySelector('.sheet'), 'and the sheet stays open')
  grabber.dispatchEvent(new app.window.PointerEvent('pointerup', { pointerId: 9, clientY: 630, bubbles: true }))
  await sleep(520)

  // 短拖：跟手位移（无过渡），松手弹回、面板仍在。
  grabber.dispatchEvent(new app.window.PointerEvent('pointerdown', { pointerId: 1, clientY: 500, bubbles: true }))
  grabber.dispatchEvent(new app.window.PointerEvent('pointermove', { pointerId: 1, clientY: 540, bubbles: true }))
  assert.equal(box.style.transform, 'translateY(40px)', 'the sheet follows the finger')
  assert.equal(box.style.transition, 'none', 'following moves without a transition')
  grabber.dispatchEvent(new app.window.PointerEvent('pointerup', { pointerId: 1, clientY: 540, bubbles: true }))
  assert.equal(box.style.transform, '', 'a short drag snaps back')
  assert.equal(box.style.transition, '', 'the snap-back rides the stylesheet transition')
  assert.ok(app.document.querySelector('.sheet'), 'and the sheet stays open')

  // 拖过 96px 阈值：先下滑出（0.2s 过渡），动画播完才真正卸载。
  grabber.dispatchEvent(new app.window.PointerEvent('pointerdown', { pointerId: 2, clientY: 500, bubbles: true }))
  grabber.dispatchEvent(new app.window.PointerEvent('pointermove', { pointerId: 2, clientY: 630, bubbles: true }))
  grabber.dispatchEvent(new app.window.PointerEvent('pointerup', { pointerId: 2, clientY: 630, bubbles: true }))
  assert.equal(box.style.transform, 'translateY(100%)', 'past the threshold the sheet slides out')
  await waitFor(() => !app.document.querySelector('.sheet'), 1000)
  assert.deepEqual(app.errors, [])
})

test('Enter sends on fine pointers; shift, IME composition and coarse pointers keep the newline', async (t) => {
  const app = createApp({ rpc: { '/api/session/prompt': () => ({}) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)

  const input = app.document.querySelector('.c-input')
  const sent = () => app.calls.filter((c) => c.path.endsWith('/api/session/prompt')).length
  // 桩 matchMedia：jsdom 不求值媒体查询，按查询串给 matches（风格同 reduced-motion 用例）。
  const fine = (on) => {
    app.window.matchMedia = (q) => ({ matches: on && q.includes('pointer: fine'), media: q, addEventListener() {}, removeEventListener() {} })
  }
  fine(true)

  input.value = 'enter sends'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  input.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await waitFor(() => sent() === 1)
  assert.equal(input.value, '', 'the composer clears like the send button')

  // Shift+Enter：换行不发。
  input.value = 'not yet'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  input.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
  await sleep(60)
  assert.equal(sent(), 1, 'Shift+Enter keeps the newline')
  assert.equal(input.value, 'not yet')

  // IME 组合中的 Enter 是选词。
  const ime = new app.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
  Object.defineProperty(ime, 'isComposing', { value: true })
  input.dispatchEvent(ime)
  await sleep(60)
  assert.equal(sent(), 1, 'Enter inside an IME composition does not send')
  assert.equal(input.value, 'not yet')

  // 触屏（coarse pointer）保持系统换行行为。
  fine(false)
  input.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await sleep(60)
  assert.equal(sent(), 1, 'a coarse pointer keeps Enter as newline')
  assert.equal(input.value, 'not yet')

  // Safari 变体：compositionend 之后才派发 keydown，isComposing 已是 false，
  // 只有 keyCode 229 还带着输入法的痕迹——同样不能发送。
  fine(true)
  const safariIme = new app.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
  Object.defineProperty(safariIme, 'isComposing', { value: false })
  Object.defineProperty(safariIme, 'keyCode', { value: 229 })
  input.dispatchEvent(safariIme)
  await sleep(60)
  assert.equal(sent(), 1, 'the Safari post-composition Enter (keyCode 229) does not send')
  assert.equal(input.value, 'not yet')
  assert.deepEqual(app.errors, [])
})

test('a timed-out archive is announced once, like the upload', async (t) => {
  const app = createApp({ rpcHang: ['/api/workspace/archiveSession'], longTimerMs: 20 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const toasts = watchToasts(app)
  const row = [...app.document.querySelectorAll('.srow')].find((node) => node.querySelector('.t').textContent === 'Beta')
  row.querySelector('.go').click()
  await waitFor(() => app.document.querySelector('.sheet-title'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((node) => node.textContent.includes('Archive')).click()
  // 归档先过确认框（#34-1）。
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  const archiveCall = () => app.calls.find((c) => c.path.endsWith('/api/workspace/archiveSession'))
  await waitFor(() => archiveCall() && archiveCall().signal.aborted)
  await sleep(60)
  // 超时提示由 rpc() 统一给出一次；归档自己的「失败」文案不再叠上来。
  assert.deepEqual(toasts, ['Request timed out, please retry'])
  assert.deepEqual(app.errors.filter((e) => !String(e).startsWith('[archive]')), [])
})

test('a malformed session hash falls back to the list instead of stalling the router', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // %E0%A4%A 是截断的 UTF-8 序列，decodeURIComponent 对它抛 URIError。
  app.window.location.hash = '#/s/%E0%A4%A'
  await sleep(80)
  assert.equal(app.window.location.hash, '#/', 'the bad hash is replaced by the list route')
  assert.ok(app.document.querySelector('.search-input'), 'the list is rendered')
  assert.equal(app.document.querySelector('.chat'), null)
  assert.deepEqual(app.errors, [])
})

test('a provider group without a models list does not break the model seat', async (t) => {
  const app = createApp({ rpc: { '/api/session/modelCatalog': () => ({ groups: [{ id: 'p' }] }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'p', model: 'm1' } } } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(60)
  assert.equal(app.document.querySelector('.hd .hd-model').textContent, 'm1', 'the seat falls back to the raw model name')
  // 目录到达后的重绘若在 modelSeatLabel 里抛错，会被 buildComposer 的 catch 记下：
  // 这条断言钉的是 `|| []` 分支走通，而不只是文案恰好已经是 m1。
  assert.deepEqual(app.errors, [])
})

test('without markdown-it, a finalized message keeps its line breaks', async (t) => {
  // noMarkdown：harness 不注入 vendor 渲染器，定稿走纯文本回落，.md 带 raw 类。
  const app = createApp({ noMarkdown: true })
  t.after(() => app.dom.window.close())
  await openChat(app)
  const now = Date.now()
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false, projections: { values: {} }, records: [
    { event: { seq: 11, type: 'assistant/message', time: now, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'line one\nline two\nline three' }] } } } },
  ] })
  await waitFor(() => app.document.querySelector('.msg.assistant .md'))
  const body = app.document.querySelector('.msg.assistant .md')
  assert.ok(body.classList.contains('raw'), 'the fallback marks the body as raw text')
  assert.equal(app.document.querySelector('.msg.assistant').classList.contains('live'), false, 'the step is finalized, .live is gone')
  assert.equal(app.window.getComputedStyle(body).whiteSpace, 'pre-wrap', 'line breaks survive finalize without the renderer')
  assert.equal(body.textContent, 'line one\nline two\nline three')
  assert.deepEqual(app.errors, [])
})

test('a download that never answers is cut off at the upload timeout and said so once', async (t) => {
  const app = createApp({
    rpc: { 'workspaceFiles/list': () => ({ entries: [{ name: 'a.txt', type: 'file' }] }) },
    rpcHang: ['/api/workspaceFiles/readBytes'], longTimerMs: 20,
  })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  const toasts = watchToasts(app)
  app.document.querySelector('.sheet .sheet-item').click()
  const call = () => app.calls.find((c) => c.path.endsWith('/api/workspaceFiles/readBytes'))
  await waitFor(() => call() && call().signal.aborted)
  await sleep(60)
  // 开始反馈一次，超时由定时器提示一次；中止后的 catch 不再叠一条。
  assert.deepEqual(toasts, ['Download started', 'Download failed'])
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[download]')), [])
})

test('a corrupted collapse archive is ignored on load, not replayed as group keys', async (t) => {
  const app = createApp({ storage: { 'dsh-web-mobile-pmsfh:collapsed': '"garbage"' } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // 字符串不是数组：若逐字符当成键读进来，下一次保存会把它们一起落盘。
  app.document.querySelector('.ws-head').click()
  await waitFor(() => app.document.querySelector('.ws-group.folded'))
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:collapsed')), ['w1'])
  assert.deepEqual(app.errors, [])
})

test('timestamps, the session count and every remaining label read at 12px, not the old 11px', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)

  // 折叠组头出现计数徽标；会话页替换掉列表 DOM，徽标的样式先在列表页取。
  app.document.querySelector('.ws-head').click()
  await waitFor(() => app.document.querySelector('.ws-count'))
  const countPx = app.window.getComputedStyle(app.document.querySelector('.ws-count')).fontSize

  await openChat(app)
  const day = 24 * 60 * 60 * 1000
  const now = Date.now()
  emitSnapshot(app, [
    { event: { seq: 1, type: 'user/message', time: now - day, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'yesterday' }] } } },
    { event: { seq: 2, type: 'user/message', time: now, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'today' }] } } },
  ])
  await waitFor(() => app.document.querySelectorAll('.msg.user').length === 2)
  await waitFor(() => app.document.querySelector('.tsep'))

  const px = (n) => app.window.getComputedStyle(n).fontSize
  assert.equal(countPx, '12px', 'the session count badge')
  assert.equal(px(app.document.querySelector('.msg.user .mt')), '12px', 'the user message timestamp')
  assert.equal(px(app.document.querySelector('.tsep')), '12px', 'the in-chat time anchor')
  // 三处收尾（连接状态、中止提示、排队徽标）也提到 12px 后，样式表剥掉注释
  // 就不该再有任何 11px 字号——哪天 11px 回潮，这里直接挂红。
  assert.ok(!cssSource.replace(/\/\*[\s\S]*?\*\//g, '').includes('font-size: 11px'),
    'no 11px text remains anywhere in the stylesheet')
  assert.deepEqual(app.errors, [])
})



// ── 二轮 review 区 2（#38）：标题缓存、创建归属、孤儿清理、removed 清理 ──────────

test('a refreshed list takes the title the server last reported', async (t) => {
  let title = 'Old default title'
  const app = createApp({ rpc: {
    '/api/session/list': () => ({ items: [...SESSIONS, { sessionId: 's9', updatedAt: 999, blank: false, projections: { values: { title } } }] }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 4)
  const rowTitle = () => { const r = [...app.document.querySelectorAll('.srow')].find((x) => x.textContent.includes('title') || x.textContent.includes('Generated')); return r && r.querySelector('.t').textContent }
  // 服务端 added 帧带着当时的标题
  app.ws.emit('ev', { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's9', projections: { values: { title: 'Old default title' } } }] })
  await sleep(750)
  assert.equal(rowTitle(), 'Old default title')
  // 首条消息后服务端生成了新标题；activity 帧触发重拉，session.list 已返回新标题
  title = 'Generated from first message'
  app.ws.emit('ev', { type: 'emit', event: 'api-session/activity', args: [{ sessionId: 's9' }] })
  await sleep(750)
  assert.equal(rowTitle(), 'Generated from first message', 'the stale added-frame title no longer wins over the refreshed projection')
})

test('a session created here keeps its workspace grouping until the server projection takes over', async (t) => {
  let created = null
  const app = createApp({ rpc: {
    '/api/session/list': () => ({ items: [...SESSIONS, ...(created ? [created] : [])] }),
    '/api/session/create': () => { created = { sessionId: 's9', updatedAt: 999, blank: false, projections: { values: { title: 'ZZ New' } } }; return { sessionId: 's9' } },
    '/api/commands/execute': () => ({ commandId: 'cmd-1', result: { kind: 'success' } }),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length >= 3)
  const groupOf = (title) => {
    const row = [...app.document.querySelectorAll('.srow')].find((r) => r.textContent.includes(title))
    if (!row) throw new Error('groupOf: no list row matches ' + title)
    const g = row.closest('.ws-group')
    return g ? g.querySelector('.ws-head').textContent.trim() : '(ungrouped)'
  }
  const back = async () => { app.window.history.replaceState(null, '', '#/'); app.window.dispatchEvent(new app.window.Event('hashchange')); await sleep(80) }
  const stale = { type: 'upsert', workspace: { workspaceId: 'w1', title: 'W One', path: '/w1', sessionIds: ['s1', 's2', 's3', 's5'] } }
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New session')).click()
  await waitFor(() => app.document.querySelector('.sheet .cs-ws'))
  app.document.querySelectorAll('.sheet .cs-ws')[0].click()
  await waitFor(() => !app.document.querySelector('.cs-create').disabled)
  app.document.querySelector('.cs-create').click()
  await waitFor(() => app.document.location.hash === '#/s/s9')
  // 服务端工作区投影尚未包含新会话：任何工作区帧都会重建 memberOf
  app.ws.emit('ws', stale)
  await back()
  assert.equal(groupOf('ZZ New'), '›W One⋯', 'the local grouping survives a stale workspace frame')
  // 投影接手后再回退，以服务端为准：登记已随接手移除
  app.ws.emit('ws', { type: 'upsert', workspace: { ...stale.workspace, sessionIds: ['s1', 's2', 's3', 's5', 's9'] } })
  app.ws.emit('ws', stale)
  await sleep(750)
  assert.match(groupOf('ZZ New'), /Ungrouped/, 'once the projection listed it, a later frame without it is the server speaking')
})

test('cancelling a pending-path create cleans up the orphan without an archive toast', async (t) => {
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': () => DIR_LIST,
    '/api/workspace/create': () => ({ workspace: { workspaceId: 'w9', path: '/home/ubuntu' } }),
    '/api/session/create': () => ({ sessionId: 's9' }),
    '/api/workspace/archiveSession': () => ({ archivedSessionIds: ['s9'] }),
  } })
  t.after(() => app.dom.window.close())
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/commands/execute')) await gate
    return real(url, init)
  }
  await openFolderPicker(app)
  ;[...app.document.querySelectorAll('.sheet .cs-create')].find((b) => b.textContent.includes('Create workspace and session')).click()
  await waitFor(() => app.document.querySelector('.cs-create').disabled)
  await sleep(60)
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/workspace/archiveSession')))
  const toasts = watchToasts(app)
  release()
  await sleep(80)
  assert.deepEqual(toasts, [], 'orphan cleanup is not a decision the user made: no "Archived" toast')
  assert.equal(app.document.querySelector('.sheet'), null)
})

test('a removed frame clears the draft of that session', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app, 's2')
  emitSnapshot(app, [], 's2')
  await waitFor(() => app.document.querySelector('.c-input'))
  const input = app.document.querySelector('.c-input')
  input.value = 'draft text'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(30)
  // 对照：没被删的会话草稿留着
  await openChat(app, 's1')
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  app.document.querySelector('.c-input').value = 'kept'
  app.document.querySelector('.c-input').dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(30)
  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('ev', { type: 'emit', event: 'api-session/removed', args: ['s2'] })
  await sleep(750)
  await openChat(app, 's2')
  emitSnapshot(app, [], 's2')
  await waitFor(() => app.document.querySelector('.c-input'))
  assert.equal(app.document.querySelector('.c-input').value, '', 'the removed session keeps no draft')
  await openChat(app, 's1')
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  assert.equal(app.document.querySelector('.c-input').value, 'kept', 'other drafts are untouched')
})

test('a removed frame for the open session returns to the list and says so', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  const toasts = watchToasts(app)
  app.ws.emit('ev', { type: 'emit', event: 'api-session/removed', args: ['s1'] })
  await waitFor(() => app.document.location.hash === '#/')
  await waitFor(() => app.document.querySelector('.srow'))
  assert.equal(toasts.includes('Session was deleted'), true)
  assert.equal(app.document.querySelector('.chat'), null)
  assert.deepEqual(toasts, ['Session was deleted'])
  // 其它会话被删：留在会话页，不提示
  await openChat(app, 's2')
  emitSnapshot(app, [], 's2')
  await waitFor(() => app.document.querySelector('.c-input'))
  app.ws.emit('ev', { type: 'emit', event: 'api-session/removed', args: ['s3'] })
  await sleep(60)
  assert.equal(app.document.location.hash, '#/s/s2')
  assert.deepEqual(toasts, ['Session was deleted'])
})

// ── 二轮 review 区 1（#37）：断线重连、回包超时窗口、畸形帧、错误路径 ──────────
// 重连链路此前在 jsdom 下零覆盖：FakeWebSocket 只能 emit，退避与红灯判定又读真实
// 时钟。现在 ws.close() / error() 走断线，opts.reconnectMs 把退避（800ms 起）与
// 红灯定时器缩短，opts.mockNow + app.tick() 推进 Date.now（红灯判定读它）。

test('a dropped mux socket reconnects with backoff and reopens every stream', async (t) => {
  const timerLog = []
  const app = createApp({ reconnectMs: 15, timerLog })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const sockets = () => app.window.WebSocket.instances
  const conn = () => app.document.querySelector('.conn')
  assert.equal(sockets().length, 1)
  assert.equal(conn().hidden, true, 'connected shows no indicator')
  assert.equal(conn().textContent, '')
  await openChat(app)
  const old = sockets()[0]
  const sentBefore = old.sent.length
  old.close()
  assert.match(conn().className, /\bwait\b/)
  assert.equal(conn().hidden, false, 'a dropped connection shows the text pill')
  assert.equal(conn().textContent, 'Reconnecting')
  await waitFor(() => sockets().length === 2)
  const fresh = sockets()[1]
  assert.equal(fresh.sent.length, 0, 'nothing is sent before onopen')
  fresh.open()
  assert.equal(conn().hidden, true, 'the pill clears once connected again')
  assert.deepEqual(fresh.sent.filter((f) => f.type === 'open').map((f) => f.endpoint).sort(), ['$events', 'session/follow', 'sessionStatus/follow', 'workspace/follow'])
  assert.equal(old.sent.length, sentBefore, 'the superseded socket sends nothing')
  // 快照重基线落在新 socket 上
  fresh.emit('sf-s1', { type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await sleep(30)
  assert.ok(app.document.querySelector('.chat'))
  // 连接保持健康（按测试缩时的健康时长）后清零退避计数：再断一次首次退避回到
  // 800（连续短命失败才递增，见下一条用例）。红灯 10 秒与目录 60 秒的定时器不在其列。
  fresh.close()
  await waitFor(() => sockets().length === 3)
  const backoffs = timerLog.filter((ms) => ms === 800 || ms === 1280)
  assert.deepEqual(backoffs, [800, 800])
})

test('coming back online reconnects at once and resets the backoff', async (t) => {
  const timerLog = []
  const app = createApp({ reconnectMs: 15, timerLog })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const sockets = () => app.window.WebSocket.instances
  const conn = () => app.document.querySelector('.conn')
  sockets()[0].close()
  await waitFor(() => sockets().length === 2)
  sockets()[1].close() // 第一次重连失败：退避计数与失败次数都往上走
  const n = sockets().length
  app.window.dispatchEvent(new app.window.Event('online'))
  assert.equal(sockets().length, n + 1, 'online reconnects immediately, not after the backoff')
  await sleep(40)
  assert.equal(sockets().length, n + 1, 'the scheduled retry is cancelled, no extra socket')
  const fresh = sockets()[n]
  fresh.open()
  assert.equal(conn().hidden, true, 'online reconnect hides the pill once connected')
  // 800 → 1280 是连续失败的递增；online 清零后首次退避回到 800
  fresh.close()
  await waitFor(() => sockets().length === n + 2)
  const backoffs = timerLog.filter((ms) => ms === 800 || ms === 1280 || ms === 2048)
  assert.deepEqual(backoffs, [800, 1280, 800])
})

test('frames and late events from a superseded socket are ignored', async (t) => {
  const app = createApp({ reconnectMs: 15 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const sockets = () => app.window.WebSocket.instances
  const heads = () => app.document.querySelectorAll('.ws-head').length
  assert.equal(heads(), 3, 'two workspaces plus the Ungrouped bucket')
  const old = sockets()[0]
  old.close()
  await waitFor(() => sockets().length === 2)
  const fresh = sockets()[1]
  fresh.open()
  const sentBefore = fresh.sent.length
  const oldSent = old.sent.length
  // 旧 socket 迟到的 open：不重开流、不碰连接灯
  old.open()
  assert.equal(fresh.sent.length, sentBefore)
  assert.equal(old.sent.length, oldSent)
  // 旧 socket 上的帧：不渲染
  old.emit('ws', { type: 'baseline', value: { items: [], archivedSessionIds: [] } })
  await sleep(40)
  assert.equal(heads(), 3)
  // 同一帧走新 socket：生效（只剩 W One 与未分组桶）
  fresh.emit('ws', { type: 'baseline', value: { items: [WORKSPACES[0]], archivedSessionIds: [] } })
  await sleep(40)
  assert.equal(heads(), 2)
})

test('two failed reconnects ten seconds after the drop turn the light red', async (t) => {
  const app = createApp({ reconnectMs: 15, mockNow: true })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const sockets = () => app.window.WebSocket.instances
  const conn = () => app.document.querySelector('.conn')
  sockets()[0].close()
  await waitFor(() => sockets().length === 2)
  sockets()[1].close() // 第二次失败：次数够了，但断开还不满 10 秒
  await sleep(40)
  assert.match(conn().className, /\bwait\b/, 'still connecting inside the ten-second window')
  assert.equal(conn().textContent, 'Reconnecting')
  app.tick(10001)
  sockets()[2].close()
  await waitFor(() => /\bbad\b/.test(conn().className))
  assert.equal(conn().textContent, 'Disconnected')
})

test('a reply whose body never finishes is cut off at the timeout and said once', async (t) => {
  const app = createApp({ longTimerMs: 20 })
  t.after(() => app.dom.window.close())
  const real = app.window.fetch.bind(app.window)
  let bodyStarted = 0
  app.window.fetch = async (url, init) => {
    if (!String(url).endsWith('/api/workspaceFiles/list')) return real(url, init)
    // 响应头立刻到，body 一直不结束，直到被中止
    return {
      ok: true, status: 200, headers: { get: () => null },
      json: () => new Promise((_, reject) => { bodyStarted++; init.signal.addEventListener('abort', () => reject(new app.window.DOMException('aborted', 'AbortError'))) }),
    }
  }
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  const toasts = watchToasts(app)
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  assert.match(app.document.querySelector('.sheet').textContent, /Loading|加载中/, 'the file panel shows a loading state first')
  await waitFor(() => bodyStarted === 1)
  await sleep(80)
  assert.deepEqual(toasts, ['Request timed out, please retry'], 'the body-stage abort carries the timeout marker: one toast, no second one from the catch')
  // 文件列表现在先开 loading 面板；失败保留错误与重试，而不是静默关掉。
  const sheet = app.document.querySelector('.sheet')
  assert.ok(sheet, 'the loading sheet stays for the failure')
  assert.match(sheet.textContent, /Download failed|下载失败/)
  assert.ok(sheet.querySelector('.model-err-retry'), 'the failure offers retry')
})

test('malformed workspace and snapshot frames are ignored instead of throwing', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const errors = []
  app.window.addEventListener('error', (e) => errors.push(e.message))
  const groupOf = (title) => {
    const row = [...app.document.querySelectorAll('.srow')].find((r) => r.textContent.includes(title))
    const g = row && row.closest('.ws-group')
    return g ? g.querySelector('.ws-head').textContent.trim() : '(none)'
  }
  const send = (value) => app.ws.emit('ws', value)
  send({ type: 'order' })
  send({ type: 'order', workspaceIds: 'w1' })
  // 缺 workspaceId 但带着别人的会话：推入即幽灵组，重建归属时会把 s1 的映射覆盖成 undefined
  send({ type: 'upsert', workspace: { title: 'no id', sessionIds: ['s1'] } })
  send({ type: 'upsert' })
  await sleep(750)
  assert.deepEqual(errors, [])
  assert.equal(app.document.querySelectorAll('.ws-head').length, 3, 'no ghost group for a workspace without an id')
  assert.match(groupOf('Alpha'), /W One/, 's1 keeps its grouping')
  await openChat(app)
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: false }, cursor: 5, hasMore: false, projections: { values: {} }, records: 'oops' })
  await sleep(40)
  assert.deepEqual(errors, [])
  assert.equal(app.document.querySelectorAll('.msg').length, 0)
  // records 非数组按空处理后 chat.events 仍是数组：后续实时事件要能落进去并渲染
  app.ws.emit('sf-s1', { type: 'event', event: { seq: 6, type: 'assistant/message', time: 1, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'after the malformed snapshot' }] } } } })
  await waitFor(() => app.document.querySelectorAll('.msg').length === 1)
  assert.deepEqual(errors, [])
})

test('a null baseline keeps the known workspaces while an empty one clears them', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const heads = () => app.document.querySelectorAll('.ws-head').length
  const titles = () => [...app.document.querySelectorAll('.srow')].map((r) => r.textContent)
  assert.equal(heads(), 3)
  app.ws.emit('ws', { type: 'baseline', value: null })
  await sleep(40)
  assert.equal(heads(), 3, 'a missing baseline is a contract breach, not "no workspaces"')
  assert.equal(titles().filter((x) => x.includes('Archived')).length, 0, 'the archive set was kept too')
  app.ws.emit('ws', { type: 'baseline', value: { items: [], archivedSessionIds: [] } })
  await sleep(40)
  assert.equal(heads(), 1, 'an empty baseline is a legitimate state and applies: only the Ungrouped bucket is left')
  assert.equal(titles().filter((x) => x.includes('Archived')).length, 1)
})

test('an error frame on workspace/follow warns once and reopens the stream once', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const warns = []
  const realWarn = app.window.console.warn
  app.window.console.warn = (...a) => { warns.push(a.map((x) => (x && typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ')) }
  t.after(() => { app.window.console.warn = realWarn })
  const raw = (frame) => app.ws.onmessage({ data: JSON.stringify(frame) })
  const opens = () => app.ws.sent.filter((f) => f.type === 'open' && f.endpoint === 'workspace/follow').length
  const n = opens()
  raw({ type: 'error', streamId: 'ws', error: { code: 'workspace/denied', message: 'denied' } })
  assert.equal(opens(), n + 1, 'workspace/follow is reopened once')
  raw({ type: 'error', streamId: 'ws', error: { message: 'denied again' } })
  assert.equal(opens(), n + 1, 'a second failure does not loop')
  assert.equal(warns.filter((w) => w.includes('ws')).length, 1, 'warned once per stream')
  raw({ type: 'error', streamId: 'ev', error: { message: 'denied' } })
  assert.equal(opens(), n + 1, '$events is not reopened')
  assert.equal(warns.length, 2)
  assert.match(warns[0], /workspace\/denied/)
})

test('a failed session list shows the error state and the header refresh recovers', async (t) => {
  let fail = true
  const app = createApp({ rpc: { '/api/session/list': () => (fail ? { __error: 'boom' } : { items: SESSIONS }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.err'))
  assert.match(app.document.querySelector('.err').textContent, /Load failed/)
  assert.equal(app.document.querySelectorAll('.srow').length, 0)
  fail = false
  app.document.querySelector('.hd button[aria-label="Refresh"]').click()
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  assert.equal(app.document.querySelector('.err'), null)
})

test('a failed rename keeps the form and re-enables save', async (t) => {
  const app = createApp({ rpc: { '/api/workspace/rename': () => ({ __error: 'workspace/not-found' }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const toasts = watchToasts(app)
  app.document.querySelectorAll('.ws-menu')[0].click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Rename workspace')).click()
  await waitFor(() => app.document.querySelector('.sheet input'))
  const input = app.document.querySelector('.sheet input')
  assert.equal(input.getAttribute('aria-label'), 'Rename workspace')
  input.value = 'Renamed'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  const save = [...app.document.querySelectorAll('.sheet-actions button')].find((b) => !b.textContent.includes('Cancel'))
  save.click()
  await waitFor(() => toasts.length === 1)
  assert.deepEqual(toasts, ['Rename failed'])
  assert.equal(save.disabled, false, 'save is re-enabled for another try')
  assert.ok(app.document.querySelector('.sheet input'), 'the rename form stays')
  assert.equal(app.document.querySelectorAll('.ws-head')[0].textContent.includes('Renamed'), false)
})

test('a failed workspace delete is announced and the group stays', async (t) => {
  const app = createApp({ rpc: { '/api/workspace/delete': () => ({ __error: 'boom' }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const toasts = watchToasts(app)
  app.document.querySelectorAll('.ws-menu')[0].click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Delete workspace')).click()
  await waitFor(() => app.document.querySelector('.cs-confirm'))
  app.document.querySelector('.cs-confirm .btn-primary').click()
  await waitFor(() => toasts.length === 1)
  assert.deepEqual(toasts, ['Delete failed'])
  assert.equal(app.document.querySelectorAll('.ws-head').length, 3, 'the group is still there')
  assert.equal(app.document.querySelector('.cs-confirm'), null)
})

test('a failed new folder is announced and the create button re-enabled', async (t) => {
  const app = createApp({ rpc: {
    '/api/directoryPicker/list': () => DIR_LIST,
    '/api/directoryPicker/createDirectory': () => ({ __error: 'EEXIST' }),
  } })
  t.after(() => app.dom.window.close())
  await openNewSheet(app)
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New workspace')).click()
  await waitFor(() => app.document.querySelector('.sheet .dir-row'))
  const toasts = watchToasts(app)
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('New folder')).click()
  await waitFor(() => app.document.querySelector('.dir-newform input'))
  const input = app.document.querySelector('.dir-newform input')
  input.value = 'sub'
  const mk = app.document.querySelector('.dir-mk')
  mk.click()
  await waitFor(() => toasts.length === 1)
  assert.deepEqual(toasts, ['Failed to load folder'])
  assert.equal(mk.disabled, false)
  assert.ok(app.document.querySelector('.dir-newform'), 'the inline form stays for another try')
})

test('a failed upload is announced and the pending chip cleared', async (t) => {
  const app = createApp({ rpc: { '/api/fileUploads/upload': () => ({ __error: 'too large' }) } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)
  const toasts = watchToasts(app)
  const realCreate = app.document.createElement.bind(app.document)
  let picker = null
  app.document.createElement = (tag, ...rest) => {
    const n = realCreate(tag, ...rest)
    if (tag === 'input') { picker = n; n.click = () => {} }
    return n
  }
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Add attachment')).click()
  await waitFor(() => picker)
  app.document.createElement = realCreate
  Object.defineProperty(picker, 'files', { value: [new app.window.File(['hello'], 'a.txt')] })
  picker.dispatchEvent(new app.window.Event('change'))
  await waitFor(() => toasts.length === 1)
  assert.deepEqual(toasts, ['Upload failed'])
  assert.equal(app.document.querySelector('.c-chip'), null, 'no attachment chip is left behind')
  assert.equal(app.document.querySelector('.c-chip-uploading, .c-chip.pending'), null)
})

test('a failed approval answer stays pending and is announced', async (t) => {
  const app = createApp({ rpc: { '/api/$events/result': () => ({ __error: 'gone' }) } })
  t.after(() => app.dom.window.close())
  await openChatWithCard(app)
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(120)
  const toasts = watchToasts(app)
  app.window.__dshwm.dispatch(
    'approval/request',
    { toolName: 'terminal_send', reason: 'run the probe', callId: 'c1' },
    { clientId: 'client-1', eventId: 'ap1', agentId: 's1' },
  )
  await waitFor(() => app.document.querySelector('.sheet'))
  await sleep(80)
  app.document.querySelector('.sheet-actions .btn-primary').click()
  await waitFor(() => toasts.length === 1)
  assert.deepEqual(toasts, ['Submit failed, please retry'])
  // 条目留在待处理表：顶栏计数还在，点开能重答。
  assert.equal(app.document.querySelector('.hd .pending').hidden, false)
  assert.deepEqual(app.errors.filter((e) => !String(e).startsWith('[answer]')), [])
})

// ── 二轮 review 区 3（#39）：迟到回包的面板身份、下载视图守卫、长按节点存活 ──────

test('a rename reply does not close a sheet the user opened meanwhile', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/workspace/rename')) await gate
    return real(url, init)
  }
  const openRename = async () => {
    app.document.querySelectorAll('.ws-menu')[0].click()
    await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
    ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Rename workspace')).click()
    await waitFor(() => app.document.querySelector('.sheet input'))
    return app.document.querySelector('.sheet input')
  }
  // 第一段：回包前用户已 Esc 关掉面板、打开了设置面板
  const input = await openRename()
  input.value = 'Renamed W One'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  ;[...app.document.querySelectorAll('.sheet-actions button')].find((b) => !b.textContent.includes('Cancel')).click()
  await sleep(40)
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))
  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  release()
  await sleep(60)
  assert.ok(app.document.querySelector('.sheet .sheet-item.danger'), 'the settings sheet the user opened stays open')
  // 第二段：回包前打开了另一个面板（会话操作）
  release = null
  const gate2 = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/workspace/rename')) await gate2
    return real(url, init)
  }
  const input2 = await openRename()
  input2.value = 'Renamed again'
  input2.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  ;[...app.document.querySelectorAll('.sheet-actions button')].find((b) => !b.textContent.includes('Cancel')).click()
  await sleep(40)
  // 另一个面板用新建会话面板（长按路径在 jsdom 下不稳，设置面板第一段已用）
  app.document.querySelector('.hd button[aria-label="New session"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  release()
  await sleep(60)
  assert.ok([...app.document.querySelectorAll('.sheet .sheet-item')].some((b) => b.textContent.includes('New workspace')), 'the new-session sheet opened meanwhile stays open')
})

test('a download reply after leaving the session does not pop the file panel on the list', async (t) => {
  const app = createApp({ rpc: { '/api/workspaceFiles/list': () => ({ entries: [{ type: 'file', name: 'a.txt' }] }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  // 闸门挡住 workspaceFiles/list：点了 Download 后回包被扣住
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/workspaceFiles/list')) await gate
    return real(url, init)
  }
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await sleep(40)
  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelector('.srow'))
  release()
  await sleep(80)
  assert.equal(app.document.querySelector('.sheet'), null, 'no download panel pops on the list after the user left')
  // 对照：留在会话页时面板正常弹出（闸门移除后重开一次）
  app.window.fetch = real
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => [...app.document.querySelectorAll('.sheet .sheet-item')].some((b) => b.textContent.includes('a.txt')))
})

test('a long press on a row re-rendered mid-hold does not open the session sheet', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const row = [...app.document.querySelectorAll('.srow')].find((n) => n.textContent.includes('Alpha'))
  const touch = new app.window.Event('touchstart', { bubbles: true })
  Object.defineProperty(touch, 'touches', { value: [{ clientX: 10, clientY: 10 }] })
  row.dispatchEvent(touch)
  // 计时未到先重渲染：搜索输入即时重建行，旧节点已摘出文档
  await sleep(120)
  const search = app.document.querySelector('.search-input')
  search.value = 'alph'
  search.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(560)
  assert.equal(app.document.querySelector('.sheet-title'), null, 'the detached node no longer opens the sheet')
  assert.equal(app.errors.length, 0)
  // 对照：新行上的长按照常工作
  const fresh = [...app.document.querySelectorAll('.srow')].find((n) => n.textContent.includes('Alpha'))
  const touch2 = new app.window.Event('touchstart', { bubbles: true })
  Object.defineProperty(touch2, 'touches', { value: [{ clientX: 10, clientY: 10 }] })
  fresh.dispatchEvent(touch2)
  await sleep(560)
  assert.equal(app.document.querySelector('.sheet-title').textContent, 'Session actions')
})

test('a late effort reply does not close a sheet the user opened meanwhile', async (t) => {
  const app = createApp({ rpc: {
    'session/modelCatalog': () => ({ groups: [{ id: 'prov1', models: [{
      id: 'm1', name: 'Model One', model: 'm1',
      reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    }] }] }),
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'prov1', model: 'm1', reasoningEffort: 'low' } } } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.hd .hd-model') && app.document.querySelector('.hd .hd-model').textContent === 'm1')
  const real = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/session/selectModel')) await gate
    return real(url, init)
  }
  app.document.querySelector('.hd .hd-model').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  app.document.querySelector('.sheet .sheet-item').click() // 当前模型 → 等级页
  await waitFor(() => app.document.querySelectorAll('.effort-chip').length === 2)
  ;[...app.document.querySelectorAll('.effort-chip')].find((c) => c.textContent === 'High').click()
  await sleep(40)
  // 回包前 Esc 关掉模型面板（等级页先回列表、再按一次关面板）、打开设置面板：
  // rename 与 effort 同一身份守卫（#39-1）
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await waitFor(() => !app.document.querySelector('.sheet'))
  app.document.querySelector('.hd button[aria-label="More"]').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  release()
  await sleep(60)
  assert.ok([...app.document.querySelectorAll('.sheet .sheet-item')].some((b) => b.textContent.includes('Archive this session')), 'the session sheet opened meanwhile stays open')
  assert.equal(app.document.querySelectorAll('.effort-chip').length, 0, 'no effort chips flashed back in')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[selectModel effort]')), [])
})


// ── 二轮 review 区 6（#40）：vendor 14.3.3 升级后的载荷矩阵固化与渲染耗时护栏 ────

test('the payload matrix renders inert: no script, no on*, whitelisted hrefs, external links carry target/rel', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const J = 'java' + 'script'
  const S = '<' + 'scr' + 'ipt'
  const payloads = [
    'raw html with handler: <a href="https://ok.example" onclick="window.__x=1">c</a>',
    'autolink <' + J + ':alert(1)>',
    'angle link [x](<' + J + ':alert(1)>)',
    'vbscript [x](vbscript:msgbox(1))',
    'upper [x](' + J.toUpperCase() + ':alert(1))',
    'img data ![x](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)',
    'img js ![x](' + J + ':alert(1))',
    // validateLink 放行 mailto:，非 http(s) 图片靠 image 渲染规则返回空串拦下
    'img mailto ![m](mailto:x@y.example)',
    'proto relative [x](//evil.example/x)',
    'no slash [x](https:evil.example)',
    'entity [x](&#106;avascript:alert(1))',
    'tab [x](java\tscript:alert(1))',
    'newline [x](java\nscript:alert(1))',
    'linkify www.evil.example/x',
    'img alt inject ![<img src=x onerror=window.__x=2>](https://ok.example/a.png)',
    'code fence\n~~~js\n</code></pre>' + S + '>window.__x=3</scr' + 'ipt>\n~~~',
    'inline ' + String.fromCharCode(96) + '<img src=x onerror=window.__x=4>' + String.fromCharCode(96),
    'table\n| a | b |\n|---|---|\n| ' + S + '>window.__x=5</scr' + 'ipt> | [j](' + J + ':1) |',
    'ref link [x][r]\n\n[r]: ' + J + ':alert(1)',
    'html entity href [x](https://ok.example/?q=' + S + '>alert(1)</scr' + 'ipt>)',
    // #48-4：矩阵此前没有图片载荷，「remote images degrade」那条断言一直空转
    'remote image ![r](https://evil.example/x.png) and local ![l](/static/x.png)',
  ]
  emitSnapshot(app, payloads.map((text, i) => ({ event: {
    seq: i + 1, type: 'assistant/message', time: Date.now(),
    data: { turn: i + 1, step: 1, message: { content: [{ type: 'text', text }] } },
  } })))
  await waitFor(() => app.document.querySelectorAll('.msg.assistant .md').length === payloads.length)
  const mds = [...app.document.querySelectorAll('.msg.assistant .md')]
  for (const box of mds) {
    assert.equal(box.querySelectorAll('script').length, 0, 'no script elements')
    const onAttrs = [...box.querySelectorAll('*')].filter((n) => [...n.attributes].some((a) => /^on/i.test(a.name)))
    assert.deepEqual(onAttrs.map((n) => n.tagName), [], 'no on* attributes')
    for (const a of box.querySelectorAll('a')) {
      const href = a.getAttribute('href') || ''
      assert.match(href, /^(https?:|mailto:)/, 'href whitelisted, got: ' + href)
      if (/^https?:/i.test(href)) {
        assert.equal(a.getAttribute('target'), '_blank', 'external link opens a new tab: ' + href)
        assert.match(a.getAttribute('rel') || '', /noopener/, 'external link blocks opener')
      }
    }
  }
  // #48-4（可选）：内层 a/img 循环在矩阵改空或渲染路径变化时会空转——计数钉住
  // 两条实际行为：链接至少出现过；remote 图降级成链接（validateLink 只放行
  // http(s)/mailto，真 <img> 在产品里不会渲染——内层 img 循环是死守卫，行为
  // 在这里钉死）。
  assert.ok(mds.some((b) => b.querySelector('a')), 'at least one link renders across the payloads')
  assert.ok(mds.some((b) => b.querySelector('a[href="https://evil.example/x.png"]')), 'remote image degrades to a plain link')
  assert.ok(!mds.some((b) => b.querySelector('img')), 'no raw img renders: non-http(s) images are dropped')
  assert.equal(app.window.__x, undefined, 'no handler ever ran')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[md]')), [])
})

test('a 20k-star pathological input renders far under the 500ms budget', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 护栏依赖 vendor markdown-it 就位：缺席时这条就测的是降级路径，没有意义。
  assert.equal(typeof app.window.markdownit, 'function', 'vendor markdown-it must be present')
  const md = app.window.markdownit({ html: false, linkify: true, breaks: false })
  md.validateLink = (url) => /^(https?:|mailto:)/i.test(String(url || ''))
  const t0 = performance.now()
  md.render('*'.repeat(20000) + 'https://a.example/x')
  const cost = performance.now() - t0
  assert.ok(cost < 500, '20k-star render took ' + cost.toFixed(0) + 'ms — watch CVE-2026-111758-class quadratic complexity')
})


test('the vendored markdown-it stays at the audited 14.3.3 build (sha256 pin)', () => {
  // 渲染耗时护栏区分不了相邻版本（两版同量级），vendor 文件本身要钉住：
  // 哈希变化时重新核对 upstream CHANGELOG 与安全公告，再更新这里的期望值。
  const sha = createHash('sha256')
    .update(fs.readFileSync(new URL('../mobile/vendor/markdown-it.min.js', import.meta.url)))
    .digest('hex')
  assert.equal(
    sha,
    '494ba53db1aac9f676317dda7062bd9545b5f0bbe3f12b0ab1ab4f813825cfb0',
    'vendor markdown-it.min.js changed — re-check upstream changelog and advisories, then update this pin',
  )
})


test('markdown links render underlined in both themes (#41-1)', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [{ event: { seq: 1, type: 'assistant/message', time: Date.now(), data: {
    turn: 1, step: 1, message: { content: [{ type: 'text', text: 'see [ok](https://example.com)' }] } } } }])
  await waitFor(() => app.document.querySelector('.msg.assistant .md a'))
  const a = app.document.querySelector('.msg.assistant .md a')
  const style = [...app.document.querySelectorAll('style')].map((s) => s.textContent).join('\n')
  assert.match(style, /\.md a \{[^}]*text-decoration: underline/, 'app.css keeps the underline (#41-1)')
  assert.doesNotMatch(style, /prefers-color-scheme: dark[\s\S]{0,400}?\.md a \{[^}]*text-decoration:\s*none/, 'dark must not remove it')
  const cs = app.window.getComputedStyle(a)
  if (cs && cs.textDecorationLine) assert.equal(cs.textDecorationLine, 'underline', 'computed underline (jsdom)')
})

test('landmarks: banner, search, one main per view, chat log, composer region (#41-3/4)', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const mains = () => [...app.document.querySelectorAll('[role]')]
    .filter((n) => n.getAttribute('role').split(' ').includes('main'))
  // 列表页：banner + search + .list 当 main
  assert.equal(app.document.querySelector('.hd').getAttribute('role'), 'banner')
  assert.equal(app.document.querySelector('.search-row').getAttribute('role'), 'search')
  assert.equal(app.document.querySelector('.list').getAttribute('role'), 'main')
  assert.equal(mains().length, 1, 'list view has exactly one main')
  // 会话页：.chat 兼 main 与 log，composer 是 region
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.chat'))
  const box = app.document.querySelector('.chat')
  assert.match(box.getAttribute('role'), /\bmain\b/, 'chat view keeps a main')
  const log = app.document.querySelector('.chat-log')
  assert.equal(log && log.getAttribute('role'), 'log', 'chat carries the log semantics (#41-4)')
  assert.equal(log && log.getAttribute('aria-live'), 'off', 'slices do not announce (#41-4)')
  assert.ok(box.contains(log), 'the log lives inside the main landmark')
  assert.equal(mains().length, 1, 'chat view has exactly one main')
  const composer = app.document.querySelector('.composer')
  assert.equal(composer.getAttribute('role'), 'region')
  assert.equal(composer.getAttribute('aria-label') !== '', true, 'composer is labelled')
  // 回列表：main 仍在且不残留会话页的 log
  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelector('.list'))
  assert.equal(app.document.querySelector('.list').getAttribute('role'), 'main')
})

test('list rows keep a single-line flex layout with a pre-whitespace separator', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const row = app.document.querySelector('.srow')
  const body = row.querySelector('.body')
  const sep = row.querySelector('.t-sep')
  // 分隔是 white-space:pre 的空格 span：flex 容器不渲染纯空白文本节点，
  // 空格必须自己占一个 item 才保得住可见宽度；textContent 关系不变。
  assert.ok(sep, 'the space separator is a .t-sep element')
  assert.equal(sep.textContent, ' ')
  assert.equal(body.textContent, row.getAttribute('aria-label'))
  // 样式表锚点（真实渲染的单行断言在 browser-smoke）：flex+baseline 单行
  // 容器，.t 吃满剩余宽度（不再有 70% 上限魔数），.m 装不下先收缩。
  assert.match(cssSource, /\.srow \.body \{[^}]*display: flex[^}]*align-items: baseline/, '.body is a baseline flex row')
  assert.match(cssSource, /\.srow \.t \{[^}]*flex: 1[^}]*min-width: 0/, '.t fills the rest with ellipsis')
  assert.match(cssSource, /\.srow \.m \{[^}]*flex: 0 1 auto[^}]*min-width: 0[^}]*text-overflow: ellipsis/, '.m shrinks with ellipsis')
  assert.doesNotMatch(cssSource, /\.srow \.t \{[^}]*max-width/, 'no magic max-width on .t')
  assert.match(cssSource, /\.srow \.t-sep \{[^}]*white-space: pre/, 'separator keeps its one-space width')
})







test('a running session with assistant output in the snapshot shows no thinking placeholder', async (t) => {
  const T0 = 1700000000000
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 复核发现：重放清零 sawAssistantThisTurn 且 stepBubble 跳过置位，running
  // 会话重进时快照里已有的助手输出仍补了「思考中」占位——重放结束后应从
  // 尾部事件推导「当前回合已有助手输出」。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: true }, cursor: 2, hasMore: false,
    projections: { values: {} },
    records: [
      { event: { seq: 1, type: 'user/message', time: T0, data: { content: 'q', source: { kind: 'user' } } } },
      { event: { seq: 2, type: 'assistant/message', time: T0, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'a1' }] } } } },
    ],
  })
  await waitFor(() => app.document.querySelectorAll('.msg').length === 2)
  assert.equal(app.document.querySelector('.thinking'), null, 'assistant output after the last user turn suppresses the placeholder')
  assert.deepEqual(app.errors, [])
})

test('a fetched page that starts with an assistant message still drops the empty note', async (t) => {
  const T0 = 1700000000000
  const injected = (seq) => ({ event: { seq, type: 'user/message', time: T0, data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: 'ctx ' + seq }] } } })
  const pageRecords = [
    { event: { seq: 3, type: 'assistant/message', time: T0, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'a1' }] } } } },
    { event: { seq: 4, type: 'assistant/message', time: T0, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'a2' }] } } } },
  ]
  const app = createApp({ rpc: { '/api/session/events': () => ({ records: pageRecords, hasMore: false }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: 2, hasMore: true,
    projections: { values: {} },
    records: [injected(1), injected(2)],
  })
  await waitFor(() => app.document.querySelector('.older'))
  assert.ok(app.document.querySelector('.empty-note'), 'the empty note is on screen before paging')
  app.document.querySelector('.older').click()
  await waitFor(() => app.document.querySelectorAll('.msg').length === 2)
  // 复核发现：空态行只在 user/message 分支摘除，页首是 assistant 时空态行留在消息下面
  assert.equal(app.document.querySelector('.empty-note'), null, 'the empty note drops even when the page starts with an assistant message')
  const msgs = [...app.document.querySelectorAll('.msg')]
  assert.ok(msgs[0].textContent.includes('a1') && msgs[1].textContent.includes('a2'), 'the page keeps its order')
  assert.deepEqual(app.errors, [])
})

test('a single step longer than twice the fold window folds in whole', async (t) => {
  const T0 = 1700000000000
  const CHUNKS = 1000
  const records = [{ event: { seq: 1, type: 'user/message', time: T0, data: { content: 'q', source: { kind: 'user' } } } }]
  for (let i = 0; i < CHUNKS; i++) records.push({ event: { seq: 2 + i, type: 'assistant/chunk', time: T0, data: { turn: 1, step: 1, chunk: { index: i, type: 'text-delta', text: 'x'.repeat(100) } } } })
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 固定布局桩装在原型上（快照处理前就位；.chat 元素要等 snapshot 回调才挂载）：
  // .chat 的 scrollHeight 恒 10000 > clientHeight，fillViewport 的 while 不满足、
  // 不补积压——断言的是「首屏整段折入」。上限若回归（截断在分片中间），首屏
  // 只剩尾部分片，这里挂红；实例桩在 jsdom 里拿不到未挂载的元素，测不到首屏。
  const proto = app.dom.window.HTMLDivElement.prototype
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get: function () { return this.classList && this.classList.contains('chat') ? 10000 : 0 },
  })
  t.after(() => { delete proto.scrollHeight })
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: false }, cursor: records.length, hasMore: false,
    projections: { values: {} },
    records,
  })
  // 复核发现：窗口起点回退曾设 FOLD_WINDOW 上限，超窗 step 从中间截断只显示
  // 尾部——回退到 step 首条后整段折入，全文一次渲染。
  await waitFor(() => {
    const body = app.document.querySelector('.msg.assistant .md')
    return body && body.textContent.length >= CHUNKS * 100
  })
  const body = app.document.querySelector('.msg.assistant .md')
  // markdown-it 输出尾部带换行，允许 ±2 的渲染差异；丢分片会是数量级缺失
  assert.ok(Math.abs(body.textContent.length - CHUNKS * 100) <= 2, 'no chunks are lost mid-step: ' + body.textContent.length)
  // 首屏 user 消息在窗口外（窗口起点回退到 step 首条 seq 2），固定桩不补积压：
  // 这里钉住的就是「首屏」形态——assistant 一条整段折入，上限回归时会截断挂红
  assert.equal(app.document.querySelectorAll('.msg').length, 1, 'the whole step renders as one message on first paint')
  assert.deepEqual(app.errors, [])
})

test('running sessions suppress the placeholder for packed chunkrow history too', async (t) => {
  const T0 = 1700000000000
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 二审发现：打包历史输出 chunkrow 同样走 stepBubble，推导漏了它会在
  // running 重进时误补「思考中」占位。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: true }, cursor: 2, hasMore: false,
    projections: { values: {} },
    records: [
      { event: { seq: 1, type: 'user/message', time: T0, data: { content: 'q', source: { kind: 'user' } } } },
      // 载荷按 app.js 文件头登记的文档形状：{turn, step, index, dt, texts}
      { event: { seq: 2, type: 'chunkrow/text-chunks', time: T0, data: { turn: 1, step: 1, index: 0, dt: 0, texts: ['packed history output'] } } },
    ],
  })
  await waitFor(() => app.document.querySelectorAll('.msg').length === 2)
  // 渲染断言钉住打包分片的拼接路径（texts 整段丢掉时这里挂红，不能只靠推导断言）
  await waitFor(() => (app.document.querySelector('.msg.assistant .md') || {}).textContent)
  const packedText = app.document.querySelector('.msg.assistant .md').textContent
  assert.ok(packedText.includes('packed history output'), 'packed chunkrow text renders: ' + packedText)
  assert.equal(app.document.querySelector('.thinking'), null, 'packed chunkrow output suppresses the placeholder')
  assert.deepEqual(app.errors, [])
})

test('injected context before the turn boundary does not break the tail scan', async (t) => {
  const T0 = 1700000000000
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  // 二审发现：注入上下文 user/message（kind=plugin）不是回合边界——
  // assistant 输出夹在注入上下文之后同样要压住占位；只有真人消息停扫。
  app.ws.emit('sf-s1', {
    type: 'snapshot', header: { running: true }, cursor: 3, hasMore: false,
    projections: { values: {} },
    records: [
      { event: { seq: 1, type: 'user/message', time: T0, data: { content: 'q', source: { kind: 'user' } } } },
      { event: { seq: 2, type: 'assistant/message', time: T0, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'a1' }] } } } },
      { event: { seq: 3, type: 'user/message', time: T0, data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: 'ctx injected after the answer' }] } } },
    ],
  })
  await waitFor(() => app.document.querySelectorAll('.msg').length === 2)
  assert.equal(app.document.querySelector('.thinking'), null, 'injected context after assistant output does not reset the flag')
  assert.deepEqual(app.errors, [])
})

// 0.2.2 起 session/follow 快照头是 SessionHeader（version/id/createdAt/cwd/
// isSeeded/agentPreset），不含 running/status；运行态要从 session/state 补。
const REAL_SNAPSHOT_HEADER = (id) => ({ version: 4, id, createdAt: 1700000000000, cwd: '/w1', isSeeded: false, agentPreset: 'standard' })
const sendLabel = (app) => app.document.querySelector('.c-send').getAttribute('aria-label')

test('a snapshot header without running adopts the host running state from session/state', async (t) => {
  const app = createApp({ rpc: { '/api/session/state': () => ({ running: true }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app, 's2')
  app.ws.emit('sf-s2', {
    type: 'snapshot', header: REAL_SNAPSHOT_HEADER('s2'), cursor: 10, hasMore: false,
    projections: { values: {} }, records: [],
  })
  await waitFor(() => sendLabel(app) === 'Stop')
  assert.ok(app.document.querySelector('.thinking'), 'a running session with no assistant output shows the thinking placeholder')
  const probe = app.calls.find((c) => c.path.endsWith('/api/session/state'))
  assert.ok(probe, 'session/state is queried after the snapshot')
  assert.equal(probe.body.method, 'session/state')
  assert.equal(probe.body.payload.args.request.sessionId, 's2')
  assert.deepEqual(app.errors, [])
})

test('a reconnect snapshot corrects a stale running state when the host reports idle', async (t) => {
  const app = createApp({ rpc: { '/api/session/state': () => ({ running: false }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app, 's2')
  const snapshot = { type: 'snapshot', header: REAL_SNAPSHOT_HEADER('s2'), cursor: 10, hasMore: false, projections: { values: {} }, records: [] }
  app.ws.emit('sf-s2', snapshot)
  await waitFor(() => sendLabel(app) === 'Send')
  app.window.__dshwm.dispatch('session/event', { sessionId: 's2', event: { seq: 11, type: 'turn/start', time: 1, data: {} } })
  await waitFor(() => sendLabel(app) === 'Stop')
  app.ws.emit('sf-s2', snapshot)
  await waitFor(() => sendLabel(app) === 'Send')
  assert.equal(app.document.querySelector('.thinking'), null, 'the idle state drops the thinking placeholder')
  assert.deepEqual(app.errors, [])
})

test('a late session/state reply cannot override a newer turn/end', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app, 's2')
  const baseFetch = app.window.fetch
  let release = null
  app.window.fetch = (url, init) => {
    if (String(url).endsWith('/api/session/state')) {
      return new Promise((resolve) => {
        release = () => resolve({
          ok: true, status: 200, headers: { get: () => null },
          json: async () => ({ result: { ok: true, value: { running: true } } }),
        })
      })
    }
    return baseFetch(url, init)
  }
  app.ws.emit('sf-s2', { type: 'snapshot', header: REAL_SNAPSHOT_HEADER('s2'), cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await waitFor(() => release !== null)
  assert.equal(sendLabel(app), 'Send', 'the snapshot starts idle while the state reply is pending')
  app.window.__dshwm.dispatch('session/event', { sessionId: 's2', event: { seq: 11, type: 'turn/start', time: 1, data: {} } })
  await waitFor(() => sendLabel(app) === 'Stop')
  app.window.__dshwm.dispatch('session/event', { sessionId: 's2', event: { seq: 12, type: 'turn/end', time: 2, data: {} } })
  await waitFor(() => sendLabel(app) === 'Send')
  release()
  await sleep(40)
  assert.equal(sendLabel(app), 'Send', 'the stale running:true reply is ignored')
  assert.equal(app.document.querySelector('.thinking'), null)
  assert.deepEqual(app.errors, [])
})

test('api-session/status drives the open chat composer and ignores other sessions', async (t) => {
  const app = createApp({ rpc: { '/api/session/state': () => ({ running: false }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app, 's2')
  app.ws.emit('sf-s2', { type: 'snapshot', header: REAL_SNAPSHOT_HEADER('s2'), cursor: 10, hasMore: false, projections: { values: {} }, records: [] })
  await waitFor(() => sendLabel(app) === 'Send')
  app.ws.emit('ev', { type: 'emit', event: 'api-session/status', args: ['s2', true] })
  await waitFor(() => sendLabel(app) === 'Stop')
  assert.ok(app.document.querySelector('.thinking'))
  app.ws.emit('ev', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  await sleep(30)
  assert.equal(sendLabel(app), 'Stop', 'another session status leaves the open chat alone')
  app.ws.emit('ev', { type: 'emit', event: 'api-session/status', args: ['s2', false] })
  await waitFor(() => sendLabel(app) === 'Send')
  assert.equal(app.document.querySelector('.thinking'), null)
  assert.deepEqual(app.errors, [])
})

test('picking Full access runs the acknowledge gate and only applies the preset after Enable', async (t) => {
  const app = createApp({ rpc: { '/api/directoryPicker/list': () => DIR_LIST } })
  t.after(() => app.dom.window.close())
  await openFolderPicker(app)
  const fullAccess = () => [...app.document.querySelectorAll('.sheet .cs-perm')].find((b) => b.textContent.includes('Full access'))
  fullAccess().click()
  // #48-1：整函数此前无用例——确认框结构、Enable 的勾选门、取消不落定、启用才落定
  await waitFor(() => app.document.querySelector('.cs-confirm-title'))
  assert.match(app.document.querySelector('.cs-confirm-title').textContent, /完全权限|Full access/)
  const cancel = [...app.document.querySelectorAll('.cs-confirm .btn-ghost')][0]
  const enable = [...app.document.querySelectorAll('.cs-confirm .btn-primary')][0]
  assert.equal(enable.disabled, true, 'Enable waits for the acknowledge checkbox')
  app.document.querySelector('.cs-ack-box').click()
  assert.equal(enable.disabled, false, 'checking the acknowledge box unlocks Enable')
  cancel.click()
  await waitFor(() => !app.document.querySelector('.cs-confirm-title'))
  assert.ok(!app.document.querySelector('.sheet .cs-perm.active').textContent.includes('Full access'), 'Cancel leaves the preset alone')
  fullAccess().click()
  await waitFor(() => app.document.querySelector('.cs-confirm-title'))
  app.document.querySelector('.cs-ack-box').click()
  ;[...app.document.querySelectorAll('.cs-confirm .btn-primary')][0].click()
  await waitFor(() => !app.document.querySelector('.cs-confirm-title'))
  assert.ok(app.document.querySelector('.sheet .cs-perm.active').textContent.includes('Full access'), 'Enable applies the preset')
  assert.deepEqual(app.errors, [])
})

test('the modal focus trap wraps Tab at both ends and parks focus when nothing is focusable', async (t) => {
  const app = createApp({ rpc: { '/api/directoryPicker/list': () => DIR_LIST } })
  t.after(() => app.dom.window.close())
  await openFolderPicker(app)
  ;[...app.document.querySelectorAll('.sheet .cs-perm')].find((b) => b.textContent.includes('Full access')).click()
  await waitFor(() => app.document.querySelector('.cs-confirm-title'))
  // 确认壳有 checkbox + 取消 + 启用，可聚焦 ≥2 才测得了回绕——模型面板只有
  // close 一个按钮，first===last，两端回绕断言会空转（#50-1 初审发现）。
  for (const b of app.document.querySelectorAll('.cs-confirm button, .cs-confirm input')) {
    Object.defineProperty(b, 'offsetWidth', { configurable: true, get: () => 10 })
  }
  const focusables = () => [...app.document.querySelectorAll('.cs-confirm button, .cs-confirm input')].filter((b) => b.tabIndex >= 0 && !b.disabled)
  assert.ok(focusables().length >= 2, 'the shell has at least two focusables for wrap testing')
  const first = focusables()[0]
  const last = focusables()[focusables().length - 1]
  // 两端回绕：最后一个上 Tab 回第一个，第一个上 Shift+Tab 去最后一个
  last.focus()
  last.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
  assert.equal(app.document.activeElement, first, 'Tab on the last focusable wraps to the first')
  first.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
  assert.equal(app.document.activeElement, last, 'Shift+Tab on the first wraps to the last')
  // 焦点在壳外：Tab 也进壳（!inside 回绕）
  app.document.body.focus()
  app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
  assert.equal(app.document.activeElement, first, 'Tab from outside the shell lands on the first focusable')
  // 无可聚焦：全部禁掉 → preventDefault + 焦点停到壳盒（tabindex=-1）
  for (const b of focusables()) b.tabIndex = -1
  const box = app.document.querySelector('.cs-confirm')
  const ev = new app.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
  app.document.dispatchEvent(ev)
  assert.equal(ev.defaultPrevented, true, 'Tab is consumed when nothing is focusable')
  assert.equal(app.document.activeElement, box, 'focus parks on the dialog box itself')
  assert.deepEqual(app.errors, [])
})

test('a successful download lands the bytes as a file link and revokes the object url later', async (t) => {
  const app = createApp({ rpc: {
    'workspaceFiles/list': () => ({ entries: [{ name: 'a.txt', type: 'file' }] }),
    'workspaceFiles/readBytes': () => ({ data: btoa('hello file') }),
  } })
  t.after(() => app.dom.window.close())
  // #48-1：成功落盘路径——base64 解码 → Blob → objectURL → a[download] 点击后移除 → 1500ms 后 revoke
  let url = ''
  app.window.URL.createObjectURL = (blob) => { url = 'blob:fake/' + blob.size; return url }
  app.window.URL.revokeObjectURL = (u) => { app.window.__revoked = u }
  app.window.HTMLAnchorElement.prototype.click = function () { app.window.__downloaded = { name: this.download, href: this.href } }
  await openChat(app)
  emitSnapshot(app, msgRecords(1, 2), 's1', 2)
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('a.txt')).click()
  await waitFor(() => app.window.__downloaded)
  assert.equal(app.window.__downloaded.name, 'a.txt', 'the helper link carries the file name')
  assert.equal(app.window.__downloaded.href, url, 'the link points at the object url')
  assert.equal(url, 'blob:fake/10', 'hello file decodes to 10 bytes')
  assert.equal(app.document.querySelector('a[download]'), null, 'the helper link is removed right after the click')
  await waitFor(() => app.window.__revoked === url)
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[download]')), [])
})

test('a finalized step folds in its reasoning and re-titles the live thinking summary', async (t) => {
  const T0 = 1700000000000
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: true }, cursor: 1, hasMore: false, projections: { values: {} },
    records: [{ event: { seq: 1, type: 'user/message', time: T0, data: { content: 'q', source: { kind: 'user' } } } }] })
  // #48-1：流式 reasoning 先建 live 折叠（「思考中…」），定稿带 reasoning 时改标题并写定正文
  app.window.__dshwm.dispatch('session/event', { sessionId: 's1', event: { seq: 2, type: 'assistant/chunk', time: T0,
    data: { turn: 1, step: 1, chunk: { index: 0, type: 'reasoning-delta', text: '边想边做' } } } } )
  await waitFor(() => app.document.querySelector('.msg.assistant .reasoning'))
  assert.equal(app.document.querySelector('.msg.assistant .reasoning summary').textContent, 'Thinking…', 'live reasoning uses the live title')
  app.window.__dshwm.dispatch('session/event', { sessionId: 's1', event: { seq: 3, type: 'assistant/message', time: T0,
    data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '完整的思考' }, { type: 'text', text: '最终回答' }] } } } } )
  await waitFor(() => app.document.querySelector('.msg.assistant:not(.live) .reasoning'))
  const det = app.document.querySelector('.msg.assistant .reasoning')
  assert.equal(det.querySelector('summary').textContent, 'Thinking', 'the finalized summary leaves the live title')
  assert.equal(det.querySelector('.reasoning-body').textContent, '完整的思考')
  assert.ok(app.document.querySelector('.msg.assistant .md').textContent.includes('最终回答'))
  // 定稿直接带 reasoning、没有 live 阶段：折叠块此处首建
  app.window.__dshwm.dispatch('session/event', { sessionId: 's1', event: { seq: 5, type: 'assistant/message', time: T0,
    data: { turn: 2, step: 1, message: { content: [{ type: 'reasoning', text: '一步到位的思考' }, { type: 'text', text: '直接定稿' }] } } } } )
  await waitFor(() => app.document.querySelectorAll('.msg.assistant .reasoning').length === 2)
  const second = [...app.document.querySelectorAll('.msg.assistant')].pop()
  assert.equal(second.querySelector('.reasoning-body').textContent, '一步到位的思考', 'a step finalized without a live phase folds reasoning in on first use')
  assert.deepEqual(app.errors, [])
})

test('without the markdown renderer live chunks paint as raw text and reasoning still folds', async (t) => {
  const T0 = 1700000000000
  const app = createApp({ noMarkdown: true })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  app.ws.emit('sf-s1', { type: 'snapshot', header: { running: true }, cursor: 1, hasMore: false, projections: { values: {} },
    records: [{ event: { seq: 1, type: 'user/message', time: T0, data: { content: 'q', source: { kind: 'user' } } } }] })
  // #48-1：渲染器缺席时的 raw 回退——正文按纯文本上屏并挂 raw 类
  app.window.__dshwm.dispatch('session/event', { sessionId: 's1', event: { seq: 2, type: 'assistant/chunk', time: T0,
    data: { turn: 1, step: 1, chunk: { index: 0, type: 'text-delta', text: '**raw** 未渲染' } } } } )
  await waitFor(() => app.document.querySelector('.msg.assistant .md') && app.document.querySelector('.msg.assistant .md').classList.contains('raw'))
  const body = app.document.querySelector('.msg.assistant .md')
  assert.equal(body.textContent, '**raw** 未渲染', 'no renderer: the text lands verbatim')
  assert.equal(body.querySelector('strong'), null, 'nothing is parsed')
  // live 态的 reasoning 折叠也在这一步首建
  app.window.__dshwm.dispatch('session/event', { sessionId: 's1', event: { seq: 3, type: 'assistant/chunk', time: T0,
    data: { turn: 1, step: 1, chunk: { index: 0, type: 'reasoning-delta', text: '裸渲染下的思考' } } } } )
  await waitFor(() => app.document.querySelector('.msg.assistant .reasoning'))
  assert.equal(app.document.querySelector('.msg.assistant .reasoning-body').textContent, '裸渲染下的思考')
  assert.equal(app.document.querySelector('.msg.assistant .reasoning summary').textContent, 'Thinking…')
  assert.deepEqual(app.errors, [])
})

test('returning from a deep link with no history falls back to the list after the timeout', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // #48-1：history.back() 不产生 hashchange（无历史可退）→ 250ms 后 replaceState 回列表
  app.window.history.replaceState(null, '', '#/s/s1')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  emitSnapshot(app, msgRecords(1, 2), 's1', 2)
  await waitFor(() => app.document.querySelector('.c-input'))
  app.document.querySelector('.hd .back').click()
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3, 15000)
  assert.ok(app.window.location.hash === '#/' || app.window.location.hash === '', 'the fallback lands on the list route')
  assert.equal(app.document.querySelector('.hd .back'), null, 'the chat header is gone')
  assert.deepEqual(app.errors, [])
})


/** Upload one small file through the real attach sheet; waits for a settled chip. */
async function uploadSmokeFile(app, name) {
  const realCreate = app.document.createElement.bind(app.document)
  let picker = null
  try {
    app.document.createElement = (tag, ...rest) => {
      const node = realCreate(tag, ...rest)
      if (tag === 'input') { picker = node; node.click = () => {} }
      return node
    }
    app.document.querySelector('.c-attach').click()
    await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
    ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Add attachment')).click()
    await waitFor(() => picker)
  } finally {
    app.document.createElement = realCreate
  }
  Object.defineProperty(picker, 'files', { value: [new app.window.File(['hello'], name)] })
  picker.dispatchEvent(new app.window.Event('change'))
  await waitFor(() => !app.document.querySelector('.c-chip-uploading') && app.document.querySelector('.c-chip .c-chip-x'))
}

test('a direct chat hash adopts the snapshot projection title', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // No list row for this id: mirrors a cold #/s/... entry, where state.byId and
  // state.titles have not been populated by session/list.
  app.window.history.replaceState(null, '', '#/s/deep-1')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.ws.sent.some((frame) => frame.streamId === 'sf-deep-1'))
  app.ws.emit('sf-deep-1', {
    type: 'snapshot',
    header: { running: false },
    cursor: 1,
    hasMore: false,
    projections: { values: { title: 'Deep Title' } },
    records: [],
  })
  await waitFor(() => app.document.querySelector('.hd h1').textContent === 'Deep Title')
  assert.equal(app.document.querySelector('.hd h1').textContent, 'Deep Title')
  assert.deepEqual(app.errors, [])
})

test('sending an attachment clears its chip and repaints the send button', async (t) => {
  const app = createApp({ rpc: {
    '/api/fileUploads/upload': () => ({ receiptId: 'r1' }),
    '/api/session/prompt': () => ({}),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  await uploadSmokeFile(app, 'attach-send.txt')
  const send = app.document.querySelector('.c-send')
  assert.equal(send.disabled, false, 'an attachment enables send')
  send.click()
  await waitFor(() => app.calls.some((call) => call.path.endsWith('/api/session/prompt')))
  await waitFor(() => !app.document.querySelector('.c-chip') && send.disabled === true)
  assert.equal(app.document.querySelector('.c-chip'), null)
  assert.equal(send.disabled, true, 'empty composer is disabled after the receipt')
  assert.deepEqual(app.errors, [])
})

test('an attachment added while the prompt is in flight is not discarded', async (t) => {
  const app = createApp({ rpc: {
    '/api/fileUploads/upload': (body) => ({ receiptId: body && body.payload && body.payload.args && body.payload.args.request.name || 'r' }),
    '/api/session/prompt': () => ({}),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  await uploadSmokeFile(app, 'first.txt')
  const realFetch = app.window.fetch.bind(app.window)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/session/prompt')) {
      // Call the real fetch first so the request is recorded, then hold its
      // response until the test has added the second attachment.
      const response = realFetch(url, init)
      await gate
      return response
    }
    return realFetch(url, init)
  }
  app.document.querySelector('.c-send').click()
  await waitFor(() => app.calls.some((call) => call.path.endsWith('/api/session/prompt')))
  await uploadSmokeFile(app, 'second.txt')
  release()
  await waitFor(() => app.document.querySelector('.c-chip') && app.document.querySelector('.c-chip').textContent.includes('second.txt'))
  assert.equal(app.document.querySelector('.c-chip').textContent.includes('first.txt'), false, 'sent chip is removed')
  assert.equal(app.document.querySelector('.c-chip').textContent.includes('second.txt'), true, 'in-flight addition survives')
  assert.deepEqual(app.errors, [])
})

test('a file-only user message renders as an attachment row', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [{
    event: {
      seq: 1,
      type: 'user/message',
      time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'file', receiptId: 'r1' }] },
    },
  }])
  await waitFor(() => app.document.querySelectorAll('.msg.user').length === 1)
  assert.equal(app.document.querySelector('.msg.user').textContent.includes('Attachments'), true)
  assert.equal(app.document.querySelector('.empty-note'), null)
  assert.deepEqual(app.errors, [])
})

test('pending list shows every unanswered request', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  for (const [id, agentId] of [['e1', 's1'], ['e2', 's2']]) {
    app.window.__dshwm.dispatch(
      'approval/request',
      { toolName: 'terminal_send', reason: id },
      { clientId: 'client-1', eventId: id, agentId },
    )
  }
  await waitFor(() => app.document.querySelector('.hd .pending').textContent.includes('2'))
  app.document.querySelector('.hd .pending').click()
  await waitFor(() => app.document.querySelectorAll('.sheet .sheet-item').length === 2)
  assert.equal(app.document.querySelectorAll('.sheet .sheet-item').length, 2)
  assert.deepEqual(app.errors, [])
})

test('removing a settled attachment disables send again', async (t) => {
  const app = createApp({ rpc: { '/api/fileUploads/upload': () => ({ receiptId: 'r1' }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  await uploadSmokeFile(app, 'remove.txt')
  app.document.querySelector('.c-chip-x').click()
  await waitFor(() => !app.document.querySelector('.c-chip'))
  assert.equal(app.document.querySelector('.c-send').disabled, true)
  assert.deepEqual(app.errors, [])
})

test('a multipart workspace download reads the attachment part', async (t) => {
  const app = createApp({ rpc: { 'workspaceFiles/list': () => ({ entries: [{ name: 'b.txt', type: 'file' }] }) } })
  t.after(() => app.dom.window.close())
  let downloaded = null
  let url = ''
  app.window.URL.createObjectURL = (blob) => { url = 'blob:multipart/' + blob.size; return url }
  app.window.URL.revokeObjectURL = () => {}
  app.window.HTMLAnchorElement.prototype.click = function () { downloaded = this.download }
  await openChat(app)
  emitSnapshot(app, msgRecords(1, 2), 's1', 2)
  await waitFor(() => app.document.querySelector('.c-attach'))
  const realFetch = app.window.fetch.bind(app.window)
  app.window.fetch = async (path, init) => {
    if (String(path).endsWith('/api/workspaceFiles/readBytes')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (key) => key.toLowerCase() === 'content-type' ? 'multipart/form-data; boundary=x' : null },
        formData: async () => new Map([
          ['metadata', JSON.stringify({ result: { ok: true, value: {} }, attachments: [{ part: 'file' }] })],
          ['file', { arrayBuffer: async () => new Uint8Array([104, 105]).buffer }],
        ]),
      }
    }
    return realFetch(path, init)
  }
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('b.txt')).click()
  await waitFor(() => downloaded === 'b.txt')
  assert.equal(downloaded, 'b.txt')
  assert.equal(url, 'blob:multipart/2')
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[download]')), [])
})


test('malformed workspace arrays do not erase the visible list', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const heads = () => app.document.querySelectorAll('.ws-head').length
  const groupOf = (title) => {
    const row = [...app.document.querySelectorAll('.srow')].find((r) => r.textContent.includes(title))
    const group = row && row.closest('.ws-group')
    return group ? group.querySelector('.ws-head').textContent.trim() : '(none)'
  }
  app.ws.emit('ws', { type: 'baseline', value: { items: 'oops', archivedSessionIds: ARCHIVED } })
  await sleep(80)
  assert.equal(heads(), 3, 'bad items do not clear the workspace list')
  assert.equal(app.document.querySelectorAll('.srow').length, 3)
  app.ws.emit('ws', { type: 'baseline', value: { items: WORKSPACES, archivedSessionIds: 'oops' } })
  await sleep(80)
  assert.equal([...app.document.querySelectorAll('.srow')].some((r) => r.textContent.includes('Archived')), false, 'bad archivedSessionIds keeps the archive set')
  app.ws.emit('ws', { type: 'upsert', workspace: { workspaceId: 'w1', title: 'W One', path: '/w1', sessionIds: 'oops' } })
  await sleep(700)
  assert.match(groupOf('Alpha'), /W One/, 'bad sessionIds keep the old workspace membership')
  app.ws.emit('ws', { type: 'archived', archivedSessionIds: 'oops' })
  await sleep(80)
  assert.equal([...app.document.querySelectorAll('.srow')].some((r) => r.textContent.includes('Archived')), false, 'bad archive set does not unhide archived sessions')
  assert.deepEqual(app.errors, [])
})

test('a workspace remove frame without a workspace id leaves the list intact', async (t) => {
  const app = createApp({ storage: { 'dsh-web-mobile-pmsfh:collapsed': JSON.stringify(['w1', 'ungrouped']) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  const groupOf = (title) => {
    const row = [...app.document.querySelectorAll('.srow')].find((r) => r.textContent.includes(title))
    const group = row && row.closest('.ws-group')
    return group ? group.querySelector('.ws-head').textContent.trim() : '(none)'
  }
  const heads = () => app.document.querySelectorAll('.ws-head').length
  assert.equal(heads(), 3)
  // 等启动时的去抖刷新落完，之后再出现 session/list 只能是坏帧触发的。
  await sleep(700)
  const listCalls = () => app.calls.filter((c) => c.path.endsWith('/api/session/list')).length
  const before = listCalls()
  app.ws.emit('ws', { type: 'remove' })
  app.ws.emit('ws', { type: 'remove', workspaceId: '' })
  app.ws.emit('ws', { type: 'remove', workspaceId: 42 })
  await sleep(80)
  assert.deepEqual(JSON.parse(app.window.localStorage.getItem('dsh-web-mobile-pmsfh:collapsed')), ['w1', 'ungrouped'], 'bad remove frames do not prune collapsed workspace keys')
  await sleep(650)
  assert.equal(listCalls(), before, 'bad remove frames are ignored without a list refresh')
  assert.equal(heads(), 3, 'bad remove frames do not clear the workspace list')
  assert.match(groupOf('Alpha'), /W One/, 'the session keeps its workspace group')
  assert.deepEqual(app.errors, [])
})

test('a malformed session list response shows the error state instead of emptying the list', async (t) => {
  const app = createApp({ rpc: { '/api/session/list': () => ({ items: 'oops' }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.err'))
  assert.equal(app.document.querySelector('.err').textContent.includes('Load failed'), true)
  assert.equal(app.document.querySelectorAll('.srow').length, 0)
  assert.deepEqual(app.errors.filter((e) => !String(e).includes('[list]')), [])
})

test('removed sessions and workspaces prune local preferences', async (t) => {
  const app = createApp({ storage: {
    'dsh-web-mobile-pmsfh:pinned': JSON.stringify(['s1', 's2']),
    'dsh-web-mobile-pmsfh:collapsed': JSON.stringify(['w1', 'ungrouped']),
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.window.__dshwm.dispatch('api-session/removed', ['s1'])
  await waitFor(() => {
    const raw = app.window.localStorage.getItem('dsh-web-mobile-pmsfh:pinned')
    return raw === JSON.stringify(['s2'])
  })
  app.ws.emit('ws', { type: 'remove', workspaceId: 'w1' })
  await waitFor(() => {
    const raw = app.window.localStorage.getItem('dsh-web-mobile-pmsfh:collapsed')
    return raw === JSON.stringify(['ungrouped'])
  })
  assert.deepEqual(app.errors, [])
})

test('a session without updatedAt renders no time meta and no NaN', async (t) => {
  const sessions = [{ sessionId: 'no-time', blank: false, projections: { values: { title: 'No Time' } } }]
  const app = createApp({ sessions })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 1)
  const row = app.document.querySelector('.srow')
  assert.equal(row.querySelector('.m'), null)
  assert.equal(row.getAttribute('aria-label'), 'No Time')
  assert.equal(row.textContent.includes('NaN'), false)
  assert.deepEqual(app.errors, [])
})

test('an explicit saved language seeds the host first-frame cookie', async (t) => {
  const app = createApp({ storage: { 'dsh-web-mobile-pmsfh:lang': 'en' } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.hd h1'))
  assert.match(app.document.cookie, /(?:^|;\s*)dsh-web-mobile-pmsfh-lang=en(?:;|$)/)
  assert.deepEqual(app.errors, [])
})


test('the jump button re-anchors above a tall composer', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  const composer = app.document.querySelector('.composer')
  const jump = app.document.querySelector('.jump-wrap')
  composer.getBoundingClientRect = () => ({ top: 400, bottom: 600, left: 0, right: 320, width: 320, height: 200 })
  app.window.dispatchEvent(new app.window.Event('resize'))
  await sleep(20)
  const expected = app.document.documentElement.clientHeight - 400 + 8
  assert.equal(jump.style.bottom, expected + 'px')
  assert.notEqual(jump.style.bottom, '102px')
})

test('open sheets re-anchor to the visual viewport', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  Object.defineProperty(app.window, 'visualViewport', {
    configurable: true,
    value: { height: 400, offsetTop: 20, addEventListener() {}, removeEventListener() {} },
  })
  app.document.querySelector('.hd button[aria-label="Settings"]').click()
  await waitFor(() => app.document.querySelector('.sheet'))
  const mask = app.document.querySelector('.mask')
  const sheet = app.document.querySelector('.sheet')
  assert.equal(mask.style.top, '20px')
  assert.equal(mask.style.height, '400px')
  assert.equal(mask.style.bottom, 'auto')
  assert.equal(sheet.style.maxHeight, '288px')
})

test('composer and pending controls expose accessible labels', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  assert.equal(app.document.querySelector('.c-input').getAttribute('aria-label'), 'Message the agent')
  app.window.__dshwm.dispatch('approval/request', { toolName: 'terminal_send', reason: 'label test' }, { clientId: 'c', eventId: 'label-1', agentId: 's1' })
  await waitFor(() => app.document.querySelector('.hd .pending'))
  assert.equal(app.document.querySelector('.hd .pending').textContent, 'Pending 1')
  assert.equal(app.document.querySelector('.hd .pending').getAttribute('aria-label'), 'Pending 1')
})

// ── 斜杠指令补全与命令路由（issue #53） ──────────────────────────────
const CMDS = [
  { definitionId: '@deepseek-ai/dsh-command-compact', name: 'compact', description: 'Compact older conversation history' },
  { definitionId: '@deepseek-ai/dsh-command-goal', name: 'goal', description: 'WRONG DESC (i18n must win)' },
  { name: 'plan', description: 'Enter or leave plan mode', input: { hint: 'on|off', attachments: true } },
]
const cmdsApp = (extra = {}) => createApp(Object.assign({
  rpc: {
    '/api/commands/list': () => CMDS,
    '/api/commands/execute': () => ({ commandId: 'cmd-1', result: { kind: 'success', text: 'compact done' } }),
  },
}, extra))

test('slash popup opens on a leading slash and filters by prefix', async (t) => {
  const app = cmdsApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const input = app.document.querySelector('.c-input')
  assert.equal(app.document.querySelector('.slash-pop').style.display, 'none')
  input.value = '/'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(60)
  assert.equal(app.document.querySelectorAll('.slash-item').length, 3, 'every command is listed for a bare slash')
  assert.equal(app.document.querySelector('.slash-pop').getAttribute('role'), 'listbox')
  assert.ok(app.document.querySelector('.slash-pop').getAttribute('aria-label'), 'the listbox has an accessible name')
  assert.equal(app.document.querySelector('.slash-item').getAttribute('role'), 'option')
  assert.equal(app.document.querySelector('.c-input').getAttribute('aria-activedescendant'), 'slash-item-0')
  // 内建六条走 i18n 官方文案，不显示清单里的英文原文。
  const descs = [...app.document.querySelectorAll('.slash-desc')].map((n) => n.textContent)
  assert.ok(!descs.some((d) => d.includes('WRONG')), 'builtin descriptions come from i18n')
  assert.ok(descs.includes('Set or view the goal for a long-running task'))
  input.value = '/pl'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(60)
  assert.equal(app.document.querySelectorAll('.slash-item').length, 1)
  assert.equal(app.document.querySelector('.slash-name').textContent, '/plan')
  assert.equal(app.document.querySelector('.slash-hint').textContent, 'on|off', 'the input hint is shown')
  // 选中回填：命令名加空格，弹层关闭。
  app.document.querySelector('.slash-item').click()
  await sleep(60)
  assert.equal(input.value, '/plan ')
  assert.equal(app.document.querySelector('.slash-pop').style.display, 'none')
  // 带后续内容的行不再触发（用户已在写参数）。
  input.value = '/plan on'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(60)
  assert.equal(app.document.querySelector('.slash-pop').style.display, 'none')
})

test('enter picks the highlighted item instead of sending while the popup is open', async (t) => {
  const app = cmdsApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const input = app.document.querySelector('.c-input')
  input.value = '/'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(60)
  input.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await sleep(30)
  assert.equal(app.document.querySelectorAll('.slash-item.is-active').length, 1)
  assert.equal(app.document.querySelector('.slash-item.is-active .slash-name').textContent, '/goal')
  input.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await sleep(60)
  assert.equal(input.value, '/goal ', 'enter picks the highlighted command')
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/session/prompt')).length, 0, 'nothing is sent')
  // IME 组合期间的回车不选中（与发送守卫同一条规则）。
  input.value = '/'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(60)
  input.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
  await sleep(60)
  assert.equal(app.document.querySelector('.slash-pop').style.display, 'block', 'the popup survives an IME enter')
  input.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(60)
  assert.equal(app.document.querySelector('.slash-pop').style.display, 'none', 'escape closes the popup')
})

test('a leading command routes to commands/execute instead of session/prompt', async (t) => {
  const app = cmdsApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const toasts = watchToasts(app)
  const input = app.document.querySelector('.c-input')
  input.value = '/compact'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await sleep(300)
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/execute')))
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/session/prompt')).length, 0, 'the slash line never reaches the model as plain text')
  const call = app.calls.find((c) => c.path.endsWith('/api/commands/execute'))
  assert.equal(call.body.payload.args.line, '/compact')
  assert.equal(call.body.payload.args.agentId, 's1')
  await waitFor(() => toasts.includes('compact done'))
  assert.equal(input.value, '', 'the sent line leaves the composer')
})

test('an unknown slash line falls back to a normal prompt send', async (t) => {
  const app = cmdsApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const input = app.document.querySelector('.c-input')
  input.value = '/nonsense'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/prompt')))
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/commands/execute')).length, 0)
})

test('a command without declared attachments refuses to send with attachments', async (t) => {
  const app = createApp({
    rpc: {
      '/api/commands/list': () => CMDS,
      '/api/fileUploads/upload': () => ({ receiptId: 'rc1' }),
    },
  })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const toasts = watchToasts(app)
  const realCreate = app.document.createElement.bind(app.document)
  let picker = null
  app.document.createElement = (tag, ...rest) => {
    const n = realCreate(tag, ...rest)
    if (tag === 'input') { picker = n; n.click = () => {} }
    return n
  }
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Add attac')).click()
  await waitFor(() => picker)
  app.document.createElement = realCreate
  Object.defineProperty(picker, 'files', { value: [new app.window.File(['hello'], 'a.txt')] })
  picker.dispatchEvent(new app.window.Event('change'))
  await waitFor(() => app.document.querySelector('.c-chip-x'))
  const input = app.document.querySelector('.c-input')
  input.value = '/compact'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await sleep(120)
  await sleep(120)
  assert.equal(app.calls.filter((c) => c.path.endsWith('/api/commands/execute')).length, 0, 'the command is not dispatched')
  assert.ok(toasts.some((x) => x.includes('附件') || x.includes('attachments')), 'the refusal is announced')
  assert.equal(input.value, '/compact', 'the line stays in the composer for a retry')
})

test('a failed commands/list degrades silently: no popup and slash lines send as text', async (t) => {
  const app = createApp({ rpc: { '/api/commands/list': () => ({ __error: 'boom' }) } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const toasts = watchToasts(app)
  const input = app.document.querySelector('.c-input')
  input.value = '/'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(80)
  assert.equal(app.document.querySelector('.slash-pop').style.display, 'none', 'no popup without a catalog')
  input.value = '/compact'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/prompt')))
  assert.deepEqual(toasts, [], 'the catalog failure stays silent')
})

test('a scoped command sharing a builtin name keeps its own description', async (t) => {
  const app = createApp({
    rpc: {
      '/api/commands/list': () => [
        { definitionId: '@deepseek-ai/dsh-command-goal', name: 'goal', description: 'builtin' },
        { name: 'goal', description: 'SCOPED DESC' },
      ],
    },
  })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const input = app.document.querySelector('.c-input')
  input.value = '/'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  await sleep(80)
  const descs = [...app.document.querySelectorAll('.slash-desc')].map((n) => n.textContent)
  // 内建按 definitionId 套 i18n 文案；同名 scoped 命令显示自己的描述。
  assert.ok(descs.includes('Set or view the goal for a long-running task'), 'the builtin keeps the i18n text')
  assert.ok(descs.includes('SCOPED DESC'), 'the scoped command keeps its own description')
  assert.ok(!descs.some((d) => d === 'builtin'), 'the builtin raw description never leaks')
})

test('a command declaring attachments carries the receipts and error results toast as errors', async (t) => {
  const app = createApp({
    rpc: {
      '/api/commands/list': () => CMDS,
      '/api/fileUploads/upload': () => ({ receiptId: 'rc1' }),
      '/api/commands/execute': (body) => {
        if (body && body.payload && body.payload.args && body.payload.args.line.indexOf('/plan') === 0) {
          return { commandId: 'cmd-2', result: { kind: 'error', text: 'plan rejected' } }
        }
        return { commandId: 'cmd-1', result: { kind: 'success', text: 'ok' } }
      },
    },
  })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const toasts = watchToasts(app)
  const realCreate = app.document.createElement.bind(app.document)
  let picker = null
  app.document.createElement = (tag, ...rest) => {
    const n = realCreate(tag, ...rest)
    if (tag === 'input') { picker = n; n.click = () => {} }
    return n
  }
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Add attac')).click()
  await waitFor(() => picker)
  app.document.createElement = realCreate
  Object.defineProperty(picker, 'files', { value: [new app.window.File(['hello'], 'a.txt')] })
  picker.dispatchEvent(new app.window.Event('change'))
  await waitFor(() => app.document.querySelector('.c-chip-x'))
  const input = app.document.querySelector('.c-input')
  input.value = '/plan on'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/execute')))
  const call = app.calls.find((c) => c.path.endsWith('/api/commands/execute'))
  assert.deepEqual(call.body.payload.args.submittedAttachments, [{ type: 'file', receiptId: 'rc1' }], 'the declared-attachments command carries the receipt')
  await waitFor(() => toasts.includes('plan rejected'))
  await sleep(40)
  assert.ok(app.document.querySelector('.mtoast').classList.contains('mtoast-error'), 'an error result toasts with the error style')
  assert.equal(input.value, '/plan on', 'the failed command line returns to the composer')
  assert.ok(app.document.querySelector('.c-chip-x'), 'the sent attachment stays selected for a retry')
})

test('a command with a malformed result restores the line to the composer', async (t) => {
  const app = createApp({
    rpc: {
      '/api/commands/list': () => CMDS,
      '/api/commands/execute': () => ({ commandId: 'cmd-1' }),
    },
  })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const toasts = watchToasts(app)
  const input = app.document.querySelector('.c-input')
  input.value = '/compact'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => toasts.includes('Command failed'))
  await sleep(40)
  assert.equal(input.value, '/compact', 'a result without a success kind is not consumed as sent')
})

test('a failed command does not overwrite text typed while the request was in flight', async (t) => {
  const app = createApp({
    rpc: {
      '/api/commands/list': () => CMDS,
      '/api/commands/execute': () => ({ commandId: 'cmd-2', result: { kind: 'error', text: 'plan rejected' } }),
    },
  })
  t.after(() => app.dom.window.close())
  const real = app.window.fetch.bind(app.window)
  let release
  let executeStarted = false
  const gate = new Promise((r) => { release = r })
  app.window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/commands/execute')) { executeStarted = true; await gate }
    return real(url, init)
  }
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-input'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(120)
  const toasts = watchToasts(app)
  const input = app.document.querySelector('.c-input')
  input.value = '/plan on'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  app.document.querySelector('.c-send').click()
  await waitFor(() => executeStarted)
  input.value = 'new draft'
  input.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  release()
  await waitFor(() => toasts.includes('plan rejected'))
  await sleep(40)
  assert.equal(input.value, 'new draft', 'the failed line must not overwrite a newer draft')
})

test('a chat follow snapshot requests the smaller tail window', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const frame = app.ws.sent.find((f) => f.type === 'open' && f.endpoint === 'session/follow')
  assert.ok(frame, 'follow stream opened')
  assert.deepEqual(frame.payload.args.request.address, { kind: 'session', sessionId: 's1' })
  assert.equal(frame.payload.args.request.maxMessages, 20, 'only the recent tail is requested up front')
})

test('the mux sends protocol-valid keepalive frames and stops after close', async (t) => {
  const app = createApp({ reconnectMs: 15 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.ws.sent.some((f) => f.type === 'cancel' && f.streamId === '__mobile_keepalive'))
  const hb = app.ws.sent.find((f) => f.type === 'cancel' && f.streamId === '__mobile_keepalive')
  assert.deepEqual(Object.keys(hb).sort(), ['streamId', 'type'])
  app.ws.close()
  const count = app.ws.sent.length
  await sleep(60)
  assert.equal(app.ws.sent.length, count, 'the replaced socket sends no keepalive')
})

test('a short-lived reconnect keeps the backoff; a healthy connection resets it', async (t) => {
  const timerLog = []
  const app = createApp({ reconnectMs: 25, timerLog })
  t.after(() => app.dom.window.close())
  const sockets = () => app.window.WebSocket.instances
  const backoffs = () => timerLog.filter((ms) => ms === 800 || ms === 1280 || ms === 2048)
  sockets()[0].close()
  await waitFor(() => sockets().length === 2)
  sockets()[1].open()
  sockets()[1].close()
  await waitFor(() => sockets().length === 3)
  assert.deepEqual(backoffs(), [800, 1280], 'a connection that dies at once does not reset the backoff')
  sockets()[2].open()
  await sleep(80)
  sockets()[2].close()
  await waitFor(() => sockets().length === 4)
  assert.deepEqual(backoffs(), [800, 1280, 800], 'a connection that stayed healthy resets the backoff')
})

test('an identical reconnect snapshot keeps the existing chat DOM', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const records = [{
    event: {
      seq: 1, type: 'user/message', time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    },
  }]
  emitSnapshot(app, records, 's1', 10)
  await waitFor(() => app.document.querySelectorAll('.msg.user').length === 1)
  const chatNode = app.document.querySelector('.chat')
  const msgNode = app.document.querySelector('.msg.user')
  emitSnapshot(app, records, 's1', 10)
  await sleep(40)
  assert.equal(app.document.querySelector('.chat'), chatNode, 'same snapshot does not rebuild the chat tree')
  assert.equal(app.document.querySelector('.msg.user'), msgNode)
  emitSnapshot(app, records, 's1', 11)
  await waitFor(() => app.document.querySelector('.msg.user') !== msgNode)
  assert.notEqual(app.document.querySelector('.chat'), chatNode, 'a different snapshot still rebuilds')
  assert.deepEqual(app.errors, [])
})

test('a same-snapshot reconnect refreshes the model seat when projections change', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const records = [{
    event: {
      seq: 1, type: 'user/message', time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    },
  }]
  const frame = (model) => ({
    type: 'snapshot', header: { running: false }, cursor: 10, hasMore: false,
    projections: { values: { modelSelection: { next: { provider: 'p', model } } } },
    records,
  })
  app.ws.emit('sf-s1', frame('m1'))
  await waitFor(() => app.document.querySelector('.hd .hd-model') && app.document.querySelector('.hd .hd-model').textContent === 'm1')
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/session/modelCatalog')))
  await sleep(40)
  const chatNode = app.document.querySelector('.chat')
  app.ws.emit('sf-s1', frame('m2'))
  await sleep(60)
  assert.equal(app.document.querySelector('.chat'), chatNode, 'same snapshot still avoids a full rebuild')
  assert.equal(app.document.querySelector('.hd .hd-model').textContent, 'm2', 'the seat follows the new projection')
  assert.deepEqual(app.errors, [])
})

test('a same-snapshot reconnect repaints the composer when header running changes', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const frame = (running) => ({
    type: 'snapshot', header: { running }, cursor: 10, hasMore: false,
    projections: { values: {} }, records: [],
  })
  app.ws.emit('sf-s1', frame(false))
  await waitFor(() => app.document.querySelector('.c-send') && !app.document.querySelector('.c-send.stopping'))
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/commands/list')))
  await sleep(40)
  const chatNode = app.document.querySelector('.chat')
  app.ws.emit('sf-s1', frame(true))
  await sleep(60)
  assert.equal(app.document.querySelector('.chat'), chatNode, 'same snapshot still avoids a full rebuild')
  assert.ok(app.document.querySelector('.c-send.stopping'), 'the stop button follows the changed running header')
  assert.deepEqual(app.errors, [])
})

test('a failed turn renders its error message in the chat log', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  const now = Date.now()
  emitSnapshot(app, [
    {
      event: {
        seq: 1, type: 'user/message', time: now,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      },
    },
    {
      event: {
        seq: 2, type: 'turn/end', time: now,
        data: {
          turn: 1,
          reason: {
            kind: 'error',
            error: { message: '400: {"message":"data: {\\"error\\":{\\"code\\":\\"data_inspection_failed\\",\\"message\\":\\"Input text data may contain inappropriate content.\\"}}","code":400}' },
          },
        },
      },
    },
  ], 's1', 10)
  const notes = () => [...app.document.querySelectorAll('.chatnote-error')]
  await waitFor(() => notes().length === 1)
  assert.equal(notes()[0].textContent, 'Request failed: 400 Input text data may contain inappropriate content.')
  app.ws.emit('sf-s1', {
    type: 'event',
    event: { seq: 11, type: 'turn/end', time: now, data: { turn: 2, reason: { kind: 'error', error: {} } } },
  })
  await waitFor(() => notes().length === 2)
  assert.equal(notes()[1].textContent, 'Request failed: Unknown error')
  app.ws.emit('sf-s1', {
    type: 'event',
    event: { seq: 12, type: 'turn/end', time: now, data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  })
  await sleep(30)
  assert.equal(notes().length, 2, 'a user-aborted turn is not reported as an error')
  app.ws.emit('sf-s1', {
    type: 'event',
    event: { seq: 13, type: 'turn/end', time: now, data: { turn: 4, reason: { kind: 'error', error: { message: 'This model is temporarily unavailable.' } } } },
  })
  await waitFor(() => notes().length === 3)
  assert.equal(notes()[2].textContent, 'Request failed: This model is temporarily unavailable.')
  assert.deepEqual(app.errors, [])
})

// ── 会话阅读状态：行首绿灯（运行结束未看）─────────────────────
// 宿主 sessionStatus/follow 的记录是唯一真值：completedTurn > readTurn 或
// manualUnread 为真即未读；进入会话发 sessionStatus/mark 标读，灯灭。

test('reading state lights the row dot until the session is opened, then host read clears it', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('rd', {
    type: 'baseline',
    items: [
      { sessionId: 's1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false },
      { sessionId: 's6', completedTurn: 0, failed: false, readTurn: 0, manualUnread: true },
      { sessionId: 's2', completedTurn: 3, failed: false, readTurn: 3, manualUnread: false },
    ],
  })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 2)
  const rowOf = (title) => [...app.document.querySelectorAll('.srow')].find((r) => r.querySelector('.t').textContent === title)
  assert.ok(rowOf('Alpha').querySelector('.dot.unread'), 'a completion past the read turn lights green')
  assert.ok(rowOf('Loose').querySelector('.dot.unread'), 'a manual unread mark lights green')
  assert.equal(rowOf('Beta').querySelector('.dot.unread'), null)
  assert.equal(app.document.querySelectorAll('.srow .dot.run').length, 0)

  await openChat(app, 's1')
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/sessionStatus/mark')))
  const marks = app.calls.filter((c) => c.path.endsWith('/api/sessionStatus/mark'))
  assert.equal(marks.length, 1)
  assert.deepEqual(marks[0].body.payload.args, { sessionId: 's1', action: { type: 'read', throughTurn: 2 } })

  // 宿主确认已读位置推进；回到列表只剩 Loose 还亮着。
  app.ws.emit('rd', { type: 'changed', state: { sessionId: 's1', completedTurn: 2, failed: false, readTurn: 2, manualUnread: false } })
  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  assert.equal(app.document.querySelectorAll('.srow .dot.unread').length, 1)
  assert.ok(rowOf('Loose').querySelector('.dot.unread'))
  assert.deepEqual(app.errors, [])
})

test('a malformed reading changed frame keeps the previous unread record', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('rd', {
    type: 'baseline',
    items: [{ sessionId: 's1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }],
  })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 1)
  app.ws.emit('rd', { type: 'changed', state: { sessionId: 's1' } })
  await sleep(20)
  assert.ok(app.document.querySelector('.srow[data-sid="s1"] .dot.unread'), 'the invalid frame must not clear the unread state')
  app.ws.emit('rd', {
    type: 'changed',
    state: { sessionId: 's1', completedTurn: 2, failed: false, readTurn: 2, manualUnread: false },
  })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 0)
  assert.deepEqual(app.errors, [])
})

test('an unread row exposes its state in the accessible name without changing visible text', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('rd', {
    type: 'baseline',
    items: [
      { sessionId: 's1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false },
      { sessionId: 's2', completedTurn: 3, failed: false, readTurn: 3, manualUnread: false },
    ],
  })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 1)
  const row = app.document.querySelector('.srow[data-sid="s1"]')
  const visible = row.querySelector('.body').textContent
  assert.equal(row.getAttribute('aria-label'), visible + ' Unread')
  assert.equal(row.querySelector('.body').textContent, visible, 'the visible row text is unchanged')
  app.ws.emit('rd', {
    type: 'changed',
    state: { sessionId: 's1', completedTurn: 2, failed: false, readTurn: 2, manualUnread: false },
  })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 0)
  assert.equal(row.getAttribute('aria-label'), visible, 'clearing the unread dot removes the suffix')
  assert.deepEqual(app.errors, [])
})

test('a session opened before the reading baseline sends its read mark once the baseline arrives', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app, 's2')
  assert.equal(app.calls.some((c) => c.path.endsWith('/api/sessionStatus/mark')), false)
  app.ws.emit('rd', {
    type: 'baseline',
    items: [{ sessionId: 's2', completedTurn: 4, failed: false, readTurn: 0, manualUnread: false }],
  })
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/sessionStatus/mark')))
  const mark = app.calls.find((c) => c.path.endsWith('/api/sessionStatus/mark'))
  assert.deepEqual(mark.body.payload.args, { sessionId: 's2', action: { type: 'read', throughTurn: 4 } })
  assert.deepEqual(app.errors, [])
})

test('a completion arriving while its session is open is marked read at once', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('rd', { type: 'baseline', items: [] })
  await openChat(app, 's1')
  assert.equal(app.calls.some((c) => c.path.endsWith('/api/sessionStatus/mark')), false, 'nothing to ack before the completion arrives')
  app.ws.emit('rd', {
    type: 'changed',
    state: { sessionId: 's1', completedTurn: 5, failed: true, readTurn: 0, manualUnread: false },
  })
  await waitFor(() => app.calls.some((c) => c.path.endsWith('/api/sessionStatus/mark')))
  const marks = () => app.calls.filter((c) => c.path.endsWith('/api/sessionStatus/mark'))
  assert.equal(marks().length, 1)
  assert.deepEqual(marks()[0].body.payload.args, { sessionId: 's1', action: { type: 'read', throughTurn: 5 } })
  app.ws.emit('rd', {
    type: 'changed',
    state: { sessionId: 's1', completedTurn: 5, failed: true, readTurn: 5, manualUnread: false },
  })
  await sleep(20)
  assert.equal(marks().length, 1, 'the host ack does not loop another mark')
  assert.deepEqual(app.errors, [])
})

test('a hidden or unfocused page defers marking the open session read', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  let visible = 'hidden'
  let focused = true
  Object.defineProperty(app.document, 'visibilityState', { configurable: true, get: () => visible })
  app.document.hasFocus = () => focused
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('rd', {
    type: 'baseline',
    items: [{ sessionId: 's1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }],
  })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 1)
  await openChat(app, 's1')
  await sleep(30)
  const marks = () => app.calls.filter((c) => c.path.endsWith('/api/sessionStatus/mark'))
  assert.equal(marks().length, 0, 'opening a hidden page does not mark read')
  visible = 'visible'
  focused = false
  app.document.dispatchEvent(new app.window.Event('visibilitychange'))
  await sleep(30)
  assert.equal(marks().length, 0, 'a visible but unfocused page does not mark read')
  focused = true
  app.window.dispatchEvent(new app.window.Event('focus'))
  await waitFor(() => marks().length === 1)
  assert.deepEqual(marks()[0].body.payload.args, { sessionId: 's1', action: { type: 'read', throughTurn: 2 } })
  assert.deepEqual(app.errors, [])
})

test('a completion arriving while the page is hidden is marked when focus returns', async (t) => {
  const app = createApp()
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('rd', { type: 'baseline', items: [] })
  await openChat(app, 's1')
  let visible = 'hidden'
  let focused = true
  Object.defineProperty(app.document, 'visibilityState', { configurable: true, get: () => visible })
  app.document.hasFocus = () => focused
  app.ws.emit('rd', {
    type: 'changed',
    state: { sessionId: 's1', completedTurn: 5, failed: false, readTurn: 0, manualUnread: false },
  })
  await sleep(30)
  const marks = () => app.calls.filter((c) => c.path.endsWith('/api/sessionStatus/mark'))
  assert.equal(marks().length, 0, 'a completion on a hidden page is not acknowledged yet')
  visible = 'visible'
  focused = false
  app.document.dispatchEvent(new app.window.Event('visibilitychange'))
  await sleep(30)
  assert.equal(marks().length, 0, 'focus is still required')
  focused = true
  app.window.dispatchEvent(new app.window.Event('focus'))
  await waitFor(() => marks().length === 1)
  assert.deepEqual(marks()[0].body.payload.args, { sessionId: 's1', action: { type: 'read', throughTurn: 5 } })
  assert.deepEqual(app.errors, [])
})

test('a transient reading stream error keeps the reading state and reopens the stream after reconnect', async (t) => {
  const app = createApp({ reconnectMs: 15 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.emit('rd', {
    type: 'baseline',
    items: [{ sessionId: 's1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }],
  })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 1)
  app.ws.onmessage({ data: JSON.stringify({
    type: 'error',
    streamId: 'rd',
    error: { code: 'gateway/service-unavailable', message: 'temporarily unavailable' },
  }) })
  await sleep(20)
  assert.equal(app.document.querySelectorAll('.srow .dot.unread').length, 1, 'unread state survives a transient stream error')
  const sockets = app.window.WebSocket.instances
  sockets[0].close()
  await waitFor(() => sockets.length === 2)
  sockets[1].open()
  const reopened = sockets[1].sent.filter((f) => f.type === 'open' && f.endpoint === 'sessionStatus/follow')
  assert.equal(reopened.length, 1, 'reconnect reopens the reading stream')
  assert.deepEqual(app.errors, [])
})

test('a modern gateway reporting no active reading endpoint downgrades without retrying', async (t) => {
  const app = createApp({ reconnectMs: 15 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  app.ws.onmessage({ data: JSON.stringify({
    type: 'error',
    streamId: 'rd',
    error: { code: 'gateway/invocation-unavailable', message: 'no active Remote method exports this endpoint' },
  }) })
  const sockets = app.window.WebSocket.instances
  sockets[0].close()
  await waitFor(() => sockets.length === 2)
  sockets[1].open()
  assert.equal(
    sockets[1].sent.some((f) => f.type === 'open' && f.endpoint === 'sessionStatus/follow'),
    false,
    'a known missing endpoint is not retried on reconnect',
  )
  assert.deepEqual(app.errors, [])
})

test('a host without the reading stream falls back to page-local completion tracking', async (t) => {
  // 其它用例会把共享 SESSIONS 里 s1.running 改成 false；这里要一条初始在跑的。
  const sessions = SESSIONS.map((s) => (s.sessionId === 's1' ? { ...s, running: true } : s))
  const app = createApp({ sessions })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  // 0.2.2 没有 sessionStatus/follow：网关回 error 帧，页面退回本地记忆。
  app.ws.onmessage({ data: JSON.stringify({ type: 'error', streamId: 'rd', error: { message: 'unknown endpoint' } }) })
  assert.equal(app.document.querySelectorAll('.srow .dot.unread').length, 0)
  // 状态事件说 s1 跑完了，而人还在列表页 → 本地记未读亮灯。
  app.ws.emit('ev', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  await waitFor(() => app.document.querySelectorAll('.srow .dot.unread').length === 1)
  assert.ok([...app.document.querySelectorAll('.srow')].find((r) => r.querySelector('.t').textContent === 'Alpha').querySelector('.dot.unread'))

  await openChat(app, 's1')
  app.window.history.replaceState(null, '', '#/')
  app.window.dispatchEvent(new app.window.Event('hashchange'))
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  assert.equal(app.document.querySelectorAll('.srow .dot.unread').length, 0, 'opening the session clears the local marker')
  assert.equal(app.calls.some((c) => c.path.endsWith('/api/sessionStatus/mark')), false, 'no host mark on the fallback path')
  assert.deepEqual(app.errors, [])
})

// ── 顶栏连接提示：正常不显示，只留文字胶囊 ─────────────────────
test('the header stays quiet on first load and only says Connecting after the first failure', async (t) => {
  const app = createApp({ manualOpen: true, reconnectMs: 15 })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelector('.conn'))
  const conn = () => app.document.querySelector('.conn')
  assert.equal(conn().hidden, true, 'the initial connecting state shows nothing')
  assert.equal(conn().textContent, '')
  app.ws.close()
  await waitFor(() => conn().hidden === false)
  assert.match(conn().className, /\bwait\b/)
  assert.equal(conn().textContent, 'Connecting', 'never connected yet, so it is Connecting rather than Reconnecting')
  assert.deepEqual(app.errors, [])
})

// ── workspaceFiles：0.4 的 location 绝对路径 + 旧宿主 path 回退 ──
test('the file panel sends the DSH 0.4 location paths on a new host', async (t) => {
  const seen = []
  const sessions = SESSIONS.map((s) => (s.sessionId === 's1' ? { ...s, cwd: '/w9/proj' } : s))
  const app = createApp({ sessions, rpc: {
    'workspaceFiles/list': (body) => {
      seen.push(body.payload.args)
      return { entries: [{ name: 'a.txt', type: 'file' }] }
    },
    'workspaceFiles/readBytes': (body) => {
      seen.push(body.payload.args)
      return { data: btoa('hello file') }
    },
  } })
  t.after(() => app.dom.window.close())
  await waitFor(() => app.document.querySelectorAll('.srow').length === 3)
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  assert.equal(app.document.querySelector('.sheet .sheet-item').textContent, 'a.txt')
  app.document.querySelector('.sheet .sheet-item').click()
  await waitFor(() => seen.length === 2)
  assert.deepEqual(seen[0], { workspaceFileScopeId: 's1', location: { path: '/w9/proj' } })
  assert.deepEqual(seen[1], { workspaceFileScopeId: 's1', location: { path: '/w9/proj/a.txt' }, options: {} })
  assert.deepEqual(app.errors, [])
})

test('the file panel falls back to the legacy path shape on old hosts', async (t) => {
  const seen = []
  const app = createApp({ rpc: {
    'workspaceFiles/list': (body) => {
      const args = body.payload.args
      seen.push(args)
      if (args.location) return { __error: { message: 'args invalid', code: 'gateway/arguments-invalid' } }
      return { entries: [{ name: 'a.txt', type: 'file' }] }
    },
    'workspaceFiles/readBytes': (body) => {
      seen.push(body.payload.args)
      return { data: btoa('legacy') }
    },
  } })
  t.after(() => app.dom.window.close())
  await openChat(app)
  emitSnapshot(app, [])
  await waitFor(() => app.document.querySelector('.c-attach'))
  app.document.querySelector('.c-attach').click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  ;[...app.document.querySelectorAll('.sheet .sheet-item')].find((b) => b.textContent.includes('Download')).click()
  await waitFor(() => app.document.querySelector('.sheet .sheet-item'))
  assert.equal(app.document.querySelector('.sheet .sheet-item').textContent, 'a.txt')
  app.document.querySelector('.sheet .sheet-item').click()
  await waitFor(() => seen.length === 3)
  assert.deepEqual(seen[0], { workspaceFileScopeId: 's1', location: { path: '/w1' } }, 'first try uses the 0.4 location shape')
  assert.deepEqual(seen[1], { workspaceFileScopeId: 's1', path: '.' }, 'an arguments error falls back to the legacy list shape')
  assert.deepEqual(seen[2], { workspaceFileScopeId: 's1', path: 'a.txt', options: {} }, 'the download then keeps the legacy shape')
  assert.deepEqual(app.errors, [])
})
