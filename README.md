# isbell-voice

Voice for [Isbell](https://github.com/bencode/Isbell): voice input, and calls with an agent.

**Voice input.** Each request is one recording. The service turns it into text with DashScope's `qwen-audio-3.0-asr-flash`, tidies the text with `qwen3.8-flash`, and the result goes into Isbell's message box.

Isbell's web app shows its mic button only when it is built with `VITE_VOICE_URL`. The service has no auth for now. Its limits are loose and kept in memory: each client may send 20 recordings a minute and 60 minutes of speech a day (Beijing time). A recording is still taken while the day is not used up, even if it goes past. A recording can be at most 5 minutes long and at most 10 MB.

**Calls.** In the iOS app's call mode, what you say streams to `/v1/listen` and comes back as text while you speak (DashScope's `qwen-audio-3.1-asr-flash-streaming`, which needs a pay-as-you-go key: the Token Plan has no streaming recognition). The agent's reply is spoken by `/v1/speak` (`qwen-audio-3.0-tts-plus`, the voice `longanlingxin`). Both take a token, one for each person; there are no limits.

## Contract

### Voice input

```http
POST /v1/transcribe
Content-Type: multipart/form-data   (audio=<any recording a browser makes>)
```

```ts
type VoiceResult = { raw: string; polished: string } // 200
type VoiceError = { error: string } // 400 413 429 502
```

| Status | Meaning                                                                           |
| ------ | --------------------------------------------------------------------------------- |
| 400    | No audio, or audio that can't be read                                             |
| 413    | Over 5 minutes, or over 10 MB                                                     |
| 429    | Over 20 a minute, or the day's 60 minutes used up. `Retry-After` says how long    |
| 502    | DashScope failed or took over 3 minutes. The response carries DashScope's message |

### Calls

Both take `Authorization: Bearer <token>`. An unknown token gets `401 { error }`.

```http
POST /v1/speak
Content-Type: application/json

{ "text": "PR 提好了，编号 241。" }
```

It answers `200 audio/mpeg`, the text spoken. Errors are `400 { error }` for no text or over 500 characters, and `502 { error }` when DashScope fails. The app sends a reply a sentence at a time.

```http
GET /v1/listen   (WebSocket)
```

One socket is one listening. It answers `503` when `DASHSCOPE_STREAM_KEY` is not set.

```ts
// app → service: binary frames of 16 kHz 16-bit little-endian mono PCM (100 ms each, say),
// once `ready` has come; then, done speaking:
type Finish = { type: 'finish' }
// service → app, as JSON text:
type Told =
  | { type: 'ready' } // recognition has started: send audio
  | { type: 'sentence'; id: number; text: string; final: boolean } // as it forms, then once ended
  | { type: 'error'; message: string } // then it closes
```

After `finish`, the last sentences arrive and the socket closes. A listening ends by itself after 5 minutes, with an `error`. When the app is done speaking (say, a second after the last final sentence) is the app's to decide.

## Tokens

`data/tokens.json` maps each person to a token:

```json
{ "ben": "k_…", "alice": "k_…" }
```

The file is read on every request, so a token works, or stops working, as soon as the file is saved; there is no restart. To give someone a token, add a line with `k_$(openssl rand -hex 16)`. To take it back, delete the line. With no file, nobody can call. The logs name the person for each call.

## Run locally

```sh
cp .env.example .env   # fill in the keys; .env is never committed
pnpm install
pnpm start             # :8080, needs ffmpeg on the PATH
curl -F audio=@sample.webm localhost:8080/v1/transcribe
```

## Deploy

The service is deployed on skylab's `i`, in `/root/repos/isbell-voice`.
1. Write `.env` and `data/tokens.json` by hand on the server. The container runs as `node` (uid 1000), so `data/tokens.json` must be readable by it.
2. Run `docker compose up -d --build`.

The container listens on `172.17.0.1:5803`, the Docker bridge only. Caddy routes `isbell.fmap.dev/voice/*` to it, using `handle_path` so the `/voice` prefix is stripped. WebSockets pass through as they are.
