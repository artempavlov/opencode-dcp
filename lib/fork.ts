import { createHash } from "node:crypto"
import { RefRegistry } from "./refs"
import { scanTranscript } from "./transcript/scan"
import type { WireMessage } from "./types"
import type { StateStore } from "./state/store"
import { createSessionState, type SessionState } from "./state/types"

export interface StoredMessage {
  id: string
  type: string
  content?: Array<{ type: string; id?: string; text?: string; executed?: boolean; state?: { status?: string; [key: string]: unknown }; [key: string]: unknown }>
  [key: string]: unknown
}

/** Address-only lowering for legacy positional system keys. Keep this narrow:
 * unknown history kinds or native checkpoints disable positional inheritance.
 * No provider payload is reconstructed or sent by this function.
 */
export function storedLayout(rows: StoredMessage[], legacyReasoning = false): WireMessage[] | undefined {
  const messages: WireMessage[] = []
  const user = (row: StoredMessage) => messages.push({ id: row.id, role: "user", content: [{ type: "text", text: "" }] })
  for (const row of rows) {
    switch (row.type) {
      case "idle": case "agent-switched": break
      case "system": messages.push({ role: "system", content: [{ type: "text", text: String(row.text ?? "") }] }); break
      case "user":
        if (row.text || (row.skills as Array<{ text?: string }> | undefined)?.some((skill) => skill.text) || (row.files as unknown[] | undefined)?.length) user(row)
        break
      case "synthetic": case "skill": case "location-switched": user(row); break
      case "assistant": {
        const parts = row.content ?? []
        // Empty reasoning may carry model-specific opaque state. Its visibility
        // cannot be inferred without the destination model, so refuse to guess.
        if (parts.some((part) => part.type === "reasoning" && !part.text &&
            [part.state, part.native].some((value) => value && typeof value === "object" && Object.keys(value).length))) return undefined
        const interrupted = parts.some((part) => part.type === "reasoning" && part.time && !(part.time as { completed?: number }).completed)
        if (parts.some((part) => part.type === "tool" || Boolean(part.text) &&
            !(legacyReasoning && part.type === "reasoning" && (row.error || interrupted)))) {
          messages.push({ id: row.id, role: "assistant", content: [{ type: "text", text: "" }] })
        }
        for (const part of parts) {
          if (part.type === "tool" && part.executed !== true && part.id &&
              (part.state?.status === "completed" || part.state?.status === "error")) {
            messages.push({ role: "tool", content: [{ type: "tool-result", id: part.id, name: "", result: { type: "text", value: "" } }] })
          }
        }
        break
      }
      default: return undefined
    }
  }
  return messages
}

export interface ForkInfo {
  sessionID: string
  boundary: { type: "before" | "through"; messageID: string }
}

/** Match copied, settled records by their complete payload, never by position.
 * The host changes message IDs, but keeps tool IDs and all other stored data.
 * Ambiguous duplicates and changed/missing records must remain uncompressed.
 */
