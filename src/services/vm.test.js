/** Run: node --test src/services/vm.test.js */

/* eslint @stylistic/max-statements-per-line: off */

import { IDBFactory } from 'fake-indexeddb'
import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { test } from 'node:test'
import { createPinia, setActivePinia } from 'pinia'
import { canBridge, canUseVm, initialVmState, isPlainUiValue, useVmStore } from '../store/vm.js'
import {
	checkBrowserSupport,
	createOwnerContext,
	createVmService,
	normalizeExecRequest,
	normalizeVmSettings,
	ownerHash,
	VmOwnershipError,
	VmPermissionError,
	VmRestartRequiredError,
} from './vm.js'
import {
	buildSnapshotMeta,
	createSnapshotStore,
	createVmWorkerRuntime,
	installVmWorker,
	normalizeWorkerExec,
	snapshotCompatibilityError,
	VM_FILE_HELPER,
	VM_FILE_MAX_BYTES,
	VM_WORKER_INIT_HELPER,
	VM_WORKER_OUTPUT_CHARS,
} from './vmWorker.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const CAPABILITY = '0123456789abcdef-0123-4567-89ab-0123456789ab'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function sha256(data) {
	return createHash('sha256').update(data).digest('hex')
}

function deferred() {
	let resolve
	let reject
	const promise = new Promise((res, rej) => { resolve = res; reject = rej })
	return { promise, resolve, reject }
}

function profile(tools = ['linux_vm', 'nc_vm_bridge']) {
	return { id: 7, enabled_tools: tools }
}

function manifest(template = new Uint8Array([1, 2, 3])) {
	return {
		manifestVersion: 1,
		sdkVersion: '0.3.0-6a1d57d',
		sdk: { url: 'https://cloud.example/vm/sdk/web.mjs', bytes: 400, sha256: 'd'.repeat(64) },
		kernelVersion: 'kernel-6a1d57d',
		baseVersion: 'base-test',
		abiVersion: '7',
		kernel: { url: 'https://cloud.example/vm/kernel.wasm', bytes: 100, sha256: 'a'.repeat(64) },
		image: {
			url: 'https://cloud.example/vm/alpine.erofs',
			bytes: 200,
			sha256: 'b'.repeat(64),
			version: 'alpine-test',
			kwDistro: 'alpine',
			kwImage: 'alpine-test-image',
		},
		dataDiskTemplate: {
			url: 'https://cloud.example/vm/data.kwsparse',
			bytes: template.byteLength,
			sha256: sha256(template),
		},
		diskFormat: 'r4',
		migration: 'none',
		initialR4: true,
		migrationPolicy: { type: 'new-root-overlay', kernelChanged: false, invalidateSnapshots: true },
	}
}

function compatibleManifest() {
	const value = manifest()
	value.initialR4 = false
	value.migration = 'compatible'
	value.migrationPolicy = {
		type: 'compatible-image-update',
		previousDiskformat: 'r4',
		newDiskformat: 'r4',
		previousKwDistro: 'alpine',
		newKwDistro: 'alpine',
		previousKwImage: 'alpine-old-image',
		newKwImage: 'alpine-test-image',
		previousKernelSha256: '0'.repeat(64),
		newKernelSha256: 'a'.repeat(64),
		kernelChanged: true,
		invalidateSnapshots: true,
	}
	return value
}

function ownerPayload(owner) {
	return {
		diskName: owner.diskName,
		diskFormat: owner.diskFormat,
		snapshotDbName: owner.snapshotDbName,
		mac: owner.mac,
	}
}

function snapshot() {
	return {
		version: 1,
		fingerprint: 'kernel-fingerprint-1',
		cpus: 1,
		memory64: false,
		memory: new Uint8Array([1]),
		devices: { vsock: null },
		ttys: [],
	}
}

function encodedSnapshot(headerOverrides = {}, suffix = new Uint8Array(0)) {
	const header = encoder.encode(JSON.stringify({
		version: 1,
		fingerprint: 'kernel-fingerprint-1',
		cpus: 1,
		memory64: false,
		memoryBytes: 512 * 1024 * 1024,
		freeBytes: 0,
		monotonicMs: 0,
		consoleSize: 0,
		inputBytes: 0,
		chunks: 0,
		disks: [],
		devices: { vsock: null },
		...headerOverrides,
	}))
	const bytes = new Uint8Array(12 + header.byteLength + suffix.byteLength)
	bytes.set(encoder.encode('KWSNAP1\n'), 0)
	new DataView(bytes.buffer).setUint32(8, header.byteLength, true)
	bytes.set(header, 12)
	bytes.set(suffix, 12 + header.byteLength)
	return bytes
}

function readable(chunks) {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) {
				const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
				controller.enqueue(bytes)
			}
			controller.close()
		},
	})
}

function processResult({ stdout = [''], stderr = [''], ended = null } = {}) {
	const input = []
	let closed = false
	return {
		input,
		get closed() { return closed },
		process: {
			stdout: readable(stdout),
			stderr: readable(stderr),
			stdin: new WritableStream({
				write(chunk) { input.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk)) },
				close() { closed = true },
			}),
			ended: ended ?? Promise.resolve({ type: 'exit', code: 0 }),
			kill() {},
			async close() {},
		},
	}
}

function binaryProcess({ stdout = [], stderr = [], ended = null, inputLimit = Infinity } = {}) {
	const input = []
	let closed = false
	return {
		input,
		get closed() { return closed },
		process: {
			stdout: readable(stdout),
			stderr: readable(stderr),
			stdin: new WritableStream({
				write(chunk) {
					const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk.slice()
					input.push(bytes.slice(0, inputLimit))
				},
				close() { closed = true },
			}),
			ended: ended ?? Promise.resolve({ type: 'exit', code: 0 }),
			kill() {},
			async close() { closed = true },
		},
	}
}

function controlledBinaryProcess({ autoTerminate = true, closeEnds = true } = {}) {
	let stdoutController
	let stderrController
	let resolveEnded
	let closeCalls = 0
	let finished = false
	const signals = []
	const ended = new Promise((resolve) => { resolveEnded = resolve })
	const finish = (end = { type: 'signal', signal: 15 }) => {
		if (finished) { return }
		finished = true
		stdoutController.close()
		stderrController.close()
		resolveEnded(end)
	}
	const process = {
		stdout: new ReadableStream({ start(controller) { stdoutController = controller } }),
		stderr: new ReadableStream({ start(controller) { stderrController = controller } }),
		stdin: new WritableStream(),
		ended,
		kill(signal) {
			signals.push(signal)
			if (autoTerminate && signal === 'SIGTERM') { queueMicrotask(() => finish()) }
		},
		async close() {
			closeCalls++
			if (closeEnds && !finished) { finish({ type: 'closed' }) }
		},
	}
	return { process, signals, finish, get closeCalls() { return closeCalls }, get finished() { return finished } }
}

function importPayload(overrides = {}) {
	const bytes = Uint8Array.from([0, 255, 1, 2]).buffer
	return {
		requestId: 'transfer-import-1',
		generation: 1,
		profileId: 42,
		path: 'folder/raw.bin',
		overwrite: false,
		size: bytes.byteLength,
		sha256: sha256(new Uint8Array(bytes)),
		bytes,
		...overrides,
	}
}

function exportPayload(overrides = {}) {
	return {
		requestId: 'transfer-export-1',
		generation: 1,
		profileId: 42,
		path: 'folder/raw.bin',
		...overrides,
	}
}

function statPayload(overrides = {}) {
	return exportPayload({ requestId: 'transfer-stat-1', ...overrides })
}

