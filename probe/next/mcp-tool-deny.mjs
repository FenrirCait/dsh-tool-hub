import assert from 'node:assert/strict'
import { mergeSurface } from '../../dist/domains/tool-surface.js'

const named = mergeSurface({ install: ['mcp__adobe-illustrator__list_meshes'], session: [], lazy: [], onDemand: [], known: [] })
assert.deepEqual(named.deny, ['mcp__adobe-illustrator__list_meshes'])
assert.deepEqual(named.unreachable, [])
const unknown = mergeSurface({ install: ['not_a_tool'], session: [], lazy: [], onDemand: [], known: [] })
assert.deepEqual(unknown.deny, [])
assert.deepEqual(unknown.unreachable, ['not_a_tool'])
console.log('PASS  MCP deny survives the root view; unknown names do not')
