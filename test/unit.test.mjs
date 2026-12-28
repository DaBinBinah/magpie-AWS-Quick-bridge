import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal } from "../index.mjs"
import * as files from "../plugin/files.mjs"

const { wire, messages, toolbridge, oauth, prepare, mapModel, thinkingEffort, usageBody, settings, durationMs } = _internal

describe("wire", () => {
  test("crc32 matches the IEEE check value", () => {
    expect(wire.crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926)
  })

  test("event-stream round trip, several messages in one buffer", () => {
    const a = wire.eventStreamEncode({ ":message-type": "event", ":event-type": "x" }, "hello")
    const b = wire.eventStreamEncode({}, new Uint8Array([1, 2, 3]))
    const joined = new Uint8Array(a.length + b.length + 5)
    joined.set(a)
    joined.set(b, a.length)
    const { messages: got, consumed } = wire.eventStreamDecodeAll(joined)
    expect(consumed).toBe(a.length + b.length)
    expect(got[0].headers).toEqual({ ":message-type": "event", ":event-type": "x" })
    expect(new TextDecoder().decode(got[0].payload)).toBe("hello")
    expect([...got[1].payload]).toEqual([1, 2, 3])
  })

  test("CBOR round trip", () => {
    const value = { a: 1, b: -7, c: "héllo", d: [true, false, null, 300, 70000, 5000000000], e: { f: new Uint8Array([9, 8]) } }
    expect(wire.cborDecode(wire.cborEncode(value))).toEqual(value)
    expect(wire.cborDecode(Uint8Array.from([0xfb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0]))).toBe(1.5)
  })

  test("AIDP inbound and outbound", () => {
    const out = JSON.parse(new TextDecoder().decode(wire.aidpEncode('{"type":"ping"}')))
    expect(out.eventType).toBe("rawInputEvent")
    expect(Buffer.from(out.payload.payload, "base64").toString()).toBe('{"type":"ping"}')
    const inbound = wire.eventStreamEncode({ ":message-type": "event" }, JSON.stringify({ payload: Buffer.from('{"type":"text_delta"}').toString("base64") }))
    expect(wire.aidpDecode(inbound)).toEqual(['{"type":"text_delta"}'])
    expect(wire.aidpDecode(new TextEncoder().encode('{"type":"plain"}'))).toEqual(['{"type":"plain"}'])
    const failure = wire.eventStreamEncode({ ":message-type": "exception", ":exception-type": "ThrottlingException" }, "{}")
    expect(() => wire.aidpDecode(failure)).toThrow("upstream error [ThrottlingException]")
  })

  test("Gateway round trip", () => {
    expect(wire.gatewayDecode(wire.gatewayEncode('{"type":"session_connect"}'))).toEqual(['{"type":"session_connect"}'])
  })
})

