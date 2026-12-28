// Which Amazon Quick thread a request continues.
//
// Agents send the whole conversation with every request, but a frame holds
// 64 KB and Amazon Quick keeps each thread's history itself. So a request
// whose messages begin with those of a thread answered here before is sent
// to that thread as only the messages that are new.

import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { contentText } from "./messages.mjs"

const MAX_THREADS = 300
const TTL_MS = 6 * 3600_000
// how many threads are kept in the file, the newest first
const MAX_SAVED = 80
const MAX_KEYS = 3000
const SAVE_AFTER_MS = 800
// how many of a thread's last messages a request must repeat, one after the
// other, to go on with it although an earlier message is not what it was
const ANCHOR = 4

// The headers a client names its conversation in: magpie's own two, Codex's,
// and the ones other OpenAI clients send for session affinity. A header that
// changes with every request is not among them: it would give each request
// a thread of its own.
const CONVERSATION_HEADERS = ["x-aws-quick-conversation", "x-magpie-session", "session_id", "session-id", "x-session-id", "x-session-affinity", "x-thread-id", "x-conversation-id", "conversation_id"]

// The caller's id for the conversation a request belongs to, "" when its
// headers name none. A sub-agent works under its session's id: magpie names
// it as well, and it is a conversation of its own.
export function conversationOf(headers) {
  const read = (name) => String(headers?.get?.(name) ?? "").trim()
  for (const name of CONVERSATION_HEADERS) {
    const value = read(name)
    if (!value) continue
    const sub = read("x-magpie-subagent").slice(0, 100)
    return sub ? `${value.slice(0, 155)}/${sub}` : value.slice(0, 256)
  }
  return ""
}

export const digest = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 24)

const roleOf = (m) => String(m?.role ?? "user").trim().toLowerCase() || "user"

// What identifies a message when a later request repeats it. An assistant
// message is compared by its role alone: clients send back the reply they
// were given in their own shape (trimmed, split into parts, re-serialized).
export function messageKey(m) {
  const role = roleOf(m)
  if (role === "assistant") return "assistant"
  return `${role}:${digest(`${m?.tool_call_id ?? ""}\n${m?.name ?? ""}\n${contentText(m?.content)}`)}`
}

// Where the threads are kept between runs, so a conversation goes on in its
// thread after magpie or the gateway is started again. The file says which
// thread a conversation has and nothing of what was said: messages, account
// and conversation are there as digests only.
export const threadsFile = (name) => join(process.env.AWS_QUICK_BRIDGE_HOME || join(homedir(), ".aws-quick-bridge"), `threads-${name}.json`)

const isDigest = (v) => typeof v === "string" && v.length <= 80
const isThread = (t) =>
  !!t && typeof t.id === "string" && t.id !== "" && isDigest(t.account) && isDigest(t.session) && typeof t.custom === "string" && typeof t.at === "number" && Array.isArray(t.keys) && t.keys.every(isDigest)

export class ThreadStore {
  constructor() {
    this.threads = new Map()
    // by conversation, the messages Amazon Quick's content check refused
    this.refusals = new Map()
    this.file = ""
    this.saving = null
    // threads given up since the file was written
    this.dropped = new Set()
  }

  // Keeps the threads in `file` from here on, "" for in memory only.
  keepIn(file) {
    if (file === this.file) return
    if (!this.file) process.once("exit", () => this.saving && this.flush())
    this.file = file
    if (file) this.#load()
  }

