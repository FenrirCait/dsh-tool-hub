import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { HostEnv } from '../shared/contract.js'
import type { Registry } from '../core/registry.js'
import { stateFile } from '../core/io.js'
import { applySettingsDefaults, normalizeSettings, settingsFields } from '../core/settings.js'
import { readToolInventory } from '../core/tool-inventory.js'
import { normalizeGroups } from '../domains/groups.js'
import { normalizePresets } from '../domains/presets.js'
import { listBundles, listPluginRows, withInstalledBundles } from '../domains/plugins.js'
import { listSkills, skillRoots } from '../domains/skills.js'
import {
  attachNativeMcpStatuses,
  MCP_MODULE,
  mcpRowsByEntryId,
  mergeMcpRows,
  nativeMcpAvailability,
  parseMcpRows,
  patchPathFor,
  readNativeMcpStatuses,
  type McpServerRow,
} from '../domains/mcp.js'
import { scanPatchBlocks } from '../core/patch-blocks.js'
import { readMode } from '../domains/scenes.js'
import { clearHostManagedLazy, readLazy, serverOf, toolDenyReasons, type PresetDenySource, type ToolDenyReason } from '../domains/tool-surface.js'
import type { GroupRecord } from '../domains/groups.js'
import type { ExtensionStatus } from './extensions.js'
import type { SkillVisibilityRegistry } from './skill-visibility.js'

export interface SnapshotDeps {
  env: HostEnv
  registry: Registry
  fresh?: boolean
  history?: () => Promise<unknown[]>
  /** The build's extension rows; the client renders them in the Extensions view. */
  extensions?: ExtensionStatus[]
  /** Optional external skill-visibility provider; null/absent means the feature is off. */
  skillVisibility?: SkillVisibilityRegistry
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/**
 * The package version this build came from: read once from the package.json above dist/, then
 * cached. A missing or malformed manifest reads as 'unknown' — a snapshot never fails over a label.
 */
let pluginVersionCache: string | null = null

async function pluginVersion(): Promise<string> {
  if (pluginVersionCache !== null) return pluginVersionCache
  let version = 'unknown'
  try {
    const manifest = asRecord(JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as unknown)
    if (typeof manifest.version === 'string' && manifest.version.trim() !== '') version = manifest.version
  }
  catch {
    version = 'unknown'
  }
  pluginVersionCache = version
  return version
}

interface SessionOptionRow {
  id: string
  title: string
  updatedAt?: number
}

let sessionCache: { at: number; rows: SessionOptionRow[] } = { at: 0, rows: [] }

/**
 * Session titles from this profile's projection cache: the one place a readable title is cheap
 * to read. The directory follows DSH_HOME (never the real user home when a profile overrides it);
 * a sandbox must not list the host profile's sessions.
 */
async function cachedSessionOptions(): Promise<SessionOptionRow[]> {
  if (Date.now() - sessionCache.at < 10_000) return sessionCache.rows
  const configuredHome = process.env.DSH_HOME?.trim() ?? ''
  const dir = join(configuredHome === '' ? join(homedir(), '.dsh') : configuredHome, 'storages', 'session_projcache', 'sessions')
  const rows: SessionOptionRow[] = []
  try {
    const names = (await readdir(dir)).filter(name => name.endsWith('.json'))
    const dated: Array<{ name: string; mtime: number }> = []
    for (const name of names) {
      try {
        dated.push({ name, mtime: Number((await stat(join(dir, name))).mtimeMs) })
      }
      catch {
        /* a cache file that vanished between readdir and stat is skipped */
      }
    }
    const newest = dated.sort((left, right) => right.mtime - left.mtime).slice(0, 120)
    for (const item of newest) {
      try {
        const record = JSON.parse(await readFile(join(dir, item.name), 'utf8')) as { record?: { rows?: { title?: { val?: unknown } } } }
        const raw = record?.record?.rows?.title?.val
        const title = typeof raw === 'string' ? raw : ''
        const id = item.name.slice(0, -'.json'.length)
        // User-visible sessions use the `session-` prefix; subagent children are bare UUIDs
        // (confirmed against session.v4 headers: origin=subagent, delegationDepth=1).
        if (!id.startsWith('session-')) continue
        rows.push({ id, title: title === '' ? id : title, updatedAt: item.mtime })
      }
      catch {
        /* a half-written cache file is skipped, not fatal */
      }
    }
  }
  catch {
    /* no projection cache on this host */
  }
  sessionCache = { at: Date.now(), rows }
  return rows
}

/** Known sessions: the host's list when it answers, plus ids the state already mentions. */
async function sessionOptions(env: HostEnv): Promise<SessionOptionRow[]> {
  const out = new Map<string, SessionOptionRow>()
  const add = (id: unknown, title?: unknown, updatedAt?: unknown): void => {
    if (typeof id !== 'string' || id.trim() === '') return
    const key = id.trim()
    const label = typeof title === 'string' && title.trim() !== '' ? title.trim() : id
    const existing = out.get(key)
    if (existing === undefined) {
      out.set(key, { id: key, title: label, ...(typeof updatedAt === 'number' ? { updatedAt } : {}) })
      return
    }
    // A live row may only carry an id before the title projection is read. Let the richer label win.
    if (label !== id && (existing.title === existing.id || existing.title === existing.id.trim())) existing.title = label
    if (typeof updatedAt === 'number' && (existing.updatedAt === undefined || updatedAt > existing.updatedAt)) existing.updatedAt = updatedAt
  }
  const addRow = (item: unknown): void => {
    const row = asRecord(item)
    const header = asRecord(row.header)
    const origin = typeof row.origin === 'string' ? row.origin : typeof header.origin === 'string' ? header.origin : ''
    const depth = typeof row.delegationDepth === 'number' ? row.delegationDepth : typeof header.delegationDepth === 'number' ? header.delegationDepth : 0
    if (origin === 'subagent' || depth > 0) return
    add(
      row.id ?? row.sessionId ?? header.id,
      row.title ?? row.name ?? header.title,
      row.updatedAt ?? row.lastActiveAt ?? header.updatedAt,
    )
  }
  try {
    const service = env.services.get('sessions') as { list?: unknown } | undefined
    const list = service?.list
    let raw: unknown = null
    if (list !== null && typeof list === 'object' && typeof (list as { getSnapshot?: unknown }).getSnapshot === 'function') {
      raw = (list as { getSnapshot: () => unknown }).getSnapshot()
    }
    else if (typeof list === 'function') {
      // Tool services are context-bound: detaching the method drops its receiver on current DSH.
      raw = await (list as (this: unknown) => unknown).call(service)
    }
    const record = asRecord(raw)
    const ids = Array.isArray(record.ids) ? record.ids : []
    const byId = asRecord(record.byId)
    for (const id of ids) {
      const row = asRecord(byId[String(id)])
      addRow({ ...row, ...(row.id === undefined && row.sessionId === undefined ? { id } : {}) })
    }
    const rows = Array.isArray(raw) ? raw : record.sessions
    if (Array.isArray(rows)) {
      for (const item of rows) addRow(item)
    }
  }
  catch {
    /* a host without a session list still gets the ids the state knows */
  }
  for (const row of await cachedSessionOptions()) add(row.id, row.title, row.updatedAt)
  for (const id of Object.keys(env.state.sessions)) add(id)
  for (const id of Object.keys(readLazy(env.state).sessions)) add(id)
  return [...out.values()].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || left.id.localeCompare(right.id))
}

