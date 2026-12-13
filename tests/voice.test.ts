import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startWorker } from './worker.ts'

const hookToken = 'HOOK_TOKEN-test'
const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4, 5])

test('voice queue: post, list, fetch, supersede and ack', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const url = (path: string) => new URL(path, worker.url)
  const auth = { Authorization: `Bearer ${hookToken}` }
  const postItem = (turn: string | null, title?: string) =>
    fetch(url('/v1/voice/items'), {
      method: 'POST',
      body: mp3,
      headers: {
        ...auth,
        'Content-Type': 'audio/mpeg',
        ...(turn ? { 'X-Voice-Turn': turn } : {}),
        ...(title ? { 'X-Voice-Title': encodeURIComponent(title) } : {}),
      },
    })
  const getQueue = async () => {
    const response = await fetch(url('/v1/voice/queue'), { headers: auth })
    assert.equal(response.status, 200)
    return (await response.json()) as {
      turn: number
      items: { id: number; seq: number; title: string | null }[]
    }
  }

  // Authentication and content type are enforced.
  assert.equal(
    (await fetch(url('/v1/voice/items'), { method: 'POST', body: mp3, headers: { 'Content-Type': 'audio/mpeg' } })).status,
    401,
  )
  assert.equal(
    (await fetch(url('/v1/voice/items'), {
      method: 'POST', body: mp3, headers: { ...auth, 'Content-Type': 'application/json' },
    })).status,
    415,
  )
  assert.equal((await fetch(url('/v1/voice/queue'))).status, 401)

  // Two segments of one turn queue in order, with the title decoded.
  const first = await postItem('turn-a', 'こんにちは')
  assert.equal(first.status, 202)
  const firstBody = (await first.json()) as { id: number; turn: number; seq: number }
  assert.equal(firstBody.seq, 1)
  const second = await postItem('turn-a')
  const secondBody = (await second.json()) as { id: number; turn: number; seq: number }
  assert.equal(secondBody.turn, firstBody.turn)
  assert.equal(secondBody.seq, 2)

  let queue = await getQueue()
  assert.equal(queue.turn, firstBody.turn)
  assert.deepEqual(queue.items.map((item) => item.id), [firstBody.id, secondBody.id])
  assert.equal(queue.items[0].title, 'こんにちは')
  assert.equal(queue.items[1].title, null)

  // The audio bytes round-trip.
  const audio = await fetch(url(`/v1/voice/items/${firstBody.id}`), { headers: auth })
  assert.equal(audio.status, 200)
  assert.equal(audio.headers.get('Content-Type'), 'audio/mpeg')
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), mp3)

  // A new turn supersedes everything unplayed from the old one.
  const third = await postItem('turn-b')
  const thirdBody = (await third.json()) as { id: number; turn: number; seq: number }
  assert.ok(thirdBody.turn > firstBody.turn)
  assert.equal(thirdBody.seq, 1)
  queue = await getQueue()
  assert.deepEqual(queue.items.map((item) => item.id), [thirdBody.id])
  assert.equal(
    (await fetch(url(`/v1/voice/items/${firstBody.id}`), { headers: auth })).status,
    404,
  )

  // Ack removes the item and its audio, and is idempotent.
  const ack = (id: number) =>
    fetch(url('/v1/voice/ack'), {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    })
  assert.equal((await ack(thirdBody.id)).status, 204)
  assert.equal((await ack(thirdBody.id)).status, 204)
  queue = await getQueue()
  assert.deepEqual(queue.items, [])
  assert.equal(
    (await fetch(url(`/v1/voice/items/${thirdBody.id}`), { headers: auth })).status,
    404,
  )
  assert.equal(
    (await fetch(url('/v1/voice/ack'), {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'x' }),
    })).status,
    400,
  )
})

test('player page is a single light self-contained document', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const response = await fetch(new URL('/player', worker.url))
  assert.equal(response.status, 200)
  const html = await response.text()
  assert.ok(html.includes('mediaSession'), 'player wires up the Media Session API')
  assert.ok(html.includes("'/v1/voice/queue'"), 'player polls the voice queue')
  assert.ok(!/<script[^>]+\bsrc=/.test(html), 'no external scripts')
  assert.ok(!/<link[^>]+\bhref=/.test(html), 'no external stylesheets')
  assert.ok(new TextEncoder().encode(html).length < 12 * 1024, 'page stays under 12 KB')
})
