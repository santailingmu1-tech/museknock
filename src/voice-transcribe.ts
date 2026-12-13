// In-Worker transcription + correction for the audio intake path.
//
// Until 2026-12-14 the Worker only saved the recording to Drive and the
// server-side pipeline (audio_watcher.py polling Drive every 10s, then
// audio_pipeline.py) produced the corrected transcript. That polling +
// Drive round trip was the remaining lag after the manual trigger was
// automated, so the whole chain now runs here on Workers AI:
//
//   Whisper (@cf/openai/whisper-large-v3-turbo, dictionary initial prompt)
//   -> deterministic dictionary replacements
//   -> LLM correction (@cf/meta/llama-3.3-70b-instruct-fp8-fast) with the
//      same prompt the server pipeline builds from correction_prompt.md
//      and personal_dictionary.md
//   -> the same quality gates as audio_pipeline.py: uncertain fragments
//      stay as [要確認: 原文], and a rewrite whose length drifts more than
//      30% from the raw transcript is rejected back to the dictionary stage.
//
// Any failure throws; the caller (audio.ts) falls back to the original
// behaviour (save as audio_* and let the watcher pipeline handle it), so
// this fast path can only ever lose speed, never a recording.

import {
  CORRECTION_RULES,
  DETERMINISTIC_PAIRS,
  DICTIONARY_TEXT,
  HINT_PAIRS,
  INITIAL_PROMPT,
} from './voice-dictionary.ts'

export const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo'
export const CORRECTION_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'

// Minimal structural view of the Workers AI binding. The global `Ai`
// type from @cloudflare/workers-types is deliberately not used: the
// node-side tsconfig (tests/scripts) compiles this module without the
// workers types loaded, and the two call sites only need run().
export type VoiceAi = {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>
}

export type DictChange = { from: string; to: string; reason: string }

export type TranscriptionResult = {
  raw: string
  afterDict: string
  corrected: string
  cleaned: string
  uncertain: string[]
  dictChanges: DictChange[]
  llmChanges: DictChange[]
  warnings: string[]
}

export function applyDictionary(
  text: string,
  pairs: [string, string, string][] = DETERMINISTIC_PAIRS,
): { text: string; changes: DictChange[] } {
  const changes: DictChange[] = []
  let out = text
  for (const [wrong, right, kind] of pairs) {
    if (out.includes(wrong)) {
      out = out.split(wrong).join(right)
      changes.push({ from: wrong, to: right, reason: `辞書（${kind}）` })
    }
  }
  return { text: out, changes }
}

// Mirrors build_correction_prompt() in audio_pipeline.py.
export function buildCorrectionPrompt(
  raw: string,
  afterDict: string,
  dictChanges: DictChange[],
): string {
  const hintLines = HINT_PAIRS.map(([w, r, k]) => `- ${w} → ${r}（${k}：文脈が合う場合だけ直す）`).join('\n')
  const applied = dictChanges.map((c) => `- ${c.from} → ${c.to}`).join('\n') || '（なし）'
  return `${CORRECTION_RULES}

---

# 辞書（鈴木さん専用）
${DICTIONARY_TEXT}

---

# 実行手順（この呼び出し専用）
入力は Whisper の文字起こしに辞書の決定論的置換を適用した後の文です。
Step1: 上記の原則で誤変換を補正してください。既に辞書で置換済みの箇所は原則そのままにし、文脈修復が必要な箇所だけを直してください。同音異義語やノイズ断片は、下のヒントと文脈が一致する場合だけ直し、確信が持てなければ [要確認: 原文] の形で残してください。
Step2: Step1の文に対して、フィラー・言い淀みの削除と句読点の補完だけを行ってください。言い換え・要約・情報の補完・口調の変更は禁止です。指示語（あれ・それ等）が文の要素になっている場合は消さないでください。迷ったら消さないでください。

出力は次の JSON だけを返してください（説明文やコードフェンスは付けない）:
{"corrected": "Step1の結果", "cleaned": "Step2の結果", "uncertain": ["残した断片", ...], "changes": [{"from": "...", "to": "...", "reason": "..."}]}
uncertain が無ければ空配列にしてください。

## 辞書で置換済み
${applied}

## 同音異義語・文脈依存のヒント
${hintLines}

## 入力文
${afterDict}

## 参考：Whisper原文（置換前）
${raw}
`
}

type LlmCorrection = {
  corrected?: unknown
  cleaned?: unknown
  uncertain?: unknown
  changes?: unknown
}

