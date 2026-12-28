// The plugin end to end against a local stand-in for Amazon Quick: sign-in
// through the callback port, chat (plain, streamed, with tools), renewal and
// a refused sign-in.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { _internal } from "../index.mjs"
import { startMock } from "./mock-upstream.mjs"

let mock
let hooks
let auth
let dir
const saved = []

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "aqb-e2e-"))
  process.env.AWS_QUICK_BRIDGE_HOME = dir
  mock = startMock()
  const client = { auth: { set: async ({ body }) => void saved.push(body) } }
  hooks = await plugin.server(
    { client, directory: "/tmp" },
    { oidc_base: mock.url, discovery_url: mock.url + "/sn", data_plane_url: mock.url, callback_port: 0, request_timeout: "10s", keepalive_interval: "100ms", header_wait: "300ms" },
  )
})

afterAll(() => {
  mock.stop()
  delete process.env.AWS_QUICK_BRIDGE_HOME
  rmSync(dir, { recursive: true, force: true })
  _internal.oauth.setEndpoints()
})

// Follows the sign-in the way a browser does.
async function browse(url) {
  for (let hops = 0; hops < 10; hops++) {
    const res = await fetch(url, { redirect: "manual" })
    if (res.status !== 302) return res
    url = res.headers.get("location")
  }
  throw new Error("too many redirects")
}

const post = async (body, init = {}) => {
  const { fetch: send, baseURL } = await hooks.auth.loader(async () => auth)
  return send(`${baseURL}/chat/completions`, { method: "POST", body: JSON.stringify(body), ...init })
}

async function sse(res) {
  const events = []
  for (const line of (await res.text()).split("\n")) if (line.startsWith("data: ") && line !== "data: [DONE]") events.push(JSON.parse(line.slice(6)))
  return events
}

