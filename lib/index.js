/**
 * dsh-qwen-ai-chat —— 让 DSH 里的 agent 用上千问 AI 平台的 Qwen4-Max 体验对话。
 *
 * 和 dsh-qwen-chat 的区别：那个驱动 www.qianwen.com（消费端网页版，有登录态、
 * 有历史会话）；这个驱动 platform.qianwenai.com 的体验页（未登录可用、单会话、
 * 刷新即新对话）。
 *
 * 关键取舍：文件不走平台的附件上传。实测上传后模型只拿到摘要
 * （「我目前收到的只是你粘贴过来的摘要片段」），所以这里把文件内容读成文本
 * 注入发送框，模型才看得到全文。
 *
 * @module dsh-qwen-ai-chat
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'

export const name = 'dsh-qwen-ai-chat'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHAT_MJS = path.join(HERE, '..', 'tools', 'chat.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9336,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  homeUrl: 'https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat',
  timeoutMs: 180000,
  autoLaunch: true,
  appMode: true,
  autoThinking: true,
}

/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d)
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: str(c.chromeExe, DEFAULTS.chromeExe),
    profileDir: typeof c.profileDir === 'string' ? c.profileDir.trim() : DEFAULTS.profileDir,
    homeUrl: str(c.homeUrl, DEFAULTS.homeUrl),
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    autoLaunch: c.autoLaunch === undefined ? DEFAULTS.autoLaunch : Boolean(c.autoLaunch),
    appMode: c.appMode === undefined ? DEFAULTS.appMode : Boolean(c.appMode),
    autoThinking: c.autoThinking === undefined ? DEFAULTS.autoThinking : Boolean(c.autoThinking),
  }
}

/**
 * 跑一次 tools/chat.mjs，返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {object} payload 传给脚本的 JSON（从 stdin 进）
 * @param {{signal?: AbortSignal, timeoutMs: number}} opts
 */
