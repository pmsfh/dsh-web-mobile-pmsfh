#!/usr/bin/env node
/**
 * 无凭证浏览器冒烟：用真实 Chromium 载入 mobile/ 页面，桩掉 fetch 与
 * WebSocket，不连接真实 DSH、不需要账号。覆盖 320/390、浅/暗、空态、
 * 会话、附件面板、审批主按钮与危险确认按钮对比度；供 check.yml 的 browser job 使用。
 *
 * 退出码：0 全通过，1 有失败，2 找不到 Chrome。
 * 可选：CHROME_PATH、CHROME_NO_SANDBOX=1。
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const MOBILE_ROOT = fileURLToPath(new URL('../mobile/', import.meta.url))
const MOUNT = '/dsh-web-mobile-pmsfh/'
const results = []

function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

function skip(name, detail = '') {
  console.log(`SKIP  ${name}${detail ? ` — ${detail}` : ''}`)
}

function parseRgb(value) {
  const m = String(value).match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/)
  if (!m) throw new Error(`unsupported color: ${value}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

// 半透明层压在实底上的合成色（toast 底与高亮项底都是 rgba）。
function blend(top, under) {
  const a = top.length > 3 ? top[3] : 1
  return [0, 1, 2].map((i) => Math.round(top[i] * a + under[i] * (1 - a)))
}

function parseRgba(value) {
  const m = String(value).match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/)
  if (!m) throw new Error(`unsupported color: ${value}`)
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
}

function linear(c) {
  c /= 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function contrast(a, b) {
  const luminance = (rgb) => 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const NOW = Date.now()
const SESSIONS = [
  { sessionId: 's1', updatedAt: NOW - 120000, blank: false, running: false, projections: { values: { title: 'Alpha' } } },
  { sessionId: 's2', updatedAt: NOW - 60000, blank: false, running: false, projections: { values: { title: 'Beta' } } },
]
const WORKSPACES = [{ workspaceId: 'w1', title: 'Workspace', path: '/w1', sessionIds: ['s1', 's2'] }]
// 防折行最坏条件（#46 review）：320 视口 + 英文 meta（"an hour ago · running"）
// + 长标题——最挤的组合下 .t 吃满剩余宽度、.m 收缩，行也恒为单行。
const SESSIONS_WORST = [
  { sessionId: 'w1', updatedAt: NOW - 3600000, blank: false, running: true, projections: { values: { title: 'A Very Long Session Title That Keeps Going' } } },
  { sessionId: 'w2', updatedAt: NOW - 63000000, blank: false, running: false, projections: { values: { title: 'Another Rather Long Session Name Here Too' } } },
]
const WORKSPACES_WORST = [{ workspaceId: 'ww', title: 'Workspace', path: '/ww', sessionIds: ['w1', 'w2'] }]
const SNAPSHOTS = {
  s1: [{
    event: {
      seq: 1,
      type: 'assistant/message',
      time: NOW - 30000,
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'prior answer: [ok](https://example.com)' }] } },
    },
  }, {
    event: {
      seq: 2,
      type: 'assistant/message',
      time: NOW - 20000,
      data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '```js\nconsole.log(1)\n```' }] } },
    },
  }],
}

/** 在页面所有脚本之前安装桩 host。 */
function installStubHost(config) {
  window.__stub = { sent: [], ws: null, sessions: config.sessions, workspaces: config.workspaces, snapshots: config.snapshots }
  window.fetch = async (url, init = {}) => {
    const u = String(url)
    let value = {}
    if (u.endsWith('/api/session/list')) value = { items: config.sessions }
    else if (u.endsWith('/api/models/catalog')) value = { groups: [] }
    else if (u.endsWith('/api/commands/list')) value = config.commands || []
    else if (u.endsWith('/api/commands/execute')) value = config.executeError ? { commandId: 'cmd-1', result: { kind: 'error', text: '执行被拒绝' } } : { commandId: 'cmd-1', result: { kind: 'success', text: 'ok' } }
    else if (u.endsWith('/api/session/state')) value = { cursor: 0, active: true, running: false, queue: null, pendingInput: [] }
    // #47: session/events 分页桩——config.pageAll 是全量 records、config.pageCursor
    // 是快照切点；addInitScript 的 config 走 JSON 序列化，函数传不进页面，
    // 切片逻辑在页面内按 beforeSeq 完成（每页 20 条，返回 beforeSeq 之前的一段）。
    else if (u.endsWith('/api/session/events')) {
      let beforeSeq = null
      try {
        const body = JSON.parse(init.body || '{}')
        beforeSeq = body && body.payload && body.payload.args && body.payload.args.request && body.payload.args.request.beforeSeq
      } catch (e) { /* 无 body 的调用按 null 处理 */ }
      const all = config.pageAll || []
      const end = Math.max(0, beforeSeq != null ? beforeSeq - 1 : (config.pageCursor || 0))
      const start = Math.max(0, end - 20)
      value = {
        records: all.filter((r) => {
          const seq = r && r.event && r.event.seq
          return typeof seq === 'number' && seq > start && seq <= end
        }),
        hasMore: start > 0,
      }
    }
    return new Response(JSON.stringify({ result: { ok: true, value } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  class StubWebSocket {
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
      window.__stub.ws = this
      setTimeout(() => {
        this.readyState = 1
        if (this.onopen) this.onopen({})
      }, 0)
    }
    send(raw) {
      const frame = JSON.parse(raw)
      this.sent.push(frame)
      window.__stub.sent.push(frame)
      if (frame.type !== 'open') return
      if (frame.endpoint === 'workspace/follow') {
        setTimeout(() => this.emit(frame.streamId, {
          type: 'baseline',
          value: { items: config.workspaces, archivedSessionIds: [] },
        }), 0)
      }
      if (frame.endpoint === 'sessionStatus/follow') {
        setTimeout(() => this.emit(frame.streamId, { type: 'baseline', items: config.reading || [] }), 0)
      }
      if (frame.endpoint === 'session/follow') {
        const address = frame.payload && frame.payload.args && frame.payload.args.request && frame.payload.args.request.address
        const id = address && address.sessionId
        const raw = (config.snapshots && config.snapshots[id]) || []
        // #47: 快照可以是 records 数组（旧行为，hasMore=false）或带 hasMore/cursor 的对象。
        const snap = Array.isArray(raw) ? { records: raw } : raw
        const records = snap.records || []
        setTimeout(() => this.emit(frame.streamId, {
          type: 'snapshot',
          header: { version: 4, id: id || 's1', createdAt: Date.now(), cwd: '/w1', isSeeded: false, agentPreset: 'standard' },
          cursor: typeof snap.cursor === 'number' ? snap.cursor : records.length,
          hasMore: !!snap.hasMore,
          projections: { values: {} },
          records,
        }), 0)
      }
    }
    emit(streamId, value) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'item', streamId, value }) })
    }
    close() {
      this.readyState = 3
      if (this.onclose) this.onclose({})
    }
  }
  window.WebSocket = StubWebSocket
}

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let pathname
      try {
        pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname)
      } catch (e) {
        res.writeHead(400)
        res.end('bad url')
        return
      }
      if (!pathname.startsWith(MOUNT)) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const rel = pathname === MOUNT ? 'index.html' : pathname.slice(MOUNT.length)
      const file = path.resolve(MOBILE_ROOT, rel)
      if (!file.startsWith(MOBILE_ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const ext = path.extname(file)
      const type = ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'text/html'
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' })
      if (rel === 'index.html') {
        // 真实宿主会给 <html> 打上检测到的门禁标记（lib/gates.js）；这个静态桩
        // 按现用的 auth-gate 标，让设置面板的退出登录按钮走真实分支。
        const html = fs.readFileSync(file, 'utf8').replace(/<html\b[^>]*>/i, (tag) => tag.replace(/>$/, ' data-gate="auth-gate">'))
        res.end(html)
        return
      }
      res.end(fs.readFileSync(file))
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      base: `http://127.0.0.1:${server.address().port}${MOUNT}`,
    }))
  })
}

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  try {
    candidates.push(chromium.executablePath())
  } catch (e) { /* bundled Chromium not installed */ }
  return candidates.find((candidate) => candidate && fs.existsSync(candidate))
}

