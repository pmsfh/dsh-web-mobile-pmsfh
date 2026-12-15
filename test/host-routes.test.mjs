// 宿主路由防线：鉴权失败、方法限制、静态缓存与安全响应头。这些路径此前
// 只靠手工探针，401/403/503、裸路径 302 与 304 都没有自动化覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, serveAsset } from '../lib/index.js'

// admitImpl 缺省给 { peer }：DSH 0.2.2 的 connection.admit 放行时就是这个形态。
function createHarness(admitImpl = () => ({ peer: {} }), ctxExtra = {}, gate = undefined) {
  const routes = new Map()
  /** @type {{ path: string, auth?: string }[]} */
  const specs = []
  const warnings = []
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        specs.push(route)
        return () => {}
      },
    },
    effect(fn) {
      return fn()
    },
    get(name) {
      if (name === 'connection') return { admit: admitImpl }
      if (name === 'auth') return gate
      return undefined
    },
    logger: { warn(message) { warnings.push(String(message)) } },
    ...ctxExtra,
  }
  apply(ctx)
  return { routes, specs, warnings }
}

// 与 node:http 一致的 mock：writeHead 之后 headersSent 为真，记录每次调用。
function createResponse(overrides = {}) {
  let status = 0
  const outHeaders = {}
  let body = Buffer.alloc(0)
  const writes = []
  const res = {
    headersSent: false,
    writeHead(code, values) {
      writes.push(code)
      status = code
      Object.assign(outHeaders, values || {})
      res.headersSent = true
    },
    end(value) {
      body = value === undefined ? Buffer.alloc(0) : Buffer.from(value)
    },
    ...overrides,
  }
  return { res, result: () => ({ status, headers: outHeaders, body: body.toString('utf8'), writes }) }
}

async function call(handler, { method = 'GET', headers = {}, peer, res: resOverride } = {}) {
  const { res, result } = createResponse(resOverride ? { ...resOverride } : {})
  const req = { method, headers }
  // 宿主第三参：DSH 0.2.3+ 传已放行的 Peer，0.2.2 不传。
  await handler(req, res, peer)
  return result()
}

const paths = (routes) => [...routes.keys()]
const handlerOf = (routes, path) => /** @type {any} */ (routes.get(path))

test('every plugin route rejects unauthenticated and untrusted requests', async () => {
  const unauth = createHarness(() => ({ rejection: 401 }))
  const untrusted = createHarness(() => ({ rejection: 403 }))
  for (const path of paths(unauth.routes)) {
    const a = await call(handlerOf(unauth.routes, path))
    const b = await call(handlerOf(untrusted.routes, path))
    assert.equal(a.status, 401, `${path} should be 401`)
    assert.equal(a.body, 'unauthorized', `${path} 401 body`)
    assert.equal(a.headers['x-content-type-options'], 'nosniff')
    assert.equal(a.headers['cache-control'], 'no-store', 'denials are never cached')
    assert.equal(b.status, 403, `${path} should be 403`)
    assert.equal(b.body, 'forbidden', `${path} 403 body`)
    assert.equal(b.headers['cache-control'], 'no-store')
    // 鉴权拒绝不是宿主故障，不该进日志。
    assert.deepEqual(unauth.warnings, [])
    assert.deepEqual(untrusted.warnings, [])
  }
})

test('a rejection the host could not verify is answered in the host\'s own words', async () => {
  // DSH 自带登录门在 503 时写 authentication unavailable，插件回退路径保持一致。
  const broken = createHarness(() => ({ rejection: 503 }))
  const res = await call(handlerOf(broken.routes, '/dsh-web-mobile-pmsfh/app.js'))
  assert.equal(res.status, 503)
  assert.equal(res.body, 'authentication unavailable')
  assert.equal(res.headers['cache-control'], 'no-store')
})

test('every route spells out the login gate instead of relying on the host default', () => {
  const { specs } = createHarness()
  assert.equal(specs.length, 6)
  const pageEntries = ['/dsh-web-mobile-pmsfh', '/dsh-web-mobile-pmsfh/']
  for (const spec of specs) {
    if (pageEntries.includes(spec.path)) assert.equal(typeof spec.auth, 'function', `${spec.path} auth`)
    else assert.equal(spec.auth, 'required', `${spec.path} auth`)
  }
})

