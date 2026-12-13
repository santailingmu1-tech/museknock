import type { Handler } from 'hono'
import {
  createGoogleDriveFolder,
  findGoogleDriveFolder,
  googleAccessToken,
  GoogleApiError,
  uploadGoogleDriveFile,
} from './google-drive.ts'
import { inbox, type WorkerEnv } from './webhook.ts'
import { transcribeAndCorrect, transcriptNotificationText } from './voice-transcribe.ts'

// Audio intake for the voice-input improvement path: the iPhone shortcut
// records audio (instead of dictating) and posts the file here.
//
// Fast path (2026-12-14): when the Workers AI binding is present, the
// recording is transcribed and corrected inside the Worker (see
// voice-transcribe.ts, same dictionary and quality gates as the
// server-side pipeline), saved to Drive under a done_ name, and the main
// chat is notified with the corrected transcript directly. The done_
// prefix keeps the file out of the server watcher's queue: the watcher
// only picks up names containing "audio_", so a recording handled here
// is never processed twice.
//
// Fallback: if the AI binding is missing or in-Worker processing fails,
// the original behaviour applies unchanged — the file is saved as
// audio_* and the main chat is notified with the fileId so the
// server-side pipeline (transcription with Groq Whisper, then the
// personal correction layer) picks it up via the watcher.

const audioExtensions: Record<string, string> = {
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
  'audio/3gpp': '3gp',
  'audio/caf': 'caf',
  'audio/x-caf': 'caf',
}

const stamp = (date: Date) => date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_') + 'Z'

const recordedStamp = (value: string) =>
  value.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)

export const audioUpload: Handler<WorkerEnv> = async (c) => {
  const media = c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() ?? ''
  if (!media.startsWith('audio/')) return c.text('Expected audio', 415)
  const key = c.req.header('Idempotency-Key') ?? crypto.randomUUID()
  if (!/^[!-~]{1,128}$/.test(key)) return c.text('Invalid Idempotency-Key', 400)
  const body = await c.req.arrayBuffer()
  if (!body.byteLength) return c.text('Empty audio', 400)

  const clientId = c.env.GOOGLE_OAUTH_CLIENT_ID
  const clientSecret = c.env.GOOGLE_OAUTH_CLIENT_SECRET
  if (!clientId || !clientSecret) return c.text('Google OAuth is not configured', 503)
  const drive = await inbox(c.env).googleDriveState()
  if (!drive) return c.text('Credential storage is unavailable', 503)
  if (!drive.refreshToken) return c.text('Connect Google Drive first', 503)

  const recordedAt = c.req.header('X-Audio-Recorded-At')
  const receivedAt = new Date()
  const extension = audioExtensions[media] ?? 'bin'
  const suffix = `${stamp(receivedAt)}${recordedAt ? `_recorded_${recordedStamp(recordedAt)}` : ''}.${extension}`

  // In-Worker transcription + correction. Any failure leaves `processed`
  // null and the fallback path below runs exactly as before. The stage is
  // surfaced in the X-Voice-Path response header for observability.
  let processed: Awaited<ReturnType<typeof transcribeAndCorrect>> | null = null
  let voicePath = 'no-binding'
  if (c.env.AI) {
    try {
      processed = await transcribeAndCorrect(c.env.AI, body)
      voicePath = 'worker'
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      voicePath = `fallback-${message.split(':')[0] || 'unknown'}`
      processed = null
    }
  }
  c.header('X-Voice-Path', voicePath)
  const name = processed ? `done_${suffix}` : `audio_${suffix}`

  let fileId: string
  try {
    const accessToken = await googleAccessToken(clientId, clientSecret, drive.refreshToken)
    let folderId =
      drive.folderId ?? (await findGoogleDriveFolder(accessToken)) ?? (await createGoogleDriveFolder(accessToken))
    if (folderId !== drive.folderId) await inbox(c.env).saveGoogleDriveFolderId(folderId)
    try {
      fileId = await uploadGoogleDriveFile(accessToken, folderId, name, media, body)
    } catch (error) {
      // The saved folder may have been deleted in Drive. Recreate it once and retry.
      if (!(error instanceof GoogleApiError) || error.status !== 404 || !drive.folderId) throw error
      folderId = await createGoogleDriveFolder(accessToken)
      await inbox(c.env).saveGoogleDriveFolderId(folderId)
      fileId = await uploadGoogleDriveFile(accessToken, folderId, name, media, body)
    }
  } catch {
    return c.text('Google Drive upload failed', 502)
  }

  const text = processed
    ? transcriptNotificationText(processed, fileId)
    : [
        '音声が届いたよ',
        `fileId: ${fileId}`,
        `録音日時: ${recordedAt ?? receivedAt.toISOString()}`,
        `file: https://drive.google.com/file/d/${fileId}/view`,
      ].join('\n')
  const receipt = await inbox(c.env).enqueue({
    source: 'custom',
    key,
    type: processed ? 'voice_transcript' : 'audio',
    text,
  })
  if ('invalidBreaker' in receipt) return c.text('Correct CIRCUIT_BREAKER and retry', 503)
  if ('credentialStorageUnavailable' in receipt) {
    return c.text('Credential storage is unavailable', 503)
  }
  if ('missingDevice' in receipt) return c.text('Configure the Muse device first', 503)
  if ('noDestination' in receipt) return c.text('Register a destination side chat first', 503)
  if ('limited' in receipt) {
    c.header('Retry-After', '60')
    return c.text('Source rate limit reached', 429)
  }
  return c.json(receipt, receipt.duplicate ? 200 : 202)
}
