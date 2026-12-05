// 时间格式化防线：四个纯函数的阈值与格式是页面可读性的地基（列表相对时间、
// 会话内时间锚点、用户消息时间戳），但现有断言只查「有 .tsep / 有 .mt 节点」，
// 改坏 30 分钟阈值、去掉两位补零、放宽「刚刚」判定、改错 localDay 的位权都
// 不会挂红——界面只会静默显示错时间。这里按源码顺序钉住数值与格式。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const src = fs.readFileSync(fileURLToPath(new URL('../mobile/app.js', import.meta.url)), 'utf8')

/** 取出 Time 命名空间体（纯函数，无 DOM 依赖，可直接求值）。 */
function timeBody() {
  const decl = src.indexOf('var Time = (function () {')
  assert.ok(decl >= 0, 'Time 命名空间没找到')
  const open = src.indexOf('(function () {', decl)
  const close = src.indexOf('})()', open)
  assert.ok(close > open, 'Time 命名空间没有闭合')
  // 只取 IIFE 表达式本身（不含 `var Time = ` 前缀），便于包成赋值求值。
  return src.slice(open, close)
}

/**
 * 求值 Time 的四个函数。zh 决定词条与日期格式；nowMs 固定 Date.now()。
 * 返回 { relTime, localDay, fmtDay, fmtHM }。
 */
function loadTime({ zh, nowMs }) {
  const body = timeBody()
  const T = zh
    ? { justNow: '刚刚', minutesAgo: ' 分钟前', hoursAgo: ' 小时前', daysAgo: ' 天前', today: '今天', yesterday: '昨天' }
    : { justNow: 'just now', minutesAgo: ' min ago', hoursAgo: ' h ago', daysAgo: ' d ago', today: 'Today', yesterday: 'Yesterday' }
  const sandbox = {
    T, zh,
    Date: class extends Date {
      constructor(...a) { if (a.length === 0) super(nowMs); else super(...a) }
      static now() { return nowMs }
    },
  }
  // body 是不带结尾 })() 的 IIFE 开头，包成赋值表达式让求值结果落到 __out。
  return vm.runInNewContext(`var __out = ${body}\n})(); __out`, sandbox)
}

// 固定锚点：2026-03-15 10:30:00 本地时间（远离午夜与月末，避开边界巧合）。
const NOW = new Date(2026, 2, 15, 10, 30, 0, 0).getTime()
const MIN = 60000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

test('relTime buckets by minute, hour and day boundaries', () => {
  const { relTime } = loadTime({ zh: true, nowMs: NOW })
  assert.equal(relTime(NOW), '刚刚', '同刻')
  assert.equal(relTime(NOW - 59 * 1000), '刚刚', '59 秒仍算刚刚（m < 1）')
  assert.equal(relTime(NOW - 60 * 1000), '1 分钟前', '满 1 分钟出数字')
  assert.equal(relTime(NOW - 59 * MIN), '59 分钟前', '59 分钟仍是分钟档')
  assert.equal(relTime(NOW - 60 * MIN), '1 小时前', '满 60 分钟切小时档')
  assert.equal(relTime(NOW - 23 * HOUR), '23 小时前', '23 小时仍是小时档')
  assert.equal(relTime(NOW - 24 * HOUR), '1 天前', '满 24 小时切天档')
  assert.equal(relTime(NOW - 3 * DAY), '3 天前', '多天按整天向下取整')
})

test('relTime thresholds are 1 minute, 60 minutes and 24 hours exactly', () => {
  const { relTime } = loadTime({ zh: false, nowMs: NOW })
  // 边界两侧各差一秒，档位必须不同——阈值放宽或收紧都会挂红。
  assert.equal(relTime(NOW - 59 * 1000), 'just now')
  assert.equal(relTime(NOW - 61 * 1000), '1 min ago')
  assert.equal(relTime(NOW - (59 * MIN + 59 * 1000)), '59 min ago')
  assert.equal(relTime(NOW - (60 * MIN + 1000)), '1 h ago')
  assert.equal(relTime(NOW - (23 * HOUR + 59 * MIN)), '23 h ago')
  assert.equal(relTime(NOW - (24 * HOUR + 1000)), '1 d ago')
})