test('page entries let a mounted login gate redirect unauthenticated navigations', () => {
  // DSH 0.3 路由级鉴权：required 会在宿主层直接 401，门禁守卫轮不到。顶层导航
  // 降级 anonymous 后，宿主把请求交给门禁包住的 handler，由门禁 302 到登录页。
  const gate = { gate: { decide: () => ({ deny: { redirect: '/auth/login' } }) } }
  const { specs } = createHarness(undefined, {}, gate)
  const nav = { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }
  const pageEntries = ['/dsh-web-mobile-pmsfh', '/dsh-web-mobile-pmsfh/']
  for (const path of pageEntries) {
    const spec = specs.find((s) => s.path === path)
    assert.equal(spec.auth(nav), 'anonymous', path)
    assert.equal(spec.auth({ headers: { 'sec-fetch-mode': 'navigate' } }), 'anonymous', `${path} mode only`)
    assert.equal(spec.auth({ headers: { 'sec-fetch-dest': 'document' } }), 'anonymous', `${path} dest only`)
    // 子资源、fetch、curl 与上传都不是导航，维持 required。
    assert.equal(spec.auth({ headers: {} }), 'required', `${path} no headers`)
    assert.equal(spec.auth({ headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } }), 'required', `${path} cors`)
  }
  for (const spec of specs.filter((s) => !pageEntries.includes(s.path))) {
    assert.equal(spec.auth, 'required', `${spec.path} stays required`)
  }
})

test('page entries keep required without a login gate', () => {
  // 没有门禁（或 auth 服务不是已知形状）时不能把页面入口降级成匿名。
  const nav = { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }
  for (const gate of [undefined, {}, { gate: {} }, { gate: { decide: 'not a function' } }]) {
    const { specs } = createHarness(undefined, {}, gate)
    const spec = specs.find((s) => s.path === '/dsh-web-mobile-pmsfh/')
    assert.equal(spec.auth(nav), 'required')
  }
})

test('a host-admitted Peer skips the manual admission check on every route', async () => {
  // DSH 0.2.3+：WebServer 已在 handler 前鉴权并传入 Peer，connection.admit 此时
  // 不可用（未注入 connection.authentication 会抛错），必须跳过。
  let admitCalls = 0
  const { routes } = createHarness(() => { admitCalls++; throw new Error('cannot get property "connection.authentication" without inject') })
  const peer = { signal: { aborted: false } }
  for (const path of paths(routes)) {
    const res = await call(handlerOf(routes, path), { peer })
    assert.notEqual(res.status, 401, `${path} should pass`)
    assert.notEqual(res.status, 503, `${path} should pass`)
  }
  assert.equal(admitCalls, 0)
  const page = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/'), { peer })
  assert.equal(page.status, 200)
  assert.match(page.body, /<html lang="/)
  const bare = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh'), { peer })
  assert.equal(bare.status, 302)
  assert.equal(bare.headers.location, '/dsh-web-mobile-pmsfh/')
  const post = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js'), { peer, method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET, HEAD')
  assert.equal(post.body, 'method not allowed')
  assert.equal(admitCalls, 0)
})

