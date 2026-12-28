// Reads the client tool calls out of what the model wrote (toolbridge.mjs
// says how it is asked to write them): the marker, and the other ways a
// model falls back to. A call is taken only when it is whole and there is
// one way to read it; one that is not is reported, so that it can be asked
// for again, and never shown to the user as raw text or guessed at.

import { argumentString, callId } from "./messages.mjs"
import { TOOL_CLOSE, TOOL_OPEN, argumentProblems, clientName, isSearchName } from "./toolbridge.mjs"

// The JSON value `text` opens with, read as a model writes it: a newline or
// tab left raw inside a string is taken as escaped, and so is a backslash
// JSON has no escape for, as in a regex (\s, \d) or a Windows path
// (C:\Users). `end` is where the value ends in `text`; null when no whole
// value is there. With `whole`, `text` is known to hold all that was
// written, and one or two brackets missing at its very end are added.
const JSON_ESCAPE = /^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/
const RAW = { "\n": "\\n", "\r": "\\r", "\t": "\\t" }
const control = (ch) => RAW[ch] ?? (ch < " " ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}` : ch)

export function leadingJson(text, whole = false) {
  const start = text.search(/\S/)
  if (start < 0 || (text[start] !== "{" && text[start] !== "[")) return null
  let out = ""
  const open = []
  let inString = false
  let escaped = false
  const parse = (end) => {
    try {
      return { value: JSON.parse(out), end }
    } catch {
      return null
    }
  }
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") {
        if (!JSON_ESCAPE.test(text.slice(i + 1, i + 6))) {
          out += "\\\\"
          continue
        }
        escaped = true
      } else if (ch === '"') inString = false
      out += control(ch)
      continue
    }
    out += ch
    if (ch === '"') inString = true
    else if (ch === "{" || ch === "[") open.push(ch === "{" ? "}" : "]")
    else if (ch === "}" || ch === "]") {
      open.pop()
      if (!open.length) return parse(i + 1)
    }
  }
  if (!whole || inString || !open.length || open.length > 2) return null
  out += open.reverse().join("")
  return parse(text.length)
}

// Coerces unambiguous stringified integers/booleans to match the tool's JSON
// schema (recursing into objects, arrays and nullable anyOf/oneOf unions).
function normalizeToolValue(value, schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 24 || value == null) return value
  const variants = schema.anyOf ?? schema.oneOf
  if (Array.isArray(variants)) {
    const choices = variants.filter((o) => o && o.type !== "null")
    if (choices.length !== 1 || schema.type) return value
    return normalizeToolValue(value, choices[0], depth + 1)
  }
  const types = Array.isArray(schema.type) ? schema.type.filter((t) => t !== "null") : [schema.type]
  if (types.length !== 1) return value
  const [type] = types
  if (Array.isArray(value) && schema.items && !schema.prefixItems && !Array.isArray(schema.items)) {
    return value.map((item) => normalizeToolValue(item, schema.items, depth + 1))
  }
  if (typeof value === "object" && !Array.isArray(value) && schema.properties) {
    const out = { ...value }
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(schema.properties, key)) out[key] = normalizeToolValue(value[key], schema.properties[key], depth + 1)
    }
    return out
  }
  if (typeof value !== "string") return value
  if (type === "boolean" && (value === "true" || value === "false")) return value === "true"
  if ((type === "integer" || type === "number") && /^(0|[1-9]\d{0,15})$/.test(value)) {
    const n = Number(value)
    if (Number.isSafeInteger(n)) return n
  }
  return value
}

export function normalizeArguments(name, raw, schema) {
  let args = raw
  if (typeof args === "string") {
    if (name === "apply_patch" && /^\*\*\* Begin Patch\r?\n/.test(args) && /\n\*\*\* End Patch\s*$/.test(args)) {
      args = { input: args }
    } else {
      try {
        args = JSON.parse(args)
      } catch {}
    }
  }
  if (args && typeof args === "object" && !Array.isArray(args) && schema) {
    args = normalizeToolValue(args, schema)
  }
  return argumentString(args)
}

// --- a call whose JSON is broken -----------------------------------------

// The usual break is a quote left unescaped inside a string: HTML or code
// in a file's content, a shell command. JSON alone cannot say where such a
// string ends; the tool's parameters can, as each value runs up to the next
// parameter's name or to the closing brackets. Curly quotes in place of
// straight ones are read the same way.
const Q = "[\"“”]"
const NAME_FIELD = new RegExp(`${Q}(?:name|tool|tool_name)${Q}\\s*:\\s*${Q}([\\w.:/-]{1,128})${Q}`)
const ARGS_FIELD = new RegExp(`${Q}(?:arguments|input|parameters)${Q}\\s*:\\s*\\{`, "g")
const KEY = new RegExp(`\\s*${Q}([\\w$.-]{1,128})${Q}\\s*:\\s*`, "y")
const LAST = new RegExp(`${Q}\\s*\\}[\\s}\\]]*$`)
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// A string as the model meant it: its escapes are read, a bare quote is a
// quote. null when the quotes are uneven: the string was then likely cut
// at a place that only looks like its end.
function looseString(raw) {
  let out = ""
  let bare = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === "\\") {
      if (JSON_ESCAPE.test(raw.slice(i + 1, i + 6))) out += ch + raw[++i]
      else out += "\\\\"
    } else if (ch === '"') {
      bare++
      out += '\\"'
    } else out += control(ch)
  }
  if (bare % 2) return null
  try {
    return JSON.parse(`"${out}"`)
  } catch {
    return null
  }
}

// The one call of `payload`, whose end was written, read by its tool's
// parameters; null when it cannot be read, or could be read two ways. What
// a tool does cannot be taken back, so there is no guessing here.
export function repairCall(payload, allowed, schemas) {
  const named = NAME_FIELD.exec(payload)
  const opened = [...payload.matchAll(ARGS_FIELD)]
  if (!named || opened.length !== 1 || named.index > opened[0].index) return null
  const name = clientName(named[1], allowed)
  const schema = allowed.has(name) ? schemas?.get(name) : null
  const props = Object.keys(schema?.properties ?? {})
  if (!props.length) return null

  const body = payload.slice(opened[0].index + opened[0][0].length)
  const args = {}
  let at = 0
  for (;;) {
    KEY.lastIndex = at
    const key = KEY.exec(body)
    if (!key || !props.includes(key[1]) || Object.hasOwn(args, key[1])) return null
    at = KEY.lastIndex
    if (/["“”]/.test(body[at] ?? "")) {
      const from = at + 1
      const rest = props.filter((p) => p !== key[1] && !Object.hasOwn(args, p)).map(escapeRe)
      const ends = rest.length ? [...body.slice(from).matchAll(new RegExp(`${Q}\\s*,\\s*${Q}(${rest.join("|")})${Q}\\s*:`, "g"))] : []
      let end
      if (ends.length) {
        // the same parameter twice: one of them is inside a string
        if (ends.some((e, i) => i && e[1] === ends[0][1])) return null
        end = from + ends[0].index
      } else {
        const last = LAST.exec(body.slice(from))
        if (!last) return null
        end = from + last.index
      }
      args[key[1]] = looseString(body.slice(from, end))
      if (args[key[1]] === null) return null
      at = end + 1
    } else {
      const found = leadingJson(body.slice(at))
      const plain = found ? null : /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=\s*[,}])/.exec(body.slice(at))
      if (!found && !plain) return null
      args[key[1]] = found ? found.value : JSON.parse(plain[0])
      at += found ? found.end : plain[0].length
    }
    const comma = /^\s*,/.exec(body.slice(at))
    if (comma) {
      at += comma[0].length
      continue
    }
    if (!/^\s*\}[\s}\]]*$/.test(body.slice(at))) return null
    break
  }
  const call = { id: callId(), name, arguments: normalizeArguments(name, args, schema) }
  return argumentProblems(call, schema).length ? null : call
}

// --- calls ----------------------------------------------------------------

// The calls of a JSON value: one call, a list of them, or the envelopes
// models know: {"tool_calls":[…]}, {"status":"need_tool","calls":[…]}.
function envelopesOf(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === "object") {
    for (const key of ["tool_calls", "calls"]) if (Array.isArray(value[key]) && value[key].length) return value[key]
    return [value]
  }
  return []
}

const nameOf = (env) => [env?.name, env?.tool, env?.tool_name, env?.function?.name].find((n) => typeof n === "string" && n.trim())?.trim() ?? ""
const argumentsOf = (env) => [env?.arguments, env?.input, env?.parameters, env?.function?.arguments].find((a) => a !== undefined)

function repliesFrom(envelopes, allowed, schemas, broken) {
  const out = []
  for (const env of envelopes) {
    const said = nameOf(env)
    const name = said ? clientName(said, allowed) : ""
    if (name && allowed.has(name)) out.push({ id: callId(), name, arguments: normalizeArguments(name, argumentsOf(env), schemas?.get(name)) })
    else broken?.push(said ? `there is no tool named ${JSON.stringify(said.slice(0, 80))}` : "it names no tool")
  }
  return out
}

const NOT_JSON = "its JSON is not valid: inside a string, quotes, backslashes and line breaks have to be escaped"
const CUT_OFF = "it was cut off before its end"

// What is written around a call's JSON: a code fence.
const FENCE_OPEN = /^\s*```[a-z]*[ \t]*(?:\r?\n)?/i