async function overflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
}

// 二级页上一次 Esc 只退回上一级（面板不关）：循环按到面板关闭，再等节点卸载。
async function closeSheetShell(page) {
  for (let i = 0; i < 3 && await page.locator('.sheet').count(); i++) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(80)
  }
  await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 })
}

async function runCase(browser, base, { label, viewport, scheme, empty = false }) {
  const context = await browser.newContext({
    viewport,
    colorScheme: scheme,
    deviceScaleFactor: 2,
    locale: 'zh-CN',
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  try {
    await page.addInitScript(installStubHost, {
      sessions: empty ? [] : SESSIONS,
      workspaces: empty ? [] : WORKSPACES,
      snapshots: empty ? {} : SNAPSHOTS,
    })
    await page.goto(base, { waitUntil: 'load' })
    await page.waitForSelector(empty ? '.empty' : '.srow', { timeout: 5000 })
    check(`${label} 首屏`, true, empty ? '空态' : '会话列表')
    check(`${label} 首屏无横向溢出`, (await overflow(page)) <= 1)
    const headConn = await page.evaluate(() => {
      const node = document.querySelector('.conn')
      return node ? { hidden: node.hidden, text: node.textContent } : null
    })
    check(`${label} 连接正常时顶栏无提示`, !!headConn && headConn.hidden && headConn.text === '', JSON.stringify(headConn))
    // #41-3：列表页的 landmark（banner/search/main）。
    if (!empty) {
      const lm = await page.evaluate(() => ({
        hd: document.querySelector('.hd') && document.querySelector('.hd').getAttribute('role'),
        search: document.querySelector('.search-row') && document.querySelector('.search-row').getAttribute('role'),
        list: document.querySelector('.list') && document.querySelector('.list').getAttribute('role'),
      }))
      check(`${label} 列表地标`, lm.hd === 'banner' && lm.search === 'search' && lm.list === 'main', JSON.stringify(lm))
    }

    if (!empty) {
      const rowA11y = await page.evaluate(() => {
        const row = document.querySelector('.srow')
        const go = row && row.querySelector('.go')
        const chev = document.querySelector('.ws-chev')
        return {
          label: row && row.getAttribute('aria-label'),
          bodyText: row && row.querySelector('.body') && row.querySelector('.body').textContent,
          goHidden: !!(go && go.getAttribute('aria-hidden') === 'true'),
          chevHidden: !!(chev && chev.getAttribute('aria-hidden') === 'true'),
        }
      })
      check(`${label} 会话行可访问名称`, !!rowA11y.label, rowA11y.label || '')
      // #41-2：空格分隔后可见文本与 aria-label 逐字一致（axe mismatch 的钉）。
      check(`${label} 行名与可见文本一致`, rowA11y.label === rowA11y.bodyText, `${rowA11y.label || ''} vs ${rowA11y.bodyText || ''}`)
      // 防折行（#46 review）：.body 是 flex + baseline 单行容器，.m 装不下时
      // 收缩（ellipsis）而不是折到第二行——容器高度必须不超过最高的那个
      // 单行 item（+2px 渲染余量）。口径自适应字体/行高，不写死像素。
      const lineFit = await page.evaluate(() => [...document.querySelectorAll('.srow')].map((row) => {
        const h = (sel) => {
          const node = row.querySelector(sel)
          return node ? node.getBoundingClientRect().height : 0
        }
        return { t: h('.t'), m: h('.m'), body: h('.body') }
      }))
      check(`${label} 行恒单行`, lineFit.length > 0 && lineFit.every((r) => r.body <= Math.max(r.t, r.m) + 2),
        JSON.stringify(lineFit))
      check(`${label} 装饰字形不进读屏树`, rowA11y.goHidden && rowA11y.chevHidden)
      // 两个菜单入口的命中区：负内边距撑到约 44px 高（触控目标）；宽度由
      // 字形渲染决定（随平台字体浮动），用区间钉住而不是精确值。
      const glyph = await page.evaluate(() => {
        const rect = (sel) => {
          const node = document.querySelector(sel)
          if (!node) return null
          const r = node.getBoundingClientRect()
          return { w: r.width, h: r.height }
        }
        return { go: rect('.srow .go'), ws: rect('.ws-menu'), head: rect('.ws-head') }
      })
      check(`${label} 行内⋯命中区`, !!glyph.go && glyph.go.h >= 43.5 && glyph.go.w >= 32 && glyph.go.w <= 40,
        glyph.go ? `${glyph.go.w.toFixed(1)}×${glyph.go.h.toFixed(1)}` : 'missing')
      check(`${label} 工作区⋯命中区`, !!glyph.ws && glyph.ws.h >= 43.5 && glyph.ws.w >= 30 && glyph.ws.w <= 38,
        glyph.ws ? `${glyph.ws.w.toFixed(1)}×${glyph.ws.h.toFixed(1)}` : 'missing')
      check(`${label} 工作区组头命中区`, !!glyph.head && glyph.head.h >= 43.5,
        glyph.head ? `${glyph.head.w.toFixed(1)}×${glyph.head.h.toFixed(1)}` : 'missing')
    }

    if (!empty) {
      // 搜索框：固定一行、触控高度达标，输入即过滤、清空复原。
      const search = page.locator('.search-input')
      check(`${label} 搜索框`, await search.count() === 1)
      const searchBox = await page.evaluate(() => document.querySelector('.search-input').getBoundingClientRect().height)
      check(`${label} 搜索框触控高度`, searchBox >= 43.5, `${searchBox.toFixed(1)}px`)
      await search.fill('alp')
      await page.waitForFunction(() => document.querySelectorAll('.srow').length === 1)
      check(`${label} 搜索过滤`, await page.locator('.srow').filter({ hasText: 'Alpha' }).count() === 1, 'alp → Alpha')
      await search.fill('')
      await page.waitForFunction(() => document.querySelectorAll('.srow').length === 2)
      check(`${label} 搜索清空复原`, true, '两行复原')
      // 置顶：把较旧的 Alpha 钉到组顶再去顶复原；meta 标识与落盘跟随。
      await page.locator('.srow').filter({ hasText: 'Alpha' }).locator('.go').click()
      await page.waitForSelector('.sheet', { timeout: 5000 })
      await page.locator('.sheet .sheet-item').filter({ hasText: '置顶' }).click()
      await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 })
      const first = await page.evaluate(() => document.querySelector('.srow .t').textContent)
      check(`${label} 置顶排序`, first === 'Alpha', `首行 ${first}`)
      const meta = await page.evaluate(() => document.querySelector('.srow .m').textContent)
      check(`${label} 置顶标识`, meta.includes('置顶'), meta)
      const stored = await page.evaluate(() => localStorage.getItem('dsh-web-mobile-pmsfh:pinned'))
      check(`${label} 置顶落盘`, stored === JSON.stringify(['s1']), stored || '(空)')
      await page.locator('.srow').filter({ hasText: 'Alpha' }).locator('.go').click()
      await page.waitForSelector('.sheet', { timeout: 5000 })
      await page.locator('.sheet .sheet-item').filter({ hasText: '去顶' }).click()
      await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 })
      const first2 = await page.evaluate(() => document.querySelector('.srow .t').textContent)
      check(`${label} 去顶复原`, first2 === 'Beta', `首行 ${first2}`)
    }

    if (empty) {
      check(`${label} 空态图标`, await page.locator('.empty .big svg').count() === 1)
      check(`${label} 空态主操作`, await page.locator('.empty-cta').count() === 1)
      check(`${label} console`, errors.length === 0, errors.join(' | '))
      return
    }

    await page.locator('.srow').filter({ hasText: 'Alpha' }).click()
    await page.waitForSelector('.chat', { timeout: 5000 })
    await page.waitForSelector('.msg.assistant', { timeout: 5000 })
    check(`${label} 会话`, true, 'assistant 快照已渲染')
    check(`${label} 会话无横向溢出`, (await overflow(page)) <= 1)
    // #41-1/3/4：下划线（明暗各自跑一遍）、chat 的 main+log、composer region。
    const mdProbe = await page.evaluate(() => {
      const a = document.querySelector('.msg.assistant .md a')
      const cs = a ? getComputedStyle(a) : null
      const log = document.querySelector('.chat-log')
      return {
        deco: cs ? cs.textDecorationLine : null,
        chatMain: document.querySelector('.chat') && document.querySelector('.chat').getAttribute('role'),
        logRole: log && log.getAttribute('role'),
        logLive: log && log.getAttribute('aria-live'),
        composerRole: document.querySelector('.composer') && document.querySelector('.composer').getAttribute('role'),
        composerLabel: document.querySelector('.composer') && document.querySelector('.composer').getAttribute('aria-label'),
      }
    })
    check(`${label} markdown 链接下划线`, mdProbe.deco === 'underline', mdProbe.deco || '(no link)')
    check(`${label} 会话地标与 log`, mdProbe.chatMain === 'main' && mdProbe.logRole === 'log' && mdProbe.logLive === 'off' && mdProbe.composerRole === 'region' && !!mdProbe.composerLabel, JSON.stringify(mdProbe))

    // 运行态：api-session/status 事件在会话页直接切输入区（快照头不带 running）。
    await page.evaluate(() => window.__stub.ws.emit('ev', { type: 'emit', event: 'api-session/status', args: ['s1', true] }))
    await page.waitForFunction(() => document.querySelector('.c-send') && document.querySelector('.c-send').getAttribute('aria-label') === '停止', null, { timeout: 5000 }).catch(() => {})
    const runningLabel = await page.locator('.c-send').getAttribute('aria-label')
    check(`${label} 运行态事件`, runningLabel === '停止', runningLabel)
    await page.evaluate(() => window.__stub.ws.emit('ev', { type: 'emit', event: 'api-session/status', args: ['s1', false] }))
    await page.waitForFunction(() => document.querySelector('.c-send') && document.querySelector('.c-send').getAttribute('aria-label') === '发送', null, { timeout: 5000 }).catch(() => {})
    const idleLabel = await page.locator('.c-send').getAttribute('aria-label')
    check(`${label} 空闲态事件`, idleLabel === '发送', idleLabel)

    // 代码块一键复制：真实浏览器里量触控高度、点一下进剪贴板、按钮给反馈。
    const codeBtn = page.locator('.msg.assistant .md .md-code-copy').first()
    if (await codeBtn.count() === 0) {
      check(`${label} 代码块复制钮`, false, 'missing')
    } else {
      const geo = await codeBtn.evaluate((node) => {
        const r = node.getBoundingClientRect()
        return { w: r.width, h: r.height, text: node.textContent, lang: node.closest('.md-code').querySelector('.md-code-lang').textContent }
      })
      check(`${label} 代码块复制钮`, geo.w >= 43.5 && geo.h >= 43.5, `${geo.w.toFixed(1)}×${geo.h.toFixed(1)} ${geo.lang} ${geo.text}`)
      await codeBtn.click()
      let clip = null
      try { clip = await page.evaluate(() => navigator.clipboard.readText()) } catch (err) { clip = `error: ${err.message}` }
      check(`${label} 代码块复制内容`, clip === 'console.log(1)\n', JSON.stringify(clip))
      const afterCopy = await codeBtn.textContent()
      check(`${label} 代码块复制反馈`, afterCopy === '已复制', afterCopy)
    }

    const attachIcon = await page.evaluate(() => {
      const node = document.querySelector('.c-attach svg')
      if (!node) return null
      const box = node.getBoundingClientRect()
      return { width: box.width, height: box.height }
    })
    check(`${label} 附件按钮图标`, !!attachIcon && attachIcon.width > 0 && attachIcon.height > 0,
      attachIcon ? `${attachIcon.width}x${attachIcon.height}` : 'missing')

    // 触控 44×44（#34 复审-3）：命中区 = 元素 rect ∪ ::before 扩展区，在真实
    // Chromium 里量，不只量元素自身（伪元素不在 getBoundingClientRect 里）。
    const touch = await page.evaluate(() => {
      function hit(sel) {
        const node = typeof sel === 'string' ? document.querySelector(sel) : sel
        if (!node) return null
        const r = node.getBoundingClientRect()
        const s = getComputedStyle(node, '::before')
        let w = r.width
        let h = r.height
        if (s.content && s.content !== 'none') {
          const top = Math.max(0, -parseFloat(s.top) || 0)
          const bottom = Math.max(0, -parseFloat(s.bottom) || 0)
          const left = Math.max(0, -parseFloat(s.left) || 0)
          const right = Math.max(0, -parseFloat(s.right) || 0)
          w = Math.max(w, r.width + left + right)
          h = Math.max(h, r.height + top + bottom)
        }
        return { w, h }
      }
      return {
        back: hit('.hd .back'),
        menu: hit([...document.querySelectorAll('.hd button')].find((b) => b.textContent.includes('⋯'))),
        attach: hit('.c-attach'),
        send: hit('.c-send'),
        jump: (() => { const j = document.querySelector('.jump-wrap'); if (!j) return null; j.classList.add('on'); return hit(j) })(),
      }
    })
    for (const [name, box] of [['返回钮', touch.back], ['菜单钮', touch.menu], ['附件钮', touch.attach], ['发送钮', touch.send], ['回底钮', touch.jump]]) {
      check(`${label} 触控44 ${name}`, !!box && box.w >= 43.5 && box.h >= 43.5,
        box ? `${box.w.toFixed(1)}×${box.h.toFixed(1)}` : 'missing')
    }

    await page.click('.c-attach')
    await page.waitForSelector('.sheet', { timeout: 5000 })
    const attach = await page.evaluate(() => {
      const items = [...document.querySelectorAll('.sheet .sheet-item')]
      const icons = items.map((node) => node.querySelector('svg')).filter(Boolean)
      return {
        count: items.length,
        minHeight: items.length ? Math.min(...items.map((node) => node.getBoundingClientRect().height)) : 0,
        svgCount: icons.length,
        svgMin: icons.length ? Math.min(...icons.map((node) => node.getBoundingClientRect().height)) : 0,
      }
    })
    check(`${label} 附件面板`, attach.count >= 2 && attach.minHeight >= 44, `${attach.count} 行 / 最低 ${attach.minHeight.toFixed(1)}px`)
    check(`${label} 附件面板图标`, attach.svgCount === attach.count && attach.svgMin > 0, `${attach.svgCount}/${attach.count} 行有 SVG`)
    check(`${label} 附件面板无横向溢出`, (await overflow(page)) <= 1)
    await page.keyboard.press('Escape')
    await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})

    await page.evaluate(() => window.__dshwm.dispatch(
      'approval/request',
      { toolName: 'terminal_send', reason: 'browser smoke', command: 'echo hi' },
      { clientId: 'browser-smoke', eventId: 'browser-smoke-approval', agentId: 's1' },
    ))
    await page.waitForSelector('.ap-tool', { timeout: 5000 })
    const colors = await page.evaluate(() => {
      const node = document.querySelector('.sheet-actions .btn-primary')
      if (!node) return null
      const style = getComputedStyle(node)
      return { fg: style.color, bg: style.backgroundColor, text: node.textContent }
    })
    if (!colors) {
      check(`${label} 审批主按钮`, false, 'missing .sheet-actions .btn-primary')
    } else {
      const ratio = contrast(parseRgb(colors.fg), parseRgb(colors.bg))
      check(`${label} 审批主按钮对比度`, ratio >= 4.5, `${ratio.toFixed(2)}:1 (${colors.text})`)
    }
    check(`${label} 审批面板无横向溢出`, (await overflow(page)) <= 1)
    await page.keyboard.press('Escape')
    await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})

    await page.evaluate(() => window.__dshwm.dispatch(
      'session/event',
      { sessionId: 's1', event: { seq: 100, type: 'turn/start', time: Date.now(), data: {} } },
    ))
    await page.waitForTimeout(120)
    check(`${label} 有历史后的新回合思考占位`, await page.locator('.thinking').count() === 1)

    // 危险确认按钮：设置 → 退出登录。jsdom 不能模拟 prefers-color-scheme，
    // 级联用例只覆盖浅色；这里按当前 scheme 读真实计算值，暗色再钉实心底。
    const menu = page.locator('.hd button', { hasText: '⋯' })
    if (await menu.count()) {
      await menu.first().click()
      await page.waitForSelector('.sheet .sheet-item.danger', { timeout: 5000 })
      await page.click('.sheet .sheet-item.danger')
      await page.waitForSelector('.cs-confirm .btn-danger', { timeout: 5000 })
      const danger = await page.evaluate(() => {
        const node = document.querySelector('.cs-confirm .btn-danger')
        const style = getComputedStyle(node)
        return { fg: style.color, bg: style.backgroundColor }
      })
      const dangerRatio = contrast(parseRgb(danger.fg), parseRgb(danger.bg))
      check(`${label} 危险确认按钮对比度`, dangerRatio >= 4.5, `${dangerRatio.toFixed(2)}:1 (${danger.bg})`)
      if (scheme === 'dark') {
        check(`${label} 危险确认按钮暗色实心底`, danger.bg === 'rgb(220, 38, 38)', danger.bg)
      }
      await page.click('.cs-confirm .btn-ghost')
      await page.keyboard.press('Escape')
      await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})
    } else {
      skip(`${label} 危险确认按钮`, '当前视图没有设置入口')
    }

    // 字号步进器（与官方网页端一致的 -/+）：44×44 触控目标、读数与两端 disabled。
    // 只在 390 light 跑一遍：控件几何与配色无关，配色守卫归对比度用例。
    if (viewport.width === 390 && scheme === 'light') {
      const openFontStepper = async () => {
        await page.locator('.hd button', { hasText: '⋯' }).first().click()
        await page.waitForSelector('.sheet .si-row', { timeout: 5000 })
        await page.click('.sheet .si-row')
        await page.waitForSelector('.sheet .fs-step-btn', { timeout: 5000 })
      }
      await openFontStepper()
      const stepper = await page.evaluate(() => {
        const box = (node) => {
          const r = node.getBoundingClientRect()
          return { w: Math.round(r.width), h: Math.round(r.height) }
        }
        const minus = document.querySelector('.fs-step-btn[data-step="-1"]')
        const plus = document.querySelector('.fs-step-btn[data-step="1"]')
        return {
          minus: box(minus), plus: box(plus),
          minusOff: minus.disabled, plusOff: plus.disabled,
          readout: document.querySelector('.fs-px').textContent,
          label: minus.getAttribute('aria-label') + ' / ' + plus.getAttribute('aria-label'),
        }
      })
      check(`${label} 步进钮触控目标 44×44`, stepper.minus.w >= 44 && stepper.minus.h >= 44 && stepper.plus.w >= 44 && stepper.plus.h >= 44,
        `minus ${stepper.minus.w}×${stepper.minus.h} plus ${stepper.plus.w}×${stepper.plus.h}`)
      check(`${label} 步进钮默认态`, !stepper.minusOff && !stepper.plusOff && stepper.readout === '14px', `${stepper.readout}`)
      check(`${label} 步进钮可访问名称`, !!stepper.label && !/null/.test(stepper.label), stepper.label)
      // 步长 1：点一次 + 读数与 CSS 变量同步走。
      await page.click('.fs-step-btn[data-step="1"]')
      const after = await page.evaluate(() => ({
        readout: document.querySelector('.fs-px').textContent,
        scale: getComputedStyle(document.documentElement).getPropertyValue('--font-scale').trim(),
      }))
      check(`${label} 步进一次 +1px`, after.readout === '15px' && after.scale === '1', `${after.readout} scale ${after.scale}`)
      await closeSheetShell(page)
      // 发版手测（tools/e2e/release-smoke.mjs）同款测量，在列表页做：字号要真实
      // 作用到列表文字，从默认起步 +3 后变大、重置后还原。
      await page.click('.hd .back')
      await page.waitForSelector('.srow .t', { timeout: 5000 })
      await openFontStepper()
      const listSize = () => page.evaluate(() => {
        const node = document.querySelector('.srow .t, .ws-name')
        return node ? getComputedStyle(node).fontSize : ''
      })
      await page.click('.fs-reset')
      const sizeBase = await listSize()
      for (let i = 0; i < 3; i++) await page.click('.fs-step-btn[data-step="1"]')
      const sizeUp = await listSize()
      await page.click('.fs-reset')
      const sizeBack = await listSize()
      check(`${label} 字号作用于列表文字`, sizeUp !== sizeBase && sizeBack === sizeBase, `${sizeBase} -> ${sizeUp} -> ${sizeBack}`)

      // 两端 disabled：预置存档重载后按钮到界禁用（存档在新格式下直接生效）。
      for (const [px, off] of [[10, 'minus'], [22, 'plus']]) {
        await page.evaluate((v) => {
          localStorage.setItem('dsh-web-mobile-pmsfh:font', JSON.stringify({ px: v, family: 'sans' }))
        }, px)
        await page.reload({ waitUntil: 'domcontentloaded' })
        // reload 沿 hash 路由回到会话页：等任一视图渲染完即可，设置入口在页头。
        await page.waitForSelector('.srow, .chat', { timeout: 10000 })
        await openFontStepper()
        const ends = await page.evaluate(() => ({
          minusOff: document.querySelector('.fs-step-btn[data-step="-1"]').disabled,
          plusOff: document.querySelector('.fs-step-btn[data-step="1"]').disabled,
          readout: document.querySelector('.fs-px').textContent,
        }))
        check(`${label} 步进两端禁用 @${px}px`, off === 'minus' ? ends.minusOff && !ends.plusOff : ends.plusOff && !ends.minusOff,
          `${ends.readout} minus:${ends.minusOff} plus:${ends.plusOff}`)
        await closeSheetShell(page)
      }
      await page.evaluate(() => localStorage.removeItem('dsh-web-mobile-pmsfh:font'))

      // 语言页选项行：与字号页解耦后的独立样式——行高 ≥44、圆点可见、选中行高亮。
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForSelector('.srow, .chat', { timeout: 10000 })
      await page.locator('.hd button', { hasText: '⋯' }).first().click()
      await page.waitForSelector('.sheet .si-row', { timeout: 5000 })
      await page.locator('.sheet .si-row').nth(1).click()
      await page.waitForSelector('.sheet .lang-opt', { timeout: 5000 })
      const langRows = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.sheet .lang-opt')]
        const measure = (node) => {
          const r = node.getBoundingClientRect()
          const dot = node.querySelector('.lang-opt-dot').getBoundingClientRect()
          const st = getComputedStyle(node)
          return { w: Math.round(r.width), h: Math.round(r.height), dot: Math.round(dot.width), radius: st.borderRadius, on: node.classList.contains('on'), border: st.borderTopColor }
        }
        return rows.map(measure)
      })
      check(`${label} 语言页选项行高度`,
        langRows.length === 2 && langRows.every((r) => r.h >= 44 && r.w >= 300 && r.dot === 18 && r.radius !== '0px'),
        langRows.map((r) => `${r.w}x${r.h} dot${r.dot}`).join(' '))
      const onRows = langRows.filter((r) => r.on)
      check(`${label} 语言页选中行高亮`, onRows.length === 1 && onRows[0].border !== langRows.find((r) => !r.on).border,
        onRows.map((r) => r.border).join(','))
      await closeSheetShell(page)
    }

    check(`${label} console`, errors.length === 0, errors.join(' | '))
  } finally {
    await context.close()
  }
}

