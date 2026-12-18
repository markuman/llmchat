/** Run: node --test src/services/config.test.js
 * Per-key settings defaults and fail-closed VM network normalization.
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const stubs = {
	'@nextcloud/initial-state': 'export const loadState = (app, key, fallback) => fallback',
	'../services/api.js': 'export const api = {}',
	'../services/mcp.js': 'export const invalidate = () => {}',
}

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

const { normalizeSettings, VM_SETTING_DEFAULTS } = await import('../store/config.js')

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