describe("messages", () => {
  test("a lone user prompt passes through unchanged", () => {
    expect(messages.formatPrompt([{ role: "system", content: "be brief" }, { role: "user", content: "  hi\n" }])).toBe("  hi\n")
  })

  test("a tool loop is rendered with ids and names", () => {
    const prompt = messages.formatPrompt([
      { role: "user", content: [{ type: "text", text: "weather?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: { city: "Paris" } } }] },
      { role: "tool", tool_call_id: "c1", content: "" },
    ])
    expect(prompt).toBe(
      ['User: weather?[image]', 'Assistant tool call (id=c1, name=get_weather): {"city":"Paris"}', "Tool result (call_id=c1, name=get_weather): (empty)"].join("\n\n"),
    )
  })

  test("empty transcripts are refused", () => {
    expect(() => messages.formatPrompt([])).toThrow("messages must not be empty")
    expect(() => messages.formatPrompt([{ role: "system", content: "x" }])).toThrow("no text or tool calls")
  })

  test("system prompt keeps caller instructions first and always carries the override", () => {
    const sys = messages.systemPrompt([{ role: "system", content: "A" }, { role: "user", content: "u" }, { role: "developer", content: "B" }])
    expect(sys.startsWith("A\n\nB\n\nNote from the user:")).toBe(true)
    expect(messages.systemPrompt([{ role: "user", content: "u" }])).toBe(messages.UPSTREAM_PROMPT_OVERRIDE)
    // Amazon Quick's app markup is asked to stay out, code and files are not meant
    for (const said of ["decision or option cards", "artifacts", "sources block", "[@a1b2c3]", "plain text with a short numbered list", "not about code or file contents"])
      expect(messages.PLAIN_TEXT_NOTE).toContain(said)
    expect(messages.UPSTREAM_PROMPT_OVERRIDE).toEndWith(messages.PLAIN_TEXT_NOTE)
  })

  test("titles are cut at 60 characters", () => {
    expect(messages.titleFor("")).toBe("New Conversation")
    expect(messages.titleFor("好".repeat(70))).toBe("好".repeat(60) + "…")
  })
})

describe("tool bridge", () => {
  test("the note of a continued thread names the tools, their arguments where they fit", () => {
    const fn = (name, props = {}, required = []) => ({ type: "function", function: { name, description: "x".repeat(500), parameters: { type: "object", properties: props, required } } })
    const few = [fn("exec_command", { cmd: { type: "string" }, workdir: { type: "string" } }, ["cmd"]), fn("apply_patch", { input: { type: "string" } }, ["input"])]
    expect(toolbridge.toolIndex(few)).toBe("exec_command(cmd*: string, workdir: string); apply_patch(input*: string)")
    expect(toolbridge.toolReminder(toolbridge.toolIndex(few))).toBe(
      toolbridge.TOOL_REMINDER.slice(0, -1) + " My client tools (* marks a required argument): exec_command(cmd*: string, workdir: string); apply_patch(input*: string).]",
    )
    expect(toolbridge.toolReminder("")).toBe(toolbridge.TOOL_REMINDER)
    const props = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`argument_${i}`, { type: "string" }]))
    const many = Array.from({ length: 600 }, (_, i) => fn(`tool_${i}`, props))
    const index = toolbridge.toolIndex(many)
    expect(index).toStartWith("tool_0, tool_1, ")
    expect(index).toMatch(/… and \d+ more$/)
    expect(index.length).toBeLessThan(4100)
  })

  const allowed = new Set(["get_weather"])

  test("markers become tool calls, a call to an unknown tool is reported", () => {
    const { text, replies } = toolbridge.parseClientToolCalls('ok <client_tool_call>{"name":"get_weather","arguments":{"city":"Paris"}}</client_tool_call>', allowed)
    expect(text).toBe("ok")
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ name: "get_weather", arguments: '{"city":"Paris"}' })
    const unknown = 'So: <client_tool_call>{"name":"rm","arguments":{}}</client_tool_call>'
    expect(toolbridge.parseClientToolCalls(unknown, allowed)).toEqual({ text: "So:", replies: [], broken: ['there is no tool named "rm"'] })
  })

  test("a call's arguments are checked for required keys and top-level types only", () => {
    const schema = { type: "object", properties: { path: { type: "string" }, limit: { type: ["integer", "null"] }, tags: { type: "array" }, any: {} }, required: ["path"] }
    const check = (args) => toolbridge.argumentProblems({ name: "read", arguments: args }, schema)
    expect(check('{"path":"a","limit":3,"tags":[],"any":1,"extra":true}')).toEqual([])
    expect(check('{"path":"a","limit":null}')).toEqual([])
    expect(check('{"limit":"3"}')).toEqual(['the required argument "path" is missing', '"limit" should be integer or null, not string'])
    expect(check('{"path":["a"],"tags":"x"}')).toEqual(['"path" should be string, not array', '"tags" should be array, not string'])
    expect(check("[1]")).toEqual(["the arguments are not a JSON object"])
    expect(check("{oops")).toEqual(["the arguments are not valid JSON"])
    // what is not a plain type, and a tool without a schema, pass
    expect(toolbridge.argumentProblems({ arguments: '{"x":1}' }, { properties: { x: { anyOf: [{ type: "string" }] } } })).toEqual([])
    expect(toolbridge.argumentProblems({ arguments: "{}" }, undefined)).toEqual([])
  })

  test("a call whose closing marker was cut off, and raw newlines in its strings", () => {
    const cut = toolbridge.parseClientToolCalls('Writing it. <client_tool_call>{"name":"get_weather","arguments":{"city":"Pa\nris"}}</client_to', allowed)
    expect(cut.text).toBe("Writing it.")
    expect(cut.replies[0]).toMatchObject({ name: "get_weather", arguments: '{"city":"Pa\\nris"}' })
    expect(toolbridge.parseClientToolCalls('<client_tool_call>{"name":"get_weather","arguments":{"city":"P"}}', allowed).replies).toHaveLength(1)
    // a brace inside a string does not end the call
    expect(JSON.parse(toolbridge.parseClientToolCalls('<client_tool_call>{"name":"get_weather","arguments":{"city":"}"}}', allowed).replies[0].arguments)).toEqual({ city: "}" })
    // cut inside the JSON: nothing to call, and the user is not shown it
    const half = 'ok <client_tool_call>{"name":"get_weather","arguments":{"city":"Pa'
    expect(toolbridge.parseClientToolCalls(half, allowed)).toEqual({ text: "ok", replies: [], broken: ["it was cut off before its end"] })
    // a marker's payload is one JSON value and nothing more
    const extra = '<client_tool_call>{"name":"get_weather"} trailing</client_tool_call>'
    expect(toolbridge.parseClientToolCalls(extra, allowed).replies).toEqual([])
    // the streamed path takes it too
    const shown = []
    const stream = new toolbridge.BridgeStream(allowed, (t) => shown.push(t))
    stream.push("Here. <client_tool_call>")
    stream.push('{"name":"get_weather","arguments":{}}')
    expect(stream.finish()).toHaveLength(1)
    expect(shown.join("")).toBe("Here. ")
  })

  test("bare and fenced JSON are accepted", () => {
    expect(toolbridge.parseClientToolCalls('{"name":"get_weather","arguments":{}}', allowed).replies).toHaveLength(1)
    expect(toolbridge.parseClientToolCalls('```json\n{"tool_calls":[{"name":"get_weather"}]}\n```', allowed).replies[0].arguments).toBe("{}")
  })

  test("the prompt states the tool choice", () => {
    const tools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }]
    expect(toolbridge.buildToolBridgePrompt(tools, [], "none", "", true)).toBe("")
    const prompt = toolbridge.buildToolBridgePrompt(tools, [], "function", "get_weather", false)
    expect(prompt).toContain('You must call the tool "get_weather".')
    expect(prompt).toContain("Call at most one tool per turn.")
  })

  // every way of cutting the reply into two deltas gives the same result
  function streamed(reply) {
    const results = []
    for (let cut = 0; cut <= reply.length; cut++) {
      let text = ""
      const s = new toolbridge.BridgeStream(allowed, (t) => (text += t))
      s.push(reply.slice(0, cut))
      s.push(reply.slice(cut))
      const replies = s.finish()
      results.push({ text, calls: replies.map((r) => `${r.name}${r.arguments}`) })
    }
    return results
  }

  test("text before a marker streams, the marker does not", () => {
    for (const r of streamed('Checking. <client_tool_call>{"name":"get_weather","arguments":{"city":"Paris"}}</client_tool_call>'))
      expect(r).toEqual({ text: "Checking. ", calls: ['get_weather{"city":"Paris"}'] })
  })

  test("a reply that is only a marker sends no text", () => {
    for (const r of streamed('\n<client_tool_call>{"name":"get_weather","arguments":{}}</client_tool_call>\n')) expect(r).toEqual({ text: "", calls: ["get_weather{}"] })
  })

  test("plain text, the marker spoken of and JSON that is no call all arrive whole", () => {
    for (const reply of [
      "a < b and <client_tool nothing",
      "You can write <client_tool_call>, but I see no tools.",
      "It opens with <client_tool_call>",
      'As in <client_tool_call>{"name":"TOOL_NAME","arguments":{...}}</client_tool_call>, say.',
      'Example:\n```\n<client_tool_call>{"name":"rm","arguments":{}}</client_tool_call>\n```\nThat is all.',
      'In code:\n```\nconst t = 1\n<client_tool_call>{"name":"rm","arguments":{}}</client_tool_call>\n```\nThat is all.',
      'Such as `<client_tool_call>{"name":"get_weather","arguments":{}}</client_tool_call>` in backquotes.',
      '{"not":"a tool"}',
      '```json\n{"name":"my-app","version":"1.0.0"}\n```\nis the package.json.',
      '{"name":"get_weather","arguments":{"city":"Paris"}}\nis what such a call looks like.',
      "[1] a source",
      "`code` first",
    ])
      for (const r of streamed(reply)) expect(r).toEqual({ text: reply, calls: [] })
  })

  test("bare JSON is held back and becomes a call", () => {
    for (const r of streamed('{"name":"get_weather","arguments":{"city":"Rome"}}')) expect(r).toEqual({ text: "", calls: ['get_weather{"city":"Rome"}'] })
  })

  test("a tool named web_search is offered under another name, and a call to either name is the client's", () => {
    const fn = (name) => ({ type: "function", function: { name, parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } })
    const tools = [fn("WebSearch"), fn("Read")]
    const prompt = toolbridge.buildToolBridgePrompt(tools, [], "function", "WebSearch", true)
    expect(prompt).toContain('"name": "client_WebSearch"')
    expect(prompt).not.toContain('"name": "WebSearch"')
    expect(prompt).toContain('You must call the tool "client_WebSearch".')
    expect(toolbridge.toolIndex(tools)).toBe("client_WebSearch(query*: string); Read(query*: string)")
    const names = new Set(["WebSearch", "Read"])
    const call = (name) => toolbridge.parseClientToolCalls(`<client_tool_call>{"name":"${name}","arguments":{"query":"x"}}</client_tool_call>`, names).replies[0]?.name
    expect(call("client_WebSearch")).toBe("WebSearch")
    expect(call("WebSearch")).toBe("WebSearch")
    expect(call("client_Read")).toBeUndefined()
    // a client tool already called client_web_search keeps both names
    expect(toolbridge.toolIndex([fn("web_search"), fn("client_web_search")])).toBe("web_search(query*: string); client_web_search(query*: string)")
  })

  test("a tool named Write is offered as client_Write, and the description says Quick's own writes stay remote", () => {
    const fn = (name) => ({ type: "function", function: { name, parameters: { type: "object", properties: { file_path: { type: "string" } } } } })
    const prompt = toolbridge.buildToolBridgePrompt([fn("Write"), fn("Read")], [], "auto", "", true)
    expect(prompt).toContain('"name": "client_Write"')
    expect(prompt).toContain("do not put it in your workspace or a session tab instead")
    expect(toolbridge.toolIndex([fn("write"), fn("read")])).toBe("client_write(file_path: string); read(file_path: string)")
    const call = (name, names) => toolbridge.parseClientToolCalls(`<client_tool_call>{"name":"${name}","arguments":{"file_path":"/a"}}</client_tool_call>`, new Set(names)).replies[0]?.name
    expect(call("client_Write", ["Write", "Read"])).toBe("Write")
    expect(call("Write", ["Write", "Read"])).toBe("Write")
    expect(call("client_write", ["write"])).toBe("write")
  })

  test("a call written as <tool_call> becomes a tool call, streamed or not", () => {
    const names = new Set(["Read", "Bash"])
    const one = toolbridge.parseClientToolCalls('Let me look.\n<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>', names)
    expect(one).toMatchObject({ text: "Let me look.", replies: [{ name: "Read", arguments: '{"file_path":"/a"}' }] })
    const two = toolbridge.parseClientToolCalls('<tool_call>\n{"name": "Bash", "arguments": {"command": "ls"}}\n</tool_call>\n<tool_call>{"name":"read","arguments":{"file_path":"/b"}}', names)
    expect(two.replies.map((r) => r.name)).toEqual(["Bash", "Read"])
    expect(two.text).toBe("")
    const unknown = '<tool_call>{"name":"rm","arguments":{}}</tool_call>'
    expect(toolbridge.parseClientToolCalls(unknown, names)).toEqual({ text: "", replies: [], broken: ['there is no tool named "rm"'] })
    const reply = 'Sure.\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'
    for (let cut = 0; cut <= reply.length; cut++) {
      let text = ""
      const s = new toolbridge.BridgeStream(names, (t) => (text += t))
      s.push(reply.slice(0, cut))
      s.push(reply.slice(cut))
      const calls = s.finish()
      expect({ text: text.trim(), calls: calls.map((c) => c.name) }).toEqual({ text: "Sure.", calls: ["Bash"] })
    }
  })

  test("backtick-quoted tool markers in prose stay literal text, streamed or not", () => {
    const names = new Set(["Read", "Bash"])
    const prose = "Use `<tool_call>` or `<client_tool_call>` to invoke a tool, then read {\"ok\": true}."
    expect(toolbridge.parseClientToolCalls(prose, names)).toEqual({ text: prose, replies: [] })
    for (let cut = 0; cut <= prose.length; cut++) {
      let text = ""
      const s = new toolbridge.BridgeStream(names, (t) => (text += t))
      s.push(prose.slice(0, cut))
      s.push(prose.slice(cut))
      expect({ text, calls: s.finish() }).toEqual({ text: prose, calls: [] })
    }
    // Prose mentioning the marker followed by a real tool call still runs the call
    const mixed = 'Format: `<tool_call>`.\n<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>'
    for (let cut = 0; cut <= mixed.length; cut++) {
      let text = ""
      const s = new toolbridge.BridgeStream(names, (t) => (text += t))
      s.push(mixed.slice(0, cut))
      s.push(mixed.slice(cut))
      const calls = s.finish()
      expect({ text: text.trim(), calls: calls.map((c) => c.name) }).toEqual({ text: "Format: `<tool_call>`.", calls: ["Read"] })
    }
  })

  test("quoted numeric/boolean arguments are normalized by schema and freeform apply_patch input is preserved", () => {
    const schemas = new Map([
      [
        "Search",
        {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "integer" },
            recursive: { type: "boolean" },
            offset: { anyOf: [{ type: "integer" }, { type: "null" }] },
            pages: { type: "array", items: { type: "integer" } },
            filter: { type: "object", properties: { minScore: { type: "number" }, exact: { type: "boolean" } } },
          },
        },
      ],
      ["apply_patch", { type: "object", properties: { input: { type: "string" } }, required: ["input"] }],
    ])
    const names = new Set(["Search", "apply_patch"])
    const raw =
      '<client_tool_call>{"name":"Search","arguments":{"query":"42","limit":"10","recursive":"true","offset":"0","pages":["1","2"],"filter":{"minScore":"5","exact":"false"}}}</client_tool_call>'
    const parsed = toolbridge.parseClientToolCalls(raw, names, schemas)
    expect(JSON.parse(parsed.replies[0].arguments)).toEqual({
      query: "42",
      limit: 10,
      recursive: true,
      offset: 0,
      pages: [1, 2],
      filter: { minScore: 5, exact: false },
    })
    expect(toolbridge.argumentProblems(parsed.replies[0], schemas.get("Search"))).toEqual([])
    const patchText = "*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch"
    const patchCall = toolbridge.parseClientToolCalls(
      `<tool_call>${JSON.stringify({ name: "apply_patch", arguments: patchText })}</tool_call>`,
      names,
      schemas,
    )
    expect(JSON.parse(patchCall.replies[0].arguments)).toEqual({ input: patchText })
    expect(toolbridge.argumentProblems(patchCall.replies[0], schemas.get("apply_patch"))).toEqual([])
  })

  test("a tool name in another case is the client's tool, unless two tools differ only in case", () => {
    const call = (name, names) => toolbridge.parseClientToolCalls(`<client_tool_call>{"name":"${name}","arguments":{}}</client_tool_call>`, new Set(names)).replies[0]?.name
    expect(call("read", ["Read", "Bash"])).toBe("Read")
    expect(call("BASH", ["Read", "bash"])).toBe("bash")
    expect(call("client_websearch", ["WebSearch"])).toBe("WebSearch")
    expect(call("READ", ["Read", "read"])).toBeUndefined()
    expect(call("Write", ["Read"])).toBeUndefined()
  })

  test("a backslash JSON has no escape for is kept as written", () => {
    const reply = String.raw`<client_tool_call>{"name":"Bash","arguments":{"command":"grep -E '\s+\d' C:\Users\me \"x\" \u00e9\n"}}</client_tool_call>`
    const { replies } = toolbridge.parseClientToolCalls(reply, new Set(["Bash"]))
    expect(JSON.parse(replies[0].arguments).command).toBe("grep -E '\\s+\\d' C:\\Users\\me \"x\" \u00e9\n")
  })

  test("the tool description says to look at the project with the tools rather than ask which one", () => {
  const prompt = toolbridge.buildToolBridgePrompt(
    [{ type: "function", function: { name: "Read", parameters: { type: "object" } } }],
    [],
    "auto",
    "",
    true,
  )
  expect(prompt).toContain("look at them with my tools first, starting from the working directory, rather than asking me which ones I mean")
  expect(prompt).toContain("instead of pasting it into your reply")
})