// #47: 长任务/paint 探针——在页面脚本之前装，收集 longtask 时长与 rAF 合帧计数。
function installPerfProbe() {
  window.__longtasks = []
  try {
    new PerformanceObserver(function (list) {
      const entries = list.getEntries()
      for (let i = 0; i < entries.length; i++) window.__longtasks.push(Math.round(entries[i].duration))
    }).observe({ entryTypes: ['longtask'] })
  } catch (e) { /* 不支持 longtask 的环境只退化为无长任务断言 */ }
}

function makeMessageRecord(seq) {
  return {
    event: {
      seq,
      type: 'assistant/message',
      time: NOW - (1000 - (seq % 1000)) * 60000,
      data: {
        turn: seq,
        step: 1,
        message: { content: [{ type: 'text', text: 'answer **' + seq + '** with a [link](https://example.com/' + seq + ') and enough body text to make layout do real work on a phone screen.' }] },
      },
    },
  }
}

// #47 冒烟：长会话首屏 / 翻页 / 流式突发的长任务上界（走 CI browser job）。
// 探针在页面脚本之前安装，所以首屏量到的长任务含页面启动本身，上界给足余量。
// 斜杠补全弹层：触屏上下文实测几何、点选与触摸滚动（issue #53 / PR #54）。
// 几何必须真实浏览器量——jsdom 不排版，定位上下文失效时弹层会整体跑到视口外。
async function runSlashCase(browser, base, scheme = 'light') {
  const label = `slash ${scheme}`
  const commands = [
    { definitionId: '@deepseek-ai/dsh-command-goal', name: 'goal', description: 'Set or view the goal for a long-running task', input: { hint: '<objective>' } },
    { name: 'plan', description: 'Enter or leave plan mode', input: { hint: 'on|off', attachments: true } },
    { name: 'compact', description: 'Compact older conversation history' },
    { name: 'export', description: 'Download this Session log as a ZIP archive' },
    { name: 'feedback', description: 'Record feedback about this session', input: { hint: 'text' } },
    { name: 'permission', description: 'Switch the permission preset', input: { hint: 'preset' } },
    { name: 'extra1', description: 'Padding command one' },
    { name: 'extra2', description: 'Padding command two' },
  ]
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: scheme,
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  try {
    await page.addInitScript(installStubHost, {
      sessions: [{ sessionId: 's1', title: 'Slash', updatedAt: NOW, blank: false, running: false }],
      workspaces: [],
      snapshots: { s1: { records: [], cursor: 0, hasMore: false } },
      commands,
      executeError: true,
    })
    await page.goto(base, { waitUntil: 'load' })
    await page.waitForSelector('.srow', { timeout: 5000 })
    await page.locator('.srow').first().click()
    await page.waitForSelector('.c-input', { timeout: 10000 })
    await page.waitForFunction(() => window.__stub.sent.some((f) => String(f).includes('commands/list')) || true)
    await page.waitForTimeout(300)

    const openPop = async () => {
      await page.evaluate(() => {
        const i = document.querySelector('.c-input')
        i.focus()
        i.value = '/'
        i.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.waitForFunction(() => {
        const pop = document.querySelector('.slash-pop')
        return pop && pop.style.display === 'block' && pop.querySelector('.slash-item')
      })
    }

    // 几何：弹层完整落在视口内，底边不高于输入区上沿。
    await openPop()
    const geo = await page.evaluate(() => {
      const pop = document.querySelector('.slash-pop').getBoundingClientRect()
      const inp = document.querySelector('.c-input').getBoundingClientRect()
      return { top: pop.top, bottom: pop.bottom, inpTop: inp.top, vh: window.innerHeight, hint: document.querySelector('.slash-hint') ? document.querySelector('.slash-hint').textContent : null }
    })
    check(`${label} 弹层在视口内`, geo.top >= 0 && geo.bottom <= geo.vh, `top ${geo.top.toFixed(0)} bottom ${geo.bottom.toFixed(0)} vh ${geo.vh}`)
    check(`${label} 弹层贴输入区上沿`, geo.bottom <= geo.inpTop, `pop bottom ${geo.bottom.toFixed(0)} <= input top ${geo.inpTop.toFixed(0)}`)
    check(`${label} 输入提示展示`, geo.hint === '<objective>', String(geo.hint))

    // 可访问名称：role=listbox 必须有 aria-label（axe aria-input-field-name）。
    const listLabel = await page.evaluate(() => document.querySelector('.slash-pop').getAttribute('aria-label'))
    check(`${label} 弹层可访问名称`, !!listLabel, String(listLabel))

    // 高亮项上的输入提示对比度：--text3 压 --accent-weak 不到 4.5，换 --text2 后达标。
    const hintColors = await page.evaluate(() => {
      const hint = document.querySelector('.slash-item.is-active .slash-hint')
      const item = hint && hint.closest('.slash-item')
      if (!hint || !item) return null
      const hs = getComputedStyle(hint)
      const is = getComputedStyle(item)
      // 合成底取弹层自身的 --surface：dark 下弹层底与 body 底不同，取 body 会让守卫空转。
      const surface = getComputedStyle(document.querySelector('.slash-pop')).backgroundColor
      return { fg: hs.color, itemBg: is.backgroundColor, surface }
    })
    if (!hintColors) {
      check(`${label} 高亮项提示对比度`, false, 'missing active .slash-hint')
    } else {
      const itemSolid = blend(parseRgba(hintColors.itemBg), parseRgb(hintColors.surface))
      const hintRatio = contrast(parseRgb(hintColors.fg), itemSolid)
      check(`${label} 高亮项提示对比度`, hintRatio >= 4.5, `${hintRatio.toFixed(2)}:1`)
    }



    // 触摸点选：touchstart 拦截会取消合成 click，点选必须真实生效。
    await page.tap('.slash-item')
    await page.waitForFunction(() => document.querySelector('.c-input').value !== '/')
    const picked = await page.inputValue('.c-input')
    check(`${label} 触摸点选回填`, picked === '/goal ', picked)

    // 触摸滚动：八条超过 40vh 限高可滚；同一处 touchstart 拦截也会挡掉滑动。
    await openPop()
    const box = await page.locator('.slash-pop').boundingBox()
    const scrollable = await page.evaluate(() => {
      const pop = document.querySelector('.slash-pop')
      return pop.scrollHeight > pop.clientHeight
    })
    check(`${label} 弹层可滚`, scrollable)
    if (scrollable && box) {
      const before = await page.evaluate(() => document.querySelector('.slash-pop').scrollTop)
      // trusted 触摸序列驱动原生滚动（synthesizeScrollGesture 的 touch 源在本环境不生效）。
      const cdp = await context.newCDPSession(page)
      const tx = Math.round(box.x + box.width / 2)
      const ty = Math.round(box.y + box.height - 40)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: ty }] })
      for (let step = 1; step <= 8; step++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx, y: ty - step * 25 }] })
        await page.waitForTimeout(16)
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await cdp.detach()
      await page.waitForTimeout(300)
      const after = await page.evaluate(() => document.querySelector('.slash-pop').scrollTop)
      check(`${label} 触摸滚动生效`, after > before, `scrollTop ${before} -> ${after}`)
    }

    // 错误提示条对比度：toast 深底两套配色通用，文字用 --danger-on-toast 浅红。
    await page.evaluate(() => {
      const i = document.querySelector('.c-input')
      i.value = '/compact'
      i.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // 弹层开着不影响发送（点选与路由互斥已由 dom-smoke 覆盖），这里不等它关。
    await page.evaluate(() => document.querySelector('.c-send').click())
    await page.waitForSelector('.mtoast.mtoast-error', { timeout: 5000 })
    const errColors = await page.evaluate(() => {
      const t = document.querySelector('.mtoast.mtoast-error')
      const st = getComputedStyle(t)
      return { fg: st.color, bg: st.backgroundColor, surface: getComputedStyle(document.body).backgroundColor }
    })
    const toastSolid = blend(parseRgba(errColors.bg), parseRgb(errColors.surface))
    const errRatio = contrast(parseRgb(errColors.fg), toastSolid)
    check(`${label} 错误提示对比度`, errRatio >= 4.5, `${errRatio.toFixed(2)}:1`)

  } catch (error) {
    check(`${label} fatal`, false, error && error.message ? String(error.message).split('\n')[0] : String(error))
  } finally {
    if (errors.length) check(`${label} 页面零报错`, false, errors.join(' | '))
    else check(`${label} 页面零报错`, true)
    await context.close()
  }
}

