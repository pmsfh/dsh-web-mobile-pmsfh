// #48-3：README 中英对账防线——此前全靠人工，#45 初审漏过英文版。
// 只比结构（L2 段数 + 逐段 `- ` 条目数），不比标题文字（两边语言不同）。
// 变异验证：英文版删一条 bullet 挂红。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function sections(/** @type {string} */ file) {
  const lines = readFileSync(new URL(file, import.meta.url), 'utf8').split('\n')
  const out = []
  let cur = null
  for (const line of lines) {
    if (line.startsWith('## ')) { cur = { title: line.slice(3).trim(), items: 0 }; out.push(cur) }
    else if (cur && /^- /.test(line)) cur.items++
  }
  return out
}

test('README zh/en keep the same section count and per-section bullet counts', () => {
  const zh = sections('../README.md')
  const en = sections('../README.en.md')
  // 两份都读到了东西（文件缺失会抛错；空文件/改标题层级在这里挂）
  assert.ok(zh.length >= 10, `zh sections: ${zh.length}`)
  assert.ok(en.length >= 10, `en sections: ${en.length}`)
  assert.equal(zh.length, en.length, `section count: zh ${zh.length} vs en ${en.length}`)
  for (let i = 0; i < zh.length; i++) {
    assert.equal(zh[i].items, en[i].items, `section #${i + 1} (zh「${zh[i].title}」| en「${en[i].title}」): zh ${zh[i].items} vs en ${en[i].items}`)
  }
})

test('the known-limitations section exists on both sides with the same number of entries', () => {
  const zh = sections('../README.md')
  const en = sections('../README.en.md')
  const zhLim = zh.find((s) => /已知限制/.test(s.title))
  const enLim = en.find((s) => /known limitations/i.test(s.title))
  assert.ok(zhLim, 'zh README carries a 已知限制 section')
  assert.ok(enLim, 'en README carries a Known limitations section')
  assert.ok(zhLim.items >= 8, `zh entries: ${zhLim.items}`)
  assert.equal(zhLim.items, enLim.items, `known limitations: zh ${zhLim.items} vs en ${enLim.items}`)
})