// The calls in `body`, which follows an opening marker: { replies, broken,
// end }, `end` being where the text goes on.
function markedPayload(text, open, close, allowed, schemas) {
  const broken = []
  // no further than where the next call begins
  const next = new RegExp(`${escapeRe(close)}\\s*(?=${escapeRe(open)})`).exec(text)
  const body = next ? text.slice(0, next.index + close.length) : text
  const skip = FENCE_OPEN.exec(body)?.[0].length ?? 0
  const found = leadingJson(body.slice(skip))
  if (found) {
    const after = skip + found.end
    // a bracket too many, or the end of the fence
    const pad = /^[\s}\]]*(?:```\s*)?/.exec(body.slice(after))[0].length
    const tail = body.slice(after + pad)
    const another = body.indexOf(open, after)
    const closing = body.slice(0, another < 0 ? undefined : another).indexOf(close, after)
    if (tail.startsWith(close)) return { replies: repliesFrom(envelopesOf(found.value), allowed, schemas, broken), broken, end: after + pad + close.length }
    if (closing >= 0) return { replies: [], broken: ["there is more than the call's JSON inside its marker"], end: closing + close.length }
    // the closing marker is missing, as when the reply ran out of room: a
    // whole call before it still counts
    const cut = tail && close.startsWith(tail.trim())
    return { replies: repliesFrom(envelopesOf(found.value), allowed, schemas, broken), broken, end: cut ? body.length : after }
  }
  for (let closing = body.indexOf(close); closing >= 0; closing = body.indexOf(close, closing + 1)) {
    const payload = body.slice(skip, closing).replace(/\s*```\s*$/, "")
    const whole = leadingJson(payload, true)
    const replies = whole ? repliesFrom(envelopesOf(whole.value), allowed, schemas, broken) : [repairCall(payload, allowed, schemas)].filter(Boolean)
    if (replies.length || broken.length) return { replies, broken, end: closing + close.length }
  }
  const closing = body.lastIndexOf(close)
  return closing < 0 ? { replies: [], broken: [CUT_OFF], end: body.length } : { replies: [], broken: [NOT_JSON], end: closing + close.length }
}

