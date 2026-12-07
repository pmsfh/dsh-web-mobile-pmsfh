// 图标几何防线：15 个图标工厂的 SVG path 字面量是纯数据，没有渲染断言会
// 钉住它们——改坏一个坐标、删掉一条 path、把某个工厂从导出表摘掉，现有的
// 「有 svg / aria-hidden」断言全绿，图标只会在真机上画成错形或缺一笔。
// 这里把每个工厂的 path 序列按顺序钉死（值 + 顺序），同时对账导出表。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const src = fs.readFileSync(fileURLToPath(new URL('../mobile/app.js', import.meta.url)), 'utf8')

// 每个图标工厂的 path 序列，按源码出现顺序。
const ICON_PATHS = {
  refreshIcon: [
    'M19 12a7 7 0 1 1-7-7c1.9 0 3.8 0.8 5.2 2.1L19 8',
    'M19 4v4h-4',
  ],
  plusIcon: [
    'M4 12h16',
    'M12 4v16',
  ],
  paperclipIcon: [
    'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48',
  ],
  chatIcon: [
    'M7.9 20A9 9 0 1 0 4 16.1L2 22Z',
  ],
  archiveIcon: [
    'M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
    'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8',
    'M10 12h4',
  ],
  pinIcon: [
    'M12 17v5',
    'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z',
  ],
  // 停止方块是实心 rect，不走 svgPath：空序列钉住「无 path 字面量」这个事实，
  // rect 的几何由 dom-smoke 的运行态断言（c-send.stopping svg > rect）守着。
  stopIcon: [],
  pencilIcon: [
    'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z',
  ],
  trashIcon: [
    'M3 6h18',
    'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6',
    'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
    'M10 11v6',
    'M14 11v6',
  ],
  folderIcon: [
    'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
  ],
  folderPlusIcon: [
    'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
    'M12 10v6',
    'M9 13h6',
  ],
  uploadIcon: [
    'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
    'm17 8-5-5-5 5',
    'M12 3v12',
  ],
  downloadIcon: [
    'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
    'm7 10 5 5 5-5',
    'M12 15V3',
  ],
  alertIcon: [
    'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3',
    'M12 9v4',
    'M12 17h.01',
  ],
  arrowUpIcon: [
    'M12 19V5',
    'm5 12 7-7 7 7',
  ],
}

// 工厂按源码顺序切片：下一个 `function <名字>()` 之前，或导出表 `return {` 之前。
const factories = [...src.matchAll(/function (\w+Icon)\(\)/g)]
const sliceOf = (name, index) => {
  const from = factories[index].index
  const to = index + 1 < factories.length ? factories[index + 1].index : src.indexOf('return {', from)
  return src.slice(from, to)
}

const actualPaths = Object.fromEntries(factories.map((m, i) => [
  m[1],
  [...sliceOf(m[1], i).matchAll(/svgPath\(svg, '([^']*)'\)/g)].map((p) => p[1]),
]))

test('every icon factory draws exactly the pinned path sequence', () => {
  const problems = []
  for (const [name, expected] of Object.entries(ICON_PATHS)) {
    const actual = actualPaths[name]
    if (!actual) { problems.push(`${name}: 工厂缺失`); continue }
    if (actual.length !== expected.length) {
      problems.push(`${name}: path 条数 ${actual.length} ≠ ${expected.length}`)
      continue
    }
    for (let i = 0; i < expected.length; i++) {
      if (actual[i] !== expected[i]) problems.push(`${name}[${i}]: ${actual[i]} ≠ ${expected[i]}`)
    }
  }
  assert.deepEqual(problems, [], `图标几何与钉住的值不一致:\n- ${problems.join('\n- ')}`)
})

test('no icon factory exists outside the pinned list', () => {
  const extra = Object.keys(actualPaths).filter((name) => !(name in ICON_PATHS))
  assert.deepEqual(extra, [], `出现了未登记的图标工厂: ${extra.join(', ')}`)
})

test('Icons exports exactly the pinned factories', () => {
  const table = src.match(/var Icons = \(function \(\) \{[\s\S]*?return \{([\s\S]*?)\n    \}/)
  assert.ok(table, 'Icons 命名空间的导出表没找到')
  const exported = [...table[1].matchAll(/(\w+):\s*\1,/g)].map((m) => m[1]).sort()
  const expected = Object.keys(ICON_PATHS).sort()
  assert.deepEqual(exported, expected, `导出表与工厂集合不一致: ${exported.join(', ')}`)
})

test('every icon factory calls svgIcon so aria-hidden is applied uniformly', () => {
  const missing = factories
    .map((m, i) => [m[1], sliceOf(m[1], i)])
    .filter(([, body]) => !/return svgIcon\(/.test(body))
    .map(([name]) => name)
  assert.deepEqual(missing, [], `这些工厂没有走 svgIcon（会漏 aria-hidden）: ${missing.join(', ')}`)
})

// stopIcon 是唯一的 rect 工厂：几何同样钉死（值 + 顺序），改坐标必须过这里。
test('stopIcon draws exactly the pinned rect', () => {
  const body = sliceOf('stopIcon', factories.findIndex((m) => m[1] === 'stopIcon'))
  const attrs = {}
  for (const [, k, v] of body.matchAll(/rect\.setAttribute\('(\w+)', '([^']*)'\)/g)) attrs[k] = v
  assert.deepEqual(attrs, {
    x: '7', y: '7', width: '10', height: '10', rx: '1.5', fill: 'currentColor',
  }, 'stopIcon 的 rect 几何与钉住的值不一致')
})
