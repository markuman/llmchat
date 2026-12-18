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
})

test('corrupt values normalize safely and invalid network never stays open', () => {
	const settings = normalizeSettings({
		vm_enabled: '1',
		vm_memory_mib: '2048',
		vm_idle_minutes: -1,
		vm_network: 'allowlist',
		vm_wisp_url: 'https://not-wss.invalid',
		vm_network_allowlist: '',
	})
	assert.equal(settings.vm_enabled, false)
	assert.equal(settings.vm_memory_mib, 512)
	assert.equal(settings.vm_idle_minutes, 10)
	assert.equal(settings.vm_network, 'off')
})

test('wisp csp origin follows effective network mode, not only the url string', () => {
	const url = 'wss://wisp.invalid/socket'
	assert.equal(vmWispOrigin({ vm_enabled: true, vm_network: 'off', vm_wisp_url: url }), '')
	assert.equal(vmWispOrigin({ vm_enabled: false, vm_network: 'allowlist', vm_wisp_url: url }), '')
	assert.equal(vmWispOrigin({ vm_enabled: true, vm_network: 'allowlist', vm_wisp_url: url }), 'wss://wisp.invalid')
})

test('returning to the loaded WISP origin clears the reload requirement', async () => {
	setActivePinia(createPinia())
	const originA = 'wss://a.invalid/socket'
	const originB = 'wss://b.invalid/socket'
	harness.settings = {
		vm_enabled: true,
		vm_network: 'allowlist',
		vm_wisp_url: originA,
		vm_network_allowlist: 'example.org:443',
	}
	const store = useConfigStore()
	await store.saveSettings({ vm_wisp_url: originB })
	assert.equal(store.vmReloadRequired, true)
	await store.saveSettings({ vm_wisp_url: originA })
	assert.equal(store.vmReloadRequired, false)
})

test('a complete exact allowlist stays enabled while trick rules fail closed', () => {
	const valid = normalizeSettings({
		vm_network: 'allowlist',
		vm_wisp_url: 'wss://wisp.invalid/socket',
		vm_network_allowlist: 'example.org:443\nexample.net:80',
	})
	assert.equal(valid.vm_network, 'allowlist')
	for (const rule of ['127.0.0.1:443', '*.example.org:443', 'example.org:22', 'example.org:443\n']) {
		const settings = normalizeSettings({
			vm_network: 'allowlist',
			vm_wisp_url: 'wss://wisp.invalid/socket',
			vm_network_allowlist: rule,
		})
		assert.equal(settings.vm_network, 'off', rule)
	}
})
