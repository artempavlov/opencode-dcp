import assert from "node:assert/strict"
import { test } from "node:test"
import { createForkPreparation, forkKeyMap, inheritForkState, storedLayout, type StoredMessage } from "../lib/fork"
import { applyCompressionBlocks } from "../lib/prune"
import { StateStore, applyCompression } from "../lib/state/store"
import { createSessionState, hydrateSessionState } from "../lib/state/types"
import { RefRegistry } from "../lib/refs"
import type { WireMessage } from "../lib/types"

const row = (id: string, text: string): StoredMessage => ({ id, type: "user", text })
const boundary = { type: "through" as const, messageID: "b" }
const parentRows = [row("a", "old corpus"), row("b", "later turn")]
const childRows = [row("copy-a", "old corpus"), row("copy-b", "later turn")]
function fixture() {
  const parent = createSessionState("parent")
  const refs = new RefRegistry()
  const block = (keys: string[], summary: string, consumedBlockIds: number[] = []) => applyCompression({
    state: parent, refs, topic: "fixture", summary, coveredKeys: keys, coveredToolIds: [],
    coveredTokens: 1000, consumedBlockIds, anchorKey: "tail",
  })
  block(["id:a"], "Safe summary")
  return { parent, block }
}
function harness() {
  const saved = new Map<string, unknown>()
  const storage = {
    async get(key: string) { return structuredClone(saved.get(key)) },
    async set(key: string, value: unknown) { saved.set(key, structuredClone(value)) },
    async remove(key: string) { saved.delete(key) },
  }
  const store = new StateStore(storage)
  return { saved, storage, store }
}

test("fork rekeys whole summaries and leaves originals, parent state and allocator intact", () => {
  const { parent } = fixture()
  const before = structuredClone(parent)
  const state = inheritForkState(parent, "child", forkKeyMap(parentRows, childRows, boundary))
  assert.deepEqual(state.blocks["1"]!.coveredKeys, ["id:copy-a"])
  assert.equal(state.nextBlockId, parent.nextBlockId)
  assert.equal(state.forkSource, "parent")
  const messages: WireMessage[] = childRows.map((m) => ({ id: m.id, role: "user", content: [{ type: "text", text: String(m.text) }] }))
  applyCompressionBlocks(state, messages, childRows.map((m) => `id:${m.id}`))
  assert.match(JSON.stringify(messages), /Safe summary/)
  assert.doesNotMatch(JSON.stringify(messages), /old corpus/)
  assert.deepEqual(parent, before)
  assert.equal(childRows[0]!.text, "old corpus")
})

test("fork inside a folded block restores whole children, never future or partial summaries", () => {
  const { parent, block } = fixture()
  block(["id:a", "id:b"], "Unsafe future summary", [1])
  const keys = forkKeyMap(parentRows, childRows.slice(0, 1), { type: "before", messageID: "b" })
  const state = inheritForkState(parent, "child", keys)
  assert.deepEqual(state.activeBlockIds, [1])
  assert.equal(state.blocks["2"], undefined)
  assert.equal(state.blocks["1"]!.active, true)
  assert.equal(parent.blocks["1"]!.active, false)
})

test("fork mapping rejects changed, ambiguous and out-of-boundary records", () => {
  const duplicate = row("duplicate", "old corpus")
  assert.equal(forkKeyMap([...parentRows, duplicate], childRows, boundary).size, 2)
  assert.equal(forkKeyMap(parentRows, [...childRows, duplicate], boundary).has("id:a"), false)
  assert.equal(forkKeyMap(parentRows, [row("copy-a", "edited"), childRows[1]!], boundary).has("id:a"), false)
  assert.equal(forkKeyMap(parentRows, childRows, { type: "before", messageID: "b" }).has("id:b"), false)
  assert.throws(() => forkKeyMap(parentRows, childRows, { type: "through", messageID: "missing" }), /boundary/)
})

test("tool-result keys and pruned output IDs survive only with a verified copied assistant", () => {
  const { parent, block } = fixture()
  const tool = { id: "assistant", type: "assistant", content: [{ type: "tool", id: "call_1", state: { status: "completed" } }] }
  const originals = [...parentRows, tool]
  const copies = [...childRows, { ...tool, id: "copy-assistant" }]
  parent.prunedTools = { call_1: 200, missing: 999 }
  block(["tool:call_1"], "tool summary")
  const state = inheritForkState(parent, "child", forkKeyMap(originals, copies, { type: "through", messageID: "assistant" }))
  assert.deepEqual(state.prunedTools, { call_1: 200 })
  assert.deepEqual(state.blocks["2"]!.coveredKeys, ["tool:call_1"])
  const partial = inheritForkState(parent, "child", forkKeyMap(originals, childRows, { type: "through", messageID: "assistant" }))
  assert.deepEqual(partial.prunedTools, {})
  assert.equal(partial.blocks["2"], undefined)
})

