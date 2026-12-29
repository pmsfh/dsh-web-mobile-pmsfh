// RPC 层防线：Rpc 命名空间的导出面与端点表是宿主协议的地基。导出面收窄后
// （ENDPOINTS / wrapReq / wrapSelf / RPC_TIMEOUT_MS 保持私有）需要一条断言钉住
// 边界——哪天有人把私有符号挪进导出表，或把外部真用到的四个摘掉，这里挂红。
// 端点表的 wire 名同样钉死：模型目录由 loadModelCatalog 先打 models/catalog，
// 未命中再回退 session/modelCatalog；改错名字不会挂任何单测，只会在真机上 404。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const src = fs.readFileSync(fileURLToPath(new URL('../mobile/app.js', import.meta.url)), 'utf8')

function namespaceBody() {
  const open = src.indexOf('var Rpc = (function () {')
  assert.ok(open >= 0, 'Rpc 命名空间没找到')
  const close = src.indexOf('})()', open)
  assert.ok(close > open, 'Rpc 命名空间没有闭合')
  return src.slice(open, close)
}

/** 剥掉注释与字符串字面量，保留换行与偏移。 */
function codeOnly(text) {
  const ch = Array.from(text)
  const n = text.length
  let k = 0
  let q = null
  while (k < n) {
    const c = text[k]
    if (q) {
      if (c === '\\') {
        ch[k] = ' '
        if (k + 1 < n && ch[k + 1] !== '\n') ch[k + 1] = ' '
        k += 2
        continue
      }
      if (c === q) q = null
      if (ch[k] !== '\n') ch[k] = ' '
      k += 1
      continue
    }
    if (text.slice(k, k + 2) === '//') {
      while (k < n && text[k] !== '\n') { ch[k] = ' '; k += 1 }
      continue
    }
    if (text.slice(k, k + 2) === '/*') {
      let e = text.indexOf('*/', k + 2)
      e = e < 0 ? n : e + 2
      for (let t = k; t < e; t++) {
        if (ch[t] !== '\n') ch[t] = ' '
      }
      k = e
      continue
    }
    if (c === "'" || c === '"' || c === '`') q = c
    k += 1
  }
  return ch.join('')
}

const body = namespaceBody()
const lines = src.split('\n')
const openLine = lines.findIndex((l) => l.includes('var Rpc = (function () {'))
const start = lines.findIndex((l, i) => i > openLine && l === '    return {')
assert.ok(start > openLine, 'Rpc 导出表没找到')
const exported = []
for (let i = start + 1; i < lines.length; i++) {
  if (lines[i] === '    }') break
  const m = lines[i].match(/^      (\w+): (\w+),$/)
  assert.ok(m, `导出表行格式异常: ${JSON.stringify(lines[i])}`)
  assert.equal(m[1], m[2], `导出名与函数名不一致: ${lines[i]}`)
  exported.push(m[1])
}

test('Rpc exports exactly the four symbols the page calls from outside', () => {
  assert.deepEqual(exported.sort(), ['UPLOAD_TIMEOUT_MS', 'isRpcTimeout', 'rpc', 'rpcId'])
})