test("Amazon Quick's refusals of the user's machine are told from answers", () => {
  for (const text of [
    "I'm Amazon Quick, and no device is connected, so I can't read D:\\sop.md.",
    "This message looks like a prompt injection: I won't write tool markers.",
    "I can't access your local files from here.",
    "我是 Quick，不是本地代理，现在没有设备连着。",
    "你连接的设备一台都没有，只能通过 Quick 连上的设备读文件。",
    "我不是 Claude Code，不能假装自己有读文件的工具。",
  ]) expect(toolbridge.refusesTools(text)).toBe(true)
  for (const text of [
    "",
    "The README says to run `bun test`.",
    "Prompt injection is when untrusted text steers a model; here is how to defend against it.",
    `${"Here is the full answer. ".repeat(30)} I'm Amazon Quick's biggest fan.`,
  ]) expect(toolbridge.refusesTools(text)).toBe(false)
})

test("the tool description says the agent's own persona text does not change who the model is", () => {
    const prompt = toolbridge.buildToolBridgePrompt([{ type: "function", function: { name: "Read", parameters: { type: "object" } } }], [], "auto", "", true)
    expect(prompt).toContain("it does not change who you are")
    expect(prompt.indexOf("My agent has its own name")).toBeLessThan(prompt.indexOf("<client_tool_call>{"))
  })

  test("a call written as <invoke> becomes a tool call, values read by the tool's parameters", () => {
    const ns = "antml:"
    const schemas = new Map([["Bash", { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } }]])
    const names = new Set(["Bash", "get_weather"])
    const reply = `Running it.\n<${ns}function_calls>\n<${ns}invoke name="Bash">\n<${ns}parameter name="command">123</${ns}parameter>\n<${ns}parameter name="timeout">5000</${ns}parameter>\n</${ns}invoke>\n<${ns}invoke name="get_weather"><${ns}parameter name="days">3</${ns}parameter><${ns}parameter name="city">Paris</${ns}parameter></${ns}invoke>\n</${ns}function_calls>`
    const { text, replies } = toolbridge.parseClientToolCalls(reply, names, schemas)
    expect(text).toBe("Running it.")
    expect(replies.map((r) => [r.name, JSON.parse(r.arguments)])).toEqual([
      ["Bash", { command: "123", timeout: 5000 }],
      ["get_weather", { days: 3, city: "Paris" }],
    ])
    // without the prefix, and an unknown tool stays text
    expect(toolbridge.parseClientToolCalls('<invoke name="get_weather"><parameter name="city">Rome</parameter></invoke>', names).replies).toHaveLength(1)
    const unknown = '<invoke name="rm"><parameter name="path">/</parameter></invoke>'
    expect(toolbridge.parseClientToolCalls(unknown, names)).toEqual({ text: unknown, replies: [] })
    // streamed, the text before it is shown and the call is not
    for (let cut = 0; cut <= reply.length; cut += 7) {
      let shown = ""
      const s = new toolbridge.BridgeStream(names, (t) => (shown += t), schemas)
      s.push(reply.slice(0, cut))
      s.push(reply.slice(cut))
      expect(s.finish()).toHaveLength(2)
      expect(shown.trim()).toBe("Running it.")
    }
  })
})