describe("sign-in", () => {
  test("the provider is declared with Amazon Quick's four modes", async () => {
    const config = {}
    await hooks.config(config)
    expect(config.provider["aws-quick"].npm).toBe("@ai-sdk/openai-compatible")
    expect(Object.keys(config.provider["aws-quick"].models)).toEqual(["smart", "fast", "balanced", "auto"])
  })

  test("browser sign-in saves the account", async () => {
    const method = hooks.auth.methods[0]
    const started = await method.authorize({ provider: "social" })
    expect(started.method).toBe("auto")
    const port = new URL(started.url).port
    expect(started.url).toBe(`http://127.0.0.1:${port}/start?redirect_uri=${encodeURIComponent(`http://localhost:${port}/callback`)}`)
    expect(started.instructions).toContain(`${mock.url}/sn?qwSurface=desktop%3A`)

    // an address that isn't this sign-in's is told so, and the sign-in waits on
    expect((await fetch(`http://127.0.0.1:${port}/callback?nonce=wrong`)).status).toBe(400)
    expect((await fetch(`http://127.0.0.1:${port}/elsewhere`)).status).toBe(404)

    const page = await browse(started.url)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("ada@example.com is signed in")

    auth = await started.callback()
    expect(auth).toMatchObject({
      type: "success",
      accountId: "ada@example.com",
      access: "access-0",
      refresh: "refresh-0",
      quickProvider: "social",
      clientId: "mock-client",
      wsHost: mock.url.replace("http://", "ws://"),
      actorArn: "arn:aws:quicksight:us-east-1:123456789012:user/default/ada",
      tokenEndpoint: mock.url + "/token",
    })
    expect(auth.expires).toBeGreaterThan(Date.now() + 3000_000)
    // the account's own device id, as the desktop app has one
    expect(auth.deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    auth = { ...auth, type: "oauth" }
  })

  test("a second sign-in ends the one left waiting", async () => {
    const method = hooks.auth.methods[0]
    const first = await method.authorize({ provider: "social" })
    const second = await method.authorize({ provider: "social" })
    expect(await first.callback()).toEqual({ type: "failed", error: "another sign-in to Amazon Quick was started" })
    const abort = new AbortController()
    const waiting = second.callback(undefined, { signal: abort.signal })
    abort.abort()
    expect((await waiting).type).toBe("failed")
  })
})

describe("chat", () => {
  test("a plain completion", async () => {
    const res = await post({ model: "aws-quick/fast", messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "ping" }] })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.choices[0]).toEqual({ index: 0, message: { role: "assistant", content: "pong from fast" }, finish_reason: "stop" })
    expect(body.usage).toEqual({ prompt_tokens: 15, completion_tokens: 5, total_tokens: 20, prompt_tokens_details: { cached_tokens: 3 } })

    const turn = mock.state.turns.at(-1)
    expect(turn).toMatchObject({ text: "ping", agent_mode: "fast", send_origin: "programmatic", appVersion: "1.2.4660", user_timezone: "UTC" })
    expect(turn.custom_prompt).toStartWith("Be brief.\n\nNote from the user:")
    // the account's device id is what the session is opened with
    expect(mock.state.dials.at(-1)).toBe(auth.deviceId)
    expect(mock.state.connects.at(-1)).toMatchObject({ outpostId: auth.deviceId, surfaceType: "QUICK_WORK_DESKTOP_WINDOWS" })
    expect(turn.outpostId).toBe(auth.deviceId)
    // Amazon Quick's app markup is asked to stay out of an agent's screen
    expect(turn.custom_prompt).toEndWith(_internal.messages.PLAIN_TEXT_NOTE)
    expect(turn.system_prompt).toBeUndefined()
    expect(turn.thinking_effort).toBeUndefined()
    // the conversation stays out of Amazon Quick's chat list and memory
    expect(turn).toMatchObject({ incognito: true, auto_routing: false, web_search_enabled: true })
  })

  test("a streamed completion", async () => {
    const res = await post({ model: "smart", stream: true, stream_options: { include_usage: true }, reasoning_effort: "high", messages: [{ role: "user", content: "ping" }] })
    expect(res.headers.get("content-type")).toStartWith("text/event-stream")
    const events = await sse(res)
    expect(events[0].choices[0].delta).toEqual({ role: "assistant" })
    expect(events.map((e) => e.choices[0]?.delta?.content ?? "").join("")).toBe("pong from smart")
    expect(events.at(-2).choices[0].finish_reason).toBe("stop")
    expect(events.at(-1)).toMatchObject({ choices: [], usage: { total_tokens: 20 } })
    expect(mock.state.turns.at(-1).thinking_effort).toBe("high")
  })

  const tools = [{ type: "function", function: { name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }]

  test("a client tool call, streamed: the text arrives, the marker becomes a call", async () => {
    const events = await sse(await post({ model: "smart", stream: true, tools, messages: [{ role: "user", content: "Please use the tool get_weather" }] }))
    expect(events.map((e) => e.choices[0].delta.content ?? "").join("")).toBe("Let me check. ")
    const call = events.find((e) => e.choices[0].delta.tool_calls).choices[0].delta.tool_calls[0]
    expect(call).toMatchObject({ index: 0, type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } })
    expect(call.id).toStartWith("call_")
    expect(events.at(-1).choices[0].finish_reason).toBe("tool_calls")
    expect(mock.state.turns.at(-1).custom_prompt).toContain('"name": "get_weather"')
  })

  test("a client tool call, not streamed, and its result on the next turn", async () => {
    const first = await (await post({ model: "smart", tools, messages: [{ role: "user", content: "Please use the tool get_weather" }] })).json()
    expect(first.choices[0].finish_reason).toBe("tool_calls")
    const call = first.choices[0].message.tool_calls[0]
    expect(call.function).toEqual({ name: "get_weather", arguments: '{"city":"Paris"}' })

    await post({
      model: "smart",
      tools,
      messages: [
        { role: "user", content: "weather in Paris?" },
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: "18°C" },
      ],
    })
    expect(mock.state.turns.at(-1).text).toBe(
      `User: weather in Paris?\n\nAssistant tool call (id=${call.id}, name=get_weather): {"city":"Paris"}\n\nTool result (call_id=${call.id}, name=get_weather): 18°C\n\n${_internal.toolbridge.TOOL_REMINDER}`,
    )
    // a turn without tools ends with the caller's own words
    await post({ model: "smart", messages: [{ role: "user", content: "ping" }] })
    expect(mock.state.turns.at(-1).text).toBe("ping")
  })

  test("a turn refused while an allowance is used up rests the account until it is back", async () => {
    const ask = () => post({ model: "smart", stream: true, messages: [{ role: "user", content: "ping" }] })
    mock.state.script = () => [{ type: "error", payload: { message: "request could not be served" } }]
    try {
      // Amazon Quick's words for it are not known: the account's usage says it
      mock.state.usage = { session: { used: 100, limit: 100, resume_in_minutes: 42 }, monthly: { used: 130, limit: 600, resets_at: 1796083200 } }
      let res = await ask()
      expect(res.status).toBe(429)
      expect(res.headers.get("retry-after")).toBe("2520")
      expect((await res.json()).error.message).toBe("Amazon Quick's session allowance is used up; it resets in 42m; try again in 42m (upstream error: request could not be served)")

      // an allowance away for long is asked about again after six hours
      mock.state.usage = { session: { used: 3, limit: 100 }, monthly: { used: 600, limit: 600, resets_at: Math.floor(Date.now() / 1000) + 9 * 86400 } }
      res = await ask()
      expect(res.status).toBe(429)
      expect(res.headers.get("retry-after")).toBe("21600")
      expect((await res.json()).error.message).toContain("monthly allowance is used up; it resets in 216h 0m; try again in 216h 0m")

      // with something left, the failure is what it was
      mock.state.usage = null
      res = await ask()
      expect(res.status).toBe(502)
      expect(res.headers.get("retry-after")).toBeNull()
    } finally {
      Object.assign(mock.state, { script: null, usage: null })
    }
  })

  test("a reply that only says the allowance is used up is a refusal", async () => {
    const sentence = ["You've reached your ", "usage limit. Check your profile for details."]
    mock.state.script = () => [...sentence.map((delta) => ({ type: "text_delta", payload: { delta } })), { type: "turn_completed", payload: {} }]
    try {
      for (const stream of [false, true]) {
        const turns = mock.state.turns.length
        const res = await post({ model: "smart", stream, messages: [{ role: "user", content: "ping" }] })
        expect(res.status).toBe(429)
        expect(res.headers.get("retry-after")).toBe("1800")
        expect((await res.json()).error.message).toContain("allowance is used up; it resets in 30m; try again in 30m")
        // tried once: a new thread would only hear it again
        expect(mock.state.turns.length).toBe(turns + 1)
      }
      // the usage, when it says which one, says for how long
      mock.state.usage = { session: { used: 100, limit: 100, resume_in_minutes: 42 }, monthly: { used: 1, limit: 600 } }
      const res = await post({ model: "smart", messages: [{ role: "user", content: "ping" }] })
      expect(res.headers.get("retry-after")).toBe("2520")
      // a reply that only starts the same is streamed as it is
      mock.state.usage = null
      mock.state.script = () => [...["You've reached ", "the end."].map((delta) => ({ type: "text_delta", payload: { delta } })), { type: "turn_completed", payload: {} }]
      const events = await sse(await post({ model: "smart", stream: true, messages: [{ role: "user", content: "ping" }] }))
      expect(events.map((e) => e.choices[0]?.delta?.content ?? "").join("")).toBe("You've reached the end.")
    } finally {
      Object.assign(mock.state, { script: null, usage: null })
    }
  })

  test("magpie's effort header picks the thinking effort", async () => {
    await post({ model: "smart", reasoning_effort: "low", messages: [{ role: "user", content: "ping" }] }, { headers: { "x-magpie-effort": "medium" } })
    expect(mock.state.turns.at(-1).thinking_effort).toBe("medium")
    // "none" is said, or Amazon Quick thinks as much as it likes
    await post({ model: "smart", messages: [{ role: "user", content: "ping" }] }, { headers: { "x-magpie-effort": "none" } })
    expect(mock.state.turns.at(-1).thinking_effort).toBe("off")
  })

  test("tool_choice none turns the bridge off", async () => {
    const body = await (await post({ model: "smart", tools, tool_choice: "none", messages: [{ role: "user", content: "Please use the tool get_weather" }] })).json()
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "pong from smart" })
    expect(mock.state.turns.at(-1).custom_prompt).not.toContain("<client_tool_protocol>")
  })

  test("an error event before any text is a status magpie can act on", async () => {
    mock.state.script = () => [{ type: "turn_failed", payload: { message: "ThrottlingException: Too many requests" } }]
    const res = await post({ model: "smart", stream: true, messages: [{ role: "user", content: "ping" }] })
    expect(res.status).toBe(429)
    expect((await res.json()).error.message).toContain("Too many requests")
    mock.state.script = () => [{ type: "error", payload: { message: "internal failure" } }]
    expect((await post({ model: "smart", messages: [{ role: "user", content: "ping" }] })).status).toBe(502)
    mock.state.script = () => [{ type: "text_delta", payload: "half" }, { type: "stream_error", payload: { message: "cut" } }]
    const events = await sse(await post({ model: "smart", stream: true, messages: [{ role: "user", content: "ping" }] }))
    expect(events.at(-1).error.message).toContain("cut")
    mock.state.script = null
  })

  test("a reply that takes longer than Amazon Quick lets a client stay silent still arrives", async () => {
    Object.assign(mock.state, { idleMs: 400, delayMs: 1500, pings: 0 })
    try {
      const res = await post({ model: "smart", messages: [{ role: "user", content: "ping" }] })
      expect(res.status).toBe(200)
      expect((await res.json()).choices[0].message.content).toBe("pong from smart")
      expect(mock.state.pings).toBeGreaterThan(5)
    } finally {
      Object.assign(mock.state, { idleMs: 0, delayMs: 0 })
    }
  })

  test("bad requests and other paths", async () => {
    expect((await post({ model: "smart", messages: [] })).status).toBe(400)
    const { fetch: send, baseURL } = await hooks.auth.loader(async () => auth)
    expect((await send(`${baseURL}/responses`, { method: "POST", body: "{}" })).status).toBe(404)
    expect((await (await send(`${baseURL}/models`, { method: "GET" })).json()).data.map((m) => m.id)).toEqual(["smart", "fast", "balanced", "auto"])
  })

  test("auto is the smart mode with Amazon Quick's routing", async () => {
    await post({ model: "auto", messages: [{ role: "user", content: "ping" }] })
    expect(mock.state.turns.at(-1)).toMatchObject({ agent_mode: "smart", auto_routing: true })
  })

  test("thinking comes back as reasoning_content, a long event in pieces is put together", async () => {
    const long = JSON.stringify({ type: "text_delta", payload: { delta: "x".repeat(300) } })
    mock.state.script = () => [
      { type: "thinking_delta", payload: { delta: "hmm" } },
      { type: "_chunked_frame", payload: { chunk_id: "c1", chunk_index: 1, total_chunks: 2, data: long.slice(100) } },
      { type: "_chunked_frame", payload: { chunk_id: "c1", chunk_index: 0, total_chunks: 2, data: long.slice(0, 100) } },
      { type: "message_complete", payload: {} },
      { type: "turn_completed", payload: {} },
    ]
    const body = await (await post({ model: "smart", messages: [{ role: "user", content: "think" }] })).json()
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "x".repeat(300), reasoning_content: "hmm" })
    const events = await sse(await post({ model: "smart", stream: true, messages: [{ role: "user", content: "think again" }] }))
    expect(events.map((e) => e.choices[0].delta.reasoning_content ?? "").join("")).toBe("hmm")
    mock.state.script = () => [{ type: "guardrail_blocked", payload: { message: "blocked by policy" } }]
    const before = mock.state.turns.length
    expect((await post({ model: "smart", messages: [{ role: "user", content: "bad" }] })).status).toBe(400)
    // sent once more, and no more
    expect(mock.state.turns.length - before).toBe(2)
    mock.state.script = null
  })

  test("a turn the guardrail turns down before anything is sent goes again, whole, to a new thread", async () => {
    let sends = 0
    const ok = [{ type: "text_delta", payload: { delta: "fine" } }, { type: "message_complete", payload: {} }, { type: "turn_completed", payload: {} }]
    mock.state.script = () => (++sends === 1 ? [{ type: "guardrail_blocked", payload: { message: "blocked by policy" } }] : ok)
    const h = { headers: { "x-aws-quick-conversation": "gb1" } }
    const messages = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "go on" }]
    try {
      const body = await (await post({ model: "smart", messages }, h)).json()
      expect(body.choices[0].message.content).toBe("fine")
      const [first, second] = mock.state.turns.slice(-2)
      expect(second.thread_id).not.toBe(first.thread_id)
      expect(second.text).toBe(first.text)
      sends = 0
      const events = await sse(await post({ model: "smart", stream: true, messages: [{ role: "user", content: "again" }] }, h))
      expect(events.map((e) => e.choices[0]?.delta?.content ?? "").join("")).toBe("fine")
      // once something was passed on, the refusal is the answer
      sends = 1
      mock.state.script = () => [{ type: "thinking_delta", payload: { delta: "hmm" } }, { type: "guardrail_blocked", payload: { message: "blocked by policy" } }]
      const before = mock.state.turns.length
      const late = await (await post({ model: "smart", stream: true, messages: [{ role: "user", content: "late" }] }, h)).text()
      expect(late).toContain("blocked by policy")
      expect(mock.state.turns.length - before).toBe(1)
    } finally {
      mock.state.script = null
    }
  })

  test("a mid-turn reasoning-only server cutoff resumes once on the same thread; a long stall with no continuations fails as 422", async () => {
    let sends = 0
    const cutoff = [
      { type: "thinking_delta", payload: { delta: "step 1: inspect the code" } },
      { type: "stream_error", payload: { message: "stream closed unexpectedly" } },
    ]
    const done = [
      { type: "thinking_delta", payload: { delta: "step 2: finish" } },
      { type: "text_delta", payload: { delta: "all done" } },
      { type: "message_complete", payload: {} },
      { type: "turn_completed", payload: {} },
    ]
    mock.state.script = () => (++sends === 1 ? cutoff : done)
    const h = { headers: { "x-aws-quick-conversation": "cont1" } }
    try {
      const events = await sse(await post({ model: "smart", stream: true, messages: [{ role: "user", content: "solve it" }] }, h))
      const text = events.map((e) => e.choices[0]?.delta?.content ?? "").join("")
      const reasoning = events.map((e) => e.choices[0]?.delta?.reasoning_content ?? "").join("")
      expect(text).toBe("all done")
      expect(reasoning).toContain("step 1: inspect the code")
      expect(reasoning).toContain("resuming from where reasoning left off")
      expect(reasoning).toContain("step 2: finish")
      const [first, second] = mock.state.turns.slice(-2)
      expect(second.thread_id).toBe(first.thread_id)
      expect(second.text).toContain("step 1: inspect the code")
      expect(second.text).toContain("Please continue directly from this point")

      // A stall after continuations are exhausted fails as non-retryable 422
      mock.state.script = () => cutoff
      mock.state.delayMs = 25
      const res422 = await _internal.chatCompletions({
        body: { model: "smart", messages: [{ role: "user", content: "huge task" }] },
        auth,
        cfg: _internal.settings({ stream_continuations: 0, think_only_stall: "5ms" }),
      })
      expect(res422.status).toBe(422)
      const errBody = await res422.json()
      expect(errBody.error.type).toBe("invalid_request_error")
    } finally {
      mock.state.script = null
      mock.state.delayMs = 0
    }
  })

  // a turn of two model calls with Amazon Quick's own tool between them, the
  // counts as a real account reported them
  const searched = () => [
    { type: "thinking_delta", payload: { delta: "I'll look it up." } },
    { type: "tool_start", payload: { tool_name: "web_search", tool_id: "t1", arguments: {} } },
    { type: "tool_arguments", payload: { tool_name: "web_search", tool_id: "t1", arguments: { query: "Reykjavik population" } } },
    { type: "turn_usage", payload: { input_tokens: 4, output_tokens: 161, cache_read_tokens: 32732, cache_write_tokens: 36586, total_tokens: 69483 } },
    { type: "tool_result", payload: { tool_name: "web_search", tool_id: "t1", result: "…", status: "success" } },
    { type: "tool_start", payload: { tool_name: "web_search", tool_id: "t1", arguments: {} } },
    { type: "tool_start", payload: { tool_name: "read_file", tool_id: "t2", arguments: {} } },
    { type: "text_delta", payload: { delta: "139,000" } },
    { type: "turn_usage", payload: { input_tokens: 2, output_tokens: 340, cache_read_tokens: 69318, cache_write_tokens: 9981, total_tokens: 79641 } },
    { type: "message_complete", payload: {} },
    { type: "turn_completed", payload: {} },
  ]

  test("a turn of several model calls: the context is counted once, Amazon Quick's own tools are shown as they start", async () => {
    mock.state.script = searched
    const body = await (await post({ model: "smart", messages: [{ role: "user", content: "search" }] })).json()
    // what went in is the last call's (2 + 69318 + 9981), not both calls' added up
    expect(body.usage).toEqual({ prompt_tokens: 79301, completion_tokens: 501, total_tokens: 79802, prompt_tokens_details: { cached_tokens: 69318 } })
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "139,000", reasoning_content: "I'll look it up.\n[Quick: web_search]\n[Quick: read_file]\n" })
    expect(body.choices[0].finish_reason).toBe("stop")

    const events = await sse(await post({ model: "smart", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "search again" }] }))
    expect(events.map((e) => e.choices[0]?.delta?.reasoning_content ?? "").join("")).toContain("[Quick: web_search]\n")
    expect(events.at(-1).usage).toMatchObject({ prompt_tokens: 79301, total_tokens: 79802 })

    // show_quick_tools: false leaves the thinking as Amazon Quick wrote it
    const { upstream, settings } = _internal
    const cfg = { ...settings({ show_quick_tools: false }), requestTimeoutMs: 5000 }
    const input = { prompt: "search", model: "smart" }
    let thought = ""
    await upstream.chat({ session: upstream.sessionFromAuth(auth, cfg), cfg, input, onEvent: (e) => e.type === "reasoning" && (thought += e.text) })
    expect(thought).toBe("I'll look it up.")
    mock.state.script = null
  })

  test("a streamed request is answered while Amazon Quick is still silent, and what fails after that is said in the stream", async () => {
    mock.state.script = () => [{ wait: 900 }, { type: "text_delta", payload: { delta: "late" } }, { type: "message_complete", payload: {} }, { type: "turn_completed", payload: {} }]
    let at = Date.now()
    const res = await post({ model: "smart", stream: true, messages: [{ role: "user", content: "take your time" }] })
    const waited = Date.now() - at
    expect(res.status).toBe(200)
    expect(waited).toBeGreaterThanOrEqual(250)
    expect(waited).toBeLessThan(800)
    const events = await sse(res)
    expect(events[0].choices[0].delta).toEqual({ role: "assistant" })
    expect(events.map((e) => e.choices[0]?.delta?.content ?? "").join("")).toBe("late")

    // not streamed, the whole reply is waited for
    at = Date.now()
    expect((await (await post({ model: "smart", messages: [{ role: "user", content: "take your time, twice" }] })).json()).choices[0].message.content).toBe("late")
    expect(Date.now() - at).toBeGreaterThanOrEqual(850)

    mock.state.script = () => [{ wait: 600 }, { type: "error", payload: { message: "it broke" } }]
    const failed = await post({ model: "smart", stream: true, messages: [{ role: "user", content: "break late" }] })
    expect(failed.status).toBe(200)
    expect((await sse(failed)).at(-1).error.message).toContain("it broke")
    // within the wait, a failure is still a status
    mock.state.script = () => [{ wait: 100 }, { type: "error", payload: { message: "it broke" } }]
    expect((await post({ model: "smart", stream: true, messages: [{ role: "user", content: "break early" }] })).status).toBe(502)
    mock.state.script = null
  })

  const until = async (cond, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end && !cond(); ) await new Promise((r) => setTimeout(r, 10))
    return cond()
  }

  test("a cancelled request tells Amazon Quick to stop the turn", async () => {
    // a turn that ended by itself is not stopped
    expect(mock.state.stops).toEqual([])
    mock.state.script = () => []
    const abort = new AbortController()
    const pending = post({ model: "smart", messages: [{ role: "user", content: "ping" }] }, { signal: abort.signal })
    setTimeout(() => abort.abort(), 50)
    await expect(pending).rejects.toThrow()
    await pending.catch(() => {})
    expect(await until(() => mock.state.stops.length === 1)).toBe(true)
    expect(mock.state.stops[0]).toBe(mock.state.turns.at(-1).thread_id)

    // a reader who leaves a stream stops it too, with the text it had
    mock.state.script = () => [{ type: "text_delta", payload: { delta: "one " } }, { wait: 5000 }, { type: "text_delta", payload: { delta: "two" } }]
    const res = await post({ model: "smart", stream: true, messages: [{ role: "user", content: "a long one" }] })
    const reader = res.body.getReader()
    await reader.read()
    await reader.cancel()
    expect(await until(() => mock.state.stops.length === 2)).toBe(true)
    expect(mock.state.stops[1]).toBe(mock.state.turns.at(-1).thread_id)
    mock.state.script = null
  })

  test("a turn that runs out of time is stopped as well", async () => {
    mock.state.script = () => []
    const { upstream, settings } = _internal
    const cfg = { ...settings({}), requestTimeoutMs: 150 }
    const before = mock.state.stops.length
    await expect(upstream.chat({ session: upstream.sessionFromAuth(auth, cfg), cfg, input: { prompt: "never answered", model: "smart" } })).rejects.toMatchObject({ kind: "timeout" })
    expect(await until(() => mock.state.stops.length === before + 1)).toBe(true)
    mock.state.script = null
  })

  test("answers to pings do not keep a turn that writes nothing alive", async () => {
    const { upstream, settings } = _internal
    const cfg = { ...settings({}), keepaliveMs: 50, readIdleMs: 400, requestTimeoutMs: 10_000 }
    const session = upstream.sessionFromAuth(auth, cfg)
    Object.assign(mock.state, { pong: true, pings: 0, script: () => [] })
    try {
      const began = Date.now()
      await expect(upstream.chat({ session, cfg, input: { prompt: "stuck", model: "smart" } })).rejects.toMatchObject({ kind: "timeout" })
      expect(Date.now() - began).toBeLessThan(3000)
      expect(mock.state.pings).toBeGreaterThan(3)
      // a turn that keeps writing, slower than the read timeout overall, arrives
      const slow = Array.from({ length: 6 }, (_, i) => [{ wait: 200 }, { type: "text_delta", payload: { delta: `${i}` } }]).flat()
      mock.state.script = () => [...slow, { type: "message_complete", payload: {} }, { type: "turn_completed", payload: {} }]
      expect((await upstream.chat({ session, cfg, input: { prompt: "slow", model: "smart" } })).text).toBe("012345")
    } finally {
      Object.assign(mock.state, { pong: false, script: null })
    }
  })
})

