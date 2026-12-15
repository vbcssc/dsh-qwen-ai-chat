# dsh-qwen-ai-chat

把千问 AI 平台的 Qwen4-Max 体验对话接进 DeepSeek Harness。模型调用 `qwen_ai_chat` 提问，拿回纯文本回答——用的是平台免费额度，不消耗主模型的上下文。

## 和 dsh-qwen-chat 的区别

| | `dsh-qwen-chat` | `dsh-qwen-ai-chat`（本插件） |
|---|---|---|
| 站点 | www.qianwen.com（消费端网页版） | platform.qianwenai.com（模型体验中心） |
| 登录 | 需要 | 不需要，未登录可用 |
| 会话 | 有历史列表，可续聊 | 单会话，刷新即新对话 |
| 模型 | Qwen-快速 / Qwen3.7-Max | Qwen4-Max |
| CDP 端口 | 9333 | 9336 |

## 关键设计：文件内容注入，不走上传

平台的附件上传**只把摘要交给模型**。实测上传 `README.md` 后，模型的回答是：

> 不能。我目前收到的只是你粘贴过来的**摘要片段**，并非完整的 README.md 原文。

所以 `files` 参数的做法是：把文件读成文本，拼进发送框的消息里。实测把 17 KB 的 `bridge.mjs` 传进去，模型能准确引用文件里的具体代码行和注释原文。

代价是文件内容会算进 tokens（平台未登录也有额度，实测足够用）。单次注入上限 30 万字符，超过会直接报错而不是静默截断。

## 安装

```sh
dsh plugin --profile desktop add "link:D:\docker_and_big_models\开源仓库-分析区\dsh-qwen-ai-chat"
```

然后在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 里加上 `"dsh-qwen-ai-chat"`，重启 DSH。

## 桌面快捷方式

```sh
chrome.exe --app=https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat \
  --user-data-dir="C:\Users\<user>\AppData\Local\dsh\chrome-profile-qwplatform" \
  --no-first-run --no-default-browser-check --remote-debugging-port=9336
```

`--app=` 起成无地址栏的独立窗口。和插件共用同一个配置目录，所以你双击打开的窗口插件能直接接管。

## 工具

### `qwen_ai_chat`

| 参数 | 类型 | 说明 |
|---|---|---|
| `prompt` | string | 要问的内容（必填） |
| `files` | string[] | 文件绝对路径；内容读成文本注入，模型能看到全文 |
| `timeout_ms` | number | 等待上限，默认 180000 |

### `qwen_ai_status`

报告 CDP 端口是否在监听、页面是否就绪、Chrome 与配置目录是否存在。

## 配置

`cordis.patch.yml` 里可改：

| 键 | 默认 | 说明 |
|---|---|---|
| `cdpPort` | `9336` | 调试端口 |
| `chromeExe` | Chrome 安装路径 | 主程序位置 |
| `profileDir` | `''` | 空串 = `%LOCALAPPDATA%\dsh\chrome-profile-qwplatform` |
| `homeUrl` | 体验页地址 | 每次提问都导航到这里，等于开新对话 |
| `timeoutMs` | `180000` | 单次等待上限 |
| `autoLaunch` | `true` | 端口不通时自动拉起 Chrome |
| `appMode` | `true` | 用 `--app=` 起独立窗口 |
| `autoThinking` | `true` | 每次发送前点亮「深度思考」。关掉更快，但复杂逻辑题容易答错 |

## 上下文用量（usage）

Qwen4-Max 把每次回答的用量放在 SSE 流里：`cs-stream.qianwenai.com/sse/console4Json/<id>` 的响应文本中，每个助手消息带

```json
"usage":{"input_tokens":73,"output_tokens":14,"total_tokens":87}
```

（嵌在被转义的 JSON 字符串里，原文是 `\"usage\":{...}`。）

页面里 clone 这个响应流会被 app 的 AbortController 打断（`AbortError: signal is aborted without reason`），所以插件不走页面 hook，而是用 CDP 的 `Network` 事件：`Network.enable` 之后盯 `console4Json` 的 requestId，`Network.loadingFinished` 时 `Network.getResponseBody` 取完整 SSE 文本，解析最后一个 usage（流式过程中 output_tokens 会从 1 涨到最终值，取最后一个是最终数字）。

随 `qwen_ai_chat` 返回值给出：

```json
"usage": {"input_tokens":73,"output_tokens":14,"total_tokens":87,"context_window":1000000,"percent":0.0087,"progress":0.000087}
```

- `input_tokens` 是本轮输入（含历史上下文），约等于发言当时的上下文长度。
- `context_window` = 1000000：页面模型信息接口响应里的 `"ModelInfo":{"ContextWindow":1000000,...}`（同一个响应里还有 `contextWindow: 1000000`）。它是导出常量 `QWEN_AI_CONTEXT_WINDOW`，模型换了要改。
- `percent = total_tokens / context_window × 100`。
- 每次 `ask()` 发送前清空（`resetUsage()`）；没抓到时返回值里没有 `usage` 字段。
- render 首行显示「上下文已用 x.xx%」。

## 平台自身的上传额度

如果手动在窗口里上传（不是用 `files` 参数）：图片 5 个、视频 1 个、文档 1 个、音频 1 个。文档单次限 1 个，要传多个得一轮一轮来。

## 踩过的坑

**发送按钮只认 DOM `el.click()`。** 这个平台是 Ant Design，`Input.dispatchMouseEvent` 打过去毫无反应——实测点了三次 bubble 仍是 0。而千问网页版正好相反：那边必须用真实鼠标事件，`el.click()` 会被吞。代码里优先 `el.click()`、失败再退回鼠标事件。

**输入框清空不能用 `execCommand`。** ProseMirror 不认，得走 Ctrl+A 再 Backspace。

**输入框能接受 14 万字符。** 实测插入 30k 字符只要 36ms，所以注入大文件不是瓶颈。

**「深度思考」的开关状态只能看 class。** 那个按钮没有 `aria-pressed` / `aria-checked`，
开着是 `bg-neutral-100 text-primary-550`，关着是 `text-neutral-550`。所以判据是
className 里有没有 `bg-neutral-100`。代价是页面换肤或改 Tailwind 类名时会失效。

**开着深度思考时一个 bubble 里有两个 `.x-markdown`。** 折叠的思考过程在
`.ant-accordion-group` 里，正文在外面。只取折叠区之外的那个，否则拿到的是思考内容，
或者生成中那几个点（`...`）。

**导航偶尔会落到 `chrome-error://chromewebdata/`。** 实测遇到过一次，重试就恢复。
`newChat()` 认这个 URL 并立刻重来一轮，而不是干等到超时。

**用量只能从 CDP 取，不能从页面 clone。** 该站回答走 fetch + SSE，`resp.clone().text()` 等流结束时抛 `AbortError: signal is aborted without reason`（app 自己的 AbortController 干的），在页面里 hook fetch/XHR 拿不到正文。CDP 的 `Network.getResponseBody` 在 `loadingFinished` 后能拿到完整 SSE 文本——`CdpSession` 为此加了 `onEvent()` 事件订阅。

## 测试

```sh
node --test tests/plugin.test.mjs
```

22 项，全部离线（不连 CDP）：配置合并、工具注册、schema、文件块拼装、路径校验、端口不通时的状态报告。