async function workerHarness(options = {}) {
	const owner = await createOwnerContext('https://cloud.example', 'alice', { subtle: webcrypto.subtle })
	const template = new Uint8Array([1, 2, 3])
	const image = options.manifest ?? manifest(template)
	const messages = []
	const transfers = []
	const calls = {
		events: [],
		open: [],
		info: [],
		create: [],
		exec: [],
		spawn: [],
		sync: 0,
		stop: 0,
		reset: [],
		policy: [],
		wisp: [],
		net: [],
		decode: 0,
		encode: 0,
		attach: [],
	}
	const scope = {
		postMessage: (message, transfer = []) => {
			messages.push(message)
			transfers.push({ message, transfer })
		},
	}
	const baseSnapshot = options.snapshotData ?? snapshot()
	const sdk = {
		async openDataDisk(openOptions) {
			calls.events.push('open')
			calls.open.push(openOptions)
			const disk = {
				persistent: options.persistent ?? true,
				complete: options.complete ?? true,
				notice: options.notice,
				seeded: options.seeded ?? false,
				name: `kwdisk:${openOptions.name}-${openOptions.version}`,
				identity: `${openOptions.name}-${openOptions.version} size=4096`,
				uid: 'disk-uid-1',
				gen: options.diskGeneration ?? 7,
				closed: false,
				close() { this.closed = true },
			}
			if (options.diskFactory) { return options.diskFactory(openOptions, disk) }
			return disk
		},
		async createKernel(kernelOptions) {
			calls.create.push(kernelOptions)
			const kernel = {
				memoryMiB: kernelOptions.memoryMiB,
				distro: {
					label: 'kwroot',
					distro: image.image.kwDistro,
					image: image.image.kwImage,
					sha256: image.image.sha256,
				},
				exited: options.kernelExited ?? new Promise(() => {}),
				stats: () => ({ cpus: kernelOptions.cpus }),
				async sync() { calls.sync++; return options.syncResult ?? true },
				async stop() {
					calls.stop++
					if (options.stopError) { throw options.stopError }
					options.onStop?.()
					return { kind: 'stopped', code: 0, reason: 'test' }
				},
				async exec(file, args, execOptions) {
					calls.exec.push({ file, args, options: execOptions })
					if (options.execHook) { return options.execHook(file, args, execOptions) }
					let stdout = ''
					if (file === 'nproc') { stdout = `${kernelOptions.cpus}\n` }
					if (file === 'cat' && args[0] === '/usr/lib/kw-distro') { stdout = `${image.image.kwDistro}\n` }
					if (file === 'cat' && args[0] === '/usr/lib/kw-image') { stdout = `${image.image.kwImage}\n` }
					if (file === 'cat' && args[0] === '/run/kw-base') { stdout = options.overlay ?? 'upper=data\n' }
					if (file === 'cat' && args[0] === '/data/distros/kwroot/lower') { stdout = `${image.image.kwImage}\n` }
					if (file === 'sh' && args[1]?.includes('/data/distros/kwroot/upper/etc/apk')) { stdout = options.apkDatabase ?? 'absent\n' }
					return { exitCode: 0, stdout, stderr: '', signal: null }
				},
				async spawn(file, args, spawnOptions) {
					calls.spawn.push({ file, args, options: spawnOptions })
					if (options.spawnFactory) { return options.spawnFactory(file, args, spawnOptions) }
					return processResult().process
				},
				async snapshot(snapshotOptions) {
					if (options.snapshotHook) { return options.snapshotHook(snapshotOptions, kernel) }
					await snapshotOptions.commit(baseSnapshot, new AbortController().signal)
					return baseSnapshot
				},
				async attach(tty, attachOptions) {
					calls.attach.push({ tty, options: attachOptions })
					return options.attachFactory
						? options.attachFactory(tty, attachOptions)
						: {
								sessionId: tty.id,
								cols: tty.cols,
								rows: tty.rows,
								output: readable([]),
							}
				},
			}
			if (options.kernelFactory) { return options.kernelFactory(kernelOptions, kernel) }
			return kernel
		},
		async dataDiskInfo(infoOptions) {
			calls.events.push('info')
			calls.info.push(infoOptions)
			if (typeof options.diskInfo === 'function') { return options.diskInfo(infoOptions) }
			return options.diskInfo ?? { backend: 'opfs', exists: false, bytes: 123, complete: false }
		},
		async resetDataDisk(resetOptions) { calls.reset.push(resetOptions) },
		wispBackend(url) { calls.wisp.push(url); return { url } },
		policyBackend(inner, policy, policyOptions) {
			calls.policy.push({ inner, policy, options: policyOptions })
			return { inner, policy, options: policyOptions }
		},
		NetStack: class {
			constructor(netOptions) { this.options = netOptions; calls.net.push(netOptions) }
		},
		encodeSnapshot() {
			calls.encode++
			if (options.encodeError) { throw new Error(options.encodeError) }
			return options.encodedSnapshot ?? encodedSnapshot(options.snapshotHeader, options.snapshotSuffix)
		},
		decodeSnapshot() { calls.decode++; return options.decoded ?? baseSnapshot },
	}
	const runtime = createVmWorkerRuntime({
		sdk,
		scope,
		indexedDB: new IDBFactory(),
		fetch: async () => ({
			ok: true,
			arrayBuffer: async () => template.buffer.slice(template.byteOffset, template.byteOffset + template.byteLength),
		}),
		crypto: webcrypto,
		setTimeout: options.setTimeout ?? globalThis.setTimeout,
		clearTimeout: options.clearTimeout ?? globalThis.clearTimeout,
		randomUUID: (() => {
			let id = 0
			return () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}`
		})(),
	})
	let requestCounter = 0
	async function call(type, payload = {}, callOptions = {}) {
		const requestId = callOptions.requestId ?? `request-${++requestCounter}`
		const generation = callOptions.generation ?? runtime.generation
		const sessionId = callOptions.sessionId ?? null
		await runtime.receive({
			type,
			requestId,
			generation,
			sessionId,
			payload,
			ownerHash: callOptions.ownerHash ?? owner.ownerHash,
			capability: callOptions.capability ?? CAPABILITY,
		})
		const response = [...messages].reverse().find((message) => message.requestId === requestId
			&& ['result', 'error'].includes(message.type))
		if (!response) { throw new Error(`no worker response for ${type}`) }
		if (response.type === 'error') {
			const error = new Error(response.payload.message)
			error.name = response.payload.name
			error.payload = response.payload
			throw error
		}
		return response.payload
	}
	function bootPayload(settings = {}) {
		return {
			owner: ownerPayload(owner),
			settings: {
				memoryMiB: 512,
				cpuCount: 1,
				network: 'off',
				wispUrl: '',
				...settings,
			},
			manifest: image,
			restoreIfPresent: false,
			invalidateSnapshot: false,
		}
	}
	async function start(settings = {}) {
		await call('hello', ownerPayload(owner), { generation: 0 })
		return call('boot', bootPayload(settings), { generation: 1 })
	}
	return { owner, image, messages, transfers, calls, runtime, scope, call, start, bootPayload, sdk, baseSnapshot }
}

function fakeLocks(available = true) {
	const calls = []
	return {
		calls,
		locks: {
			request(name, options, callback) {
				calls.push({ name, options })
				return callback(available ? { name } : null)
			},
		},
	}
}

function fakeWorker(options = {}) {
	const sent = []
	const worker = {
		sent,
		terminated: false,
		onmessage: null,
		onerror: null,
		postMessage(message) {
			sent.push(message)
			if (message.type === 'cancel') {
				options.onCancel?.(message)
				return
			}
			const respond = (type, payload) => {
				queueMicrotask(() => worker.onmessage?.({
					data: {
						type,
						requestId: message.requestId,
						generation: message.generation,
						sessionId: message.sessionId,
						payload,
						ownerHash: message.ownerHash,
					},
				}))
			}
			Promise.resolve().then(async () => {
				try {
					let payload = { ready: true }
					if (message.type === 'boot') {
						payload = options.bootHandler
							? await options.bootHandler(message)
							: {
									restored: false,
									terminals: [],
									actualMemoryMiB: message.payload.settings.memoryMiB,
									diskUsage: 100,
									snapshotUsage: 0,
								}
					} else if (message.type === 'restore') {
						payload = {
							restored: true,
							terminals: message.payload.terminals ?? [],
							actualMemoryMiB: message.payload.settings.memoryMiB,
							diskUsage: 100,
							snapshotUsage: 0,
						}
					} else if (message.type === 'exec') {
						payload = options.execHandler
							? await options.execHandler(message)
							: {
									ok: true,
									exit_code: 0,
									signal: null,
									timed_out: false,
									duration_ms: 1,
									cwd: message.payload.cwd,
									generation: message.generation,
									stdout: 'ok',
									stderr: '',
									stdout_truncated: false,
									stderr_truncated: false,
									truncated: false,
									needsRestart: false,
								}
					} else if (message.type === 'fileImport' || message.type === 'fileExport') {
						payload = options.fileHandler ? await options.fileHandler(message) : { ok: true }
					} else if (message.type === 'stop') {
						payload = options.stopHandler ? await options.stopHandler(message) : { stopped: true }
					} else if (message.type === 'reset') {
						payload = options.resetHandler ? await options.resetHandler(message) : { reset: true }
					} else if (message.type === 'ptyOpen') {
						payload = { ptySessionId: `guest-${message.sessionId}`, cols: 80, rows: 24 }
					} else if (message.type === 'ptyWrite') {
						payload = { written: message.payload.data.length }
					} else if (message.type === 'ptyResize') {
						payload = { cols: message.payload.cols, rows: message.payload.rows }
					} else if (message.type === 'ptyClose') {
						payload = { closed: true }
					} else if (message.type === 'snapshot') {
						payload = options.snapshotHandler ? await options.snapshotHandler(message) : { usage: 50, meta: { format: 1 } }
					} else if (message.type === 'snapshotInfo') {
						payload = { meta: null, usage: 0 }
					} else if (message.type === 'diskInfo') {
						payload = { info: { bytes: 100 }, openDisk: null }
					}
					respond('result', payload)
				} catch (error) {
					respond('error', { name: error.name, message: error.message, needsRestart: error.needsRestart })
				}
			})
		},
		terminate() { this.terminated = true },
	}
	return worker
}

async function serviceHarness(options = {}) {
	const workers = []
	const locks = options.locks ?? fakeLocks(options.lockAvailable ?? true)
	let uuid = 0
	const service = createVmService({
		navigator: locks,
		crypto: webcrypto,
		supportCheck: options.supportCheck ?? (async () => ({ ok: true, problems: [] })),
		randomUUID: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}`,
		workerFactory: () => {
			const worker = options.workerFactory ? options.workerFactory() : (options.worker ?? fakeWorker(options))
			workers.push(worker)
			return worker
		},
		setTimeout: options.setTimeout ?? globalThis.setTimeout,
		clearTimeout: options.clearTimeout ?? globalThis.clearTimeout,
		now: options.now ?? Date.now,
	})
	await service.configure({
		origin: 'https://cloud.example',
		uid: options.uid ?? 'alice',
		settings: { vm_enabled: true, vm_idle_minutes: 0, ...(options.settings ?? {}) },
		manifest: options.manifest ?? manifest(),
		profile: options.profile === undefined ? profile() : options.profile,
	})
	return { service, workers, locks }
}

async function waitFor(predicate) {
	for (let index = 0; index < 50; index++) {
		if (predicate()) { return }
		await tick()
	}
	throw new Error('condition did not become true')
}

function manualTimers() {
	let nextId = 0
	const tasks = new Map()
	return {
		tasks,
		setTimeout(fn, ms) {
			const id = ++nextId
			tasks.set(id, { fn, ms })
			return id
		},
		clearTimeout(id) { tasks.delete(id) },
		run(ms) {
			const entry = [...tasks.entries()].find(([, task]) => task.ms === ms)
			if (!entry) { throw new Error(`no timer for ${ms}ms`) }
			tasks.delete(entry[0])
			entry[1].fn()
		},
	}
}

test('owner hash is sha-256 of an unambiguous origin/uid tuple and derives separate names', async () => {
	const hash = await ownerHash('https://cloud.example', 'alice', { subtle: webcrypto.subtle })
	const expected = createHash('sha256').update(JSON.stringify(['llmchat-vm-owner-v1', 'https://cloud.example', 'alice'])).digest('hex')
	assert.equal(hash, expected)
	const one = await createOwnerContext('https://cloud.example', 'alice', { subtle: webcrypto.subtle })
	const two = await createOwnerContext('https://cloud.example', 'bob', { subtle: webcrypto.subtle })
	assert.notEqual(one.diskName, two.diskName)
	assert.notEqual(one.lockName, two.lockName)
	assert.notEqual(one.snapshotDbName, two.snapshotDbName)
	assert.equal(one.diskName, `llmchat-${hash}`)
	assert.equal(one.diskFormat, 'r4')
	assert.equal(one.mac, (await createOwnerContext('https://cloud.example', 'alice', { subtle: webcrypto.subtle })).mac)
	assert.equal(Number.parseInt(one.mac.slice(0, 2), 16) & 3, 2)
	await assert.rejects(ownerHash('https://cloud.example', '', { subtle: webcrypto.subtle }), /uid/)
})

test('settings and exec normalization are strict and drop free env', () => {
	const settings = normalizeVmSettings({
		vm_enabled: true,
		vm_network: 'wisp',
		vm_wisp_url: 'wss://wisp.example/socket',
		vm_network_allowlist: 'ignored.example:443',
	})
	assert.equal(settings.network, 'wisp')
	assert.equal(settings.memoryMiB, 512)
	assert.equal(settings.cpuCount, 1)
	assert.equal(settings.wispUrl, 'wss://wisp.example/socket')
	assert.equal(normalizeVmSettings({ vm_memory_mib: 4096, vm_cpu_count: 2 }).memoryMiB, 4096)
	assert.equal(normalizeVmSettings({ vm_memory_mib: 4096, vm_cpu_count: 2 }).cpuCount, 2)
	assert.equal(Object.hasOwn(settings, 'allowlist'), false)
	assert.equal(Object.hasOwn(settings, 'allowlistText'), false)
	const legacy = normalizeVmSettings({
		vm_network: 'allowlist',
		vm_wisp_url: 'wss://wisp.example/socket',
		vm_network_allowlist: 'ignored.example:443',
	})
	assert.equal(legacy.network, 'wisp')
	assert.equal(Object.hasOwn(legacy, 'allowlist'), false)
	for (const invalid of [
		{ vm_network: 'wisp', vm_wisp_url: '' },
		{ vm_network: 'wisp', vm_wisp_url: 'https://wisp.example' },
		{ vm_network: 'open', vm_wisp_url: 'wss://wisp.example' },
		{ vm_memory_mib: 300 },
		{ vm_memory_mib: 256 },
		{ vm_cpu_count: 3 },
	]) { assert.throws(() => normalizeVmSettings(invalid)) }
	const normalized = normalizeExecRequest('vm_exec', {
		command: 'python3',
		args: ['script.py'],
		input: 'input',
		env: { SECRET: 'no' },
		timeout_ms: 1000,
	})
	assert.deepEqual(normalized, {
		kind: 'vm_exec',
		file: 'python3',
		args: ['script.py'],
		cwd: '/workspace',
		input: 'input',
		timeoutMs: 1000,
	})
	assert.deepEqual(normalizeExecRequest('vm_bash', { script: 'jq --version' }).args, ['-c', 'jq --version'])
	assert.throws(() => normalizeExecRequest('vm_exec', { command: 'x', timeout_ms: 120_001 }), /timeout/)
	assert.throws(() => normalizeExecRequest('vm_bash', { script: 'x'.repeat(64 * 1024 + 1) }), /script/)
	assert.throws(() => normalizeWorkerExec({ ...normalized, env: { SECRET: 'no' } }), /unexpected/)
})

test('support smoke fails closed when jspi is missing and store permissions need all gates', async () => {
	const report = await checkBrowserSupport({ wasm: { instantiate() {} } })
	assert.equal(report.ok, false)
	assert.equal(report.jspi, false)
	const state = { ...initialVmState(), enabled: true, supported: true, ownership: 'owner' }
	assert.equal(canUseVm(state, profile(['linux_vm'])), true)
	assert.equal(canBridge(state, profile(['linux_vm'])), false)
	assert.equal(canBridge(state, profile()), true)
	assert.equal(canUseVm({ ...state, ownership: 'blocked' }, profile()), false)
	assert.equal(canUseVm(state, null), false)
	assert.doesNotThrow(() => JSON.stringify(initialVmState()))
	assert.equal(isPlainUiValue(Promise.resolve()), false)
	assert.equal(isPlainUiValue(new ReadableStream()), false)
	setActivePinia(createPinia())
	const store = useVmStore()
	store.patch({ status: 'ready', current_run: { kind: 'vm_exec', generation: 1 } })
	assert.equal(store.status, 'ready')
	assert.throws(() => store.patch({ current_run: Promise.resolve() }), /plain ui data/)
	assert.deepEqual(store.current_run, { kind: 'vm_exec', generation: 1 })
})

test('dock views: split starts in the middle and both settings survive closing', async () => {
	setActivePinia(createPinia())
	const store = useVmStore()
	const prepared = []
	store.prepareForProfile = async (value) => prepared.push(value)
	assert.equal(store.view, 'chat')
	assert.equal(store.terminal_ratio, 0.5)

	await store.toggleDock('p')
	assert.equal(store.view, 'terminal')
	await store.setView('split', 'p')
	assert.equal(store.view, 'split')
	assert.deepEqual(prepared, ['p'], 'switching between open views does not prepare the vm again')

	store.terminal_ratio = 0.7
	await store.setView('chat', 'p')
	assert.equal(store.view, 'chat')
	store.applyServiceState({ status: 'ready', terminal_split: false, terminal_ratio: 0.1 })
	await store.toggleDock('p')
	assert.equal(store.view, 'split', 'the button brings back the last view')
	assert.equal(store.terminal_ratio, 0.7)
	await store.setView('terminal', 'p')
	assert.equal(store.view, 'terminal')
})

test('snapshot records keep blob and metadata atomic and owner databases separate', async () => {
	const factory = new IDBFactory()
	const one = createSnapshotStore({ indexedDB: factory, dbName: 'llmchat-vm-one' })
	const two = createSnapshotStore({ indexedDB: factory, dbName: 'llmchat-vm-two' })
	await one.put({ format: 1, name: 'first' }, new Uint8Array([1, 2, 3]))
	await two.put({ format: 1, name: 'second' }, new Uint8Array([4, 5]))
	assert.equal((await one.get()).meta.name, 'first')
	assert.equal((await two.get()).meta.name, 'second')
	assert.deepEqual(new Uint8Array(await (await one.get()).blob.arrayBuffer()), new Uint8Array([1, 2, 3]))
	await assert.rejects(one.put({ format: 1, bad: () => {} }, new Uint8Array([9])))
	assert.equal((await one.get()).meta.name, 'first')
	await one.put({ format: 1, name: 'replacement' }, new Uint8Array([7, 8]))
	assert.equal((await one.get()).meta.name, 'replacement')
	assert.equal((await one.get()).meta.bytes, 2)
	assert.equal(await one.usage(), 2)
	await one.clear()
	assert.equal(await one.get(), undefined)
	await one.destroy()
	assert.equal(await two.usage(), 2)
})

test('snapshot compatibility checks image, disk generation, devices and mac without repairing them', async () => {
	const harness = await workerHarness()
	const kernel = {
		memoryMiB: 512,
		stats: () => ({ cpus: 1 }),
		distro: { identity: 'distro-1' },
	}
	const disk = { name: harness.owner.diskName, format: 'r4', identity: 'identity-1', uid: 'uid-1', generation: 7 }
	const settings = { memoryMiB: 512, network: 'off' }
	const meta = buildSnapshotMeta({
		snapshot: harness.baseSnapshot,
		kernel,
		disk,
		manifest: harness.image,
		settings,
		owner: harness.owner,
		terminals: [],
		createdAt: 123,
	})
	const current = { manifest: harness.image, settings, owner: harness.owner, disk }
	assert.equal(snapshotCompatibilityError(meta, current), null)
	assert.match(snapshotCompatibilityError(meta, { ...current, disk: { ...disk, generation: 8 } }), /disk changed/)
	assert.match(snapshotCompatibilityError(meta, { ...current, settings: { ...settings, network: 'wisp' } }), /MAC|device/)
	assert.match(snapshotCompatibilityError({ ...meta, sdkSha256: '0'.repeat(64) }, current), /sdk/)
	assert.match(snapshotCompatibilityError({ ...meta, kernelSha256: '0'.repeat(64) }, current), /kernel/)
	assert.match(snapshotCompatibilityError({ ...meta, devices: { ...meta.devices, serial: {} } }, current), /unexpected snapshot device/)
})

test('worker boots inline with direct fail-closed opfs, fixed init/smoke and no network', async () => {
	const harness = await workerHarness()
	const result = await harness.start()
	assert.equal(result.restored, false)
	assert.equal(harness.calls.open.length, 1)
	assert.deepEqual(harness.calls.events.slice(0, 2), ['info', 'open'])
	assert.equal(harness.calls.info[0].bytes, true)
	assert.equal(harness.calls.open[0].backend, 'opfs')
	assert.equal(harness.calls.open[0].mode, 'persistent')
	assert.equal(harness.calls.open[0].name, harness.owner.diskName)
	assert.equal(harness.calls.open[0].version, 'r4')
	const options = harness.calls.create[0]
	assert.equal(options.worker, false)
	assert.equal(options.memoryFallbackMiB.length, 0)
	assert.equal(options.cpus, 1)
	assert.equal(options.jit, true)
	assert.equal('net' in options, false)
	assert.strictEqual(options.disks.length, 1)
	assert.equal(harness.calls.exec[0].file, VM_WORKER_INIT_HELPER)
	assert.equal(harness.calls.exec[0].options.user, 'root')
	assert.equal(harness.calls.exec[1].file, 'cat')
	assert.equal(harness.calls.exec[1].args[0], '/usr/lib/kw-distro')
	assert.equal(harness.calls.exec[2].file, 'cat')
	assert.equal(harness.calls.exec[2].args[0], '/usr/lib/kw-image')
	assert.equal(harness.calls.exec[3].file, 'sh')
	assert.equal(harness.calls.exec[3].options.user, 1000)
	assert.match(harness.calls.exec[3].args[1], /mktemp/)
	assert.equal(harness.calls.exec[0].options.env.SECRET, undefined)
	assert.ok(harness.calls.sync >= 1)
})

test('worker preflights opfs and never accepts an incomplete, in-use or unexpectedly reseeded disk', async () => {
	for (const diskInfo of [
		{ exists: true, complete: false },
		{ exists: true, complete: false, inUse: true },
		{ exists: true, complete: true, inUse: true },
		{ exists: false, complete: true },
	]) {
		const harness = await workerHarness({ diskInfo: { backend: 'opfs', ...diskInfo } })
		await assert.rejects(harness.start(), /persistent opfs disk precheck failed/)
		assert.equal(harness.calls.open.length, 0)
		assert.equal(harness.calls.create.length, 0)
	}
	const fresh = await workerHarness({ seeded: true })
	await fresh.start()
	assert.equal(fresh.calls.open.length, 1)
	const existing = await workerHarness({ diskInfo: { backend: 'opfs', exists: true, complete: true } })
	await existing.start()
	assert.equal(existing.calls.open.length, 1)
	let opened
	const reseeded = await workerHarness({
		diskInfo: { backend: 'opfs', exists: true, complete: true },
		seeded: true,
		diskFactory: (openOptions, disk) => { opened = disk; return disk },
	})
	await assert.rejects(reseeded.start(), /unexpected template seed/)
	assert.equal(opened.closed, true)
	assert.equal(reseeded.calls.create.length, 0)
})

test('worker rejects ram fallback or disk identity mismatch before createKernel', async () => {
	const fallback = await workerHarness({ persistent: false, notice: 'in memory only' })
	await assert.rejects(fallback.start(), /persistent opfs disk check failed/)
	assert.equal(fallback.calls.create.length, 0)
	const wrong = await workerHarness({
		diskFactory: (openOptions, disk) => ({ ...disk, identity: 'another-disk-r4 size=4096' }),
	})
	await assert.rejects(wrong.start(), /persistent opfs disk check failed/)
	assert.equal(wrong.calls.create.length, 0)
})

test('wisp uses the server backend directly with a stable mac and no browser policy filter', async () => {
	const harness = await workerHarness()
	await harness.start({
		network: 'wisp',
		wispUrl: 'wss://wisp.example/socket',
		allowlist: [{ host: 'ignored.example', port: 443 }],
	})
	assert.deepEqual(harness.calls.wisp, ['wss://wisp.example/socket'])
	assert.equal(harness.calls.policy.length, 0, 'no client-side destination policy may be installed')
	assert.equal(harness.calls.net[0].mac, harness.owner.mac)
	const options = harness.calls.create[0]
	assert.strictEqual(options.net.options.mac, harness.owner.mac)
	assert.strictEqual(options.net.options.backend.url, 'wss://wisp.example/socket')
})

test('finite exec drains both streams, caps each at 24000 chars and closes stdin', async () => {
	const fake = processResult({ stdout: ['x'.repeat(VM_WORKER_OUTPUT_CHARS + 50)], stderr: ['error'] })
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const result = await harness.call('exec', normalizeExecRequest('vm_exec', {
		command: 'python3',
		args: ['script.py'],
		input: 'ordered input',
	}), { generation: 1 })
	assert.equal(result.ok, true)
	assert.equal(result.stdout.length, VM_WORKER_OUTPUT_CHARS)
	assert.equal(result.stdout_truncated, true)
	assert.equal(result.stderr, 'error')
	assert.equal(result.stderr_truncated, false)
	assert.equal(result.truncated, true)
	assert.deepEqual(fake.input, ['ordered input'])
	assert.equal(fake.closed, true)
	const spawn = harness.calls.spawn[0]
	assert.equal(spawn.options.pty, false)
	assert.equal(spawn.options.user, 1000)
	assert.equal(spawn.options.env.SECRET, undefined)
	const chunks = harness.messages.filter((message) => message.type === 'chunk' && message.requestId.startsWith('request-'))
	assert.ok(chunks.length >= 2)
	assert.deepEqual(chunks.map((message) => message.payload.seq), chunks.map((message, index) => index + 1))
	assert.ok(chunks.filter((message) => message.payload.stream === 'stdout')
		.reduce((sum, message) => sum + message.payload.text.length, 0) <= VM_WORKER_OUTPUT_CHARS)
})

test('ptyOpen runs while exec is active instead of joining the finite job', async () => {
	const ended = deferred()
	const execProcess = processResult({ ended: ended.promise })
	const pty = {
		sessionId: 'pty-during-exec',
		cols: 80,
		rows: 24,
		output: readable([]),
		async close() {},
		async write() {},
		resize() {},
	}
	const harness = await workerHarness({
		spawnFactory: (file, args, options) => options.detachable ? pty : execProcess.process,
	})
	await harness.start()
	const running = harness.call('exec', normalizeExecRequest('vm_exec', {
		command: 'sh',
		args: ['-c', 'long'],
		timeout_ms: 120_000,
	}), { generation: 1, requestId: 'exec-with-pty' })
	await waitFor(() => harness.calls.spawn.length === 1)
	const opened = await harness.call('ptyOpen', { cols: 80, rows: 24 }, {
		generation: 1,
		sessionId: 'client-during-exec',
		requestId: 'pty-open-during-exec',
	})
	assert.equal(opened.ptySessionId, 'pty-during-exec')
	assert.equal(harness.calls.spawn.length, 2)
	assert.equal(harness.calls.spawn[1].options.detachable, true)
	ended.resolve({ type: 'exit', code: 0 })
	assert.equal((await running).ok, true)
})

test('runtime timeout returns partial output and marks process-tree cleanup necessary', async () => {
	let stdoutController
	let stderrController
	let finish
	const ended = new Promise((resolve) => { finish = resolve })
	const stdout = new ReadableStream({ start(controller) { stdoutController = controller } })
	const stderr = new ReadableStream({ start(controller) { stderrController = controller } })
	const fake = {
		stdout,
		stderr,
		stdin: new WritableStream(),
		ended,
		kill() {
			stdoutController.enqueue(encoder.encode('partial'))
			stdoutController.close()
			stderrController.close()
			finish({ type: 'signal', signal: 9 })
		},
		async close() {},
	}
	const harness = await workerHarness({ spawnFactory: () => fake })
	await harness.start()
	const result = await harness.call('exec', normalizeExecRequest('vm_exec', {
		command: 'sh',
		args: ['-c', 'long'],
		timeout_ms: 5,
	}), { generation: 1 })
	assert.equal(result.timed_out, true)
	assert.equal(result.ok, false)
	assert.equal(result.stdout, 'partial')
	assert.equal(result.needsRestart, true)
})

test('cancel aborts exec as AbortError instead of a normal tool result', async () => {
	let stdoutController
	let stderrController
	let finish
	const ended = new Promise((resolve) => { finish = resolve })
	const fake = {
		stdout: new ReadableStream({ start(controller) { stdoutController = controller } }),
		stderr: new ReadableStream({ start(controller) { stderrController = controller } }),
		stdin: new WritableStream(),
		ended,
		kill() {
			stdoutController.close()
			stderrController.close()
			finish({ type: 'signal', signal: 9 })
		},
		async close() {},
	}
	const harness = await workerHarness({ spawnFactory: () => fake })
	await harness.start()
	const requestId = 'abort-exec'
	const running = harness.call('exec', normalizeExecRequest('vm_exec', { command: 'sh', timeout_ms: 120_000 }), {
		generation: 1,
		requestId,
	})
	const rejection = assert.rejects(running, (error) => error.name === 'AbortError' && !error.payload.needsRestart)
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.call('cancel', { reason: 'user abort' }, { generation: 1, requestId }).catch(() => {})
	await rejection
})

test('snapshot commits encoded blob plus meta, restores once and consumes the snapshot', async () => {
	const harness = await workerHarness({
		snapshotHeader: { inputBytes: 3, chunks: 1 },
		snapshotSuffix: new Uint8Array(4 + 64 * 1024 + 3),
	})
	await harness.start()
	const saved = await harness.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 })
	assert.ok(saved.usage > 0)
	assert.equal(saved.meta.kernelFingerprint, 'kernel-fingerprint-1')
	assert.equal(saved.meta.disk.generation, 7)
	assert.equal(harness.runtime.kernel, null)
	const restored = await harness.call('restore', { ...harness.bootPayload(), terminals: [] }, { generation: 2 })
	assert.equal(restored.restored, true)
	assert.equal(harness.calls.decode, 1)
	assert.strictEqual(harness.calls.create.at(-1).restore, harness.baseSnapshot)
	assert.equal((await harness.call('snapshotInfo', {}, { generation: 2 })).usage, 0)
	assert.equal(harness.calls.reset.length, 0)
})