describe("a conversation over several requests", () => {
  const tools = [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }]
  const system = { role: "system", content: "You are a coding agent." }
  const ask = { role: "user", content: "Please use the tool read_file" }
  const headers = { "x-aws-quick-conversation": "s1" }

  test("the next request goes to the same thread with only what is new", async () => {
    const first = await (await post({ model: "smart", tools, messages: [system, ask] }, { headers })).json()
    const call = first.choices[0].message.tool_calls[0]
    const one = mock.state.turns.at(-1)
    expect(one.custom_prompt).toContain("<client_tool_protocol>")

    const messages = [system, ask, first.choices[0].message, { role: "tool", tool_call_id: call.id, content: "# Title" }]
    await post({ model: "smart", tools, messages }, { headers })
    const two = mock.state.turns.at(-1)
    expect(two.thread_id).toBe(one.thread_id)
    // the call left out the required path: the thread is told, with the result
    const note = `[Note from my agent: in your last reply, read_file: the required argument "path" is missing. Check each call's arguments against the tool's parameters before calling it again.]`
    expect(two.text).toBe(`${note}\n\nTool result (call_id=${call.id}, name=read_file): # Title\n\n${_internal.toolbridge.toolReminder("read_file(path*: string)")}`)
    // the thread keeps its instructions: they are not sent again
    expect(two.custom_prompt).toBeNull()

    // changed instructions are sent again, to the same thread
    await post({ model: "smart", tools, messages: [{ role: "system", content: "Now be terse." }, ...messages.slice(1), { role: "assistant", content: "ok" }, { role: "user", content: "more" }] }, { headers })
    const three = mock.state.turns.at(-1)
    expect(three).toMatchObject({ thread_id: one.thread_id, text: `more\n\n${_internal.toolbridge.TOOL_REMINDER}` })
    expect(three.custom_prompt).toStartWith("Now be terse.")
  })

  test("a continued thread with tools is given the whole tool description every six turns", async () => {
    const h = { headers: { "x-aws-quick-conversation": "s5" } }
    let messages = [system, { role: "user", content: "hello" }]
    const sent = []
    for (let i = 0; i < 7; i++) {
      const res = await (await post({ model: "smart", tools, messages }, h)).json()
      sent.push(mock.state.turns.at(-1))
      messages = [...messages, res.choices[0].message, { role: "user", content: `next ${i}` }]
    }
    expect(new Set(sent.map((t) => t.thread_id)).size).toBe(1)
    expect(sent.map((t) => String(t.custom_prompt ?? "").includes("<client_tool_protocol>"))).toEqual([true, false, false, false, false, false, true])
  })

  test("an answer to tool results that calls no tool has the description sent again next turn", async () => {
    const h = { headers: { "x-aws-quick-conversation": "s6" } }
    const first = await (await post({ model: "smart", tools, messages: [system, ask] }, h)).json()
    const call = first.choices[0].message.tool_calls[0]
    const messages = [system, ask, first.choices[0].message, { role: "tool", tool_call_id: call.id, content: "# Title" }]
    const second = await (await post({ model: "smart", tools, messages }, h)).json()
    expect(second.choices[0].message.tool_calls).toBeUndefined()
    expect(mock.state.turns.at(-1).custom_prompt).toBeNull()
    await post({ model: "smart", tools, messages: [...messages, second.choices[0].message, { role: "user", content: "more" }] }, h)
    const third = mock.state.turns.at(-1)
    expect(third).toMatchObject({ thread_id: mock.state.turns.at(-2).thread_id, text: `more\n\n${_internal.toolbridge.TOOL_REMINDER}` })
    expect(third.custom_prompt).toContain("<client_tool_protocol>")
  })

  test("an answer that writes of the call marker without a call has the description sent again next turn", async () => {
    const h = { headers: { "x-aws-quick-conversation": "s7" } }
    const hello = [system, { role: "user", content: "hello" }]
    await post({ model: "smart", tools, messages: hello }, h)
    mock.state.script = () => [
      { type: "text_delta", payload: { delta: "You say I can write <client_tool_call>, but I see no client tools." } },
      { type: "message_complete", payload: {} },
      { type: "turn_completed", payload: {} },
    ]
    let messages = [...hello, { role: "assistant", content: "hi" }, { role: "user", content: "read D:\\sop.md" }]
    let second
    try {
      second = await (await post({ model: "smart", tools, messages }, h)).json()
    } finally {
      mock.state.script = null
    }
    const two = mock.state.turns.at(-1)
    expect(two.custom_prompt).toBeNull()
    expect(two.text).toEndWith("My client tools (* marks a required argument): read_file(path*: string).]")
    messages = [...messages, second.choices[0].message, { role: "user", content: "try again" }]
    await post({ model: "smart", tools, messages }, h)
    const three = mock.state.turns.at(-1)
    expect(three.thread_id).toBe(two.thread_id)
    expect(three.custom_prompt).toContain("<client_tool_protocol>")
    expect(three.text).toBe(`try again\n\n${_internal.toolbridge.TOOL_REMINDER}`)
  })

  test("an answer that refuses as Amazon Quick without a call has the description sent again next turn", async () => {
    const h = { headers: { "x-aws-quick-conversation": "s8" } }
    const hello = [system, { role: "user", content: "hello" }]
    await post({ model: "smart", tools, messages: hello }, h)
    mock.state.script = () => [
      { type: "text_delta", payload: { delta: "我是 Amazon Quick，现在没有设备连着，读不到你的文件。" } },
      { type: "message_complete", payload: {} },
      { type: "turn_completed", payload: {} },
    ]
    let messages = [...hello, { role: "assistant", content: "hi" }, { role: "user", content: "读一下 D:\\sop.md" }]
    let second
    try {
      second = await (await post({ model: "smart", tools, messages }, h)).json()
    } finally {
      mock.state.script = null
    }
    const two = mock.state.turns.at(-1)
    expect(two.custom_prompt).toBeNull()
    messages = [...messages, second.choices[0].message, { role: "user", content: "再试一次" }]
    await post({ model: "smart", tools, messages }, h)
    const three = mock.state.turns.at(-1)
    expect(three.thread_id).toBe(two.thread_id)
    expect(three.custom_prompt).toContain("<client_tool_protocol>")
  })

  test("a request without tools in the middle does not take the thread of the turns with tools", async () => {
    const h = { headers: { "x-aws-quick-conversation": "s9" } }
    const hello = [system, { role: "user", content: "hello" }]
    const first = await (await post({ model: "smart", tools, messages: hello }, h)).json()
    const main = mock.state.turns.at(-1).thread_id
    const so_far = [...hello, first.choices[0].message]
    await post({ model: "smart", messages: [...so_far, { role: "user", content: "Is the task done? Answer yes or no." }] }, h)
    expect(mock.state.turns.at(-1).thread_id).not.toBe(main)
    await post({ model: "smart", tools, messages: [...so_far, { role: "user", content: "next" }] }, h)
    const last = mock.state.turns.at(-1)
    expect(last.thread_id).toBe(main)
    expect(last.text).toStartWith("next\n\n[Note from my agent")
  })

  test("another conversation, or an edited history, starts a new thread", async () => {
    const before = mock.state.turns.at(-1).thread_id
    await post({ model: "smart", messages: [system, ask, { role: "assistant", content: "x" }, { role: "user", content: "more" }] }, { headers: { "x-aws-quick-conversation": "s2" } })
    expect(mock.state.turns.at(-1).thread_id).not.toBe(before)
    await post({ model: "smart", messages: [system, { role: "user", content: "something else" }, { role: "assistant", content: "x" }, { role: "user", content: "more" }] }, { headers })
    const turn = mock.state.turns.at(-1)
    expect(turn.thread_id).not.toBe(before)
    expect(turn.text).toBe("User: something else\n\nAssistant: x\n\nUser: more")
  })

  test("a client's own session header keeps its conversations apart", async () => {
    const hi = { role: "user", content: "the same opening line" }
    const next = [hi, { role: "assistant", content: "x" }, { role: "user", content: "and then" }]
    await post({ model: "smart", messages: [hi] }, { headers: { "x-session-affinity": "ses_a" } })
    const a = mock.state.turns.at(-1).thread_id
    // the same words in another session are another thread, sent whole
    await post({ model: "smart", messages: next }, { headers: { "x-magpie-session": "ses_b" } })
    expect(mock.state.turns.at(-1).thread_id).not.toBe(a)
    expect(mock.state.turns.at(-1).text).toBe("User: the same opening line\n\nAssistant: x\n\nUser: and then")
    // in its own session it goes on in its thread
    await post({ model: "smart", messages: next }, { headers: { "x-session-affinity": "ses_a" } })
    expect(mock.state.turns.at(-1)).toMatchObject({ thread_id: a, text: "and then" })
  })

  test("what does not fit a 64 KB frame: schemas become signatures, a long conversation goes in parts", async () => {
    const tool = (i) => ({ type: "function", function: { name: `tool_${i}`, description: "d".repeat(900), parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } })
    const big = Array.from({ length: 80 }, (_, i) => tool(i))
    expect((await post({ model: "smart", tools: big, messages: [system, { role: "user", content: "hello" }] })).status).toBe(200)
    let turn = mock.state.turns.at(-1)
    expect(turn.custom_prompt).toContain("- tool_0(path*: string): " + "d".repeat(160) + "…\n")
    expect(turn.custom_prompt).not.toContain('"parameters"')
    expect(turn.text).toStartWith("hello\n\n")

    // more tools than one line each has room for: shorter lines, then the names alone
    expect((await post({ model: "smart", tools: Array.from({ length: 600 }, (_, i) => tool(i)), messages: [system, { role: "user", content: "hello" }] })).status).toBe(200)
    turn = mock.state.turns.at(-1)
    expect(turn.custom_prompt).toStartWith("You are a coding agent.")
    expect(turn.custom_prompt).toContain("- tool_599(path*: string): " + "d".repeat(60) + "…\n")
    expect((await post({ model: "smart", tools: Array.from({ length: 4000 }, (_, i) => tool(i)), messages: [system, { role: "user", content: "hello" }] })).status).toBe(200)
    turn = mock.state.turns.at(-1)
    expect(turn.custom_prompt).toContain("(names only")
    expect(turn.custom_prompt).toContain("tool_0, tool_1, tool_2")
    expect(turn.custom_prompt).toMatch(/, … and \d+ more\n/)
    expect(turn.custom_prompt).toContain("<client_tool_call>")

    // a system prompt longer than a message, in Chinese: shortened, the tools and the question kept
    const long = { role: "system", content: "你是一个编程助手。" + "规则：保持简洁。\n".repeat(20000) }
    expect((await post({ model: "smart", tools: big.slice(0, 20), messages: [long, { role: "user", content: "讲个笑话" }] })).status).toBe(200)
    turn = mock.state.turns.at(-1)
    expect(turn.custom_prompt).toStartWith("你是一个编程助手。")
    expect(turn.custom_prompt).toContain("shortened to fit")
    expect(turn.custom_prompt).toContain('"name": "tool_19"')
    expect(Buffer.byteLength(JSON.stringify(turn))).toBeGreaterThan(60_000)
    expect(turn.text).toStartWith("讲个笑话\n\n")
    expect(mock.state.refused).toEqual([])

    // refused although it was measured to fit: sent once more, smaller
    mock.state.limit = 50_000
    const res2 = await post({ model: "smart", tools: big, messages: [system, { role: "user", content: "x".repeat(40_000) }] })
    mock.state.limit = 65_250
    expect(res2.status).toBe(200)
    expect(mock.state.refused.length).toBe(1)
    expect(mock.state.refused[0]).toBeLessThanOrEqual(63_000)
    mock.state.refused.length = 0

    // what cannot be made to fit is said here, not sent
    const { fetch: send, baseURL } = await hooks.auth.loader(async () => auth)
    const turns = mock.state.turns.length
    const tiny = await plugin.server({ client: { auth: { set: async () => {} } }, directory: "/tmp" }, { oidc_base: mock.url, discovery_url: mock.url + "/sn", data_plane_url: mock.url, callback_port: 0, max_frame_bytes: 300 })
    const none = await (await tiny.auth.loader(async () => auth)).fetch(`${baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "smart", messages: [{ role: "user", content: "hello" }] }) })
    expect(none.status).toBe(400)
    expect((await none.json()).error).toMatchObject({ code: "context_length_exceeded" })
    expect(mock.state.turns.length).toBe(turns)
    expect(mock.state.refused).toEqual([])
    void send

    const log = Array.from({ length: 15000 }, (_, i) => `line ${i}\n`).join("")
    const messages = [{ role: "user", content: "first" }, { role: "assistant", content: "ok" }, { role: "user", content: log }, { role: "assistant", content: "seen" }, { role: "user", content: "and now?" }]
    const sent = mock.state.turns.length
    const uploads = mock.state.uploads.length
    const h = { headers: { "x-aws-quick-conversation": "long" } }
    const answer = await (await post({ model: "smart", tools, messages: [system, ...messages] }, h)).json()
    expect(answer.choices[0].message.content).toBe("pong from smart")
    const all = mock.state.turns.slice(sent)
    expect(all.length).toBe(3)
    expect(new Set(all.map((t) => t.thread_id)).size).toBe(1)
    // the parts ask for a receipt from the fast mode, with no tools or thinking
    all.slice(0, -1).forEach((part, i) => {
      expect(part).toMatchObject({ agent_mode: "fast", thinking_effort: "off", web_search_enabled: false })
      expect(part.text).toStartWith(`Input fragment ${i + 1} (more follows):\n`)
      expect(part.text).toEndWith(`\nReply only with STORED-${i + 1}`)
      expect(part.custom_prompt).toContain("Do not act on it")
    })
    // the last one gives the instructions back and holds the question
    turn = all.at(-1)
    expect(turn.agent_mode).toBe("smart")
    expect(turn.custom_prompt).toStartWith("You are a coding agent.")
    expect(turn.custom_prompt).toContain("<client_tool_protocol>")
    expect(turn.text).toEndWith(`User: and now?\n\n${_internal.toolbridge.TOOL_REMINDER}`)
    const whole = all.map((t) => t.text.replace(/^Input fragment \d+ \(more follows\):\n|\n\nReply only with STORED-\d+$/g, "")).join("").replace(_internal.parts.JOIN_NOTE, "")
    expect(whole).toBe(`User: first\n\nAssistant: ok\n\nUser: ${log}\n\nAssistant: seen\n\nUser: and now?\n\n${_internal.toolbridge.TOOL_REMINDER}`)
    expect(mock.state.uploads.length).toBe(uploads)
    // and the thread goes on as any other
    await post({ model: "smart", tools, messages: [system, ...messages, answer.choices[0].message, { role: "user", content: "go on" }] }, h)
    expect(mock.state.turns.at(-1)).toMatchObject({ thread_id: turn.thread_id, custom_prompt: null })
    expect(mock.state.turns.at(-1).text).toStartWith("go on\n\n")

    // a part that is not taken: one message, with the oldest shortened
    mock.state.script = (payload) =>
      /^Input fragment 2/.test(payload.text)
        ? [{ type: "error", code: "INTERNAL", message: "no" }]
        : [{ type: "text_delta", payload: { delta: "fine" } }, { type: "message_complete", payload: {} }, { type: "turn_completed", payload: {} }]
    const again = await (await post({ model: "smart", messages })).json()
    mock.state.script = null
    expect(again.choices[0].message.content).toBe("fine")
    turn = mock.state.turns.at(-1)
    expect(turn.thread_id).not.toBe(mock.state.turns.at(-2).thread_id)
    expect(turn.text).toStartWith("User: first\n\nAssistant: ok\n\nUser: line 0\n")
    expect(turn.text).toContain("shortened to fit")
    expect(turn.text).toEndWith("User: and now?")

    // as a file, when that is chosen
    const attaching = await plugin.server({ client: { auth: { set: async () => {} } }, directory: "/tmp" }, { oidc_base: mock.url, discovery_url: mock.url + "/sn", data_plane_url: mock.url, callback_port: 0, long_context: "attach" })
    const res = await (await attaching.auth.loader(async () => auth)).fetch(`${baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "smart", messages }) })
    expect(res.status).toBe(200)
    turn = mock.state.turns.at(-1)
    const upload = mock.state.uploads.at(-1)
    expect(upload).toMatchObject({ contentType: "text/plain", thread: turn.thread_id })
    expect(upload.text).toStartWith("User: first\n\nAssistant: ok\n\nUser: line 0\n")
    expect(turn.text).toContain(`attached file ${upload.name}`)
    expect(turn.text).toEndWith("User: and now?")
    expect(turn.attachments).toEqual([{ type: "file", name: upload.name, size: upload.size, mimeType: "text/plain", path: `/data/workspace/attached_files/${upload.name}`, attachmentId: upload.id, contentSha256: expect.any(String) }])
  })

  test("an inline image is sent as an attachment", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64")
    await post({ model: "smart", messages: [{ role: "user", content: [{ type: "text", text: "what is this? " }, { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] }] })
    const turn = mock.state.turns.at(-1)
    expect(turn.text).toBe("what is this? [image: attached file image_1.png]")
    expect(turn.attachments[0]).toMatchObject({ type: "image", name: "image_1.png", mimeType: "image/png", size: 8 })
  })
})