// A model may also call a tool as it was trained to on other services,
// <tool_call>{"name":...,"arguments":...}</tool_call>, with the same JSON.
export const PLAIN_OPEN = "<tool_call>"
const PLAIN_CLOSE = "</tool_call>"

// The example a marker is explained with is no call.
const EXAMPLE = /^\s*(?:```[a-z]*\s*)?\{\s*(?:"name"\s*:\s*"(?:TOOL_NAME|tool_name|\.{3}|…)"|\.{3}|…)/i

// Whether the marker that ends before `after` opens a call, or is only
// spoken of: "call", "text", or "maybe" while too little of it is there.
function marks(before, after, lineStart) {
  if (before === "`" && (!after || after[0] === "`")) return after ? "text" : "maybe"
  const lead = after.trimStart()
  if (!lead) return lineStart ? "call" : "maybe"
  if (/^[{["“]/.test(lead)) return EXAMPLE.test(lead) ? "text" : "call"
  if (lead[0] === "`") return lead.startsWith("```") ? "call" : "```".startsWith(lead) ? "maybe" : "text"
  return "text"
}

const startsLine = (text, at, previous = "") => {
  for (let i = at - 1; i >= 0; i--) {
    if (text[i] === "\n") return true
    if (text[i] !== " " && text[i] !== "\t") return false
  }
  return previous === "" || previous === "\n"
}
const inFence = (text) => (text.match(/^\s*```/gm) ?? []).length % 2 === 1

// `fenced` and `last`: whether `text` begins inside a code block, and the
// character before it, when it is the rest of a longer reply.
function markerCalls(text, allowed, open, close, schemas, { fenced = false, last = "" } = {}) {
  let clean = ""
  let rest = text
  const replies = []
  const broken = []
  for (;;) {
    const start = rest.indexOf(open)
    if (start < 0) break
    const before = clean + rest.slice(0, start)
    const body = rest.slice(start + open.length)
    const literal = () => {
      clean = before + open
      rest = body
    }
    const previous = before.at(-1) ?? last
    if (marks(previous, body, startsLine(before, before.length, last)) !== "call") {
      literal()
      continue
    }
    const read = markedPayload(body, open, close, allowed, schemas)
    // shown in a code block and no tool of the client's, or in backquotes:
    // an example
    const quoted = previous === "`" && !/```[a-z]*\s*$/i.test(before) && body[read.end] === "`"
    if (quoted || (!read.replies.length && inFence(before) !== fenced)) {
      literal()
      continue
    }
    clean = before
    replies.push(...read.replies)
    broken.push(...read.broken)
    rest = body.slice(read.end)
    // a code block with nothing but the call in it goes with it
    const fence = /(?:^|\n)[ \t]*```[a-z]*\s*$/i.exec(clean)
    const fenceEnd = fence && !rest.trimStart().startsWith(open) ? /^\s*```/.exec(rest) : null
    if (fenceEnd) {
      clean = clean.slice(0, fence.index)
      rest = rest.slice(fenceEnd[0].length)
    }
  }
  if (!replies.length && !broken.length) return { text, replies: [] }
  return { text: (clean + rest).trim(), replies, ...(broken.length ? { broken } : {}) }
}

const join = (a, b) => {
  const broken = [...(a.broken ?? []), ...(b.broken ?? [])]
  return { text: b.text, replies: [...a.replies, ...b.replies], ...(broken.length ? { broken } : {}) }
}

// Takes the markers out of the text. `broken` says of each call that could
// not be read why; it is not in the text either.
export function extractToolCalls(text, allowed, schemas, context) {
  if (!allowed?.size) return { text, replies: [] }
  const marked = markerCalls(text, allowed, TOOL_OPEN, TOOL_CLOSE, schemas, context)
  return join(marked, markerCalls(marked.text, allowed, PLAIN_OPEN, PLAIN_CLOSE, schemas, context))
}

// On a long thread a Claude model may call a tool the way it is trained to,
// <invoke name="..."><parameter name="...">value</parameter></invoke>,
// inside <function_calls> or not, instead of with the marker. A value is
// JSON unless the tool's parameter is a string (`schemas`, by tool name);
// without a schema only an object, array, number or boolean is read as JSON.
const NS = "(?:antml:)?"
const INVOKE = new RegExp(`<${NS}invoke\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)</${NS}invoke\\s*>`, "g")
const PARAMETER = new RegExp(`<${NS}parameter\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)</${NS}parameter\\s*>`, "g")
const CALLS_WRAP = new RegExp(`</?${NS}function_calls\\s*>`, "g")
export const INVOKE_OPENERS = ["<function_calls>", "<invoke ", "<"+"antml:function_calls>", "<"+"antml:invoke "]

function parameterValue(raw, schema) {
  const type = schema?.type
  if (type === "string") return raw
  const trimmed = raw.trim()
  if (!schema && !/^(?:[{[]|-?\d|true$|false$)/.test(trimmed)) return raw
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

// An <invoke> of a client's tool that was begun and not ended.
const INVOKE_CUT = new RegExp(`(?:<${NS}function_calls\\s*>\\s*)?<${NS}invoke\\s+name\\s*=\\s*"([^"]+)"[\\s\\S]*$`)