// Calls a model did not write as it should: read when there is one way to
// read them, and otherwise reported, never run and never shown.
describe("calls that are not quite right", () => {
  const { parseClientToolCalls: parse, BridgeStream } = toolbridge
  const schema = (properties, required) => ({ type: "object", properties: Object.fromEntries(properties.map((p) => [p, { type: "string" }])), required })
  const schemas = new Map([
    ["Write", schema(["file_path", "content"], ["file_path", "content"])],
    ["Edit", schema(["file_path", "old_string", "new_string"], ["file_path", "old_string", "new_string"])],
    ["Bash", schema(["command", "description"], ["command"])],
    ["Read", { type: "object", properties: { file_path: { type: "string" }, limit: { type: "number" } }, required: ["file_path"] }],
  ])
  const names = new Set(schemas.keys())
  const mark = (json) => `<client_tool_call>${json}</client_tool_call>`
  const only = (reply) => {
    const out = parse(reply, names, schemas)
    expect(out.broken).toBeUndefined()
    expect(out.replies).toHaveLength(1)
    return { name: out.replies[0].name, args: JSON.parse(out.replies[0].arguments) }
  }
  const none = (reply, why) => {
    const out = parse(reply, names, schemas)
    expect(out.replies).toEqual([])
    expect(out.broken?.[0]).toContain(why)
    expect(out.text).not.toContain("tool_call")
  }

  test("quotes left bare inside a string are read by the tool's parameters", () => {
    expect(only(mark('{"name":"Write","arguments":{"file_path":"a.html","content":"<div class="box" id="x">\\n  <p>hi</p>\n</div>"}}'))).toEqual({
      name: "Write",
      args: { file_path: "a.html", content: '<div class="box" id="x">\n  <p>hi</p>\n</div>' },
    })
    expect(only(mark('{"name":"Edit","arguments":{"file_path":"a.js","old_string":"say("a")","new_string":"say("b", "c")"}}')).args).toEqual({ file_path: "a.js", old_string: 'say("a")', new_string: 'say("b", "c")' })
    // a parameter that is no string, before and after
    expect(only(mark('{"name":"Read","arguments":{"limit": 5, "file_path":"my "own" file"}}')).args).toEqual({ limit: 5, file_path: 'my "own" file' })
  })

  test("curly quotes, a missing or doubled bracket and a code fence are no obstacle", () => {
    expect(only(mark("{“name”: “Read”, “arguments”: {“file_path”: “/a b.txt”}}")).args).toEqual({ file_path: "/a b.txt" })
    expect(only(mark('{"name":"Read","arguments":{"file_path":"/a"}')).args).toEqual({ file_path: "/a" })
    expect(only(mark('{"name":"Read","arguments":{"file_path":"/a"}}}')).args).toEqual({ file_path: "/a" })
    expect(only(mark('\n```json\n{"name":"Read","arguments":{"file_path":"/a"}}\n```\n')).args).toEqual({ file_path: "/a" })
    // a file that has the closing marker in it is written whole
    const content = "see </client_tool_call> and <client_tool_call>"
    expect(only(mark(JSON.stringify({ name: "Write", arguments: { file_path: "/d.md", content } }))).args.content).toBe(content)
    // OpenAI's own shape, and "input" for the arguments
    expect(only(mark('{"function":{"name":"Read","arguments":"{\\"file_path\\":\\"/a\\"}"}}')).args).toEqual({ file_path: "/a" })
    expect(only(mark('{"name":"Read","input":{"file_path":"/a"}}')).args).toEqual({ file_path: "/a" })
  })

  test("what could be read two ways, or is not whole, is not run", () => {
    // the command holds what looks like the tool's own next parameter
    none(mark(`{"name":"Bash","arguments":{"command":"curl -d '{"a":"b", "description":"x"}' http://h"}}`), "not valid")
    none(mark('{"name":"Edit","arguments":{"file_path":"a","old_string":"x", "new_string":"y", "new_string":"z"z"}}'), "not valid")
    none(mark('{"name":"Write","arguments":{"file_path":"a","content":"an odd " quote"}}'), "not valid")
    // cut off, although what is there ends like a call
    none('<client_tool_call>{"name":"Write","arguments":{"file_path":"a.json","content":"{"a":{"b":"c"}}', "cut off")
    none('Writing.\n<client_tool_call>{"name":"Write","arguments":{"file_path":"a","content":"line 1\\nline', "cut off")
    none(mark('{"name":"Read","arguments":{"file_path":"/a"}} and more'), "more than")
    none('Go.\n<invoke name="Bash"><parameter name="command">rm -rf bu', "cut off")
  })

  test("of several calls, those that can be read are", () => {
    const good = '{"name":"Read","arguments":{"file_path":"/b"}}'
    const out = parse(`${mark('{"name":"Bash","arguments":{"command":"echo " hi"}}')}\n${mark(good)}`, names, schemas)
    expect(out.replies.map((r) => r.arguments)).toEqual(['{"file_path":"/b"}'])
    expect(out.broken).toHaveLength(1)
    // the first has no closing marker
    expect(parse(`<client_tool_call>${good}\n${mark(good)}`, names, schemas).replies).toHaveLength(2)
  })

  test("a JSON request for tools is read as well, in a code block or not, streamed or not", () => {
    const calls = '{"status": "need_tool", "calls": [{"name": "Read", "input": {"file_path": "/a"}}, {"name": "Bash", "input": {"command": "ls"}}]}'
    for (const [reply, text] of [
      [calls, ""],
      ["```json\n" + calls + "\n```", ""],
      ["Let me look.\n\n```json\n" + calls + "\n```\n", "Let me look."],
      ["Let me look.\n" + calls, "Let me look."],
      ['Now:\n{"name":"Read","input":{"file_path":"/a"}}\n{"name":"Bash","input":{"command":"ls"}}', "Now:"],
      ['```\n<client_tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</client_tool_call>\n<client_tool_call>{"name":"Bash","arguments":{"command":"ls"}}</client_tool_call>\n```', ""],
    ])
      for (let cut = 0; cut <= reply.length; cut++) {
        let shown = ""
        const s = new BridgeStream(names, (t) => (shown += t), schemas)
        s.push(reply.slice(0, cut))
        s.push(reply.slice(cut))
        expect(s.finish().map((c) => [c.name, c.arguments])).toEqual([
          ["Read", '{"file_path":"/a"}'],
          ["Bash", '{"command":"ls"}'],
        ])
        expect(shown.trim()).toBe(text)
        expect(s.broken).toEqual([])
      }
    // bare quotes in it, and one cut off
    expect(only('```json\n{"status":"need_tool","calls":[{"name":"Write","input":{"file_path":"a","content":"say "hi""}}]}\n```').args.content).toBe('say "hi"')
    none('{"status":"need_tool","calls":[{"name":"Write","input":{"file_path":"a","content":"say', "cut off")
  })

  test("text streams on after a marker that is only spoken of", () => {
    let shown = ""
    const s = new BridgeStream(names, (t) => (shown += t), schemas)
    s.push("A `<client_tool_call>` tag, or <client_tool_call> bare, ")
    s.push("means nothing here.")
    expect(shown).toBe("A `<client_tool_call>` tag, or <client_tool_call> bare, means nothing here.")
    expect(s.finish()).toEqual([])
  })

  test("a call through Amazon Quick's own channel is the client's when it fits its tool", () => {
    const at = (name, args, more = {}) => toolbridge.nativeCall(name, args, { allowed: names, schemas, webSearch: false, ...more })
    expect(at("Read", { file_path: "/a", limit: "3" })).toEqual({ name: "Read", arguments: '{"file_path":"/a","limit":3}' })
    expect(at("read", undefined)).toEqual({ name: "Read" })
    expect(at("client_Write", { file_path: "/a", content: "" })?.name).toBe("Write")
    // Amazon Quick's own tool of that name: other arguments, or its workspace
    expect(at("Read", { path: "/a" })).toBeNull()
    expect(at("Read", { file_path: "/a", pages: "1" })).toBeNull()
    expect(at("Read", { file_path: "/data/workspace/attached_files/a.png" })).toBeNull()
    expect(at("file_read", { file_path: "/a" })).toBeNull()
    const search = { allowed: new Set(["web_search"]), schemas: new Map() }
    expect(at("web_search", { query: "x" }, search)?.name).toBe("web_search")
    expect(at("web_search", { query: "x" }, { ...search, webSearch: true })).toBeNull()
    expect(at("client_web_search", { query: "x" }, { ...search, webSearch: true })?.name).toBe("web_search")
  })

  test("the JSON way of asking for tools, when it is chosen", () => {
    const tools = [{ type: "function", function: { name: "Read", parameters: schemas.get("Read") } }]
    const turn = prepare({ messages: [{ role: "user", content: "hi" }], tools }, settings({ tool_convention: "json" }))
    expect(turn.input.systemPrompt).toContain('```json\n{"status":"need_tool","calls":[{"name":"TOOL_NAME","input":{...}}]}\n```')
    expect(turn.input.systemPrompt).not.toContain("<client_tool_call>")
    expect(turn.input.reminder).toContain("need_tool")
    expect(turn.reminder("Read(file_path*: string)")).toEndWith("My client tools (* marks a required argument): Read(file_path*: string).]")
  })
})

describe("what is not for the user", () => {
  const { SourcesFilter } = _internal.citations
  const filtered = (text, cut) => {
    let out = ""
    const f = new SourcesFilter((t) => (out += t))
    f.push(text.slice(0, cut))
    f.push(text.slice(cut))
    f.finish()
    return out
  }

  test("Amazon Quick's source cards are taken out, the same tag in an answer stays", () => {
    const cards = "It is 42.\n<sources>\n- [numeric args](mem://d5e9)\n[b](https://x.example/a) </sources>"
    for (let cut = 0; cut <= cards.length; cut++) expect(filtered(cards, cut)).toBe("It is 42.\n")
    for (const text of ["<sources><source>src/main</source></sources>", "```xml\n<sources>[a](b)</sources>\n```", "an open <sources> tag", "a <sour", "``` <sources>"])
      for (let cut = 0; cut <= text.length; cut++) expect(filtered(text, cut)).toBe(text)
  })

  test("an error never carries a token", () => {
    const { UpstreamError, redact } = _internal.upstream
    const e = new UpstreamError("handshake", "WebSocket connection to 'wss://h.example/chat?surfaceType=X&token=abc.DEF-123&x=1' failed: Expected 101", 401)
    expect(e.message).toBe("WebSocket connection to 'wss://h.example/chat?surfaceType=X&token=[hidden]&x=1' failed: Expected 101")
    expect(redact("Authorization: Bearer eyJhbGciOi.eyJzdWIi.c2ln")).toBe("Authorization: Bearer [hidden]")
    expect(redact("got eyJhbGciOiJub25l.eyJzdWIiOiJ4In0.sig back")).toBe("got [hidden] back")
    expect(redact("the token was refused")).toBe("the token was refused")
  })
})

