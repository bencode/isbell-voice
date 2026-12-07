// Live speech to text for calls: the app streams 16 kHz 16-bit mono PCM over a WebSocket, and each
// sentence comes back as it forms, then once more when it ends. One socket is one listening, relayed
// to one task of DashScope's streaming recognition, whose own pause detection ends the sentences.
// After Gulu's server (src/asr.ts). The Token Plan has no streaming recognition: this takes another key.

import { randomUUID } from 'node:crypto'
import type { WSContext, WSEvents } from 'hono/ws'
import WebSocket from 'ws'

const ENDPOINT = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
const KEY = process.env.DASHSCOPE_STREAM_KEY
const MODEL = process.env.ASR_STREAM_MODEL ?? 'qwen-audio-3.1-asr-flash-streaming'
// As long as a recording may be: an app that goes wrong does not keep a paid task running.
const LONGEST_MS = 5 * 60_000
const START_MS = 10_000
const FINISH_MS = 15_000

/** Whether there is a key to listen with. */
export const canListen = !!KEY

/** What the app is told, as JSON text. */
export type Told =
  | { type: 'ready' }
  | { type: 'sentence'; id: number; text: string; final: boolean }
  | { type: 'error'; message: string }

type Sentence = { sentence_id: number; text: string; sentence_end: boolean; heartbeat?: boolean | null }
type Event = {
  header: { event: string; error_code?: string | null; error_message?: string | null }
  payload?: { output?: { sentence?: Sentence | null } | null } | null
}

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (err) {
    if (err instanceof SyntaxError) return undefined
    throw err
  }
}

function eventOf(text: string): Event | undefined {
  const value = json(text) as Event | undefined
  return typeof value?.header?.event === 'string' ? value : undefined
}

const finishing = (text: string) => (json(text) as { type?: unknown } | undefined)?.type === 'finish'

/** Relays one listening for `caller`: the task starts when the app's socket opens. */
export function relayListen(caller: string): WSEvents {
  let relay: ReturnType<typeof open> | undefined
  return {
    onOpen: (_evt, app) => {
      relay = open(app, caller)
    },
    onMessage: evt => relay?.take(evt.data),
    onClose: () => relay?.end(),
    onError: () => relay?.end(),
  }
}

function open(app: WSContext, caller: string) {
  const taskId = randomUUID().replaceAll('-', '')
  const upstream = new WebSocket(ENDPOINT, {
    headers: { Authorization: `Bearer ${KEY}` },
    handshakeTimeout: START_MS,
  })
  let state: 'starting' | 'running' | 'finishing' | 'closed' = 'starting'
  const since = Date.now()
  let timer = setTimeout(() => end('recognition did not start within 10 s'), START_MS)

  const tell = (told: Told) => app.send(JSON.stringify(told))
  const control = (action: string, payload: object) =>
    upstream.send(JSON.stringify({ header: { action, task_id: taskId, streaming: 'duplex' }, payload }))

  /** Ends both sides; with `error`, tells the app why first. */
  function end(error?: string) {
    if (state === 'closed') return
    state = 'closed'
    clearTimeout(timer)
    console.log(`listen ${caller}: ${((Date.now() - since) / 1000).toFixed(1)} s`)
    if (error) {
      console.error(`listen ${caller}: ${error}`)
      tell({ type: 'error', message: error })
    }
    upstream.terminate()
    app.close()
  }

  upstream.on('open', () =>
    control('run-task', {
      task_group: 'audio',
      task: 'asr',
      function: 'recognition',
      model: MODEL,
      parameters: { format: 'pcm', sample_rate: 16000, vad_model: 'near_meeting_16k' },
      input: {},
    }),
  )
  upstream.on('unexpected-response', (_req, res) => {
    res.resume()
    end(`recognition answered HTTP ${res.statusCode}`)
  })
  upstream.on('error', err => end(err.message))
  upstream.on('close', code => end(`recognition closed (${code})`))
  upstream.on('message', (data, binary) => {
    const event = binary ? undefined : eventOf(data.toString())
    if (!event) return end('recognition sent something that is not an event')
    const { header, payload } = event
    if (header.event === 'task-started' && state === 'starting') {
      state = 'running'
      clearTimeout(timer)
      timer = setTimeout(() => end('the listening went past five minutes'), LONGEST_MS)
      tell({ type: 'ready' })
    } else if (header.event === 'result-generated') {
      const sentence = payload?.output?.sentence
      if (sentence?.text && !sentence.heartbeat)
        tell({
          type: 'sentence',
          id: sentence.sentence_id,
          text: sentence.text,
          final: sentence.sentence_end,
        })
    } else if (header.event === 'task-finished') {
      end()
    } else if (header.event === 'task-failed') {
      end(`recognition ${header.error_code}: ${header.error_message}`)
    }
  })

  return {
    /** Audio to pass on, or the app's word that it is done. */
    take(data: string | Blob | ArrayBufferLike) {
      if (typeof data !== 'string') {
        if (state === 'running' && data instanceof ArrayBuffer) upstream.send(data)
        return
      }
      if (!finishing(data)) return
      if (state !== 'running') return end()
      state = 'finishing'
      clearTimeout(timer)
      timer = setTimeout(() => end('recognition did not finish within 15 s'), FINISH_MS)
      control('finish-task', { input: {} })
    },
    end: () => end(),
  }
}