function maskInfo(env: HostEnv): unknown {
  try {
    const mask = env.services.get('toolHub.mask') as { info?: () => unknown } | undefined
    if (typeof mask?.info !== 'function') return { available: false, mounted: 0, deny: [], sessions: [], problems: [] }
    const info = mask.info()
    return info !== null && typeof info === 'object' ? { available: true, ...info } : { available: true, mounted: 0, deny: [], sessions: [], problems: [] }
  }
  catch {
    return { available: false, mounted: 0, deny: [], sessions: [], problems: [] }
  }
}

function settingsSchema(registry: Registry): unknown[] {
  const modules = registry.list()
  return settingsFields(modules).map(({ key, field }) => ({ ...field, key }))
}

/**
 * The tool rows the panel toggles: known names, live deny list, lazy servers, and why each row is
 * missing. The reasons come from tool-surface's own layer reader (the merge sources plus the preset
 * policy that lands in the install mask), so the badge cannot describe a gate the mask lacks.
 */
function toolRows(
  env: HostEnv,
  groups: readonly GroupRecord[],
  presets: readonly PresetDenySource[],
  hostOnDemand: ReadonlySet<string> = new Set(),
): Array<{ name: string; enabled: boolean; server: string | null; lazy: boolean; lazyHidden: boolean; effective: boolean; fixed: boolean; hostManaged: boolean; denyReasons: ToolDenyReason[] }> {
  // Current DSH lists a native root through getAll(); older hosts expose view()/definitions().
  // The helper prefers the current API and keeps the saved deny names visible either way.
  const inventory = readToolInventory(env.services.get('tools'))
  const names = [...new Set([...inventory.allNames, ...env.state.toolDeny])]
  const restrictable = new Set(inventory.restrictable)
  const mcpNames = new Set(names.filter(name => name.startsWith('mcp__')))
  const deny = new Set(env.state.toolDeny)
  const lazy = readLazy(env.state)
  const lazyServers = new Set(lazy.servers)
  const loaded = new Set(lazy.loaded)
  const reasons = toolDenyReasons({ state: env.state, groups, presets, known: names })
  return names.sort().map(name => {
    const server = serverOf(name)
    const lazyServer = server !== null && lazyServers.has(server)
    const lazyHidden = lazyServer && !loaded.has(name)
    // DSH's native on-demand loader is the only callable door into the host's raw tools.
    const hostManaged = server !== null && hostOnDemand.has(server) && name === 'mcp__' + server + '__load_tools'
    return {
      name,
      enabled: !deny.has(name),
      server,
      lazy: lazyServer,
      lazyHidden,
      effective: !deny.has(name) && !lazyHidden,
      fixed: hostManaged || (inventory.mode === 'modern' ? !restrictable.has(name) : !restrictable.has(name) && !mcpNames.has(name)),
      hostManaged,
      denyReasons: reasons.get(name) ?? [],
    }
  })
}