async function runPerfCase(browser, base) {
  // 2000 条消息的长会话：与 issue 基线同构（纯 assistant 消息 + markdown）。
  const bigRecords = []
  for (let i = 1; i <= 2000; i++) bigRecords.push(makeMessageRecord(i))
  // 380 条会话：快照给尾部 20 条，session/events 按请求的 beforeSeq 切更早的 20 条。
  const pagerRecords = []
  for (let i = 1; i <= 380; i++) pagerRecords.push(makeMessageRecord(i))
  const pagerTail = pagerRecords.slice(360)
  // 场景 4：尾部 200 条（seq 6001-6200）全是注入上下文（无可视消息），积压里
  // 每 100 条一组稀疏问答——fillViewport 曾因 measure 被 foldBack 摘掉而提前
  // 停住，积压不可达。
  const sparseAll = []
  for (let i = 5001; i <= 6200; i++) {
    const injected = i >= 6001 || i % 100 >= 3
    if (injected) {
      sparseAll.push({ event: { seq: i, type: 'user/message', time: NOW - (6200 - i) * 1000, data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: 'ctx ' + i }] } } })
    } else if (i % 100 === 1) {
      sparseAll.push({ event: { seq: i, type: 'user/message', time: NOW - (6200 - i) * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '稀疏问题 ' + i }] } } })
    } else {
      sparseAll.push({ event: { seq: i, type: 'assistant/message', time: NOW - (6200 - i) * 1000, data: { turn: Math.floor((i - 5001) / 100) + 1, step: 1, message: { content: [{ type: 'text', text: '稀疏回答 ' + i + ' 的说明内容，长度足够撑起真实高度。' }] } } } })
    }
  }
  const sessions = SESSIONS.concat([
    { sessionId: 'perf', updatedAt: NOW - 30000, blank: false, running: false, projections: { values: { title: 'Perf' } } },
    { sessionId: 'sparse', updatedAt: NOW - 10000, blank: false, running: false, projections: { values: { title: 'Sparse session' } } },
    { sessionId: 'pager', updatedAt: NOW - 20000, blank: false, running: false, projections: { values: { title: 'Pager' } } },
  ])
  const workspaces = [{ workspaceId: 'w1', title: 'Workspace', path: '/w1', sessionIds: ['s1', 's2', 'perf', 'pager'] }]

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  try {
    await page.addInitScript(installPerfProbe)
    await page.addInitScript(installStubHost, {
      sessions,
      workspaces,
      snapshots: {
        s1: SNAPSHOTS.s1,
        perf: { records: bigRecords, cursor: 2000, hasMore: false },
        pager: { records: pagerTail, cursor: 380, hasMore: true },
        sparse: { records: sparseAll, cursor: 6200, hasMore: false },
      },
      pageAll: pagerRecords.concat(sparseAll),
      pageCursor: 380,
    })
    await page.goto(base, { waitUntil: 'load' })
    await page.waitForSelector('.srow', { timeout: 5000 })

    // 场景 1：2000 事件首屏——整树重建是 5.8s 长任务，窗口化后只折叠尾部 200 条。
    await page.locator('.srow').filter({ hasText: 'Perf' }).click()
    await page.waitForSelector('.msg.assistant', { timeout: 10000 })
    await page.waitForTimeout(400)
    const first = await page.evaluate(() => ({
      msgs: document.querySelectorAll('.msg').length,
      max: window.__longtasks.length ? Math.max.apply(null, window.__longtasks) : 0,
      all: window.__longtasks.slice(),
    }))
    check('perf 2000 首屏只折叠尾部窗口', first.msgs === 200, `${first.msgs} msgs`)
    check('perf 2000 首屏长任务 ≤ 800ms', first.max <= 800, `max ${first.max}ms of [${first.all.join(', ')}]`)
    // 复核补的锚定断言：滚顶补批后，原窗口首条要贴近视口顶（CV 占位会让
    // scrollHeight 差补偿漂移，foldBack/loadOlder 量测期间挂 measure 修）。
    const anchored = await page.evaluate(() => {
      const b = document.querySelector('.chat')
      const before = [...document.querySelectorAll('.msg')]
      const firstText = before[0] ? before[0].textContent : ''
      b.scrollTop = 0
      b.dispatchEvent(new Event('scroll'))
      return new Promise((resolve) => setTimeout(() => {
        const after = [...document.querySelectorAll('.msg')]
        const idx = after.findIndex((m) => m.textContent === firstText)
        const top = idx >= 0 ? after[idx].getBoundingClientRect().top : -1
        resolve({ grew: after.length > before.length, idx, top: Math.round(top) })
      }, 300))
    })
    check('perf 补批视口锚定', anchored.grew && anchored.idx >= 20 && anchored.top >= 0 && anchored.top <= 120, `idx ${anchored.idx} top ${anchored.top}px`)

    // 场景 2：380 条会话翻页——每页 20 条前插，不再全量重放（基线 276ms）。
    // 先经返回钮回列表再进另一个会话：场景 1 停在会话页，列表行不在文档里。
    await page.click('.hd .back')
    await page.waitForSelector('.srow', { timeout: 5000 })
    await page.locator('.srow').filter({ hasText: 'Pager' }).click()
    await page.waitForSelector('.older', { timeout: 5000 })
    await page.evaluate(() => { window.__longtasks.length = 0 })
    for (let i = 1; i <= 3; i++) {
      await page.click('.older')
      await page.waitForFunction((n) => document.querySelectorAll('.msg').length >= n, 20 + i * 20)
    }
    await page.waitForTimeout(200)
    const paging = await page.evaluate(() => ({
      msgs: document.querySelectorAll('.msg').length,
      max: window.__longtasks.length ? Math.max.apply(null, window.__longtasks) : 0,
      all: window.__longtasks.slice(),
    }))
    check('perf 380 翻页三页到位', paging.msgs >= 80, `${paging.msgs} msgs`)
    check('perf 380 翻页长任务 ≤ 150ms', paging.max <= 150, `max ${paging.max}ms of [${paging.all.join(', ')}]`)

    // 场景 3：2000 chunk 同步突发——rAF 合帧让 live 气泡只写一次 DOM，无长任务
    // （二审发现：rAF/paints 计数被 scrollBottom 的逐帧 re-pin 淹没，测不到合帧；
    // 改用 MutationObserver 数日志的 DOM 写入——合帧 ≈ 个位数，无合帧 ≈ 2000+）。
    await page.evaluate(() => {
      window.__longtasks.length = 0
      window.__mut = 0
      window.__mo = new MutationObserver((muts) => {
        for (const m of muts) window.__mut += m.addedNodes.length + m.removedNodes.length + (m.type === 'characterData' ? 1 : 0)
      })
      window.__mo.observe(document.querySelector('.chat-log'), { childList: true, subtree: true, characterData: true })
      for (let i = 0; i < 2000; i++) {
        window.__dshwm.dispatch('session/event', {
          sessionId: 'pager',
          event: { seq: 5000 + i, type: 'assistant/chunk', time: Date.now(), data: { turn: 99, step: 1, chunk: { index: i, type: 'text-delta', text: '片段' + i + ' ' } } },
        })
      }
      return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 250)))
    })
    const burst = await page.evaluate(() => {
      window.__mo.disconnect()
      return {
        mut: window.__mut,
        max: window.__longtasks.length ? Math.max.apply(null, window.__longtasks) : 0,
      }
    })
    check('perf 2000 chunk 突发合帧（DOM 写入 ≤ 40）', burst.mut <= 40, `${burst.mut} dom writes`)
    check('perf 2000 chunk 突发无长任务', burst.max <= 100, `max ${burst.max}ms`)

    // 场景 4：尾部 200 条全是注入上下文（无可视消息）——fillViewport 不得提前
    // 停住。复核发现：fillViewport 外层挂的 measure 会被 foldBack 的 finally 摘掉，
    // 第二轮 while 用 CV 占位高误判「已经可滚动」，积压不可达；measure 改为只摘
    // 自己挂的层后，判定全程按真实尺寸，滚动条出现、稀疏消息折出。
    await page.click('.hd .back')
    await page.waitForSelector('.srow', { timeout: 5000 })
    await page.locator('.srow').filter({ hasText: 'Sparse' }).click()
    await page.waitForSelector('.msg', { timeout: 10000 })
    await page.waitForTimeout(400)
    const sparseState = await page.evaluate(() => {
      const b = document.querySelector('.chat')
      return { scrollH: b.scrollHeight, clientH: b.clientHeight, msgs: document.querySelectorAll('.msg').length }
    })
    check('perf 空尾窗补折出滚动条', sparseState.scrollH > sparseState.clientH, `scrollH ${sparseState.scrollH} vs clientH ${sparseState.clientH}`)
    check('perf 空尾窗折出稀疏消息', sparseState.msgs >= 10, `${sparseState.msgs} msgs`)

    check('perf console', errors.length === 0, errors.join(' | '))
  } finally {
    await context.close()
  }
}

