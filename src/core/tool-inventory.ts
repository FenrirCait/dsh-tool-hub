/**
 * Read the live tool registry across DSH generations.
 *
 * DSH 0.2.3-alpha.2 replaced the old `tools.view()` / `tools.definitions()` shape with a
 * root-registry query: `tools.getAll(scope?)` returns ToolDefinition[] and `restrict({ deny })`
 * accepts inherited names, including names whose tools have not registered yet. Current DSH
 * (verified against 0.3.0-rc.5) has no `view` or `definitions` member.
 *
 * Current hosts are always read through `getAll()` first. The legacy reader remains only as a
 * fallback for hosts that still expose the old shape; callers never feature-detect on their own.
 */
import { maskable } from './tool-names.js'

export type ToolInventoryMode = 'modern' | 'legacy' | 'none'

export interface ToolInventory {
  mode: ToolInventoryMode
  /** Names the host reports before this panel's restrictions; current hosts: every root entry. */
  known: string[]
  /** Names a per-agent `restrict({ deny })` can hide. Reserved panel/PTC doors stay fixed. */
  restrictable: string[]
  definitions: unknown[]
  /** True when the host answered the definition query, including a valid empty list. */
  hasDefinitions: boolean
  /** Union of every name this read learned, in first-seen order. */
  allNames: string[]
}

const EMPTY: ToolInventory = { mode: 'none', known: [], restrictable: [], definitions: [], hasDefinitions: false, allNames: [] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function unique(names: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of names) {
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

/** Historical view payloads used arrays; some host versions returned Sets. Accept both. */
function namesOf(value: unknown): string[] | null {
  const raw: unknown[] | null = value instanceof Set
    ? [...value]
    : Array.isArray(value) ? value : null
  if (raw === null) return null
  return unique(raw.filter((name): name is string => typeof name === 'string').map(name => name.trim()))
}

function definitionNames(definitions: readonly unknown[]): string[] {
  return unique(definitions
    .map(entry => (isRecord(entry) && typeof entry.name === 'string' ? entry.name.trim() : ''))
    .filter(name => name !== ''))
}

function callDefinitions(tools: Record<string, unknown>, definitions: unknown): unknown[] | null {
  if (typeof definitions !== 'function') return null
  const call = definitions as (this: unknown, ...args: unknown[]) => unknown
  for (const args of [[undefined, undefined], [undefined], []]) {
    try {
      const list = call.apply(tools, args)
      if (Array.isArray(list)) return list
    }
    catch {
      // Older hosts disagreed about arity; try the next form before declaring the reader absent.
    }
  }
  return null
}

/**
 * One snapshot of the tools service. Never throws: a missing service, an unavailable root
 * registry, or a legacy reader that refuses all become `mode: 'none'`.
 *
 * Current hosts are authoritative about visibility: `getAll(undefined)` lists every entry its
 * native root offers, including entries added per Agent by AgentToolRegistry, and the unscoped
 * view is not changed by per-agent restrictions installed by this panel. The root can be missing
 * briefly during startup; callers retry on `tools/change`.
 */
export function readToolInventory(raw: unknown): ToolInventory {
  if (raw === null || (typeof raw !== 'object' && typeof raw !== 'function')) return EMPTY
  const tools = raw as Record<string, unknown>

  if (typeof tools.getAll === 'function') {
    try {
      const definitions = (tools.getAll as (scope?: unknown) => unknown).call(tools, undefined)
      if (Array.isArray(definitions)) {
        const known = definitionNames(definitions)
        return {
          mode: 'modern',
          known,
          restrictable: maskable(known),
          definitions,
          hasDefinitions: true,
          allNames: known,
        }
      }
    }
    catch {
      // No usable root yet (or a legacy object that merely reused the name): try the old shape.
    }
  }

  let view: Record<string, unknown> | null = null
  if (typeof tools.view === 'function') {
    try {
      const answer = (tools.view as (scope?: unknown) => unknown).call(tools, undefined)
      if (isRecord(answer)) view = answer
    }
    catch {
      // A throwing view is an absent view; definitions() may still answer.
    }
  }
  const definitions = callDefinitions(tools, tools.definitions)
  if (view === null && definitions === null) return EMPTY

  const fromViewKnown = namesOf(view?.knownNames)
  const fromViewRestrictable = namesOf(view?.restrictableNames)
  const fromDefinitions = definitions === null ? [] : definitionNames(definitions)
  const known = unique(fromViewKnown ?? fromViewRestrictable ?? fromDefinitions)
  const restrictable = fromViewRestrictable ?? []
  return {
    mode: 'legacy',
    known,
    restrictable,
    definitions: definitions ?? [],
    hasDefinitions: definitions !== null,
    allNames: unique([...known, ...restrictable, ...fromDefinitions]),
  }
}

/** Names for inventory/UI readers, or null when the host cannot enumerate tools at all. */
export function knownToolNamesFrom(raw: unknown): string[] | null {
  const inventory = readToolInventory(raw)
  return inventory.mode === 'none' ? null : inventory.known
}