export function extractInvokeCalls(text, allowed, schemas) {
  if (!allowed?.size || !/<(?:antml:)?invoke\s/.test(text)) return { text, replies: [] }
  const replies = []
  let clean = text.replace(INVOKE, (whole, rawName, body) => {
    const name = clientName(rawName.trim(), allowed)
    if (!allowed.has(name)) return whole
    const props = schemas?.get(name)?.properties ?? {}
    const args = {}
    for (const [, key, value] of body.matchAll(PARAMETER)) args[key] = parameterValue(value, schemas ? props[key] ?? null : undefined)
    replies.push({ id: callId(), name, arguments: normalizeArguments(name, args, schemas?.get(name)) })
    return ""
  })
  const cut = INVOKE_CUT.exec(clean)
  const broken = cut && !cut[0].includes("invoke>") && allowed.has(clientName(cut[1].trim(), allowed)) ? [CUT_OFF] : []
  if (!replies.length && !broken.length) return { text, replies: [] }
  if (broken.length) clean = clean.slice(0, cut.index)
  return { text: clean.replace(CALLS_WRAP, "").trim(), replies, ...(broken.length ? { broken } : {}) }
}

// --- calls written as JSON alone --------------------------------------------

// Whether JSON that begins at `at`, in a code fence or not, is a call:
//   {"status":"need_tool", …   {"tool_calls":[ …   {"calls":[ …
//   {"name":"<a tool of the client's>","arguments": …   (or "input")
// "maybe" while too little of it is there to tell.
export function jsonOpener(text, at, allowed) {
  const s = text.slice(at, at + 400)
  let i = 0
  const space = () => {
    while (i < s.length && /\s/.test(s[i])) i++
    return i < s.length
  }
  // the string at i, null when it isn't one, undefined when it goes on
  const string = () => {
    if (s[i] !== '"') return null
    const end = s.indexOf('"', i + 1)
    if (end < 0) return s.length < 400 ? undefined : null
    const value = s.slice(i + 1, end)
    i = end + 1
    return value
  }
  if (s[0] === "`") {
    if (s.length < 3) return "```".startsWith(s) ? "maybe" : "no"
    if (!s.startsWith("```")) return "no"
    i = 3
    while (i < s.length && /[a-z]/i.test(s[i])) i++
    if (!/^(?:json)?$/i.test(s.slice(3, i))) return i < s.length || !"json".startsWith(s.slice(3).toLowerCase()) ? "no" : "maybe"
    if (!space()) return "maybe"
  }
  if (s[i] === "[") {
    i++
    if (!space()) return "maybe"
  }
  if (s[i] !== "{") return "no"
  i++
  if (!space()) return "maybe"
  const key = string()
  if (key === undefined) return "maybe"
  if (!["status", "tool_calls", "calls", "name", "tool", "arguments", "input"].includes(key)) return "no"
  if (!space()) return "maybe"
  if (s[i++] !== ":") return "no"
  if (!space()) return "maybe"
  if (key === "tool_calls" || key === "calls") return s[i] === "[" ? "yes" : "no"
  // the arguments before the name: it cannot be told yet, only held
  if (key === "arguments" || key === "input") return s[i] === "{" && startsLine(text, at) ? "yes" : "no"
  const value = string()
  if (value === undefined) return "maybe"
  if (value === null) return "no"
  if (key === "status") return value === "need_tool" ? "yes" : "no"
  if (!allowed.has(clientName(value.trim(), allowed))) return "no"
  if (!space()) return "maybe"
  if (s[i] === "}") return "yes"
  if (s[i++] !== ",") return "no"
  if (!space()) return "maybe"
  const next = string()
  return next === undefined ? "maybe" : ["arguments", "input", "parameters", "args", "id", "type"].includes(next) ? "yes" : "no"
}

