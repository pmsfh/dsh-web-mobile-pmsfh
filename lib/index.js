// @ts-check
/**
 * dsh-web-mobile-pmsfh host entry (v2.0): serves the standalone mobile page.
 *
 * The plugin's host half registers static routes under /dsh-web-mobile-pmsfh/ that
 * serve a self-contained mini chat app (mobile/index.html + app.js + app.css,
 * read from disk per request so a plugin update + dsh-web restart always
 * serves fresh bytes). The page talks directly to the DSH wire protocol
 * (POST /api/<method>, WS /api/remote.mux, POST /api/$events/result) — it never
 * loads the official SPA bundle.
 *
 * The client half (client/client.js) only redirects coarse-pointer
 * narrow-viewport browsers from the official SPA to the mobile page.
 *
 * Zero main-repo changes. All routes sit behind the login gate: on DSH 0.2.3+
 * the WebServer authenticates every route before the handler runs and hands
 * over the admitted Peer; on 0.2.2 the handler falls back to connection.admit.
 * Every refusal (401/403/405/404/500/503) is a no-store plain-text answer and
 * a failure the host can diagnose from its log: the two places that used to
 * swallow errors now warn through ctx.logger, throttled per distinct message.
 */
import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localizeHtml, pickDocLang } from './html-locale.js'
import { detectGate, markGate } from './gates.js'

/** @typedef {import('../types.d.ts').CordisContext} CordisContext */
/** @typedef {import('../types.d.ts').IncomingMessage} IncomingMessage */
/** @typedef {import('../types.d.ts').ServerResponse} ServerResponse */
/** @typedef {import('../types.d.ts').AssetSpec} AssetSpec */

/** Cordis plugin name. */
export const name = 'dsh-web-mobile-pmsfh'

/** Required services: the HTTP carrier + the host connection (for browser auth). */
export const inject = ['webServer', 'connection']

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'mobile')

/**
 * Security headers for the HTML entry. The page renders model output through
 * markdown-it (html:false) into innerHTML, so a CSP is the second line of
 * defence against any sanitiser bypass; frame-ancestors/referrer round out the
 * standalone-deployment baseline. nosniff is added to every static response
 * via STATIC_HEADERS below. app.js only writes styles through CSSOM
 * (element.style.x = …), which `style-src 'self'` already allows, so inline
 * style attributes and <style> elements stay blocked.
 */
const HTML_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  // The HTML body varies by the saved language cookie and the first-frame
  // Accept-Language; keep caches honest.
  vary: 'accept-language, cookie',
}

/** Headers every static response carries, including the HTML entry. */
const STATIC_HEADERS = {
  'x-content-type-options': 'nosniff',
}

/**
 * Headers of every refusal (401/403/405/404/500/503): plain text, never
 * cached — same shape as the denials DSH's own WebServer writes.
 */
const DENY_HEADERS = {
  'cache-control': 'no-store',
  'content-type': 'text/plain; charset=utf-8',
  'x-content-type-options': 'nosniff',
}

/**
 * @param {string} header raw If-None-Match (list form allowed, one header or several)
 * @param {string} etag the response's strong ETag, quotes included
 * @returns {boolean} true when the client's copy is current
 */
function etagMatches(header, etag) {
  return header.split(',').some((tag) => {
    const t = tag.trim()
    return t === '*' || (t.startsWith('W/') ? t.slice(2) : t) === etag
  })
}

/** @param {ServerResponse} res @param {number} status @param {string} body */
function sendText(res, status, body) {
  res.writeHead(status, DENY_HEADERS)
  res.end(body)
}

/** Node fs errors carry a string `code` (ENOENT, EACCES, …); anything else has none. */
function errorCode(/** @type {unknown} */ err) {
  return err && typeof err === 'object' && 'code' in err ? String(/** @type {{ code?: unknown }} */ (err).code) : ''
}