test('intentional snapshot stop does not emit an unexpected kernel exit', async () => {
	const exited = deferred()
	const harness = await workerHarness({
		kernelExited: exited.promise,
		snapshotHook: async (options) => {
			await options.commit(harness.baseSnapshot, new AbortController().signal)
			exited.resolve({ kind: 'stopped', code: 0, reason: 'snapshot complete' })
			return harness.baseSnapshot
		},
	})
	await harness.start()
	const saved = await harness.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 })
	assert.ok(saved.usage > 0)
	assert.equal(harness.messages.some((message) => message.type === 'exit'), false)
	assert.equal(harness.runtime.kernel, null)
})

test('panic during snapshot is not recoverable and is reported as kernel exit', async () => {
	const exited = deferred()
	const harness = await workerHarness({
		kernelExited: exited.promise,
		snapshotHook: async () => {
			exited.resolve({ kind: 'panic', code: 253, reason: 'guest panic' })
			throw new Error('snapshot failed after panic')
		},
	})
	await harness.start()
	await assert.rejects(harness.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 }), /snapshot failed after panic/)
	assert.equal(harness.messages.some((message) => message.type === 'exit' && message.payload.reason === 'guest panic'), true)
	assert.equal(harness.messages.some((message) => message.type === 'error' && message.payload.recoverable === true), false)
})