test("lazy preparation recovers already-failed empty forks, persists and does not reimport after a revert", async () => {
  const h = harness()
  const { parent } = fixture()
  h.saved.set("session/parent", parent)
  const empty = await h.store.ensure("child")
  empty.state.stats.dispatches = 1
  await h.store.persist("child")
  let reads = 0
  const prepare = createForkPreparation({ store: h.store,
    async getSession() { reads++; return { fork: { sessionID: "parent", boundary } } },
    async getContext(id) { return id === "parent" ? parentRows : childRows },
  })
  await Promise.all([prepare("child"), prepare("child")])
  assert.equal(reads, 1)
  assert.deepEqual(h.store.peek("child")!.state.activeBlockIds, [1])
  assert.deepEqual(h.saved.get("session/parent"), parent)
  await h.store.reconcile("child", [])
  const reloaded = new StateStore(h.storage)
  const again = createForkPreparation({ store: reloaded,
    async getSession() { throw new Error("must not reimport") }, async getContext() { throw new Error("must not read history") },
  })
  await again("child")
  assert.deepEqual((await reloaded.ensure("child")).state.activeBlockIds, [])
  assert.equal(hydrateSessionState(h.saved.get("session/child"), "child").forkSource, "parent")
})

test("nested fork inheritance uses detached ancestor snapshots", async () => {
  const h = harness()
  const { parent } = fixture()
  h.saved.set("session/parent", parent)
  const grandchild = [row("grand-a", "old corpus"), row("grand-b", "later turn")]
  const prepare = createForkPreparation({ store: h.store,
    async getSession(id) { return { fork: id === "grand" ? { sessionID: "child", boundary: { type: "through", messageID: "copy-b" } } : { sessionID: "parent", boundary } } },
    async getContext(id) { return id === "parent" ? parentRows : id === "child" ? childRows : grandchild },
  })
  await prepare("grand")
  assert.deepEqual(h.store.peek("grand")!.state.blocks["1"]!.coveredKeys, ["id:grand-a"])
  assert.equal(h.saved.has("session/child"), false)
  assert.equal(h.store.peek("parent"), undefined)
})

test("preparation preserves child-owned pruning and retries failed lookups", async () => {
  const h = harness()
  const { parent } = fixture()
  h.saved.set("session/parent", parent)
  let fail = true
  const prepare = createForkPreparation({ store: h.store,
    async getSession() { if (fail) throw new Error("temporary lookup failure"); return { fork: { sessionID: "parent", boundary } } },
    async getContext(id) { return id === "parent" ? parentRows : childRows },
  })
  await assert.rejects(prepare("child"), /temporary/)
  assert.equal(h.saved.has("session/child"), false)
  fail = false
  await prepare("child")
  const independent = await h.store.ensure("independent")
  independent.state.pruneSeq = 1
  await prepare("independent")
  assert.equal(independent.state.forkSource, undefined)
})

test("legacy system positions are remapped through verified records, including interrupted reasoning", () => {
  const originals: StoredMessage[] = [parentRows[0]!,
    { id: "interrupted", type: "assistant", error: { type: "aborted" }, content: [{ type: "reasoning", text: "unfinished", time: { created: 1 } }] },
    { id: "system", type: "system", text: "Copied instructions" }, parentRows[1]!]
  const copies = originals.map((row) => ({ ...row, id: `copy-${row.id}` }))
  const legacy = storedLayout(copies, true)!
  const modern = storedLayout(copies, false)!
  const old = forkKeyMap(originals, copies, boundary)
  assert.equal(old.has("system#1"), false)
  const keys = ["id:a", "system#1"]
  assert.equal(forkKeyMap(originals, copies, boundary, keys, legacy).get("system#1"), "system#1")
  assert.equal(forkKeyMap(originals, copies, boundary, keys, modern).get("system#1"), "system#2")
  const changed = copies.map((row) => row.type === "system" ? { ...row, text: "Different instructions" } : row)
  assert.equal(forkKeyMap(originals, changed, boundary, keys).has("system#1"), false)
  assert.equal(forkKeyMap(originals, copies, boundary, keys, []).has("system#1"), false)
  assert.equal(forkKeyMap(originals, copies, { type: "before", messageID: "system" }, keys).has("system#1"), false)
})

test("unknown history shapes cannot guess legacy system addresses", () => {
  assert.equal(storedLayout([{ id: "native", type: "compaction", status: "completed" }]), undefined)
  assert.equal(storedLayout([{ id: "opaque", type: "assistant", content: [{ type: "reasoning", text: "", state: { opaque: true } }] }]), undefined)
})

test("upgrade a fork.4 partial import only if the child still has exactly the imported edits", async () => {
  const h = harness()
  const { parent, block } = fixture()
  const originals = [parentRows[0]!, { id: "system", type: "system", text: "instructions" }, parentRows[1]!]
  const copies = originals.map((row) => ({ ...row, id: `copy-${row.id}` }))
  block(["id:a", "system#1"], "Full summary", [1])
  h.saved.set("session/parent", parent)
  const old = inheritForkState(parent, "child", forkKeyMap(originals, copies, boundary))
  delete old.forkVersion
  assert.deepEqual(old.activeBlockIds, [1])
  h.saved.set("session/child", old)
  const deps = { store: h.store,
    async getSession() { return { fork: { sessionID: "parent", boundary } } },
    async getContext(id: string) { return id === "parent" ? originals : copies },
  }
  await createForkPreparation(deps)("child", storedLayout(copies)!)
  assert.deepEqual(h.store.peek("child")!.state.activeBlockIds, [2])
  assert.equal(h.store.peek("child")!.state.forkVersion, 2)
  const edited = structuredClone(old)
  edited.sessionId = "edited"
  edited.pruneSeq++
  h.saved.set("session/edited", edited)
  await createForkPreparation(deps)("edited", storedLayout(copies)!)
  assert.deepEqual(h.store.peek("edited")!.state.activeBlockIds, [1])
  assert.equal(h.store.peek("edited")!.state.forkVersion, undefined)
  assert.deepEqual(h.saved.get("session/parent"), parent)
})