// Mirrors parse_llm_json() in audio_pipeline.py.
export function parseLlmJson(text: string): LlmCorrection {
  let out = text.trim()
  if (out.startsWith('```')) out = out.replace(/^```(?:json)?\s*|\s*```$/g, '')
  const start = out.indexOf('{')
  const end = out.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('LLM did not return JSON')
  return JSON.parse(out.slice(start, end + 1)) as LlmCorrection
}

// Mirrors _finish_correction() in audio_pipeline.py, including the
// +-30% drift guardrail that rejects runaway rewrites.
export function finishCorrection(
  result: LlmCorrection,
  raw: string,
  afterDict: string,
): Pick<TranscriptionResult, 'corrected' | 'cleaned' | 'uncertain' | 'llmChanges' | 'warnings'> {
  let corrected = typeof result.corrected === 'string' ? result.corrected.trim() : ''
  let cleaned = typeof result.cleaned === 'string' ? result.cleaned.trim() : ''
  const uncertain = Array.isArray(result.uncertain)
    ? result.uncertain.filter((u): u is string => typeof u === 'string')
    : []
  const changes = Array.isArray(result.changes)
    ? (result.changes.filter(
        (entry): entry is DictChange =>
          typeof entry === 'object' && entry !== null &&
          typeof (entry as DictChange).from === 'string' &&
          typeof (entry as DictChange).to === 'string',
      ) as DictChange[])
    : []
  const warnings: string[] = []
  const drift = (candidate: string) =>
    raw ? Math.abs(candidate.length - raw.length) / Math.max(raw.length, 1) : 0
  if (!cleaned || drift(cleaned) > 0.3) {
    warnings.push(`cleaned rejected (drift ${Math.round(drift(cleaned) * 100)}%); using earlier stage`)
    cleaned = corrected && drift(corrected) <= 0.3 ? corrected : afterDict
    if (drift(cleaned) > 0.3) cleaned = afterDict
  }
  if (!corrected || drift(corrected) > 0.3) corrected = afterDict
  return { corrected, cleaned, uncertain, llmChanges: changes, warnings }
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

export async function transcribeAndCorrect(ai: VoiceAi, body: ArrayBuffer): Promise<TranscriptionResult> {
  // Stage-tagged errors let the caller report which step failed via the
  // X-Voice-Path response header (audio.ts) without logging any content.
  let whisper: { text?: string }
  try {
    whisper = (await ai.run(WHISPER_MODEL, {
      audio: toBase64(new Uint8Array(body)),
      task: 'transcribe',
      language: 'ja',
      initial_prompt: INITIAL_PROMPT,
    })) as { text?: string }
  } catch (error) {
    throw new Error(`whisper: ${error instanceof Error ? error.message : String(error)}`)
  }
  const raw = (whisper.text ?? '').trim()
  if (!raw) throw new Error('whisper: Whisper returned no text')

  const { text: afterDict, changes: dictChanges } = applyDictionary(raw)
  const prompt = buildCorrectionPrompt(raw, afterDict, dictChanges)
  let completion: { response?: unknown }
  try {
    completion = (await ai.run(CORRECTION_MODEL, {
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
      max_tokens: 1024,
    })) as { response?: unknown }
  } catch (error) {
    throw new Error(`correct: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!completion.response) throw new Error('correct: Correction model returned no response')
  // The binding may hand back the response already parsed as an object
  // instead of a string; accept both shapes.
  let parsed: LlmCorrection
  try {
    parsed =
      typeof completion.response === 'string'
        ? parseLlmJson(completion.response)
        : (completion.response as LlmCorrection)
  } catch (error) {
    throw new Error(`parse: ${error instanceof Error ? error.message : String(error)}`)
  }
  const finished = finishCorrection(parsed, raw, afterDict)
  return { raw, afterDict, dictChanges, ...finished }
}

// The transcript notification text, byte-identical to the one
// audio_pipeline.py posts through the custom hook.
export function transcriptNotificationText(
  result: TranscriptionResult,
  fileId: string,
): string {
  const lines = [
    '音声入力が届いたよ（補正済み）',
    result.cleaned,
    '',
    '――',
    `原文（Whisper）: ${result.raw}`,
  ]
  if (result.uncertain.length) lines.push(`要確認: ${result.uncertain.join(' / ')}`)
  lines.push(`fileId: ${fileId}`)
  lines.push(`file: https://drive.google.com/file/d/${fileId}/view`)
  return lines.join('\n')
}