/** Patch rows with no loader entry still belong in the MCP view; they are read/write patch rows, not loader toggles. */
export function patchOnlyMcpPlugins(rows: McpServerRow[]) {
  return rows.filter(row => row.entryId === null).map(row => ({
    kind: 'plugin' as const,
    id: 'mcp:' + row.patchId + ':' + String(row.occurrence),
    name: row.name,
    moduleName: row.moduleName,
    description: '',
    descriptionSource: '' as const,
    enabled: false,
    phase: null,
    patchId: null,
    readOnlyReason: row.readOnlyReason ?? 'patch-only MCP row',
    manageable: false,
    mcp: true,
    mcpPatchId: row.patchId,
    mcpOccurrence: row.occurrence,
    mcpEditable: row.editable,
    mcpManagedBy: row.managedBy,
    mcpReadOnlyReason: row.readOnlyReason,
    mcpNative: row.native,
    mcpToolLoading: row.toolLoading,
    ...(row.native ? { mcpNativeStatus: row.nativeStatus ?? null } : {}),
    config: row.config,
    secretKeys: row.secretKeys,
    transport: row.transport,
    command: row.command,
    url: row.url,
    self: false,
    official: false,
    builtinUi: false,
    role: 'mcp' as const,
    surface: null,
  }))
}

/**
 * One read for the whole panel. Domains own their readers; this file only arranges the answer in
 * the shape the client normalises, so no view has to know where a field came from.
 */