/** @param {unknown} err @returns {string} */
function describeError(err) {
  const message = err instanceof Error ? err.message : String(err)
  const code = errorCode(err)
  return code ? `${code}: ${message}` : message
}

/** Minimum gap between two log lines carrying the same message. */
const LOG_REPEAT_MS = 60 * 1000

/**
 * `ctx.logger.warn` behind a per-message throttle: a broken host service fails
 * every request, and one line a minute per distinct error keeps the DSH log
 * readable. A context without a logger — or a logger that throws — is a no-op;
 * logging must never become the failure it reports.
 * @param {CordisContext} ctx
 * @returns {(message: string, err?: unknown) => void}
 */
function createLog(ctx) {
  /** @type {Map<string, number>} */
  const last = new Map()
  /**
   * @param {string} message what failed, in host terms
   * @param {unknown} [err] the error behind it, when there is one
   */
  function warn(message, err) {
    try {
      const logger = ctx.logger
      if (!logger || typeof logger.warn !== 'function') return
      const detail = ' (' + describeError(err) + ')'
      const key = message + detail
      const now = Date.now()
      const seen = last.get(key)
      if (seen !== undefined && now - seen < LOG_REPEAT_MS) return
      last.set(key, now)
      logger.warn('[dsh-web-mobile-pmsfh] ' + message + detail)
    } catch {
      // Best effort only: the 503/500 below already tells the client.
    }
  }
  return warn
}

/**
 * Gate static routes with the host's own browser-session check — the fallback
 * for DSH 0.2.2, whose WebServer calls handlers without a Peer.
 *
 * DSH's token gate only wraps the `/api` prefix; a third-party exact route is
 * otherwise reachable without the DSH cookie. `client-connection` exposes the
 * same admission check the API uses (trusted authority + browser session), so
 * an unauthenticated request gets the same 401 here. When a login gate such as
 * dsh-auth-gate sits in front, its 302 still wins for navigations.
 *
 * From DSH 0.2.3 the WebServer authenticates `auth: 'required'` routes itself
 * and passes the admitted Peer to the handler, so the handler skips this check
 * as soon as a Peer arrives: the check is redundant there, and `admit()` now
 * reads `connection.authentication`, which throws unless that service is
 * injected, turning every request into a fail-closed 503.
 *
 * The check must hand back `{ peer }` or `{ rejection }`. Anything else —
 * null, a malformed value, a thrown error, a missing service — means "cannot
 * verify" and is answered 503 rather than waved through.
 * @param {CordisContext} ctx
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @param {(message: string, err?: unknown) => void} log
 * @returns {boolean} true when the request may proceed
 */
function admit(ctx, req, res, log) {
  try {
    const svc = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection
    if (!svc || typeof svc.admit !== 'function') throw new Error('connection service unavailable')
    // `in` throws on primitives: only an object can carry either field.
    const admission = svc.admit(req)
    const verdict = admission !== null && typeof admission === 'object' ? admission : null
    if (verdict && 'rejection' in verdict) {
      const status = verdict.rejection
      sendText(res, status, status === 401 ? 'unauthorized' : status === 503 ? 'authentication unavailable' : 'forbidden')
      return false
    }
    if (verdict && 'peer' in verdict) return true
    throw new Error('connection.admit returned neither a peer nor a rejection')
  } catch (err) {
    log('admission check failed, answering 503', err)
    sendText(res, 503, 'authentication unavailable')
    return false
  }
}

/**
 * Static routes serve reads only. HEAD is allowed because Node suppresses the
 * response body on its own; anything else gets a 405 with an explicit Allow.
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @returns {boolean} true when the method may proceed
 */