async function runNarrowCase(browser, base) {
  // 防折行最坏条件（#46 review）：320/en/长标题/running——最挤的组合下
  // 行也必须恒为单行，可见文本与 aria-label 的逐字一致不破坏。
  const context = await browser.newContext({
    viewport: { width: 320, height: 700 },
    colorScheme: 'light',
    deviceScaleFactor: 2,
    locale: 'en-US',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  try {
    await page.addInitScript(installStubHost, {
      sessions: SESSIONS_WORST,
      workspaces: WORKSPACES_WORST,
      snapshots: {},
    })
    await page.goto(base, { waitUntil: 'load' })
    await page.waitForSelector('.srow', { timeout: 5000 })
    const probe = await page.evaluate(() => {
      const first = document.querySelector('.srow')
      const rowFit = (row) => {
        const h = (sel) => {
          const node = row.querySelector(sel)
          return node ? node.getBoundingClientRect().height : 0
        }
        return { t: h('.t'), m: h('.m'), body: h('.body') }
      }
      return {
        meta: first.querySelector('.m').textContent,
        label: first.getAttribute('aria-label'),
        bodyText: first.querySelector('.body').textContent,
        lineFit: [...document.querySelectorAll('.srow')].map(rowFit),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }
    })
    check('320 en worst 最坏数据到位', probe.meta.includes('running'), probe.meta)
    check('320 en worst 行恒单行', probe.lineFit.every((r) => r.body <= Math.max(r.t, r.m) + 2),
      JSON.stringify(probe.lineFit))
    check('320 en worst 行名一致', probe.label === probe.bodyText, `${probe.label || ''} vs ${probe.bodyText || ''}`)
    check('320 en worst 无横向溢出', probe.overflow <= 1, String(probe.overflow))
    check('320 en worst console', errors.length === 0, errors.join(' | '))
  } finally {
    await context.close()
  }
}

async function runThinkingCase(browser, base) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  try {
    await page.addInitScript(installStubHost, {
      sessions: SESSIONS,
      workspaces: WORKSPACES,
      snapshots: {},
    })
    await page.goto(`${base}#/s/s2`, { waitUntil: 'load' })
    await page.waitForSelector('.chat', { timeout: 5000 })
    await page.evaluate(() => window.__dshwm.dispatch(
      'session/event',
      { sessionId: 's2', event: { seq: 1, type: 'turn/start', time: Date.now(), data: {} } },
    ))
    await page.waitForSelector('.thinking', { timeout: 5000 })
    const thinking = await page.evaluate(() => {
      const dots = document.querySelectorAll('.thinking .dots i')
      const first = dots[0]
      const style = first ? getComputedStyle(first) : null
      return {
        text: document.querySelector('.thinking-text')?.textContent,
        dots: dots.length,
        animationName: style?.animationName,
        opacity: style?.opacity,
      }
    })
    check('390 light reduced-motion 思考占位', thinking.dots === 3 && thinking.text === '思考中…', `${thinking.dots} 点`)
    check('390 light reduced-motion 静态三点', thinking.animationName === 'none' && thinking.opacity === '0.55',
      `${thinking.animationName} / ${thinking.opacity}`)
    await page.evaluate(() => window.__dshwm.dispatch(
      'session/event',
      { sessionId: 's2', event: { seq: 2, type: 'assistant/chunk', time: Date.now(), data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'hello' } } } },
    ))
    await page.waitForTimeout(80)
    check('390 light reduced-motion 首字节回收', await page.locator('.thinking').count() === 0)
    check('390 light reduced-motion console', errors.length === 0, errors.join(' | '))
  } finally {
    await context.close()
  }
}