export async function buildSnapshot(deps: SnapshotDeps): Promise<Record<string, unknown>> {
  const { env, registry } = deps
  const fresh = deps.fresh === true
  const [basePlugins, bundles, skills] = await Promise.all([
    listPluginRows(env, fresh),
    listBundles(env, fresh),
    listSkills(env),
  ])
  const modules = registry.list()
  const settings = normalizeSettings(applySettingsDefaults(env.state.settings, modules), modules)
  const mode = readMode(env.state)
  const roots = skillRoots(env)
  const patch = patchPathFor(env)
  let patchText: string | null = null
  let patchError: string | null = null
  if (patch !== null) {
    try {
      patchText = await readFile(patch, 'utf8')
    }
    catch (error) {
      // A profile without a patch file is a valid empty MCP config; mcp.create can initialize it.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') patchText = ''
      else patchError = (error as Error).message
    }
  }
  // Managed blocks belong to other panels; the client shows their foreign rows without touching them.
  const patchInfo = patch === null
    ? { path: null, rows: 0, blocks: [], unclosed: [], foreignTotal: 0 }
    : patchText === null
      ? { path: patch, rows: 0, blocks: [], unclosed: [], error: patchError ?? 'unreadable' }
      : { path: patch, ...scanPatchBlocks(patchText.replace(/\r\n?/g, '\n')) }
  const loaderRows = basePlugins.filter(row => row.mcp === true).map(row => ({
    id: row.id,
    moduleName: row.moduleName === '' ? MCP_MODULE : row.moduleName,
    patchId: row.patchId,
    enabled: row.enabled,
    manageable: row.manageable,
  }))
  const mcpRows = patchText === null
    ? []
    : attachNativeMcpStatuses(mergeMcpRows(parseMcpRows(patchText), loaderRows), env.services)
  const nativeStatuses = readNativeMcpStatuses(env.services)
  const mcpById = mcpRowsByEntryId(mcpRows)
  const enriched = basePlugins.map(row => {
    if (row.mcp !== true) return row
    const merged = mcpById.get(row.id)
    if (merged === undefined) {
      if (row.mcpNative !== true) return row
      return {
        ...row,
        mcpNative: true,
        mcpEditable: false,
        mcpReadOnlyReason: 'not a profile patch row',
        mcpNativeStatus: nativeStatuses.get(row.name) ?? null,
      }
    }
    return {
      ...row,
      name: merged.name,
      mcpPatchId: merged.patchId,
      mcpOccurrence: merged.occurrence,
      mcpEditable: merged.editable,
      mcpManagedBy: merged.managedBy,
      mcpNative: merged.native,
      mcpToolLoading: merged.toolLoading,
      ...(merged.native ? { mcpNativeStatus: merged.nativeStatus ?? null } : {}),
      manageable: row.manageable && merged.managedBy === null,
      readOnlyReason: merged.managedBy === null ? row.readOnlyReason : (row.readOnlyReason ?? 'managed-block:' + merged.managedBy),
      mcpReadOnlyReason: merged.readOnlyReason,
      config: merged.config,
      secretKeys: merged.secretKeys,
      transport: merged.transport,
      command: merged.command,
      url: merged.url,
    }
  })
  const home = process.env.DSH_HOME?.trim() || dirname(dirname(stateFile())) || homedir()
  // The tool rows and the groups view read the same normalized lists, so normalize once per read.
  const groups = normalizeGroups(env.state.groups)
  const presets = normalizePresets(env.state.presets)

  const installedBundles = withInstalledBundles([...enriched, ...patchOnlyMcpPlugins(mcpRows)], bundles.rows)
  const plugins = installedBundles.plugins
  const hostOnDemand = new Set(mcpRows.filter(row => row.toolLoading === 'on-demand').map(row => row.name))
  // Fallback for a profile edited outside tool-hub: even if no tools/change reached the runtime,
  // a snapshot must not advertise stale lazy servers or leave the mask enforcing them.
  if (clearHostManagedLazy(env.state, hostOnDemand)) {
    try {
      await env.save('lazy-host-managed')
    }
    catch (error) {
      env.log('warn', '[tool-hub] failed to persist host-managed lazy cleanup: ' + String((error as Error)?.message ?? error))
    }
    const mask = env.services.get('toolHub.mask') as { setLazy?: (lazy: ReturnType<typeof readLazy>, known: readonly string[] | null) => void } | undefined
    const port = env.services.get('toolHub.surface') as { known?: () => string[] | null } | undefined
    mask?.setLazy?.(readLazy(env.state), port?.known?.() ?? null)
  }
  const tools = toolRows(env, groups, presets, hostOnDemand)
  const configuredMcp = new Set(mcpRows.map(row => row.name))
  const externalMcp = [...new Set(tools.map(row => row.server).filter((name): name is string => name !== null && !configuredMcp.has(name)))].sort()
  const lazyServers = readLazy(env.state).servers
  const nativeMcp = nativeMcpAvailability(env.services)

  return {
    plugins,
    skills,
    bundles: installedBundles.bundles,
    bundleError: bundles.error,
    groups,
    // Drawers are part of state but were never in the snapshot; the groups view needs names.
    collections: Array.isArray(env.state.collections) ? env.state.collections : [],
    presets: Object.fromEntries(presets.map(preset => [preset.name, {
      plugin: preset.enabled.plugin,
      skill: preset.enabled.skill,
      tool: preset.enabled.tool,
      ...(preset.toolPolicy === undefined ? {} : { toolPolicy: preset.toolPolicy }),
    }])),
    tools,
    externalMcp,
    lazyServers,
    nativeMcp,
    sessions: env.state.sessions,
    sessionList: await sessionOptions(env),
    scene: {
      mode: mode === null ? null : mode.name,
      since: mode?.at ?? null,
      names: Object.keys(env.state.scenes).sort(),
      scenes: env.state.scenes,
    },
    settings,
    settingsSchema: settingsSchema(registry),
    paths: {
      home,
      state: stateFile(),
      patch,
      skillRoots: roots.map(root => root.dir),
      skills: roots.map(root => ({ id: root.id, label: root.label, dir: root.dir, scope: root.scope, workspace: root.workspace ?? null })),
    },
    limits: { bulk: 100 },
    mcpError: patchError,
    history: deps.history === undefined ? [] : await deps.history(),
    extensions: deps.extensions ?? [],
    skillVisibility: deps.skillVisibility === undefined
      ? { provider: null, available: false, canSet: false, rows: [], error: null }
      : await deps.skillVisibility.snapshot(),
    patchInfo,
    mask: maskInfo(env),
    // What this host is, not what it manages: the version it was built from and the runtime under it.
    meta: {
      pluginVersion: await pluginVersion(),
      node: process.version,
      platform: process.platform,
      pid: process.pid,
    },
    fetchedAt: Date.now(),
  }
}
