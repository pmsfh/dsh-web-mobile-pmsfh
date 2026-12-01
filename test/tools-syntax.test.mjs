// 工具脚本语法防线：tools/ 不在 tsconfig 的 include 里，`npm test` 也不会
// 主动加载它们；脚本写坏只有人工执行时才暴露。这里用 `node --check` 逐个
// 解析 .mjs（支持 ESM 与顶层 await），让语法错误在本地测试和 CI 即挂红。
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

function walk(dir, prefix = '') {
  const out = []
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    const rel = prefix ? `${prefix}/${name}` : name
    if (fs.statSync(full).isDirectory()) out.push(...walk(full, rel))
    else if (name.endsWith('.mjs')) out.push(rel)
  }
  return out
}

const files = walk(path.join(root, 'tools')).sort()

for (const rel of files) {
  test(`compiles without syntax errors: tools/${rel}`, () => {
    execFileSync(process.execPath, ['--check', path.join(root, 'tools', rel)], {
      stdio: 'pipe',
    })
  })
}