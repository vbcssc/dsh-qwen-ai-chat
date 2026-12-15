import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, resolveConfig, mapUsage, name, inject } from '../lib/index.js'
import { QwenAiBridge, parseUsageFromSse, buildFileBlock, DEFAULT_PORT, DEFAULT_HOME, QWEN_AI_CONTEXT_WINDOW } from '../lib/bridge.mjs'

/** 记录注册了哪些工具的假 ctx。 */
function fakeCtx() {
  const tools = []
  return {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    registered: tools,
  }
}

test('插件元信息', () => {
  assert.equal(name, 'dsh-qwen-ai-chat')
  assert.deepEqual(inject, ['tools'])
})

test('resolveConfig 给出可用默认值', () => {
  const c = resolveConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, DEFAULT_PORT)
  assert.ok(c.chromeExe.toLowerCase().endsWith('chrome.exe'))
  assert.equal(c.homeUrl, DEFAULT_HOME)
  assert.equal(c.timeoutMs, 180000)
  assert.equal(c.autoLaunch, true)
  assert.equal(c.appMode, true)
  assert.equal(c.autoThinking, true)
})

test('autoThinking 默认开，可以显式关掉', () => {
  assert.equal(resolveConfig({}).autoThinking, true)
  assert.equal(resolveConfig({ autoThinking: false }).autoThinking, false)
})

test('resolveConfig 接受覆盖，并拒绝无效数值', () => {
  const c = resolveConfig({
    cdpPort: 9444,
    timeoutMs: 90000,
    autoLaunch: false,
    appMode: false,
    profileDir: '  D:\\tmp\\profile  ',
  })
  assert.equal(c.cdpPort, 9444)
  assert.equal(c.timeoutMs, 90000)
  assert.equal(c.autoLaunch, false)
  assert.equal(c.appMode, false)
  assert.equal(c.profileDir, 'D:\\tmp\\profile')

  const bad = resolveConfig({ cdpPort: -1, timeoutMs: 'x' })
  assert.equal(bad.cdpPort, DEFAULT_PORT)
  assert.equal(bad.timeoutMs, 180000)
})

test('enabled:false 时一个工具都不注册', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.registered.length, 0)
})

test('注册 qwen_ai_chat 与 qwen_ai_status', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.deepEqual(ctx.registered.map((t) => t.name).sort(), ['qwen_ai_chat', 'qwen_ai_status'])
})

test('qwen_ai_chat 的 schema 声明 prompt / files / timeout_ms', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  assert.deepEqual(chat.parameters.required, ['prompt'])
  assert.equal(chat.parameters.properties.prompt.type, 'string')
  assert.equal(chat.parameters.properties.files.type, 'array')
  assert.equal(chat.parameters.properties.files.items.type, 'string')
  assert.equal(chat.parameters.properties.timeout_ms.type, 'number')
  assert.equal(chat.parameters.additionalProperties, false)
})

test('描述里写清「读成文本注入」而不是上传', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  assert.match(chat.description, /读取成文本拼进消息/)
  // 必须提醒上传只给摘要，否则模型会以为附件走平台上传也能看到全文
  assert.match(chat.description, /摘要/)
})

test('描述提到平台的单次上传额度', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  assert.match(chat.description, /图片 5 个/)
  assert.match(chat.description, /文档 1 个/)
})