function runScript(runtime, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [CHAT_MJS, '--stdin-json', '--json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: `子进程超时（>${Math.round((opts.timeoutMs + 30000) / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: '调用被取消' })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      const jsonText = stdout.startsWith('{') ? stdout : (stdout.slice(stdout.indexOf('{')) || '')
      try {
        finish(JSON.parse(jsonText))
      } catch {
        finish({ ok: false, error: (stderr || stdout || '执行失败（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

/**
 * 生成 qwen_ai_chat 的描述。
 *
 * 说明里必须写清「文件是读成文本注入、不是上传」，否则模型会以为走了平台
 * 的附件功能，进而对「模型能看到全文」产生错误预期。
 */
function buildChatDescription() {
  return [
    '把问题发给千问 AI 平台的 Qwen4-Max 体验对话（platform.qianwenai.com），拿回纯文本回答。',
    '免登录可用，适合当第二意见、让免费模型读整份代码文件、或做中文写作。',
    '',
    'files 参数：传本地文件的绝对路径，插件会把**文件内容读取成文本拼进消息**，',
    '所以模型能看到全文。这一点很重要——该平台自带的附件上传只会把摘要交给模型',
    '（实测上传 README.md 后模型回答「只收到摘要片段」），所以这里不走上传。',
    '单次注入上限约 30 万字符；文件更多时请分多次调用，或只发关键文件。',
    '',
    '平台自身的上传额度（仅在你想让人手动上传时相关）：图片 5 个、视频 1 个、',
    '文档 1 个、音频 1 个。',
    '',
    '这个工具**只能同步等待**：它驱动的是模型体验页，单会话、刷新即新对话，',
    '没有可回访的会话，所以做不了「先提交、稍后取结果」。其他几个 chat 工具都支持',
    'wait: false 异步提交，这一个不行——长任务要么加大 timeout_ms，要么换别的工具。',
    '',
    '上下文用量：每次回答的返回值里带 usage，是本轮 console4Json 响应里的真实统计——',
    'input_tokens 是本轮输入 tokens（含历史上下文），output_tokens 是回答消耗，',
    'context_window 是页面模型信息里的 ContextWindow（1000000）；',
    'usage.percent = total_tokens / context_window × 100。要判断还剩多少空间，看 usage.percent。',
  ].join('\n')
}

/**
 * 把 bridge 的 usage 转成工具输出的 snake_case 字段。
 * 只带上确实拿到的数字（null / undefined 不写，免得 schema 校验失败）。
 */
export function mapUsage(u) {
  if (!u || typeof u !== 'object') return undefined
  const num = (v) => (v === null || v === undefined || v === '' ? undefined : (Number.isFinite(Number(v)) ? Number(v) : undefined))
  const out = {}
  for (const [from, to] of [
    ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'], ['totalTokens', 'total_tokens'],
    ['contextWindow', 'context_window'], ['percent', 'percent'], ['progress', 'progress'],
  ]) {
    const v = num(u[from])
    if (v !== undefined) out[to] = v
  }
  return Object.keys(out).length ? out : undefined
}

/** qwen_ai_chat 的输出结构。 */
const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      answer: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } },
      injected_bytes: { type: 'number' },
      message_chars: { type: 'number' },
      truncated: { type: 'boolean' },
      seconds: { type: 'number' },
      thinking: { type: 'string', description: '「深度思考」开关的处理结果：clicked / already / no-button / skipped' },
      usage: {
        type: 'object',
        description: '本轮回答的上下文用量，来自 console4Json 的 SSE 响应：'
          + 'input_tokens 是本轮输入 tokens（含历史上下文），output_tokens 是回答消耗，'
          + 'context_window 是页面模型信息里的 ContextWindow（1000000），'
          + 'percent = total_tokens / context_window × 100。只反映最近一次回答时的状态；没抓到响应时不出现。',
        properties: {
          input_tokens: { type: 'number', description: '本轮输入 tokens（含历史上下文）' },
          output_tokens: { type: 'number', description: '本轮回答输出 tokens' },
          total_tokens: { type: 'number', description: '输入 + 输出' },
          context_window: { type: 'number', description: '模型上下文窗口大小（页面模型信息里的 ContextWindow）' },
          percent: { type: 'number', description: '已用百分比，0~100' },
          progress: { type: 'number', description: '已用比例，0~1，等于 percent/100' },
        },
        additionalProperties: false,
      },
      error: { type: 'string' },
    },
    required: ['ok'],
  },
  render: (_args, value) => {
    if (!value.ok) return [{ type: 'text', text: `千问 AI 平台调用失败：${value.error || '未知错误'}` }]
    const bits = []
    if (value.seconds) bits.push(`${value.seconds.toFixed(1)}s`)
    if (value.files?.length) bits.push(`${value.files.length} 个文件`)
    if (value.message_chars) bits.push(`${value.message_chars} 字符`)
    if (value.truncated) bits.push('被截断')
    if (value.usage && Number.isFinite(Number(value.usage.percent))) bits.push(`上下文已用 ${Number(value.usage.percent).toFixed(2)}%`)
    return [{ type: 'text', text: `千问 AI 平台 · ${bits.join(' · ')}\n\n${value.answer || ''}` }]
  },
}

/** qwen_ai_status 的输出结构。 */
const STATUS_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cdpAlive: { type: 'boolean' },
      port: { type: 'number' },
      pageFound: { type: 'boolean' },
      url: { type: 'string' },
      chromeExeExists: { type: 'boolean' },
      profileDirExists: { type: 'boolean' },
      hint: { type: 'string' },
    },
    required: ['cdpAlive', 'port', 'pageFound'],
  },
  render: (_args, value) => [{
    type: 'text',
    text: value.cdpAlive
      ? `千问 AI 平台：调试端口 ${value.port} 在线${value.pageFound ? '，页面已就绪' : '，但没有找到对话页'}`
      : `千问 AI 平台：调试端口 ${value.port} 没有响应（插件会在下次调用时自动拉起 Chrome）`,
  }],
}

