import { createHash } from "node:crypto"
import { RefRegistry } from "./refs"
import type { StateStore } from "./state/store"
import { createSessionState, type SessionState } from "./state/types"

export interface StoredMessage {
  id: string
  type: string
  content?: Array<{ type: string; id?: string }>
  [key: string]: unknown
}

export interface ForkInfo {
  sessionID: string
  boundary: { type: "before" | "through"; messageID: string }
}

/** Match copied, settled records by their complete payload, never by position.
 * The host changes message IDs, but keeps tool IDs and all other stored data.
 * Ambiguous duplicates and changed/missing records must remain uncompressed.
 */
export function forkKeyMap(parent: StoredMessage[], child: StoredMessage[], boundary: ForkInfo["boundary"]): Map<string, string> {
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
  return keys
}

export function inheritForkState(parent: SessionState, sessionId: string, keys: ReadonlyMap<string, string>): SessionState {
  const state = createSessionState(sessionId)
  state.forkSource = parent.sessionId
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
  const resolve = async (id: string, ancestry: Set<string>): Promise<SessionState | undefined> => {
    if (ancestry.has(id) || ancestry.size >= 32) throw new Error("cyclic or excessively deep fork ancestry")
    const state = await deps.store.snapshot(id)
    if (state && hasEdits(state)) return state
    const { fork } = await deps.getSession(id)
    if (!fork) return state
    const lineage = new Set(ancestry).add(id)
    const parent = await resolve(fork.sessionID, lineage)
    if (!parent) return undefined
    const [originals, copies] = await Promise.all([deps.getContext(fork.sessionID), deps.getContext(id)])
    return inheritForkState(parent, id, forkKeyMap(originals, copies, fork.boundary))
  }
  return async (id: string): Promise<void> => {
    if (checked.has(id)) return
    const inflight = pending.get(id)
    if (inflight) return inflight
    const work = (async () => {
      const state = await resolve(id, new Set())
      if (state?.forkSource) {
        const runtime = await deps.store.ensure(id)
        // Never replace independent pruning done while ancestor reads were pending.
        if (!hasEdits(runtime.state)) {
          runtime.state = state
          runtime.refs = RefRegistry.from(state.refs)
          await deps.store.persist(id)
        }
      }
      checked.add(id)
    })()
    pending.set(id, work)
    try { await work } finally { pending.delete(id) }
  }
}
