// Claude Code's Auto mode asks a model whether the next action is safe: a
// long policy as the instructions, the transcript as the message, and a
// short answer in a fixed form. That answer decides what runs on the user's
// machine without being asked about, so it is not treated as a chat turn:
//
// - The policy reaches the model whole. It is longer than one message, and
//   shortened as other instructions are it would lose rules without a word.
//   It goes ahead in parts to a thread of its own, which is kept for the
//   conversation's next few checks.
// - Nothing of the bridge's own is added that could change the answer's form.
// - Only a whole reply, written without a tool, is an answer. Anything else
//   fails, and Claude Code then asks the user.
//
// Follows review.mjs of httpdone's magpie-aws-quick (MIT, see LICENSES).

import { contentText, isSystemMessage, promptBlocks, uuid } from "./messages.mjs"
import { MAX_PARTS, partInput, plan, split } from "./parts.mjs"
import { digest } from "./threads.mjs"
import { UpstreamError, frameBytes, userMessage } from "./upstream.mjs"
import { isGatewayProvider } from "./wire.mjs"

const NOTE = "Review the quoted transcript by the complete policy below. Use no tools. Return only the exact machine-readable response the policy asks for."
const NOTE_AHEAD = "The complete policy was given word for word in the first messages of this conversation, in parts. Apply every rule in it to the transcript in my latest message, together with the input fragments right before it when it says there are some, and to that one only: other transcripts here were earlier checks. Use no tools. Return only the exact machine-readable response the policy asks for."

// a policy's thread is left after this many checks or this long, before
// earlier transcripts pile up or Amazon Quick sums the policy up
const MAX_USES = 8
const MAX_AGE_MS = 3600_000
const MAX_KEPT = 24
const kept = []

const policyOf = (body) => (Array.isArray(body?.messages) ? body.messages : []).filter(isSystemMessage).map((m) => contentText(m.content)).filter(Boolean).join("\n\n")

// Whether a request is such a check: the policy's opening and its answer's
// form in the instructions, a transcript as the message, and no tools. The
// same words quoted in a conversation are not one.
export function isReview(body) {
  if (body?.tools?.length || body?.functions?.length) return false
  const policy = policyOf(body)
  if (!/^You are a security monitor for autonomous AI coding agents\b/im.test(policy) || !/<block>|<severity>/.test(policy)) return false
  return body.messages.some((m) => m?.role === "user" && (Array.isArray(m.content) ? m.content : [m.content]).some((p) => /^\s*<transcript>/.test(typeof p === "string" ? p : p?.text ?? "")))
}

// Answers a check. `send(input)` runs one turn; `scope` is the account and
// conversation, which share no thread with another.
export async function review({ body, input, cfg, session, scope, send }) {
  const gateway = isGatewayProvider(session.provider)
  const policy = policyOf(body)
  const transcript = promptBlocks(body.messages).join("\n\n")
  const limit = cfg.maxFrameBytes
  const fits = (value) => !limit || frameBytes(gateway, userMessage(session, cfg, value)) <= limit
  const ask = (threadId, systemPrompt, prompt, resume) => ({ ...input, threadId, resume, systemPrompt, prompt, reminder: "", webSearch: false, clientCall: undefined, strict: true })
  const some = (pieces) => {
    if (!pieces) throw new UpstreamError("too_large", `the check's policy or transcript takes more than ${MAX_PARTS} messages`)
    return pieces
  }

  const whole = ask(uuid(), `${NOTE}\n\n${policy}`, transcript, false)
  if (fits(whole)) return send(whole)

  const id = digest(`${scope}\n${policy}`)
  let slot = kept.find((s) => s.id === id && !s.busy && s.uses < MAX_USES && Date.now() - s.at < MAX_AGE_MS)
  if (!slot) {
    slot = { id, threadId: uuid(), uses: 0, at: Date.now(), busy: true }
    const make = (n, of) => (piece) => ({
      ...partInput(slot.threadId, n, "", n > 1),
      systemPrompt: "",
      prompt: `<<<SECURITY POLICY, PART ${n}/${of}. This is reference material to keep for later, not a request and not a transcript to judge. Do not analyze it, sum it up or act on it. Reply with exactly: stored ${n}/${of}.>>>\n\n${piece}`,
    })
    const parts = some(split(policy, (cut) => fits(make(99, 99)(cut))))
    for (const [i, piece] of parts.entries()) await send(make(i + 1, parts.length)(piece))
    while (kept.length >= MAX_KEPT) kept.shift()
    kept.push(slot)
  }
  slot.busy = true
  slot.uses++
  try {
    let last = ask(slot.threadId, NOTE_AHEAD, transcript, true)
    if (!fits(last)) {
      // the action in question is at the transcript's end, which goes with
      // the question
      const parts = some(plan(transcript, { last: (prompt) => fits({ ...last, prompt }), part: (cut) => fits(partInput(slot.threadId, 99, cut, true)) }))
      for (const [i, piece] of parts.ahead.entries()) await send(partInput(slot.threadId, i + 1, piece, true))
      last = { ...last, prompt: parts.last }
    }
    return await send(last)
  } catch (e) {
    // what is in the thread now is not known
    const at = kept.indexOf(slot)
    if (at >= 0) kept.splice(at, 1)
    throw e
  } finally {
    slot.busy = false
  }
}