test('abort during restore createKernel preserves the snapshot and closes resources', async () => {
	const gate = deferred()
	let failCreate = false
	const harness = await workerHarness({
		kernelFactory: async (options, kernel) => {
			if (failCreate && options.restore) { await gate.promise }
			return kernel
		},
	})
	await harness.start()
	await harness.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 })
	const before = await harness.call('snapshotInfo', {}, { generation: 1 })
	failCreate = true
	const restoring = harness.call('restore', { ...harness.bootPayload(), terminals: [] }, { generation: 2, requestId: 'restore-abort' })
	await waitFor(() => harness.calls.create.length === 2)
	const cancelling = harness.call('cancel', { reason: 'restore abort' }, { generation: 2, requestId: 'restore-abort' }).catch(() => {})
	await cancelling
	gate.resolve()
	await assert.rejects(restoring, (error) => error.name === 'AbortError')
	const after = await harness.call('snapshotInfo', {}, { generation: 2 })
	assert.equal(after.usage, before.usage)
	assert.equal(harness.runtime.kernel, null)
	assert.equal(harness.runtime.disk, null)
})

test('transient restore failure preserves the snapshot and closes the disk', async () => {
	let failRestore = false
	const harness = await workerHarness({
		kernelFactory: (options, kernel) => {
			if (failRestore && options.restore) { throw new Error('transient createKernel failure') }
			return kernel
		},
	})
	await harness.start()
	await harness.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 })
	const before = await harness.call('snapshotInfo', {}, { generation: 1 })
	assert.ok(before.usage > 0)
	failRestore = true
	await assert.rejects(harness.call('restore', { ...harness.bootPayload(), terminals: [] }, { generation: 2 }), /transient/)
	const after = await harness.call('snapshotInfo', {}, { generation: 2 })
	assert.equal(after.usage, before.usage)
	assert.equal(harness.runtime.disk, null)
	assert.equal(harness.runtime.kernel, null)
})

test('cancel during boot result cleans up kernel and disk without a success response', async () => {
	const gate = deferred()
	let infoCalls = 0
	const harness = await workerHarness({
		diskInfo: () => {
			infoCalls++
			return infoCalls === 1
				? { backend: 'opfs', exists: false, complete: false }
				: gate.promise
		},
	})
	await harness.call('hello', ownerPayload(harness.owner), { generation: 0 })
	const booting = harness.call('boot', harness.bootPayload(), { generation: 1 })
	await waitFor(() => infoCalls >= 2)
	await harness.call('cancel', { reason: 'boot timeout' }, { generation: 1, requestId: 'request-2' }).catch(() => {})
	gate.resolve({ backend: 'opfs', exists: true, complete: true, bytes: 100 })
	await assert.rejects(booting, (error) => error.name === 'AbortError')
	assert.equal(harness.runtime.kernel, null)
	assert.equal(harness.runtime.disk, null)
	assert.equal(harness.messages.some((message) => message.type === 'result' && message.requestId === 'request-2'), false)
})

test('restore rejects corrupt snapshot lengths before decode or guest-memory allocation', async () => {
	const badHeaderLength = encodedSnapshot()
	new DataView(badHeaderLength.buffer).setUint32(8, 0xffffffff, true)
	const cases = [
		[{ snapshotHeader: { memoryBytes: Number.MAX_SAFE_INTEGER } }, /memoryBytes/],
		[{ snapshotHeader: { inputBytes: 1 } }, /inputBytes/],
		[{ snapshotHeader: { chunks: 1 } }, /chunk records|total length/],
		[{ snapshotHeader: { chunks: Number.MAX_SAFE_INTEGER } }, /inputBytes or chunk count/],
		[{ snapshotSuffix: new Uint8Array([1]) }, /chunk records|total length/],
		[{ encodedSnapshot: badHeaderLength }, /header exceeds/],
	]
	for (const [options, expected] of cases) {
		const harness = await workerHarness(options)
		await harness.start()
		await harness.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 })
		await assert.rejects(
			harness.call('restore', { ...harness.bootPayload(), terminals: [] }, { generation: 2 }),
			expected,
		)
		assert.equal(harness.calls.decode, 0)
		assert.equal(harness.calls.create.filter((createOptions) => createOptions.restore).length, 0)
	}
})

test('incompatible restore discards only the snapshot and never resets the disk', async () => {
	const diskOptions = { diskGeneration: 7 }
	const changed = await workerHarness(diskOptions)
	await changed.start()
	await changed.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 })
	// Change only the next directly opened disk; never edit snapshot metadata.
	diskOptions.diskGeneration = 8
	await assert.rejects(changed.call('restore', { ...changed.bootPayload(), terminals: [] }, { generation: 2 }), /disk changed/)
	assert.equal(changed.calls.reset.length, 0)
	assert.equal(changed.calls.create.filter((options) => options.restore).length, 0)
	assert.equal((await changed.call('snapshotInfo', {}, { generation: 2 })).usage, 0)
})

test('service is lazy, shares parallel boot and enforces profile permission', async () => {
	const { service, workers } = await serviceHarness()
	assert.equal(workers.length, 0)
	await Promise.all(Array.from({ length: 10 }, () => service.ensureBooted()))
	assert.equal(workers.length, 1)
	assert.equal(workers[0].sent.filter((message) => message.type === 'hello').length, 1)
	assert.equal(workers[0].sent.filter((message) => message.type === 'boot').length, 1)
	const denied = await serviceHarness({ profile: profile([]) })
	await assert.rejects(denied.service.ensureBooted(), VmPermissionError)
	await assert.rejects(denied.service.execute('vm_exec', { command: 'true' }), VmPermissionError)
	assert.equal(denied.workers.length, 0)
})

test('second tab is blocked before any worker or kernel is created', async () => {
	const { service, workers } = await serviceHarness({ lockAvailable: false })
	await assert.rejects(service.ensureBooted(), VmOwnershipError)
	assert.equal(workers.length, 0)
	assert.equal(service.getState().ownership, 'blocked')
	assert.equal(service.getState().status, 'blocked')
})

test('finite jobs are serial while the detachable pty remains independent', async () => {
	const first = deferred()
	const worker = fakeWorker({
		execHandler: async (message) => {
			if (message.payload.file === 'one') { await first.promise }
			return {
				ok: true,
				exit_code: 0,
				signal: null,
				timed_out: false,
				duration_ms: 1,
				cwd: '/workspace',
				generation: message.generation,
				stdout: message.payload.file,
				stderr: '',
				stdout_truncated: false,
				stderr_truncated: false,
				truncated: false,
				needsRestart: false,
			}
		},
	})
	const { service } = await serviceHarness({ worker })
	await service.ensureBooted()
	const one = service.execute('vm_exec', { command: 'one' }, { profile: profile(), chatId: 'a', operationId: 1 })
	const two = service.execute('vm_exec', { command: 'two' }, { profile: profile(), chatId: 'b', operationId: 2 })
	await waitFor(() => worker.sent.filter((message) => message.type === 'exec').length === 1)
	const terminal = await service.openTerminal({ profile: profile() })
	assert.match(terminal.ptySessionId, /^guest-/)
	assert.equal(worker.sent.filter((message) => message.type === 'exec').length, 1)
	first.resolve()
	await Promise.all([one, two])
	await waitFor(() => worker.sent.filter((message) => message.type === 'exec').length === 2)
	assert.equal(service.getState().pty_status, 'ready')
})

test('worker installer runs cancel and pty controls outside the finite tail without reordering pty controls', async () => {
	const first = deferred()
	const seen = []
	const scope = { postMessage() {} }
	const runtime = {
		receive(message) {
			seen.push(message.type)
			return message.type === 'exec' ? first.promise : Promise.resolve()
		},
	}
	await installVmWorker(scope, runtime)
	const send = (type, requestId) => scope.onmessage({ data: {
		type,
		requestId,
		generation: 1,
		sessionId: null,
		payload: {},
	} })
	send('exec', 'one')
	await waitFor(() => seen.includes('exec'))
	send('fileExport', 'two')
	send('cancel', 'one')
	send('ptyWrite', 'pty-write')
	send('ptyResize', 'pty-resize')
	send('ptyClose', 'pty-close')
	await waitFor(() => seen.includes('ptyClose'))
	assert.equal(seen.includes('cancel'), true)
	assert.equal(seen.includes('fileExport'), false)
	assert.deepEqual(seen.filter((type) => type.startsWith('pty')).sort(), ['ptyClose', 'ptyResize', 'ptyWrite'])
	assert.ok(seen.indexOf('ptyWrite') < seen.indexOf('ptyResize'))
	assert.ok(seen.indexOf('ptyResize') < seen.indexOf('ptyClose'))
	first.resolve()
	await waitFor(() => seen.includes('fileExport'))
})

test('worker installer lets ptyOpen bypass a running finite job', async () => {
	const finite = deferred()
	const seen = []
	const scope = { postMessage() {} }
	const runtime = {
		receive(message) {
			seen.push(message.type)
			return message.type === 'exec' ? finite.promise : Promise.resolve()
		},
	}
	await installVmWorker(scope, runtime)
	const send = (type, requestId) => scope.onmessage({ data: {
		type,
		requestId,
		generation: 1,
		sessionId: null,
		payload: {},
	} })
	send('exec', 'exec-hold')
	await waitFor(() => seen.includes('exec'))
	send('fileExport', 'file-waiting')
	send('ptyOpen', 'pty-open')
	await waitFor(() => seen.includes('ptyOpen'))
	assert.equal(seen.includes('fileExport'), false)
	finite.resolve()
	await waitFor(() => seen.includes('fileExport'))
})

test('cancel tombstones stop a tail-waiting exec before spawn and let the next generation stop', async () => {
	const infoGate = deferred()
	let blockInfo = false
	const harness = await workerHarness({
		diskInfo: async () => {
			if (blockInfo) { await infoGate.promise }
			return { backend: 'opfs', exists: false, bytes: 123, complete: false }
		},
	})
	await harness.start()
	await installVmWorker(harness.scope, harness.runtime)
	blockInfo = true
	const send = (type, requestId, generation, payload = {}) => harness.scope.onmessage({ data: {
		type,
		requestId,
		generation,
		sessionId: null,
		payload,
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	} })
	send('diskInfo', 'blocked-info', 1)
	await waitFor(() => harness.calls.info.length === 3)
	send('exec', 'tail-exec', 1, normalizeExecRequest('vm_exec', { command: 'sh', args: ['-c', 'must-not-spawn'] }))
	send('cancel', 'tail-exec', 1, { reason: 'cancel while queued' })
	send('stop', 'tail-stop', 2, { sync: true })
	await tick()
	assert.equal(harness.calls.spawn.length, 0)
	assert.equal(harness.calls.stop, 0)
	infoGate.resolve()
	await waitFor(() => harness.messages.some((message) => message.type === 'result' && message.requestId === 'tail-stop'))
	const cancelled = harness.messages.find((message) => message.type === 'error' && message.requestId === 'tail-exec')
	assert.equal(cancelled.generation, 1)
	assert.equal(cancelled.payload.name, 'AbortError')
	assert.equal(cancelled.payload.needsRestart, undefined)
	const stopped = harness.messages.find((message) => message.type === 'result' && message.requestId === 'tail-stop')
	assert.equal(stopped.generation, 2)
	assert.deepEqual(stopped.payload, { stopped: true })
	assert.equal(harness.calls.spawn.length, 0)
	assert.equal(harness.calls.stop, 1)
	assert.equal(harness.runtime.generation, 2)
})