test('with a mounted login gate the guarded handler serves the page without a Peer', async () => {
  // 门禁存在时顶层导航被 pageAuth 降级为 anonymous：宿主不认证也不传 Peer，
  // 但请求已经过门禁守卫（未登录会被 302）。此时不能再调 connection.admit：
  // 0.3 上未注入 connection.authentication 会抛错，把页面打成 503。
  const gate = { gate: { decide: () => 'allow' } }
  let admitCalls = 0
  const { routes } = createHarness(() => {
    admitCalls++
    throw new Error('cannot get property "connection.authentication" without inject')
  }, {}, gate)
  const page = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/'))
  assert.equal(page.status, 200)
  assert.match(page.body, /<html lang="/)
  const bare = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh'))
  assert.equal(bare.status, 302)
  assert.equal(bare.headers.location, '/dsh-web-mobile-pmsfh/')
  assert.equal(admitCalls, 0)
})

test('without a Peer every route still goes through the manual admission check', async () => {
  // DSH 0.2.2：handler 只收 (req, res)，登录门完全靠 connection.admit。
  let admitCalls = 0
  const { routes } = createHarness(() => { admitCalls++; return { peer: {} } })
  for (const path of paths(routes)) {
    const res = await call(handlerOf(routes, path))
    assert.notEqual(res.status, 401, `${path} should pass`)
    assert.notEqual(res.status, 503, `${path} should pass`)
  }
  assert.equal(admitCalls, routes.size)
})

test('the connection service may also come straight from the context', async () => {
  // 没有 ctx.get（或它不是函数）时读 ctx.connection，两条取法等价。
  const { routes } = createHarness(undefined, {
    get: undefined,
    connection: { admit: () => ({ rejection: 401 }) },
  })
  const res = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js'))
  assert.equal(res.status, 401)
  assert.equal(res.body, 'unauthorized')
})

test('auth service failure is fail-closed on every route and says why in the log', async () => {
  const { routes, warnings } = createHarness(() => { throw new Error('connection down') })
  for (const path of paths(routes)) {
    const res = await call(handlerOf(routes, path))
    assert.equal(res.status, 503, `${path} should be 503`)
    assert.equal(res.body, 'authentication unavailable')
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.equal(res.headers['cache-control'], 'no-store')
  }
  // 六条路由同一个错误：日志只记一次。
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /admission check failed, answering 503/)
  assert.match(warnings[0], /connection down/)
})

test('an admission answer without peer or rejection is not waved through', async () => {
  // connection.admit 的契约是 { peer } 或 { rejection }；其余形态（null、非对象、
  // 空对象、抛非 Error）都按「无法核实」处理成 503，并进日志。
  const shapes = [
    [() => null, 'null'],
    [() => undefined, 'undefined'],
    [() => ({}), 'empty object'],
    [() => 42, 'number'],
    [() => 'ok', 'string'],
  ]
  for (const [impl, label] of shapes) {
    const { routes, warnings } = createHarness(impl)
    const res = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/'))
    assert.equal(res.status, 503, `${label} should be 503`)
    assert.equal(warnings.length, 1, `${label} is logged`)
    assert.match(warnings[0], /neither a peer nor a rejection/, label)
  }
  const thrownString = createHarness(() => { throw 'plain text failure' })
  const res = await call(handlerOf(thrownString.routes, '/dsh-web-mobile-pmsfh/'))
  assert.equal(res.status, 503)
  assert.match(thrownString.warnings[0], /plain text failure/)
})

test('a missing connection service is fail-closed too', async () => {
  const missing = createHarness(undefined, { get: () => undefined })
  const notFn = createHarness('not a function')
  for (const { routes, warnings } of [missing, notFn]) {
    const res = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js'))
    assert.equal(res.status, 503)
    assert.equal(res.body, 'authentication unavailable')
    assert.match(warnings[0], /connection service unavailable/)
  }
})

test('logging is best effort: no logger or a throwing logger never changes the answer', async () => {
  for (const ctxExtra of [{ logger: undefined }, { logger: { warn() { throw new Error('logger down') } } }]) {
    const { routes } = createHarness(() => { throw new Error('connection down') }, ctxExtra)
    const res = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/'))
    assert.equal(res.status, 503)
    assert.equal(res.body, 'authentication unavailable')
  }
})

test('the log throttle is per message: same error once a minute, a different one at once', async () => {
  let impl = () => { throw new Error('first failure') }
  const { routes, warnings } = createHarness(() => impl())
  const handler = handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js')
  await call(handler)
  await call(handler)
  assert.equal(warnings.length, 1, 'the same error is not repeated')
  impl = () => { throw new Error('second failure') }
  await call(handler)
  await call(handler)
  assert.equal(warnings.length, 2, 'a new error is logged once')
  assert.match(warnings[0], /first failure/)
  assert.match(warnings[1], /second failure/)
})

test('bare path redirects for GET and HEAD only', async () => {
  const { routes } = createHarness()
  const handler = handlerOf(routes, '/dsh-web-mobile-pmsfh')
  const get = await call(handler)
  assert.equal(get.status, 302)
  assert.equal(get.headers.location, '/dsh-web-mobile-pmsfh/')

  const head = await call(handler, { method: 'HEAD' })
  assert.equal(head.status, 302)

  const post = await call(handler, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET, HEAD')
  assert.equal(post.headers['x-content-type-options'], 'nosniff')
})

test('a request without a method is read as GET', async () => {
  const { routes } = createHarness()
  // call() 的缺省值只补 undefined，这里传 null 才真的走到 req.method 缺省分支。
  const res = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js'), { method: null })
  assert.equal(res.status, 200)
})

test('write methods are rejected on every asset route', async () => {
  const { routes } = createHarness()
  for (const path of paths(routes)) {
    const res = await call(handlerOf(routes, path), { method: 'POST' })
    assert.equal(res.status, 405, `${path} should be 405`)
    assert.equal(res.headers.allow, 'GET, HEAD')
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.body, 'method not allowed')
  }
})

