/** Run: node --test src/services/vmService.test.js */

/* eslint @stylistic/max-statements-per-line: off */

import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { test } from 'node:test'
import {
	checkBrowserSupport,
	createVmService,
	VM_BOOT_TIMEOUT_MS,
	VmPermissionError,
	VmRestartRequiredError,
} from './vm.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function deferred() {
	let resolve
	let reject
	const promise = new Promise((res, rej) => { resolve = res; reject = rej })
	return { promise, resolve, reject }
}

function profile() {
	return { id: 7, enabled_tools: ['linux_vm', 'nc_vm_bridge'] }
}

function manifest(sdkUrl = 'https://cloud.example/vm/sdk-old.mjs') {
	return {
		manifestVersion: 1,
		sdkVersion: 'sdk-test',
		sdk: { url: sdkUrl, bytes: 400, sha256: 'd'.repeat(64) },
		kernelVersion: 'kernel-test',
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
			bytes: 3,
			sha256: 'c'.repeat(64),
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

function fakeLocks() {
	const calls = []
	return {
		calls,
		locks: {
			request(name, options, callback) {
				calls.push({ name, options })
				return callback({ name })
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
				queueMicrotask(() => worker.onmessage?.({ data: {
					type,
					requestId: message.requestId,
					generation: message.generation,
					sessionId: message.sessionId,
					payload,
					ownerHash: message.ownerHash,
				} }))
			}
			Promise.resolve().then(async () => {
				try {
					let payload = { ok: true, ready: true }
					if (message.type === 'boot' || message.type === 'restore') {
						payload = options.bootHandler
							? await options.bootHandler(message)
							: {
									restored: message.type === 'restore',
									terminals: [],
									actualMemoryMiB: message.payload.settings.memoryMiB,
									actualCpuCount: message.payload.settings.cpuCount,
									diskUsage: 100,
									snapshotUsage: 0,
								}
					} else if (message.type === 'exec') {
						payload = options.execHandler
							? await options.execHandler(message)
							: { ok: true, timed_out: false, needsRestart: false }
					} else if (message.type === 'fileStat') {
						if (options.fileStatHandler) {
							payload = await options.fileStatHandler(message)
						} else {
							payload = {
								ok: true,
								requestId: message.payload.requestId,
								generation: message.generation,
								profileId: message.payload.profileId,
								path: message.payload.path,
								size: 3,
								mtime_ns: '100',
							}
						}
					} else if (message.type === 'fileImport' || message.type === 'fileExport') {
						payload = options.fileHandler ? await options.fileHandler(message) : { ok: true }
					} else if (message.type === 'stop') {
						payload = options.stopHandler
							? await options.stopHandler(message)
							: { stopped: true }
					} else if (message.type === 'snapshot') {
						payload = options.snapshotHandler ? await options.snapshotHandler(message) : { usage: 0, meta: null }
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
	const locks = fakeLocks()
	let uuid = 0
	const service = createVmService({
		navigator: locks,
		crypto: webcrypto,
		supportCheck: async () => ({ ok: true, problems: [] }),
		randomUUID: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}`,
		workerFactory: () => {
			const worker = options.workerFactory ? options.workerFactory() : fakeWorker(options)
			workers.push(worker)
			return worker
		},
		setTimeout: options.setTimeout ?? globalThis.setTimeout,
		clearTimeout: options.clearTimeout ?? globalThis.clearTimeout,
	})
	await service.configure({
		origin: 'https://cloud.example',
		uid: 'alice',
		settings: { vm_enabled: true, vm_idle_minutes: 0 },
		manifest: options.manifest ?? manifest(),
		profile: profile(),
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

function job(kind, run, extra = {}) {
	return {
		kind,
		request: {},
		context: { profile: profile() },
		run,
		...extra,
	}
}

test('memory64=false fails support even when every other smoke check passes', async () => {
	const wasm = {
		instantiate() {},
		validate: () => false,
		Module: class {},
		Instance: class { constructor() { this.exports = { g() {} } } },
		Suspending: class { constructor(callback) { this.callback = callback } },
		promising: () => async () => 42,
	}
	const report = await checkBrowserSupport({ wasm })
	assert.equal(report.ok, false)
	assert.equal(report.jspi, true)
	assert.equal(report.memory64, false)
	assert.deepEqual(report.problems, ['WebAssembly memory64 is unavailable'])
	wasm.validate = () => true
	assert.equal((await checkBrowserSupport({ wasm })).ok, true)
})

test('two CPUs require isolation and fail instead of silently using one', async () => {
	const wasm = {
		instantiate() {},
		validate: () => true,
		Module: class {},
		Instance: class { constructor() { this.exports = { g() {} } } },
		Suspending: class { constructor(callback) { this.callback = callback } },
		promising: () => async () => 42,
	}
	const blocked = await checkBrowserSupport({ wasm, cpus: 2, crossOriginIsolated: false })
	assert.equal(blocked.ok, false)
	assert.ok(blocked.problems.some((problem) => problem.includes('cross-origin isolation')))
	const allowed = await checkBrowserSupport({
		wasm,
		cpus: 2,
		crossOriginIsolated: true,
		sharedArrayBuffer: SharedArrayBuffer,
		worker: class {},
		atomics: { waitAsync() {} },
	})
	assert.equal(allowed.ok, true)
})

test('job rpc is hard-bound to its declared kind in both directions', async () => {
	const { service, workers } = await serviceHarness()
	await service.ensureBooted()
	const worker = workers[0]
	const cases = [
		['vm_exec', ['exec'], ['fileStat', 'fileImport', 'ptyOpen', 'stop']],
		['vm_bash', ['exec'], ['fileExport', 'ptyOpen']],
		['vm_import_file', ['fileImport'], ['fileStat', 'fileExport', 'ptyOpen', 'stop']],
		['vm_export_file', ['fileStat', 'fileExport'], ['fileImport', 'ptyOpen', 'stop']],
		['vm_file_stat', ['fileStat'], ['fileImport', 'fileExport', 'ptyOpen', 'stop']],
	]
	for (const [kind, allowedTypes, foreignTypes] of cases) {
		for (const allowed of allowedTypes) {
			const result = await service.enqueueFinite(job(kind, ({ rpc }) => rpc(allowed, {})))
			assert.equal(result.ok, true)
		}
		for (const foreign of foreignTypes) {
			const sentBefore = worker.sent.length
			await assert.rejects(
				service.enqueueFinite(job(kind, ({ rpc }) => rpc(foreign, {}))),
				VmPermissionError,
			)
			assert.equal(worker.sent.length, sentBefore, `${kind} sent forbidden ${foreign}`)
		}
	}
})

test('statFile boots once when approved, uses the exact contract and validates results', async () => {
	const { service, workers } = await serviceHarness({
		fileStatHandler: (message) => ({
			ok: true,
			requestId: message.payload.requestId,
			generation: message.generation,
			profileId: message.payload.profileId,
			path: message.payload.path,
			size: 3,
			mtime_ns: message.payload.requestId === 'bad-stat' ? 100 : '100',
		}),
	})
	const result = await service.statFile({
		path: '/workspace/folder/raw.bin',
		requestId: 'stat-request',
		profileId: 7,
	}, { profile: profile(), approvedGeneration: 0, allowInitialBoot: true })
	assert.equal(service.generation, 1)
	assert.deepEqual(result, {
		ok: true,
		requestId: 'stat-request',
		generation: 1,
		profileId: 7,
		path: 'folder/raw.bin',
		size: 3,
		mtime_ns: '100',
	})
	const call = workers[0].sent.find((message) => message.type === 'fileStat')
	assert.deepEqual(call.payload, {
		requestId: 'stat-request',
		generation: 1,
		profileId: 7,
		path: 'folder/raw.bin',
	})
	await assert.rejects(service.statFile({ path: 'folder/raw.bin', requestId: 'bad-stat' }, {
		profile: profile(),
		approvedGeneration: 1,
	}), /mtime_ns/)
	const defaultProfile = await service.statFile({ path: 'folder/raw.bin', requestId: 'default-profile' }, {
		approvedGeneration: 1,
	})
	assert.equal(defaultProfile.profileId, 7)
})

test('statFile jobs are serial and share the finite queue', async () => {
	const gate = deferred()
	const { service, workers } = await serviceHarness({
		fileStatHandler: async (message) => {
			if (message.payload.path === 'one') { await gate.promise }
			return {
				ok: true,
				requestId: message.payload.requestId,
				generation: message.generation,
				profileId: message.payload.profileId,
				path: message.payload.path,
				size: 1,
				mtime_ns: '1',
			}
		},
	})
	await service.ensureBooted()
	const generation = service.generation
	const first = service.statFile({ path: 'one', requestId: 'one' }, { profile: profile(), approvedGeneration: generation })
	await waitFor(() => workers[0].sent.some((message) => message.type === 'fileStat'))
	const second = service.statFile({ path: 'two', requestId: 'two' }, { profile: profile(), approvedGeneration: generation })
	await tick()
	assert.equal(workers[0].sent.filter((message) => message.type === 'fileStat').length, 1)
	gate.resolve()
	await Promise.all([first, second])
	assert.equal(workers[0].sent.filter((message) => message.type === 'fileStat').length, 2)
})

test('approval permits one fresh idle/stopped boot but rejects late, restore and unapproved boots', async () => {
	const allowed = await serviceHarness()
	await allowed.service.execute('vm_exec', { command: 'true' }, {
		profile: profile(),
		approvedGeneration: 0,
		allowInitialBoot: true,
	})
	assert.equal(allowed.service.generation, 1)
	await assert.rejects(allowed.service.execute('vm_exec', { command: 'late' }, {
		profile: profile(),
		approvedGeneration: 0,
		allowInitialBoot: true,
	}), { name: 'VmStaleError' })
	assert.equal(allowed.workers[0].sent.filter((message) => message.type === 'boot').length, 1)
	await allowed.service.stop()
	const stoppedGeneration = allowed.service.generation
	await allowed.service.execute('vm_exec', { command: 'after-stop' }, {
		profile: profile(),
		approvedGeneration: stoppedGeneration,
		allowInitialBoot: true,
	})
	assert.equal(allowed.service.generation, stoppedGeneration + 1)

	const denied = await serviceHarness()
	await assert.rejects(denied.service.execute('vm_exec', { command: 'true' }, {
		profile: profile(),
		approvedGeneration: 0,
		allowInitialBoot: false,
	}), { name: 'VmStaleError' })
	assert.equal(denied.service.generation, 1)

	const restored = await serviceHarness()
	await restored.service.ensureBooted()
	await restored.service.suspend()
	const suspendedGeneration = restored.service.generation
	await assert.rejects(restored.service.execute('vm_exec', { command: 'true' }, {
		profile: profile(),
		approvedGeneration: suspendedGeneration,
		allowInitialBoot: true,
	}), { name: 'VmStaleError' })
	assert.equal(restored.service.generation, suspendedGeneration + 1)
	assert.equal(restored.workers[0].sent.filter((message) => message.type === 'restore').length, 1)
})

test('enqueueFinite also accepts approval fields at job level', async () => {
	const { service } = await serviceHarness()
	const result = await service.enqueueFinite(job('vm_exec', ({ rpc }) => rpc('exec', {}), {
		approvedGeneration: 0,
		allowInitialBoot: true,
	}))
	assert.equal(result.ok, true)
	assert.equal(service.generation, 1)
	await assert.rejects(service.enqueueFinite(job('vm_exec', ({ rpc }) => rpc('exec', {}), {
		approvedGeneration: 0,
		allowInitialBoot: true,
	})), { name: 'VmStaleError' })
})

test('restart invalidates queued jobs bound to the old generation', async () => {
	const gate = deferred()
	const { service, workers } = await serviceHarness({
		execHandler: async (message) => {
			if (message.payload.file === 'one') { await gate.promise }
			return { ok: true, timed_out: false, needsRestart: false }
		},
		onCancel: () => gate.resolve({ ok: true, timed_out: false, needsRestart: false }),
	})
	await service.ensureBooted()
	const approvedGeneration = service.generation
	const first = service.execute('vm_exec', { command: 'one' }, { profile: profile(), approvedGeneration })
	const firstRejection = assert.rejects(first, { name: 'VmStaleError' })
	await waitFor(() => workers[0].sent.some((message) => message.type === 'exec'))
	const second = service.execute('vm_exec', { command: 'two' }, { profile: profile(), approvedGeneration })
	const secondRejection = assert.rejects(second, { name: 'VmStaleError' })
	await service.restart()
	await Promise.all([firstRejection, secondRejection])
	gate.resolve()
	await tick()
	assert.equal(workers.flatMap((worker) => worker.sent).some((message) => message.type === 'exec' && message.payload.file === 'two'), false)
	assert.ok(service.generation > approvedGeneration)
})

test('restart after stop replaces the worker and loads a changed sdk under the same tab lock', async () => {
	const { service, workers, locks } = await serviceHarness()
	await service.ensureBooted()
	const oldWorker = workers[0]
	await service.stop()
	assert.equal(oldWorker.terminated, false)
	const newSdk = 'https://cloud.example/vm/sdk-new.mjs'
	await service.configure({ manifest: manifest(newSdk) })
	await service.restart()
	assert.equal(workers.length, 2)
	assert.equal(oldWorker.terminated, true)
	assert.equal(locks.calls.length, 1)
	const newWorker = workers[1]
	assert.equal(newWorker.sent[0].type, 'hello')
	assert.equal(newWorker.sent[0].payload.sdk.url, newSdk)
	assert.equal(newWorker.sent[1].type, 'boot')
	assert.equal(newWorker.sent[1].payload.manifest.sdk.url, newSdk)
	assert.equal(service.getState().restart_required, false)
})

test('file cleanup deadline terminates, bumps generation and invalidates queued jobs before releasing the slot', async () => {
	const timers = manualTimers()
	const { service, workers } = await serviceHarness({
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
		fileHandler: () => new Promise(() => {}),
	})
	await service.ensureBooted()
	const worker = workers[0]
	const oldGeneration = service.generation
	const controller = new AbortController()
	const first = service.enqueueFinite(job('vm_import_file', ({ rpc }) => rpc('fileImport', {}, { timeoutMs: 120_000 }), {
		context: { profile: profile(), signal: controller.signal },
	}))
	const firstRejection = assert.rejects(first, { name: 'AbortError' })
	await waitFor(() => worker.sent.some((message) => message.type === 'fileImport'))
	let secondRuns = 0
	const second = service.enqueueFinite(job('vm_export_file', async () => {
		secondRuns++
		return { ok: true }
	}))
	const secondRejection = assert.rejects(second, { name: 'VmStaleError' })
	controller.abort(new Error('operation aborted'))
	await tick()
	assert.equal(secondRuns, 0)
	timers.run(5000)
	await Promise.all([firstRejection, secondRejection])
	await waitFor(() => service.getState().current_run === null)
	assert.equal(worker.terminated, true)
	assert.equal(service.generation, oldGeneration + 1)
	assert.equal(service.getState().restart_required, true)
	assert.equal(secondRuns, 0)
	assert.equal(service.getState().ownership, 'owner')
	await assert.rejects(service.execute('vm_exec', { command: 'new' }), VmRestartRequiredError)
	assert.equal(workers.length, 1)
})

test('restart required blocks new work but permits an explicit restart', async () => {
	const { service } = await serviceHarness()
	await service.ensureBooted()
	const terminal = await service.openTerminal()
	await service.configure({ settings: { vm_memory_mib: 1024 } })
	assert.equal(service.getState().restart_required, true)
	await assert.rejects(service.execute('vm_exec', { command: 'true' }), VmRestartRequiredError)
	await assert.rejects(service.writeTerminal(terminal.clientSessionId, 'true\n'), VmRestartRequiredError)
	await service.restart()
	assert.equal(service.getState().restart_required, false)
})

test('kernel exit during a failed snapshot cannot be painted back as ready', async () => {
	const gate = deferred()
	const { service, workers } = await serviceHarness({
		workerFactory: () => fakeWorker({
			snapshotHandler: () => gate.promise,
		}),
	})
	await service.ensureBooted()
	const snapshot = service.suspend()
	const rejection = assert.rejects(snapshot)
	await waitFor(() => workers[0].sent.some((message) => message.type === 'snapshot'))
	workers[0].onmessage({ data: {
		type: 'exit',
		requestId: 'kernel-exit',
		generation: service.generation,
		sessionId: null,
		payload: { kind: 'stopped', reason: 'guest poweroff' },
		ownerHash: service.getOwnerContext().ownerHash,
	} })
	gate.reject(new Error('snapshot failed after guest poweroff'))
	await rejection
	assert.equal(service.getState().status, 'error')
	assert.equal(service.getState().restart_required, true)
	await assert.rejects(service.ensureBooted(), VmRestartRequiredError)
})

test('worker failure invalidates the generation and requires an explicit restart', async () => {
	const { service, workers } = await serviceHarness()
	await service.ensureBooted()
	const oldGeneration = service.generation
	workers[0].onerror({ error: new Error('worker exploded') })
	assert.equal(workers[0].terminated, true)
	assert.equal(service.generation, oldGeneration + 1)
	assert.equal(service.getState().restart_required, true)
	await assert.rejects(service.execute('vm_exec', { command: 'true' }), VmRestartRequiredError)
	await service.restart()
	assert.equal(workers.length, 2)
	assert.equal(service.getState().restart_required, false)
})

test('abort keeps needsRestart from worker error and result responses and cleans before the next job', async () => {
	for (const responseType of ['error', 'result']) {
		const worker = fakeWorker({
			fileHandler: () => new Promise(() => {}),
			onCancel: (message) => {
				queueMicrotask(() => worker.onmessage({ data: {
					type: responseType,
					requestId: message.requestId,
					generation: message.generation,
					sessionId: null,
					payload: responseType === 'error'
						? { name: 'AbortError', message: 'cleanup is uncertain', needsRestart: true }
						: { needsRestart: true },
					ownerHash: message.ownerHash,
				} }))
			},
		})
		const { service } = await serviceHarness({ workerFactory: () => worker })
		await service.ensureBooted()
		const controller = new AbortController()
		const first = service.enqueueFinite(job('vm_import_file', ({ rpc }) => rpc('fileImport', {}, { timeoutMs: 120_000 }), {
			context: { profile: profile(), signal: controller.signal },
		}))
		const rejection = assert.rejects(first, { name: 'AbortError' })
		await waitFor(() => worker.sent.some((message) => message.type === 'fileImport'))
		controller.abort(new Error('abort with uncertain cleanup'))
		await rejection
		await waitFor(() => worker.sent.filter((message) => message.type === 'boot').length === 2
			&& service.getState().current_run === null)
		assert.equal(worker.sent.filter((message) => message.type === 'stop').length, 1)
		const next = await service.enqueueFinite(job('vm_exec', ({ rpc }) => rpc('exec', {})))
		assert.equal(next.ok, true)
		const types = worker.sent.map((message) => message.type)
		assert.ok(types.lastIndexOf('boot') < types.lastIndexOf('exec'))
		assert.equal(service.getState().restart_required, false)
	}
})

test('boot result preserves restart required and honest memory after a settings change in flight', async () => {
	const bootGate = deferred()
	const { service, workers } = await serviceHarness({
		bootHandler: async (message) => {
			await bootGate.promise
			return {
				restored: false,
				terminals: [],
				actualMemoryMiB: message.payload.settings.memoryMiB,
				actualCpuCount: message.payload.settings.cpuCount,
				diskUsage: 100,
				snapshotUsage: 0,
			}
		},
	})
	const booting = service.ensureBooted()
	await waitFor(() => workers[0]?.sent.some((message) => message.type === 'boot'))
	await service.configure({ settings: { vm_memory_mib: 1024 } })
	bootGate.resolve()
	await booting
	assert.equal(service.getState().restart_required, true)
	assert.equal(service.getState().actual_memory_mib, 512)
	assert.equal(service.getState().memory_mib, 1024)
	await assert.rejects(service.execute('vm_exec', { command: 'true' }), VmRestartRequiredError)
	await service.restart()
	assert.equal(service.getState().restart_required, false)
	assert.equal(service.getState().actual_memory_mib, 1024)
	assert.equal(service.getState().memory_mib, 1024)
})

test('migration none requires explicit initial proof or matching previous history', async () => {
	const missing = manifest()
	delete missing.initialR4
	delete missing.migrationPolicy
	await assert.rejects(serviceHarness({ manifest: missing }), /initial_r4|previous manifest history/)
	const notInitial = manifest()
	notInitial.initialR4 = false
	await assert.rejects(serviceHarness({ manifest: notInitial }), /initial_r4|previous manifest history/)

	const update = manifest()
	update.initialR4 = false
	update.migrationPolicy = {
		type: 'none',
		previousDiskformat: 'r4',
		previousKwDistro: 'alpine',
		previousKwImage: 'alpine-test-image',
		previousKernelSha256: 'a'.repeat(64),
		kernelChanged: false,
		invalidateSnapshots: false,
	}
	const { service, workers } = await serviceHarness({ manifest: update })
	await service.ensureBooted()
	assert.equal(workers.length, 1)
	const boot = workers[0].sent.find((message) => message.type === 'boot')
	assert.equal(boot.payload.manifest.migrationPolicy.type, 'none')

	const wrongHistory = manifest()
	wrongHistory.initialR4 = false
	wrongHistory.migrationPolicy = { ...update.migrationPolicy, previousKernelSha256: 'b'.repeat(64) }
	await assert.rejects(serviceHarness({ manifest: wrongHistory }), /initial_r4|previous manifest history/)
})

test('unsupported kernel and overlay migrations fail before worker or disk access', async () => {
	const policies = {
		'kernel-update': 'kernel-update',
		'new-root-overlay': 'new-root-overlay',
		'new-disk-format': 'manual-export-import-required',
	}
	for (const [migration, type] of Object.entries(policies)) {
		const value = manifest()
		value.initialR4 = false
		value.migration = migration
		value.migrationPolicy = {
			type,
			previousDiskformat: 'r4',
			kernelChanged: migration === 'kernel-update',
			invalidateSnapshots: true,
		}
		const { service, workers } = await serviceHarness({ manifest: value })
		await assert.rejects(service.ensureBooted(), /migration/)
		await assert.rejects(service.diskInfo(), /migration/)
		assert.equal(workers.length, 0, migration)
	}
})

test('compatible image updates discard old snapshots and boot fresh with the selected CPUs', async () => {
	const { service, workers } = await serviceHarness({ manifest: compatibleManifest() })
	await service.configure({ settings: { vm_cpu_count: 2, vm_memory_mib: 4096 } })
	await service.ensureBooted()
	const boot = workers[0].sent.find((message) => message.type === 'boot')
	assert.equal(boot.payload.restoreIfPresent, false)
	assert.equal(boot.payload.invalidateSnapshot, true)
	assert.equal(boot.payload.settings.cpuCount, 2)
	assert.equal(boot.payload.settings.memoryMiB, 4096)
	assert.equal(service.getState().actual_cpu_count, 2)
	assert.equal(service.getState().cpu_count, 2)

	const invalid = compatibleManifest()
	invalid.migrationPolicy.newKwImage = 'another-image'
	await assert.rejects(serviceHarness({ manifest: invalid }), /compatible vm image migration history/)
})

test('a suspended VM boots fresh after a compatible image update', async () => {
	const { service, workers } = await serviceHarness({ manifest: compatibleManifest() })
	await service.ensureBooted()
	await service.suspend()
	assert.equal(service.getState().status, 'suspended')
	await service.ensureBooted()
	const lifecycle = workers[0].sent.filter((message) => ['boot', 'restore'].includes(message.type))
	assert.deepEqual(lifecycle.map((message) => message.type), ['boot', 'boot'])
	assert.equal(lifecycle[1].payload.restoreIfPresent, false)
	assert.equal(lifecycle[1].payload.invalidateSnapshot, true)
})

test('master off fails closed on a lifecycle error without leaving the boot timeout', async () => {
	const timers = manualTimers()
	const { service, workers } = await serviceHarness({
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
		stopHandler: async () => { throw new Error('vm pty operation is active; lifecycle operation is rejected') },
	})
	await service.ensureBooted()
	await assert.rejects(service.configure({ settings: { vm_enabled: false } }), /pty operation is active/)
	assert.equal(service.getState().enabled, false)
	assert.equal(service.getState().status, 'error')
	assert.equal(service.getState().restart_required, true)
	assert.equal(service.getState().ownership, 'owner')
	assert.equal(workers[0].terminated, true)
	assert.match(service.getState().last_error, /pty operation is active/)
	assert.equal([...timers.tasks.values()].some((task) => task.ms === VM_BOOT_TIMEOUT_MS), false)
	await assert.rejects(service.execute('vm_exec', { command: 'true' }), VmPermissionError)
	assert.equal(workers.length, 1)
})