test('buildFileBlock 拼出带路径标记的文件块', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwai-test-'))
  const a = path.join(dir, 'a.c')
  const b = path.join(dir, 'b.h')
  fs.writeFileSync(a, 'int main() { return 0; }')
  fs.writeFileSync(b, '#define X 1')
  try {
    const block = buildFileBlock([a, b])
    assert.match(block.text, /===== 文件：.*a\.c =====/)
    assert.match(block.text, /int main\(\)/)
    assert.match(block.text, /===== 文件结束：a\.c =====/)
    assert.match(block.text, /#define X 1/)
    assert.equal(block.names.length, 2)
    assert.ok(block.bytes > 20)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildFileBlock 对空输入返回空块', () => {
  assert.deepEqual(buildFileBlock([]), { text: '', bytes: 0, names: [] })
  assert.deepEqual(buildFileBlock(undefined), { text: '', bytes: 0, names: [] })
})

test('buildFileBlock 拒绝相对路径、不存在的文件、目录', () => {
  assert.throws(() => buildFileBlock(['relative.c']), /绝对路径/)
  assert.throws(() => buildFileBlock([path.join(os.tmpdir(), 'definitely-not-here-12345.c')]), /不存在/)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwai-dir-'))
  try {
    assert.throws(() => buildFileBlock([dir]), /目录/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ask 拒绝空 prompt', async () => {
  const b = new QwenAiBridge({ port: 65530 })
  await assert.rejects(() => b.ask({ prompt: '   ' }), /prompt 不能为空/)
})

test('status 在端口不通时如实报告', async () => {
  const b = new QwenAiBridge({ port: 65529, autoLaunch: false })
  const s = await b.status()
  assert.equal(s.cdpAlive, false)
  assert.equal(s.port, 65529)
  assert.equal(s.pageFound, false)
  assert.equal(typeof s.chromeExeExists, 'boolean')
})

const SSE_SAMPLE = [
  'data: {"d":"{\\"messages\\":[{\\"role\\":\\"assistant\\",\\"status\\":\\"RUNNING\\",\\"usage\\":{\\"input_tokens\\":73,\\"output_tokens\\":1,\\"total_tokens\\":74}}]}"}',
  'data: {"d":"{\\"messages\\":[{\\"role\\":\\"assistant\\",\\"status\\":\\"FINISHED\\",\\"usage\\":{\\"input_tokens\\":73,\\"output_tokens\\":14,\\"total_tokens\\":87}}]}"}',
].join('\n')

test('parseUsageFromSse 从转义的 SSE 里取最后一个 usage', () => {
  const u = parseUsageFromSse(SSE_SAMPLE)
  assert.deepEqual(u, { input_tokens: 73, output_tokens: 14, total_tokens: 87 })
  // 未转义的普通 JSON 也能解析
  assert.deepEqual(parseUsageFromSse('{"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}'), { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
  // 没有 usage 的文本返回 null
  assert.equal(parseUsageFromSse('data: hello'), null)
  assert.equal(parseUsageFromSse(''), null)
  assert.equal(parseUsageFromSse(null), null)
})

test('mapUsage 把 bridge 的 usage 转成 snake_case，缺的字段不写', () => {
  const u = mapUsage({ inputTokens: 73, outputTokens: 14, totalTokens: 87, contextWindow: 1000000, progress: 0.000087, percent: 0.0087, capturedAt: 1797319902480 })
  assert.equal(u.input_tokens, 73)
  assert.equal(u.output_tokens, 14)
  assert.equal(u.total_tokens, 87)
  assert.equal(u.context_window, 1000000)
  assert.equal(u.percent, 0.0087)
  assert.equal(u.progress, 0.000087)
  assert.equal(u.capturedAt, undefined)
  assert.equal(mapUsage(null), undefined)
  assert.equal(mapUsage({ inputTokens: null, percent: undefined }), undefined)
})

test('qwen_ai_chat 的输出 schema 声明 usage 对象', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const u = chat.output.schema.properties.usage
  assert.equal(u.type, 'object')
  assert.equal(u.additionalProperties, false)
  assert.deepEqual(Object.keys(u.properties).sort(), ['context_window', 'input_tokens', 'output_tokens', 'percent', 'progress', 'total_tokens'])
})

test('描述里说明 usage 各字段的含义', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  assert.match(chat.description, /usage\.percent/)
  assert.match(chat.description, /input_tokens/)
  assert.match(chat.description, /ContextWindow/)
})

test('render 在拿到 usage 时显示上下文百分比，没拿到时不显示', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const withUsage = chat.output.render({}, { ok: true, answer: 'OK', seconds: 10.7, usage: { percent: 0.0087 } })
  assert.match(withUsage[0].text, /上下文已用 0\.01%/)
  const without = chat.output.render({}, { ok: true, answer: 'OK', seconds: 10.7 })
  assert.doesNotMatch(without[0].text, /上下文已用/)
})

test('readUsage 从捕获到的 usage 计算百分比', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b._usageLast = { input_tokens: 73, output_tokens: 14, total_tokens: 87, capturedAt: 123 }
  const u = await b.readUsage()
  assert.equal(u.inputTokens, 73)
  assert.equal(u.outputTokens, 14)
  assert.equal(u.totalTokens, 87)
  assert.equal(u.contextWindow, QWEN_AI_CONTEXT_WINDOW)
  assert.ok(Math.abs(u.percent - 87 / 10000) < 1e-12)
  b._usageLast = null
  assert.equal(await b.readUsage(), null)
})

test('_onUsageEvent 只跟踪 console4Json，在 loadingFinished 后取响应体解析', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const calls = []
  b.session = { send: async (method) => { calls.push(method); if (method === 'Network.getResponseBody') return { body: SSE_SAMPLE }; return {} } }
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'other', request: { url: 'https://example.com/foo.js' } } })
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'r1', request: { url: 'https://cs-stream.qianwenai.com/sse/console4Json/abc' } } })
  // 不相关请求的 loadingFinished 不触发取响应体
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'other' } })
  assert.deepEqual(calls, [])
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'r1' } })
  assert.deepEqual(calls, ['Network.getResponseBody'])
  assert.equal(b._usageLast.total_tokens, 87)
  assert.equal(b._usageLast.output_tokens, 14)
})

test('QwenAiBridge 带有用量捕获方法', () => {
  assert.equal(typeof QwenAiBridge.prototype.startUsageCapture, 'function')
  assert.equal(typeof QwenAiBridge.prototype.resetUsage, 'function')
  assert.equal(typeof QwenAiBridge.prototype.readUsage, 'function')
  assert.equal(QWEN_AI_CONTEXT_WINDOW, 1000000)
})