test('pty RPCs are rejected while stop lifecycle is active', async () => {
	const syncGate = deferred()
	const harness = await workerHarness()
	await harness.start()
	const runningKernel = harness.runtime.kernel
	const sync = runningKernel.sync
	let syncStarted = false
	runningKernel.sync = async (...args) => {
		syncStarted = true
		await syncGate.promise
		return sync(...args)
	}
	const stopping = harness.call('stop', { sync: true }, { generation: 1, requestId: 'stop-with-pty' })
	await waitFor(() => syncStarted)
	for (const [type, payload] of [
		['ptyOpen', { cols: 80, rows: 24 }],
		['ptyWrite', { data: 'input' }],
		['ptyResize', { cols: 100, rows: 30 }],
		['ptyClose', {}],
	]) {
		await assert.rejects(harness.call(type, payload, {
			generation: 1,
			sessionId: 'client-during-stop',
			requestId: `${type}-during-stop`,
		}), /lifecycle operation is active/)
	}
	assert.equal(harness.calls.spawn.length, 0)
	syncGate.resolve()
	assert.deepEqual(await stopping, { stopped: true })
})

test('lifecycle is rejected while ptyOpen is active and works after it finishes', async () => {
	const spawnGate = deferred()
	const pty = {
		sessionId: 'pty-held-open',
		cols: 80,
		rows: 24,
		output: readable([]),
		async close() {},
		async write() {},
		resize() {},
	}
	const harness = await workerHarness({
		spawnFactory: async () => {
			await spawnGate.promise
			return pty
		},
	})
	await harness.start()
	const opening = harness.call('ptyOpen', { cols: 80, rows: 24 }, {
		generation: 1,
		sessionId: 'client-held-open',
		requestId: 'pty-open-held',
	})
	await waitFor(() => harness.calls.spawn.length === 1)
	await assert.rejects(
		harness.call('stop', { sync: false }, { generation: 1, requestId: 'stop-during-pty-open' }),
		/pty operation is active/,
	)
	spawnGate.resolve()
	await opening
	assert.deepEqual(await harness.call('stop', { sync: false }, { generation: 1, requestId: 'stop-after-pty-open' }), { stopped: true })
})

test('newer stop gets a prompt generation-matched error while ptyOpen is held', async () => {
	const spawnGate = deferred()
	const pty = {
		sessionId: 'pty-newer-stop',
		cols: 80,
		rows: 24,
		output: readable([]),
		async close() {},
		async write() {},
		resize() {},
	}
	const harness = await workerHarness({
		spawnFactory: async () => {
			await spawnGate.promise
			return pty
		},
	})
	await harness.start()
	const opening = harness.call('ptyOpen', { cols: 80, rows: 24 }, {
		generation: 1,
		sessionId: 'client-newer-stop',
		requestId: 'pty-open-newer-stop',
	})
	await waitFor(() => harness.calls.spawn.length === 1)
	await assert.rejects(
		harness.call('stop', { sync: false }, { generation: 2, requestId: 'stop-newer-generation' }),
		/pty operation is active/,
	)
	const error = harness.messages.find((message) => message.type === 'error' && message.requestId === 'stop-newer-generation')
	assert.equal(error.generation, 2)
	assert.equal(harness.runtime.generation, 1)
	spawnGate.resolve()
	await opening
	assert.deepEqual(
		await harness.call('stop', { sync: false }, { generation: 2, requestId: 'stop-after-newer-error' }),
		{ stopped: true },
	)
})

test('restart invalidates late exec results and settings changes require explicit restart', async () => {
	const gate = deferred()
	const worker = fakeWorker({
		execHandler: () => gate.promise,
		onCancel: () => gate.resolve({ ok: true, stdout: 'cancelled', generation: 1 }),
	})
	const { service } = await serviceHarness({ worker })
	await service.ensureBooted()
	const execution = service.execute('vm_exec', { command: 'old' }, { profile: profile(), chatId: 'old-chat' })
	const rejection = assert.rejects(execution, { name: 'VmStaleError' })
	await waitFor(() => worker.sent.some((message) => message.type === 'exec'))
	await service.restart()
	await rejection
	const oldGeneration = worker.sent.find((message) => message.type === 'exec').generation
	gate.resolve({ ok: true, stdout: 'late', generation: oldGeneration })
	await tick()
	assert.equal(service.getState().status, 'ready')
	assert.equal(service.getState().current_run, null)
	assert.ok(service.generation > oldGeneration)
	await service.configure({ settings: { vm_memory_mib: 1024 } })
	assert.equal(service.getState().restart_required, true)
	await assert.rejects(service.execute('vm_exec', { command: 'new' }, { profile: profile() }), VmRestartRequiredError)
	await service.restart()
	assert.equal(service.getState().restart_required, false)
	assert.equal(service.getState().actual_memory_mib, 1024)
})

test('ensureBooted reuses a restart that completed while it waited', async () => {
	const gate = deferred()
	const bootHandler = async (message) => {
		if (message.generation >= 2) { await gate.promise }
		return {
			restored: false,
			terminals: [],
			actualMemoryMiB: message.payload.settings.memoryMiB,
			diskUsage: 100,
			snapshotUsage: 0,
		}
	}
	const { service, workers } = await serviceHarness({
		workerFactory: () => fakeWorker({ bootHandler }),
	})
	await service.ensureBooted()
	const restarting = service.restart()
	await waitFor(() => workers.length === 2 && workers[1].sent.some((message) => message.type === 'boot'))
	const waiting = service.ensureBooted()
	gate.resolve()
	await Promise.all([restarting, waiting])
	assert.equal(service.getState().status, 'ready')
	assert.equal(service.getState().restart_required, false)
	assert.equal(workers.flatMap((worker) => worker.sent).filter((message) => message.type === 'boot').length, 2)
})

test('ensureBooted reacquires the tab lock after a reset completed while it waited', async () => {
	const gate = deferred()
	const { service, workers, locks } = await serviceHarness({
		workerFactory: () => fakeWorker({
			resetHandler: () => gate.promise,
		}),
	})
	await service.ensureBooted()
	const resetting = service.resetDataDisk()
	await waitFor(() => workers[0].sent.some((message) => message.type === 'reset'))
	const booting = service.ensureBooted()
	gate.resolve({ reset: true })
	await resetting
	await booting
	assert.equal(locks.calls.length, 2)
	assert.equal(service.getState().ownership, 'owner')
	assert.equal(service.getState().status, 'ready')
})

test('parallel resets reacquire the tab lock after the previous reset released it', async () => {
	const { service, workers, locks } = await serviceHarness()
	await service.ensureBooted()
	await Promise.all([service.resetDataDisk(), service.resetDataDisk()])
	assert.equal(locks.calls.length, 2)
	assert.equal(workers.length, 2)
	assert.equal(service.getState().ownership, 'released')
})

test('denied reset does not invalidate unrelated work before authorization', async () => {
	const gate = deferred()
	const worker = fakeWorker({ execHandler: () => gate.promise })
	const { service } = await serviceHarness({ worker })
	await service.ensureBooted()
	const executing = service.execute('vm_exec', { command: 'long' }, { profile: profile() })
	await waitFor(() => worker.sent.some((message) => message.type === 'exec'))
	await service.configure({ profile: null })
	await assert.rejects(service.resetDataDisk(), /no linux_vm permission/)
	assert.equal(service.getState().status, 'running')
	gate.resolve({ ok: true, timed_out: false, needsRestart: false })
	await executing
})

test('unexpected kernel exit invalidates worker, generation, queue and terminals without retrying', async () => {
	const execGate = deferred()
	const worker = fakeWorker({
		execHandler: async (message) => {
			if (message.payload.file === 'one') { await execGate.promise }
			return { ok: true, timed_out: false, needsRestart: false, generation: message.generation }
		},
	})
	const { service, workers } = await serviceHarness({ worker })
	await service.ensureBooted()
	const terminal = await service.openTerminal()
	const terminalEvents = []
	service.subscribeTerminal(terminal.clientSessionId, (event) => terminalEvents.push(event))
	const oldGeneration = service.generation
	const first = service.execute('vm_exec', { command: 'one' }, { profile: profile() })
	const firstRejection = assert.rejects(first, /kernel crashed/)
	await waitFor(() => worker.sent.some((message) => message.type === 'exec'))
	const second = service.execute('vm_exec', { command: 'two' }, { profile: profile() })
	const secondRejection = assert.rejects(second, { name: 'VmStaleError' })
	await waitFor(() => service.queueLength === 1)
	worker.onmessage({ data: {
		type: 'exit',
		requestId: 'kernel-exit',
		generation: oldGeneration,
		sessionId: null,
		payload: { kind: 'panic', reason: 'kernel crashed' },
		ownerHash: service.getOwnerContext().ownerHash,
	} })
	await Promise.all([firstRejection, secondRejection])
	assert.equal(worker.terminated, true)
	assert.equal(service.generation, oldGeneration + 1)
	assert.equal(service.getState().status, 'error')
	assert.equal(service.getState().restart_required, true)
	assert.equal(service.getState().last_error, 'kernel crashed')
	assert.equal(service.getState().pty_status, 'ended')
	assert.equal(service.queueLength, 0)
	assert.deepEqual(service.listTerminals(), [])
	assert.equal(terminalEvents.some((event) => event.type === 'reset'), true)
	assert.equal(worker.sent.filter((message) => message.type === 'exec').length, 1)
	await assert.rejects(service.execute('vm_exec', { command: 'three' }), VmRestartRequiredError)
	await tick()
	assert.equal(workers.length, 1)
	assert.equal(worker.sent.filter((message) => message.type === 'exec').length, 1)
	execGate.resolve()
	await tick()
})

test('user switch stops and terminates the old owner before booting the new disk context', async () => {
	const { service, workers, locks } = await serviceHarness()
	await service.ensureBooted()
	const oldOwner = service.getOwnerContext()
	const oldWorker = workers[0]
	await service.configure({ origin: 'https://cloud.example', uid: 'bob' })
	await service.ensureBooted()
	const newOwner = service.getOwnerContext()
	assert.notEqual(oldOwner.diskName, newOwner.diskName)
	assert.equal(oldWorker.terminated, true)
	assert.equal(workers.length, 2)
	assert.notEqual(locks.calls[0].name, locks.calls.at(-1).name)
	const lastBoot = workers[1].sent.filter((message) => message.type === 'boot').at(-1)
	assert.equal(lastBoot.payload.owner.diskName, newOwner.diskName)
})

test('sdk loading stays lazy on hello and manifest.sdk remains mandatory', async () => {
	const owner = await createOwnerContext('https://cloud.example', 'alice', { subtle: webcrypto.subtle })
	const scope = { postMessage() {} }
	let loads = 0
	const runtime = createVmWorkerRuntime({
		scope,
		loadSdk: async (asset) => {
			loads++
			assert.equal(asset.url, 'https://cloud.example/vm/sdk/web.mjs')
			return {}
		},
	})
	const hello = {
		type: 'hello',
		requestId: 'hello-1',
		generation: 0,
		sessionId: null,
		capability: CAPABILITY,
		ownerHash: owner.ownerHash,
		payload: {
			...ownerPayload(owner),
			sdk: { url: 'https://cloud.example/vm/sdk/web.mjs', bytes: 400, sha256: 'd'.repeat(64) },
		},
	}
	assert.equal(loads, 0)
	await runtime.receive(hello)
	await runtime.receive({ ...hello, requestId: 'hello-2' })
	assert.equal(loads, 1)
	assert.throws(() => createVmWorkerRuntime({ scope }), /sdk or a loader/)
	const missing = await workerHarness()
	missing.image.sdk = null
	await assert.rejects(missing.start(), /invalid vm asset manifest/)
	assert.equal(missing.calls.open.length, 0)
})

