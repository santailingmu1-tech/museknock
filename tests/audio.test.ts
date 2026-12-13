import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startWorker } from './worker.ts'

const hookToken = 'HOOK_TOKEN-test'
const audioPath = '/v1/audio'

test('audio intake requires the hook token', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const post = (token?: string) =>
    fetch(new URL(audioPath, worker.url), {
      method: 'POST',
      body: 'x',
      headers: {
        'Content-Type': 'audio/mp4',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
    })
  assert.equal((await post()).status, 401)
  assert.equal((await post('wrong-token')).status, 401)
})

test('audio intake validates content type, idempotency key and body', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const post = (headers: Record<string, string>, body?: string) =>
    fetch(new URL(audioPath, worker.url), {
      method: 'POST',
      body,
      headers: { Authorization: 'Bearer ' + hookToken, ...headers },
    })
  // Non-audio payloads are rejected before anything else happens.
  assert.equal((await post({ 'Content-Type': 'image/jpeg' }, 'x')).status, 415)
  assert.equal((await post({ 'Content-Type': 'text/plain' }, 'x')).status, 415)
  // A malformed Idempotency-Key is a client error, like the photo route.
  assert.equal(
    (await post({ 'Content-Type': 'audio/mp4', 'Idempotency-Key': 'bad key' }, 'x')).status,
    400,
  )
  // An empty recording is a client error too.
  assert.equal((await post({ 'Content-Type': 'audio/mp4' }, '')).status, 400)
})

test('audio intake reports unconfigured Google OAuth like the photo route', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const response = await fetch(new URL(audioPath, worker.url), {
    method: 'POST',
    body: 'not-real-audio',
    headers: { 'Content-Type': 'audio/mp4', Authorization: 'Bearer ' + hookToken },
  })
  // The test worker has no GOOGLE_OAUTH_CLIENT_ID/SECRET, so the handler
  // stops at the same 503 the photo route gives in that state.
  assert.equal(response.status, 503)
  assert.equal(await response.text(), 'Google OAuth is not configured')
})

test('audio intake asks to connect Drive when OAuth exists but no token is saved', async (t) => {
  const worker = await startWorker(undefined, {
    GOOGLE_OAUTH_CLIENT_ID: 'client-id-test',
    GOOGLE_OAUTH_CLIENT_SECRET: 'client-secret-test',
  })
  t.after(() => worker.close())
  const response = await fetch(new URL(audioPath, worker.url), {
    method: 'POST',
    body: 'not-real-audio',
    headers: { 'Content-Type': 'audio/m4a', Authorization: 'Bearer ' + hookToken },
  })
  assert.equal(response.status, 503)
  assert.equal(await response.text(), 'Connect Google Drive first')
})