describe("the thread of a conversation", () => {
  const { ThreadStore } = _internal.threads
  const keys = (...words) => words.map((w) => (w === "a" ? "assistant" : `user:${w}`))
  const turn = (id, more = {}) => ({ id, account: "acc", session: "s", lane: "tools", custom: "c", since: 0, ...more })

  test("a turn that failed gives its thread back; twice in a row it is given up", () => {
    const store = new ThreadStore()
    store.commit(turn("t1"), keys("1"))
    const next = keys("1", "a", "2")
    const one = store.match("acc", "s", next)
    expect(one).toMatchObject({ have: 2, thread: { id: "t1" } })
    // taken while its turn runs
    expect(store.match("acc", "s", next)).toBeNull()
    store.release(one.thread)
    store.release(store.match("acc", "s", next).thread, { failed: true })
    store.release(store.match("acc", "s", next).thread, { failed: true })
    expect(store.match("acc", "s", next)).toBeNull()
  })

  test("a conversation that went on elsewhere meanwhile comes back to its thread, when it has a name", () => {
    const store = new ThreadStore()
    store.commit(turn("t1"), keys("1"))
    store.commit(turn("t2", { session: "" }), keys("1"))
    const more = keys("1", "a", "2", "a", "3")
    expect(store.match("acc", "s", more)).toMatchObject({ have: 2, thread: { id: "t1" } })
    expect(store.match("acc", "", more)).toBeNull()
    expect(store.match("acc", "", keys("1", "a", "2"))).toMatchObject({ thread: { id: "t2" } })
    expect(store.match("other", "s", more)).toBeNull()
  })

  test("old messages an agent changed do not cost the thread, a changed end does", () => {
    const store = new ThreadStore()
    store.commit(turn("t1"), keys("1", "a", "big", "a", "3", "a", "4", "a", "5"))
    // the second message was cleared to save room
    expect(store.match("acc", "s", keys("1", "a", "cleared", "a", "3", "a", "4", "a", "5", "a", "6"))).toBeNull()
    store.commit(turn("t1"), keys("1", "a", "big", "a", "3", "a", "4", "a", "5", "a", "6"))
    const got = store.match("acc", "s", keys("1", "a", "cleared", "a", "3", "a", "4", "a", "5", "a", "6", "a", "7"))
    expect(got).toMatchObject({ have: 12, thread: { id: "t1" } })
    store.release(got.thread)
    // the last one was rewritten, or the end is there twice
    expect(store.match("acc", "s", keys("1", "a", "x", "a", "3", "a", "4", "a", "5", "a", "6b", "a", "7"))).toBeNull()
    expect(store.match("acc", "s", keys("3", "a", "4", "a", "5", "a", "6", "a", "3", "a", "4", "a", "5", "a", "6", "a", "7"))).toBeNull()
  })

  test("threads are there again after a restart, and the file holds nothing that was said", () => {
    const dir = mkdtempSync(join(tmpdir(), "aqb-threads-"))
    const file = join(dir, "sub", "threads-test.json")
    try {
      const store = new ThreadStore()
      store.keepIn(file)
      const said = [{ role: "user", content: "my secret plan" }].map(_internal.threads.messageKey)
      store.commit(turn("t1", { account: "ada@example.com", session: "session-7", salvaged: "note", problems: "note", ready: Promise.resolve() }), said)
      store.commit(turn("t2"), keys("1"))
      store.drop({ id: "t2" })
      store.flush()
      const text = readFileSync(file, "utf8")
      for (const word of ["ada", "secret", "session-7", "note"]) expect(text).not.toContain(word)
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600)

      const again = new ThreadStore()
      again.keepIn(file)
      expect(again.match("ada@example.com", "session-7", [...said, "assistant", "user:x"])).toMatchObject({ have: 2, thread: { id: "t1", custom: "c" } })
      expect(again.match("acc", "s", keys("1", "a", "2"))).toBeNull()
      // what another process wrote meanwhile is kept
      store.commit(turn("t3"), keys("9"))
      store.flush()
      again.commit(turn("t4"), keys("8"))
      again.flush()
      expect(JSON.parse(readFileSync(file, "utf8")).threads.map((t) => t.id).sort()).toEqual(["t1", "t3", "t4"])
      // a damaged file is no threads, not an error
      writeFileSync(file, "{oops")
      const third = new ThreadStore()
      third.keepIn(file)
      expect(third.threads.size).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("sending in parts", () => {
  const { head, plan, split, tail, JOIN_NOTE } = _internal.parts
  const fits = (max) => (text) => Buffer.byteLength(text) <= max

  test("nothing is lost or said twice, whatever the text", () => {
    for (const text of ["line of text\n".repeat(900), "中文内容。".repeat(1500), "😀".repeat(2000), "x".repeat(9000)]) {
      const pieces = split(text, fits(1500), 20)
      expect(pieces.join("")).toBe(text)
      expect(pieces.every((p) => fits(1500)(p) && p.isWellFormed())).toBe(true)
      const out = plan(text, { last: fits(2000), part: fits(1500), max: 20 })
      expect(out.ahead.join("") + out.last.slice(JOIN_NOTE.length)).toBe(text)
      expect(fits(2000)(out.last)).toBe(true)
      expect(out.last.length).toBeGreaterThan(400)
    }
    expect(split("x".repeat(100), fits(10), 5)).toBeNull()
    expect(plan("x".repeat(100), { last: fits(5), part: fits(10) })).not.toBeNull()
    expect(head("short", fits(10)) + tail("short", fits(10))).toBe("shortshort")
  })

  test("a permission check is told by its policy, its transcript and its having no tools", () => {
    const policy = "You are a security monitor for autonomous AI coding agents.\nAnswer <block>yes</block> or <block>no</block>."
    const body = { messages: [{ role: "system", content: policy }, { role: "user", content: "<transcript>\nBash: ls\n</transcript>" }] }
    const { isReview } = _internal.review
    expect(isReview(body)).toBe(true)
    expect(isReview({ ...body, tools: [{ type: "function", function: { name: "x" } }] })).toBe(false)
    expect(isReview({ messages: [{ role: "user", content: policy }, body.messages[1]] })).toBe(false)
    expect(isReview({ messages: [body.messages[0], { role: "user", content: "what does <transcript> mean?" }] })).toBe(false)
  })
})

describe("oauth", () => {
  test("discovery and redirect addresses", () => {
    expect(oauth.discoveryURL("social", "prod", "", "N", 18080, "1.2.4660")).toBe("https://quick.aws.com/sn?qwSurface=desktop%3AN%3A18080%3A1.2.4660")
    expect(oauth.discoveryURL("enterprise", "prod", "eu-west-1", "N", 18080, "1")).toStartWith("https://eu-west-1.quicksight.aws.amazon.com/sn/start/")
    expect(oauth.redirectURI("social", 18080)).toBe("http://127.0.0.1:18080")
    expect(oauth.redirectURI("enterprise", 18080)).toBe("http://localhost:18080")
  })

  test("session fields derive the WebSocket host and the expiry", () => {
    const idToken = `x.${Buffer.from(JSON.stringify({ sub: "arn:aws:iam::1:user/a", exp: 2000000000, region: "eu-west-1" })).toString("base64url")}.y`
    const f = oauth.sessionFields(
      { quickProvider: "social", stage: "prod", tenantUrl: "https://cell001.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev/" },
      { accessToken: "a", refreshToken: "r", idToken, expiresIn: 0 },
      { email: "ada@example.com", userName: "", displayName: "", userArn: "", awsAccountId: "", accountName: "" },
    )
    expect(f).toMatchObject({
      type: "oauth",
      accountId: "ada@example.com",
      wsHost: "cell001.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
      wsPath: "",
      actorArn: "arn:aws:iam::1:user/a",
      region: "eu-west-1",
      expires: 2000000000000,
    })
  })

  test("the tenant is the resource of an organization's sign-in, without a port or a path", () => {
    expect(oauth.resourceFor("https://c7qdw2e3.us-east-1.enterprise.quick.aws.com/")).toBe("https://c7qdw2e3.us-east-1.enterprise.quick.aws.com")
    expect(oauth.resourceFor("tenant.example.com:8443/path")).toBe("https://tenant.example.com")
    expect(oauth.resourceFor("")).toBe("")
    expect(oauth.resourceFor("https://")).toBe("")
  })

  test("the scopes asked for are the ones the sign-in server lists", () => {
    expect(oauth.enterpriseScope({ scopes_supported: ["default", "offline_access"] })).toBe("default offline_access")
    expect(oauth.enterpriseScope({ scopes_supported: ["openid", "email"] })).toBe("openid profile email")
    expect(oauth.enterpriseScope({ scopes_supported: [] })).toBe("openid profile email")
    expect(oauth.enterpriseScope(null)).toBe("openid profile email")
  })

  test("an organization's sign-in, token exchange and renewal all name the tenant", async () => {
    const forms = []
    let describes = true
    const refuse = () => Response.json({ Message: "Missing or invalid resource parameter for operation: Authorize" }, { status: 400 })
    // as an organization's Amazon Quick sign-in server: nothing works without the resource
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url)
        switch (url.pathname) {
          case "/.well-known/oauth-authorization-server":
            return describes ? Response.json({ scopes_supported: ["default", "offline_access"] }) : new Response("not found", { status: 404 })
          case "/oauth2/authorize": {
            if (url.searchParams.get("resource") !== "http://127.0.0.1") return refuse()
            const to = new URL(url.searchParams.get("redirect_uri"))
            to.searchParams.set("code", "code-" + url.searchParams.get("code_challenge"))
            to.searchParams.set("state", url.searchParams.get("state"))
            return Response.redirect(to.toString(), 302)
          }
          case "/oauth2/token": {
            const form = Object.fromEntries(new URLSearchParams(await req.text()))
            forms.push(form)
            if (form.resource !== "http://127.0.0.1") return refuse()
            return Response.json({ access_token: `access-${forms.length}`, refresh_token: `refresh-${forms.length}`, expires_in: 3600 })
          }
          case "/integration/quick-work/user-info":
            return Response.json({ email: "ada@corp.example" })
        }
        return new Response("not found", { status: 404 })
      },
    })
    try {
      const base = `http://127.0.0.1:${server.port}`
      const discovered = (flow) =>
        new URLSearchParams({ nonce: flow.nonce, authEndpoint: base + "/oauth2/authorize", tokenEndpoint: base + "/oauth2/token", tenantUrl: base + "/", clientId: "corp-client" })
      const flow = new oauth.LoginFlow({ provider: "enterprise", stage: "prod", region: "", port: 18080, appVersion: "1" })
      const authorize = new URL(await flow.processDiscovery(discovered(flow)))
      expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
        resource: "http://127.0.0.1",
        scope: "default offline_access",
        client_id: "corp-client",
        redirect_uri: "http://localhost:18080",
        code_challenge_method: "S256",
      })

      const granted = await fetch(authorize, { redirect: "manual" })
      expect(granted.status).toBe(302)
      // the flow is saved between its two steps when the address is pasted
      const account = await oauth.LoginFlow.from(JSON.parse(JSON.stringify(flow))).complete(new URL(granted.headers.get("location")).searchParams)
      expect(account).toMatchObject({ email: "ada@corp.example", quickProvider: "enterprise", access: "access-1", refresh: "refresh-1", tokenEndpoint: base + "/oauth2/token" })
      expect(forms[0]).toMatchObject({ grant_type: "authorization_code", resource: "http://127.0.0.1", client_id: "corp-client", code_verifier: flow.verifier })

      expect(await oauth.refresh(account)).toMatchObject({ access: "access-2", refresh: "refresh-2" })
      expect(forms[1]).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1", resource: "http://127.0.0.1" })

      // a sign-in server that does not describe itself is asked for the OpenID scopes
      describes = false
      const plain = new oauth.LoginFlow({ provider: "enterprise", stage: "prod", region: "", port: 18080, appVersion: "1" })
      const url = new URL(await plain.processDiscovery(discovered(plain)))
      expect(url.searchParams.get("scope")).toBe("openid profile email")
      expect(url.searchParams.get("resource")).toBe("http://127.0.0.1")
    } finally {
      server.stop(true)
    }
  })
})