test('static assets carry nosniff, an ETag, a Content-Length and the expected cache policy', async () => {
  const { routes } = createHarness()
  const app = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js'))
  assert.equal(app.status, 200)
  assert.match(app.headers['content-type'], /javascript/)
  assert.equal(app.headers['cache-control'], 'no-cache')
  assert.equal(app.headers['x-content-type-options'], 'nosniff')
  assert.ok(app.headers.etag)
  // 显式 writeHead 后 Node 不再自动补长度：必须自己写，否则走 chunked。
  assert.equal(app.headers['content-length'], String(Buffer.byteLength(app.body, 'utf8')))
  assert.deepEqual(app.writes, [200])

  const cached = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js'), {
    headers: { 'if-none-match': app.headers.etag },
  })
  assert.equal(cached.status, 304)
  assert.equal(cached.body, '')
  assert.equal(cached.headers.etag, app.headers.etag)
  assert.equal(cached.headers['x-content-type-options'], 'nosniff')

  const vendor = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/vendor/markdown-it.min.js'))
  assert.equal(vendor.status, 200)
  assert.equal(vendor.headers['cache-control'], 'no-cache')
  assert.equal(vendor.headers['x-content-type-options'], 'nosniff')
})

test('If-None-Match is compared weakly and accepts the list form', async () => {
  const { routes } = createHarness()
  const handler = handlerOf(routes, '/dsh-web-mobile-pmsfh/app.js')
  const etag = (await call(handler)).headers.etag
  const stale = '"other", W/"another"'
  for (const [header, expected] of [
    [`W/${etag}`, 304],
    [`"other", ${etag}`, 304],
    [`W/"other", W/${etag}`, 304],
    [etag, 304],
    ['*', 304],
    [[`"other"`, `W/${etag}`], 304],
    [stale, 200],
    ['', 200],
  ]) {
    const res = await call(handler, { headers: { 'if-none-match': header } })
    assert.equal(res.status, expected, `If-None-Match: ${JSON.stringify(header)}`)
    if (expected === 304) assert.equal(res.headers.etag, etag, '304 names the current validator')
    else assert.ok(res.body.length > 0)
  }
})

test('HTML response keeps CSP, nosniff and the language vary', async () => {
  const { routes } = createHarness()
  const res = await call(handlerOf(routes, '/dsh-web-mobile-pmsfh/'), {
    headers: { 'accept-language': 'en-US,en;q=0.9' },
  })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/)
  assert.match(res.headers['content-security-policy'], /img-src 'self' data:;/)
  assert.doesNotMatch(res.headers['content-security-policy'], /img-src [^;]*https:/)
  // app.js 只经 CSSOM 写样式，内联 style 与 <style> 一律不放行。
  assert.match(res.headers['content-security-policy'], /style-src 'self';/)
  assert.doesNotMatch(res.headers['content-security-policy'], /unsafe-inline/)
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.headers.vary, 'accept-language, cookie')
  assert.match(res.body, /<html lang="en">/)
})

