#!/usr/bin/env node
/**
 * Contract probes for the DSH 0.3.0-rc.5 host surface tool-hub now targets.
 *
 * The older probes intentionally keep their historical view()/definitions() hosts to guard the
 * compatibility fallback. This file exercises the current shape with receiver-bound services:
 * tools.getAll(), restrict({deny}) for not-yet-registered names, WebServer auth:'required',
 * DSH_HOME-scoped session projections, and workspaceRegistry.list() using `this`.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const distRoot = process.env.TOOL_HUB_DIST ?? join(process.cwd(), 'dist')
const load = async (...parts) => import(pathToFileURL(join(distRoot, ...parts)).href)
const { readToolInventory, knownToolNamesFrom } = await load('core', 'tool-inventory.js')
const { emptyState } = await load('core', 'state.js')
const { skillRoots } = await load('domains', 'skills.js')
const { sessionsDomain } = await load('domains', 'sessions.js')
const { readToolDefinitions } = await load('domains', 'tool-surface.js')
const { createMcpDomain } = await load('domains', 'mcp.js')
const { buildSnapshot } = await load('host', 'snapshot.js')
const { attachToolMask, surfacePort, knownToolNames } = await load('host', 'tool-mask.js')
const { mountApi } = await load('host', 'routes.js')

let passed = 0
const failures = []
async function check(name, run) {
  try {
    const detail = await run()
    passed += 1
    console.log('PASS ' + name + (detail === undefined ? '' : '  ' + detail))
  }
  catch (error) {
    failures.push(name + ': ' + (error instanceof Error ? error.message : String(error)))
    console.log('FAIL ' + failures.at(-1))
  }
}

const root = await mkdtemp(join(tmpdir(), 'tool-hub-rc5-'))
const sandboxHome = join(root, 'sandbox-home')
const savedEnv = {}
for (const key of ['DSH_HOME', 'TOOL_HUB_STATE_FILE', 'TOOL_HUB_SKILL_ROOTS', 'TOOL_HUB_WORKSPACES']) savedEnv[key] = process.env[key]

try {
  // ── 1. inventory adapter: current API first, receiver intact ───────────────

  const modernDefinitions = [
    { name: 'hub_tools', parameters: { type: 'object', properties: {}, required: ['action'] } },
    { name: 'mcp__alpha__write', parameters: { type: 'object', properties: {} } },
    { name: 'bash', parameters: { type: 'object', properties: {} } },
    { name: 'run_code', parameters: { type: 'object', properties: {} } },
  ]
  const modernTools = {
    getAll(scope) {
      assert.equal(this, modernTools, 'getAll receiver')
      assert.equal(scope, undefined, 'unscoped inventory')
      return modernDefinitions
    },
    view() { throw new Error('legacy view must not win when getAll answers') },
  }

  await check('inventory: getAll is preferred and reserved doors stay fixed', () => {
    const inv = readToolInventory(modernTools)
    assert.equal(inv.mode, 'modern')
    assert.deepEqual(inv.known, ['hub_tools', 'mcp__alpha__write', 'bash', 'run_code'])
    assert.deepEqual(inv.restrictable, ['mcp__alpha__write', 'bash'])
    assert.equal(inv.definitions, modernDefinitions)
    assert.equal(inv.hasDefinitions, true)
    assert.deepEqual(knownToolNamesFrom(modernTools), inv.known)
    return inv.known.length + ' names'
  })

  await check('inventory: a temporarily unavailable root falls back to the legacy view', () => {
    const legacy = {
      getAll() { throw new Error('TOOL_REGISTRY_UNAVAILABLE') },
      view(scope) {
        assert.equal(this, legacy, 'view receiver')
        assert.equal(scope, undefined)
        return { knownNames: new Set(['legacy_one', 'run_code']), restrictableNames: new Set(['legacy_one']) }
      },
      definitions() {
        assert.equal(this, legacy, 'definitions receiver')
        return [{ name: 'legacy_one' }, { name: 'run_code' }]
      },
    }
    const inv = readToolInventory(legacy)
    assert.equal(inv.mode, 'legacy')
    assert.deepEqual(inv.known, ['legacy_one', 'run_code'])
    assert.deepEqual(inv.restrictable, ['legacy_one'])
    assert.equal(inv.hasDefinitions, true)
    assert.equal(readToolInventory({ view: () => { throw new Error('gone') } }).mode, 'none')
    return 'legacy fallback preserved'
  })

  // ── 2. snapshot rows, schema costs and session counts on current shape ─────

  const workspaceRegistry = {
    rows: [{ path: join(root, 'fixture-workspace'), title: 'Fixture' }],
    list() {
      if (this !== workspaceRegistry) throw new TypeError("Cannot read properties of undefined (reading 'requireState')")
      return this.rows
    },
  }
  const sessionService = {
    rows: [
      { id: 'session-live', header: { id: 'session-live', cwd: join(root, 'fixture-workspace') }, updatedAt: 111 },
      { id: 'child', header: { id: 'child', origin: 'subagent', delegationDepth: 1 } },
    ],
    list() {
      if (this !== sessionService) throw new TypeError("Cannot read properties of undefined (reading 'list')")
      return this.rows
    },
  }
  const tools = {
    getAll(scope) {
      if (this !== tools) throw new TypeError("Cannot read properties of undefined (reading 'callRoot')")
      return scope === undefined ? modernDefinitions : []
    },
  }
  const state = emptyState()
  state.toolDeny = ['mcp__alpha__saved']
  const env = {
    state,
    services: {
      get(name) {
        if (name === 'tools') return tools
        if (name === 'sessions') return sessionService
        if (name === 'workspaceRegistry') return workspaceRegistry
        if (name === 'pluginManager') return { listPlugins: async () => [], listBundles: async () => [] }
        return undefined
      },
    },
    save: async () => null,
    log: () => {},
    now: () => 1700000000000,
  }

  await check('snapshot: current getAll feeds tool rows and keeps saved deny names', async () => {
    process.env.DSH_HOME = sandboxHome
    process.env.TOOL_HUB_STATE_FILE = join(sandboxHome, 'tool-hub', 'state.json')
    process.env.TOOL_HUB_SKILL_ROOTS = join(root, 'no-global-skills')
    process.env.TOOL_HUB_WORKSPACES = '-'
    const cacheDir = join(sandboxHome, 'storages', 'session_projcache', 'sessions')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(join(cacheDir, 'session-live.json'), JSON.stringify({ version: 7, record: { rows: { title: { val: 'Fixture live title' } } } }), 'utf8')
    const snapshot = await buildSnapshot({ env, registry: { list: () => [] } })
    const byName = Object.fromEntries(snapshot.tools.map(row => [row.name, row]))
    assert.equal(snapshot.tools.length, 5, JSON.stringify(snapshot.tools.map(row => row.name)))
    assert.equal(byName.bash.fixed, false)
    assert.equal(byName.bash.effective, true)
    assert.equal(byName.hub_tools.fixed, true)
    assert.equal(byName.run_code.fixed, true)
    assert.equal(byName['mcp__alpha__write'].fixed, false)
    assert.equal(byName['mcp__alpha__saved'].enabled, false)
    assert.deepEqual(byName['mcp__alpha__saved'].denyReasons, ['install'])
    return snapshot.tools.map(row => row.name).join(', ')
  })

  await check('costs: readToolDefinitions uses getAll, including an empty catalog', async () => {
    assert.deepEqual(await readToolDefinitions({ get: () => tools }), modernDefinitions)
    const empty = { getAll(scope) { assert.equal(this, empty); assert.equal(scope, undefined); return [] } }
    assert.deepEqual(await readToolDefinitions({ get: () => empty }), [])
    await assert.rejects(() => readToolDefinitions({ get: () => ({}) }), error => error?.code === 'capability-missing')
    return '4 definitions + empty accepted + missing refused'
  })

  await check('session.summary counts current getAll names instead of zero', async () => {
    const domain = sessionsDomain()
    const summary = await domain.handlers['session.summary']({ sessionId: 'session-live' }, env)
    assert.equal(summary.total, 2)
    assert.equal(summary.enabled, 2)
    assert.equal(summary.fixed, 2)
    assert.equal(summary.disabled, 0)
    return `switchable=${summary.total} fixed=${summary.fixed}`
  })

  // ── 3. current per-agent mask: early deny names need no view() ─────────────

  const handlers = new Map()
  const restrictCalls = []
  let undoCount = 0
  const maskTools = {
    rootNames: ['hub_tools', 'mcp__alpha__x', 'bash', 'run_code'],
    getAll(scope) {
      if (this !== maskTools) throw new TypeError('mask getAll lost receiver')
      assert.equal(scope, undefined)
      return this.rootNames.map(name => ({ name }))
    },
    restrict(request) {
      if (this !== maskTools) throw new TypeError('restrict lost receiver')
      restrictCalls.push([...request.deny])
      for (const callback of handlers.get('tools/change') ?? []) callback({})
      return () => { undoCount += 1 }
    },
  }
  const maskCtx = {
    get(name) {
      if (name === 'tools') return maskTools
      if (name === 'agents') return { list: () => [] }
      if (name === 'logger') return { warn() {} }
      return undefined
    },
    on(event, callback) {
      const list = handlers.get(event) ?? []
      list.push(callback)
      handlers.set(event, list)
      return () => handlers.set(event, (handlers.get(event) ?? []).filter(item => item !== callback))
    },
  }
  await check('mask: restrict receives unknown future names, is idempotent, and lifts', async () => {
    const mask = attachToolMask(maskCtx, {})
    assert.deepEqual(knownToolNames(maskCtx), ['hub_tools', 'mcp__alpha__x', 'bash', 'run_code'])
    assert.deepEqual(surfacePort(mask).known(), maskTools.rootNames)
    const disposers = []
    const agent = {
      id: 'a1', session: { id: 's1' },
      ctx: {
        plugin(plugin) {
          const scope = {
            tools: maskTools,
            get: name => maskCtx.get(name),
            effect(fn) { disposers.push(fn()) },
          }
          plugin.apply(scope)
          return { dispose() { for (const off of disposers.splice(0)) off() } }
        },
      },
    }
    mask.setSessionDeny('s1', ['mcp__alpha__late'])
    mask.addLayer(['mcp__alpha__x'])
    mask.applyTo(agent)
    const expected = ['mcp__alpha__late', 'mcp__alpha__x']
    assert.equal(restrictCalls.at(-1).join(','), expected.join(','))
    const calls = restrictCalls.length
    mask.syncAll()
    mask.applyTo(agent)
    for (const callback of handlers.get('tools/change') ?? []) callback({})
    assert.equal(restrictCalls.length, calls, 'same signature must not re-restrict')
    const info = mask.info()
    assert.equal(info.mounted, 1)
    assert.deepEqual(info.problems, [])
    assert.deepEqual(info.deny, ['mcp__alpha__x'], 'installation layer')
    assert.deepEqual(info.sessions, [{ sessionId: 's1', deny: ['mcp__alpha__late'] }], 'session overlay')
    assert.deepEqual(restrictCalls.at(-1), expected, 'effective restrict includes the future session name')
    mask.dispose()
    assert.ok(undoCount >= 1, 'restriction lifted on dispose')
    return restrictCalls.length + ' restrict call(s), undo=' + undoCount
  })

  // ── 4. routes declare current auth; removed legacy gate reads as absent ────

  await check('routes: all four are auth:required and current hostRejection is a no-op', async () => {
    const registered = []
    const server = { register(route) { registered.push(route); return () => {} } }
    const { hostRejection } = await load('host', 'routes.js')
    const dispose = mountApi({ ctx: { get: name => name === 'webServer' ? server : undefined }, run: async () => ({ ok: true }) })
    assert.equal(registered.length, 4)
    assert.ok(registered.every(route => route.auth === 'required'), JSON.stringify(registered.map(route => route.auth)))
    const currentConnection = { admit() { return { kind: 'allow' } }, isTrustedRequest() { return true } }
    assert.equal(hostRejection({ get: () => currentConnection }, {}), undefined)
    dispose()
    return registered.map(route => route.path).join(', ')
  })

  // ── 5. workspaces are found through a receiver-bound registry ──────────────

  await check('workspaces: workspaceRegistry.list() loses nothing and legacy fallback still works', () => {
    delete process.env.TOOL_HUB_WORKSPACES
    delete process.env.TOOL_HUB_SKILL_ROOTS
    process.env.DSH_HOME = sandboxHome
    const svc = { workspaceRegistry }
    const roots = skillRoots({ services: { get: name => svc[name] } })
    const workspaceRoot = roots.find(item => item.scope === 'workspace')
    assert.ok(workspaceRoot, 'workspace root was discovered')
    assert.equal(workspaceRoot.workspace, resolve(workspaceRegistry.rows[0].path))
    assert.equal(workspaceRoot.dir, join(resolve(workspaceRegistry.rows[0].path), '.dsh', 'skills'))
    const legacyRows = [{ path: join(root, 'legacy-workspace') }]
    const legacy = { workspaces: { rows: legacyRows, list() { assert.equal(this, legacy.workspaces); return this.rows } } }
    const fallback = skillRoots({ services: { get: name => legacy[name] } }).filter(item => item.scope === 'workspace')
    assert.equal(fallback.length, 1)
    assert.equal(fallback[0].workspace, resolve(legacyRows[0].path))
    process.env.TOOL_HUB_WORKSPACES = '-'
    return workspaceRoot.id + ' + legacy fallback'
  })

  // ── 6. live session ids/titles stay inside the configured DSH_HOME ─────────

  await check('sessions: bound list + DSH_HOME projection title, subagents filtered', async () => {
    process.env.DSH_HOME = sandboxHome
    process.env.TOOL_HUB_STATE_FILE = join(sandboxHome, 'tool-hub', 'state.json')
    process.env.TOOL_HUB_WORKSPACES = '-'
    process.env.TOOL_HUB_SKILL_ROOTS = join(root, 'no-global-skills')
    const snapshot = await buildSnapshot({ env, registry: { list: () => [] } })
    assert.deepEqual(snapshot.sessionList.map(row => [row.id, row.title]), [['session-live', 'Fixture live title']])
    return snapshot.sessionList[0].title
  })

  // ── 7. MCP direct patch writes tolerate current HMR write stabilization ────

  await check('mcp: create verifies after the 2s rc.5 HMR stability window', async () => {
    const profile = join(root, 'mcp-profile')
    await mkdir(profile, { recursive: true })
    const patch = join(profile, 'cordis.patch.yml')
    await writeFile(patch, '[]\n', 'utf8')
    const rowId = 'tool-hub-mcp-hubtest'
    let firstPoll = null
    const saves = []
    const manager = {
      async listPlugins() {
        if (firstPoll === null) firstPoll = Date.now()
        // Mirrors the observed rc.5 default: Chokidar waits 2s for write stability, then
        // recomposition lists the disabled row. The old 1.5s verification budget rolled it back.
        return Date.now() - firstPoll >= 2300
          ? [{ entryId: 'include:' + rowId, patchId: rowId, moduleName: '@deepseek-ai/dsh-mcp-client', name: 'hubtest', enabled: false, fiberPhase: null }]
          : []
      },
    }
    const env = {
      state: emptyState(),
      services: {
        get(name) {
          if (name === 'profileContext') return { dir: profile }
          if (name === 'pluginManager') return manager
          return undefined
        },
      },
      save: async reason => { saves.push(reason); return null },
      log: () => {},
      now: () => Date.now(),
    }
    const domain = createMcpDomain()
    const started = Date.now()
    const created = await domain.handlers['mcp.create']({ config: { serverName: 'hubtest', transport: 'stdio', command: 'node', args: ['server.mjs'], failOnStartupError: true } }, env)
    const elapsed = Date.now() - started
    assert.equal(created.ok, true)
    assert.equal(created.verify.mode, 'host')
    assert.equal(created.verify.ok, true)
    assert.ok(elapsed >= 2300, 'handler returned before the simulated host listed the row: ' + elapsed + 'ms')
    assert.deepEqual(saves, ['mcp-write'])
    assert.ok((await readFile(patch, 'utf8')).includes('tool-hub-mcp-hubtest'))
    assert.equal(created.config.failOnStartupError, true)
    return elapsed + 'ms with delayed host'
  })
} finally {
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`DSH rc.5 compatibility probe: ${failures.length} failed of ${passed + failures.length}`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`DSH rc.5 compatibility probe: ${passed} passed, 0 failed`)
