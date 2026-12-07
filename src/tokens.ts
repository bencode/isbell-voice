// Who may make calls: one token for each person, in data/tokens.json as { "<name>": "<token>" }. The
// file is read on each request, so a token is given or taken back without a restart; no file means no
// tokens. Written on the server only, never committed.

import { readFileSync } from 'node:fs'
import { createMiddleware } from 'hono/factory'

const FILE = process.env.CALL_TOKENS ?? 'data/tokens.json'

function tokens(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, string>
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
}

/** The name of the person whose token is in `authorization` ("Bearer <token>"). */
export function callerOf(authorization: string | undefined): string | undefined {
  const token = authorization?.match(/^Bearer (\S+)$/)?.[1]
  if (!token) return undefined
  return Object.entries(tokens()).find(([, t]) => t === token)?.[0]
}

/** Lets through only a request with a known token, its person's name set as `caller`. */
export const requireCaller = createMiddleware<{ Variables: { caller: string } }>(async (c, next) => {
  const caller = callerOf(c.req.header('authorization'))
  if (!caller) return c.json({ error: 'unknown token' }, 401)
  c.set('caller', caller)
  await next()
})
