#!/usr/bin/env node
/**
 * Release smoke against a real DSH instance (manual, never in CI).
 *
 * Required env:
 *   DSH_URL      e.g. https://example.com
 *   DSH_USER     login user
 *   DSH_PASS     login password
 * Optional:
 *   DSH_SESSION_ID   open this session directly (needed when the list is empty)
 *   DSH_SEND_MESSAGE=1  send one real prompt (costs model tokens)
 *   DSH_UPLOAD=1     upload one small temp file to the current session (mutates it)
 *   DSH_DOWNLOAD=1   click the first workspace file and verify the toast (downloads it)
 *   CHROME_PATH      Chrome/Chromium executable (default: common Linux paths)
 *   CHROME_NO_SANDBOX=1  add --no-sandbox
 *
 * Exit code 0 = all checks passed, 1 = failure, 2 = missing setup.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright-core'

const BASE = (process.env.DSH_URL || '').replace(/\/+$/, '')
const USER = process.env.DSH_USER || ''
const PASS = process.env.DSH_PASS || ''
const SESSION_ID = process.env.DSH_SESSION_ID || ''
const SEND_MESSAGE = process.env.DSH_SEND_MESSAGE === '1'
const UPLOAD = process.env.DSH_UPLOAD === '1'
const DOWNLOAD = process.env.DSH_DOWNLOAD === '1'

const chromeCandidates = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean)
const chromePath = chromeCandidates.find((candidate) => fs.existsSync(candidate))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

function mobileContext(browser, storageState, locale, options = {}) {
  const contextOptions = {
    viewport: { width: options.width || 390, height: options.height || 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    locale,
    storageState,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  }
  if (options.colorScheme) contextOptions.colorScheme = options.colorScheme
  if (options.reducedMotion) contextOptions.reducedMotion = options.reducedMotion
  return browser.newContext(contextOptions)
}

async function login(page) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
  if (!page.url().includes('/auth/login')) return
  await page.fill('input[name="username"]', USER)
  await page.fill('input[name="password"]', PASS)
  await page.click('button[type="submit"]')
  await page.waitForURL((url) => !url.pathname.startsWith('/auth/login'), { timeout: 20000 }).catch(() => {})
  if (page.url().includes('/auth/login')) throw new Error('login failed; still on /auth/login')
}

async function openList(page) {
  await page.goto(`${BASE}/dsh-web-mobile-pmsfh/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#app', { timeout: 15000 })
  await page.waitForFunction(
    () => !!document.querySelector('.srow, .ws-group, .empty, .err'),
    null,
    { timeout: 15000 },
  )
  if (await page.locator('.err').count()) throw new Error(`list error: ${await page.locator('.err').innerText()}`)
  const rows = await page.locator('.srow').count()
  const groups = await page.locator('.ws-group').count()
  check('list renders', rows > 0 || groups > 0 || (await page.locator('.empty').count()) > 0, `${rows} rows / ${groups} groups`)
}

async function openChat(page) {
  if (SESSION_ID) {
    await page.goto(`${BASE}/dsh-web-mobile-pmsfh/#/s/${encodeURIComponent(SESSION_ID)}`, { waitUntil: 'domcontentloaded' })
  } else {
    if ((await page.locator('.srow').count()) === 0) {
      throw new Error('no visible session; set DSH_SESSION_ID')
    }
    await page.locator('.srow').first().click()
  }
  await page.waitForSelector('.chat, .err', { timeout: 15000 })
  if (await page.locator('.err').count()) throw new Error(`chat error: ${await page.locator('.err').innerText()}`)
  await page.waitForSelector('.chat', { timeout: 15000 })
  const messages = await page.locator('.msg').count()
  check('chat renders', true, `${messages} messages`)
}

async function checkFontSheet(page) {
  const menu = page.locator('.hd button[aria-label="设置"]')
  if (!(await menu.count())) {
    check('font sheet', false, 'header settings menu missing')
    return
  }
  const readSize = () => page.evaluate(() => {
    const node = document.querySelector('.srow .t, .ws-name')
    return node ? getComputedStyle(node).fontSize : ''
  })
  // 字体变更/复位是同步 CSS 变量更新，但真实浏览器可能还在上一帧；
  // 不靠固定 80ms 猜，等到目标字号真正落到元素上再读。
  const readSizeWhen = async (want, different) => {
    await page.waitForFunction(({ want, different }) => {
      const node = document.querySelector('.srow .t, .ws-name')
      if (!node) return false
      const size = getComputedStyle(node).fontSize
      return different ? size !== want : size === want
    }, { want, different }, { timeout: 5000 }).catch(() => {})
    return readSize()
  }
  const before = await readSize()
  if (!before) {
    check('font sheet', true, 'no list text to measure')
    return
  }
  await menu.click()
  await page.waitForSelector('.sheet .sheet-item.si-row', { timeout: 5000 })
  await page.locator('.sheet .sheet-item.si-row').first().click()
  await page.waitForSelector('.fs-step-btn', { timeout: 5000 })
  // 从默认 14px 起步再 +3 到 17px：不依赖本机存档当前是哪一档。
  await page.locator('.fs-reset').click()
  const base = await page.evaluate(() => getComputedStyle(document.querySelector('.srow .t, .ws-name')).fontSize)
  const plus = page.locator('.fs-step-btn[data-step="1"]')
  await plus.click()
  await plus.click()
  await plus.click()
  const after = await readSizeWhen(base, true)
  await page.locator('.fs-reset').click()
  const reset = await readSizeWhen(after, true)
  check('font sheet', after !== base && reset === base, `${base} -> ${after} -> ${reset}`)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(60)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})
}

async function checkWorkspaceSheet(page) {
  const head = page.locator('.ws-head').first()
  if (!(await head.count())) {
    check('workspace sheet', true, 'no workspace group')
    return
  }
  await head.evaluate((node) => {
    const touch = new Event('touchstart', { bubbles: true })
    Object.defineProperty(touch, 'touches', { value: [{ clientX: 10, clientY: 10 }] })
    node.dispatchEvent(touch)
  })
  await page.waitForTimeout(700)
  try {
    await page.waitForSelector('.sheet', { timeout: 5000 })
  } catch (error) {
    check('workspace sheet', false, 'sheet did not open')
    return
  }
  const text = await page.locator('.sheet').innerText()
  check('workspace sheet',
    /重命名工作区|Rename workspace/.test(text) && /删除工作区|Delete workspace/.test(text),
    text.slice(0, 80))
  await page.keyboard.press('Escape')
  await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})
}

async function checkAttachmentSheet(page) {
  const attach = page.locator('.c-attach')
  if (!(await attach.count())) {
    check('attachment sheet', false, 'attach button missing')
    return
  }
  await attach.click()
  await page.waitForSelector('.sheet', { timeout: 5000 })
  const rows = page.locator('.sheet .sheet-item')
  const count = await rows.count()
  check('attachment sheet', count >= 2, `${count} rows`)

  if (UPLOAD) {
    const upload = rows.filter({ hasText: /添加附件|Add attachment/ }).first()
    if (!(await upload.count())) {
      check('upload', false, 'upload row missing')
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'))
      const file = path.join(dir, 'release-smoke.txt')
      fs.writeFileSync(file, 'release smoke upload\n')
      try {
        // 本会话可能已有同名/其他附件：先记数量，回包后必须新增一枚，
        // 不能只靠“页面里存在这个名字”判断（release-smoke.txt 可重复使用）。
        const beforeChips = await page.locator('.c-chip').count()
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 5000 }),
          upload.click(),
        ])
        await chooser.setFiles(file)
        await page.waitForFunction((before) => {
          const chips = [...document.querySelectorAll('.c-chip')]
          return chips.length > before && chips.some((node) => /release-smoke\.txt/.test(node.textContent || ''))
        }, beforeChips, { timeout: 30000 })
        check('upload', true, 'attachment chip rendered')
      } catch (error) {
        check('upload', false, error.message)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
    if (!(await page.locator('.sheet').count())) {
      await attach.click()
      await page.waitForSelector('.sheet', { timeout: 5000 })
    }
  }

  const download = page.locator('.sheet .sheet-item').filter({ hasText: /下载工作区文件|Download workspace file/ }).first()
  if (!(await download.count())) {
    check('download sheet', false, 'download row missing')
    await page.keyboard.press('Escape')
    return
  }
  await download.click()
  await page.waitForSelector('.sheet', { timeout: 5000 })
  // 列表回包前是 loading 占位（.sheet-empty）：先等它不再是「加载中」，再在一次
  // evaluate 里一起数——两次 locator 计数之间被回包换页会偶发 0 files / 0 empty。
  await page.waitForFunction(() => {
    const empty = document.querySelector('.sheet-empty')
    return !empty || !/Loading|加载中/.test(empty.textContent || '')
  }, null, { timeout: 15000 })
  const counts = await page.evaluate(() => ({
    files: document.querySelectorAll('.sheet .sheet-item').length,
    empties: document.querySelectorAll('.sheet-empty').length,
  }))
  const files = counts.files
  const empties = counts.empties
  check('download sheet', files > 0 || empties > 0, `${files} files / ${empties} empty`)
  if (DOWNLOAD && files > 0) {
    // 旧 toast 可能还在复用同一个节点：先清掉，避免读取上一次的文案。
    await page.evaluate(() => { const oldToast = document.querySelector('.mtoast'); if (oldToast) oldToast.remove() })
    await page.locator('.sheet .sheet-item').first().click()
    await page.waitForSelector('.mtoast', { timeout: 10000 })
    const toast = await page.locator('.mtoast').innerText()
    check('download start', /开始下载|Download started/.test(toast), toast)
  } else {
    await page.keyboard.press('Escape')
    await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})
  }
}

async function checkQuestionModal(page) {
  let submitted = null
  const resultRoute = /\/api\/\$events\/result$/
  await page.route(resultRoute, async (route) => {
    try { submitted = route.request().postDataJSON() } catch (e) { submitted = null }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ result: { ok: true, value: {} } }),
    })
  })
  try {
    await page.evaluate(() => {
      const sessionId = location.hash.split('/').pop()
      window.__dshwm.dispatch(
        'user-questions/request',
        {
          questions: [{
            id: 'q1',
            header: 'Release smoke',
            question: 'Pick one',
            options: [{ label: 'A' }, { label: 'B' }],
          }],
        },
        { clientId: 'release-smoke', eventId: 'release-smoke-question', agentId: sessionId },
      )
    })
    await page.waitForSelector('.q-opt', { timeout: 5000 })
    const submit = page.locator('.sheet-actions .btn-primary')
    check('question modal', await submit.isDisabled(), 'submit starts disabled')
    await page.locator('.q-opt').first().click()
    check('question submit enabled', !(await submit.isDisabled()))
    await submit.click()
    await page.waitForTimeout(200)
    const answers = submitted && submitted.payload && submitted.payload.args
      && submitted.payload.args.outcome && submitted.payload.args.outcome.value
      && submitted.payload.args.outcome.value.answers
    check('question submit payload',
      Array.isArray(answers) && answers[0] && answers[0].selected[0] === 'A',
      JSON.stringify(answers))
  } finally {
    await page.unroute(resultRoute).catch(() => {})
  }
}
async function checkModelSheet(page) {
  await page.locator('.hd-model').click()
  await page.waitForSelector('.sheet', { timeout: 10000 })
  await page.waitForFunction(() => {
    const empty = document.querySelector('.sheet-empty')
    return !empty || !/Loading|加载中/.test(empty.textContent || '')
  }, null, { timeout: 15000 })
  const error = await page.locator('.model-err').count()
  const choices = await page.locator('.sheet-sec, .sheet-item').count()
  check('model sheet', error === 0 && choices > 0, `${choices} model rows`)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})
}

async function checkApprovalModal(page) {
  await page.evaluate(() => {
    const sessionId = location.hash.split('/').pop()
    window.__dshwm.dispatch(
      'approval/request',
      { toolName: 'terminal_send', reason: 'release smoke' },
      { clientId: 'release-smoke', eventId: 'release-smoke-approval', agentId: sessionId },
    )
  })
  await page.waitForSelector('.ap-tool', { timeout: 5000 })
  const tool = await page.locator('.ap-tool').innerText()
  check('approval modal', tool === 'terminal_send', tool)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.sheet', { state: 'detached', timeout: 5000 }).catch(() => {})
}

async function checkLanguage(browser, storageState, locale, expectedLang, expectedHeading, options = {}) {
  const context = await mobileContext(browser, storageState, locale, options)
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  try {
    await page.goto(`${BASE}/dsh-web-mobile-pmsfh/`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.hd h1', { timeout: 15000 })
    const lang = await page.evaluate(() => document.documentElement.lang)
    const heading = await page.locator('.hd h1').innerText()
    const title = await page.title()
    check(`language ${locale}`, lang === expectedLang && heading === expectedHeading, `${lang} / ${heading} / ${title}`)
    const metrics = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    }))
    check(`language ${locale} layout`, metrics.overflow <= 1, `${metrics.overflow}px overflow`)
    if (options.colorScheme === 'dark') check(`language ${locale} dark`, metrics.dark)
    if (options.reducedMotion === 'reduce') check(`language ${locale} reduced-motion`, metrics.reduced)
    check(`language ${locale} console`, errors.length === 0, errors.join(' | '))
  } finally {
    await context.close()
  }
}

if (!BASE || !USER || !PASS) {
  console.error('Missing DSH_URL / DSH_USER / DSH_PASS')
  process.exit(2)
}
if (!chromePath) {
  console.error('Chrome/Chromium not found; set CHROME_PATH')
  process.exit(2)
}

let browser
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    args: process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : [],
  })

  const context = await mobileContext(browser, undefined, 'zh-CN')
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  const badResponses = []
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    // 0.2.2 宿主没有 models/catalog，客户端会先探测新端点拿到 404 再回退；
    // 这条资源 404 由 responses clean 单独核对，不当作 JS 错误。
    if (/Failed to load resource: the server responded with a status of 404/.test(message.text())) return
    errors.push(message.text())
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  page.on('response', (response) => {
    const expectedProbe = response.status() === 404 && response.url().includes('/api/models/catalog')
    if (response.status() >= 400 && !/\/favicon\.ico$/.test(response.url()) && !expectedProbe) {
      badResponses.push(`${response.status()} ${response.url()}`)
    }
  })

  await login(page)
  errors.length = 0
  badResponses.length = 0

  await openList(page)
  await checkFontSheet(page)
  await checkWorkspaceSheet(page)
  let chatReady = false
  try {
    await openChat(page)
    chatReady = true
  } catch (error) {
    check('chat renders', false, error.message)
  }
  if (chatReady) {
    await checkAttachmentSheet(page)
    await checkQuestionModal(page)
    await checkModelSheet(page)
    await checkApprovalModal(page)
    if (SEND_MESSAGE) {
      // 历史里本来就有 assistant 消息时，length > 0 会在点击前成立。
      // 以点击前的数量为基线，必须出现一条新的助手消息才算发送/回复成功。
      const beforeAssistant = await page.locator('.msg.assistant').count()
      await page.fill('.c-input', 'release smoke ping')
      await page.click('.c-send')
      await page.waitForFunction(
        (before) => document.querySelectorAll('.msg.assistant').length > before,
        beforeAssistant,
        { timeout: 90000 },
      )
      check('chat send', true, `${beforeAssistant} -> ${await page.locator('.msg.assistant').count()}`)
    }
  }

  check('console clean', errors.length === 0, errors.join(' | '))
  check('responses clean', badResponses.length === 0, badResponses.join(' | '))

  const storageState = await context.storageState()
  await checkLanguage(browser, storageState, 'zh-CN', 'zh-CN', '会话')
  await checkLanguage(browser, storageState, 'en-US', 'en', 'Sessions')
  await checkLanguage(browser, storageState, 'zh-CN', 'zh-CN', '会话', { width: 320, height: 700 })
  await checkLanguage(browser, storageState, 'en-US', 'en', 'Sessions', { colorScheme: 'dark' })
  await checkLanguage(browser, storageState, 'zh-CN', 'zh-CN', '会话', { reducedMotion: 'reduce' })
} catch (error) {
  check('fatal', false, error.message)
} finally {
  if (browser) await browser.close()
}

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) process.exitCode = 1