function allowMethod(req, res) {
  const method = String(req.method || 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return true
  res.writeHead(405, Object.assign({ allow: 'GET, HEAD' }, DENY_HEADERS))
  res.end('method not allowed')
  return false
}

/**
 * Whether the request is a top-level browser document navigation, by the same
 * Fetch Metadata headers the host and dsh-auth-gate use (Sec-Fetch-Mode:
 * navigate / Sec-Fetch-Dest: document). Scripts, curl and subresource fetches
 * carry neither and are not navigations.
 * @param {{ headers?: Record<string, unknown> }} request
 * @returns {boolean}
 */
function isDocumentNavigation(request) {
  const headers = request.headers || {}
  const dest = headers['sec-fetch-dest']
  if (typeof dest === 'string' && dest.toLowerCase() === 'document') return true
  const mode = headers['sec-fetch-mode']
  return typeof mode === 'string' && mode.toLowerCase() === 'navigate'
}

/**
 * Is a login gate (dsh-auth-gate) mounted in front of this plugin?
 *
 * dsh-auth-gate provides the `auth` service with a `gate.decide` method. When
 * present, a route admitted as `anonymous` still passes through its guard,
 * which answers unauthenticated navigations with a 302 to the login page.
 * @param {CordisContext} ctx
 * @returns {boolean}
 */
function hasLoginGate(ctx) {
  try {
    const auth = /** @type {{ gate?: { decide?: unknown } } | undefined} */ (typeof ctx.get === 'function' ? ctx.get('auth') : undefined)
    return !!auth && !!auth.gate && typeof auth.gate.decide === 'function'
  } catch {
    return false
  }
}

/**
 * Auth rule for the HTML entry routes (DSH 0.2.3+ route-level policy; 0.2.2
 * ignores the field and keeps its gate wrapper behaviour).
 *
 * Everything stays `required` except a top-level browser navigation when a
 * login gate is mounted: DSH 0.3's WebServer would answer a `required` route
 * with a plain-text 401 before the gate's guard runs, so a bookmarked mobile
 * URL or an expired session shows `unauthorized` instead of the login page.
 * Declaring the navigation `anonymous` lets the host hand it to the guarded
 * handler; the gate then either 302s to /auth/login, or allows it and the
 * handler's connection.admit fallback still resolves the signed-in Peer.
 * @param {CordisContext} ctx
 * @returns {(request: { headers?: Record<string, unknown> }) => 'anonymous' | 'required'}
 */
function pageAuth(ctx) {
  return (request) => (isDocumentNavigation(request) && hasLoginGate(ctx) ? 'anonymous' : 'required')
}

/** Whitelisted asset table — request path → file + content type. */
const ASSETS = new Map([
  ['/dsh-web-mobile-pmsfh/', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-cache', headers: HTML_HEADERS }],
  ['/dsh-web-mobile-pmsfh/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' }],
  ['/dsh-web-mobile-pmsfh/app.css', { file: 'app.css', type: 'text/css; charset=utf-8', cache: 'no-cache' }],
  // Vendored, version-pinned upstream files: same no-cache + ETag as page files.
  ['/dsh-web-mobile-pmsfh/vendor/markdown-it.min.js', { file: 'vendor/markdown-it.min.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' }],
  ['/dsh-web-mobile-pmsfh/vendor/markdown-it-cjk-friendly.min.js', { file: 'vendor/markdown-it-cjk-friendly.min.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' }],
])

/**
 * Read one whitelisted asset and answer with it. Content hash as a validator:
 * `no-cache` keeps updates immediate, the ETag turns a repeat visit into a
 * bodiless 304 instead of a full re-download of app.js (If-None-Match is
 * compared weakly and in list form). GET and HEAD both carry Content-Length,
 * so HEAD answers what GET would and no static file goes out chunked.
 *
 * A missing file is a 404. Any other read failure — permissions, a directory
 * in place of a file, too many open files — is a 500 with a log line, so a
 * deployment problem never disguises itself as a wrong URL.
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @param {AssetSpec} spec
 * @param {{ root?: string, log?: (message: string, err?: unknown) => void, gate?: string }} [options]
 */
export async function serveAsset(req, res, spec, options = {}) {
  const log = options.log || (() => {})
  try {
    let data = await readFile(join(options.root || ROOT, spec.file))
    if (spec.file === 'index.html') {
      const lang = pickDocLang(req.headers['accept-language'], req.headers.cookie)
      const html = localizeHtml(data.toString('utf8'), lang)
      data = Buffer.from(options.gate ? markGate(html, options.gate) : html, 'utf8')
    }
    const etag = '"' + createHash('sha1').update(data).digest('base64url').slice(0, 20) + '"'
    const headers = Object.assign({ 'content-type': spec.type, 'cache-control': spec.cache, etag }, STATIC_HEADERS, spec.headers || {})
    const inm = req.headers['if-none-match']
    if (inm !== undefined && etagMatches(Array.isArray(inm) ? inm.join(',') : inm, etag)) {
      res.writeHead(304, headers)
      res.end()
      return
    }
    res.writeHead(200, Object.assign({ 'content-length': String(data.length) }, headers))
    res.end(data)
  } catch (err) {
    // The body may already be on the wire when end() throws; a second
    // writeHead would only raise ERR_HTTP_HEADERS_SENT over the real error.
    if (res.headersSent) {
      log(`response for ${spec.file} failed after headers were sent`, err)
      return
    }
    const code = errorCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      sendText(res, 404, 'not found')
      return
    }
    log(`cannot read ${spec.file}, answering 500`, err)
    sendText(res, 500, 'internal error')
  }
}