export function forkKeyMap(parent: StoredMessage[], child: StoredMessage[], boundary: ForkInfo["boundary"], positionalKeys: string[] = [], wire?: WireMessage[]): Map<string, string> {
  const end = parent.findIndex((message) => message.id === boundary.messageID)
  if (end < 0) throw new Error("fork boundary no longer exists in parent history")
  const group = (messages: StoredMessage[]) => {
    const groups = new Map<string, StoredMessage[]>()
    for (const message of messages) {
      const { id: _, ...payload } = message
      const hash = createHash("sha256").update(JSON.stringify(payload, (_key, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)).digest("hex")
      groups.set(hash, [...(groups.get(hash) ?? []), message])
    }
    return groups
  }
  const source = group(parent.slice(0, end + (boundary.type === "through" ? 1 : 0)))
  const copies = group(child)
  const keys = new Map<string, string>()
  for (const [hash, originals] of source) {
    const matches = copies.get(hash)
    if (originals.length !== 1 || matches?.length !== 1) continue
    keys.set(`id:${originals[0]!.id}`, `id:${matches[0]!.id}`)
    for (const part of originals[0]!.content ?? []) {
      if (part.type === "tool" && part.id) keys.set(`tool:${part.id}`, `tool:${part.id}`)
    }
  }
  // System updates have no wire ID in V2. They were persisted as system#N,
  // unlike user/assistant IDs and tool call IDs. Derive BOTH layouts, then
  // require the exact stored system record to have a verified copied payload.
  const required = positionalKeys.filter((key) => key.startsWith("system#"))
  const layouts = [true, false].map((legacy) => ({ legacy, layout: storedLayout(parent, legacy) }))
  const sourceLayout = required.length ? layouts.find(({ layout }) => {
    if (!layout) return false
    const keys = new Set(scanTranscript(layout).keys)
    return required.every((key) => keys.has(key))
  }) : undefined
  const originalLayout = sourceLayout?.layout
  const candidates = sourceLayout ? [sourceLayout.legacy, !sourceLayout.legacy].map((legacy) => storedLayout(child, legacy)) : []
  const actualKeys = wire && scanTranscript(wire).keys
  const copiedLayout = candidates.find((layout) => layout && (!actualKeys ||
    JSON.stringify(scanTranscript(layout).keys) === JSON.stringify(actualKeys)))
  if (originalLayout && copiedLayout) {
    const originalSystems = parent.filter((row) => row.type === "system")
    const copiedSystems = child.filter((row) => row.type === "system")
    const originalKeys = scanTranscript(originalLayout).keys
    const copiedKeys = scanTranscript(copiedLayout).keys
    const positions = new Map<string, string>()
    let system = 0
    copiedLayout.forEach((message, index) => {
      if (message.role === "system") positions.set(`id:${copiedSystems[system++]!.id}`, copiedKeys[index]!)
    })
    system = 0
    originalLayout.forEach((message, index) => {
      if (message.role !== "system") return
      const sourceId = originalSystems[system++]!.id
      const copyId = keys.get(`id:${sourceId}`)
      const copiedKey = copyId && positions.get(copyId)
      if (copiedKey) keys.set(originalKeys[index]!, copiedKey)
    })
  }
  return keys
}

export function inheritForkState(parent: SessionState, sessionId: string, keys: ReadonlyMap<string, string>): SessionState {
  const state = createSessionState(sessionId)
  state.forkSource = parent.sessionId
  state.forkVersion = 2
  state.nextBlockId = parent.nextBlockId
  const retained = new Set<number>()
  for (const block of Object.values(parent.blocks)) {
    if (!block.coveredKeys.length || !block.coveredKeys.every((key) => keys.has(key))) continue
    const copy = structuredClone(block)
    copy.coveredKeys = block.coveredKeys.map((key) => keys.get(key)!)
    copy.anchorKey = keys.get(block.anchorKey) ?? "tail"
    copy.coveredToolIds = block.coveredToolIds.filter((id) => keys.has(`tool:${id}`))
    copy.active = false
    state.blocks[String(block.blockId)] = copy
  }
  const visited = new Set<number>()
  const visit = (id: number): void => {
    if (visited.has(id)) return
    visited.add(id)
    if (state.blocks[String(id)]) retained.add(id)
    else for (const child of parent.blocks[String(id)]?.consumedBlockIds ?? []) visit(child)
  }
  for (const id of parent.activeBlockIds) visit(id)
  state.activeBlockIds = [...retained]
  for (const block of Object.values(state.blocks)) block.active = retained.has(block.blockId)
  state.prunedTools = Object.fromEntries(Object.entries(parent.prunedTools).filter(([id]) => keys.has(`tool:${id}`)))
  state.pruneSeq = parent.pruneSeq
  state.pruneAckSeq = state.pruneSeq
  state.stats.compressRuns = Object.keys(state.blocks).length
  state.stats.totalPrunedTokens = Object.values(state.prunedTools).reduce((sum, value) => sum + value, 0)
  state.stats.recentCompressions = structuredClone(parent.stats.recentCompressions.filter((record) => state.blocks[String(record.blockId)]))
  return state
}

const hasEdits = (state: SessionState) => Boolean(state.forkSource || state.pruneSeq ||
  Object.keys(state.blocks).length || Object.keys(state.prunedTools).length)

/** Lazy recovery also covers missed fork events, old empty child state and nested forks.
 * Only the requested child is installed; ancestor snapshots are detached reads.
 */
export function createForkPreparation(deps: {
  store: StateStore
  getSession(id: string): Promise<{ fork?: ForkInfo }>
  getContext(id: string): Promise<StoredMessage[]>
}) {
  const checked = new Set<string>()
  const pending = new Map<string, Promise<void>>()
  const upgrades = new Map<string, SessionState>()
  const sameEdits = (a: SessionState, b: SessionState) => a.pruneSeq === b.pruneSeq && a.nextBlockId === b.nextBlockId &&
    JSON.stringify(a.blocks) === JSON.stringify(b.blocks) && JSON.stringify(a.prunedTools) === JSON.stringify(b.prunedTools)
  const resolve = async (id: string, ancestry: Set<string>, wire?: WireMessage[]): Promise<SessionState | undefined> => {
    if (ancestry.has(id) || ancestry.size >= 32) throw new Error("cyclic or excessively deep fork ancestry")
    const state = await deps.store.snapshot(id)
    const legacyImport = state?.forkSource && !state.forkVersion
    if (state && hasEdits(state) && !legacyImport) return state
    const { fork } = await deps.getSession(id)
    if (!fork) return state
    const lineage = new Set(ancestry).add(id)
    const parent = await resolve(fork.sessionID, lineage)
    if (!parent) return undefined
    const [originals, copies] = await Promise.all([deps.getContext(fork.sessionID), deps.getContext(id)])
    if (legacyImport) {
      const previous = inheritForkState(parent, id, forkKeyMap(originals, copies, fork.boundary))
      if (!sameEdits(state, previous)) return state
      upgrades.set(id, state)
    }
    const positionalKeys = Object.values(parent.blocks).flatMap((block) => block.coveredKeys)
    return inheritForkState(parent, id, forkKeyMap(originals, copies, fork.boundary, positionalKeys, wire))
  }
  return async (id: string, wire?: WireMessage[]): Promise<void> => {
    if (checked.has(id)) return
    const inflight = pending.get(id)
    if (inflight) return inflight
    const work = (async () => {
      const state = await resolve(id, new Set(), wire)
      if (state?.forkSource) {
        const runtime = await deps.store.ensure(id)
        // Never replace independent pruning done while ancestor reads were pending.
        const previous = upgrades.get(id)
        if (!hasEdits(runtime.state) || previous && !runtime.state.forkVersion && sameEdits(runtime.state, previous)) {
          runtime.state = state
          runtime.refs = RefRegistry.from(state.refs)
          await deps.store.persist(id)
        }
      }
      checked.add(id)
    })()
    pending.set(id, work)
    try { await work } finally { pending.delete(id); upgrades.delete(id) }
  }
}
