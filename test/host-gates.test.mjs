// 门禁识别与页面标记：宿主按已加载的门禁插件给 <html data-gate> 打标，页面再按
// 这张表选登出/登录接口；未识别时页面隐藏退出入口。这里钉住包名→id 映射、
// 启用态判断、回退探测与 HTML 标记/ETag，避免以后加门禁时改坏。
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'
import { GATE_PACKAGES, detectGate, markGate } from '../lib/gates.js'

function loaderOf(entries) {
  return { entries: () => entries }
}

function ctxWith({ entries, auth } = {}) {
  return {
    get(name) {
      if (name === 'loader') return entries === undefined ? undefined : loaderOf(entries)
      if (name === 'auth') return auth
      return undefined
    },
  }
}

const active = (name) => ({ options: { name }, disabled: false, fiber: { state: 2 } })

test('each known gate package maps to its gate id and is detected only when active', () => {
  for (const [pkg, id] of GATE_PACKAGES) {
    assert.equal(detectGate(ctxWith({ entries: [active(pkg)] })), id, pkg)
    // 停用的入口不算。
    assert.equal(detectGate(ctxWith({ entries: [{ ...active(pkg), disabled: true }] })), '', `${pkg} disabled`)
    // 仍在加载或加载失败的入口不算。
    assert.equal(detectGate(ctxWith({ entries: [{ ...active(pkg), fiber: { state: 0 } }] })), '', `${pkg} pending`)
    assert.equal(detectGate(ctxWith({ entries: [{ ...active(pkg), fiber: { state: 3 } }] })), '', `${pkg} failed`)
  }
})

test('detection skips unrelated entries and picks the loaded gate', () => {
  const entries = [
    { options: { name: 'dsh-web-mobile-pmsfh' }, disabled: false, fiber: { state: 2 } },
    { options: { name: 'dsh-auth-gate' }, disabled: true, fiber: { state: 2 } },
    active('@islibaodong/dsh-login'),
  ]
  assert.equal(detectGate(ctxWith({ entries })), 'dsh-login')
})

test('survives a loader-less host by probing the auth-gate service', () => {
  const auth = { gate: { decide: () => ({ deny: { redirect: '/auth/login' } }) } }
  assert.equal(detectGate(ctxWith({ auth })), 'auth-gate')
  assert.equal(detectGate(ctxWith({ auth: { gate: {} } })), '')
  assert.equal(detectGate(ctxWith({})), '')
  // 抛错的 loader 不把请求带崩，仍可回退。
  const broken = { get(name) { if (name === 'loader') throw new Error('no loader'); if (name === 'auth') return auth; return undefined } }
  assert.equal(detectGate(broken), 'auth-gate')
})

test('markGate stamps the html element once and rejects malformed ids', () => {
  const html = '<!doctype html><html lang="zh-CN"><body>hi</body></html>'
  assert.equal(markGate(html, 'auth-gate'), '<!doctype html><html lang="zh-CN" data-gate="auth-gate"><body>hi</body></html>')
  // 重复调用不叠加属性。
  assert.equal(markGate(markGate(html, 'auth-gate'), 'dsh-login'), '<!doctype html><html lang="zh-CN" data-gate="dsh-login"><body>hi</body></html>')
  // 空值、非法字符与非 html 标签不动原文。
  assert.equal(markGate(html, ''), html)
  assert.equal(markGate(html, 'bad id"'), html)
  assert.equal(markGate('<div>no html</div>', 'auth-gate'), '<div>no html</div>')
})

function htmlHarness(entries) {
  const routes = new Map()
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
    effect(fn) { return fn() },
    get(name) {
      if (name === 'connection') return { admit: () => ({ peer: {} }) }
      if (name === 'loader') return loaderOf(entries)
      return undefined
    },
  }
  apply(ctx)
  const handler = routes.get('/dsh-web-mobile-pmsfh/')
  assert.ok(handler)
  return async function call(acceptLanguage = 'en-US,en;q=0.9', ifNoneMatch) {
    const headers = { 'accept-language': acceptLanguage }
    if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch
    const req = { headers }
    let status = 0
    let outHeaders = {}
    let body = ''
    const res = {
      writeHead(code, values) { status = code; outHeaders = values },
      end(value) { body = value === undefined ? '' : Buffer.from(value).toString('utf8') },
    }
    await handler(req, res, {})
    return { status, headers: outHeaders, body }
  }
}

test('the HTML route carries the detected gate and its ETag follows the gate', async () => {
  const entries = [active('dsh-auth-gate')]
  const call = htmlHarness(entries)

  const en = await call()
  assert.equal(en.status, 200)
  assert.match(en.body, /<html lang="en" data-gate="auth-gate">/)

  // 同一门禁重复请求仍是 304。
  const cached = await call('en-US,en;q=0.9', en.headers.etag)
  assert.equal(cached.status, 304)

  // 门禁换了一家：标记与 ETag 都要跟着变，旧 ETag 不能返回 304。
  entries.splice(0, entries.length, active('@islibaodong/dsh-login'))
  const switched = await call('en-US,en;q=0.9', en.headers.etag)
  assert.equal(switched.status, 200)
  assert.match(switched.body, /<html lang="en" data-gate="dsh-login">/)
  assert.notEqual(switched.headers.etag, en.headers.etag)
})

test('no detectable gate leaves the HTML unmarked (page hides sign-out)', async () => {
  const call = htmlHarness([])
  const res = await call('zh-CN')
  assert.doesNotMatch(res.body, /data-gate=/)
  assert.match(res.body, /<html lang="zh-CN">/)
})
