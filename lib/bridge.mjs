/**
 * 千问 AI 平台（platform.qianwenai.com）的 CDP 驱动。
 *
 * 这个体验页和 www.qianwen.com 是两个不同的站点：域名、DOM、账号体系都不同，
 * 而且是单会话——没有历史列表，刷新页面就是一个新对话。
 *
 * 关键事实（2026-12 实测）：
 * - 未登录就能对话，页面提示「登录可领取 100 万 tokens 免费推理额度」是优惠不是门槛。
 * - 上传附件只给模型摘要（实测 README.md 传上去后模型说「只收到摘要片段」），
 *   所以想让模型看到完整内容，只能把文件内容注入发送框。
 * - 输入框是 ProseMirror，能接受 14 万+ 字符，insertText 30k 只要 36ms。
 *   清空不能用 execCommand，必须 Ctrl+A + Backspace。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const DEFAULT_PORT = 9336
export const DEFAULT_HOME = 'https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat'
export const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

const COMPOSER_SEL = '.composer-editable, [contenteditable="true"]'
const SEND_SEL = 'button[aria-label="发送消息"]'
const ANSWER_SEL = '.ant-bubble-start .x-markdown, .ant-bubble-start .ant-markdown'

/** 注入的文件内容上限。实测 14 万字符能正常插入并发送，留一倍余量。 */
const MAX_INJECT_CHARS = 300000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 一条 CDP 连接。 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._closed = false
    this._listeners = new Set()
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) {
        // 事件（没有 id）：分发给订阅者；订阅者抛错不影响命令通道
        for (const fn of this._listeners) { try { fn(msg) } catch { /* 订阅者自己的异常 */ } }
        return
      }
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error
        ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
        : p.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error('CDP socket closed'))
      this._pending.clear()
    })
    ws.addEventListener('error', () => { /* close 事件兜底 */ })
  }

  /** 发一条 CDP 命令。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP socket closed'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  /** 订阅 CDP 事件（带 msg.method 的消息）。返回取消订阅的函数。 */
  onEvent(fn) {
    this._listeners.add(fn)
    return () => { this._listeners.delete(fn) }
  }

  /** 在页面里求值。 */
  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 400))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* 已关闭 */ }
  }
}

/** CDP 端口是否在监听。 */
export async function isCdpAlive(port, timeoutMs = 1500) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal })
    clearTimeout(t)
    return r.ok
  } catch {
    return false
  }
}

/** 列出 CDP 页面。 */
export async function listTargets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json`)
  if (!r.ok) throw new Error(`读取 CDP 页面列表失败（HTTP ${r.status}）`)
  return await r.json()
}

/** 打开一条 WebSocket。 */
function openWebSocket(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const t = setTimeout(() => { try { ws.close() } catch { /* ignore */ } reject(new Error('连接 CDP 超时')) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(t); resolve(ws) }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('连接 CDP 失败')) }, { once: true })
  })
}

/**
 * 把本地文件拼成一段可注入的消息。
 *
 * 平台的附件上传只把摘要给模型（实测模型明确说「只收到摘要片段」），
 * 所以分析代码这类需要读全文的场景必须走注入。
 *
 * @param {string[]} files 绝对路径
 * @returns {{ text: string, bytes: number, names: string[] }}
 */
export function buildFileBlock(files) {
  if (!Array.isArray(files) || !files.length) return { text: '', bytes: 0, names: [] }
  const parts = []
  const names = []
  let bytes = 0
  for (const p of files) {
    if (!path.isAbsolute(p)) throw new Error(`files 必须是绝对路径：${p}`)
    if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`)
    const st = fs.statSync(p)
    if (st.isDirectory()) throw new Error(`files 只接受文件，不接受目录：${p}`)
    const content = fs.readFileSync(p, 'utf8')
    bytes += Buffer.byteLength(content, 'utf8')
    names.push(path.basename(p))
    parts.push(`===== 文件：${p} =====\n${content}\n===== 文件结束：${path.basename(p)} =====`)
  }
  return { text: parts.join('\n\n'), bytes, names }
}

