// server/utils/ai-relay.ts
// 用户自建 AI 配置的三种 API 格式适配:
//  - chat     : Chat Completions(/chat/completions),原样透传 SSE
//  - anthropic: Anthropic Messages(/v1/messages,x-api-key),流式事件翻译为 OpenAI 兼容 SSE
//  - responses: OpenAI Responses(/responses),流式事件翻译同上
// 浏览器端 aiRelay 只认 OpenAI 兼容 SSE,因此上游差异在此收敛。
import type { AiApiFormat } from '../../shared/ai-config'
import type { TokenUsage } from '../../shared/novel'
import {
  estimateMessagesTokens,
  estimateTextTokens,
  finalizeStreamUsage,
  mergeTokenUsage,
  normalizeTokenUsage,
  type NormalizedTokenUsage
} from '../../shared/token-estimate'

export interface RelayTarget {
  format: AiApiFormat
  /** 供应商 baseUrl(不带尾部斜杠,不含路径) */
  baseUrl: string
  apiKey: string
  model: string
}

export interface RelayInput {
  messages: { role: 'system' | 'user' | 'assistant', content: string }[]
  json?: boolean
  maxTokens?: number
  temperature?: number
  /** 思考开关:调用方统一传 false。chat 格式忽略此值,始终发 thinking:{type:'disabled'} 与 reasoning:{enabled:false} */
  thinking?: boolean
  stream?: boolean
  /** opencode go 会话标识(仅该供应商使用):同一对话传稳定值可命中其路由/提示缓存优化;
   *  缺省时对 opencode go 逐请求生成新 id(仅放弃优化,功能等价;其他供应商完全忽略此字段) */
  sessionId?: string
}

/**
 * 上游请求的统一客户端标识:通过 User-Agent header 传递,供应商后台据此识别调用方
 * (与 Zed/Claude 等 Agent 的 UA 标识同一惯例)。所有格式(chat/anthropic/responses)统一带上。
 */
export const UPSTREAM_CLIENT_UA = 'Word2World'

/**
 * opencode go 网关要求文本推理请求携带 x-opencode-session(每个对话一个稳定 id,
 * 供其路由/提示缓存优化),缺失直接 400 MissingSessionID——嵌入/decision 类接口豁免。
 * 网关入口有两组实测有效前缀:官方文档的 /inference/go/*(三种 API 格式齐)与
 * 别名 /zen/go/*(仅 OpenAI 兼容路径;anthropic 路径在该前缀下 404)。
 * 注意 /zen/* 是另一款按量网关,不要求会话头,不要一并命中。
 */
export function isOpencodeGoBaseUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl)
    const p = u.pathname
    return u.protocol === 'https:' && u.host === 'opencode.ai'
      && (p.startsWith('/inference/go') || p.startsWith('/zen/go'))
  } catch {
    return false
  }
}

/** 会话头取值:调用方显式传入的 id 清洗后加 ses_ 前缀;未传则逐请求生成(格式照抄官方示例 ses_...) */
function opencodeSessionId(input: RelayInput): string {
  const raw = input.sessionId?.trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 100)
  return `ses_${raw || crypto.randomUUID()}`
}

interface UpstreamRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** 按格式构建上游请求(stream=false 用于测试连接/非流式)。思考(thinking)统一关闭:调用方固定传 false。 */
export function buildUpstreamRequest(cfg: RelayTarget, input: RelayInput): UpstreamRequest {
  const base = cfg.baseUrl.replace(/\/+$/, '')
  const json = input.json ?? false
  const thinking = input.thinking ?? false
  // opencode go 专属会话头(其他供应商为空对象,零影响)
  const sessionHeaders: Record<string, string> = isOpencodeGoBaseUrl(base) ? { 'x-opencode-session': opencodeSessionId(input) } : {}

  if (cfg.format === 'anthropic') {
    const system = input.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
    const messages = input.messages
      .filter(m => m.role !== 'system')
      .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
    const body: Record<string, unknown> = {
      model: cfg.model,
      // Anthropic Messages 必填 max_tokens;未指定时用高上限,不再硬填 4096 截断完整提取/成书
      max_tokens: input.maxTokens && input.maxTokens > 0 ? input.maxTokens : 32768,
      messages
    }
    if (input.stream) body.stream = true
    if (input.temperature !== undefined) body.temperature = input.temperature
    // Anthropic 思考关闭即不发 thinking 字段(缺省不开启);开启才显式设置
    if (thinking) body.thinking = { type: 'enabled', budget_tokens: 1024 }
    if (json) {
      // Anthropic 无 response_format,在 system 里要求纯 JSON,前端仍用 extractJson 兜底
      body.system = `${system ? system + '\n\n' : ''}Always respond with valid JSON only, without markdown code fences.`
    } else if (system) {
      body.system = system
    }
    return {
      url: `${base}/v1/messages`,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
        'User-Agent': UPSTREAM_CLIENT_UA,
        ...sessionHeaders
      },
      body
    }
  }

  if (cfg.format === 'responses') {
    const system = input.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
    const inputItems = input.messages
      .filter(m => m.role !== 'system')
      .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
    const body: Record<string, unknown> = {
      model: cfg.model,
      input: inputItems
    }
    if (input.stream) body.stream = true
    if (input.maxTokens) body.max_output_tokens = input.maxTokens
    if (input.temperature !== undefined) body.temperature = input.temperature
    if (system) body.instructions = system
    if (json) body.text = { format: { type: 'json_object' } }
    // Responses 思考关闭即不发 reasoning 字段(缺省不开启);开启才显式设置
    if (thinking) body.reasoning = { effort: 'high' }
    return {
      url: `${base}/responses`,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.apiKey}`,
        'User-Agent': UPSTREAM_CLIENT_UA,
        ...sessionHeaders
      },
      body
    }
  }

  // chat(默认):Chat Completions
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: input.messages,
    temperature: input.temperature ?? 0.7
  }
  if (input.stream) {
    body.stream = true
    body.stream_options = { include_usage: true }
  }
  if (json) body.response_format = { type: 'json_object' }
  if (input.maxTokens) body.max_tokens = input.maxTokens
  // chat 格式必须始终带关闭字段:DeepSeek V4 默认开启思考,不传等于让模型自行决定。
  // thinking 给 DeepSeek 官方;reasoning.enabled 给 OpenRouter。两者都强制 false,
  // 不随 input.thinking 开关——世界生成、剧情对话、连接测试走同一条路径。
  body.thinking = { type: 'disabled' }
  body.reasoning = { enabled: false }
  return {
    url: `${base}/chat/completions`,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cfg.apiKey}`,
      'User-Agent': UPSTREAM_CLIENT_UA,
      ...sessionHeaders
    },
    body
  }
}