test('worker capability and unsupported migrations fail closed', async () => {
	const harness = await workerHarness()
	await harness.call('hello', ownerPayload(harness.owner), { generation: 0 })
	await assert.rejects(harness.call('diskInfo', {}, { generation: 0, capability: 'wrong-capability' }), /capability/)
	const invalid = await workerHarness()
	invalid.image.migration = 'compatible'
	await assert.rejects(invalid.start(), /migration/)
	assert.equal(invalid.calls.create.length, 0)
	const image = manifest()
	image.initialR4 = false
	image.migration = 'new-root-overlay'
	const { service, workers } = await serviceHarness({ manifest: image })
	await assert.rejects(service.ensureBooted(), /migration/)
	assert.equal(workers.length, 0)
})

test('compatible image updates boot inline with the requested CPUs and a persistent overlay', async () => {
	const harness = await workerHarness({ manifest: compatibleManifest() })
	const result = await harness.start({ cpuCount: 2 })
	assert.equal(result.actualCpuCount, 2)
	const options = harness.calls.create[0]
	assert.equal(options.worker, false)
	assert.equal(options.cpus, 2)
	assert.equal(options.disks.length, 1)
	assert.strictEqual(options.disks[0], harness.runtime.disk)
	assert.ok(harness.calls.exec.some((call) => call.file === 'cat' && call.args[0] === '/run/kw-base'))
	assert.ok(harness.calls.exec.some((call) => call.file === 'nproc'))

	const safeMode = await workerHarness({ manifest: compatibleManifest(), overlay: 'upper=tmpfs\n' })
	await assert.rejects(safeMode.start(), /safe mode/)
	assert.equal(safeMode.runtime.kernel, null)

	const unreconciled = await workerHarness({ manifest: compatibleManifest(), apkDatabase: 'present\n' })
	await assert.rejects(unreconciled.start(), /apk database reconciliation/)
	assert.equal(unreconciled.runtime.kernel, null)
})

test('snapshot commit failure leaves the running kernel and does not claim a saved snapshot', async () => {
	const harness = await workerHarness({ encodeError: 'quota exceeded' })
	await harness.start()
	const running = harness.runtime.kernel
	await assert.rejects(harness.call('snapshot', { commitTimeoutMs: 100, terminals: [] }, { generation: 1 }), /quota/)
	assert.strictEqual(harness.runtime.kernel, running)
	assert.equal((await harness.call('snapshotInfo', {}, { generation: 1 })).usage, 0)
})

test('detachable pty restore attaches with replay after the restore result', async () => {
	function fakePty(text = '', hold = false) {
		let controller
		let closed = false
		const output = hold ? new ReadableStream({ start(value) { controller = value } }) : readable(text ? [text] : [])
		return {
			sessionId: 'pty-1',
			cols: 80,
			rows: 24,
			output,
			async close() {
				if (closed) { return }
				closed = true
				if (hold) { controller.close() }
			},
			async write() {},
			resize() {},
			kill() {},
		}
	}
	const savedSnapshot = {
		...snapshot(),
		ttys: [{ id: 'pty-1', pid: 10, pts: 1, cols: 80, rows: 24 }],
	}
	const harness = await workerHarness({
		snapshotData: savedSnapshot,
		spawnFactory: () => fakePty('', true),
		attachFactory: () => fakePty('replay'),
	})
	await harness.start()
	await harness.call('ptyOpen', { cols: 80, rows: 24 }, { generation: 1, sessionId: 'client-1' })
	assert.equal(harness.calls.spawn[0].options.detachable, true)
	const terminal = { clientSessionId: 'client-1', ptySessionId: 'pty-1', cols: 80, rows: 24 }
	await harness.call('snapshot', { commitTimeoutMs: 100, terminals: [terminal] }, { generation: 1 })
	const restored = await harness.call('restore', { ...harness.bootPayload(), terminals: [terminal] }, { generation: 2 })
	assert.equal(restored.restored, true)
	assert.equal(restored.terminals[0].ptySessionId, 'pty-1')
	assert.equal(harness.calls.attach[0].options.replay, true)
	const resultIndex = harness.messages.findIndex((message) => message.type === 'result'
		&& message.requestId.startsWith('request-') && message.payload.restored === true)
	const replayIndex = harness.messages.findIndex((message) => message.type === 'chunk'
		&& message.sessionId === 'client-1' && message.payload.text === 'replay')
	assert.ok(resultIndex >= 0 && replayIndex > resultIndex)
})

test('terminal output is bounded outside the store and replayed to the first subscriber', async () => {
	const { service, workers, locks } = await serviceHarness()
	await service.ensureBooted()
	const terminal = await service.openTerminal()
	const worker = workers[0]
	const generation = service.generation
	worker.onmessage({ data: {
		type: 'chunk',
		requestId: 'pty-output',
		generation,
		sessionId: terminal.clientSessionId,
		payload: { stream: 'pty', seq: 1, text: 'early prompt' },
		ownerHash: service.getOwnerContext().ownerHash,
	} })
	assert.equal(service.listTerminals()[0].droppedBytes, 0)
	const events = []
	service.subscribeTerminal(terminal.clientSessionId, (event) => events.push(event))
	assert.equal(events[0].text, 'early prompt')
	assert.equal(events[0].replay, true)
	await service.suspend()
	assert.equal(service.getState().status, 'suspended')
	const suspendedGeneration = service.generation
	await service.resume()
	assert.ok(service.generation > suspendedGeneration)
	assert.equal(service.getState().status, 'ready')
	assert.ok(events.some((event) => event.type === 'reset' && event.restored === true))
	assert.equal(locks.calls.length, 1)
})

test('terminal chunks and new subscriptions stop after profile permission is revoked', async () => {
	const { service, workers } = await serviceHarness()
	await service.ensureBooted()
	const terminal = await service.openTerminal()
	const events = []
	service.subscribeTerminal(terminal.clientSessionId, (event) => events.push(event), profile())
	await service.configure({ profile: profile([]) })
	assert.throws(() => service.subscribeTerminal(terminal.clientSessionId, () => {}, profile([])), /permission denied/)
	workers[0].onmessage({ data: {
		type: 'chunk',
		requestId: 'pty-output',
		generation: service.generation,
		sessionId: terminal.clientSessionId,
		payload: { stream: 'pty', seq: 1, text: 'secret after revocation' },
		ownerHash: service.getOwnerContext().ownerHash,
	} })
	assert.equal(events.length, 0)
	await service.configure({ profile: profile() })
	workers[0].onmessage({ data: {
		type: 'chunk',
		requestId: 'pty-output',
		generation: service.generation,
		sessionId: terminal.clientSessionId,
		payload: { stream: 'pty', seq: 2, text: 'allowed again' },
		ownerHash: service.getOwnerContext().ownerHash,
	} })
	assert.equal(events.at(-1).text, 'allowed again')
})

test('null active profile denies terminal subscription and output', async () => {
	const { service, workers } = await serviceHarness()
	await service.ensureBooted()
	const terminal = await service.openTerminal()
	await service.configure({ profile: null })
	assert.throws(() => service.subscribeTerminal(terminal.clientSessionId, () => {}, null), /permission denied/)
	const events = []
	service.subscribeTerminal(terminal.clientSessionId, (event) => events.push(event), profile())
	await service.configure({ profile: null })
	workers[0].onmessage({ data: {
		type: 'chunk',
		requestId: 'pty-output',
		generation: service.generation,
		sessionId: terminal.clientSessionId,
		payload: { stream: 'pty', seq: 1, text: 'must not leak' },
		ownerHash: service.getOwnerContext().ownerHash,
	} })
	assert.equal(events.length, 0)
})

test('large terminal chunks drain completely in bounded pieces', async () => {
	const { service, workers } = await serviceHarness()
	await service.ensureBooted()
	const terminal = await service.openTerminal()
	const received = []
	service.subscribeTerminal(terminal.clientSessionId, (event) => received.push(event.text))
	workers[0].onmessage({ data: {
		type: 'chunk',
		requestId: 'pty-output',
		generation: service.generation,
		sessionId: terminal.clientSessionId,
		payload: { stream: 'pty', seq: 1, text: 'x'.repeat(100_000) },
		ownerHash: service.getOwnerContext().ownerHash,
	} })
	await waitFor(() => received.join('').length === 100_000)
	assert.equal(received.join(''), 'x'.repeat(100_000))
	assert.ok(received.every((text) => text.length <= 64 * 1024))
})

test('open approval pauses idle suspend until it is resolved', async () => {
	const timers = manualTimers()
	const { service } = await serviceHarness({
		settings: { vm_idle_minutes: 1 },
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
	})
	await service.ensureBooted()
	assert.ok([...timers.tasks.values()].some((task) => task.ms === 60_000))
	const before = [...timers.tasks.keys()]
	service.setApprovalPending(false)
	assert.deepEqual([...timers.tasks.keys()], before)
	service.setApprovalPending(true)
	assert.equal(timers.tasks.size, 0)
	service.setApprovalPending(false)
	assert.ok([...timers.tasks.values()].some((task) => task.ms === 60_000))
})

test('idle snapshot is armed after boot and keeps tab ownership', async () => {
	const timers = manualTimers()
	const { service, workers, locks } = await serviceHarness({
		settings: { vm_idle_minutes: 1 },
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
	})
	await service.ensureBooted()
	assert.ok([...timers.tasks.values()].some((task) => task.ms === 60_000))
	timers.run(60_000)
	await waitFor(() => service.getState().status === 'suspended')
	assert.equal(workers[0].sent.filter((message) => message.type === 'snapshot').length, 1)
	assert.equal(service.getState().ownership, 'owner')
	assert.equal(locks.calls.length, 1)
})

test('2048 and 4096 mib refuse ram snapshots and idle only stops after sync', async () => {
	for (const memory of [2048, 4096]) {
		const timers = manualTimers()
		const { service, workers } = await serviceHarness({
			settings: { vm_memory_mib: memory, vm_idle_minutes: 1 },
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
		})
		await assert.rejects(service.suspend(), /1024/)
		assert.equal(workers.length, 0)
		await service.ensureBooted()
		timers.run(60_000)
		await waitFor(() => service.getState().status === 'stopped')
		assert.equal(workers[0].sent.filter((message) => message.type === 'snapshot').length, 0)
		assert.equal(workers[0].sent.filter((message) => message.type === 'stop').length, 1)
		assert.equal(service.getState().ownership, 'owner')
	}
})

test('reset deletes vm data without an automatic reboot', async () => {
	const { service, workers } = await serviceHarness()
	await service.ensureBooted()
	await service.openTerminal()
	await service.resetDataDisk()
	await tick()
	assert.equal(workers.length, 1)
	assert.equal(workers[0].terminated, true)
	assert.equal(workers[0].sent.filter((message) => message.type === 'reset').length, 1)
	assert.equal(workers[0].sent.filter((message) => message.type === 'boot').length, 1)
	assert.equal(service.getState().status, 'stopped')
	assert.equal(service.getState().disk_usage, 0)
	assert.equal(service.getState().snapshot_usage, 0)
	assert.equal(service.getState().ownership, 'released')
})

test('master off stops and releases the owner and rejects new work', async () => {
	const { service, workers } = await serviceHarness()
	await service.ensureBooted()
	await service.configure({ settings: { vm_enabled: false } })
	assert.equal(service.getState().status, 'disabled')
	assert.equal(service.getState().ownership, 'released')
	assert.equal(workers[0].terminated, true)
	await assert.rejects(service.execute('vm_exec', { command: 'true' }), VmPermissionError)
	assert.equal(workers.length, 1)
})

test('sync failure keeps restart_required sticky and blocks new jobs', async () => {
	const worker = fakeWorker({ stopHandler: async () => { throw new Error('sync returned false') } })
	const { service } = await serviceHarness({ worker })
	await service.ensureBooted()
	await assert.rejects(service.restart(), /sync returned false/)
	assert.equal(service.getState().restart_required, true)
	assert.match(service.getState().last_error, /sync returned false/)
	await assert.rejects(service.execute('vm_exec', { command: 'new' }), VmRestartRequiredError)
})