/** 千问 AI 平台（Qwen4-Max 体验页）的驱动。 */
/**
 * Qwen4-Max 的上下文窗口：来自页面模型信息接口响应里的
 * `"ModelInfo":{"ContextWindow":1000000,...}`（同一个响应里还有 contextWindow: 1000000）。
 */
export const QWEN_AI_CONTEXT_WINDOW = 1000000

/**
 * 从 console4Json 的 SSE 文本里找出最后一个 usage 对象。
 * 文本里的 JSON 可能被转义过（\"usage\":{...}），先还原再匹配。
 * 返回 { input_tokens, output_tokens, total_tokens } 或 null。
 */
export function parseUsageFromSse(text) {
  if (!text || typeof text !== 'string') return null
  if (text.indexOf('usage') < 0 || text.indexOf('total_tokens') < 0) return null
  let last = null
  try {
    const cleaned = text.indexOf('\\"usage\\"') >= 0 ? text.replace(/\\"/g, '"') : text
    const re = /"usage"\s*:\s*(\{[^{}]*\})/g
    let m
    while ((m = re.exec(cleaned))) {
      try {
        const u = JSON.parse(m[1])
        if (u && typeof u.total_tokens === 'number') last = u
      } catch { /* 跳过坏的片段 */ }
    }
  } catch { return null }
  return last
}

export class QwenAiBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.chromeExe = options.chromeExe ?? DEFAULT_CHROME
    this.profileDir = options.profileDir || QwenAiBridge.defaultProfileDir()
    this.homeUrl = options.homeUrl ?? DEFAULT_HOME
    this.timeoutMs = options.timeoutMs ?? 180000
    this.autoLaunch = options.autoLaunch !== false
    this.appMode = options.appMode !== false
    /** true = 每次发送前点亮输入框下方的「深度思考」。默认开：读代码要它想清楚。 */
    this.autoThinking = options.autoThinking !== false
    this.session = null
    /** 是否已经订阅了 Network 事件（用量从 completion 响应体里读） */
    this._usageCaptureStarted = false
    /** requestId → 正在跟踪的 console4Json 请求 */
    this._usageReqIds = new Map()
    /** 最近一次从响应体里解析出的 usage */
    this._usageLast = null
  }

  static defaultProfileDir() {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local')
    return path.join(local, 'dsh', 'chrome-profile-qwplatform')
  }

  /** 确保有带调试端口的页面并连上。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(`千问 AI 平台没有以调试模式运行（127.0.0.1:${this.port} 无响应）。\n` +
          `请手动启动：\n  "${this.chromeExe}" --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port} --app=${this.homeUrl}`)
      }
      if (!this.chromeExe || !fs.existsSync(this.chromeExe)) {
        throw new Error(`找不到 Chrome 主程序：${this.chromeExe || '(未配置 chromeExe)'}`)
      }
      fs.mkdirSync(this.profileDir, { recursive: true })
      const args = [
        `--remote-debugging-port=${this.port}`,
        `--user-data-dir=${this.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        this.appMode ? `--app=${this.homeUrl}` : this.homeUrl,
      ]
      const child = spawn(this.chromeExe, args, { detached: true, stdio: 'ignore' })
      child.unref()
      const deadline = Date.now() + launchTimeoutMs
      while (Date.now() < deadline) {
        if (await isCdpAlive(this.port)) break
        await sleep(600)
      }
      if (!(await isCdpAlive(this.port))) {
        throw new Error(`启动 Chrome 后 ${launchTimeoutMs / 1000}s 内 CDP 仍不可用（端口 ${this.port}）`)
      }
    }

    const targets = await listTargets(this.port)
    const page = targets.find((t) => t.type === 'page' && /qianwenai\.com/.test(t.url || ''))
      || targets.find((t) => t.type === 'page')
    if (!page) throw new Error('连上了 CDP，但没有任何页面可以操作')
    const ws = await openWebSocket(page.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, page)
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    // 开 Network 事件：completion 的 SSE 响应体里有 usage，等 loadingFinished 后取
    await this.startUsageCapture().catch(() => {})
    return this.session
  }

  /**
   * 开始捕获用量：订阅 CDP 的 Network 事件。
   *
   * Qwen4-Max 的回答走 fetch + SSE（cs-stream.qianwenai.com/sse/console4Json/<id>）。
   * 在页面里 clone 响应流会被 app 的 AbortController 打断（AbortError），拿不到正文；
   * 但 CDP 的 Network.getResponseBody 能在 loadingFinished 后拿到完整 SSE 文本。
   * 响应体里每个助手消息带 usage: { input_tokens, output_tokens, total_tokens }。
   */
  async startUsageCapture() {
    if (!this.session || this._usageCaptureStarted) return
    this._usageCaptureStarted = true
    this.session.onEvent((msg) => { this._onUsageEvent(msg).catch(() => {}) })
    await this.session.send('Network.enable').catch(() => {})
  }

  /** 事件处理：记住 console4Json 的 requestId，等它加载完再取响应体。 */
  async _onUsageEvent(msg) {
    if (!msg || !msg.method) return
    if (msg.method === 'Network.requestWillBeSent') {
      const url = String(msg.params?.request?.url || '')
      if (/console4Json/.test(url)) this._usageReqIds.set(msg.params.requestId, url)
      return
    }
    if (msg.method === 'Network.loadingFinished') {
      const id = msg.params?.requestId
      if (!this._usageReqIds.has(id)) return
      this._usageReqIds.delete(id)
      let text = ''
      try {
        const r = await this.session.send('Network.getResponseBody', { requestId: id })
        text = r?.body || ''
        if (r?.base64Encoded) text = Buffer.from(text, 'base64').toString('utf8')
      } catch { return }
      const u = parseUsageFromSse(text)
      if (u) this._usageLast = { ...u, capturedAt: Date.now() }
    }
  }

  /** 清掉上一轮留下的用量。 */
  async resetUsage() {
    this._usageLast = null
  }

  /**
   * 最近一次回答的上下文用量。
   * input_tokens 是本轮输入（含历史上下文），output_tokens / total_tokens 来自同一份响应。
   * 窗口取 QWEN_AI_CONTEXT_WINDOW（页面模型信息里的 ContextWindow）。
   * 还没抓到（刚导航、还没提问）时返回 null。
   */
  async readUsage() {
    const u = this._usageLast
    if (!u) return null
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
    const input = num(u.input_tokens)
    const output = num(u.output_tokens)
    const total = num(u.total_tokens) ?? ((input || 0) + (output || 0))
    const win = QWEN_AI_CONTEXT_WINDOW
    return {
      inputTokens: input,
      outputTokens: output,
      totalTokens: Number.isFinite(total) ? total : null,
      contextWindow: win,
      progress: Number.isFinite(total) && win > 0 ? total / win : null,
      percent: Number.isFinite(total) && win > 0 ? (total / win) * 100 : null,
      capturedAt: u.capturedAt || null,
    }
  }

  close() {
    this.session?.close()
    this.session = null
  }

  /** 输入框是否已渲染。 */
  async hasComposer() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      return !!(el && el.getBoundingClientRect().width > 0)
    })()`).catch(() => false)
  }

  /** 现在的页面地址。 */
  async currentUrl() {
    return await this.session.evaluate('location.href').catch(() => '')
  }

  /**
   * 开一个干净对话。
   *
   * 这个体验页是单会话：没有历史列表，也没有「新建」按钮，刷新就是新对话。
   *
   * 导航偶尔会落到 Chrome 的错误页（`chrome-error://chromewebdata/`，实测过一次，
   * 重试就恢复了），所以这里认那个 URL 并立刻重来一轮，而不是干等到超时。
   */
  async newChat({ timeoutMs = 45000 } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
      const deadline = Date.now() + Math.floor(timeoutMs / 2)
      while (Date.now() < deadline) {
        await sleep(500)
        if (/^chrome-error:/.test(await this.currentUrl())) break
        if (await this.hasComposer()) {
          await sleep(800)
          return true
        }
      }
    }
    return false
  }

  /** 清空输入框：ProseMirror 不认 execCommand，只能 Ctrl+A 后 Backspace。 */
  async clearComposer() {
    await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      if (el) el.focus()
      return true
    })()`).catch(() => {})
    await sleep(150)
    for (const type of ['keyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', {
        type, modifiers: 2, key: 'a', code: 'KeyA',
        windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
      })
    }
    await sleep(150)
    for (const type of ['rawKeyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', {
        type, key: 'Backspace', code: 'Backspace',
        windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
      })
    }
    await sleep(300)
    return await this.composerLength()
  }

  /** 输入框当前文本长度（空状态是 1，因为 ProseMirror 留一个换行）。 */
  async composerLength() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      return el ? el.innerText.length : -1
    })()`).catch(() => -1)
  }

  /** 往输入框里打字。 */
  async type(text) {
    await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      if (el) el.focus()
      return true
    })()`).catch(() => {})
    await sleep(200)
    await this.session.send('Input.insertText', { text }, 60000)
    await sleep(500)
  }

  /**
   * 读「深度思考」当前是否开着。
   *
   * 按钮没有 aria-pressed / aria-checked，只能看 class：开着时带
   * `bg-neutral-100 text-primary-550`，关着时是 `text-neutral-550`。
   * @returns {Promise<boolean|null>} null = 页面上找不到这个按钮
   */
  async thinkingOn() {
    const r = await this.session.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '深度思考')
      if (!b) return null
      return (b.className || '').toString().includes('bg-neutral-100')
    })()`).catch(() => null)
    return r === null || r === undefined ? null : Boolean(r)
  }

  /**
   * 摆正「深度思考」开关。
   * @param {boolean} on
   * @returns {Promise<'already'|'clicked'|'no-button'>}
   */
  async setThinking(on) {
    for (let i = 0; i < 20; i++) {
      if ((await this.thinkingOn()) !== null) break
      await sleep(400)
    }
    const cur = await this.thinkingOn()
    if (cur === null) return 'no-button'
    if (cur === Boolean(on)) return 'already'
    await this.session.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '深度思考')
      if (b) b.click()
      return true
    })()`).catch(() => {})
    await sleep(600)
    return 'clicked'
  }

  /**
   * 点发送。
   *
   * 这个按钮是 Ant Design 的，只认 DOM `el.click()`——CDP 的
   * `Input.dispatchMouseEvent` 打过去毫无反应（实测点了三次，bubble 仍是 0）。
   * 和千问网页版正好相反，那边必须用真实鼠标事件、el.click() 会被吞。
   * 所以这里先 el.click()，没效果再退回鼠标事件兜底。
   */
  async submit() {
    const btn = await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEND_SEL}')
      if (!el) return null
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return null
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        disabled: el.disabled || el.getAttribute('aria-disabled') === 'true',
      }
    })()`).catch(() => null)
    if (!btn) throw new Error('找不到发送按钮（页面结构可能变了）')
    if (btn.disabled) throw new Error('发送按钮是禁用的：输入框可能是空的，或附件还在解析')

    const before = await this.readAnswer()
    await this.session.evaluate(`(() => {
      const b = document.querySelector('${SEND_SEL}')
      if (b) b.click()
      return true
    })()`)
    await sleep(1500)

    // 没发出去时（按钮 DOM 逻辑变了），退回真实鼠标事件
    const after = await this.readAnswer()
    const cleared = (await this.composerLength()) <= 1
    if (after.count <= before.count && !cleared) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.session.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 })
      }
      await sleep(1200)
    }
    return true
  }

  /**
   * 读最后一条回答的正文。
   *
   * 开着「深度思考」时，一个 bubble 里会出现两个 .x-markdown：折叠的思考过程
   * （在 .ant-accordion-group 里）和正文。只取折叠区之外的那个，否则拿到的是
   * 思考内容、或者生成中那几个点。
   */
  async readAnswer() {
    const raw = await this.session.evaluate(`(() => {
      const bs = [...document.querySelectorAll('.ant-bubble-start')]
      if (!bs.length) return JSON.stringify({ count: 0, text: '' })
      const body = (b) => {
        const all = [...b.querySelectorAll('.x-markdown, .ant-markdown')]
        const md = all.find((el) => !el.closest('.ant-accordion-group'))
        if (!md) return ''
        const t = (md.innerText || '').trim()
        // 生成过程中的占位符，不算有内容
        return /^[.…·\\s]*$/.test(t) ? '' : t
      }
      const last = bs[bs.length - 1]
      return JSON.stringify({ count: bs.length, text: body(last) })
    })()`).catch(() => null)
    if (!raw) return { count: 0, text: '' }
    return JSON.parse(raw)
  }

  /**
   * 等回答写完。
   *
   * 判据：正文非空、长度不再变化、并稳定一段时间。正文为空时说明还在生成，
   * 或者这一轮还没开始——两种情况都不算完成。
   */
  async waitAnswer({ baselineCount = 0, timeoutMs = 180000, settleMs = 2500 } = {}) {
    const started = Date.now()
    let lastText = ''
    let stableSince = 0
    while (Date.now() - started < timeoutMs) {
      await sleep(700)
      const { count, text } = await this.readAnswer()
      if (count <= baselineCount || !text) {
        lastText = text
        stableSince = 0
        continue
      }
      if (text !== lastText) {
        lastText = text
        stableSince = Date.now()
        continue
      }
      if (stableSince && Date.now() - stableSince >= settleMs) {
        return { text, truncated: false, seconds: (Date.now() - started) / 1000 }
      }
    }
    if (!lastText) {
      throw new Error(
        `千问 AI 平台没有给出回答（等了 ${Math.round((Date.now() - started) / 1000)}s）。\n` +
        '常见原因：额度用完、页面停在错误状态，或输入内容超长没有被接受。'
      )
    }
    return { text: lastText, truncated: true, seconds: (Date.now() - started) / 1000 }
  }

  /**
   * 提问并拿回答。
   *
   * files 里的文件会被**读成文本注入消息**，而不是走平台的附件上传——
   * 因为上传只把摘要给模型，看不到全文。
   */
  async ask({ prompt, files = [], timeoutMs = this.timeoutMs, newChat = true } = {}) {
    const t0 = Date.now()
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空')

    const block = buildFileBlock(files)
    let message = String(prompt).trim()
    if (block.text) {
      message = `${message}\n\n以下是随附文件的完整内容，请直接阅读：\n\n${block.text}`
    }
    if (message.length > MAX_INJECT_CHARS) {
      throw new Error(
        `注入内容太长：${message.length} 字符，超过上限 ${MAX_INJECT_CHARS}。\n` +
        '减少文件数量，或先让上游把大文件拆开再分多次调用。'
      )
    }

    if (newChat) {
      const ok = await this.newChat()
      if (!ok) throw new Error('没能打开对话页（页面可能卡住或加载失败）')
    } else if (!(await this.hasComposer())) {
      throw new Error('当前页面没有输入框，可能不在对话页')
    }

    const before = await this.readAnswer()
    await this.clearComposer()

    // newChat() 会重新导航整页，开关状态跟着页面一起重置，所以每次都要摆一次。
    let thinking = 'skipped'
    if (this.autoThinking) {
      thinking = await this.setThinking(true).catch(() => 'error')
    } else {
      await this.setThinking(false).catch(() => {})
    }

    await this.type(message)
    await this.resetUsage()
    await this.submit()

    const waited = await this.waitAnswer({ baselineCount: before.count, timeoutMs })
    // 本轮 SSE 响应里的 token 统计（页面 hook 抄下来的）
    const usage = await this.readUsage().catch(() => null)
    return {
      answer: waited.text,
      truncated: waited.truncated,
      seconds: (Date.now() - t0) / 1000,
      injectedBytes: block.bytes,
      files: block.names,
      messageChars: message.length,
      thinking,
      ...(usage ? { usage } : {}),
    }
  }

  /** 状态快照。 */
  async status() {
    const alive = await isCdpAlive(this.port)
    const out = {
      cdpAlive: alive,
      port: this.port,
      chromeExeExists: Boolean(this.chromeExe && fs.existsSync(this.chromeExe)),
      profileDirExists: Boolean(this.profileDir && fs.existsSync(this.profileDir)),
      pageFound: false,
    }
    if (!alive) return out
    try {
      const targets = await listTargets(this.port)
      const page = targets.find((t) => t.type === 'page' && /qianwenai\.com/.test(t.url || ''))
      out.pageFound = Boolean(page)
      if (page) out.url = page.url
    } catch (e) {
      out.error = e?.message || String(e)
    }
    return out
  }
}
