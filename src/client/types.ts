/**
 * Shapes the panel reads off the hub snapshot.
 *
 * The host owns these fields; this file is the client's contract with it. Everything the
 * shell does not already depend on is optional, and api.ts normalises a partial answer into
 * HubSnapshot, so no view has to guard the same field twice.
 */
import type { Lang, TFunction } from './i18n.js'
import type { SettingsField } from '../shared/types.js'

/** What a row can be: the two kinds a group member or a preset entry may name. */
export type Kind = 'plugin' | 'skill'

/** Credential keys the host saw, values stay host-side. */
export interface SecretKeys {
  env: string[]
  headers: string[]
}

/** One loader entry, optionally decorated with the MCP config it came from. */
export interface BundleRow {
  name: string
  version?: string
  enabled: boolean
  official: boolean
  /** Plugin entry ids (PluginRow.id) installed by this bundle. */
  rows: string[]
}

export interface PluginRow {
  id: string
  name: string
  kind?: string
  moduleName?: string | null
  description?: string
  enabled: boolean
  /** Loader fiber phase, e.g. 'active' or 'pending'; null when the host cannot see it. */
  phase?: string | null
  patchId?: string | null
  manageable?: boolean
  readOnlyReason?: string | null
  self?: boolean
  official?: boolean
  builtinUi?: boolean
  mcp?: boolean
  mcpPatchId?: string | null
  mcpOccurrence?: number
  mcpEditable?: boolean
  mcpManagedBy?: string | null
  mcpReadOnlyReason?: string | null
  /** Native dsh-mcp-manager/server row: this panel shows it but Connectors owns its writes. */
  mcpNative?: boolean
  mcpToolLoading?: 'eager' | 'on-demand'
  mcpNativeStatus?: NativeMcpStatus | null
  transport?: string | null
  command?: string | null
  url?: string | null
  config?: Record<string, unknown> | null
  secretKeys?: SecretKeys
  root?: string | null
  /** Set on a synthetic row for an installed but disabled bundle. */
  bundleName?: string
}

/** One skill folder the host found under a configured root. */
export interface SkillVisibilityRow {
  name: string
  hidden: boolean
  modelInvocable: boolean
  source?: string
  provider?: string
}

/** Optional external model-visibility layer; absent on a host without a provider. */
export interface SkillVisibilitySnapshot {
  provider: string | null
  available: boolean
  canSet: boolean
  rows: SkillVisibilityRow[]
  error: string | null
}

export interface SkillRow {
  id: string
  name: string
  enabled: boolean
  rootId?: string
  root?: string | null
  description?: string
  /** 'dir' for a folder with SKILL.md, 'file' for a single markdown skill. */
  entry?: string
  packs?: number
}

export interface GroupMember {
  kind: string
  id: string
}

export interface CollectionRow {
  id: string
  name: string
}

export interface GroupRow {
  id: string
  name: string
  members: GroupMember[]
  /** On-demand groups keep their tools out of the model until opened for a session. */
  onDemand?: boolean
  /** Explicit tool names this group owns for on-demand masking. */
  tools?: string[]
  collection?: string | null
  enabled?: boolean
  /** Members listed in the group whose row no longer exists. */
  stale?: number
}

/** A saved set of enabled ids. */
export interface PresetRow {
  plugin?: string[]
  skill?: string[]
  tool?: string[]
  /** Present when the preset carries its own tool policy (G11). */
  toolPolicy?: { disabled: string[]; groups: Array<{ name: string; description: string; patterns: string[] }> }
}

export interface PatchBlockInfo {
  name: string
  beginLine: number
  endLine: number
  rows: string[]
  foreign: string[]
  known: boolean
}

export interface MaskInfo {
  available: boolean
  mounted: number
  deny: string[]
  sessions: Array<{ sessionId: string; deny: string[] }>
  problems: string[]
}

/** What the host says about itself: the build it runs and the runtime under it. */
export interface HostMeta {
  pluginVersion: string
  node: string
  platform: string
  pid: number
}

export interface PatchInfo {
  path: string | null
  rows: number
  blocks: PatchBlockInfo[]
  unclosed: string[]
  foreignTotal: number
}

export interface ExtensionViewRow {
  id: string
  title: { zh: string; en: string }
  kind: 'table' | 'list' | 'json'
  op: string
}

export interface ExtensionStatus {
  id: string
  name: { zh: string; en: string }
  version: string
  apiVersion: number
  dir: string
  enabled: boolean
  loaded: boolean
  error: string | null
  ops: string[]
  views: ExtensionViewRow[]
  /** Relative CSS files the extension declared. */
  styles?: string[]
  /** CSS text injected while the extension is loaded. */
  css?: string[]
  /** The manifest's description, when it declared one. */
  description?: { zh: string; en: string }
}

/** One row of the remote official pack catalog, matched against the local extension rows. */
export interface CompatPackRow {
  id: string
  name: { zh: string; en: string }
  version: string
  description?: { zh: string; en: string }
  fileCount: number
  /** The local copy's version; '' when the pack is not installed. */
  installedVersion: string
  /** The local copy's folder; '' when the pack is not installed. */
  installedDir: string
  /** True when the local copy is on and loaded. */
  enabled: boolean
  /** True when a local copy exists at a version other than the catalog's. */
  updateAvailable: boolean
}

