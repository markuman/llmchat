/** Run: node --test src/services/config.test.js
 * Per-key settings defaults and fail-closed VM network normalization.
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const harness = { settings: {}, state: {}, updates: [], mcpServers: [] }
const STATE = 'globalThis.__vmConfigHarness'
const stubs = {
	'@nextcloud/initial-state': `export const loadState = (app, key, fallback) => key === 'settings' ? ${STATE}.settings : (${STATE}.state[key] ?? fallback)`,
	'../services/api.js': `export const api = {
		updateSettings: async (patch) => { ${STATE}.updates.push(patch); return { ...${STATE}.settings, ...patch } },
		listMcpServers: async () => ${STATE}.mcpServers,
		createMcpServer: async (payload) => {
			const server = { id: 99, ...payload }
			${STATE}.mcpServers = [...${STATE}.mcpServers, server]
			return server
		},
		updateMcpServer: async (id, payload) => {
			const server = { ...${STATE}.mcpServers.find((entry) => entry.id === id), ...payload }
			${STATE}.mcpServers = ${STATE}.mcpServers.map((entry) => entry.id === id ? server : entry)
			return server
		},
	}`,
	'../services/mcp.js': 'export const invalidate = () => {}; export const MCP_OAUTH_CHANNEL = "test"',
	'../services/vm.js': 'export const vmService = { configure: async () => {}, getState: () => ({ restart_required: false }) }',
	'./vm.js': 'export const useVmStore = () => ({ patch: () => {} })',
}
globalThis.__vmConfigHarness = harness

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (Object.hasOwn(stubs, specifier)) {
			return {
				url: `data:text/javascript;charset=utf-8,${encodeURIComponent(stubs[specifier])}`,
				shortCircuit: true,
			}
		}
		return nextResolve(specifier, context)
	},
})

const { normalizeSettings, vmWispOrigin, VM_SETTING_DEFAULTS, useConfigStore } = await import('../store/config.js')
const { createPinia, setActivePinia } = await import('pinia')

test('existing settings survive and every VM key receives its own default', () => {
	const settings = normalizeSettings({ compact_mode: true, searxng_url: 'https://search.invalid' })
	assert.equal(settings.compact_mode, true)
	assert.equal(settings.searxng_url, 'https://search.invalid')
	for (const [key, value] of Object.entries(VM_SETTING_DEFAULTS)) {
		assert.equal(settings[key], value)
	}
	assert.equal(Object.hasOwn(settings, 'vm_network_allowlist'), false)
})

test('corrupt values normalize safely and invalid network never stays open', () => {
	const settings = normalizeSettings({
		vm_enabled: '1',
		vm_memory_mib: '2048',
		vm_cpu_count: 3,
		vm_idle_minutes: -1,
		vm_network: 'wisp',
		vm_wisp_url: 'https://not-wss.invalid',
	})
	assert.equal(settings.vm_enabled, false)
	assert.equal(settings.vm_memory_mib, 512)
	assert.equal(settings.vm_cpu_count, 1)
	assert.equal(settings.vm_idle_minutes, 10)
	assert.equal(normalizeSettings({ vm_memory_mib: 4096, vm_cpu_count: 2 }).vm_memory_mib, 4096)
	assert.equal(normalizeSettings({ vm_memory_mib: 4096, vm_cpu_count: 2 }).vm_cpu_count, 2)
	assert.equal(normalizeSettings({ vm_memory_mib: 256 }).vm_memory_mib, 512)
	assert.equal(settings.vm_network, 'off')
})

test('wisp csp origin follows effective network mode, not only the url string', () => {
	const url = 'wss://wisp.invalid/socket'
	assert.equal(vmWispOrigin({ vm_enabled: true, vm_network: 'off', vm_wisp_url: url }), '')
	assert.equal(vmWispOrigin({ vm_enabled: false, vm_network: 'wisp', vm_wisp_url: url }), '')
	assert.equal(vmWispOrigin({ vm_enabled: true, vm_network: 'wisp', vm_wisp_url: url }), 'wss://wisp.invalid')
	assert.equal(vmWispOrigin({ vm_enabled: true, vm_network: 'allowlist', vm_wisp_url: url }), 'wss://wisp.invalid')
})

test('returning to the loaded WISP origin clears the reload requirement', async () => {
	setActivePinia(createPinia())
	const originA = 'wss://a.invalid/socket'
	const originB = 'wss://b.invalid/socket'
	harness.settings = {
		vm_enabled: true,
		vm_network: 'wisp',
		vm_wisp_url: originA,
	}
	const store = useConfigStore()
	await store.saveSettings({ vm_wisp_url: originB })
	assert.equal(store.vmReloadRequired, true)
	await store.saveSettings({ vm_wisp_url: originA })
	assert.equal(store.vmReloadRequired, false)
})

test('wisp needs only an endpoint; legacy rules are ignored and unknown modes fail closed', () => {
	const valid = normalizeSettings({
		vm_network: 'wisp',
		vm_wisp_url: 'wss://wisp.invalid/socket',
		vm_network_allowlist: 'example.org:443\n127.0.0.1:80',
	})
	assert.equal(valid.vm_network, 'wisp')
	assert.equal(Object.hasOwn(valid, 'vm_network_allowlist'), false)

	const legacy = normalizeSettings({
		vm_network: 'allowlist',
		vm_wisp_url: 'wss://wisp.invalid/socket',
		vm_network_allowlist: 'example.org:443',
	})
	assert.equal(legacy.vm_network, 'wisp')
	assert.equal(Object.hasOwn(legacy, 'vm_network_allowlist'), false)

	for (const network of ['open', 'ON', '', null]) {
		assert.equal(normalizeSettings({ vm_network: network, vm_wisp_url: 'wss://wisp.invalid' }).vm_network, 'off')
	}
	assert.equal(normalizeSettings({ vm_network: 'wisp', vm_wisp_url: '' }).vm_network, 'off')
})

test('only initial direct MCP clients are part of the loaded page CSP', () => {
	harness.settings = {}
	harness.state = {
		mcp_servers: [
			{ id: 1, url: 'http://127.0.0.1:39280/mcp', connection_mode: 'client' },
			{ id: 2, url: 'https://proxy.invalid/mcp', connection_mode: 'server' },
		],
	}
	setActivePinia(createPinia())
	const store = useConfigStore()

	assert.deepEqual(store.cspBaseUrls, ['http://127.0.0.1:39280/mcp'])
})

test('creating a proxy MCP server needs no reload, a direct client does', async () => {
	harness.settings = {}
	harness.state = {}
	harness.mcpServers = []
	setActivePinia(createPinia())
	const store = useConfigStore()

	await store.createMcpServer({ name: 'proxy', url: 'https://proxy.invalid/mcp', connection_mode: 'server' })
	assert.equal(store.reloadRequired, false)
	await store.createMcpServer({ name: 'direct', url: 'http://127.0.0.1:39280/mcp', connection_mode: 'client' })
	assert.equal(store.reloadRequired, true)
})

test('changing a direct MCP URL marks the loaded CSP as stale', async () => {
	const existing = { id: 1, name: 'direct', url: 'http://127.0.0.1:39280/mcp', connection_mode: 'client' }
	harness.settings = {}
	harness.state = { mcp_servers: [existing] }
	harness.mcpServers = [existing]
	setActivePinia(createPinia())
	const store = useConfigStore()

	await store.updateMcpServer(1, { url: 'http://127.0.0.1:39281/mcp', connection_mode: 'client' })
	assert.equal(store.reloadRequired, true)
})

test('a background reload discovers direct servers missing from the loaded CSP', async () => {
	harness.settings = {}
	harness.state = {}
	harness.mcpServers = []
	setActivePinia(createPinia())
	const store = useConfigStore()
	harness.mcpServers = [{ id: 2, url: 'http://127.0.0.1:39280/mcp', connection_mode: 'client' }]

	await store.reloadMcpServers()
	assert.equal(store.reloadRequired, true)
})