test('queued operation keeps its frozen profile across an active profile change', async () => {
	const first = deferred()
	const worker = fakeWorker({
		execHandler: async (message) => {
			if (message.payload.file === 'one') { await first.promise }
			return {
				ok: true,
				exit_code: 0,
				signal: null,
				timed_out: false,
				duration_ms: 1,
				cwd: '/workspace',
				generation: message.generation,
				stdout: message.payload.file,
				stderr: '',
				stdout_truncated: false,
				stderr_truncated: false,
				truncated: false,
				needsRestart: false,
			}
		},
	})
	const { service } = await serviceHarness({ worker })
	await service.ensureBooted()
	const operationProfile = profile()
	const one = service.execute('vm_exec', { command: 'one' }, { profile: operationProfile })
	const two = service.execute('vm_exec', { command: 'two' }, { profile: operationProfile })
	await waitFor(() => worker.sent.filter((message) => message.type === 'exec').length === 1)
	operationProfile.enabled_tools.length = 0
	service.setActiveProfile(profile([]))
	first.resolve()
	await Promise.all([one, two])
	assert.equal(worker.sent.filter((message) => message.type === 'exec').length, 2)
})

test('manifest rpc payload is a whitelist and contains no extra secrets or proxies', async () => {
	const image = { ...manifest(), apiKey: 'must-not-reach-the-worker' }
	const { service, workers } = await serviceHarness({ manifest: image })
	await service.ensureBooted()
	const boot = workers[0].sent.find((message) => message.type === 'boot')
	assert.equal(boot.payload.manifest.apiKey, undefined)
	assert.equal(boot.payload.manifest.kernel.url, image.kernel.url)
})

test('fileImport uses root helper with binary stdin, exact metadata and a single-use requestId', async () => {
	const fakes = []
	const harness = await workerHarness({
		spawnFactory: () => {
			const fake = binaryProcess()
			fakes.push(fake)
			return fake.process
		},
	})
	await harness.start()
	const payload = importPayload()
	const result = await harness.call('fileImport', payload, { generation: 1, requestId: 'rpc-import-1' })
	const fake = fakes[0]
	assert.deepEqual(result, {
		ok: true,
		requestId: payload.requestId,
		generation: 1,
		profileId: 42,
		path: 'folder/raw.bin',
		size: 4,
		sha256: payload.sha256,
	})
	assert.equal(harness.calls.spawn.length, 1)
	const spawn = harness.calls.spawn[0]
	assert.equal(spawn.file, VM_FILE_HELPER)
	assert.deepEqual(spawn.args, ['import', 'folder/raw.bin', '0', '4'])
	assert.equal(spawn.options.user, 'root')
	assert.equal(spawn.options.cwd, '/workspace')
	assert.equal(spawn.options.pty, false)
	assert.equal(spawn.options.env.USER, 'root')
	assert.equal(fake.input.length, 1)
	assert.deepEqual(new Uint8Array(fake.input[0]), new Uint8Array([0, 255, 1, 2]))
	assert.equal(fake.closed, true)

	await assert.rejects(
		harness.call('fileImport', payload, { generation: 1, requestId: 'rpc-import-replay' }),
		/consumed or invalidated/,
	)
	assert.equal(harness.calls.spawn.length, 1)
	const overwrite = importPayload({ requestId: 'transfer-import-2', overwrite: true })
	await harness.call('fileImport', overwrite, { generation: 1 })
	assert.deepEqual(harness.calls.spawn[1].args, ['import', 'folder/raw.bin', '1', '4'])
})

test('fileImport rejects a short write when the helper reports an expected-size mismatch', async () => {
	const fake = binaryProcess({
		inputLimit: 2,
		stderr: [encoder.encode('input ended before expected size\n')],
		ended: Promise.resolve({ type: 'exit', code: 5 }),
	})
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	await assert.rejects(
		harness.call('fileImport', importPayload(), { generation: 1, requestId: 'rpc-import-short-write' }),
		(error) => error.payload.message.includes('vm file helper failed (5)')
			&& error.payload.message.includes('input ended before expected size'),
	)
	assert.deepEqual(harness.calls.spawn[0].args, ['import', 'folder/raw.bin', '0', '4'])
	assert.equal(fake.input[0].byteLength, 2)
	assert.equal(fake.closed, true)
	assert.equal(harness.messages.some((message) => message.type === 'result'
		&& message.requestId === 'rpc-import-short-write'), false)
})

test('fileImport rejects bad size, hash, paths, bytes and extra context before spawn', async () => {
	const harness = await workerHarness()
	await harness.start()
	const invalid = [
		importPayload({ requestId: 'bad-size', size: 5 }),
		importPayload({ requestId: 'bad-hash', sha256: '0'.repeat(64) }),
		importPayload({ requestId: 'bad-path', path: '../escape' }),
		importPayload({ requestId: 'bad-absolute', path: '/etc/passwd' }),
		importPayload({ requestId: 'bad-segment', path: 'a//b' }),
		importPayload({ requestId: 'bad-leaf', path: 'a'.repeat(256) }),
		importPayload({ requestId: 'bad-bytes', bytes: new Uint8Array([1]) }),
		importPayload({ requestId: 'too-big', size: VM_FILE_MAX_BYTES + 1 }),
		importPayload({ requestId: 'bad-context', credential: 'secret' }),
	]
	for (const payload of invalid) {
		await assert.rejects(harness.call('fileImport', payload, { generation: 1 }), Error, payload.requestId)
	}
	assert.equal(harness.calls.spawn.length, 0)
	await assert.rejects(
		harness.call('fileExport', exportPayload({ bytes: new ArrayBuffer(1) }), { generation: 1 }),
		/unexpected vm file request field/,
	)
	await assert.rejects(
		harness.call('fileExport', exportPayload({ requestId: 'stale-and-reused', generation: 0 }), { generation: 1 }),
		/stale vm file transfer generation/,
	)
	await assert.rejects(
		harness.call('fileExport', exportPayload({ requestId: 'stale-and-reused', generation: 1 }), { generation: 1 }),
		/consumed or invalidated/,
	)
	assert.equal(harness.calls.spawn.length, 0)
})

test('fileExport uses uid 1000 and returns exact binary metadata with a transferable ArrayBuffer', async () => {
	const body = Uint8Array.from([0, 255, 4, 0, 99])
	const fake = binaryProcess({ stdout: [body.slice(0, 2), body.slice(2)] })
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const payload = exportPayload()
	const result = await harness.call('fileExport', payload, { generation: 1, requestId: 'rpc-export-1' })
	assert.deepEqual(Object.keys(result).sort(), ['bytes', 'generation', 'ok', 'path', 'profileId', 'requestId', 'sha256', 'size'].sort())
	assert.equal(result.ok, true)
	assert.equal(result.requestId, payload.requestId)
	assert.equal(result.generation, 1)
	assert.equal(result.profileId, 42)
	assert.equal(result.path, payload.path)
	assert.equal(result.size, body.byteLength)
	assert.equal(result.sha256, sha256(body))
	assert.ok(result.bytes instanceof ArrayBuffer)
	assert.deepEqual(new Uint8Array(result.bytes), body)
	const posted = harness.transfers.at(-1)
	assert.equal(posted.message.type, 'result')
	assert.equal(posted.message.requestId, 'rpc-export-1')
	assert.deepEqual(posted.transfer, [result.bytes])
	const spawn = harness.calls.spawn[0]
	assert.equal(spawn.file, VM_FILE_HELPER)
	assert.deepEqual(spawn.args, ['export', 'folder/raw.bin'])
	assert.equal(spawn.options.user, 1000)
	assert.equal(spawn.options.env.USER, 'user')
	assert.equal(fake.input.length, 0)
	assert.equal(fake.closed, true)
})

test('fileStat returns only exact metadata, uses uid 1000 and preserves single-use ids', async () => {
	const fake = binaryProcess({ stdout: [encoder.encode('6 1700000000 123456789\n')] })
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const payload = statPayload()
	const result = await harness.call('fileStat', payload, { generation: 1, requestId: 'rpc-stat-1' })
	assert.deepEqual(result, {
		ok: true,
		requestId: payload.requestId,
		generation: 1,
		profileId: 42,
		path: 'folder/raw.bin',
		size: 6,
		mtime_ns: '1700000000123456789',
	})
	assert.equal('bytes' in result, false)
	assert.equal('sha256' in result, false)
	assert.deepEqual(harness.transfers.at(-1).transfer, [])
	const spawn = harness.calls.spawn[0]
	assert.equal(spawn.file, VM_FILE_HELPER)
	assert.deepEqual(spawn.args, ['stat', 'folder/raw.bin'])
	assert.equal(spawn.options.user, 1000)
	assert.equal(spawn.options.env.USER, 'user')
	assert.equal(fake.input.length, 0)
	await assert.rejects(
		harness.call('fileStat', payload, { generation: 1, requestId: 'rpc-stat-replay' }),
		/consumed or invalidated/,
	)
	await assert.rejects(
		harness.call('fileStat', statPayload({ requestId: 'stat-extra', bytes: new ArrayBuffer(1) }), { generation: 1 }),
		/unexpected vm file request field/,
	)
	assert.equal(harness.calls.spawn.length, 1)
})

test('fileStat holds the finite slot and uses the shared abort path', async () => {
	const fake = controlledBinaryProcess()
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const pending = harness.call('fileStat', statPayload(), { generation: 1, requestId: 'rpc-stat-active' })
	const rejection = assert.rejects(pending, { name: 'AbortError' })
	await waitFor(() => harness.calls.spawn.length === 1)
	await assert.rejects(
		harness.call('fileExport', exportPayload({ requestId: 'transfer-during-stat' }), { generation: 1 }),
		/another finite vm job is active/,
	)
	await harness.runtime.receive({
		type: 'cancel',
		requestId: 'rpc-stat-active',
		generation: 1,
		sessionId: null,
		payload: {},
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	})
	await rejection
	assert.equal(harness.calls.spawn.length, 1)
	assert.deepEqual(fake.signals, ['SIGTERM'])
})

test('fileStat rejects malformed metadata and mtime nanoseconds outside the timespec range', async () => {
	for (const output of ['6 1 1000000000\n', '6 1 2\nextra', '52428801 1 0\n', 'not stat']) {
		const fake = binaryProcess({ stdout: [encoder.encode(output)] })
		const harness = await workerHarness({ spawnFactory: () => fake.process })
		await harness.start()
		await assert.rejects(harness.call('fileStat', statPayload(), { generation: 1 }), /invalid vm file stat/)
		assert.equal(harness.messages.some((message) => message.type === 'result' && message.payload.ok === true), false)
	}
})

test('file helper errors discard partial export and map exit 3/4 without allowing replay', async () => {
	const partial = binaryProcess({
		stdout: [Uint8Array.from([1, 2, 3])],
		stderr: [new Uint8Array(128 * 1024).fill(65)],
		ended: Promise.resolve({ type: 'exit', code: 1 }),
	})
	const harness = await workerHarness({ spawnFactory: () => partial.process })
	await harness.start()
	const payload = exportPayload()
	await assert.rejects(
		harness.call('fileExport', payload, { generation: 1, requestId: 'rpc-export-failure' }),
		(error) => error.message.length <= 500 && /vm file helper failed \(1\)/.test(error.message),
	)
	assert.equal(harness.messages.some((message) => message.type === 'result' && message.requestId === 'rpc-export-failure'), false)
	await assert.rejects(
		harness.call('fileExport', payload, { generation: 1, requestId: 'rpc-export-replay' }),
		/consumed or invalidated/,
	)
	assert.equal(harness.calls.spawn.length, 1)

	for (const [code, expected] of [[3, 'EFBIG'], [4, 'EEXIST']]) {
		const failed = binaryProcess({ ended: Promise.resolve({ type: 'exit', code }) })
		const other = await workerHarness({ spawnFactory: () => failed.process })
		await other.start()
		await assert.rejects(
			other.call('fileImport', importPayload(), { generation: 1 }),
			(error) => error.payload.code === expected,
		)
	}
})

test('fileExport drains but rejects output beyond 50 MiB and never posts the bytes', async () => {
	const chunk = new Uint8Array(1024 * 1024)
	const fake = binaryProcess({ stdout: Array.from({ length: 51 }, () => chunk) })
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	await assert.rejects(
		harness.call('fileExport', exportPayload(), { generation: 1, requestId: 'rpc-export-large' }),
		(error) => error.payload.code === 'EFBIG' && /50 MiB/.test(error.message),
	)
	assert.equal(harness.messages.some((message) => message.type === 'result' && message.requestId === 'rpc-export-large'), false)
	assert.equal(harness.transfers.some((entry) => entry.message.requestId === 'rpc-export-large' && entry.transfer.length > 0), false)
})

test('file transfer abort waits for a real signal before close and invalidates the requestId', async () => {
	const fake = controlledBinaryProcess()
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const payload = importPayload()
	const pending = harness.call('fileImport', payload, { generation: 1, requestId: 'rpc-import-abort' })
	const rejection = assert.rejects(pending, (error) => error.name === 'AbortError' && error.payload.needsRestart !== true)
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.runtime.receive({
		type: 'cancel',
		requestId: 'rpc-import-abort',
		generation: 1,
		sessionId: null,
		payload: { reason: 'user abort' },
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	})
	await rejection
	assert.equal(fake.signals[0], 'SIGTERM')
	assert.equal(fake.closeCalls, 1)
	assert.equal(fake.signals.includes('SIGKILL'), false)
	await assert.rejects(
		harness.call('fileImport', payload, { generation: 1, requestId: 'rpc-import-abort-replay' }),
		/consumed or invalidated/,
	)
	assert.equal(harness.calls.spawn.length, 1)
})