/** @param {CordisContext} ctx */
export function apply(ctx) {
  const webServer = ctx.webServer
  if (!webServer) throw new Error('webServer service unavailable')
  const log = createLog(ctx)
  const pageEntryAuth = pageAuth(ctx)
  ctx.effect(() => {
    /** @type {(() => void)[]} */
    const disposers = []
    // Both halves of the login gate are spelled out: `auth: 'required'` makes
    // DSH 0.2.3+ authenticate before dispatch and pass the admitted Peer;
    // 0.2.2 stores the field untouched and still calls the handler without one.
    // Bare path (no trailing slash) → redirect to the canonical slash form.
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/dsh-web-mobile-pmsfh',
      auth: pageEntryAuth,
      /**
       * @param {IncomingMessage} req
       * @param {ServerResponse} res
       * @param {unknown} peer admitted Peer on DSH 0.2.3+, absent on 0.2.2
       */
      handler: async (req, res, peer) => {
        // 没有 Peer 的两种情况：0.2.2 宿主不传（靠 admit 兜底）；门禁存在时顶层
        // 导航被 pageAuth 降级成 anonymous，宿主不认证，但请求进来前已经过门禁
        // 守卫（未登录会 302），此时 connection.admit 在 0.3 上会因未注入
        // connection.authentication 抛错，必须跳过。
        if (!peer && !hasLoginGate(ctx) && !admit(ctx, req, res, log)) return
        if (!allowMethod(req, res)) return
        res.writeHead(302, { location: '/dsh-web-mobile-pmsfh/' })
        res.end()
      },
    }))
    for (const [path, spec] of ASSETS) {
      disposers.push(webServer.register({
        kind: 'exact',
        path,
        // HTML entries use the navigation-aware rule (see pageAuth); assets
        // stay required so scripts and styles are never served anonymously.
        auth: spec.file === 'index.html' ? pageEntryAuth : 'required',
        /**
         * @param {IncomingMessage} req
         * @param {ServerResponse} res
         * @param {unknown} peer admitted Peer on DSH 0.2.3+, absent on 0.2.2
         */
        handler: async (req, res, peer) => {
          if (!peer && !hasLoginGate(ctx) && !admit(ctx, req, res, log)) return
          if (!allowMethod(req, res)) return
          await serveAsset(req, res, spec, { log, gate: detectGate(ctx) })
        },
      }))
    }
    return () => { for (const d of disposers) d() }
  }, 'dsh-web-mobile-pmsfh routes')
}
