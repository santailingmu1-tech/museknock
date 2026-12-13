const tokenEndpoint = 'https://oauth2.googleapis.com/token'
const driveEndpoint = 'https://www.googleapis.com/drive/v3'
const uploadEndpoint = 'https://www.googleapis.com/upload/drive/v3'

export const googleDriveFolderName = 'てて写真受け取り'
const folderMimeType = 'application/vnd.google-apps.folder'

export class GoogleApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

type TokenResponse = {
  access_token?: string
  refresh_token?: string
  error?: string
}

async function requestTokens(params: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  })
  const tokens = (await response.json().catch(() => ({}))) as TokenResponse
  if (!response.ok) {
    throw new GoogleApiError(tokens.error ?? `Token request failed with ${response.status}`, response.status)
  }
  return tokens
}

export async function exchangeGoogleCode(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
): Promise<string> {
  const tokens = await requestTokens({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
  })
  if (!tokens.refresh_token) throw new GoogleApiError('Google did not return a refresh token')
  return tokens.refresh_token
}

export async function googleAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<string> {
  const tokens = await requestTokens({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  })
  if (!tokens.access_token) throw new GoogleApiError('Google did not return an access token')
  return tokens.access_token
}

export async function findGoogleDriveFolder(accessToken: string): Promise<string | null> {
  const query = new URLSearchParams({
    q: `name = '${googleDriveFolderName}' and mimeType = '${folderMimeType}' and trashed = false`,
    fields: 'files(id)',
    pageSize: '1',
  })
  const response = await fetch(`${driveEndpoint}/files?${query}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) throw new GoogleApiError(`Drive folder lookup failed with ${response.status}`, response.status)
  const data = (await response.json()) as { files?: { id: string }[] }
  return data.files?.[0]?.id ?? null
}

export async function createGoogleDriveFolder(accessToken: string): Promise<string> {
  const response = await fetch(`${driveEndpoint}/files?fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name: googleDriveFolderName, mimeType: folderMimeType }),
  })
  if (!response.ok) throw new GoogleApiError(`Drive folder creation failed with ${response.status}`, response.status)
  const data = (await response.json()) as { id?: string }
  if (!data.id) throw new GoogleApiError('Drive folder creation returned no id')
  return data.id
}

export async function uploadGoogleDriveFile(
  accessToken: string,
  folderId: string,
  name: string,
  mediaType: string,
  body: ArrayBuffer,
): Promise<string> {
  const session = await fetch(`${uploadEndpoint}/files?uploadType=resumable&fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mediaType,
      'X-Upload-Content-Length': String(body.byteLength),
    },
    body: JSON.stringify({ name, parents: [folderId] }),
  })
  const sessionUri = session.headers.get('Location')
  if (!session.ok || !sessionUri) {
    throw new GoogleApiError(`Drive upload session failed with ${session.status}`, session.status)
  }
  const uploaded = await fetch(sessionUri, {
    method: 'PUT',
    headers: { 'Content-Type': mediaType },
    body,
  })
  if (!uploaded.ok) throw new GoogleApiError(`Drive upload failed with ${uploaded.status}`, uploaded.status)
  const data = (await uploaded.json()) as { id?: string }
  if (!data.id) throw new GoogleApiError('Drive upload returned no id')
  return data.id
}
