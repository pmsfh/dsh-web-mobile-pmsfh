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
const APP_SOURCE = fs.readFileSync(path.join(MOBILE_ROOT, 'app.js'), 'utf8')
const HAS_SVG_ICONS = APP_SOURCE.includes('function paperclipIcon')
const HAS_ROW_ARIA = APP_SOURCE.includes("row.setAttribute('aria-label'")
const HAS_SEARCH = APP_SOURCE.includes("el('input', 'search-input')")
const HAS_THINKING = APP_SOURCE.includes('function refreshThinking')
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
  }],
}

/** 在页面所有脚本之前安装桩 host。 */
function installStubHost(config) {
  window.__stub = { sent: [], ws: null, sessions: config.sessions, workspaces: config.workspaces, snapshots: config.snapshots }
  window.fetch = async (url) => {
    const u = String(url)
    let value = {}
    if (u.endsWith('/api/session/list')) value = { items: config.sessions }
    else if (u.endsWith('/api/models/catalog')) value = { groups: [] }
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
      if (frame.endpoint === 'session/follow') {
        const address = frame.payload && frame.payload.args && frame.payload.args.request && frame.payload.args.request.address
        const id = address && address.sessionId
        const records = (config.snapshots && config.snapshots[id]) || []
        setTimeout(() => this.emit(frame.streamId, {
          type: 'snapshot',
          header: { running: false },
          cursor: records.length,
          hasMore: false,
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

async function runCase(browser, base, { label, viewport, scheme, empty = false }) {
  const context = await browser.newContext({
    viewport,
    colorScheme: scheme,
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
      sessions: empty ? [] : SESSIONS,
      workspaces: empty ? [] : WORKSPACES,
      snapshots: empty ? {} : SNAPSHOTS,
    })
    await page.goto(base, { waitUntil: 'load' })
    await page.waitForSelector(empty ? '.empty' : '.srow', { timeout: 5000 })
    check(`${label} 首屏`, true, empty ? '空态' : '会话列表')
    check(`${label} 首屏无横向溢出`, (await overflow(page)) <= 1)
    // #41-3：列表页的 landmark（banner/search/main）。
    if (!empty) {
      const lm = await page.evaluate(() => ({
        hd: document.querySelector('.hd') && document.querySelector('.hd').getAttribute('role'),
        search: document.querySelector('.search-row') && document.querySelector('.search-row').getAttribute('role'),
        list: document.querySelector('.list') && document.querySelector('.list').getAttribute('role'),
      }))
      check(`${label} 列表地标`, lm.hd === 'banner' && lm.search === 'search' && lm.list === 'main', JSON.stringify(lm))
    }

    if (HAS_ROW_ARIA && !empty) {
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

    if (HAS_SEARCH && !empty) {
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
      if (HAS_SVG_ICONS) {
        check(`${label} 空态图标`, await page.locator('.empty .big svg').count() === 1)
      } else {
        skip(`${label} 空态图标`, '当前源码还没有 SVG 图标')
      }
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

    if (HAS_SVG_ICONS) {
      const attachIcon = await page.evaluate(() => {
        const node = document.querySelector('.c-attach svg')
        if (!node) return null
        const box = node.getBoundingClientRect()
        return { width: box.width, height: box.height }
      })
      check(`${label} 附件按钮图标`, !!attachIcon && attachIcon.width > 0 && attachIcon.height > 0,
        attachIcon ? `${attachIcon.width}x${attachIcon.height}` : 'missing')
    } else {
      skip(`${label} 附件按钮图标`, '当前源码还没有 SVG 图标')
    }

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
    if (HAS_SVG_ICONS) {
      check(`${label} 附件面板图标`, attach.svgCount === attach.count && attach.svgMin > 0, `${attach.svgCount}/${attach.count} 行有 SVG`)
    } else {
      skip(`${label} 附件面板图标`, '当前源码还没有 SVG 图标')
    }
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

    if (HAS_THINKING) {
      await page.evaluate(() => window.__dshwm.dispatch(
        'session/event',
        { sessionId: 's1', event: { seq: 100, type: 'turn/start', time: Date.now(), data: {} } },
      ))
      await page.waitForTimeout(120)
      check(`${label} 有历史后的新回合思考占位`, await page.locator('.thinking').count() === 1)
    } else {
      skip(`${label} 有历史后的新回合思考占位`, '当前源码还没有思考占位')
    }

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

    check(`${label} console`, errors.length === 0, errors.join(' | '))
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
  if (!HAS_THINKING) {
    skip('390 light thinking', '当前源码还没有思考占位')
    return
  }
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
} catch (error) {
  check('fatal', false, error && error.stack ? error.stack.split('\n')[0] : String(error))
} finally {
  if (browser) await browser.close()
  if (server) await new Promise((resolve) => server.close(resolve))
}

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) process.exitCode = 1