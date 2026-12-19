/** Run: node --test src/services/vmFiles.test.js */

/* eslint @stylistic/max-statements-per-line: off */

import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createVmQueue } from './vmQueue.js'

const asModule = (source) => `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL?.endsWith('/src/services/vmFiles.js') && specifier === './nextcloud.js') {
			return { url: asModule('export {}'), shortCircuit: true }
		}
		if (context.parentURL?.endsWith('/src/services/vmFiles.js') && specifier === './vm.js') {
			return { url: asModule('export const vmService = {}'), shortCircuit: true }
		}
		return nextResolve(specifier, context)
	},
})

const {
	VM_FILE_HELPER,
	VM_FILE_MAX_BYTES,
	VM_FILE_RPC_TYPES,
	createVmFiles,
	normalizeFileArgs,
	normalizePreparedFile,
} = await import('./vmFiles.js')

function bytes(values) {
	return Uint8Array.from(values).buffer
}

function sha256(value) {
	return createHash('sha256').update(new Uint8Array(value)).digest('hex')
}

function deferred() {
	let resolve
	let reject
	const promise = new Promise((res, rej) => { resolve = res; reject = rej })
	return { promise, resolve, reject }
}

function args(overrides = {}) {
	return {
		nc_path: 'Documents/raw.bin',
		workspace_path: '/workspace/folder/raw.bin',
		...overrides,
	}
}

function harness(options = {}) {
	const calls = { stat: [], read: [], write: [], rpc: [], jobs: [], workspaceStat: [] }
	const events = []
	const generation = options.generation ?? 7
	const ncClient = {
		async statFile(path, requestOptions) {
			calls.stat.push({ path, options: requestOptions })
			events.push('stat')
			if (options.stat) {
				const result = await options.stat(path, requestOptions)
				if (result?.missing && (path === 'Documents' || path === '') && !options.missingParent) {
					return { path, is_dir: true, size: null, etag: '"parent"', mime: null, permissions: 'RGDNVCK' }
				}
				return result
			}
			return { path, is_dir: false, size: 3, etag: '"nc-old"', mime: 'application/octet-stream', permissions: 'RGDNVW' }
		},
		async readFile(path, requestOptions) {
			calls.read.push({ path, options: requestOptions })
			events.push('read')
			if (options.read) { return options.read(path, requestOptions) }
			return {
				path,
				size: 3,
				etag: '"nc-old"',
				mime: 'application/octet-stream',
				bytes: bytes([0, 255, 1]),
			}
		},
		async writeFile(path, body, requestOptions) {
			calls.write.push({ path, body, options: requestOptions })
			events.push('write')
			if (options.write) { return options.write(path, body, requestOptions) }
			return { path, size: body.byteLength, etag: '"nc-new"' }
		},
	}
	const service = {
		async statFile(request, context) {
			calls.workspaceStat.push({ request, context })
			events.push('workspaceStat')
			const result = {
				ok: true,
				requestId: request.requestId,
				generation,
				profileId: request.profileId,
				path: request.path,
				size: options.workspaceSize ?? 3,
				mtime_ns: options.workspaceMtime ?? '100',
			}
			return options.workspaceStat ? options.workspaceStat(request, context, result) : result
		},
		async enqueueFinite(job) {
			calls.jobs.push(job)
			const controller = new AbortController()
			const abort = () => controller.abort(job.signal.reason)
			if (job.signal?.aborted) {
				abort()
			} else {
				job.signal?.addEventListener('abort', abort, { once: true })
			}
			try {
				return await job.run({
					request: job.request,
					context: job.context,
					signal: controller.signal,
					generation,
					requestId: job.requestId,
					rpc: async (type, payload, rpcOptions) => {
						calls.rpc.push({ type, payload, options: rpcOptions })
						events.push('rpc')
						if (type === VM_FILE_RPC_TYPES.stat) {
							if (options.statRpc) { return options.statRpc(type, payload, rpcOptions) }
							return {
								ok: true,
								requestId: payload.requestId,
								generation: payload.generation,
								profileId: payload.profileId,
								path: payload.path,
								size: options.workspaceSize ?? 3,
								mtime_ns: options.workspaceMtime ?? '100',
							}
						}
						if (options.rpc) { return options.rpc(type, payload, rpcOptions) }
						if (type === VM_FILE_RPC_TYPES.import) {
							return {
								ok: true,
								requestId: payload.requestId,
								generation: payload.generation,
								profileId: payload.profileId,
								path: payload.path,
								size: payload.size,
								sha256: payload.sha256,
							}
						}
						const body = bytes([1, 2, 3])
						return {
							ok: true,
							requestId: payload.requestId,
							generation: payload.generation,
							profileId: payload.profileId,
							path: payload.path,
							size: body.byteLength,
							sha256: sha256(body),
							bytes: body,
						}
					},
				})
			} finally {
				job.signal?.removeEventListener('abort', abort)
			}
		},
	}
	if (options.realQueue) {
		const enqueue = service.enqueueFinite
		const queue = createVmQueue({ run: (job, signal) => enqueue({ ...job, signal }) })
		service.enqueueFinite = (job) => queue.add({ ...job, generation })
	}
	let nextId = 0
	const bridge = createVmFiles({
		nc: ncClient,
		service,
		crypto: webcrypto,
		randomUUID: () => `request-${++nextId}`,
	})
	return { bridge, calls, events, generation }
}

function assertMetadataOnly(result) {
	assert.equal(result.ok, true)
	assert.equal(Object.hasOwn(result, 'bytes'), false)
	assert.equal(Object.hasOwn(result, 'base64'), false)
	assert.equal(Object.hasOwn(result, 'content'), false)
	assert.match(result.sha256, /^[0-9a-f]{64}$/)
	assert.equal(Number.isSafeInteger(result.size), true)
}

test('normalization accepts exactly one canonical file and defaults overwrite to false', () => {
	assert.deepEqual(normalizeFileArgs('vm_import_file', args()), {
		nc_path: 'Documents/raw.bin',
		workspace_path: '/workspace/folder/raw.bin',
		overwrite: false,
	})
	assert.deepEqual(normalizeFileArgs('vm_export_file', args({
		nc_path: 'Dokumente/Grüße #1.bin',
		workspace_path: '/workspace/Grüße #1.bin',
		overwrite: true,
	})), {
		nc_path: 'Dokumente/Grüße #1.bin',
		workspace_path: '/workspace/Grüße #1.bin',
		overwrite: true,
	})
	assert.equal(VM_FILE_MAX_BYTES, 50 * 1024 * 1024)
	assert.equal(VM_FILE_HELPER, '/usr/local/sbin/llmchat-vm-file')
})

test('normalization rejects multiple files, unknown fields and every trick path', () => {
	const invalid = [
		['vm_other', args()],
		['vm_import_file', null],
		['vm_import_file', [args()]],
		['vm_import_file', args({ files: [args()] })],
		['vm_import_file', args({ bytes: new ArrayBuffer(1) })],
		['vm_import_file', args({ nc_path: '/absolute.bin' })],
		['vm_import_file', args({ nc_path: 'a//b.bin' })],
		['vm_import_file', args({ nc_path: 'a/./b.bin' })],
		['vm_import_file', args({ nc_path: 'a/../b.bin' })],
		['vm_import_file', args({ nc_path: 'a/' })],
		['vm_import_file', args({ workspace_path: 'workspace/a.bin' })],
		['vm_import_file', args({ workspace_path: '/workspace' })],
		['vm_import_file', args({ workspace_path: '/workspace/' })],
		['vm_import_file', args({ workspace_path: '/workspace//a.bin' })],
		['vm_import_file', args({ workspace_path: '/workspace/./a.bin' })],
		['vm_import_file', args({ workspace_path: '/workspace/../a.bin' })],
		['vm_import_file', args({ workspace_path: '/workspace2/a.bin' })],
		['vm_import_file', args({ overwrite: 0 })],
		['vm_import_file', args({ nc_path: `${'a'.repeat(256)}.bin` })],
		['vm_import_file', args({ workspace_path: `/workspace/${'a'.repeat(4096)}` })],
	]
	for (const [kind, value] of invalid) {
		assert.throws(() => normalizeFileArgs(kind, value), undefined, JSON.stringify(value))
	}
})

test('prepare import returns approval metadata from one DAV stat and never touches the guest or content', async () => {
	const { bridge, calls, events } = harness()
	const controller = new AbortController()
	const prepared = await bridge.prepare('vm_import_file', args(), { signal: controller.signal })

	assert.deepEqual(prepared, {
		kind: 'vm_import_file',
		direction: 'nextcloud_to_workspace',
		nc_path: 'Documents/raw.bin',
		workspace_path: '/workspace/folder/raw.bin',
		overwrite: false,
		nc_exists: true,
		nc_size: 3,
		nc_etag: '"nc-old"',
		mime: 'application/octet-stream',
		workspace_size: null,
		workspace_mtime_ns: null,
	})
	assert.equal(calls.stat.length, 1)
	assert.equal(calls.stat[0].options.signal, controller.signal)
	assert.equal(calls.read.length, 0)
	assert.equal(calls.rpc.length, 0)
	assert.equal(calls.jobs.length, 0)
	assert.equal(calls.workspaceStat.length, 0)
	assert.deepEqual(events, ['stat'])
	assert.equal(Object.hasOwn(prepared, 'bytes'), false)
})

test('prepare export handles a missing target and enforces overwrite/regular-file/size rules', async () => {
	let statResult = { missing: true }
	const { bridge, calls } = harness({ stat: () => statResult })
	const created = await bridge.prepare('vm_export_file', args())
	assert.equal(created.direction, 'workspace_to_nextcloud')
	assert.equal(created.nc_exists, false)
	assert.equal(created.nc_size, null)
	assert.equal(created.nc_etag, null)
	assert.equal(created.overwrite, false)
	assert.equal(created.workspace_size, 3)
	assert.equal(created.workspace_mtime_ns, '100')

	statResult = { is_dir: false, size: 99, etag: '"old"', mime: 'text/plain', permissions: 'RGDNVW' }
	await assert.rejects(bridge.prepare('vm_export_file', args()), /overwrite is false/)
	const replaced = await bridge.prepare('vm_export_file', args({ overwrite: true }))
	assert.equal(replaced.nc_exists, true)
	assert.equal(replaced.nc_size, 99)
	assert.equal(replaced.nc_etag, '"old"')

	statResult = { is_dir: true, size: null, etag: '"dir"', mime: null, permissions: 'RGDNVCK' }
	await assert.rejects(bridge.prepare('vm_export_file', args({ overwrite: true })), /regular file/)
	await assert.rejects(bridge.prepare('vm_import_file', args()), /regular file/)
	statResult = { missing: true }
	await assert.rejects(bridge.prepare('vm_import_file', args()), /no such nextcloud file/)
	statResult = { is_dir: false, size: VM_FILE_MAX_BYTES + 1, etag: '"huge"', mime: null, permissions: 'RGDNVW' }
	await assert.rejects(bridge.prepare('vm_import_file', args()), /exceeds 50 MiB/)
	statResult = { is_dir: false, size: 1, etag: null, mime: null, permissions: 'RGDNVW' }
	await assert.rejects(bridge.prepare('vm_import_file', args()), /etag/)
	assert.equal(calls.jobs.length, 0)
	assert.equal(calls.read.length, 0)
	assert.equal(calls.rpc.length, 0)
})

test('prepare enforces real DAV read/write/create permissions including a new target parent', async () => {
	const readOnlyShare = harness({
		stat: () => ({ is_dir: false, size: 3, etag: '"nc-old"', permissions: 'GDN' }),
	})
	assert.equal((await readOnlyShare.bridge.prepare('vm_import_file', args())).nc_exists, true)
	const unreadable = harness({ stat: () => ({ is_dir: false, size: 3, etag: '"nc-old"', permissions: 'RDNVW' }) })
	await assert.rejects(unreadable.bridge.prepare('vm_import_file', args()), /not readable/)
	const unknownPermissions = harness({ stat: () => ({ is_dir: false, size: 3, etag: '"nc-old"' }) })
	await assert.rejects(unknownPermissions.bridge.prepare('vm_import_file', args()), /not readable/)
	const unwritable = harness({ stat: () => ({ is_dir: false, size: 3, etag: '"nc-old"', permissions: 'RGDNV' }) })
	await assert.rejects(unwritable.bridge.prepare('vm_export_file', args({ overwrite: true })), /not writable/)
	const readOnlyParent = harness({
		stat: (path) => path === 'Documents'
			? { is_dir: true, size: null, etag: '"parent"', permissions: 'RGDN' }
			: { missing: true },
	})
	await assert.rejects(readOnlyParent.bridge.prepare('vm_export_file', args()), /parent directory is not writable/)
	const missingParent = harness({ missingParent: true, stat: () => ({ missing: true }) })
	await assert.rejects(missingParent.bridge.prepare('vm_export_file', args()), /parent directory does not exist/)
})

test('prepare export stats the home root when creating a root file', async () => {
	const { bridge, calls } = harness({ stat: () => ({ missing: true }) })
	const prepared = await bridge.prepare('vm_export_file', args({
		nc_path: 'new.bin',
		workspace_path: '/workspace/new.bin',
	}))
	assert.equal(prepared.nc_exists, false)
	assert.deepEqual(calls.stat.map((call) => call.path), ['new.bin', ''])
	assert.equal(calls.stat[1].options.allowRoot, true)
})

test('prepare propagates AbortError and still performs no guest access', async () => {
	const controller = new AbortController()
	const { bridge, calls } = harness({
		stat: () => {
			controller.abort()
			throw controller.signal.reason
		},
	})
	await assert.rejects(
		bridge.prepare('vm_import_file', args(), { signal: controller.signal }),
		(error) => error === controller.signal.reason && error.name === 'AbortError',
	)
	assert.equal(calls.jobs.length, 0)
	assert.equal(calls.rpc.length, 0)
})

test('execute import reads the confirmed etag, transfers detachable bytes once and returns metadata only', async () => {
	let transferredCopy
	const { bridge, calls, events, generation } = harness({
		rpc: (type, payload, options) => {
			assert.equal(type, 'fileImport')
			assert.equal(options.transfer[0], payload.bytes)
			transferredCopy = structuredClone(payload.bytes, { transfer: [payload.bytes] })
			return {
				ok: true,
				requestId: payload.requestId,
				generation: payload.generation,
				profileId: payload.profileId,
				path: payload.path,
				size: payload.size,
				sha256: payload.sha256,
			}
		},
	})
	const prepared = await bridge.prepare('vm_import_file', args())
	const controller = new AbortController()
	const result = await bridge.execute('vm_import_file', prepared, {
		profile: { id: 42, enabled_tools: ['linux_vm', 'nc_vm_bridge'] },
		profileId: 42,
		chatId: 'chat-1',
		operationId: 9,
		signal: controller.signal,
	})

	assert.deepEqual(new Uint8Array(transferredCopy), new Uint8Array([0, 255, 1]))
	assert.equal(calls.rpc[0].payload.bytes.byteLength, 0, 'the sent buffer must be detached')
	assert.equal(calls.read.length, 1)
	assert.equal(calls.read[0].options.etag, '"nc-old"')
	assert.equal(calls.read[0].options.maxBytes, VM_FILE_MAX_BYTES)
	assert.equal(calls.jobs.length, 1)
	assert.equal(calls.jobs[0].kind, 'vm_import_file')
	assert.equal(calls.jobs[0].profileId, 42)
	assert.equal(calls.jobs[0].signal, controller.signal)
	assert.deepEqual(calls.jobs[0].request, prepared)
	const payload = calls.rpc[0].payload
	assert.equal(payload.requestId, calls.jobs[0].requestId)
	assert.equal(payload.generation, generation)
	assert.equal(payload.profileId, 42)
	assert.equal(payload.path, 'folder/raw.bin')
	assert.equal(payload.overwrite, false)
	assert.equal(payload.size, 3)
	assert.equal(payload.sha256, sha256(bytes([0, 255, 1])))
	assert.equal(Object.hasOwn(payload, 'helper'), false)
	assert.equal(Object.hasOwn(payload, 'credential'), false)
	assert.deepEqual(events, ['stat', 'read', 'rpc'])
	assert.equal(calls.write.length, 0)
	assertMetadataOnly(result)
	assert.equal(result.direction, 'nextcloud_to_workspace')
	assert.equal(result.size, 3)
	assert.equal(result.sha256, sha256(bytes([0, 255, 1])))
	assert.equal(result.etag, '"nc-old"')
	assert.equal(result.generation, generation)
})

test('execute import stops before RPC on etag/size changes and propagates abort', async () => {
	for (const read of [
		() => ({ conflict: true, error: 'changed (HTTP 412)' }),
		(path) => ({ path, size: 3, etag: '"different"', bytes: bytes([1, 2, 3]) }),
		(path) => ({ path, size: 2, etag: '"nc-old"', bytes: bytes([1, 2]) }),
	]) {
		const { bridge, calls } = harness({ read })
		const prepared = await bridge.prepare('vm_import_file', args())
		await assert.rejects(bridge.execute('vm_import_file', prepared, {}))
		assert.equal(calls.rpc.length, 0)
	}

	const started = deferred()
	const controller = new AbortController()
	const { bridge, calls } = harness({
		read: (path, options) => new Promise((resolve, reject) => {
			started.resolve()
			options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
		}),
	})
	const prepared = await bridge.prepare('vm_import_file', args())
	const pending = bridge.execute('vm_import_file', prepared, { signal: controller.signal })
	await started.promise
	controller.abort()
	await assert.rejects(pending, { name: 'AbortError' })
	assert.equal(calls.rpc.length, 0)
})

test('execute export runs stat/export/stat in one job before the confirmed-etag write', async () => {
	const exportBytes = bytes([0, 255, 4])
	const controller = new AbortController()
	const { bridge, calls, events, generation } = harness({
		stat: (path) => ({ path, is_dir: false, size: 99, etag: '"destination-old"', mime: 'application/x-old', permissions: 'RGDNVW' }),
		rpc: (type, payload) => {
			assert.equal(type, 'fileExport')
			return {
				ok: true,
				requestId: payload.requestId,
				generation: payload.generation,
				profileId: payload.profileId,
				path: payload.path,
				size: exportBytes.byteLength,
				sha256: sha256(exportBytes),
				bytes: exportBytes,
			}
		},
	})
	const prepared = await bridge.prepare('vm_export_file', args({ overwrite: true }))
	const result = await bridge.execute('vm_export_file', prepared, {
		profileId: 7,
		approvedGeneration: generation,
		allowInitialBoot: true,
		signal: controller.signal,
	})

	assert.equal(calls.read.length, 0)
	assert.equal(calls.jobs.length, 1)
	assert.equal(calls.workspaceStat.length, 1, 'execute must not enqueue a separate service.statFile job')
	assert.deepEqual(calls.rpc.map((call) => call.type), ['fileStat', 'fileExport', 'fileStat'])
	assert.deepEqual(calls.rpc.map((call) => call.payload.requestId), ['request-3', 'request-2', 'request-4'])
	assert.deepEqual(calls.rpc[1].payload, {
		requestId: calls.jobs[0].requestId,
		generation,
		profileId: 7,
		path: 'folder/raw.bin',
	})
	for (const call of calls.rpc) {
		assert.equal(call.payload.generation, generation)
		assert.equal(call.options.generation, generation)
		assert.equal(call.options.signal, calls.rpc[0].options.signal)
		assert.equal(call.options.signal.aborted, false)
	}
	assert.equal(calls.jobs[0].context.approvedGeneration, generation)
	assert.equal(calls.jobs[0].context.allowInitialBoot, true)
	assert.equal(calls.jobs[0].context.signal, controller.signal)
	assert.equal(calls.write.length, 1)
	assert.deepEqual(new Uint8Array(calls.write[0].body), new Uint8Array([0, 255, 4]))
	assert.equal(calls.write[0].options.etag, '"destination-old"')
	assert.equal(calls.write[0].options.mime, 'application/x-old')
	assert.deepEqual(events, ['stat', 'workspaceStat', 'rpc', 'rpc', 'rpc', 'write'])
	assertMetadataOnly(result)
	assert.equal(result.direction, 'workspace_to_nextcloud')
	assert.equal(result.size, 3)
	assert.equal(result.sha256, sha256(exportBytes))
	assert.equal(result.etag, '"nc-new"')
	assert.equal(result.workspace_mtime_ns, '100')
	assert.equal(result.generation, generation)
})

test('execute export to a new target passes a null etag for If-None-Match:*', async () => {
	const { bridge, calls } = harness({ stat: () => ({ missing: true }) })
	const prepared = await bridge.prepare('vm_export_file', args())
	const result = await bridge.execute('vm_export_file', prepared, {})
	assert.equal(calls.write.length, 1)
	assert.equal(calls.write[0].options.etag, null)
	assert.equal(calls.write[0].options.mime, 'application/octet-stream')
	assertMetadataOnly(result)
})

test('execute export rejects bad worker metadata/hash/size and never writes', async () => {
	for (const mutate of [
		(result) => ({ ...result, generation: result.generation + 1 }),
		(result) => ({ ...result, sha256: '0'.repeat(64) }),
		(result) => ({ ...result, size: VM_FILE_MAX_BYTES + 1 }),
		(result) => ({ ...result, requestId: 'another-request' }),
	]) {
		const { bridge, calls } = harness({
			stat: () => ({ missing: true }),
			rpc: (type, payload) => {
				const body = bytes([1, 2, 3])
				return mutate({
					ok: true,
					requestId: payload.requestId,
					generation: payload.generation,
					profileId: payload.profileId,
					path: payload.path,
					size: 3,
					sha256: sha256(body),
					bytes: body,
				})
			},
		})
		const prepared = await bridge.prepare('vm_export_file', args())
		await assert.rejects(bridge.execute('vm_export_file', prepared, {}))
		assert.equal(calls.write.length, 0)
	}
})

test('execute export does not retry a 412 and does not swallow abort during write', async () => {
	const conflictHarness = harness({
		stat: () => ({ missing: true }),
		write: () => ({ status: 412, conflict: true, error: 'changed; approve again (HTTP 412)' }),
	})
	const prepared = await conflictHarness.bridge.prepare('vm_export_file', args())
	await assert.rejects(
		conflictHarness.bridge.execute('vm_export_file', prepared, {}),
		(error) => error.code === 'ETAG_CONFLICT' && /approve again/.test(error.message),
	)
	assert.deepEqual(conflictHarness.calls.rpc.map((call) => call.type), ['fileStat', 'fileExport', 'fileStat'])
	assert.equal(conflictHarness.calls.write.length, 1)

	const started = deferred()
	const controller = new AbortController()
	const abortHarness = harness({
		stat: () => ({ missing: true }),
		write: (path, body, options) => new Promise((resolve, reject) => {
			started.resolve()
			options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
		}),
	})
	const abortPrepared = await abortHarness.bridge.prepare('vm_export_file', args())
	const pending = abortHarness.bridge.execute('vm_export_file', abortPrepared, { signal: controller.signal })
	await started.promise
	controller.abort()
	await assert.rejects(pending, { name: 'AbortError' })
	assert.deepEqual(abortHarness.calls.rpc.map((call) => call.type), ['fileStat', 'fileExport', 'fileStat'])
	assert.equal(abortHarness.calls.write.length, 1)
})

test('execute export returns a committed write when the real queue abort settles first', async () => {
	const started = deferred()
	const controller = new AbortController()
	const { bridge, calls } = harness({
		realQueue: true,
		stat: () => ({ missing: true }),
		write: (path, body, options) => new Promise((resolve) => {
			started.resolve()
			options.signal.addEventListener('abort', () => {
				resolve({ path, size: body.byteLength, etag: '"committed"' })
			}, { once: true })
		}),
	})
	const prepared = await bridge.prepare('vm_export_file', args())
	const pending = bridge.execute('vm_export_file', prepared, { signal: controller.signal })
	await started.promise
	controller.abort()
	const result = await pending
	assert.equal(result.ok, true)
	assert.equal(result.etag, '"committed"')
	assert.equal(result.size, 3)
	assert.equal(calls.write.length, 1)
})

test('execute revalidates the exact prepared object and allocates a fresh requestId per job', async () => {
	const { bridge, calls } = harness({ stat: () => ({ missing: true }) })
	await assert.rejects(bridge.execute('vm_export_file', args(), {}), /kind or direction/)
	const prepared = await bridge.prepare('vm_export_file', args())
	await assert.rejects(bridge.execute('vm_import_file', prepared, {}), /kind or direction/)
	await assert.rejects(bridge.execute('vm_export_file', { ...prepared, bytes: bytes([1]) }, {}), /unexpected/)
	assert.equal(calls.jobs.length, 0)

	await bridge.execute('vm_export_file', prepared, {})
	await bridge.execute('vm_export_file', prepared, {})
	assert.deepEqual(calls.jobs.map((job) => job.requestId), ['request-2', 'request-5'])
	assert.deepEqual(calls.rpc.map((call) => call.payload.requestId), [
		'request-3',
		'request-2',
		'request-4',
		'request-6',
		'request-5',
		'request-7',
	])
	assert.deepEqual(calls.workspaceStat.map((call) => call.request.requestId), ['request-1'])
})

test('prepare export forwards the complete context to its guest preflight', async () => {
	const { bridge, calls, events } = harness({ stat: () => ({ missing: true }) })
	const controller = new AbortController()
	const context = {
		profile: { id: 42, enabled_tools: ['linux_vm', 'nc_vm_bridge'] },
		profileId: 42,
		chatId: 'chat-1',
		operationId: 9,
		signal: controller.signal,
		source: 'model',
		approvedGeneration: 7,
		allowInitialBoot: false,
	}
	const prepared = await bridge.prepare('vm_export_file', args(), { context })
	assert.equal(prepared.workspace_size, 3)
	assert.equal(prepared.workspace_mtime_ns, '100')
	assert.deepEqual(calls.workspaceStat[0].request, {
		requestId: 'request-1',
		profileId: 42,
		path: 'folder/raw.bin',
	})
	assert.equal(calls.workspaceStat[0].context.profile, context.profile)
	assert.equal(calls.workspaceStat[0].context.chatId, 'chat-1')
	assert.equal(calls.workspaceStat[0].context.operationId, 9)
	assert.equal(calls.workspaceStat[0].context.signal, controller.signal)
	assert.equal(calls.workspaceStat[0].context.source, 'model')
	assert.equal(calls.workspaceStat[0].context.approvedGeneration, 7)
	assert.equal(calls.workspaceStat[0].context.allowInitialBoot, false)
	assert.equal(Object.hasOwn(calls.workspaceStat[0].context, 'context'), false)
	assert.deepEqual(events, ['stat', 'stat', 'workspaceStat'])
	assert.deepEqual(calls.stat.map((call) => call.path), ['Documents/raw.bin', 'Documents'])
})

test('prepare export rejects invalid, oversized and mismatched workspace stat metadata', async () => {
	for (const options of [
		{ workspaceSize: VM_FILE_MAX_BYTES + 1 },
		{ workspaceMtime: 100 },
		{ workspaceStat: (request, context, result) => ({ ...result, requestId: 'wrong' }) },
	]) {
		const { bridge, calls } = harness({ stat: () => ({ missing: true }), ...options })
		await assert.rejects(bridge.prepare('vm_export_file', args()))
		assert.equal(calls.jobs.length, 0)
		assert.equal(calls.rpc.length, 0)
		assert.equal(calls.write.length, 0)
	}
})

test('prepared normalization requires null import and exact bounded export workspace metadata', async () => {
	const importing = harness()
	const importPrepared = await importing.bridge.prepare('vm_import_file', args())
	assert.throws(() => normalizePreparedFile('vm_import_file', { ...importPrepared, workspace_size: 0 }), /imports/)
	assert.throws(() => normalizePreparedFile('vm_import_file', { ...importPrepared, workspace_mtime_ns: '1' }), /imports/)

	const exporting = harness({ stat: () => ({ missing: true }) })
	const exportPrepared = await exporting.bridge.prepare('vm_export_file', args())
	const missingSize = { ...exportPrepared }
	delete missingSize.workspace_size
	for (const value of [
		missingSize,
		{ ...exportPrepared, workspace_size: null },
		{ ...exportPrepared, workspace_size: VM_FILE_MAX_BYTES + 1 },
		{ ...exportPrepared, workspace_mtime_ns: null },
		{ ...exportPrepared, workspace_mtime_ns: 100 },
	]) {
		assert.throws(() => normalizePreparedFile('vm_export_file', value))
	}
})

test('execute export rejects changed workspace size or mtime before or after export without NC write', async () => {
	for (const phase of ['before', 'after']) {
		for (const mutate of [
			(result) => ({ ...result, size: result.size + 1 }),
			(result) => ({ ...result, mtime_ns: '101' }),
		]) {
			let statCalls = 0
			const { bridge, calls } = harness({
				stat: () => ({ missing: true }),
				statRpc: (type, payload) => {
					assert.equal(type, 'fileStat')
					statCalls++
					const result = {
						ok: true,
						requestId: payload.requestId,
						generation: payload.generation,
						profileId: payload.profileId,
						path: payload.path,
						size: 3,
						mtime_ns: '100',
					}
					return statCalls === (phase === 'before' ? 1 : 2) ? mutate(result) : result
				},
			})
			const prepared = await bridge.prepare('vm_export_file', args())
			await assert.rejects(
				bridge.execute('vm_export_file', prepared, {}),
				(error) => error.code === 'WORKSPACE_CHANGED' && /changed after approval/.test(error.message),
			)
			assert.equal(calls.workspaceStat.length, 1)
			assert.equal(calls.jobs.length, 1)
			assert.deepEqual(calls.rpc.map((call) => call.type), phase === 'before'
				? ['fileStat']
				: ['fileStat', 'fileExport', 'fileStat'])
			assert.equal(calls.write.length, 0)
		}
	}
})

test('execute export rejects an export size different from approved workspace_size', async () => {
	const exportBytes = bytes([1, 2, 3, 4])
	const { bridge, calls } = harness({
		stat: () => ({ missing: true }),
		rpc: (type, payload) => ({
			ok: true,
			requestId: payload.requestId,
			generation: payload.generation,
			profileId: payload.profileId,
			path: payload.path,
			size: exportBytes.byteLength,
			sha256: sha256(exportBytes),
			bytes: exportBytes,
		}),
	})
	const prepared = await bridge.prepare('vm_export_file', args())
	await assert.rejects(
		bridge.execute('vm_export_file', prepared, {}),
		(error) => error.code === 'WORKSPACE_CHANGED',
	)
	assert.deepEqual(calls.rpc.map((call) => call.type), ['fileStat', 'fileExport'])
	assert.equal(calls.write.length, 0)
})

test('execute export rejects a fileStat result from another generation', async () => {
	const { bridge, calls } = harness({
		stat: () => ({ missing: true }),
		statRpc: (type, payload) => ({
			ok: true,
			requestId: payload.requestId,
			generation: payload.generation + 1,
			profileId: payload.profileId,
			path: payload.path,
			size: 3,
			mtime_ns: '100',
		}),
	})
	const prepared = await bridge.prepare('vm_export_file', args())
	await assert.rejects(bridge.execute('vm_export_file', prepared, {}), /mismatched file-stat metadata/)
	assert.deepEqual(calls.rpc.map((call) => call.type), ['fileStat'])
	assert.equal(calls.write.length, 0)
})

test('prepare export propagates abort from the guest preflight without queueing work', async () => {
	const controller = new AbortController()
	const { bridge, calls } = harness({
		stat: () => ({ missing: true }),
		workspaceStat: () => {
			controller.abort()
			throw controller.signal.reason
		},
	})
	await assert.rejects(
		bridge.prepare('vm_export_file', args(), { signal: controller.signal }),
		(error) => error === controller.signal.reason && error.name === 'AbortError',
	)
	assert.equal(calls.jobs.length, 0)
	assert.equal(calls.rpc.length, 0)
})
