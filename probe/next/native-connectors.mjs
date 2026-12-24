#!/usr/bin/env node
/**
 * DSH 0.3 native Connectors / mcp-manager integration.
 *
 * Native `@deepseek-ai/dsh-mcp-manager/server` rows are visible with mcpManager status and are
 * read-only here: Connectors owns writes, credentials and OAuth. Legacy client rows stay editable
 * as the fallback. Native `toolLoading: on-demand` is host-owned, and its dynamic loader tool is
 * never maskable or movable by tool-hub's own lazy controls.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const distRoot = process.env.TOOL_HUB_DIST ?? join(process.cwd(), 'dist')
const load = async (...parts) => import(pathToFileURL(join(distRoot, ...parts)).href)
const { emptyState } = await load('core', 'state.js')
const { isHostMcpLoader, isReservedToolName, maskable } = await load('core', 'tool-names.js')
const { readToolInventory } = await load('core', 'tool-inventory.js')
const mcp = await load('domains', 'mcp.js')
const { resolveSwitchTargets } = await load('domains', 'sessions.js')
const toolSurface = await load('domains', 'tool-surface.js')
const { toolSurfaceDomain } = toolSurface
const { buildSnapshot } = await load('host', 'snapshot.js')

const NATIVE = '@deepseek-ai/dsh-mcp-manager/server'
const LEGACY = '@deepseek-ai/dsh-mcp-client'
const PATCH = [
  '- insert:',
  '    - id: mcp-server-native',
  '      name: "@deepseek-ai/dsh-mcp-manager/server"',
  '      config:',
  '        serverName: native-one',
  '        transport: streamable-http',
  '        url: https://native.example/mcp',
  '        env:',
  '          API_KEY: ${credential:MCP_NATIVE_KEY}',
  '        toolLoading: on-demand',
  '    - id: tool-hub-mcp-legacy',
  '      name: "@deepseek-ai/dsh-mcp-client"',
  '      config:',
  '        serverName: legacy-one',
  '        transport: stdio',
  '        command: node',
  '        args:',
  '          - server.mjs',
  '- id: mcp',
  '  name: "@deepseek-ai/dsh-mcp-manager"',
  '  config:',
  '    servers: {}',
  '',
].join('\n')

let passed = 0
const failures = []
async function check(name, run) {
  try {
    const detail = await run()
    passed += 1
    console.log('PASS ' + name + (detail === undefined ? '' : '  ' + detail))
  }
  catch (error) {
    failures.push(name + ': ' + (error instanceof Error ? error.stack ?? error.message : String(error)))
    console.log('FAIL ' + failures.at(-1).split('\n')[0])
  }
}

const root = await mkdtemp(join(tmpdir(), 'tool-hub-native-'))
const savedEnv = {}
for (const key of ['DSH_HOME', 'TOOL_HUB_STATE_FILE', 'TOOL_HUB_SKILL_ROOTS', 'TOOL_HUB_WORKSPACES']) savedEnv[key] = process.env[key]

try {
  const profile = join(root, 'profile')
  await mkdir(profile, { recursive: true })
  const patch = join(profile, 'cordis.patch.yml')
  await writeFile(patch, PATCH, 'utf8')
  process.env.DSH_HOME = join(root, 'home')
  process.env.TOOL_HUB_STATE_FILE = join(root, 'home', 'tool-hub', 'state.json')
  process.env.TOOL_HUB_SKILL_ROOTS = join(root, 'no-skills')
  process.env.TOOL_HUB_WORKSPACES = '-'
  await mkdir(process.env.DSH_HOME, { recursive: true })

  const loaderRows = [
    { entryId: 'include:mcp-server-native', moduleName: NATIVE, patchId: 'mcp-server-native', name: 'native-one', enabled: true, readOnlyReason: null, fiberPhase: 'active' },
    { entryId: 'tool-hub-mcp-legacy', moduleName: LEGACY, patchId: 'tool-hub-mcp-legacy', name: 'legacy-one', enabled: true, readOnlyReason: null, fiberPhase: 'active' },
  ]
  const manager = {
    rows: [
      { name: 'native-one', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1234 } },
      { name: 'native-two', configured: true, status: { state: 'waiting-authorization', reason: 'denied', lastError: 'sign in to continue' } },
      { name: 'gone', configured: false, status: { state: 'failed', reason: 'cleanup' } },
      { name: 'broken', configured: true, status: { state: 'failed', reason: 'load', lastError: 'bad command' } },
    ],
    list() {
      assert.equal(this, manager, 'mcpManager.list receiver')
      return this.rows
    },
  }
  const connectors = { watchServers() {}, saveServer() {} }
  const pluginManager = {
    async listPlugins() { return loaderRows },
    async listBundles() { return [] },
    async setPluginEnabled() { return { application: 'applied', warnings: [] } },
  }
  const services = { profileContext: { dir: profile }, mcpManager: manager, connectors, pluginManager }
  const env = () => ({
    state: emptyState(),
    services: { get: name => services[name] },
    save: async () => null,
    log: () => {},
    now: () => Date.now(),
  })
  const call = async (op, payload, target = mcpEnv) => {
    try { return await target.handlers[op](payload, env()) }
    catch (error) { return { ok: false, code: error?.code, message: String(error?.message ?? error) } }
  }
  const mcpEnv = mcp.createMcpDomain()

  await check('parse: native manager/server rows are MCP rows, bare manager is not', () => {
    const rows = mcp.parseMcpRows(PATCH)
    assert.deepEqual(rows.map(row => [row.id, row.moduleName]), [
      ['mcp-server-native', NATIVE],
      ['tool-hub-mcp-legacy', LEGACY],
    ])
    assert.equal(mcp.isMcpServerModule(NATIVE), true)
    assert.equal(mcp.isMcpServerModule(LEGACY), true)
    assert.equal(mcp.isMcpServerModule('@deepseek-ai/dsh-mcp-manager'), false)
    return rows.map(row => row.id).join(', ')
  })

  await check('merge: native rows are read-only with on-demand flag; legacy rows stay editable', () => {
    const normalized = loaderRows.map(row => ({ id: row.entryId, moduleName: row.moduleName, patchId: row.patchId, enabled: row.enabled, manageable: row.readOnlyReason === null }))
    const merged = mcp.mergeMcpRows(mcp.parseMcpRows(PATCH), normalized)
    const native = merged.find(row => row.patchId === 'mcp-server-native')
    const legacy = merged.find(row => row.patchId === 'tool-hub-mcp-legacy')
    assert.equal(native.moduleName, NATIVE)
    assert.equal(native.native, true)
    assert.equal(native.toolLoading, 'on-demand')
    assert.equal(native.editable, false)
    assert.equal(native.manageable, true, 'whole-row switch remains available through pluginManager')
    assert.equal(native.readOnlyReason, 'managed by native Connectors')
    assert.deepEqual(native.secretKeys, { env: ['API_KEY'], headers: [] })
    assert.equal(native.config.env.API_KEY, '', 'credential template values are masked')
    assert.equal(legacy.moduleName, LEGACY)
    assert.equal(legacy.native, false)
    assert.equal(legacy.toolLoading, 'eager')
    assert.equal(legacy.editable, true)
    assert.equal(legacy.readOnlyReason, null)
    const leftover = mcp.mergeMcpRows([], [{ id: 'orphan-native', moduleName: NATIVE, patchId: 'missing-native-row', enabled: true, manageable: false }])[0]
    assert.equal(leftover.native, true)
    assert.equal(leftover.editable, false)
    return 'native readonly, legacy editable'
  })

  await check('status: availability and summaries come from bound native services', () => {
    assert.deepEqual(mcp.nativeMcpAvailability({ get: name => services[name] }), { manager: true, connectors: true })
    assert.deepEqual(mcp.nativeMcpAvailability({}), { manager: false, connectors: false })
    const statuses = mcp.readNativeMcpStatuses({ get: name => services[name] })
    assert.deepEqual(statuses.get('native-one'), { state: 'connected', toolCount: 2, connectedAt: 1234 })
    assert.equal(statuses.get('native-two').state, 'waiting-authorization')
    assert.equal(statuses.get('native-two').lastError, 'sign in to continue')
    assert.equal(statuses.get('gone').reason, 'cleanup')
    assert.equal(statuses.get('gone').lastError, 'native MCP cleanup is incomplete')
    assert.equal(statuses.get('broken').lastError, 'bad command')
    assert.equal(mcp.readNativeMcpStatuses({ mcpManager: { list() { throw new Error('offline') } } }).size, 0)
    return statuses.size + ' states'
  })

  await check('mcp.list: native config and status join, legacy row keeps its shape', async () => {
    const listed = await call('mcp.list', {})
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.native, { manager: true, connectors: true })
    const native = listed.rows.find(row => row.patchId === 'mcp-server-native')
    const legacy = listed.rows.find(row => row.patchId === 'tool-hub-mcp-legacy')
    assert.equal(native.native, true)
    assert.equal(native.editable, false)
    assert.equal(native.toolLoading, 'on-demand')
    assert.deepEqual(native.nativeStatus, { state: 'connected', toolCount: 2, connectedAt: 1234 })
    assert.equal(legacy.native, false)
    assert.equal(legacy.editable, true)
    assert.equal('nativeStatus' in legacy, false)
    return 'joined native-one'
  })

  await check('write guards: native save/delete/rawSave/oauth refuse; raw read and whole-row toggle remain', async () => {
    const before = await readFile(patch, 'utf8')
    const save = await call('mcp.save', { id: 'mcp-server-native', config: { url: 'https://changed.invalid/mcp' } })
    const remove = await call('mcp.delete', { id: 'mcp-server-native', occurrence: 0 })
    const rawSave = await call('mcp.rawSave', {
      id: 'mcp-server-native',
      occurrence: 0,
      text: PATCH.split('- insert:\n')[1].split('    - id: tool-hub-mcp-legacy')[0].split('\n').map(line => line.replace(/^    /, '')).slice(0, -1).join('\n') + '\n',
    })
    const oauth = await call('mcp.oauthStart', { id: 'mcp-server-native', occurrence: 0 })
    const create = await call('mcp.create', { config: { serverName: 'blocked-new', transport: 'stdio', command: 'node' } })
    for (const result of [save, remove, rawSave, oauth]) {
      assert.equal(result.ok, false)
      assert.equal(result.code, 'native-managed')
    }
    assert.equal(create.ok, false)
    assert.equal(create.code, 'native-connectors')
    assert.equal(await readFile(patch, 'utf8'), before, 'refused writes changed nothing')
    const raw = await call('mcp.raw', { id: 'mcp-server-native', occurrence: 0 })
    assert.equal(raw.ok, true)
    assert.ok(raw.text.includes(NATIVE))
    const switched = await call('toggle', { kind: 'plugin', id: 'include:mcp-server-native', enabled: false }, (await load('domains', 'plugins.js')).pluginsDomain())
    assert.equal(switched.ok, true)
    assert.equal(switched.application, 'applied')
    return '4 native writes refused, raw read + pluginManager toggle allowed'
  })

  await check('fallback create: without native Connectors a legacy row can still be created', async () => {
    delete services.pluginManager
    delete services.connectors
    try {
      const created = await call('mcp.create', { config: { serverName: 'legacy-fallback', transport: 'stdio', command: 'node' } })
      assert.equal(created.ok, true, JSON.stringify(created))
      assert.equal(created.created, true)
      assert.ok((await readFile(patch, 'utf8')).includes('tool-hub-mcp-legacy-fallback'))
      return created.id
    }
    finally {
      services.connectors = connectors
      services.pluginManager = pluginManager
      await writeFile(patch, PATCH, 'utf8')
    }
  })

  await check('dynamic protection: host loader cannot enter masks, groups, switches or own lazy', async () => {
    const loader = 'mcp__native-one__load_tools'
    assert.equal(isHostMcpLoader(loader), true)
    assert.equal(isHostMcpLoader('mcp__native-one__alpha'), false)
    assert.equal(isHostMcpLoader('mcp__bad.server__load_tools'), false)
    assert.equal(isReservedToolName(loader), true)
    assert.deepEqual(maskable([loader, 'mcp__native-one__alpha', 'run_code']), ['mcp__native-one__alpha'])
    assert.deepEqual(resolveSwitchTargets([loader, 'mcp__native-one__alpha'], new Set([loader, 'mcp__native-one__alpha']), [], 'all'), { names: ['mcp__native-one__alpha'], label: 'all' })
    const inventory = readToolInventory({ getAll() { return [{ name: loader }, { name: 'mcp__native-one__alpha' }, { name: 'bash' }] } })
    assert.deepEqual(inventory.restrictable, ['mcp__native-one__alpha', 'bash'])
    const surface = toolSurfaceDomain()
    const toggle = await call('tool.toggle', { name: loader, enabled: false }, surface)
    assert.equal(toggle.ok, false)
    assert.equal(toggle.code, 'reserved-tool')
    const save = await call('tool.save', { deny: [loader] }, surface)
    assert.equal(save.code, 'reserved-tool')
    const lazySet = await call('lazy.set', { server: 'native-one', on: true }, surface)
    assert.equal(lazySet.code, 'host-on-demand')
    const lazyLoad = await call('lazy.load', { names: [loader], load: true }, surface)
    assert.equal(lazyLoad.code, 'host-on-demand')
    const eager = await call('lazy.set', { server: 'legacy-one', on: true }, surface)
    assert.deepEqual(eager.lazy, ['legacy-one'])
    return 'loader reserved for mask/toggle/lazy; eager legacy lazy still works'
  })

  await check('reconcile: stale lazy lists/loads/timestamps for host-managed server are removed, others preserved', () => {
    const state = emptyState()
    toolSurface.writeOpen(state, { s1: ['opened-group'] })
    toolSurface.changeLazy(state, { server: 'native-one', on: true }, [])
    toolSurface.changeLazy(state, { server: 'legacy-one', on: true }, [])
    toolSurface.changeLazy(state, { names: ['mcp__native-one__beta', 'mcp__legacy-one__alpha'], load: true }, [])
    toolSurface.changeLazy(state, { names: ['mcp__native-one__alpha', 'mcp__legacy-one__alpha'], load: true, sessionId: 's1' }, [])
    const before = toolSurface.readLazy(state)
    assert.deepEqual(before.servers, ['native-one', 'legacy-one'])
    assert.ok(before.loaded.includes('mcp__native-one__beta'))
    assert.ok(before.sessions.s1.includes('mcp__native-one__alpha'))
    assert.equal(toolSurface.clearHostManagedLazy(state, new Set(['native-one'])), true)
    const after = toolSurface.readLazy(state)
    assert.deepEqual(after.servers, ['legacy-one'])
    assert.deepEqual(after.loaded, ['mcp__legacy-one__alpha'])
    assert.deepEqual(after.sessions, { s1: ['mcp__legacy-one__alpha'] })
    assert.deepEqual(Object.keys(after.loadedAt).sort(), ['mcp__legacy-one__alpha', 's1\u0000mcp__legacy-one__alpha'])
    assert.deepEqual(toolSurface.readOpen(state), { s1: ['opened-group'] }, 'shared module open cache survives cleanup')
    assert.equal(toolSurface.clearHostManagedLazy(state, new Set(['native-one'])), false, 'second cleanup is a no-op')
    const stale = { servers: ['native-one', 'legacy-one'], loaded: [], sessions: {}, loadedAt: {} }
    assert.deepEqual(
      toolSurface.lazyDeny(stale, ['mcp__native-one__load_tools', 'mcp__native-one__alpha', 'mcp__legacy-one__alpha'], undefined, new Set(['native-one'])),
      ['mcp__legacy-one__alpha'],
      'defensive mask exclusion ignores stale state even before persistence cleanup',
    )
    return 'servers, global/session loads, timestamps cleared; unrelated server and open cache kept'
  })

  await check('lazy.set: stale state is persisted-cleared before host-on-demand refusal or explicit disable', async () => {
    const surface = toolSurfaceDomain()
    const makeEnv = state => {
      const saves = []
      const maskUpdates = []
      const control = {
        setHostManagedServers(names) { maskUpdates.push(['managed', [...names]]) },
        setLazy(lazy) { maskUpdates.push(['lazy', [...lazy.servers], [...lazy.loaded]]) },
      }
      return {
        saves,
        maskUpdates,
        env: { state, services: { get: name => name === 'toolHub.mask' ? control : name === 'profileContext' ? { dir: profile } : undefined }, save: async reason => { saves.push(reason); return null }, log: () => {}, now: () => Date.now() },
      }
    }
    const refusedState = emptyState()
    toolSurface.changeLazy(refusedState, { server: 'native-one', on: true }, [])
    toolSurface.changeLazy(refusedState, { names: ['mcp__native-one__alpha'], load: true }, [])
    const refused = makeEnv(refusedState)
    let refusal = null
    try { await surface.handlers['lazy.set']({ server: 'native-one', on: true }, refused.env) }
    catch (error) { refusal = error }
    assert.ok(refusal !== null, 'host-on-demand refusal still throws a coded DomainFailure')
    assert.equal(refusal.code, 'host-on-demand')
    assert.deepEqual(toolSurface.readLazy(refusedState), { servers: [], loaded: [], sessions: {}, loadedAt: {} })
    assert.deepEqual(refused.saves, ['lazy-host-managed'])
    assert.ok(refused.maskUpdates.some(update => update[0] === 'lazy' && update.length === 3 && update[1].length === 0 && update[2].length === 0))
    assert.ok(refused.maskUpdates.some(update => update[0] === 'managed' && update[1].join(',') === 'native-one'))
    const offState = emptyState()
    toolSurface.changeLazy(offState, { server: 'native-one', on: true }, [])
    const off = makeEnv(offState)
    const disabled = await surface.handlers['lazy.set']({ server: 'native-one', on: false }, off.env)
    assert.deepEqual(disabled.lazy, [])
    assert.deepEqual(toolSurface.readLazy(offState).servers, [])
    assert.deepEqual(off.saves, ['lazy-host-managed', 'lazy-set'])
    return 'on refused after cleanup; explicit off stays a valid cleanup path'
  })

  await check('snapshot: native row badges/status fields, editable legacy row, protected loader', async () => {
    const nativeTools = [
      { name: 'mcp__native-one__load_tools' },
      { name: 'mcp__native-one__alpha' },
      { name: 'mcp__legacy-one__alpha' },
      { name: 'bash' },
      { name: 'hub_tools' },
    ]
    const toolService = { getAll(scope) { assert.equal(this, toolService); assert.equal(scope, undefined); return nativeTools } }
    const state = emptyState()
    toolSurface.changeLazy(state, { server: 'native-one', on: true }, [])
    const saves = []
    const maskUpdates = []
    const maskControl = { setLazy(lazy) { maskUpdates.push([...lazy.servers]) } }
    const allServices = { ...services, tools: toolService, pluginManager, profileContext: { dir: profile }, 'toolHub.mask': maskControl }
    const snapshot = await buildSnapshot({
      env: { state, services: { get: name => allServices[name] }, save: async reason => { saves.push(reason); return null }, log: () => {}, now: () => 1700000000000 },
      registry: { list: () => [] },
    })
    assert.deepEqual(saves, ['lazy-host-managed'], 'snapshot fallback persists stale-state cleanup once')
    assert.deepEqual(toolSurface.readLazy(state), { servers: [], loaded: [], sessions: {}, loadedAt: {} })
    assert.deepEqual(maskUpdates.at(-1), [], 'mask control receives the cleaned lazy view')
    assert.deepEqual(snapshot.nativeMcp, { manager: true, connectors: true })
    const nativeRow = snapshot.plugins.find(row => row.id === 'include:mcp-server-native')
    assert.equal(nativeRow.mcp, true)
    assert.equal(nativeRow.role, 'mcp')
    assert.equal(nativeRow.mcpNative, true)
    assert.equal(nativeRow.mcpToolLoading, 'on-demand')
    assert.equal(nativeRow.mcpEditable, false)
    assert.equal(nativeRow.mcpReadOnlyReason, 'managed by native Connectors')
    assert.equal(nativeRow.mcpNativeStatus.state, 'connected')
    assert.equal(nativeRow.mcpNativeStatus.toolCount, 2)
    const legacyRow = snapshot.plugins.find(row => row.id === 'tool-hub-mcp-legacy')
    assert.equal(legacyRow.mcpNative, false)
    assert.equal(legacyRow.mcpToolLoading, 'eager')
    assert.equal(legacyRow.mcpEditable, true)
    assert.equal('mcpNativeStatus' in legacyRow, false)
    const rows = Object.fromEntries(snapshot.tools.map(row => [row.name, row]))
    assert.equal(rows['mcp__native-one__load_tools'].hostManaged, true)
    assert.equal(rows['mcp__native-one__load_tools'].fixed, true)
    assert.equal(rows['mcp__native-one__alpha'].hostManaged, false)
    assert.equal(rows['mcp__native-one__alpha'].fixed, false)
    assert.equal(rows['mcp__native-one__alpha'].lazyHidden, false, 'stale lazy state no longer hides late raw tools')
    assert.equal(rows['mcp__native-one__alpha'].effective, true)
    assert.equal(rows['mcp__legacy-one__alpha'].fixed, false)
    assert.equal(rows.hub_tools.fixed, true)
    return 'native status + readonly, stale lazy reconciled, legacy editable, only loader protected'
  })
} finally {
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`native connectors probe: ${failures.length} failed of ${passed + failures.length}`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`native connectors probe: ${passed} passed, 0 failed`)