test('localDay encodes the calendar day so different days never collide', () => {
  const { localDay } = loadTime({ zh: true, nowMs: NOW })
  assert.equal(localDay(new Date(2026, 2, 15, 0, 0, 0).getTime()), 20260315)
  assert.equal(localDay(new Date(2026, 2, 15, 23, 59, 59).getTime()), 20260315, '同一天两端一致')
  assert.equal(localDay(new Date(2026, 2, 16, 0, 0, 0).getTime()), 20260316, '跨日不同')
  assert.equal(localDay(new Date(2026, 11, 31).getTime()), 20261231, '12 月权重正确')
  assert.equal(localDay(new Date(2027, 0, 1).getTime()), 20270101, '跨年')
  // 月份与日期的位权：全年每一天的编码都必须互不相同（位权错位会撞码）。
  // 只遍历真实存在的日期——2026 非闰年，2 月 29 日会溢出成 3 月 1 日。
  const seen = new Map()
  for (let m = 0; m < 12; m++) {
    for (let d = 1; d <= 31; d++) {
      const date = new Date(2026, m, d)
      if (date.getMonth() !== m || date.getDate() !== d) continue
      const key = localDay(date.getTime())
      assert.ok(!seen.has(key), `编码碰撞: ${key} 同时对应 ${seen.get(key)} 与 ${m + 1}月${d}日`)
      seen.set(key, `${m + 1}月${d}日`)
    }
  }
  assert.equal(seen.size, 365, '2026 全年 365 天的编码都要登记到')
})

test('fmtDay labels today and yesterday, then falls back to a date', () => {
  const { fmtDay } = loadTime({ zh: true, nowMs: NOW })
  const todayStart = new Date(2026, 2, 15, 0, 0, 0).getTime()
  assert.equal(fmtDay(todayStart), '今天', '当天零点也算今天')
  assert.equal(fmtDay(NOW), '今天')
  assert.equal(fmtDay(todayStart - 1), '昨天', '昨天最后一刻')
  assert.equal(fmtDay(todayStart - DAY), '昨天', '昨天零点')
  assert.equal(fmtDay(todayStart - 2 * DAY), '3月13日', '更早只给日期')
  assert.equal(fmtDay(new Date(2025, 11, 25).getTime()), '2025年12月25日', '跨年带年份')
})

test('fmtDay uses the English date shape when the interface is English', () => {
  const { fmtDay } = loadTime({ zh: false, nowMs: NOW })
  const todayStart = new Date(2026, 2, 15, 0, 0, 0).getTime()
  assert.equal(fmtDay(todayStart), 'Today')
  assert.equal(fmtDay(todayStart - 1), 'Yesterday')
  assert.equal(fmtDay(todayStart - 2 * DAY), '3/13', '英文用斜杠')
  assert.equal(fmtDay(new Date(2025, 11, 25).getTime()), '2025 12/25', '英文跨年用空格')
})

test('fmtHM zero-pads both hour and minute', () => {
  const { fmtHM } = loadTime({ zh: true, nowMs: NOW })
  assert.equal(fmtHM(new Date(2026, 2, 15, 9, 5, 0).getTime()), '09:05', '小时与分钟都要补零')
  assert.equal(fmtHM(new Date(2026, 2, 15, 0, 0, 0).getTime()), '00:00', '午夜')
  assert.equal(fmtHM(new Date(2026, 2, 15, 23, 59, 0).getTime()), '23:59')
  assert.equal(fmtHM(new Date(2026, 2, 15, 10, 30, 0).getTime()), '10:30', '两位数不补')
})

test('the 30-minute same-day gap is the anchor threshold', () => {
  // 阈值写死在 anchorTime 里；这里直接核源码字面量，改动即挂红。
  assert.match(src, /t - prev > 1800000/, '30 分钟阈值应为 1800000 毫秒')
  assert.match(src, /Time\.localDay\(prev\) !== Time\.localDay\(t\)/, '跨日优先于间隔判定')
})

test('Time exports exactly the four pure formatters', () => {
  const body = timeBody()
  const table = body.match(/return \{([\s\S]*?)\n    \}/)
  assert.ok(table, 'Time 导出表没找到')
  const exported = [...table[1].matchAll(/(\w+):\s*\1,/g)].map((m) => m[1]).sort()
  assert.deepEqual(exported, ['fmtDay', 'fmtHM', 'localDay', 'relTime'])
})

test('the four formatters stay DOM-free and state-free', () => {
  const body = timeBody()
  // 它们只读 T / zh / Date：出现 chat、state、document、el( 就说明有副作用。
  const banned = ['chat', 'state', 'document', 'el(', 'localStorage', 'appendChild']
  const hit = banned.filter((needle) => body.includes(needle))
  assert.deepEqual(hit, [], `时间格式化函数里出现了副作用依赖: ${hit.join(', ')}`)
})
