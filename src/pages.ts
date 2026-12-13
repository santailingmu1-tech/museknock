import type { Handler } from 'hono'
import type { WorkerEnv } from './webhook.ts'

// Static public pages for the Google OAuth consent screen branding.
// The Google Auth Platform requires a homepage, privacy policy and terms of
// service URL on the app's authorized domain before the consent screen can be
// published, so the Worker serves them itself. These pages are intentionally
// unauthenticated: Google (and anyone reviewing the app) must be able to open
// them without signing in.

const page = (title: string, body: string) =>
  `<!doctype html>\n<html lang="ja">\n<head><meta charset="utf-8"><title>${title} | tete-photo-relay</title></head>\n<body><h1>${title}</h1>\n${body}\n<footer><p><a href="/home">ホーム</a> / <a href="/privacy">プライバシーポリシー</a> / <a href="/terms">利用規約</a></p></footer></body>\n</html>`

export const homePage: Handler<WorkerEnv> = async (c) =>
  c.html(
    page(
      'tete-photo-relay',
      `<p>tete-photo-relay は、開発者本人が使うための個人用ツールです。</p>
<p>iPhone のショートカットから送られた写真を受け取り、開発者本人の Google Drive に保存します。写真の受け渡しを速く、確実にするためだけの小さな中継アプリで、一般向けのサービスではありません。</p>
<p>このアプリが Google Drive で扱うのは、このアプリ自身が作成したファイルとフォルダだけです（drive.file スコープ）。</p>
<p>開発者連絡先：santailingmu1@gmail.com</p>`,
    ),
  )

export const privacyPage: Handler<WorkerEnv> = async (c) =>
  c.html(
    page(
      'プライバシーポリシー',
      `<p>tete-photo-relay（以下「本アプリ」）が扱う情報について説明します。</p>
<h2>アクセスするデータ</h2>
<p>本アプリが Google アカウントに関してアクセスするのは、Google Drive の drive.file スコープのみです。これは「本アプリ自身が作成したファイルとフォルダ」だけに触れる権限で、本アプリは保存先フォルダと、そこへ保存した写真だけを扱います。本アプリが作成していないファイルやフォルダにはアクセスしません。</p>
<h2>写真の扱い</h2>
<p>iPhone のショートカットから受け取った写真は、利用者本人の Google Drive へ保存するためだけに使います。保存以外の目的（解析、広告、学習データなど）には使いません。</p>
<h2>第三者への提供</h2>
<p>受け取った写真や Google アカウントの情報を、第三者へ提供・販売することはありません。</p>
<h2>認可情報の保管</h2>
<p>Google Drive への保存に使う認可情報（リフレッシュトークン）は、本アプリの暗号化ストレージに保管し、写真の保存以外の用途には使いません。</p>
<h2>アクセスの取り消し</h2>
<p>本アプリへのアクセスは、いつでも取り消せます。Google アカウントの「サードパーティ製アプリとサービス」（myaccount.google.com のセキュリティ設定）から tete-photo-relay のアクセスを削除してください。取り消すと、本アプリは Google Drive へ保存できなくなります。</p>
<p>連絡先：santailingmu1@gmail.com</p>`,
    ),
  )

export const termsPage: Handler<WorkerEnv> = async (c) =>
  c.html(
    page(
      '利用規約',
      `<p>tete-photo-relay は、開発者本人が自分の写真を自分の Google Drive へ保存するためだけに使う、個人利用のツールです。一般向けに公開提供するサービスではありません。</p>
<p>本アプリは現状有姿で提供され、動作や保存の成功について保証はしません。予告なく変更・停止することがあります。</p>
<p>連絡先：santailingmu1@gmail.com</p>`,
    ),
  )