/** What compat.index answers: the catalog rows plus where the document came from. */
export interface CompatIndex {
  packs: CompatPackRow[]
  source: 'index' | 'mirror' | 'cache'
  fetchedAt: string
  /** Packs the host refused while parsing the document, with the reason. */
  warnings: string[]
}

export interface HistoryEntry {
  at: string
  op: string
  detail: string
  ok: boolean
  audit: boolean
}

export interface SceneState {
  mode: string | null
  since: number | null
  names: string[]
  scenes: Record<string, unknown>
}

export interface SkillRootInfo {
  id: string
  label?: string
  dir?: string
  scope?: string
  workspace?: string | null
}

export interface SnapshotPaths {
  home?: string
  state?: string
  patch?: string | null
  skillRoots: string[]
  skills?: SkillRootInfo[]
}

/**
 * Why a tool row is out of the model view; the host computes each row's list.
 *
 * Stable values (src/domains/tool-surface.ts TOOL_DENY_REASONS owns the order): install is the
 * installation mask, scope a session/workspace/subagent rule, preset a preset tool policy that
 * wrote that mask, onDemand an unopened on-demand group, lazy an unloaded lazy server.
 */
export type ToolDenyReason = 'install' | 'scope' | 'preset' | 'onDemand' | 'lazy'

export interface ToolRow {
  name: string
  enabled: boolean
  server?: string | null
  lazy?: boolean
  /** On a lazy server and not loaded: present in the registry, absent from the model view. */
  lazyHidden?: boolean
  /** Installation mask is clear AND the tool is not lazy-hidden. */
  effective?: boolean
  /** Agent-scope registrations cannot be restricted; the panel shows them as fixed. */
  fixed?: boolean
  /** Host-owned native on-demand MCP loader; never maskable or lazy-movable by this panel. */
  hostManaged?: boolean
  /** The layers the host says hide this row, in its reporting order; empty when nothing does. */
  denyReasons?: ToolDenyReason[]
}

/** The normalised snapshot: arrays are always present, so a view can map without a guard. */
export interface HubSnapshot {
  plugins: PluginRow[]
  /** Installed bundles and their plugin entry ids; absent on an older host. */
  bundles: BundleRow[]
  bundleError?: string | null
  skills: SkillRow[]
  groups: GroupRow[]
  collections: CollectionRow[]
  presets: Record<string, PresetRow>
  tools: ToolRow[]
  sessions: Record<string, string[]>
  sessionList: Array<{ id: string; title: string; updatedAt?: number }>
  scene: SceneState
  paths: SnapshotPaths
  mcpError: string | null
  /** MCP server names seen in tools but absent from this profile's MCP rows. */
  externalMcp: string[]
  lazyServers: string[]
  /** Native MCP management surfaces detected on the host. */
  nativeMcp?: { manager: boolean; connectors: boolean }
  limits: { bulk: number } | null
  /** Declared settings values, flat keys like "settings.appearance.theme". */
  settings: Record<string, unknown>
  /** The declarations the Settings page renders; empty when the host is too old to send them. */
  settingsSchema: SettingsField[]
  /** Newest-first audit lines from the host dispatcher. */
  history: HistoryEntry[]
  /** Local extensions the host discovered, with load state and declared views. */
  extensions: ExtensionStatus[]
  /** Deep PTC or another external skill-visibility layer; absent on an older host. */
  skillVisibility?: SkillVisibilitySnapshot
  /** Managed blocks in the profile patch file, and the rows their owners do not own. */
  patchInfo: PatchInfo
  /** The per-agent tool mask: mounted agents, deny list and problems. */
  mask: MaskInfo
  /** The host's own version and runtime, shown on the Diagnostics page. */
  meta: HostMeta
  /** When this copy was read, used by the topbar to show staleness. */
  fetchedAt: number
}

/** Display-safe native MCP runtime status reported by dsh-mcp-manager. */
export interface NativeMcpStatus {
  state: string
  toolCount?: number
  attempt?: number
  maxAttempts?: number
  connectedAt?: number
  lastError?: string
  reason?: string
}

/** Confirmation text a dialog shows before a destructive op is sent. */
export interface ConfirmRequest {
  op: string
  payload: unknown
  title: string
  body: string
}

/** Sends one op and refreshes the snapshot on success; false means the op failed. */
/** What a write returns when the caller needs the host's answer, not just success. */
export interface RunOutcome {
  ok: boolean
  data?: unknown
  error?: string
}

export type RunOp = (op: string, payload?: unknown) => Promise<boolean>

export type RunDetailedOp = (op: string, payload?: unknown) => Promise<RunOutcome>

/** Props every view receives from the shell. */
export interface ViewProps {
  snapshot: HubSnapshot
  lang: Lang
  t: TFunction
  busy: string | null
  run: RunOp
  /** Same write path, but keeps the host payload so a view can render it. */
  runDetailed: RunDetailedOp
  reload: () => Promise<void>
  /** Official Plugins page navigation for handing native MCP rows to Connectors. */
  onOpenPlugins?: () => void
}
