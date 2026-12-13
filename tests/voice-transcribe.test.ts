import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyDictionary,
  buildCorrectionPrompt,
  finishCorrection,
  parseLlmJson,
  toBase64,
  transcriptNotificationText,
} from '../src/voice-transcribe.ts'
import { DETERMINISTIC_PAIRS, HINT_PAIRS, INITIAL_PROMPT } from '../src/voice-dictionary.ts'

test('generated dictionary matches the server pipeline parsing', () => {
  // audio_pipeline.py load_dictionary() on the same source files yields
  // 11 deterministic pairs and 8 hints (verified 2026-12-14).
  assert.equal(DETERMINISTIC_PAIRS.length, 11)
  assert.equal(HINT_PAIRS.length, 8)
  // Longest first, so longer fragments win over their substrings.
  const lengths = DETERMINISTIC_PAIRS.map(([wrong]) => wrong.length)
  assert.deepEqual(lengths, [...lengths].sort((a, b) => b - a))
  // The pipeline's nickname extraction is a no-op in practice (its
  // superset check never matches), so the prompt is the frequent-term
  // list only. The generator reproduces that behaviour exactly; both
  // prompts were verified byte-identical on 2026-12-14.
  assert.ok(INITIAL_PROMPT.startsWith('素点、B_cut、熱音響、'))
  assert.ok(INITIAL_PROMPT.endsWith('背面タップ。'))
})

test('dictionary stage applies distinctive pairs only', () => {
  const { text, changes } = applyDictionary('クリおっと、熱音清き感の件')
  assert.equal(text, 'クロくん、熱音響機関の件')
  assert.equal(changes.length, 2)
  // Homophones and noise fragments are hints, never blind replacements:
  // 拠点 (→素点 only in the scoring context) and 同時 (→合意) stay untouched.
  assert.equal(applyDictionary('拠点の確認と同時の話').text, '拠点の確認と同時の話')
  assert.equal(applyDictionary('アンに相談').text, 'アンに相談')
})

test('correction prompt carries rules, dictionary, hints and both texts', () => {
  const prompt = buildCorrectionPrompt('疎点の件', '素点の件', [{ from: '疎点', to: '素点', reason: '辞書' }])
  assert.ok(prompt.includes('鈴木三太さんの音声入力テキストを補正する専用レイヤー'))
  assert.ok(prompt.includes('# 辞書（鈴木さん専用）'))
  assert.ok(prompt.includes('B_cut の崩れ: Bout'))
  assert.ok(prompt.includes('- 疎点 → 素点'))
  assert.ok(prompt.includes('拠点 → 素点（同音異義語（企業点数化の文脈）：文脈が合う場合だけ直す）'))
  assert.ok(prompt.includes('## 入力文\n素点の件'))
  assert.ok(prompt.includes('## 参考：Whisper原文（置換前）\n疎点の件'))
})

test('LLM JSON parsing tolerates fences and prose around the object', () => {
  assert.equal(parseLlmJson('{"corrected":"a","cleaned":"a"}').cleaned, 'a')
  assert.equal(parseLlmJson('```json\n{"corrected":"b","cleaned":"b"}\n```').corrected, 'b')
  assert.equal(parseLlmJson('結果は {"corrected":"c","cleaned":"c"} です').cleaned, 'c')
  assert.throws(() => parseLlmJson('no json here'))
})

test('finishCorrection keeps good output and uncertain fragments', () => {
  const done = finishCorrection(
    { corrected: '素点の件です', cleaned: '素点の件です。', uncertain: ['コスチ'], changes: [] },
    '疎点の件です',
    '素点の件です',
  )
  assert.equal(done.cleaned, '素点の件です。')
  assert.deepEqual(done.uncertain, ['コスチ'])
  assert.deepEqual(done.warnings, [])
})

test('finishCorrection rejects a rewrite that drifts more than 30%', () => {
  const raw = 'テスト'
  const done = finishCorrection(
    { corrected: 'これは全く別の長い文章に書き換えられています', cleaned: 'これは全く別の長い文章に書き換えられています', uncertain: [], changes: [] },
    raw,
    raw,
  )
  assert.equal(done.cleaned, raw)
  assert.equal(done.corrected, raw)
  assert.equal(done.warnings.length, 1)
})

test('transcript notification text matches the server pipeline format', () => {
  const text = transcriptNotificationText(
    {
      raw: '疎点の件',
      afterDict: '素点の件',
      corrected: '素点の件',
      cleaned: '素点の件。',
      uncertain: ['コスチ'],
      dictChanges: [],
      llmChanges: [],
      warnings: [],
    },
    'FILEID123',
  )
  assert.equal(
    text,
    [
      '音声入力が届いたよ（補正済み）',
      '素点の件。',
      '',
      '――',
      '原文（Whisper）: 疎点の件',
      '要確認: コスチ',
      'fileId: FILEID123',
      'file: https://drive.google.com/file/d/FILEID123/view',
    ].join('\n'),
  )
})

test('toBase64 round-trips binary data of any size', () => {
  const bytes = new Uint8Array(100_000)
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
  const decoded = Uint8Array.from(atob(toBase64(bytes)), (ch) => ch.charCodeAt(0))
  assert.deepEqual(decoded, bytes)
})