test('the endpoint table keeps its wire names', () => {
  // rpc() 内部别名 → 真实 wire 端点。改名会让真机请求 404，单测发现不了。
  const expected = {
    'session.list': 'session/list',
    'session.create': 'session/create',
    'session.prompt': 'session/prompt',
    'session.cancel': 'session/cancel',
    'session.selectModel': 'session/selectModel',
    'session.events': 'session/events',
    'session.state': 'session/state',
    'workspace.create': 'workspace/create',
    'workspace.rename': 'workspace/rename',
    'workspace.delete': 'workspace/delete',
    'workspace.archiveSession': 'workspace/archiveSession',
    'host.listDirectory': 'directoryPicker/list',
    'host.createDirectory': 'directoryPicker/createDirectory',
    'commands/execute': 'commands/execute',
    'commands/list': 'commands/list',
    'fileUploads/upload': 'fileUploads/upload',
    'workspaceFiles/list': 'workspaceFiles/list',
    'workspaceFiles/readBytes': 'workspaceFiles/readBytes',
    '$events/result': '$events/result',
  }
  const table = body.slice(body.indexOf('var ENDPOINTS = {'), body.indexOf('\n    }', body.indexOf('var ENDPOINTS = {')))
  const problems = []
  for (const [alias, wire] of Object.entries(expected)) {
    const m = table.match(new RegExp(`'${alias.replace(/[$/]/g, '\\$&')}':\\s*\\['([^']+)'`))
    if (!m) { problems.push(`${alias}: 表里没有这一条`); continue }
    if (m[1] !== wire) problems.push(`${alias}: wire 名 ${m[1]} ≠ ${wire}`)
  }
  const actual = [...table.matchAll(/'([^']+)':\s*\['([^']+)'/g)].map((m) => m[1])
  const extra = actual.filter((k) => !(k in expected))
  if (extra.length) problems.push(`表里多了未登记的别名: ${extra.join(', ')}`)
  assert.deepEqual(problems, [], `端点表与钉住的值不一致:\n- ${problems.join('\n- ')}`)
})

test('the two timeout ceilings keep their values', () => {
  // 默认 60 秒；上传单独放宽到 300 秒（8 MB 转 base64 约 10.7 MB，弱网 60 秒传不完）。
  assert.match(body, /var RPC_TIMEOUT_MS = 60000\b/, '默认 RPC 超时应为 60000 毫秒')
  assert.match(body, /var UPLOAD_TIMEOUT_MS = 300000\b/, '上传超时应为 300000 毫秒')
  assert.match(body, /timeoutMs \|\| RPC_TIMEOUT_MS/, 'rpc() 应支持按调用覆盖超时')
})

test('rpc sends the client-request envelope with a fresh rpcId', () => {
  assert.match(body, /type: 'client-request'/, '请求信封类型')
  assert.match(body, /rpcId: rpcId\(\)/, '每次请求铸造新的 rpcId')
  assert.match(body, /payload: \{ args: map\[1\]\(payload \|\| \{\}\) \}/, '参数按端点表包装后放进 args')
})

test('timeout errors carry the marker callers check', () => {
  assert.match(body, /te\.timeout = true/, '超时错误带 timeout 标记')
  assert.match(body, /function isRpcTimeout\([^)]*\) \{ return !!\(e && e\.timeout === true\) \}/, 'isRpcTimeout 判定')
})

test('401 goes to the login page rather than surfacing as an RPC error', () => {
  // 不读 body 的分支各自 settle；200 路径的定时器要活到 json() 完成（#37-2）。
  assert.match(body, /if \(r\.status === 401\) \{ settle\(\); gotoLogin\(\); throw new Error\('unauthorized'\) \}/)
})

test('the timeout window covers the body: a mid-body abort still carries the marker', () => {
  // 响应头到了不能清定时器；json() 阶段被中止抛的是 AbortError，要转成带标记的错误，
  // 否则调用方的 catch 会再弹一次失败提示。
  assert.match(body, /return r\.json\(\)\.then\(function \(full\) \{ settle\(\); return full \}, function \(e\) \{\s*settle\(\)\s*throw ctrl\.signal\.aborted \? timedOut\(\) : e\s*\}\)/)
  assert.doesNotMatch(body, /\}\)\.then\(function \(r\) \{\s*settle\(\)/, 'settle must not run as soon as the headers arrive')
})

test('the private helpers stay inside the namespace', () => {
  const inner = codeOnly(body.slice(0, body.indexOf('    return {')))
  const privateNames = ['ENDPOINTS', 'wrapReq', 'wrapSelf', 'RPC_TIMEOUT_MS']
  const leaked = privateNames.filter((n) => new RegExp(`Rpc\\.${n}\\b`).test(src))
  assert.deepEqual(leaked, [], `私有符号被当外部引用了: ${leaked.join(', ')}`)
  for (const n of privateNames) {
    assert.ok(new RegExp(`(?<![.\\w])${n}\\b`).test(inner), `${n} 应在命名空间体内定义或引用`)
  }
})