// Calls written as JSON at the start of a line, without a marker. An
// envelope made for calls is one wherever it stands; a lone {"name",
// "arguments"} is only one when nothing but calls follow it, as it may be
// an example the text goes on about.
export function extractJsonCalls(text, allowed, schemas) {
  if (!allowed?.size) return { text, replies: [] }
  const replies = []
  const broken = []
  let clean = ""
  let from = 0
  for (const m of text.matchAll(/^[ \t]*(?=[`{[])/gm)) {
    const at = m.index + m[0].length
    if (at < from || jsonOpener(text, at, allowed) !== "yes" || inFence(text.slice(0, at))) continue
    const fence = FENCE_OPEN.exec(text.slice(at))?.[0].length ?? 0
    const body = text.slice(at + fence)
    if (/^\s*\{[^{]*\{\s*"name"\s*:\s*"TOOL_NAME"/.test(body)) continue
    const envelope = /^\s*\{\s*"(?:status|tool_calls|calls)"/.test(body)
    // where the JSON ends when it can't be told from itself
    const fenceEnd = fence ? body.lastIndexOf("```") : -1
    const payload = fenceEnd >= 0 ? body.slice(0, fenceEnd) : body
    const wrong = []
    const found = leadingJson(body) ?? leadingJson(payload, fenceEnd >= 0)
    let end
    let calls
    if (found) {
      end = found.end + /^[\s}\]]*(?:```)?/.exec(body.slice(found.end))[0].length
      calls = repliesFrom(envelopesOf(found.value), allowed, schemas, wrong)
    } else {
      end = fenceEnd >= 0 ? fenceEnd + 3 : body.length
      calls = [repairCall(payload, allowed, schemas)].filter(Boolean)
      if (!calls.length) wrong.push(fenceEnd >= 0 || /\}\s*$/.test(payload) ? NOT_JSON : CUT_OFF)
    }
    const after = body.slice(end).trimStart()
    if (!envelope && ((!calls.length && found) || (after && jsonOpener(after, 0, allowed) !== "yes"))) continue
    clean += text.slice(from, at)
    from = at + fence + end
    replies.push(...calls)
    broken.push(...wrong)
  }
  if (!replies.length && !broken.length) return { text, replies: [] }
  return { text: (clean + text.slice(from)).trim(), replies, ...(broken.length ? { broken } : {}) }
}

// A reply that is a JSON list of calls and nothing else.
export function extractBareToolCall(text, allowed, schemas) {
  if (!allowed?.size) return { text, replies: [] }
  const trimmed = text.trim().replace(FENCE_OPEN, "").replace(/\s*```$/, "").trim()
  const found = leadingJson(trimmed)
  if (!found || trimmed.slice(found.end).trim()) return { text, replies: [] }
  const replies = repliesFrom(envelopesOf(found.value), allowed, schemas)
  return replies.length ? { text: "", replies } : { text, replies: [] }
}

// Every call in a whole reply: { text, replies, broken }. `text` is what is
// left of it for the user, `broken` why each call that could not be read
// was not, left out when there is none.
export function parseClientToolCalls(text, allowed, schemas, context) {
  const marked = extractToolCalls(text, allowed, schemas, context)
  const all = join(marked, extractInvokeCalls(marked.text, allowed, schemas))
  if (all.replies.length || all.broken) return all
  const json = extractJsonCalls(text, allowed, schemas)
  return json.replies.length || json.broken ? json : extractBareToolCall(text, allowed, schemas)
}

// The client's call that a call made through Amazon Quick's own tool channel
// was meant to be, null when it is one of Amazon Quick's own tools, some of
// which share a name with a client's (Read, Write, web_search): those take
// other arguments, or work on its own workspace. Without `args`, whether the
// name could be a client's at all.
export function nativeCall(said, args, { allowed, schemas, webSearch }) {
  const name = clientName(String(said ?? "").trim(), allowed)
  if (!allowed.has(name) || (webSearch && isSearchName(said))) return null
  if (args === undefined) return { name }
  const schema = schemas?.get(name)
  const call = { name, arguments: normalizeArguments(name, args, schema) }
  if (argumentProblems(call, schema).length || /\/data\/workspace\b/.test(call.arguments)) return null
  if (schema?.properties && Object.keys(args).some((k) => !Object.hasOwn(schema.properties, k))) return null
  return call
}

// --- a reply as it is written ----------------------------------------------

const TAGS = [TOOL_OPEN, PLAIN_OPEN, ...INVOKE_OPENERS]

// Whether a code block opens with a call's tag: "yes", "maybe", or "".
function fencedTag(text) {
  const fence = /^```[a-z]*\s*/i.exec(text)?.[0]
  if (!fence) return ""
  const inside = text.slice(fence.length)
  if (!inside || TAGS.some((t) => t.length > inside.length && t.startsWith(inside))) return "maybe"
  return TAGS.some((t) => inside.startsWith(t)) ? "yes" : ""
}

// Streams assistant text while a tool-bridge turn is still running. Text is
// passed on as it arrives, except what may still turn out to be a tool call:
// everything from a call on is held back until the reply is whole.
export class BridgeStream {
  constructor(allowed, onText, schemas) {
    this.allowed = allowed
    this.schemas = schemas
    this.onText = onText
    this.held = false
    this.pending = ""
    this.emitted = false
    this.last = ""
    this.fenced = false
    this.line = ""
    // why calls of the reply could not be read, known when it ends
    this.broken = []
  }

  emit(text) {
    if (!text) return
    // leading whitespace waits for real text, so a reply that is only a
    // call sends no content
    if (!this.emitted && !text.trim()) {
      this.pending = text + this.pending
      return
    }
    this.emitted = true
    this.last = text.at(-1)
    this.#follow(text)
    this.onText(text)
  }

  // whether what was passed on ends inside a code block
  #follow(text) {
    const lines = (this.line + text).split("\n")
    this.line = lines.pop().slice(0, 200)
    for (const line of lines) if (/^\s*```/.test(line)) this.fenced = !this.fenced
  }

  // Where a call begins in what is pending, or may: [place, "call" | "maybe"].
  #next() {
    const text = this.pending
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === "<") {
        const tag = TAGS.find((t) => text.startsWith(t, i))
        if (tag) {
          const marker = tag === TOOL_OPEN || tag === PLAIN_OPEN
          const is = marker ? marks(i ? text[i - 1] : this.last, text.slice(i + tag.length), false) : "call"
          if (is !== "text") return [i, is]
        } else if (TAGS.some((t) => t.startsWith(text.slice(i)))) return [i, "maybe"]
      } else if ((ch === "{" || ch === "[" || ch === "`") && !this.fenced && startsLine(this.emitted ? this.line + text : text, (this.emitted ? this.line.length : 0) + i)) {
        const is = ch === "`" && fencedTag(text.slice(i)) || jsonOpener(text, i, this.allowed)
        if (is !== "no") return [i, is === "yes" ? "call" : "maybe"]
      }
    }
    return null
  }

  push(delta) {
    if (!delta) return
    this.pending += delta
    if (this.held) return
    const next = this.#next()
    if (next?.[1] === "call") this.held = true
    const at = next ? next[0] : this.pending.length
    const ready = this.pending.slice(0, at)
    this.pending = this.pending.slice(at)
    this.emit(ready)
  }

  // Ends the turn: sends what is left and returns the tool calls found.
  finish() {
    const rest = this.pending
    this.pending = ""
    // the reply ends with a tag it only speaks of
    if (this.emitted && this.line.trim() && TAGS.includes(rest.trim())) {
      this.emit(rest)
      return []
    }
    const { text, replies, broken } = parseClientToolCalls(rest, this.allowed, this.schemas, { fenced: this.fenced, last: this.last })
    this.broken = broken ?? []
    if (replies.length || this.broken.length) {
      if (text.trim()) {
        this.emitted = true
        this.onText(text)
      }
      return replies
    }
    if (rest.trim() || this.emitted) this.emit(rest)
    return []
  }
}
