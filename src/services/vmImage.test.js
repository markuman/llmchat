/** Run: node --test src/services/vmImage.test.js */

/* eslint @stylistic/max-statements-per-line: off */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createVmImageLoader, loadVmImage, validateVmManifest, vmImageFingerprint } from './vmImage.js'

const encoder = new TextEncoder()
const MANIFEST_URL = 'https://cloud.example/apps/llmchat/assets/vm/manifest.json'

function manifest() {
	return {
		manifest_version: 1,
		sdk_version: '0.3.0-6a1d57d',
		sdk_module: { file: `sdk/${'e'.repeat(64)}/web.mjs`, bytes: 400, sha256: 'd'.repeat(64) },
		kernel_version: 'kernel-6a1d57d',
		base_version: 'base-test',
		abi_version: 7,
		disk_format: 'r4',
		migration: 'compatible',
		initial_r4: false,
		migration_policy: { type: 'compatible-image-update', kernel_changed: true, invalidate_snapshots: true },
		kernel: { file: 'kernel-abc.wasm', bytes: 100, sha256: 'a'.repeat(64) },
		image: {
			file: 'alpine-test.erofs',
			bytes: 200,
			sha256: 'b'.repeat(64),
			version: 'alpine-test',
			kw_distro: 'alpine',
			kw_image: 'alpine-test-image',
		},
		data_disk_template: { file: 'data-template.kwsparse', bytes: 3, sha256: 'c'.repeat(64) },
	}
}

function response(raw, status = 200) {
	const bytes = encoder.encode(typeof raw === 'string' ? raw : JSON.stringify(raw))
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: () => String(bytes.byteLength) },
		arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
	}
}

function deferred() {
	let resolve
	const promise = new Promise((res) => { resolve = res })
	return { promise, resolve }
}

test('manifest validates hashes and resolves every asset against the manifest origin', () => {
	const normalized = validateVmManifest(manifest(), MANIFEST_URL)
	assert.equal(normalized.sdk.url, `https://cloud.example/apps/llmchat/assets/vm/sdk/${'e'.repeat(64)}/web.mjs`)
	assert.equal(normalized.kernel.url, 'https://cloud.example/apps/llmchat/assets/vm/kernel-abc.wasm')
	assert.equal(normalized.image.kwDistro, 'alpine')
	assert.equal(normalized.dataDiskTemplate.bytes, 3)
	assert.equal(normalized.diskFormat, 'r4')
	assert.equal(vmImageFingerprint(normalized).kernelSha256, 'a'.repeat(64))
	assert.equal(vmImageFingerprint(normalized).abiVersion, '7')
	assert.equal(normalized.initialR4, false)
	assert.equal(normalized.migrationPolicy.type, 'compatible-image-update')
})

test('cross-origin assets, bad hashes and unknown disk formats fail closed', () => {
	const crossOrigin = manifest()
	crossOrigin.image.file = 'https://evil.example/image.erofs'
	assert.throws(() => validateVmManifest(crossOrigin, MANIFEST_URL), /same-origin/)
	const badHash = manifest()
	badHash.kernel.sha256 = 'A'.repeat(64)
	assert.throws(() => validateVmManifest(badHash, MANIFEST_URL), /sha256/)
	const oldDisk = manifest()
	oldDisk.disk_format = 'r3'
	assert.throws(() => validateVmManifest(oldDisk, MANIFEST_URL), /disk format/)
	const migration = manifest()
	migration.migration = 'new-disk-format'
	assert.equal(validateVmManifest(migration, MANIFEST_URL).migration, 'new-disk-format')
	const missingHistory = manifest()
	delete missingHistory.migration_policy
	assert.throws(() => validateVmManifest(missingHistory, MANIFEST_URL), /migration_policy/)
	const kernelUpdate = manifest()
	kernelUpdate.migration = 'kernel-update'
	assert.equal(validateVmManifest(kernelUpdate, MANIFEST_URL).migration, 'kernel-update')
	const updateWithoutInitialFlag = manifest()
	delete updateWithoutInitialFlag.initial_r4
	assert.equal(validateVmManifest(updateWithoutInitialFlag, MANIFEST_URL).initialR4, false)
	const invalidInitialFlag = manifest()
	invalidInitialFlag.initial_r4 = 'false'
	assert.throws(() => validateVmManifest(invalidInitialFlag, MANIFEST_URL), /initial_r4/)
})

test('loadVmImage fetches only the manifest and enforces the byte cap', async () => {
	const calls = []
	const normalized = await loadVmImage(MANIFEST_URL, {
		fetch: async (url, options) => {
			calls.push({ url: url.href, options })
			return response(manifest())
		},
	})
	assert.equal(normalized.image.url.endsWith('/alpine-test.erofs'), true)
	assert.equal(calls.length, 1)
	assert.equal(calls[0].options.credentials, 'same-origin')
	await assert.rejects(loadVmImage(MANIFEST_URL, {
		fetch: async () => response(manifest()),
		maxBytes: 16,
	}), /too large/)
	await assert.rejects(loadVmImage(MANIFEST_URL, {
		fetch: async () => response('{broken'),
	}), /json/)
})

test('loader shares in-flight work and publishes plain loading/ready state', async () => {
	const gate = deferred()
	let calls = 0
	const loader = createVmImageLoader(MANIFEST_URL, {
		fetch: () => {
			calls++
			return gate.promise
		},
	})
	const states = []
	loader.subscribe((state) => states.push(state))
	const one = loader.load()
	const two = loader.load()
	assert.strictEqual(one, two)
	assert.equal(loader.getState().status, 'loading')
	gate.resolve(response(manifest()))
	const [first, second] = await Promise.all([one, two])
	assert.strictEqual(first, second)
	assert.equal(calls, 1)
	assert.equal(loader.getState().status, 'ready')
	assert.deepEqual(states.map((state) => state.status), ['idle', 'loading', 'ready'])
	assert.strictEqual(await loader.load(), first)
	assert.equal(calls, 1)
})

test('loader exposes errors and permits a later retry', async () => {
	let calls = 0
	const loader = createVmImageLoader(MANIFEST_URL, {
		fetch: async () => {
			calls++
			return calls === 1 ? response('no', 503) : response(manifest())
		},
	})
	await assert.rejects(loader.load(), /http 503/)
	assert.equal(loader.getState().status, 'error')
	assert.match(loader.getState().error, /503/)
	await loader.load()
	assert.equal(loader.getState().status, 'ready')
	assert.equal(calls, 2)
})