/** 抽取上游流式内容并翻译成 OpenAI 兼容 SSE。用全局(不被依赖的)解析器避免闭包膨胀。 */
export interface RelayStreamResult {
  /** OpenAI 兼容 SSE 字节流(含流尾 usage 分片与 [DONE]) */
  sse: ReadableStream<Uint8Array>
  /**
   * 流结束后 resolve 的上游用量。上游正常给出 usage 时用真实值;
   * 流被取消/中断或上游未返回 usage 时,按已转发的消息与输出内容估算
   * (与前端实时估算同一套 shared/token-estimate 口径),保证取消的请求也能如实扣费。
   */
  usage: Promise<TokenUsage>
}

function emitData(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
}

function emitUsage(prompt: number, completion: number): string {
  return `data: ${JSON.stringify({
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
  })}\n\n`
}

/** 估算兜底:输入按 messages 估算,输出按已流出的文本估算(与客户端实时口径一致) */
function estimateUsage(
  messages: { role: string, content: string }[],
  outputText: string
): TokenUsage {
  const promptTokens = estimateMessagesTokens(messages)
  const completionTokens = estimateTextTokens(outputText)
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
}

/**
 * 上游流空闲超时:请求级 timeoutMs(AbortSignal.timeout)在 fetch 拿到响应头后就失效,
 * 若上游在流中途挂起/断流不关连接,reader.read() 会永久挂起,前端进度就卡死。
 * 这里对 body 读取兜底:有数据即重置计时(慢生成不受影响),连续无数据超时则主动断开。
 */
const RELAY_IDLE_TIMEOUT_MS = 120_000

/** 带空闲超时的上游读取:有数据重置计时,连续 RELAY_IDLE_TIMEOUT_MS 无数据则 reject */
async function readUpstream(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`上游流 ${RELAY_IDLE_TIMEOUT_MS / 1000}s 无数据,判定挂起`)), RELAY_IDLE_TIMEOUT_MS)
  })
  try {
    return await Promise.race([reader.read(), idle])
  } finally {
    clearTimeout(timer)
  }
}