/**
 * 注册工具。
 * @param {object} ctx DSH 上下文
 * @param {object} rawConfig 插件配置
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtimePromise = null
  const getRuntime = () => {
    if (!runtimePromise) runtimePromise = resolveRuntime()
    return runtimePromise
  }

  ctx.tools.register({
    name: 'qwen_ai_chat',
    description: buildChatDescription(config),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: '要问千问 AI 平台的问题或指令。文本加文件内容合计不超过 30 万字符。',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '随附文件的绝对路径。这里走的是内容注入而不是平台自带的上传——'
            + '那个平台的附件上传只把摘要交给模型（实测模型自己说「我收到的只是摘要片段」），'
            + '所以插件改成把文件读成文本拼进消息，模型看到的才是全文。'
            + '代价是内容计入 30 万字符上限。传文件时 prompt 里只写要它做什么。',
        },
        timeout_ms: {
          type: 'number',
          description: `等待上限（毫秒），默认 ${config.timeoutMs}。文件很大时建议调到 300000。`,
        },
      },
      required: ['prompt'],
    },
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      if (!prompt.trim()) throw new Error('prompt 不能为空')
      const files = Array.isArray(args?.files) ? args.files.map((f) => String(f ?? '')).filter(Boolean) : []
      const timeoutMs = Number(args?.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs

      const runtime = await getRuntime()
      const r = await runScript(runtime, {
        prompt,
        files,
        timeoutMs,
        cdpPort: config.cdpPort,
        chromeExe: config.chromeExe,
        homeUrl: config.homeUrl,
        autoThinking: config.autoThinking,
      }, { signal: exec?.signal, timeoutMs })

      if (!r.ok) {
        return {
          ok: false,
          ...(r.error ? { error: String(r.error) } : {}),
        }
      }
      return {
        ok: true,
        answer: String(r.answer ?? ''),
        ...(Array.isArray(r.files) && r.files.length ? { files: r.files.map(String) } : {}),
        ...(Number.isFinite(Number(r.injected_bytes)) ? { injected_bytes: Number(r.injected_bytes) } : {}),
        ...(Number.isFinite(Number(r.message_chars)) ? { message_chars: Number(r.message_chars) } : {}),
        ...(r.truncated === undefined ? {} : { truncated: Boolean(r.truncated) }),
        ...(Number.isFinite(Number(r.seconds)) ? { seconds: Number(r.seconds) } : {}),
        ...(r.thinking ? { thinking: String(r.thinking) } : {}),
        ...(mapUsage(r.usage) ? { usage: mapUsage(r.usage) } : {}),
      }
    },
  })

  ctx.tools.register({
    name: 'qwen_ai_status',
    description: '检查千问 AI 平台（Qwen4-Max 体验页）的 CDP 连接状态：端口是否在监听、页面是否就绪、Chrome 与配置目录是否存在。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute() {
      const { QwenAiBridge } = await import('./bridge.mjs')
      const bridge = new QwenAiBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        homeUrl: config.homeUrl,
        autoLaunch: false,
      })
      const r = await bridge.status()
      const hint = r.cdpAlive
        ? (r.pageFound ? '' : '端口在线但没有对话页，下次调用会导航过去。')
        : '端口没有响应；下次 qwen_ai_chat 会自动拉起 Chrome。'
      return {
        cdpAlive: Boolean(r.cdpAlive),
        port: Number(r.port) || config.cdpPort,
        pageFound: Boolean(r.pageFound),
        ...(r.url ? { url: String(r.url) } : {}),
        ...(r.chromeExeExists === undefined ? {} : { chromeExeExists: Boolean(r.chromeExeExists) }),
        ...(r.profileDirExists === undefined ? {} : { profileDirExists: Boolean(r.profileDirExists) }),
        ...(hint ? { hint } : {}),
      }
    },
  })
}