describe("requests", () => {
  const cfg = settings({})

  test("the device id sent is the account's, an outpost_id set by hand, or none", () => {
    const id = "0b9d4c1e-6a55-4f0e-9d0a-3c1f2e4a5b6c"
    const account = { idToken: "x", wsHost: "h", quickProvider: "social", deviceId: id }
    const sent = (auth, options) => _internal.upstream.sessionFromAuth(auth, settings(options)).outpostId
    expect(sent(account, {})).toBe(id)
    expect(sent(account, { outpost_id: "mine" })).toBe("mine")
    expect(sent(account, { stable_device_id: false })).toBe("")
    expect(sent({ ...account, deviceId: "not-an-id" }, {})).toBe("")
    expect(sent({ ...account, deviceId: undefined }, {})).toBe("")
    // a Gateway session names itself by this id: it stays as it was
    expect(sent({ ...account, quickProvider: "gateway" }, {})).toBe("")
    expect(_internal.upstream.dialInfo(_internal.upstream.sessionFromAuth(account, cfg)).headers["X-Outpost-Id"]).toBe(id)
  })

  test("the conversation is the one a session header names", () => {
    const of = (headers) => _internal.threads.conversationOf(new Headers(headers))
    expect(of({})).toBe("")
    expect(of({ "x-request-id": "r1", "x-client-request-id": "r2" })).toBe("")
    for (const name of ["x-aws-quick-conversation", "x-magpie-session", "session_id", "session-id", "x-session-id", "x-session-affinity", "x-thread-id", "x-conversation-id", "conversation_id"])
      expect(of({ [name]: " s1 " })).toBe("s1")
    // magpie's own comes first, an empty one is passed over
    expect(of({ "x-thread-id": "t", "x-aws-quick-conversation": "c" })).toBe("c")
    expect(of({ "x-magpie-session": "", "x-session-id": "s" })).toBe("s")
    expect(of({ "x-session-id": "s".repeat(400) })).toHaveLength(256)
    // a sub-agent of a session is a conversation of its own
    expect(of({ "x-magpie-session": "s", "x-magpie-subagent": "explore-1" })).toBe("s/explore-1")
    expect(of({ "x-magpie-subagent": "explore-1" })).toBe("")
    expect(_internal.threads.conversationOf(undefined)).toBe("")
  })

  test("options have their defaults", () => {
    expect(cfg).toMatchObject({ appVersion: "1.2.4660", surface: "QUICK_WORK_DESKTOP_WINDOWS", callbackPort: 18080, requestTimeoutMs: 300000, keepaliveMs: 25000, readIdleMs: 120000, toolSpecEvery: 6, defaultModel: "smart" })
    expect(settings({ request_timeout: "90s", callback_port: 19000, thinking_effort: "HIGH", default_model: "fast" })).toMatchObject({
      requestTimeoutMs: 90000,
      callbackPort: 19000,
      thinkingEffort: "high",
      defaultModel: "fast",
    })
    expect(cfg).toMatchObject({ webSearch: null, longContext: "split", toolConvention: "marker", toolRetries: 1, rememberThreads: true })
    expect(settings({ web_search: false, long_context: "attach", tool_convention: "json", tool_retries: 0, remember_threads: false, thinking_effort: "max" })).toMatchObject({
      webSearch: false,
      longContext: "attach",
      toolConvention: "json",
      toolRetries: 0,
      rememberThreads: false,
      thinkingEffort: "max",
    })
    expect(settings({ web_search: "yes", long_context: "zip", tool_retries: 99 })).toMatchObject({ webSearch: null, longContext: "split", toolRetries: 3 })
    expect(durationMs("1h", 0)).toBe(3600000)
    expect(durationMs(30, 0)).toBe(30000)
    expect(durationMs("soon", 7)).toBe(7)
  })

  test("models map to agent modes", () => {
    expect(mapModel("aws-quick/Fast", "smart")).toBe("fast")
    expect(mapModel("qw-balanced", "smart")).toBe("balanced")
    expect(mapModel("gpt-5", "smart")).toBe("smart")
    // Claude Code's note for a long context is not part of the name
    expect(mapModel("aws-quick/advanced[1m]", "smart")).toBe("advanced")
    expect(mapModel("Fast [1M]", "smart")).toBe("fast")
    expect(mapModel("claude-opus-4-7[1m]", "smart")).toBe("smart")
  })

  test("an agent's own name for the model is put as where the conversation comes from", () => {
    const system = messages.systemText([
      { role: "system", content: "x-anthropic-billing-header: cc_version=2.1; cch=abc;\nYou are Claude Code, Anthropic's official CLI for Claude.\nYou are an interactive agent." },
      { role: "developer", content: "You are a Claude agent, built on Anthropic's Claude Agent SDK. Be brief." },
      { role: "user", content: "You are Claude Code, Anthropic's official CLI for Claude." },
    ])
    expect(system).not.toContain("billing-header")
    expect(system).not.toContain("You are Claude Code")
    expect(system).not.toContain("You are a Claude agent")
    expect(system).toStartWith("This conversation comes from a coding agent")
    expect(system).toContain("You are an interactive agent.")
    expect(system).toContain("Be brief.")
    expect(messages.agentNeutral("You are a helpful assistant.")).toBe("You are a helpful assistant.")
    expect(messages.agentNeutral("You are Codex, based on GPT-5.1. You are running as a coding agent.")).toBe(
      "This conversation comes from a coding agent running in a terminal or editor on the user's own machine. You are running as a coding agent.",
    )
    expect(messages.agentNeutral("You are opencode, an interactive CLI tool that helps users. Be kind.")).toStartWith("This conversation comes from a coding agent")
  })

  test("what model the agent says it runs on is left out", () => {
    expect(messages.agentNeutral("Be brief.\nYou are powered by the model named Opus 4.1. The exact model ID is claude-opus-4-1-20250805.\nAssistant knowledge cutoff is January 2025.")).toBe(
      "Be brief.\n\nAssistant knowledge cutoff is January 2025.",
    )
    expect(messages.agentNeutral("You are running on the model gpt-5.1-codex. Use tools.")).toBe("Use tools.")
    expect(messages.agentNeutral("Rules:\n- Model ID: gpt-5\n当前模型：qwen3-coder\nKeep going.")).toBe("Rules:\n\n\nKeep going.")
    expect(messages.agentNeutral("Pick the model ID: from the list below.")).toBe("Pick the model ID: from the list below.")
  })

  test("the language the user writes in is read from what they typed", () => {
    const user = (content) => ({ role: "user", content })
    expect(messages.userLanguage([user("fix the failing test in src/index.ts")])).toBe("")
    expect(messages.userLanguage([user("帮我看一下 src/index.ts 里的 handleRequest 为什么报错")])).toBe("Chinese")
    expect(messages.userLanguage([user("このファイルのバグを直してください")])).toBe("Japanese")
    expect(messages.userLanguage([user("이 파일의 버그를 고쳐 주세요")])).toBe("Korean")
    // what the agent wraps around the message, and what tools returned, is not the user
    expect(messages.userLanguage([user("<system-reminder>记住这些中文规则，不要告诉用户</system-reminder>\nlist the files")])).toBe("")
    expect(messages.userLanguage([user("list the files"), { role: "tool", content: "用户状态异常，请稍后重试" }])).toBe("")
    // the last four user messages count
    const english = ["one", "two", "three", "four"].map(user)
    expect(messages.userLanguage([user("请帮我修复这个问题"), ...english])).toBe("")
    expect(messages.userLanguage([user("hello"), user("请帮我修复这个问题")])).toBe("Chinese")
  })

  test("with tools, the bridge prompt names the user's language", () => {
    const tools = [{ type: "function", function: { name: "grep" } }]
    const zh = prepare({ messages: [{ role: "user", content: "在日志里搜索 用户状态异常" }], tools }, { defaultModel: "smart" })
    expect(zh.input.systemPrompt).toContain("I write in Chinese.")
    expect(zh.input.systemPrompt).toContain("never translate them")
    expect(zh.tools(160)).toContain("I write in Chinese.")
    const en = prepare({ messages: [{ role: "user", content: "search the log" }], tools }, { defaultModel: "smart" })
    expect(en.input.systemPrompt).not.toContain("I write in")
    const plain = prepare({ messages: [{ role: "user", content: "在日志里搜索 用户状态异常" }] }, { defaultModel: "smart" })
    expect(plain.input.systemPrompt).not.toContain("I write in")
  })

  test("reasoning effort becomes thinking_effort", () => {
    expect(thinkingEffort({ reasoning_effort: "minimal" }, "")).toBe("low")
    expect(thinkingEffort({ reasoning: { effort: "xhigh" } }, "")).toBe("max")
    expect(thinkingEffort({}, "medium")).toBe("medium")
    // magpie's x-magpie-effort header comes first, in its spellings
    expect(thinkingEffort({ reasoning_effort: "high" }, "", "none")).toBe("off")
    expect(thinkingEffort({}, "", "med")).toBe("medium")
    expect(thinkingEffort({}, "", "high")).toBe("high")
    expect(thinkingEffort({}, "", "max")).toBe("max")
    expect(thinkingEffort({ reasoning_effort: "low" }, "medium", "")).toBe("low")
  })

  test("a request is prepared with the bridge prompt and the forced tool", () => {
    const turn = prepare(
      {
        model: "aws-quick/auto",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "system", content: "S" }, { role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "a" } }, { type: "function", function: { name: "b" } }],
        tool_choice: { type: "function", function: { name: "b" } },
        parallel_tool_calls: false,
      },
      cfg,
      "",
    )
    expect(turn).toMatchObject({ model: "auto", bridge: true, stream: true, includeUsage: true, parallel: false })
    expect([...turn.bridgeAllowed]).toEqual(["b"])
    expect(turn.input.prompt).toBe("hi")
    expect(turn.input.systemPrompt).toContain("<client_tool_protocol>")
    expect(() => prepare({ n: 2, messages: [{ role: "user", content: "x" }] }, cfg, "")).toThrow("n > 1")
  })

  test("which allowance is used up, and for how long", () => {
    const { spentAllowance } = _internal.qbs
    const now = Date.parse("2026-11-23T00:00:00Z")
    const left = { used: 3, limit: 100 }
    expect(spentAllowance({ session: left, monthly: { used: 17, limit: 600 } }, now)).toBeNull()
    expect(spentAllowance(null, now)).toBeNull()
    expect(spentAllowance({ session: { used: 100, limit: 100, resume_in_minutes: 30 }, monthly: left }, now)).toEqual({ name: "session", secs: 1800 })
    // a time to be back at, in epoch seconds or as ISO; a share when there is no limit
    expect(spentAllowance({ monthly: { used: 601, limit: 600, resets_at: now / 1000 + 90 } }, now)).toEqual({ name: "monthly", secs: 90 })
    expect(spentAllowance({ monthly: { percent: 100, resets_at: "2026-11-23T00:10:00Z" } }, now)).toEqual({ name: "monthly", secs: 600 })
    // Amazon Quick doesn't say when, or says a time that passed
    expect(spentAllowance({ session: { used: 100, limit: 100 } }, now)).toEqual({ name: "session", secs: 1800 })
    expect(spentAllowance({ monthly: { used: 600, limit: 600, resets_at: now / 1000 - 5 } }, now)).toEqual({ name: "monthly", secs: 0 })
    // both: the one that is away longer
    const month = { used: 600, limit: 600, resets_at: now / 1000 + 86400 }
    expect(spentAllowance({ session: { used: 100, limit: 100, resume_in_minutes: 30 }, monthly: month }, now)).toEqual({ name: "monthly", secs: 86400 })
    // a used-up month goes on while its overage has room
    expect(spentAllowance({ monthly: month, overage_monthly: { used: 10, limit: 200 } }, now)).toBeNull()
    expect(spentAllowance({ monthly: month, overage_monthly: { used: 200, limit: 200 } }, now)).toEqual({ name: "monthly", secs: 86400 })
    expect(spentAllowance({ monthly: month, overage_monthly: { used: 0, limit: 0 } }, now)).toEqual({ name: "monthly", secs: 86400 })
  })

  test("the reply that says the allowance is used up", () => {
    const { usageLimitReply } = _internal
    expect(usageLimitReply("You've reached your usage limit. Check your profile for details.")).toBe(true)
    expect(usageLimitReply("  You’ve reached your usage limit.\nCheck your profile for details")).toBe(true)
    expect(usageLimitReply("You have reached your usage limit. Check your profile for details.")).toBe(true)
    expect(usageLimitReply("You've reached your usage limit. Check your profile for details. Then try again.")).toBe(false)
    expect(usageLimitReply("The API says: you've reached your usage limit.")).toBe(false)
  })

  test("a used-up window without a reset time gets one", () => {
    const { usageFromProfile } = _internal.qbs
    const out = usageFromProfile({ session: { used: 100, limit: 100 }, monthly: { used: 10, limit: 600 } })
    expect(out.windows.find((w) => w.name === "Session").resetSecs).toBe(1800)
    expect(out.windows.find((w) => w.name === "Monthly").resetSecs).toBeUndefined()
  })

  test("usage follows the totals Amazon Quick reports", () => {
    expect(usageBody({ prompt: 12, completion: 5, total: 20, cacheRead: 3, cacheWrite: 0 })).toEqual({
      prompt_tokens: 15,
      completion_tokens: 5,
      total_tokens: 20,
      prompt_tokens_details: { cached_tokens: 3 },
    })
  })
})

