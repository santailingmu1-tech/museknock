import type { Handler } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'
import {
  createGoogleDriveFolder,
  exchangeGoogleCode,
  findGoogleDriveFolder,
  googleAccessToken,
  GoogleApiError,
  uploadGoogleDriveFile,
} from './google-drive.ts'
import { inbox, type WorkerEnv } from './webhook.ts'

const googleScope = 'https://www.googleapis.com/auth/drive.file'
const stateCookieName = '__Host-museknock-google-oauth'

const stateCookie = (request: Request) =>
  request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-museknock-google-oauth=([0-9a-f]{64})(?:;|$)/)?.[1]

const resultPage = (title: string, message: string) =>
  `<!doctype html>\n<html lang="ja">\n<head><meta charset="utf-8"><title>${title}</title></head>\n<body><h1>${title}</h1><p>${message}</p></body>\n</html>`

export const googleOAuthStart: Handler<WorkerEnv> = async (c) => {
  const clientId = c.env.GOOGLE_OAUTH_CLIENT_ID
  if (!clientId) return c.text('GOOGLE_OAUTH_CLIENT_ID is not configured', 503)
  const state = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${new URL(c.req.url).origin}/oauth/callback`,
    response_type: 'code',
    scope: googleScope,
    access_type: 'offline',
    prompt: 'consent',
    state,
  })
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header(
    'Set-Cookie',
    `${stateCookieName}=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
  )
  return c.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`, 302)
}

export const googleOAuthCallback: Handler<WorkerEnv> = async (c) => {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('Set-Cookie', `${stateCookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`)
  const clientId = c.env.GOOGLE_OAUTH_CLIENT_ID
  const clientSecret = c.env.GOOGLE_OAUTH_CLIENT_SECRET
  if (!clientId || !clientSecret) {
    return c.html(resultPage('設定が不足しています', 'Worker に Google のクライアント情報が登録されていません。'), 503)
  }
  const state = c.req.query('state')
  const savedState = stateCookie(c.req.raw)
  if (!state || !savedState || !timingSafeEqual(state, savedState)) {
    return c.html(resultPage('認可に失敗しました', 'もう一度、開始URLからやり直してください。'), 400)
  }
  const code = c.req.query('code')
  if (!code) {
    return c.html(resultPage('認可に失敗しました', 'Google から認可コードが返りませんでした。'), 400)
  }
  let refreshToken: string
  try {
    refreshToken = await exchangeGoogleCode(
      clientId,
      clientSecret,
      code,
      `${new URL(c.req.url).origin}/oauth/callback`,
    )
  } catch {
    return c.html(resultPage('認可に失敗しました', 'Google とのトークン交換に失敗しました。'), 502)
  }
  const saved = await inbox(c.env).saveGoogleRefreshToken(refreshToken)
  if (saved === 'unavailable') {
    return c.html(resultPage('保存できませんでした', '暗号化ストレージが使えません。時間をおいてやり直してください。'), 503)
  }
  return c.html(resultPage('接続しました', 'Google Drive への接続が完了しました。このタブを閉じて大丈夫です。'))
}

const photoExtensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

const stamp = (date: Date) => date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_') + 'Z'

const takenStamp = (value: string) =>
  value.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)

export const photoUpload: Handler<WorkerEnv> = async (c) => {
  const media = c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() ?? ''
  if (!media.startsWith('image/')) return c.text('Expected an image', 415)
  const key = c.req.header('Idempotency-Key') ?? crypto.randomUUID()
  if (!/^[!-~]{1,128}$/.test(key)) return c.text('Invalid Idempotency-Key', 400)
  const body = await c.req.arrayBuffer()
  if (!body.byteLength) return c.text('Empty photo', 400)

  const clientId = c.env.GOOGLE_OAUTH_CLIENT_ID
  const clientSecret = c.env.GOOGLE_OAUTH_CLIENT_SECRET
  if (!clientId || !clientSecret) return c.text('Google OAuth is not configured', 503)
  const drive = await inbox(c.env).googleDriveState()
  if (!drive) return c.text('Credential storage is unavailable', 503)
  if (!drive.refreshToken) return c.text('Connect Google Drive first', 503)

  const takenAt = c.req.header('X-Photo-Taken-At')
  const receivedAt = new Date()
  const extension = photoExtensions[media] ?? 'bin'
  const name = `photo_${stamp(receivedAt)}${takenAt ? `_taken_${takenStamp(takenAt)}` : ''}.${extension}`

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

  const text = [
    '写真が届いたよ',
    `fileId: ${fileId}`,
    `撮影日時: ${takenAt ?? receivedAt.toISOString()}`,
    `file: https://drive.google.com/file/d/${fileId}/view`,
  ].join('\n')
  const receipt = await inbox(c.env).enqueue({ source: 'custom', key, type: 'photo', text })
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