  #read() {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8"))
      return (Array.isArray(saved?.threads) ? saved.threads : []).filter((t) => isThread(t) && Date.now() - t.at < TTL_MS)
    } catch {
      return []
    }
  }

  #load() {
    for (const t of this.#read().sort((a, b) => a.at - b.at)) if (!this.threads.has(t.id)) this.threads.set(t.id, { ...t, busy: false })
  }

  // Another process may keep its threads in the same file: what it wrote
  // is kept, except the threads dropped here.
  #save() {
    if (!this.file) return
    this.saving ??= setTimeout(() => this.flush(), SAVE_AFTER_MS)
    this.saving.unref?.()
  }

  flush() {
    clearTimeout(this.saving)
    this.saving = null
    if (!this.file) return
    try {
      const all = new Map(this.#read().map((t) => [t.id, t]))
      for (const id of this.dropped) all.delete(id)
      for (const [id, { busy, ready, salvaged, failed, problems, ...t }] of this.threads) if ((all.get(id)?.at ?? 0) <= t.at) all.set(id, t)
      this.dropped.clear()
      const threads = [...all.values()].filter((t) => t.keys.length <= MAX_KEYS).sort((a, b) => b.at - a.at).slice(0, MAX_SAVED)
      mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, threads }), { mode: 0o600 })
      try {
        chmodSync(tmp, 0o600)
      } catch {}
      renameSync(tmp, this.file)
    } catch {
      // a folder that cannot be written: the threads stay in memory
    }
  }

  // The thread `keys` (a request's messages, system ones left out) goes on
  // from: { thread, have }, `have` being how many of them it already has.
  // A thread is taken while its turn runs, so two requests never write to
  // one thread at once. A thread is also kept to its `lane`: requests with
  // tools and without them do not share one.
  //
  // The thread whose messages the request repeats from the first is best.
  // An agent may also have changed old messages meanwhile (Claude Code
  // clears old tool results to save room), after which nothing before them
  // would match: in the same named conversation, a thread whose last few
  // messages the request repeats is then gone on with from there.
  match(account, session, keys, lane = "tools") {
    account = digest(account)
    session = session ? digest(session) : ""
    const now = Date.now()
    let best = null
    let have = 0
    const open = []
    for (const [id, t] of this.threads) {
      if (now - t.at > TTL_MS) {
        this.threads.delete(id)
        continue
      }
      if (t.busy || t.account !== account || t.session !== session || (t.lane ?? "tools") !== lane) continue
      open.push(t)
      if (t.keys.length >= keys.length || t.keys.length <= have) continue
      // replies are told by their role alone, so without a conversation's
      // name what is new must be the caller's turn, not a reply written
      // elsewhere: it could be another conversation with the same opening
      if (!session && keys.slice(t.keys.length).includes("assistant")) continue
      if (t.keys.every((k, i) => k === keys[i])) [best, have] = [t, t.keys.length]
    }
    if (session)
      for (const t of open) {
        const at = anchored(t.keys, keys)
        // worth it when it saves sending what the best one lacks
        if (at > have) [best, have] = [t, at]
      }
    if (!best) return null
    best.busy = true
    return { thread: best, have }
  }

  // Records the thread after a turn: the messages it now holds, the reply
  // included.
  commit(thread, keys) {
    this.threads.delete(thread.id)
    while (this.threads.size >= MAX_THREADS) this.threads.delete(this.threads.keys().next().value)
    this.threads.set(thread.id, {
      ...thread,
      account: digest(thread.account),
      session: thread.session ? digest(thread.session) : "",
      keys: [...keys, "assistant"],
      busy: false,
      at: Date.now(),
    })
    this.#save()
  }

  // Gives back a thread whose turn did not come to its end: what it held
  // before, it still holds. One that failed twice in a row is given up.
  release(thread, { failed = false, ready } = {}) {
    if (!thread?.id || !this.threads.has(thread.id)) return
    if (failed && thread.failed) return this.drop(thread)
    thread.busy = false
    thread.failed = failed
    if (ready) thread.ready = ready
  }

  drop(thread) {
    if (!thread?.id || !this.threads.delete(thread.id)) return
    this.dropped.add(thread.id)
    this.#save()
  }

  // Remembers the messages of a turn Amazon Quick's content check refused,
  // so the conversation can go on without them.
  refuse(account, session, keys) {
    const id = digest(`${account}\n${session}`)
    const known = this.refusals.get(id) ?? new Set()
    this.refusals.delete(id)
    while (this.refusals.size >= MAX_THREADS) this.refusals.delete(this.refusals.keys().next().value)
    for (const k of keys) if (k !== "assistant") known.add(k)
    this.refusals.set(id, known)
  }

  refused(account, session) {
    return this.refusals.get(digest(`${account}\n${session}`)) ?? new Set()
  }
}

// How many of `keys` a thread with the messages `had` holds already, going
// by its last ANCHOR messages other than replies; 0 when they are not all
// there, one after the other, or are there more than once.
function anchored(had, keys) {
  const tail = []
  let from = had.length
  while (from > 0 && tail.length < ANCHOR) if (had[--from] !== "assistant") tail.unshift(had[from])
  if (tail.length < ANCHOR) return 0
  const said = []
  keys.forEach((k, i) => k !== "assistant" && said.push([k, i]))
  let at = 0
  for (let i = 0; i + ANCHOR <= said.length; i++) {
    if (!tail.every((k, n) => said[i + n][0] === k)) continue
    if (at) return 0
    at = said[i + ANCHOR - 1][1] + 1
  }
  // the reply after them is the thread's own last one
  if (at && keys[at] === "assistant") at++
  return at < keys.length ? at : 0
}
