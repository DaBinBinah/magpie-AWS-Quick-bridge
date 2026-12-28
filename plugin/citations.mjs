// Amazon Quick closes some answers with the links its app draws as source
// cards: <sources>[title](mem://…)</sources>. Outside the app they arrive as
// raw tags pointing nowhere, although it is asked to leave them out
// (messages.mjs). They are taken out of the text as it streams; the same tag
// in code, or with anything but links in it, is the answer's own and stays.
//
// Follows createSourcesStripper of httpdone's magpie-aws-quick (MIT, see
// LICENSES).

const OPEN = "<sources>"
const CLOSE = "</sources>"
const LINKS_ONLY = /^\s*(?:(?:[-*]|\d+\.)?\s*\[[^\]\n]*\]\([^)\s]+\)[\s,;]*)+$/
const LONGEST = 4096

// how much of the end of `text` may be the beginning of `tag`
function begun(text, tag) {
  for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) if (tag.startsWith(text.slice(-n))) return n
  return 0
}

export class SourcesFilter {
  constructor(onText) {
    this.onText = onText
    this.pending = ""
    this.fenced = false
  }

  #pass(count) {
    const text = this.pending.slice(0, count)
    this.pending = this.pending.slice(count)
    if ((text.split("```").length - 1) % 2) this.fenced = !this.fenced
    if (text) this.onText(text)
  }

  push(delta) {
    this.pending += delta
    for (;;) {
      const fence = this.pending.indexOf("```")
      const at = this.fenced ? -1 : this.pending.indexOf(OPEN)
      if (fence >= 0 && (at < 0 || fence < at)) {
        this.#pass(fence + 3)
        continue
      }
      if (at < 0) return this.#pass(this.pending.length - Math.max(begun(this.pending, "```"), this.fenced ? 0 : begun(this.pending, OPEN)))
      this.#pass(at)
      const end = this.pending.indexOf(CLOSE)
      if (end < 0) {
        if (this.pending.length < LONGEST) return
        this.#pass(OPEN.length)
      } else if (LINKS_ONLY.test(this.pending.slice(OPEN.length, end))) this.pending = this.pending.slice(end + CLOSE.length)
      else this.#pass(end + CLOSE.length)
    }
  }

  finish() {
    this.#pass(this.pending.length)
  }
}