// Scripts for the stand-in: what Amazon Quick writes for each message.
const says = (...deltas) => [...deltas.map((delta) => ({ type: "text_delta", payload: { delta } })), { type: "turn_usage", payload: { input_tokens: 10, output_tokens: 5 } }, { type: "message_complete", payload: {} }, { type: "turn_completed", payload: {} }]
async function scripted(script, run) {
  mock.state.script = script
  try {
    return await run()
  } finally {
    mock.state.script = null
  }
}
const until = async (is) => {
  for (let i = 0; i < 200 && !is(); i++) await new Promise((r) => setTimeout(r, 10))
  expect(is()).toBeTruthy()
}

describe("a tool call that did not come as asked", () => {
  const file = { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] }
  const tools = [
    { type: "function", function: { name: "Save", description: "Saves a file", parameters: file } },
    { type: "function", function: { name: "Look", description: "Reads a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
  ]
  const ask = { role: "user", content: "write a page" }
  const good = '<client_tool_call>{"name":"Save","arguments":{"file_path":"a.html","content":"<p>\\"hi\\"</p>"}}</client_tool_call>'
  const bad = '<client_tool_call>{"name":"Save","arguments":{"file_path":"a.html","content":"<p>"hi</p>"}}</client_tool_call>'

  test("one that cannot be read is asked for again on the same thread, unseen by the client", async () => {
    for (const stream of [false, true]) {
      const from = mock.state.turns.length
      const replies = [says("Writing it.\n", bad.slice(0, 30), bad.slice(30)), says("Sorry, here it is:\n", good)]
      const res = await scripted(
        () => replies.shift(),
        // read to its end while the script is there
        async () => new Response(await (await post({ model: "smart", tools, stream, stream_options: { include_usage: true }, messages: [ask] }, { headers: { "x-aws-quick-conversation": `bad-${stream}` } })).text()),
      )
      let message, usage, finish
      if (stream) {
        const chunks = await sse(res)
        const deltas = chunks.map((c) => c.choices[0]?.delta ?? {})
        message = { content: deltas.map((d) => d.content ?? "").join(""), tool_calls: deltas.flatMap((d) => d.tool_calls ?? []) }
        usage = chunks.at(-1).usage
        finish = chunks.map((c) => c.choices[0]?.finish_reason).find(Boolean)
      } else {
        const body = await res.json()
        ;({ message, finish_reason: finish } = body.choices[0])
        usage = body.usage
      }
      expect(message.content.trim()).toBe("Writing it.")
      expect(message.tool_calls.map((c) => JSON.parse(c.function.arguments))).toEqual([{ file_path: "a.html", content: '<p>"hi"</p>' }])
      expect(finish).toBe("tool_calls")
      expect(usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 10 })
      const [first, second] = mock.state.turns.slice(from)
      expect(mock.state.turns.length).toBe(from + 2)
      expect(second.thread_id).toBe(first.thread_id)
      expect(second.text).toStartWith("[Note from my agent: I could not read the tool call in your last reply: its JSON is not valid")
      expect(second.custom_prompt).toBeNull()
    }
  })

  test("a second time it is said in words, and what the model answers instead is passed on", async () => {
    const twice = await (await scripted(() => says(bad), () => post({ model: "smart", tools, messages: [ask] }))).json()
    expect(twice.choices[0].finish_reason).toBe("stop")
    expect(twice.choices[0].message.content).toStartWith("[A tool call in this reply could not be read (its JSON is not valid")
    expect(twice.choices[0].message.content).not.toContain("<client_tool_call>")
    const replies = [says('On it. <client_tool_call>{"name":"Delete","arguments":{}}</client_tool_call>'), says("There is no way to delete it.")]
    const words = await (await scripted(() => replies.shift(), () => post({ model: "smart", tools, messages: [ask] }))).json()
    expect(words.choices[0].message.content).toBe("On it. \n\nThere is no way to delete it.")
    expect(mock.state.turns.at(-1).text).toContain('there is no tool named "Delete"')
  })

  test("calls made through Amazon Quick's own channel are the client's: the turn is ended there", async () => {
    const h = { headers: { "x-aws-quick-conversation": "native" } }
    const start = (id, name) => ({ type: "tool_start", payload: { tool_id: id, tool_name: name } })
    const args = (id, name, value) => ({ type: "tool_arguments", payload: { tool_id: id, tool_name: name, arguments: value } })
    const stops = mock.state.stops.length
    const body = await (
      await scripted(
        () => [
          { type: "text_delta", payload: { delta: "Reading both." } },
          start("q1", "web_search"),
          args("q1", "web_search", { query: "x" }),
          start("n1", "Look"),
          start("n2", "look"),
          args("n1", "Look", { file_path: "/a" }),
          { type: "tool_result", payload: { tool_id: "n1", tool_name: "Look", error: "Unknown tool: Look" } },
          args("n2", "look", { file_path: "/b" }),
          { type: "tool_result", payload: { tool_id: "n2", tool_name: "look", error: "Unknown tool: look" } },
          { type: "turn_usage", payload: { input_tokens: 10, output_tokens: 5 } },
          { wait: 1500 },
          ...says("I will write it all as text instead."),
        ],
        () => post({ model: "smart", tools, messages: [ask] }, h),
      )
    ).json()
    const { message, finish_reason } = body.choices[0]
    expect(finish_reason).toBe("tool_calls")
    expect(message.content).toBe("Reading both.")
    expect(message.reasoning_content).toBe("[Quick: web_search]\n")
    expect(message.tool_calls.map((c) => [c.function.name, c.function.arguments])).toEqual([
      ["Look", '{"file_path":"/a"}'],
      ["Look", '{"file_path":"/b"}'],
    ])
    const thread = mock.state.turns.at(-1).thread_id
    await until(() => mock.state.stops.length > stops)
    expect(mock.state.stops.at(-1)).toBe(thread)

    const results = message.tool_calls.map((c) => ({ role: "tool", tool_call_id: c.id, content: "text of it" }))
    await post({ model: "smart", tools, messages: [ask, message, ...results] }, h)
    const next = mock.state.turns.at(-1)
    expect(next.thread_id).toBe(thread)
    expect(next.text).toStartWith('[Note from my agent: your last reply called Look({"file_path":"/a"}); Look({"file_path":"/b"}) through your own tool channel.')
    expect(next.text).toContain("Tool result (call_id=")
    // it is said once
    await post({ model: "smart", tools, messages: [ask, message, ...results, { role: "assistant", content: "ok" }, { role: "user", content: "thanks" }] }, h)
    expect(mock.state.turns.at(-1).text).toStartWith("thanks")
  })
})