export async function relaySse(
  cfg: RelayTarget,
  upstream: Response,
  messages: { role: string, content: string }[] = []
): Promise<RelayStreamResult> {
  const reader = upstream.body?.getReader()
  // 编码器/解码器按请求新建:TextDecoder({stream:true}) 有跨块缓冲,模块级单例会被并发流
  // (多用户/多标签、世界生成并发单元)互相串扰——A 流末尾的半个字符被 B 流的字节补全 → 正文乱码
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  // Chat Completions:原样透传字节,同时按行解析 usage(跨分片合并,不锁第一帧)
  if (cfg.format === 'chat' && reader) {
    let usagePromiseResolve: (u: TokenUsage) => void = () => {}
    const usage = new Promise<TokenUsage>((resolve) => {
      usagePromiseResolve = resolve
    })
    /** 已转发的输出文本(取消/无 usage 时估算兜底) */
    let outputText = ''
    let mergedUsage: NormalizedTokenUsage | undefined
    const sse = new ReadableStream<Uint8Array>({
      async start(controller) {
        if (!reader) {
          controller.close()
          usagePromiseResolve(estimateUsage(messages, ''))
          return
        }
        let buf = ''
        try {
          for (;;) {
            const { done, value } = await readUpstream(reader)
            if (done) break
            controller.enqueue(value)
            buf += decoder.decode(value, { stream: true })
            let nl: number
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl).trim()
              buf = buf.slice(nl + 1)
              if (!line.startsWith('data:')) continue
              const json = line.slice(5).trim()
              if (json === '[DONE]' || !json) continue
              try {
                const d = JSON.parse(json) as {
                  choices?: { delta?: { content?: string } }[]
                  usage?: Record<string, unknown>
                }
                if (d.usage) {
                  mergedUsage = mergeTokenUsage(mergedUsage, normalizeTokenUsage(d.usage))
                }
                const delta = d.choices?.[0]?.delta?.content
                if (typeof delta === 'string' && delta) outputText += delta
              } catch {
                // 非 JSON 分片忽略
              }
            }
          }
          controller.close()
        } catch (e) {
          controller.error(e)
        } finally {
          usagePromiseResolve(finalizeStreamUsage(mergedUsage, messages, outputText))
        }
      }
    })
    return { sse, usage }
  }

  // Anthropic / Responses:解析上游事件并重新拼装 OpenAI 兼容 SSE
  let usageResolve: (u: TokenUsage) => void = () => {}
  const usage = new Promise<TokenUsage>((resolve) => {
    usageResolve = resolve
  })

  const sse = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (!reader) {
        controller.close()
        usageResolve(estimateUsage(messages, ''))
        return
      }
      let buf = ''
      let prompt = 0
      let completion = 0
      let done = false
      /** 已转发的输出文本(估算兜底用) */
      let outputText = ''
      const emit = (s: string) => controller.enqueue(encoder.encode(s))
      const finish = () => {
        if (done) return
        done = true
        if (prompt > 0 || completion > 0) emit(emitUsage(prompt, completion))
        emit('data: [DONE]\n\n')
        // 上游事件带 usage 用真实值;缺省(0/0)按已转发内容估算兜底;一边缺失时补估算
        usageResolve(finalizeStreamUsage(
          prompt > 0 || completion > 0
            ? { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion }
            : undefined,
          messages,
          outputText
        ))
      }
      try {
        for (;;) {
          const { done: d, value } = await readUpstream(reader)
          if (d) break
          buf += decoder.decode(value, { stream: true })
          let nl: number
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line.startsWith('data:')) continue
            const json = line.slice(5).trim()
            if (!json) continue
            if (json === '[DONE]') {
              finish()
              continue
            }
            try {
              const d = JSON.parse(json) as Record<string, unknown>
              if (cfg.format === 'anthropic') {
                const type = d.type
                if (type === 'content_block_delta') {
                  const delta = d.delta as { type?: string, text?: string } | undefined
                  if (delta?.type === 'text_delta' && delta.text) {
                    emit(emitData(delta.text))
                    outputText += delta.text
                  }
                } else if (type === 'message_start') {
                  const usageInfo = (d.message as { usage?: { input_tokens?: number } } | undefined)?.usage
                  if (usageInfo?.input_tokens) prompt = usageInfo.input_tokens
                } else if (type === 'message_delta') {
                  const usageInfo = d.usage as { output_tokens?: number } | undefined
                  if (usageInfo?.output_tokens) completion = usageInfo.output_tokens
                } else if (type === 'message_stop') {
                  finish()
                }
                // 'error' 事件:HTTP 已是 200 的罕见场景,直接结束流
              } else {
                // responses
                const type = d.type
                if (type === 'response.output_text.delta' && typeof d.delta === 'string') {
                  emit(emitData(d.delta))
                  outputText += d.delta
                } else if (type === 'response.completed' || type === 'response.failed' || type === 'response.incomplete') {
                  const usageInfo = (d.response as { usage?: { input_tokens?: number, output_tokens?: number } } | undefined)?.usage
                  if (usageInfo) {
                    if (usageInfo.input_tokens) prompt = usageInfo.input_tokens
                    if (usageInfo.output_tokens) completion = usageInfo.output_tokens
                  }
                  finish()
                }
              }
            } catch {
              // 非 JSON 分片忽略
            }
          }
        }
        finish()
        controller.close()
      } catch (e) {
        controller.error(e)
        if (!done) usageResolve(estimateUsage(messages, outputText))
      }
    }
  })
  return { sse, usage }
}

/** 把文本中出现的 apiKey 替换为 ***,防止上游错误信息回显 key 时泄露给前端 */
export function maskApiKey(text: string, apiKey: string): string {
  if (!apiKey) return text
  return text.split(apiKey).join('***')
}

/** 发送一条非流式测试请求(三种格式通用),返回可读结果 */
export async function testRelay(cfg: RelayTarget): Promise<{ ok: boolean, message: string }> {
  try {
    const req = buildUpstreamRequest(cfg, {
      messages: [{ role: 'user', content: 'ping' }],
      maxTokens: 16,
      temperature: 0,
      stream: false
    })
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(30_000)
    })
    const detail = await res.text().catch(() => '')
    if (!res.ok) {
      return { ok: false, message: `连接失败 (HTTP ${res.status}): ${maskApiKey(detail.slice(0, 200), cfg.apiKey)}` }
    }
    return { ok: true, message: '连接成功' }
  } catch (e) {
    return { ok: false, message: `连接异常: ${(e as Error).message}` }
  }
}
