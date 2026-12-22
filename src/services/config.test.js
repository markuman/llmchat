/** Run: node --test src/services/config.test.js
 * Per-key settings defaults and fail-closed VM network normalization.
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const harness = { settings: {}, updates: [] }
const stubs = {
	'@nextcloud/initial-state': 'export const loadState = (app, key, fallback) => key === \'settings\' ? globalThis.__vmConfigHarness.settings : fallback',
	'../services/api.js': 'export const api = { updateSettings: async (patch) => { globalThis.__vmConfigHarness.updates.push(patch); return { ...globalThis.__vmConfigHarness.settings, ...patch } } }',
	'../services/mcp.js': 'export const invalidate = () => {}',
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