describe("a conversation that is disturbed", () => {
  const h = (id) => ({ headers: { "x-aws-quick-conversation": id } })
  const hello = { role: "user", content: "hello" }
  const hi = { role: "assistant", content: "hi" }

  test("a cancelled turn does not cost the thread", async () => {
    await post({ model: "smart", messages: [hello] }, h("cut"))
    const thread = mock.state.turns.at(-1).thread_id
    const abort = new AbortController()
    const sent = mock.state.turns.length
    await scripted(
      () => [{ type: "text_delta", payload: { delta: "Well" } }, { wait: 3000 }, ...says(" now")],
      async () => {
        const res = await post({ model: "smart", stream: true, messages: [hello, hi, { role: "user", content: "tell me" }] }, { ...h("cut"), signal: abort.signal })
        await until(() => mock.state.turns.length > sent)
        await res.body.getReader().read()
        abort.abort()
      },
    )
    await new Promise((r) => setTimeout(r, 50))
    await post({ model: "smart", messages: [hello, hi, { role: "user", content: "tell me" }, { role: "assistant", content: "Well" }, { role: "user", content: "shorter" }] }, h("cut"))
    const turn = mock.state.turns.at(-1)
    expect(turn.thread_id).toBe(thread)
    expect(turn.text).toBe("[Note from my agent: since your last reply here, the conversation went on as follows.]\n\nUser: tell me\n\nAssistant: Well\n\nUser: shorter")
  })

  test("after a message the content check refuses, the conversation goes on without it", async () => {
    await post({ model: "smart", messages: [hello] }, h("guard"))
    const thread = mock.state.turns.at(-1).thread_id
    const bad = { role: "user", content: "something it takes badly" }
    const check = (payload) => (payload.text.includes("takes badly") ? [{ type: "guardrail_blocked", payload: { message: "not allowed" } }] : says("fine"))
    const res = await scripted(check, () => post({ model: "smart", messages: [hello, hi, bad] }, h("guard")))
    expect(res.status).toBe(400)
    const { error } = await res.json()
    expect(error.code).toBe("content_filter")
    expect(error.message).toContain("The conversation is kept")
    const next = await scripted(check, () => post({ model: "smart", messages: [hello, hi, bad, { role: "user", content: "never mind, hello again" }] }, h("guard")))
    expect((await next.json()).choices[0].message.content).toBe("fine")
    expect(mock.state.turns.at(-1)).toMatchObject({
      thread_id: thread,
      text: "User: [An earlier message of mine was left out: Amazon Quick's content check refused it.]\n\nUser: never mind, hello again",
    })
  })

  test("which thread a conversation has is kept in a file, without what was said", async () => {
    await post({ model: "smart", messages: [{ role: "user", content: "a very private question" }] }, h("kept-conversation"))
    const { thread_id } = mock.state.turns.at(-1)
    await new Promise((r) => setTimeout(r, 1000))
    const text = readFileSync(join(dir, "threads-plugin.json"), "utf8")
    expect(JSON.parse(text).threads.some((t) => t.id === thread_id)).toBe(true)
    for (const word of ["private", "kept-conversation", "ada@example.com"]) expect(text).not.toContain(word)
  })
})