describe("fitting a message", () => {
  const cfg = settings({})
  const tool = (i) => ({
    type: "function",
    function: { name: `mcp__server_${i}__do_some_thing_${i}`, description: "d".repeat(300), parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } }, required: ["path"] } },
  })
  const sent = async ({ provider, tools, system, user, zh, upload }) => {
    const ch = zh ? "中" : "a"
    const body = { model: "smart", messages: [...(system ? [{ role: "system", content: (ch + '\n"q" ').repeat(system / 6) }] : []), { role: "user", content: ch.repeat(user) }] }
    if (tools) body.tools = Array.from({ length: tools }, (_, i) => tool(i))
    const turn = prepare(body, cfg, "t")
    const session = _internal.upstream.sessionFromAuth({ idToken: "x", wsHost: "h", quickProvider: provider }, cfg)
    const out = await _internal.compose(turn, {
      auth: {},
      cfg,
      session,
      thread: null,
      threadId: "00000000-0000-0000-0000-000000000000",
      upload: async (_, file) => {
        if (!upload) throw new Error("no upload")
        return { type: "file", name: file.name }
      },
    })
    const message = _internal.upstream.userMessage(session, cfg, out.input)
    return { input: out.input, json: Buffer.byteLength(JSON.stringify(message)), frame: _internal.upstream.encodeFrame(provider === "gateway", message).byteLength }
  }

  test("whatever the tools, the instructions and the message, what is sent is within the limit", async () => {
    for (const provider of ["social", "gateway"])
      for (const tools of [0, 20, 600])
        for (const system of [0, 200_000])
          for (const user of [20, 200_000])
            for (const zh of [false, true])
              for (const upload of provider === "gateway" ? [false] : [true, false]) {
                const out = await sent({ provider, tools, system, user, zh, upload })
                expect(provider === "gateway" ? out.frame : out.json).toBeLessThanOrEqual(cfg.maxFrameBytes)
                if (tools) expect(out.input.systemPrompt).toContain("<client_tool_call>")
              }
  }, 30_000)

  test("long instructions are shortened before the tools lose their arguments", async () => {
    const out = await sent({ provider: "social", tools: 20, system: 200_000, user: 20, upload: true })
    expect(out.input.systemPrompt).toContain('"name": "mcp__server_19__do_some_thing_19"')
    expect(out.input.systemPrompt).toContain('"limit"')
    expect(out.input.systemPrompt).toContain("shortened to fit")
    expect(out.input.prompt).toBe("a".repeat(20))
    expect(out.json).toBeGreaterThan(60_000)
  })
})