test('a missing asset file is a 404; any other read failure is a logged 500', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-mobile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const warnings = []
  const log = (message, err) => warnings.push(`${message} ${err.code}`)
  const spec = { file: 'missing.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' }

  // 不传 options：读仓库自己的 mobile/，这是 handler 之外的直接调用形态；
  // 响应中途断掉时走不带日志的那条分支，也不能再答一次。
  const css = { file: 'app.css', type: 'text/css; charset=utf-8', cache: 'no-cache' }
  const direct = await call((req, res) => serveAsset(req, res, css))
  assert.equal(direct.status, 200)
  const cut = createResponse({ end() { throw new Error('socket hang up') } })
  await serveAsset({ method: 'GET', headers: {} }, cut.res, css)
  assert.deepEqual(cut.result().writes, [200])

  const missing = await call((req, res) => serveAsset(req, res, spec, { root, log }))
  assert.equal(missing.status, 404)
  assert.equal(missing.body, 'not found')
  assert.equal(missing.headers['cache-control'], 'no-store')
  assert.equal(missing.headers['x-content-type-options'], 'nosniff')
  assert.deepEqual(warnings, [], 'a wrong path is not a host failure')

  // 路径中一段是文件：ENOTDIR，同样是 404。
  await writeFile(join(root, 'a-file'), 'x')
  const notDir = await call((req, res) => serveAsset(req, res, { ...spec, file: 'a-file/missing.js' }, { root, log }))
  assert.equal(notDir.status, 404)

  // 目录占着文件的位置：EISDIR，是部署问题，不是链接写错。
  const dir = await call((req, res) => serveAsset(req, res, { ...spec, file: '' }, { root, log }))
  assert.equal(dir.status, 500)
  assert.equal(dir.body, 'internal error')
  assert.equal(dir.headers['cache-control'], 'no-store')
  assert.equal(dir.headers['x-content-type-options'], 'nosniff')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /cannot read , answering 500 EISDIR/)
})

test('a failure after the headers are out is logged, not answered twice', async () => {
  // res.end() 抛错时响应头已发出：再 writeHead 只会叠加 ERR_HTTP_HEADERS_SENT。
  const warnings = []
  const { res, result } = createResponse({
    end() {
      throw new Error('socket hang up')
    },
  })
  await serveAsset({ method: 'GET', headers: {} }, res, { file: 'app.js', type: 'text/javascript', cache: 'no-cache' }, {
    log: (message, err) => warnings.push(`${message} ${err.message}`),
  })
  const out = result()
  assert.deepEqual(out.writes, [200], 'the 200 went out, nothing follows it')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /response for app.js failed after headers were sent socket hang up/)
})

test('only whitelisted paths are registered', () => {
  const { routes } = createHarness()
  assert.equal(routes.has('/dsh-web-mobile-pmsfh/unknown'), false)
  assert.equal(routes.size, 6) // 5 assets + bare-path redirect
})

test('through a real http.Server the contract holds: length on GET and HEAD, 304, 405, 401', async (t) => {
  // 上面的 mock 看不到 Node 自己的行为（chunked、HEAD 丢体），这里用真实
  // node:http 挂同一批 handler，按 DSH 0.2.2 的方式不传 Peer。
  const { routes: open } = createHarness()
  const { routes: gated } = createHarness(() => ({ rejection: 401 }))
  const server = createServer((req, res) => {
    // 带 cookie 的请求走会拒绝的那张表；两处都不传 Peer，同 DSH 0.2.2。
    const handler = (req.headers.cookie ? gated : open).get(req.url)
    if (!handler) { res.writeHead(404); res.end(); return }
    handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}/dsh-web-mobile-pmsfh`

  const get = await fetch(`${base}/app.js`)
  assert.equal(get.status, 200)
  assert.equal(get.headers.get('transfer-encoding'), null, 'not chunked')
  const bytes = (await get.arrayBuffer()).byteLength
  assert.equal(get.headers.get('content-length'), String(bytes))

  const head = await fetch(`${base}/app.js`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(bytes), 'HEAD answers what GET would')
  assert.equal(head.headers.get('etag'), get.headers.get('etag'))
  assert.equal((await head.arrayBuffer()).byteLength, 0)

  const cached = await fetch(`${base}/app.js`, { headers: { 'if-none-match': `W/${get.headers.get('etag')}` } })
  assert.equal(cached.status, 304)
  assert.equal((await cached.arrayBuffer()).byteLength, 0)

  const post = await fetch(`${base}/app.js`, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET, HEAD')
  assert.equal(post.headers.get('cache-control'), 'no-store')
  assert.equal(await post.text(), 'method not allowed')

  const bare = await fetch(`${base}`, { redirect: 'manual' })
  assert.equal(bare.status, 302)
  assert.equal(bare.headers.get('location'), '/dsh-web-mobile-pmsfh/')

  const denied = await fetch(`${base}/app.js`, { headers: { cookie: 'gate=1' } })
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get('cache-control'), 'no-store')
  assert.equal(denied.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.equal(await denied.text(), 'unauthorized')
})