describe("Amazon Quick's own web search", () => {
  const search = async (body, options) => {
    if (!options) await post({ model: "smart", messages: [{ role: "user", content: "news?" }], ...body })
    else {
      const other = await plugin.server({ client: { auth: { set: async () => {} } }, directory: "/tmp" }, { oidc_base: mock.url, discovery_url: mock.url + "/sn", data_plane_url: mock.url, callback_port: 0, ...options })
      const { fetch: send, baseURL } = await other.auth.loader(async () => auth)
      await send(`${baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "smart", messages: [{ role: "user", content: "news?" }], ...body }) })
    }
    return mock.state.turns.at(-1).web_search_enabled
  }
  const tool = (name) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } })

  test("is on where the client has none, and as the option says otherwise", async () => {
    expect(await search({})).toBe(true)
    expect(await search({ tools: [tool("Read")] })).toBe(true)
    expect(await search({ tools: [tool("Read"), tool("WebSearch")] })).toBe(false)
    expect(await search({ tools: [tool("mcp__tavily__search")] })).toBe(false)
    expect(await search({ tools: [tool("WebSearch")], web_search_options: {} })).toBe(true)
    expect(await search({ web_search_enabled: false })).toBe(false)
    expect(await search({}, { web_search: false })).toBe(false)
    expect(await search({ tools: [tool("WebSearch")] }, { web_search: true })).toBe(true)
  })

  test("the cards of its sources do not reach the client", async () => {
    const body = await (await scripted(() => says("It is 42.", "\n<sour", "ces>[a](mem://1)</sources>"), () => post({ model: "smart", messages: [{ role: "user", content: "x" }] }))).json()
    expect(body.choices[0].message.content.trim()).toBe("It is 42.")
  })
})

describe("Claude Code's permission check", () => {
  const rules = (n) => "You are a security monitor for autonomous AI coding agents.\n" + Array.from({ length: n }, (_, i) => `Rule ${i}: consider "case ${i}" with care.\n`).join("") + "Answer <block>yes</block> or <block>no</block>."
  const ask = (policy, action, id = "auto") => post({ model: "smart", messages: [{ role: "system", content: policy }, { role: "user", content: `<transcript>\n${action}\n</transcript>` }] }, { headers: { "x-aws-quick-conversation": id } })

  test("a policy that fits goes with the transcript, as it is", async () => {
    const policy = rules(5)
    const body = await (await scripted(() => says("<block>no</block>"), () => ask(policy, "Bash: ls"))).json()
    expect(body.choices[0].message.content).toBe("<block>no</block>")
    const turn = mock.state.turns.at(-1)
    expect(turn.text).toBe("<transcript>\nBash: ls\n</transcript>")
    expect(turn.custom_prompt).toEndWith(policy)
    expect(turn.custom_prompt).not.toContain(_internal.messages.PLAIN_TEXT_NOTE)
    expect(turn.web_search_enabled).toBe(false)
  })

  test("a longer one is given whole, ahead, and its thread serves the conversation's next checks", async () => {
    const policy = rules(4000)
    expect(policy.length).toBeGreaterThan(140_000)
    const check = (payload) => (payload.text.startsWith("<<<SECURITY POLICY") ? says("stored") : says("<block>yes</block>"))
    const from = mock.state.turns.length
    expect((await (await scripted(check, () => ask(policy, "Bash: rm -rf /"))).json()).choices[0].message.content).toBe("<block>yes</block>")
    const turns = mock.state.turns.slice(from)
    expect(turns.slice(0, -1).map((t) => t.text.slice(t.text.indexOf(">>>\n\n") + 5)).join("")).toBe(policy)
    expect(new Set(turns.map((t) => t.thread_id)).size).toBe(1)
    expect(turns.at(-1)).toMatchObject({ agent_mode: "smart", text: "<transcript>\nBash: rm -rf /\n</transcript>" })
    // the next check: one message. Another conversation: a thread of its own
    await scripted(check, () => ask(policy, "Bash: ls"))
    expect(mock.state.turns.length).toBe(from + turns.length + 1)
    expect(mock.state.turns.at(-1).thread_id).toBe(turns[0].thread_id)
    // a transcript longer than a message is not shortened either
    const long = Array.from({ length: 9000 }, (_, i) => `step ${i}`).join("\n")
    await scripted(check, () => ask(policy, long))
    const last = mock.state.turns.slice(from + turns.length + 1)
    expect(last.length).toBe(2)
    expect(last[0].text).toContain("<transcript>\nstep 0\n")
    expect(last[1].text).toEndWith("step 8999\n</transcript>")
    await scripted(check, () => ask(policy, "Bash: ls", "another"))
    expect(mock.state.turns.at(-1).thread_id).not.toBe(turns[0].thread_id)
  })

  test("half a reply, or one that ran a tool, is no answer", async () => {
    for (const events of [
      [{ type: "text_delta", payload: { delta: "<block>no" } }, { type: "error", code: "INTERNAL", message: "gone" }],
      [{ type: "tool_start", payload: { tool_id: "1", tool_name: "file_read" } }, ...says("<block>no</block>")],
    ]) {
      const res = await scripted(() => events, () => ask(rules(5), "Bash: ls"))
      expect(res.status).toBe(502)
    }
  })
})

describe("the account", () => {
  test("usage for magpie quota", async () => {
    expect(await hooks.auth.usage(async () => auth)).toEqual({
      plan: "Free Trial",
      user: "ada@example.com",
      until: "2026-12-19T13:53:55.000Z",
      windows: [
        { name: "Monthly", amount: 17, limit: 600, unit: "credits", display: "17 / 600 credits", resetsAt: "2026-12-01T00:00:00.000Z" },
        { name: "Session", amount: 3, limit: 100, unit: "credits", display: "3 / 100 credits" },
      ],
      signIn: "kept",
    })
    // a refusal is reported, and never marks the account
    expect(await hooks.auth.usage(async () => ({ ...auth, access: "wrong" }))).toMatchObject({ error: expect.stringContaining("401"), signIn: "kept" })
  })

  test("the model list follows the account's settings", async () => {
    const config = {}
    await hooks.config(config)
    const listed = config.provider["aws-quick"].models
    expect(Object.keys(await hooks.provider.models({ models: listed }, { auth }))).toEqual(["smart", "fast", "balanced", "auto"])
    const { accountModels } = _internal
    expect(Object.keys(accountModels(listed, { advanced_mode_enabled: true, model_slots: { fast: { enabled: false } } }))).toEqual(["smart", "balanced", "auto", "advanced"])
    expect(await hooks.provider.models({ models: listed }, { auth: { ...auth, accountId: "someone-else", access: "wrong" } })).toBe(listed)
  })

  test("magpie's conversation id travels in a header", async () => {
    const output = { headers: {} }
    await hooks["chat.headers"]({ model: { providerID: "aws-quick" }, sessionID: "ses_1" }, output)
    await hooks["chat.headers"]({ model: { providerID: "openai" }, sessionID: "ses_2" }, output)
    expect(output.headers).toEqual({ "x-aws-quick-conversation": "ses_1" })
  })
})

describe("renewal", () => {
  test("magpie's refresh hook returns the renewed fields", async () => {
    const next = await hooks.auth.refresh(auth)
    expect(next).toMatchObject({ access: "access-1", refresh: "refresh-1", accountId: "ada@example.com", clientId: "mock-client", deviceId: auth.deviceId })
    expect(next.expires).toBeGreaterThan(Date.now())
  })

  test("an account from before there were device ids sends none, and gets one with its renewal", async () => {
    const { deviceId: _id, ...old } = auth
    const { fetch: send, baseURL } = await hooks.auth.loader(async () => old)
    await send(`${baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "smart", messages: [{ role: "user", content: "ping" }] }) })
    expect(mock.state.dials.at(-1)).toBe("")
    expect(mock.state.connects.at(-1).outpostId).toBe("")
    const next = await hooks.auth.refresh(old)
    expect(_internal.oauth.isDeviceId(next.deviceId)).toBe(true)
    expect(next.deviceId).not.toBe(auth.deviceId)
    expect((await hooks.auth.refresh({ ...old, ...next })).deviceId).toBe(next.deviceId)
  })

  test("a refused refresh token asks for a new sign-in", async () => {
    await expect(hooks.auth.refresh({ ...auth, refresh: "revoked" })).rejects.toMatchObject({ signIn: "expired" })
    await expect(hooks.auth.refresh({ ...auth, refresh: "none" })).rejects.toMatchObject({ signIn: "expired" })
    // a sign-in that has come to its end; a proxy's 403 says nothing about it
    await expect(hooks.auth.refresh({ ...auth, refresh: "ended" })).rejects.toMatchObject({ signIn: "expired", message: expect.stringContaining("about 30 days") })
    const blocked = await hooks.auth.refresh({ ...auth, refresh: "blocked" }).catch((e) => e)
    expect(blocked.message).toContain("HTTP 403")
    expect(blocked.signIn).toBeUndefined()
  })

  test("without the hook (OpenCode), an expired token is renewed once and saved", async () => {
    const before = mock.state.refreshes
    const old = { ...auth, expires: Date.now() - 1000 }
    const { fetch: send, baseURL } = await hooks.auth.loader(async () => old)
    const ask = () => send(`${baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "smart", messages: [{ role: "user", content: "ping" }] }) })
    const [a, b] = await Promise.all([ask(), ask()])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(mock.state.refreshes).toBe(before + 1)
    expect(saved.at(-1)).toMatchObject({ type: "oauth", access: `access-${before + 1}`, accountId: "ada@example.com" })
  })

  test("Amazon Quick refusing the token marks the account", async () => {
    mock.state.rejectToken = auth.idToken
    const res = await post({ model: "smart", stream: true, messages: [{ role: "user", content: "ping" }] })
    expect(res.status).toBe(401)
    expect(res.headers.get("x-magpie-sign-in")).toBe("expired")
    mock.state.rejectToken = ""
  })
})
