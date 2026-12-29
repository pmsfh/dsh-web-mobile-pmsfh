// 对比度防线：令牌值满足 WCAG 2.x 的 4.5:1 这件事，改一个色值就会悄悄退化，
// 浏览器不会报错。这里从 app.css 读出浅色与暗色两套令牌，对七组固定的
// 文字与底色配对做公式复算；底色是半透明令牌时先叠在 surface 或 bg 上再算。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const css = fs.readFileSync(new URL('../mobile/app.css', import.meta.url), 'utf8')

function tokensOf(block) {
  const out = {}
  for (const [, name, value] of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out[name] = value.trim()
  return out
}
const rootBlock = css.match(/:root\s*\{([^}]*)\}/)[1]
const darkBlock = css.match(/prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/)[1]

function parseColor(value) {
  let m = value.match(/^#([0-9a-f]{6})$/i)
  if (m) return { rgb: [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)), alpha: 1 }
  m = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/)
  if (m) return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], alpha: m[4] === undefined ? 1 : Number(m[4]) }
  throw new Error(`unsupported color: ${value}`)
}

const linear = (c) => {
  c /= 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
// 半透明底色叠在不透明底色上
const over = (top, bottom) => top.rgb.map((c, i) => Math.round(c * top.alpha + bottom.rgb[i] * (1 - top.alpha)))

/** 在一段样式文本里找 `selector { prop: value }`，返回 value。 */
function declOf(block, selector, prop) {
  const re = new RegExp(selector.replace(/[.]/g, '\\.') + '\\s*\\{([^}]*)\\}')
  const m = block.match(re)
  assert.ok(m, `missing rule: ${selector}`)
  const decl = m[1].match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+);`))
  assert.ok(decl, `missing ${prop} declaration: ${selector}`)
  return decl[1].trim()
}

function pairsOf(block) {
  const tk = tokensOf(block)
  const c = (name) => parseColor(tk[name])
  // 完成态工具卡带 0.85 透明度：✓ 与卡底都要先按 0.85 混到页面底上，
  // 再用合成后的真实渲染像素算对比度，令牌直压 surface 会高估。
  const faded = (name) => ({ rgb: c(name).rgb, alpha: 0.85 })
  return [
    ['--ok on --surface (tool card ✓)', c('--ok'), c('--surface').rgb],
    ['--ok @0.85 over --bg vs --surface @0.85 over --bg (done card ✓, rendered)', { rgb: over(faded('--ok'), c('--bg')), alpha: 1 }, over(faded('--surface'), c('--bg'))],
    ['--accent-text on --accent-weak over --surface (selected chips)', c('--accent-text'), over(c('--accent-weak'), c('--surface'))],
    ['--text2 on --accent-weak over --surface (uploading chip)', c('--text2'), over(c('--accent-weak'), c('--surface'))],
    ['--text3 on --bg (placeholder on the input)', c('--text3'), c('--bg').rgb],
    ['white on --accent-fill (filled primary buttons)', { rgb: [255, 255, 255], alpha: 1 }, c('--accent-fill').rgb],
    ['white on --danger-fill (stop button, danger confirm button)', { rgb: [255, 255, 255], alpha: 1 }, c('--danger-fill').rgb],
    // 错误框的底色是写死的 rgba 而非令牌：直接读 .err 规则，叠在页面底上。
    ['--danger-text on .err background over --bg (error box, retry link)', c('--danger-text'), over(parseColor(declOf(css, '.err', 'background')), c('--bg'))],
    ['--danger-text on .chatnote-error background over --bg (turn error note)', c('--danger-text'), over(parseColor(declOf(css, '.chatnote-error', 'background')), c('--bg'))],
  ]
}

for (const [mode, block] of [['light', rootBlock], ['dark', darkBlock]]) {
  test(`${mode} tokens keep the checked text/background pairs at 4.5:1 or better`, () => {
    const measured = pairsOf(block).map(([label, fg, bg]) => [label, contrast(fg.rgb, bg)])
    const failing = measured.filter(([, ratio]) => ratio < 4.5)
    assert.deepEqual(failing, [], `below 4.5:1: ${failing.map(([l, r]) => `${l} ${r.toFixed(2)}`).join('; ')}`)
    assert.equal(measured.length, 9)
  })
}

// 行首未读绿灯：令牌跌回太浅的颜色会和白底糊成一片，按非文本 3:1 守门；
// 选择器也钉在 --unread 上，避免令牌对了、圆点却改回别的颜色。
for (const [mode, block] of [['light', rootBlock], ['dark', darkBlock]]) {
  test(`${mode} unread dot keeps 3:1 against the surface`, () => {
    const tk = tokensOf(block)
    const ratio = contrast(parseColor(tk['--unread']).rgb, parseColor(tk['--surface']).rgb)
    assert.ok(ratio >= 3, `${mode} --unread on --surface is ${ratio.toFixed(2)}:1`)
  })
}
test('the unread dot stays bound to --unread', () => {
  assert.equal(declOf(css, '.srow .dot.unread', 'background'), 'var(--unread)')
})

// 顶栏连接提示的两个文字胶囊：橙（正在重连）与红（连接断开）都要压在各自的
// 浅色底上仍 ≥4.5:1；颜色再调浅也得过这关。
test('connection status pills keep 4.5:1 in both themes', () => {
  const lightSurface = parseColor(tokensOf(rootBlock)['--surface'])
  const darkSurface = parseColor(tokensOf(darkBlock)['--surface'])
  const darkConnBlock = css.match(/@media \(prefers-color-scheme: dark\) \{\s*\.conn \{[\s\S]*?\n\}/)[0]
  const cases = [
    ['light wait', css, '.conn', lightSurface],
    ['light bad', css, '.conn.bad', lightSurface],
    ['dark wait', darkConnBlock, '.conn', darkSurface],
    ['dark bad', darkConnBlock, '.conn.bad', darkSurface],
  ]
  for (const [label, block, selector, surface] of cases) {
    const fg = parseColor(declOf(block, selector, 'color')).rgb
    const bg = over(parseColor(declOf(block, selector, 'background')), surface)
    const ratio = contrast(fg, bg)
    assert.ok(ratio >= 4.5, `${label} connection pill is ${ratio.toFixed(2)}:1`)
  }
})

// 令牌配对守不住选择器：选中态胶囊与待应答胶囊的 color 若改回
// var(--accent)，令牌值不动、上面的配对仍绿。这里把选择器钉在令牌上。
test('accent-tinted chips, the selected row and the pending badge stay bound to --accent-text', () => {
  for (const selector of ['.effort-chip.on', '.lang-opt.on', '.q-opt.on', '.hd .pending', '.queue-chip', '.c-chip', '.sheet-item.active']) {
    assert.equal(declOf(css, selector, 'color'), 'var(--accent-text)', `${selector} color`)
  }
})

// 实心底主按钮也要钉在 fill 令牌上：只改令牌值、选择器改回 --accent 时，
// 上面的白字配对仍绿，真实按钮却退回提亮过的 accent。
test('filled primary controls use --accent-fill, filled danger controls use --danger-fill', () => {
  for (const selector of ['.btn-primary', '.c-send', '.fs-pv-btn']) {
    assert.equal(declOf(css, selector, 'background'), 'var(--accent-fill)', `${selector} background`)
  }
  for (const selector of ['.btn-danger', '.c-send.stopping']) {
    assert.equal(declOf(css, selector, 'background'), 'var(--danger-fill)', `${selector} background`)
  }
})

// 文字级红的四个使用处钉在 --danger-text 上；上传中的占位 chip 钉在 --text2 上。
test('danger text sits on --danger-text and the uploading chip on --text2', () => {
  for (const selector of ['.err', '.err-retry', '.chatnote-error', '.sheet-item.danger', '.cs-perm-risky > div:first-child']) {
    assert.equal(declOf(css, selector, 'color'), 'var(--danger-text)', `${selector} color`)
  }
  assert.equal(declOf(css, '.c-chip-uploading', 'color'), 'var(--text2)')
})
