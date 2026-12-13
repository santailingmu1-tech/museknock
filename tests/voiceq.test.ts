import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startWorker } from './worker.ts'

const hookToken = 'HOOK_TOKEN-test'
const queuePath = '/v1/voice/queue'
const ackPath = '/v1/voice/ack'

test('voice queue requires the hook token on every route', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const post = (path: string, token?: string, body?: string) =>
    fetch(new URL(path, worker.url), {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
    })
  assert.equal((await post(queuePath, undefined, '{"text":"x"}')).status, 401)
  assert.equal((await post(queuePath, 'wrong-token', '{"text":"x"}')).status, 401)
  assert.equal((await post(ackPath, 'wrong-token', '{"id":"x"}')).status, 401)
  const list = await fetch(new URL(queuePath, worker.url))
  assert.equal(list.status, 401)
  const listWrong = await fetch(new URL(queuePath, worker.url), {
    headers: { Authorization: 'Bearer wrong-token' },
  })
  assert.equal(listWrong.status, 401)
})

test('voice queue enqueues, lists in order, supersedes and acks', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const post = (path: string, body: unknown) =>
    fetch(new URL(path, worker.url), {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + hookToken },
    })
  const list = async () => {
    const response = await fetch(new URL(queuePath, worker.url), {
      headers: { Authorization: 'Bearer ' + hookToken },
    })
    assert.equal(response.status, 200)
    return (await response.json()) as {
      items: { id: string; text: string; style?: string; created_at: string }[]
    }
  }

  // Validation: malformed JSON, empty text, oversized text, unknown fields.
  const malformed = await fetch(new URL(queuePath, worker.url), {
    method: 'POST',
    body: '{',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + hookToken },
  })
  assert.equal(malformed.status, 400)
  assert.equal((await post(queuePath, { text: '   ' })).status, 400)
  assert.equal((await post(queuePath, { text: 'x'.repeat(2001) })).status, 400)
  assert.equal((await post(queuePath, { text: 'ok', extra: true })).status, 400)
  assert.deepEqual(await list(), { items: [] })

  const first = await post(queuePath, { text: '最初の一文です。' })
  assert.equal(first.status, 201)
  const firstReceipt = (await first.json()) as { id: string; dropped: number }
  assert.equal(firstReceipt.dropped, 0)
  const second = await post(queuePath, {
    text: '二文目です。',
    style: '落ち着いた声で',
  })
  assert.equal(second.status, 201)
  const secondReceipt = (await second.json()) as { id: string; dropped: number }

  const pending = await list()
  assert.deepEqual(
    pending.items.map((item) => item.id),
    [firstReceipt.id, secondReceipt.id],
  )
  assert.equal(pending.items[0].text, '最初の一文です。')
  assert.equal(pending.items[0].style, undefined)
  assert.equal(pending.items[1].style, '落ち着いた声で')
  assert.ok(!Number.isNaN(Date.parse(pending.items[0].created_at)))

  // A superseding post drops everything still unplayed.
  const third = await post(queuePath, { text: '最新の話題です。', supersede_unplayed: true })
  assert.equal(third.status, 201)
  const thirdReceipt = (await third.json()) as { id: string; dropped: number }
  assert.equal(thirdReceipt.dropped, 2)
  assert.deepEqual(
    (await list()).items.map((item) => item.id),
    [thirdReceipt.id],
  )

  // Ack removes exactly that item. Acking an already-removed (or superseded)
  // id is an idempotent 204, not an error: that race is normal for this queue.
  assert.equal((await post(ackPath, { id: thirdReceipt.id })).status, 204)
  assert.deepEqual(await list(), { items: [] })
  assert.equal((await post(ackPath, { id: thirdReceipt.id })).status, 204)
  assert.equal((await post(ackPath, { id: 'never-existed' })).status, 204)
  assert.equal((await post(ackPath, { id: '' })).status, 400)
  assert.equal((await post(ackPath, {})).status, 400)
})

test('a dedicated app token separates device reads from posting', async (t) => {
  const worker = await startWorker(undefined, { VOICE_APP_TOKEN: 'app-token-test' })
  t.after(() => worker.close())
  const call = (path: string, method: string, token: string, body?: unknown) =>
    fetch(new URL(path, worker.url), {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    })
  // Posting still requires the hook token; the app token cannot post.
  assert.equal((await call(queuePath, 'POST', 'app-token-test', { text: 'x' })).status, 401)
  assert.equal((await call(queuePath, 'POST', hookToken, { text: 'アプリ宛ての一文です。' })).status, 201)
  // With VOICE_APP_TOKEN set, the hook token no longer reads or acks.
  assert.equal((await call(queuePath, 'GET', hookToken)).status, 401)
  const listed = await call(queuePath, 'GET', 'app-token-test')
  assert.equal(listed.status, 200)
  const { items } = (await listed.json()) as { items: { id: string }[] }
  assert.equal(items.length, 1)
  assert.equal((await call(ackPath, 'POST', hookToken, { id: items[0].id })).status, 401)
  assert.equal((await call(ackPath, 'POST', 'app-token-test', { id: items[0].id })).status, 204)
})

test('existing hook and photo routes keep their auth behaviour', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const hook = await fetch(new URL('/v1/hooks/custom', worker.url), {
    method: 'POST',
    body: 'event',
  })
  assert.equal(hook.status, 401)
  const photo = await fetch(new URL('/v1/photos', worker.url), {
    method: 'POST',
    body: 'x',
  })
  assert.equal(photo.status, 401)
})