test('file transfer timeout kills and cleans up instead of returning partial bytes', async () => {
	const timers = manualTimers()
	const fake = controlledBinaryProcess()
	const harness = await workerHarness({
		spawnFactory: () => fake.process,
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
	})
	await harness.start()
	const pending = harness.call('fileExport', exportPayload(), { generation: 1, requestId: 'rpc-export-timeout' })
	const rejection = assert.rejects(pending, (error) => error.name === 'TimeoutError' && error.payload.needsRestart === true)
	await waitFor(() => harness.calls.spawn.length === 1)
	timers.run(120_000)
	await rejection
	assert.equal(fake.signals[0], 'SIGTERM')
	assert.equal(fake.closeCalls, 1)
	assert.equal(harness.messages.some((message) => message.type === 'result' && message.requestId === 'rpc-export-timeout'), false)
})

test('file timeout also escalates and remains needsRestart when close never proves exit', async () => {
	const timers = manualTimers()
	const fake = controlledBinaryProcess({ autoTerminate: false, closeEnds: false })
	const harness = await workerHarness({
		spawnFactory: () => fake.process,
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
	})
	await harness.start()
	const pending = harness.call('fileExport', exportPayload(), { generation: 1, requestId: 'rpc-export-kill-timeout' })
	const rejection = assert.rejects(pending, (error) => error.name === 'TimeoutError' && error.payload.needsRestart === true)
	await waitFor(() => harness.calls.spawn.length === 1)
	timers.run(120_000)
	timers.run(1000)
	assert.deepEqual(fake.signals, ['SIGTERM', 'SIGKILL'])
	assert.equal(fake.closeCalls, 0)
	timers.run(1000)
	await rejection
	assert.equal(fake.closeCalls, 1)
})

test('file abort escalates TERM to KILL and gives up uncertain without treating close as exit', async () => {
	const timers = manualTimers()
	const fake = controlledBinaryProcess({ autoTerminate: false, closeEnds: false })
	const harness = await workerHarness({
		spawnFactory: () => fake.process,
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
	})
	await harness.start()
	const pending = harness.call('fileImport', importPayload(), { generation: 1, requestId: 'rpc-import-kill' })
	const rejection = assert.rejects(pending, (error) => error.name === 'AbortError' && error.payload.needsRestart === true)
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.runtime.receive({
		type: 'cancel',
		requestId: 'rpc-import-kill',
		generation: 1,
		sessionId: null,
		payload: { reason: 'user abort' },
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	})
	await waitFor(() => fake.signals.length === 1)
	await tick()
	assert.deepEqual(fake.signals, ['SIGTERM'])
	assert.equal(fake.closeCalls, 0)
	timers.run(1000)
	assert.deepEqual(fake.signals, ['SIGTERM', 'SIGKILL'])
	assert.equal(fake.closeCalls, 0)
	timers.run(1000)
	await rejection
	assert.equal(fake.closeCalls, 1)
})

test('file abort still waits after KILL and accepts a subsequent real signal', async () => {
	const timers = manualTimers()
	const fake = controlledBinaryProcess({ autoTerminate: false })
	const harness = await workerHarness({
		spawnFactory: () => fake.process,
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
	})
	await harness.start()
	const pending = harness.call('fileExport', exportPayload(), { generation: 1, requestId: 'rpc-export-kill-exit' })
	const rejection = assert.rejects(pending, (error) => error.name === 'AbortError' && error.payload.needsRestart !== true)
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.runtime.receive({
		type: 'cancel',
		requestId: 'rpc-export-kill-exit',
		generation: 1,
		sessionId: null,
		payload: {},
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	})
	await waitFor(() => fake.signals.length === 1)
	timers.run(1000)
	assert.deepEqual(fake.signals, ['SIGTERM', 'SIGKILL'])
	assert.equal(fake.closeCalls, 0)
	fake.finish({ type: 'signal', signal: 9 })
	await rejection
	assert.equal(fake.closeCalls, 1)
})

test('closed and lost file helper statuses are uncertain and require restart', async () => {
	for (const type of ['closed', 'lost']) {
		const fake = binaryProcess({ ended: Promise.resolve({ type }) })
		const harness = await workerHarness({ spawnFactory: () => fake.process })
		await harness.start()
		await assert.rejects(
			harness.call('fileExport', exportPayload(), { generation: 1 }),
			(error) => error.payload.needsRestart === true,
		)
	}
})

test('lifecycle waits for file cleanup even when a separate cancel invalidated the id first', async () => {
	const fake = controlledBinaryProcess({ autoTerminate: false })
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const pending = harness.call('fileExport', exportPayload(), { generation: 1, requestId: 'rpc-cancel-then-stop' })
	const rejection = assert.rejects(pending, { name: 'AbortError' })
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.runtime.receive({
		type: 'cancel',
		requestId: 'rpc-cancel-then-stop',
		generation: 1,
		sessionId: null,
		payload: {},
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	})
	await waitFor(() => fake.signals.length === 1)
	let stopped = false
	const stopping = harness.call('stop', { sync: true }, { generation: 2, requestId: 'rpc-stop-after-cancel' }).then((value) => {
		stopped = true
		return value
	})
	await tick()
	assert.equal(stopped, false)
	assert.equal(harness.calls.stop, 0)
	assert.equal(fake.closeCalls, 0)
	fake.finish({ type: 'signal', signal: 15 })
	await rejection
	await stopping
	assert.equal(stopped, true)
	assert.equal(harness.calls.stop, 1)
})

test('generation change aborts file cleanup before stop and old ids stay invalid', async () => {
	const fake = controlledBinaryProcess()
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const payload = exportPayload()
	const pending = harness.call('fileExport', payload, { generation: 1, requestId: 'rpc-export-generation' })
	const rejection = assert.rejects(pending, { name: 'AbortError' })
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.call('stop', { sync: true }, { generation: 2, requestId: 'rpc-stop-generation' })
	await rejection
	assert.equal(fake.signals[0], 'SIGTERM')
	assert.equal(fake.closeCalls, 1)
	assert.equal(harness.runtime.generation, 2)
	await assert.rejects(
		harness.call('fileExport', exportPayload({ generation: 2 }), { generation: 2, requestId: 'rpc-export-generation-replay' }),
		/consumed or invalidated/,
	)
	assert.equal(harness.calls.spawn.length, 1)
})

test('reset invalidates an active file transfer before deleting the disk', async () => {
	const fake = controlledBinaryProcess()
	const harness = await workerHarness({ spawnFactory: () => fake.process })
	await harness.start()
	const payload = importPayload()
	const pending = harness.call('fileImport', payload, { generation: 1, requestId: 'rpc-import-reset' })
	const rejection = assert.rejects(pending, { name: 'AbortError' })
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.call('reset', {}, { generation: 1, requestId: 'rpc-reset' })
	await rejection
	assert.equal(harness.calls.reset.length, 1)
	assert.equal(fake.closeCalls, 1)
	await assert.rejects(
		harness.call('fileImport', payload, { generation: 1, requestId: 'rpc-import-reset-replay' }),
		/consumed or invalidated/,
	)
	assert.equal(harness.calls.spawn.length, 1)
})

test('ensureOwnership checks support and lock without creating a worker or booting', async () => {
	const { service, workers, locks } = await serviceHarness()
	const states = await Promise.all([service.ensureOwnership(), service.ensureOwnership()])
	assert.equal(states[0].supported, true)
	assert.equal(states[0].ownership, 'owner')
	assert.equal(states[1].ownership, 'owner')
	assert.equal(workers.length, 0)
	assert.equal(locks.calls.length, 1)
	assert.equal(service.getState().status, 'idle')

	const denied = await serviceHarness({ profile: profile([]) })
	await assert.rejects(denied.service.ensureOwnership(), VmPermissionError)
	assert.equal(denied.workers.length, 0)
	assert.equal(denied.locks.calls.length, 0)
	const blocked = await serviceHarness({ lockAvailable: false })
	await assert.rejects(blocked.service.ensureOwnership(), VmOwnershipError)
	assert.equal(blocked.workers.length, 0)
	assert.equal(blocked.service.getState().ownership, 'blocked')
	const unsupported = await serviceHarness({ supportCheck: async () => ({ ok: false, problems: ['no jspi'] }) })
	await assert.rejects(unsupported.service.ensureOwnership(), /no jspi/)
	assert.equal(unsupported.workers.length, 0)
	assert.equal(unsupported.locks.calls.length, 0)
	assert.equal(unsupported.service.getState().status, 'unsupported')
})

test('file abort holds the serial queue slot until worker cleanup answers', async () => {
	const cancelSeen = deferred()
	const cleanup = deferred()
	const worker = fakeWorker({
		fileHandler: () => new Promise(() => {}),
		onCancel: (message) => {
			cancelSeen.resolve()
			cleanup.promise.then(() => {
				worker.onmessage({ data: {
					type: 'error',
					requestId: message.requestId,
					generation: message.generation,
					sessionId: null,
					payload: { name: 'AbortError', message: 'cleanup done' },
					ownerHash: message.ownerHash,
				} })
			})
		},
	})
	const { service } = await serviceHarness({ worker })
	await service.ensureBooted()
	const controller = new AbortController()
	const first = service.enqueueFinite({
		kind: 'vm_import_file',
		request: {},
		context: { profile: profile(), signal: controller.signal },
		run: async ({ rpc, signal }) => rpc('fileImport', {}, { signal, timeoutMs: 120_000 }),
	})
	const firstRejection = assert.rejects(first, { name: 'AbortError' })
	await waitFor(() => worker.sent.some((message) => message.type === 'fileImport'))
	let secondRuns = 0
	const second = service.enqueueFinite({
		kind: 'vm_export_file',
		request: {},
		context: { profile: profile() },
		run: async () => {
			secondRuns++
			return { ok: true }
		},
	})
	controller.abort(new Error('operation aborted'))
	await cancelSeen.promise
	await tick()
	assert.equal(secondRuns, 0)
	cleanup.resolve()
	await firstRejection
	assert.deepEqual(await second, { ok: true })
	assert.equal(secondRuns, 1)
})

test('stale cancel cannot abort a request from the new generation', async () => {
	const first = controlledBinaryProcess()
	const second = controlledBinaryProcess()
	const processes = [first.process, second.process]
	const harness = await workerHarness({ spawnFactory: () => processes.shift() })
	await harness.start()
	const oldPending = harness.call('fileExport', exportPayload(), { generation: 1, requestId: 'rpc-old-export' })
	const oldRejection = assert.rejects(oldPending, { name: 'AbortError' })
	await waitFor(() => harness.calls.spawn.length === 1)
	await harness.call('stop', { sync: true }, { generation: 2 })
	await oldRejection
	await harness.call('boot', harness.bootPayload(), { generation: 3 })

	const pending = harness.call('fileExport', exportPayload({
		requestId: 'transfer-new-generation',
		generation: 3,
	}), { generation: 3, requestId: 'rpc-new-export' })
	const rejection = assert.rejects(pending, { name: 'AbortError' })
	await waitFor(() => harness.calls.spawn.length === 2)
	await harness.runtime.receive({
		type: 'cancel',
		requestId: 'rpc-new-export',
		generation: 2,
		sessionId: null,
		payload: { reason: 'stale cancel' },
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	})
	await tick()
	assert.equal(second.signals.length, 0)
	assert.equal(second.closeCalls, 0)
	await harness.runtime.receive({
		type: 'cancel',
		requestId: 'rpc-new-export',
		generation: 3,
		sessionId: null,
		payload: { reason: 'current cancel' },
		ownerHash: harness.owner.ownerHash,
		capability: CAPABILITY,
	})
	await rejection
	assert.equal(second.signals[0], 'SIGTERM')
})

test('late disk callbacks keep their original generation', async () => {
	let reportDiskError
	const harness = await workerHarness({
		diskFactory: (options, disk) => {
			reportDiskError = options.onError
			return disk
		},
	})
	await harness.start()
	await harness.call('stop', { sync: true }, { generation: 2 })
	reportDiskError(new Error('late disk failure'))
	const event = harness.messages.findLast((message) => message.type === 'diskError')
	assert.equal(event.generation, 1)
	assert.equal(harness.runtime.generation, 2)
})
