import type { Handler } from 'hono'
import { z } from 'zod'
import { inbox, type WorkerEnv } from './webhook.ts'

// Minimal text queue that bridges Muse's spoken replies to the Irodori
// iPhone app. Muse posts a line of text; the app polls for pending items,
// synthesizes and plays them, then acks each item so it is never read twice.
// Posting uses the HOOK_TOKEN bearer shared with /v1/hooks/custom and
// /v1/photos. The app-side routes (list, ack) use a dedicated VOICE_APP_TOKEN
// once that secret is set, so the server-side token never has to live on the
// device; the app stores its token on-device only (entered once by the owner
// in the app's settings), never in source or in this repository.

const enqueueInput = z
  .object({
    text: z.string().trim().min(1).max(2000),
    style: z.string().trim().min(1).max(500).optional(),
    supersede_unplayed: z.boolean().optional(),
  })
  .strict()

const ackInput = z.object({ id: z.string().min(1).max(64) }).strict()

export const voiceEnqueue: Handler<WorkerEnv> = async (c) => {
  const data = enqueueInput.safeParse(await c.req.json().catch(() => null))
  if (!data.success) return c.text('Invalid voice queue item', 400)
  const result = await inbox(c.env).voiceEnqueue({
    text: data.data.text,
    style: data.data.style,
    supersede: data.data.supersede_unplayed,
  })
  return c.json(result, 201)
}

export const voiceList: Handler<WorkerEnv> = async (c) => {
  const items = await inbox(c.env).voiceList()
  return c.json({
    items: items.map((item) => ({
      id: item.id,
      text: item.text,
      ...(item.style ? { style: item.style } : {}),
      created_at: new Date(item.createdAt).toISOString(),
    })),
  })
}

export const voiceWebSocket: Handler<WorkerEnv> = async (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.text('Expected a WebSocket upgrade', 426)
  }
  // The upgrade terminates inside the Durable Object (hibernation API),
  // which broadcasts each new queue item to connected sockets.
  return inbox(c.env).fetch(c.req.raw)
}

export const voiceEvents: Handler<WorkerEnv> = async (c) => {
  const msgId = c.req.query('msg_id') ?? c.req.query('msgId')
  if (msgId !== undefined && (msgId.length < 1 || msgId.length > 64)) {
    return c.text('Invalid msg_id', 400)
  }
  const events = await inbox(c.env).voiceEvents(msgId)
  return c.json({ events })
}

export const voiceAck: Handler<WorkerEnv> = async (c) => {
  const data = ackInput.safeParse(await c.req.json().catch(() => null))
  if (!data.success) return c.text('Invalid voice ack', 400)
  // Idempotent: acking an item that a supersede already dropped (or that a
  // retried ack already removed) is a normal race for this queue, not an
  // error, so a well-formed ack always succeeds.
  await inbox(c.env).voiceAck(data.data.id)
  return c.body(null, 204)
}
