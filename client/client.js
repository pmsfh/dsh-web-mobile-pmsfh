/**
 * dsh-web-mobile-pmsfh client bundle (v2.2, hand-written lazy-CJS factory).
 *
 * Role: bounce coarse-pointer narrow-viewport browsers (phones) from the
 * official SPA to the standalone mobile page served by the plugin's host half
 * at /dsh-web-mobile-pmsfh/. The old CSS-overlay drawer/touch-target code is retired.
 *
 * Escape hatch (session-scoped): the mobile page's "desktop version" link sets
 * sessionStorage['dsh-web-mobile-pmsfh:desktop'] = '1' before navigating to '/',
 * and this bundle then stays out of the way for that browsing session only —
 * the next fresh visit defaults back to the mobile page.
 *
 * Legacy note: v2.0/v2.1 used a PERMANENT localStorage flag that stranded
 * users on the desktop UI with no way back. This bundle clears that legacy
 * flag on every load so previously-locked browsers recover mobile default.
 */
window.__ModuleLoader__.load({
  id: 'dsh-web-mobile-pmsfh',
  factory: function (require) {
    var module = { exports: /** @type {Record<string, unknown>} */ ({}) }
    var exports = module.exports

    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    exports.name = 'dsh-web-mobile-pmsfh'
    exports.inject = []
    exports.apply = function () {
      try {
        var path = location.pathname
        // 只认插件自己的路径段：/dsh-web-mobile-pmsfh-foo 是别的页面，仍要跳转。
        if (path === '/dsh-web-mobile-pmsfh' || path.indexOf('/dsh-web-mobile-pmsfh/') === 0) return
        // Remove the legacy permanent escape flag (one-way lock from v2.0/v2.1)
        try { localStorage.removeItem('dsh-web-mobile-pmsfh:desktop') } catch (e) {}
        var escaped = false
        try { escaped = sessionStorage.getItem('dsh-web-mobile-pmsfh:desktop') === '1' } catch (e) {}
        var coarse = window.matchMedia('(pointer: coarse)').matches
        var narrow = window.matchMedia('(max-width: 768px)').matches
        if (!escaped && coarse && narrow) {
          location.replace('/dsh-web-mobile-pmsfh/')
          return
        }
        // Phone chose desktop for this session: give it a way back.
        if (escaped && coarse && narrow) addMobileFab()
        installLegacyAnchorFallback()
      } catch (e) {
        // Redirect is best-effort; never block the official UI on a failure.
        console.warn('[dsh-web-mobile-pmsfh] redirect check failed', e)
      }
    }

    /**
     * Chromium 125-128 lacks the modern `position-area` and
     * `position-try-fallbacks` names used by DSH 0.4's official UI. Add the
     * old `inset-area` / `position-try` aliases for the three surfaces whose
     * primary placement needs them; the `@supports` gate keeps modern
     * browsers untouched.
     */
    function installLegacyAnchorFallback() {
      var css = window.CSS
      if (!css || typeof css.supports !== 'function') return
      // Before Chromium 125 the official UI has no CSS anchor positioning at
      // all; these old aliases would not help there.
      if (!css.supports('position-anchor', '--dsh-fallback')) return
      if (css.supports('position-area', 'top span-left')) return
      if (document.getElementById('dsh-web-mobile-pmsfh-anchor-fallback')) return
      var style = document.createElement('style')
      style.id = 'dsh-web-mobile-pmsfh-anchor-fallback'
      style.textContent = [
        '@supports not (position-area: top span-left) {',
        '[data-model-menu] { inset-area: top span-left; position-try: flip-inline, flip-block, flip-block flip-inline; }',
        '[role="dialog"][style*="--dsh-context"] { inset-area: top span-right; position-try: flip-block, flip-block flip-inline, flip-inline; }',
        '[style*="position-anchor"][style*="--dsh-hover-card"] { inset-area: inline-end span-block-end; }',
        '[class*="compactStart"][style*="position-anchor"][style*="--dsh-hover-card"] { inset-area: inline-start span-block-end; }',
        '}',
      ].join('\n')
      var host = document.head || document.documentElement
      if (host && typeof host.appendChild === 'function') host.appendChild(style)
    }

    function addMobileFab() {
      if (document.getElementById('dsh-web-mobile-pmsfh-fab')) return
      var fab = document.createElement('a')
      fab.id = 'dsh-web-mobile-pmsfh-fab'
      fab.href = '/dsh-web-mobile-pmsfh/'
      fab.textContent = '📱'
      // 与移动页 app.js 同一判定：navigator.language 检测，避免读屏读出外文。
      var mobZh = (navigator.language || 'zh').toLowerCase().indexOf('zh') === 0
      fab.title = mobZh ? '移动版' : 'Mobile version'
      fab.setAttribute('aria-label', fab.title)
      fab.style.cssText = 'position:fixed;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));' +
        'z-index:2200;width:44px;height:44px;border-radius:22px;display:flex;align-items:center;' +
        'justify-content:center;background:#1a1a1a;color:#fff;font-size:20px;text-decoration:none;' +
        'box-shadow:0 2px 10px rgba(0,0,0,.35);opacity:.85;'
      var append = function () {
        if (document.body && !document.getElementById('dsh-web-mobile-pmsfh-fab')) document.body.appendChild(fab)
      }
      if (document.body) append()
      else document.addEventListener('DOMContentLoaded', append)
    }

    return module.exports
  },
})