const chrome = chromePath()
if (!chrome) {
  console.error('Chrome/Chromium not found; set CHROME_PATH')
  process.exit(2)
}

let server
let browser
try {
  const started = await startServer()
  server = started.server
  browser = await chromium.launch({
    headless: true,
    executablePath: chrome,
    args: process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : [],
  })

  await runCase(browser, started.base, { label: '390 light', viewport: { width: 390, height: 844 }, scheme: 'light' })
  await runCase(browser, started.base, { label: '390 dark', viewport: { width: 390, height: 844 }, scheme: 'dark' })
  await runCase(browser, started.base, { label: '320 light', viewport: { width: 320, height: 700 }, scheme: 'light' })
  await runCase(browser, started.base, { label: '320 dark', viewport: { width: 320, height: 700 }, scheme: 'dark' })
  await runCase(browser, started.base, { label: '390 light empty', viewport: { width: 390, height: 844 }, scheme: 'light', empty: true })
  await runNarrowCase(browser, started.base)
  await runThinkingCase(browser, started.base)
  await runPerfCase(browser, started.base)
  await runSlashCase(browser, started.base, 'light')
  await runSlashCase(browser, started.base, 'dark')
} catch (error) {
  check('fatal', false, error && error.stack ? error.stack.split('\n')[0] : String(error))
} finally {
  if (browser) await browser.close()
  if (server) await new Promise((resolve) => server.close(resolve))
}

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) process.exitCode = 1