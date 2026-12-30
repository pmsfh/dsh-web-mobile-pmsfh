// @ts-check
/**
 * Login-gate plugin detection for the mobile page.
 *
 * The mobile page talks to whatever login gate sits in front of the Host:
 * unauthenticated navigations are redirected to the gate's login page, while
 * in-page fetch/WS calls get a 401. Gate plugins do not share a login/logout
 * contract, so the Host detects the loaded gate by package name (Cordis
 * loader entries, the same source DSH's own plugin inventory reads) and marks
 * the HTML shell with `data-gate="<id>"`. The page keeps the matching
 * per-gate endpoints in mobile/app.js (`Gates`).
 *
 * A gate mounted outside the Host process (a reverse proxy, Cloudflare
 * Access, Tailscale, ...) is invisible here. The page treats a missing mark
 * as "unknown": it hides its sign-out entry instead of sending a request
 * that cannot work.
 */

/**
 * Package name → gate id. Keep in sync with the `Gates` table in
 * mobile/app.js; only gates whose login and logout routes were checked
 * belong here.
 */
export const GATE_PACKAGES = new Map([
  ['dsh-auth-gate', 'auth-gate'],
  ['@islibaodong/dsh-login', 'dsh-login'],
  ['dsh-web-startup-auth', 'web-startup-auth'],
  ['@xgone/dsh-remote', 'dsh-remote'],
  ['dsh-auth-gateway', 'auth-gateway'],
  ['@lornatang/dsh-frontgate', 'frontgate'],
  ['dsh-webui-auth', 'webui-auth'],
])

/** Cordis Fiber state for an active entry (see cordis FiberState). */
const FIBER_ACTIVE = 2

/**
 * Which known login gate is loaded and active, if any.
 *
 * @param {import('../types.d.ts').CordisContext} ctx
 * @returns {string} gate id, or '' when no known gate is recognised
 */
export function detectGate(ctx) {
  try {
    const loader = /** @type {any} */ (ctx.get('loader'))
    if (loader && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        if (!entry || entry.disabled) continue
        const name = entry.options && entry.options.name
        const id = typeof name === 'string' ? GATE_PACKAGES.get(name) : undefined
        if (!id) continue
        const fiber = entry.fiber
        // Entries still loading, failed or disposed are not a live gate.
        // A loader without fibers (older shapes) is assumed live once enabled.
        if (fiber && typeof fiber === 'object' && typeof fiber.state === 'number' && fiber.state !== FIBER_ACTIVE) continue
        return id
      }
    }
  } catch {
    // Loader absent or shaped differently: fall through to the service probe.
  }

  // DSH 0.2.2-era fallback (and any loader shape not recognised above):
  // dsh-auth-gate publishes the `auth` service carrying gate.decide.
  try {
    const auth = /** @type {any} */ (ctx.get('auth'))
    if (auth && auth.gate && typeof auth.gate.decide === 'function') return 'auth-gate'
  } catch {
    // No auth service: no detectable gate.
  }
  return ''
}

/**
 * Stamp the detected gate id onto the HTML shell so the page can pick its
 * per-gate login/logout endpoints. An empty or malformed id leaves the HTML
 * untouched (the page then treats the gate as unknown).
 *
 * @param {string} html
 * @param {string} gate
 * @returns {string}
 */
export function markGate(html, gate) {
  if (!/^[a-z0-9-]+$/.test(gate)) return html
  return html.replace(/<html\b[^>]*>/i, (tag) => {
    // Drop any previous mark first so a repeated call cannot stack attributes.
    const clean = tag.replace(/\sdata-gate\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/i, '')
    return clean.replace(/>$/, ` data-gate="${gate}">`)
  })
}