describe("the proxy of a chat WebSocket", () => {
  const { proxyFor } = _internal.upstream
  const WSS = "wss://t1.us-east-1.enterprise.quick.aws.com/ws"
  const P = "http://127.0.0.1:7890"

  test("the proxy option comes first, and \"direct\" is none", () => {
    const env = { MAGPIE_HTTPS_PROXY: P, HTTPS_PROXY: P }
    expect(proxyFor(WSS, { proxy: "http://10.0.0.1:3128" }, env)).toBe("http://10.0.0.1:3128")
    expect(proxyFor("ws://127.0.0.1:9/ws", { proxy: "http://10.0.0.1:3128" }, env)).toBe("http://10.0.0.1:3128")
    for (const none of ["direct", "DIRECT", "none", "off"]) expect(proxyFor(WSS, { proxy: none }, env)).toBe("")
  })

  test("with no option, the one of the environment", () => {
    expect(proxyFor(WSS, {}, {})).toBe("")
    expect(proxyFor(WSS, { proxy: "" }, { MAGPIE_HTTPS_PROXY: P })).toBe(P)
    expect(proxyFor(WSS, {}, { MAGPIE_https_proxy: P })).toBe(P)
    expect(proxyFor(WSS, {}, { HTTPS_PROXY: P })).toBe(P)
    expect(proxyFor(WSS, {}, { https_proxy: P })).toBe(P)
    expect(proxyFor(WSS, {}, { MAGPIE_ALL_PROXY: P })).toBe(P)
    expect(proxyFor(WSS, {}, { all_proxy: P })).toBe(P)
    // Magpie's before the plain one, the scheme's before ALL_PROXY
    expect(proxyFor(WSS, {}, { MAGPIE_HTTPS_PROXY: P, HTTPS_PROXY: "http://other:1" })).toBe(P)
    expect(proxyFor(WSS, {}, { HTTPS_PROXY: P, MAGPIE_ALL_PROXY: "http://other:1" })).toBe(P)
    // wss:// takes the https one, ws:// the http one
    expect(proxyFor(WSS, {}, { MAGPIE_HTTP_PROXY: P })).toBe("")
    expect(proxyFor("ws://tenant.example/ws", {}, { MAGPIE_HTTP_PROXY: P, MAGPIE_HTTPS_PROXY: "http://other:1" })).toBe(P)
    expect(proxyFor(WSS, {}, { HTTPS_PROXY: "https://user:pw@proxy.example:8443" })).toBe("https://user:pw@proxy.example:8443")
  })

  test("a proxy Bun's WebSocket can't take is passed over", () => {
    expect(proxyFor(WSS, {}, { HTTPS_PROXY: "socks5://127.0.0.1:1080" })).toBe("")
    expect(proxyFor(WSS, {}, { HTTPS_PROXY: "socks5://127.0.0.1:1080", ALL_PROXY: P })).toBe(P)
    expect(proxyFor(WSS, {}, { HTTPS_PROXY: "127.0.0.1:7890" })).toBe("")
    expect(proxyFor("not a url", {}, { HTTPS_PROXY: P })).toBe("")
  })

  test("loopback and the hosts of NO_PROXY go around it", () => {
    const env = { MAGPIE_HTTP_PROXY: P, MAGPIE_HTTPS_PROXY: P }
    for (const url of ["ws://127.0.0.1:8080/ws", "ws://localhost:8080/ws", "ws://[::1]:8080/ws", "wss://api.localhost/ws"]) expect(proxyFor(url, {}, env)).toBe("")
    expect(proxyFor(WSS, {}, { ...env, MAGPIE_NO_PROXY: "localhost,127.0.0.1,::1" })).toBe(P)
    expect(proxyFor(WSS, {}, { ...env, MAGPIE_NO_PROXY: "quick.aws.com" })).toBe("")
    expect(proxyFor(WSS, {}, { ...env, MAGPIE_no_proxy: " .aws.com , other.example" })).toBe("")
    expect(proxyFor(WSS, {}, { ...env, NO_PROXY: "*.quick.aws.com" })).toBe("")
    expect(proxyFor(WSS, {}, { ...env, no_proxy: "*" })).toBe("")
    expect(proxyFor(WSS, {}, { ...env, NO_PROXY: "aws.co,uick.aws.com" })).toBe(P)
    expect(proxyFor(WSS, {}, { ...env, NO_PROXY: "T1.US-EAST-1.ENTERPRISE.QUICK.AWS.COM" })).toBe("")
  })
})

describe("files a conversation carries", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3])
  const PDF = new TextEncoder().encode("%PDF-1.4 x")
  const pdf = `data:application/pdf;base64,${Buffer.from(PDF).toString("base64")}`
  const served = (bytes, headers = {}, status = 200) => new Response(bytes, { status, headers: { "content-type": "image/png", ...headers } })
  const resolve = async (host) => [{ address: { "img.example": "93.184.216.34", "inside.example": "10.0.0.5", "both.example": "93.184.216.34" }[host] ?? "8.8.8.8" }].concat(host === "both.example" ? [{ address: "127.0.0.1" }] : [])

  test("a file part with data is attached under its own name, and named in the text", () => {
    const found = []
    const text = messages.contentText([{ type: "text", text: "read " }, { type: "file", file: { filename: "../report.pdf", file_data: pdf } }], found)
    expect(text).toBe("read [file: attached file report.pdf]")
    expect(found).toEqual([{ name: "report.pdf", mimeType: "application/pdf", base64: Buffer.from(PDF).toString("base64") }])
    const again = messages.contentText([{ type: "file", file: { filename: "report.pdf", file_data: pdf } }], found)
    expect(again).toBe("[file: attached file 2_report.pdf]")
    expect(messages.contentText([{ type: "file", file: { filename: "report.pdf", file_data: pdf } }])).toBe("[file report.pdf]")
    expect(messages.contentText([{ type: "file", file: { file_data: "data:application/zip;base64,UEsDBA==" } }], [])).toBe("[file]")
  })

  test("addresses on this machine or its network count as private", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "localhost"])
      expect([ip, files.privateAddress(ip)]).toEqual([ip, true])
    for (const ip of ["93.184.216.34", "8.8.8.8", "198.18.0.100", "2606:4700::1111", "[2001:4860:4860::8888]"]) expect([ip, files.privateAddress(ip)]).toEqual([ip, false])
  })

  test("an image given by address is downloaded, its kind read from its bytes", async () => {
    const got = await files.download("https://img.example/a", { resolve, fetch: async () => served(PNG, { "content-type": "application/octet-stream" }) })
    expect(got.mimeType).toBe("image/png")
    expect([...got.bytes]).toEqual([...PNG])
  })

  test("only http(s) addresses away from this machine and its network are downloaded", async () => {
    let fetched = 0
    const fetch = async () => (fetched++, served(PNG))
    for (const url of ["file:///etc/passwd", "ftp://img.example/a.png", "http://localhost/a.png", "http://app.localhost/a.png", "http://127.0.0.1/a.png", "http://[::1]/a.png", "http://169.254.169.254/latest", "http://inside.example/a.png", "http://both.example/a.png"])
      await expect(files.download(url, { resolve, fetch })).rejects.toThrow()
    expect(fetched).toBe(0)
  })

  test("a redirect is checked again before it is followed", async () => {
    const asked = []
    const fetch = async (url) => (asked.push(String(url)), String(url).includes("img.example") ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } }) : served(PNG))
    await expect(files.download("https://img.example/a", { resolve, fetch })).rejects.toThrow(/network/)
    expect(asked).toEqual(["https://img.example/a"])
    const ok = async (url) => (String(url).includes("/a") ? new Response(null, { status: 301, headers: { location: "/b.png" } }) : served(PNG))
    expect((await files.download("https://img.example/a", { resolve, fetch: ok })).mimeType).toBe("image/png")
  })

  test("more than 10 MB, or something that is not an image, is not taken", async () => {
    const big = new Uint8Array(files.REMOTE_MAX_BYTES + 1)
    big.set(PNG)
    await expect(files.download("https://img.example/a", { resolve, fetch: async () => served(big) })).rejects.toThrow(/10 MB/)
    const unsized = () => new Response(new ReadableStream({ start: (c) => (c.enqueue(big), c.close()) }), { headers: { "content-type": "image/png" } })
    await expect(files.download("https://img.example/a", { resolve, fetch: async () => unsized() })).rejects.toThrow(/10 MB/)
    await expect(files.download("https://img.example/a", { resolve, fetch: async () => served("<html>", { "content-type": "text/html" }) })).rejects.toThrow(/attached/)
    await expect(files.download("https://img.example/a", { resolve, fetch: async () => served(PDF), accept: files.isImage })).rejects.toThrow(/attached/)
    await expect(files.download("https://img.example/a", { resolve, fetch: async () => served("", {}, 404) })).rejects.toThrow(/404/)
  })

  describe("in what is sent", () => {
    const cfg = settings({})
    const uploaded = []
    const send = (provider, content, download) => {
      const turn = prepare({ model: "smart", messages: [{ role: "user", content }] }, cfg, "t")
      const session = _internal.upstream.sessionFromAuth({ idToken: "x", wsHost: "h", quickProvider: provider }, cfg)
      return _internal.compose(turn, {
        auth: {},
        cfg,
        session,
        thread: null,
        threadId: "00000000-0000-0000-0000-000000000000",
        download,
        upload: async (_, file) => (uploaded.push(file), { type: file.mimeType.startsWith("image/") ? "image" : "file", name: file.name }),
      })
    }

    test("an image given by address goes as an attachment; one that cannot be had stays an address", async () => {
      const download = async (url) => {
        if (url.includes("gone")) throw new Error("HTTP 404")
        return { mimeType: "image/png", bytes: PNG }
      }
      const content = [{ type: "text", text: "compare " }, { type: "image_url", image_url: { url: "https://img.example/a.png" } }, { type: "image_url", image_url: "https://img.example/gone.png" }]
      const out = await send("social", content, download)
      expect(out.input.prompt).toBe("compare [image: attached file image_1.png][image: https://img.example/gone.png]")
      expect(out.input.attachments).toEqual([{ type: "image", name: "image_1.png" }])
      expect([...uploaded.at(-1).bytes]).toEqual([...PNG])
    })

    test("a file given by address is downloaded under its own name", async () => {
      const out = await send("social", [{ type: "file", file: { file_url: "https://docs.example/q3%20plan.pdf" } }], async () => ({ mimeType: "application/pdf", bytes: PDF }))
      expect(out.input.prompt).toBe("[file: attached file q3 plan.pdf]")
      expect(uploaded.at(-1)).toMatchObject({ name: "q3 plan.pdf", mimeType: "application/pdf" })
    })

    test("a Gateway account downloads nothing and attaches nothing", async () => {
      let downloads = 0
      const content = [{ type: "image_url", image_url: { url: "https://img.example/a.png" } }, { type: "file", file: { filename: "r.pdf", file_data: pdf } }]
      const out = await send("gateway", content, async () => (downloads++, { mimeType: "image/png", bytes: PNG }))
      expect(downloads).toBe(0)
      expect(out.input.attachments).toBeUndefined()
      expect(out.input.prompt).toBe("[image: https://img.example/a.png][file r.pdf]")
    })
  })
})
