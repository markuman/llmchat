/**
 * Einziger unkernel-Zugriff: inline kernel in genau diesem dedicated worker.
 * Der statische SDK-Import passiert erst in installVmWorker(); node-Tests
 * injizieren deshalb eine Fake-SDK und laden niemals unkernel.
 */

/* eslint @stylistic/max-statements-per-line: off, jsdoc/require-jsdoc: off, jsdoc/require-param: off, jsdoc/require-param-description: off, jsdoc/require-param-type: off */

import { isCompatibleImageUpdate } from './vmImage.js'

export const VM_WORKER_OUTPUT_CHARS = 24_000
export const VM_WORKER_SCRIPT_BYTES = 64 * 1024
export const VM_WORKER_INPUT_BYTES = 64 * 1024
export const VM_WORKER_HANDSHAKE_MS = 30_000
export const VM_WORKER_INIT_HELPER = '/usr/local/sbin/llmchat-vm-init'
export const VM_FILE_HELPER = '/usr/local/sbin/llmchat-vm-file'
export const VM_FILE_MAX_BYTES = 50 * 1024 * 1024

const VM_FILE_STDERR_BYTES = 64 * 1024
const VM_FILE_IMPORT_STDOUT_BYTES = 4096
const VM_FILE_STAT_STDOUT_BYTES = 4096
const VM_FILE_TIMEOUT_MS = 120_000
const VM_FILE_KILL_GRACE_MS = 1000
const SNAPSHOT_MAGIC = 'KWSNAP1\n'
const SNAPSHOT_CHUNK_BYTES = 64 * 1024
const SNAPSHOT_CHUNK_RECORD_BYTES = 4 + SNAPSHOT_CHUNK_BYTES
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const SMALL_BYTES = 4096
const MAX_TEMPLATE_BYTES = 64 * 1024 * 1024
const MEMORY_SIZES = new Set([512, 1024, 2048, 4096])
const CPU_COUNTS = new Set([1, 2])
const MAX_SNAPSHOT_MEMORY_MIB = 1024
const LIFECYCLE_GENERATION = new Set(['boot', 'restore', 'reset', 'stop'])
const LIFECYCLE_RPC = new Set(['boot', 'restore', 'reset', 'stop', 'snapshot'])
const IMMEDIATE_RPC = new Set(['cancel'])
const INDEPENDENT_PTY_RPC = new Set(['ptyOpen', 'ptyWrite', 'ptyResize', 'ptyClose'])

export class SnapshotCompatibilityError extends Error {
	constructor(message) {
		super(message)
		this.name = 'SnapshotCompatibilityError'
	}
}

function abortError(reason, needsRestart = true) {
	const error = new Error(reason instanceof Error ? reason.message : String(reason ?? 'aborted'))
	error.name = 'AbortError'
	error.needsRestart = needsRestart
	return error
}

function staleError(reason) {
	const error = new Error(String(reason))
	error.name = 'VmStaleError'
	return error
}

function byteLength(value) {
	return encoder.encode(value).length
}

function smallString(value, name) {
	if (typeof value !== 'string' || !value || value.includes('\0') || byteLength(value) > SMALL_BYTES) {
		throw new Error(`invalid ${name}`)
	}
	return value
}

function fixedEnv(user) {
	const root = user === 'root' || user === 0
	return {
		HOME: root ? '/root' : '/home/user',
		USER: root ? 'root' : 'user',
		LOGNAME: root ? 'root' : 'user',
		SHELL: root ? '/bin/sh' : '/bin/bash',
		PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
		LANG: 'C.UTF-8',
		LC_ALL: 'C.UTF-8',
	}
}

/**
 * Revalidate the narrow normalized exec object at the worker boundary.
 *
 * @param payload
 */
export function normalizeWorkerExec(payload) {
	if (!payload || typeof payload !== 'object' || !['vm_exec', 'vm_bash'].includes(payload.kind)) {
		throw new Error('invalid vm exec request')
	}
	const allowed = new Set(['kind', 'file', 'args', 'cwd', 'input', 'timeoutMs'])
	if (Object.keys(payload).some((key) => !allowed.has(key))) { throw new Error('unexpected vm exec field') }
	const file = smallString(payload.file, 'command')
	if (!Array.isArray(payload.args) || payload.args.length > 64) { throw new Error('invalid vm argument count') }
	const args = payload.args.map((arg) => smallString(arg, 'argument'))
	const cwd = smallString(payload.cwd, 'cwd')
	const input = payload.input ?? ''
	if (typeof input !== 'string' || byteLength(input) > VM_WORKER_INPUT_BYTES) { throw new Error('invalid vm stdin') }
	if (!Number.isInteger(payload.timeoutMs) || payload.timeoutMs <= 0 || payload.timeoutMs > 120_000) {
		throw new Error('invalid vm timeout')
	}
	if (payload.kind === 'vm_bash' && (file !== 'bash' || args.length !== 2 || args[0] !== '-c' || byteLength(args[1]) > VM_WORKER_SCRIPT_BYTES)) {
		throw new Error('invalid vm bash request')
	}
	return { kind: payload.kind, file, args, cwd, input, timeoutMs: payload.timeoutMs }
}

function normalizeFilePath(value) {
	if (typeof value !== 'string' || !value || value.includes('\0') || value.startsWith('/')
		|| value.endsWith('/') || byteLength(value) >= SMALL_BYTES) {
		throw new Error('invalid vm file path')
	}
	const segments = value.split('/')
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')
		|| byteLength(segments[segments.length - 1]) > 255) {
		throw new Error('invalid vm file path')
	}
	return value
}

function normalizeFilePayload(payload, direction) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		throw new Error('invalid vm file request')
	}
	const importKeys = new Set(['requestId', 'generation', 'profileId', 'path', 'overwrite', 'size', 'sha256', 'bytes'])
	const exportKeys = new Set(['requestId', 'generation', 'profileId', 'path'])
	const allowed = direction === 'import' ? importKeys : exportKeys
	if (Object.keys(payload).some((key) => !allowed.has(key))) { throw new Error('unexpected vm file request field') }
	if (typeof payload.requestId !== 'string' || !payload.requestId || payload.requestId.length > 256
		|| !Number.isInteger(payload.generation) || payload.generation < 0
		|| (payload.profileId !== null && !Number.isInteger(payload.profileId))) {
		throw new Error('invalid vm file transfer metadata')
	}
	const normalized = {
		requestId: payload.requestId,
		generation: payload.generation,
		profileId: payload.profileId,
		path: normalizeFilePath(payload.path),
	}
	if (direction !== 'import') { return normalized }
	if (typeof payload.overwrite !== 'boolean' || !Number.isSafeInteger(payload.size)
		|| payload.size < 0 || payload.size > VM_FILE_MAX_BYTES
		|| typeof payload.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(payload.sha256)
		|| !(payload.bytes instanceof ArrayBuffer) || payload.bytes.byteLength !== payload.size) {
		throw new Error('invalid vm import size, hash or bytes')
	}
	return { ...normalized, overwrite: payload.overwrite, size: payload.size, sha256: payload.sha256, bytes: payload.bytes }
}

function networkSettings(payload) {
	if (!MEMORY_SIZES.has(payload.memoryMiB)) { throw new Error('invalid vm memory size') }
	const cpuCount = payload.cpuCount ?? 1
	if (!CPU_COUNTS.has(cpuCount)) { throw new Error('invalid vm cpu count') }
	const requestedNetwork = payload.network
	const network = requestedNetwork === 'allowlist' ? 'wisp' : requestedNetwork
	if (!['off', 'wisp'].includes(network)) { throw new Error('invalid vm network mode') }
	if (network === 'off') { return { memoryMiB: payload.memoryMiB, cpuCount, network: 'off' } }
	if (typeof payload.wispUrl !== 'string' || payload.wispUrl === '') { throw new Error('wisp mode needs a wisp url') }
	const wisp = new URL(payload.wispUrl)
	if (wisp.protocol !== 'wss:' || wisp.username || wisp.password || wisp.hash) { throw new Error('invalid vm wisp url') }
	// Destination policy belongs to the WISP server, not to this worker.
	return { memoryMiB: payload.memoryMiB, cpuCount, network: 'wisp', wispUrl: wisp.href }
}

function validateManifest(manifest) {
	if (!manifest || manifest.diskFormat !== 'r4' || !['none', 'compatible'].includes(manifest.migration)
		|| (manifest.initialR4 !== undefined && typeof manifest.initialR4 !== 'boolean') || !manifest.migrationPolicy
		|| typeof manifest.migrationPolicy !== 'object' || Array.isArray(manifest.migrationPolicy)) {
		throw new Error('unsupported vm disk/image format or migration')
	}
	const policy = manifest.migrationPolicy
	const hasPrevious = ['previousDiskformat', 'previousKwDistro', 'previousKwImage', 'previousKernelSha256']
		.some((key) => typeof policy[key] === 'string')
	const initial = (manifest.initialR4 ?? false) && policy.type === 'new-root-overlay' && !hasPrevious
		&& policy.kernelChanged === false && policy.invalidateSnapshots === true
	const unchangedUpdate = !manifest.initialR4 && policy.type === 'none'
		&& policy.previousDiskformat === manifest.diskFormat
		&& policy.previousKwDistro === manifest.image?.kwDistro
		&& policy.previousKwImage === manifest.image?.kwImage
		&& policy.previousKernelSha256 === manifest.kernel?.sha256
		&& policy.kernelChanged === false && policy.invalidateSnapshots === false
	const compatibleUpdate = isCompatibleImageUpdate(manifest)
	if (!initial && !unchangedUpdate && !compatibleUpdate) {
		throw new Error('vm manifest migration requires explicit initial_r4 or valid previous manifest history')
	}
	if (manifest.migration !== 'none' && manifest.initialR4) {
		throw new Error('initial_r4 manifest cannot require a migration')
	}
	for (const asset of [manifest.sdk, manifest.kernel, manifest.image, manifest.dataDiskTemplate]) {
		if (!asset || !/^https?:\/\//.test(asset.url) || !/^[0-9a-f]{64}$/.test(asset.sha256)
			|| !Number.isSafeInteger(asset.bytes) || asset.bytes < 0) { throw new Error('invalid vm asset manifest') }
	}
	const origin = new URL(manifest.kernel.url).origin
	if (new URL(manifest.sdk.url).origin !== origin
		|| new URL(manifest.image.url).origin !== origin || new URL(manifest.dataDiskTemplate.url).origin !== origin) {
		throw new Error('vm assets must have one same origin')
	}
	if (manifest.dataDiskTemplate.bytes > MAX_TEMPLATE_BYTES) { throw new Error('vm data disk template is too large') }
	return manifest
}

function requestError(error) {
	return {
		name: error?.name ?? 'Error',
		message: error?.message ?? String(error),
		...(error?.code !== undefined ? { code: error.code } : {}),
		...(error?.needsRestart ? { needsRestart: true } : {}),
		...(error?.recoverable ? { recoverable: true } : {}),
	}
}

/**
 * One record per owner DB: blob and metadata commit in the same transaction.
 *
 * @param root0
 * @param root0.indexedDB
 * @param root0.dbName
 */
export function createSnapshotStore({ indexedDB: factory, dbName }) {
	if (!factory || typeof dbName !== 'string' || !dbName) { throw new Error('snapshot indexeddb is not configured') }
	let databasePromise = null
	let database = null

	function open() {
		if (databasePromise) { return databasePromise }
		databasePromise = new Promise((resolve, reject) => {
			const request = factory.open(dbName, 1)
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains('snapshot')) { request.result.createObjectStore('snapshot', { keyPath: 'id' }) }
			}
			request.onsuccess = () => {
				database = request.result
				database.onversionchange = () => database.close()
				resolve(database)
			}
			request.onerror = () => reject(request.error)
			request.onblocked = () => reject(new Error('snapshot database open is blocked'))
		}).catch((error) => {
			databasePromise = null
			throw error
		})
		return databasePromise
	}

	async function transaction(mode, operation) {
		const db = await open()
		return new Promise((resolve, reject) => {
			const tx = db.transaction('snapshot', mode)
			let value
			tx.oncomplete = () => resolve(value)
			tx.onerror = () => reject(tx.error)
			tx.onabort = () => reject(tx.error ?? new Error('snapshot transaction aborted'))
			try {
				const returned = operation(tx.objectStore('snapshot'))
				if (returned && typeof returned === 'object' && 'onsuccess' in returned) {
					returned.onsuccess = () => { value = returned.result }
				} else {
					value = returned
				}
			} catch (error) {
				tx.abort()
				reject(error)
			}
		})
	}

	return {
		async put(meta, data) {
			const blob = data instanceof Blob ? data : new Blob([data])
			const record = { id: 'current', meta: { ...meta, bytes: blob.size }, blob }
			await transaction('readwrite', (store) => { store.put(record) })
			return record.meta
		},
		async get() {
			return transaction('readonly', (store) => store.get('current'))
		},
		async clear() {
			await transaction('readwrite', (store) => { store.delete('current') })
		},
		async usage() {
			const record = await this.get()
			return record?.blob?.size ?? 0
		},
		async destroy() {
			if (database) { database.close() }
			database = null
			databasePromise = null
			await new Promise((resolve, reject) => {
				const request = factory.deleteDatabase(dbName)
				request.onsuccess = () => resolve()
				request.onerror = () => reject(request.error)
				request.onblocked = () => reject(new Error('snapshot database deletion is blocked'))
			})
		},
	}
}

/**
 * Metadata is deliberately plain data; the encoded blob stays in IndexedDB.
 *
 * @param root0
 * @param root0.snapshot
 * @param root0.kernel
 * @param root0.disk
 * @param root0.manifest
 * @param root0.settings
 * @param root0.owner
 * @param root0.terminals
 * @param root0.createdAt
 */
export function buildSnapshotMeta({ snapshot, kernel, disk, manifest, settings, owner, terminals, createdAt }) {
	const stats = kernel.stats()
	return {
		format: 1,
		createdAt,
		sdkUrl: manifest.sdk.url,
		sdkSha256: manifest.sdk.sha256,
		kernelUrl: manifest.kernel.url,
		kernelSha256: manifest.kernel.sha256,
		kernelFingerprint: snapshot.fingerprint,
		memoryMiB: kernel.memoryMiB,
		cpus: stats.cpus,
		disk: {
			name: disk.name,
			format: disk.format,
			identity: disk.identity,
			uid: disk.uid,
			generation: disk.generation,
		},
		distroSha256: manifest.image.sha256,
		kwDistro: manifest.image.kwDistro,
		kwImage: manifest.image.kwImage,
		distroIdentity: kernel.distro,
		devices: snapshot.devices ?? {},
		networkMac: settings.network === 'off' ? null : owner.mac,
		ptySessionIds: terminals.map((terminal) => terminal.ptySessionId).filter(Boolean),
		ttySessions: snapshot.ttys ?? [],
	}
}

/**
 * Precheck only; createKernel() remains the authoritative restore check.
 *
 * @param meta
 * @param root0
 * @param root0.manifest
 * @param root0.settings
 * @param root0.owner
 * @param root0.disk
 */
export function snapshotCompatibilityError(meta, { manifest, settings, owner, disk }) {
	if (!meta || meta.format !== 1) { return 'unknown snapshot metadata format' }
	if (meta.sdkUrl !== manifest.sdk.url || meta.sdkSha256 !== manifest.sdk.sha256) { return 'snapshot sdk does not match the manifest' }
	if (meta.kernelUrl !== manifest.kernel.url || meta.kernelSha256 !== manifest.kernel.sha256
		|| typeof meta.kernelFingerprint !== 'string' || !meta.kernelFingerprint) { return 'snapshot kernel does not match the manifest' }
	if (meta.distroSha256 !== manifest.image.sha256 || meta.kwDistro !== manifest.image.kwDistro
		|| meta.kwImage !== manifest.image.kwImage) { return 'snapshot distro does not match the manifest' }
	if (meta.memoryMiB !== settings.memoryMiB || meta.cpus !== (settings.cpuCount ?? 1)) { return 'snapshot memory or cpu count changed' }
	if (!meta.disk || meta.disk.name !== disk.name || meta.disk.format !== disk.format
		|| meta.disk.identity !== disk.identity || meta.disk.uid !== disk.uid
		|| meta.disk.generation !== disk.generation) { return 'snapshot data disk changed' }
	const expectedMac = settings.network === 'off' ? null : owner.mac
	if (meta.networkMac !== expectedMac) { return 'snapshot network MAC changed' }
	const devices = meta.devices ?? {}
	for (const kind of Object.keys(devices)) {
		if (!['vsock', 'network'].includes(kind)) { return `unexpected snapshot device ${kind}` }
	}
	const expected = {
		display: false,
		sound: false,
		soundIn: false,
		camera: false,
		vsock: true,
		shm: false,
		network: settings.network !== 'off',
		gpu: false,
	}
	for (const [kind, present] of Object.entries(expected)) {
		if (Object.hasOwn(devices, kind) !== present) { return `snapshot device ${kind} changed` }
	}
	if (!Array.isArray(meta.ptySessionIds) || meta.ptySessionIds.length > 1
		|| meta.ptySessionIds.some((id) => typeof id !== 'string' || !id)) { return 'invalid snapshot pty metadata' }
	return null
}

/**
 * Injectable worker runtime. `sdk` is the pinned unkernel module in production
 * and a small fake in node tests. No Vue, Pinia, Nextcloud or credentials here.
 *
 * @param root0
 * @param root0.sdk
 * @param root0.loadSdk
 * @param root0.scope
 * @param root0.indexedDB
 * @param root0.fetch
 * @param root0.crypto
 * @param root0.now
 * @param root0.randomUUID
 * @param root0.setTimeout
 * @param root0.clearTimeout
 */
export function createVmWorkerRuntime({
	sdk,
	loadSdk,
	scope,
	indexedDB: idb = scope.indexedDB,
	fetch: fetchImpl = scope.fetch?.bind(scope),
	crypto: cryptoObject = scope.crypto,
	now = Date.now,
	randomUUID = () => cryptoObject.randomUUID(),
	setTimeout: setTimer = globalThis.setTimeout,
	clearTimeout: clearTimer = globalThis.clearTimeout,
}) {
	if (!sdk && typeof loadSdk !== 'function') { throw new Error('vm worker needs the pinned unkernel sdk or a loader') }
	if (!scope?.postMessage) { throw new Error('vm worker needs a worker scope') }
	let sdkPromise = null
	let sdkAsset = null
	let owner = null
	let capability = null
	let generation = 0
	let kernel = null
	let expectedKernelExit = false
	let kernelExitObserved = false
	let disk = null
	let diskDetails = null
	let boot = null
	let snapshotStore = null
	let activeFinite = 0
	let activeLifecycle = false
	let activePty = 0
	let snapshotting = false
	const controllers = new Map()
	const cancelTombstones = new Map()
	const sessions = new Map()
	const fileTransfers = new Map()

	async function ensureSdk(asset) {
		if (sdk) { return sdk }
		if (!asset || typeof asset.url !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256 ?? '')) {
			throw new Error('vm worker needs the manifest sdk module')
		}
		if (!sdkPromise) {
			sdkPromise = Promise.resolve(loadSdk(asset)).then((module) => {
				if (!module) { throw new Error('vm sdk module is empty') }
				sdk = module
				sdkAsset = { url: asset.url, bytes: asset.bytes, sha256: asset.sha256 }
				return sdk
			}).catch((error) => {
				sdkPromise = null
				throw error
			})
		}
		return sdkPromise
	}

	function post(type, requestId, sessionId, payload, messageGeneration = generation, transfer = []) {
		scope.postMessage({
			type,
			requestId,
			generation: messageGeneration,
			sessionId,
			payload,
			...(owner ? { ownerHash: owner.ownerHash } : {}),
		}, transfer)
	}

	function result(message, payload, transfer = []) {
		// A late lifecycle result must not even transfer a large export buffer.
		if (message.generation === generation) {
			post('result', message.requestId, message.sessionId, payload, message.generation, transfer)
		}
		return payload
	}

	function getSnapshotStore() {
		if (!snapshotStore) { snapshotStore = createSnapshotStore({ indexedDB: idb, dbName: owner.snapshotDbName }) }
		return snapshotStore
	}

	function assertOwnerPayload(payload) {
		if (!payload || payload.diskName !== owner.diskName || payload.diskFormat !== owner.diskFormat
			|| payload.snapshotDbName !== owner.snapshotDbName || payload.mac !== owner.mac) {
			throw new Error('vm request addresses another owner')
		}
	}

	function diskState() {
		return {
			backend: 'opfs',
			persistent: true,
			name: owner.diskName,
			format: owner.diskFormat,
			identity: disk.identity,
			uid: disk.uid ?? disk.storeUid ?? null,
			generation: disk.gen ?? 0,
			bytes: diskDetails?.bytes ?? null,
		}
	}

	async function openDisk(payload, signal) {
		const ownGeneration = generation
		const manifest = validateManifest(payload.manifest)
		if (scope.location?.origin && new URL(manifest.sdk.url).origin !== scope.location.origin) {
			throw new Error('vm assets must be same-origin with the worker')
		}
		if (sdkAsset && (manifest.sdk.url !== sdkAsset.url || manifest.sdk.sha256 !== sdkAsset.sha256
			|| manifest.sdk.bytes !== sdkAsset.bytes)) {
			throw new Error('vm manifest sdk does not match the loaded sdk module')
		}
		const before = await diskInfo(true)
		if (!before || before.backend !== 'opfs' || typeof before.exists !== 'boolean' || typeof before.complete !== 'boolean') {
			throw new Error('persistent opfs disk precheck failed: invalid dataDiskInfo response')
		}
		if (before.inUse === true || (before.exists && !before.complete) || (!before.exists && before.complete)) {
			throw new Error(`persistent opfs disk precheck failed${before.inUse ? ': disk is in use' : ': incomplete or inconsistent disk'}`)
		}
		const response = await fetchImpl(manifest.dataDiskTemplate.url, { signal, credentials: 'same-origin', cache: 'force-cache' })
		if (!response.ok) { throw new Error(`data disk template http ${response.status}`) }
		const template = new Uint8Array(await response.arrayBuffer())
		if (template.byteLength !== manifest.dataDiskTemplate.bytes) { throw new Error('data disk template size mismatch') }
		const digest = await cryptoObject.subtle.digest('SHA-256', template)
		const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
		if (hash !== manifest.dataDiskTemplate.sha256) { throw new Error('data disk template sha-256 mismatch') }
		const opened = await sdk.openDataDisk({
			name: owner.diskName,
			version: owner.diskFormat,
			backend: 'opfs',
			mode: 'persistent',
			template,
			waitMs: 5000,
			log: (message) => post('log', 'disk-log', null, { message: String(message).slice(0, 500) }, ownGeneration),
			onError: (error) => post('diskError', 'disk-error', null, requestError(error), ownGeneration),
		})
		const expectedIdentity = `${owner.diskName}-${owner.diskFormat} size=`
		const expectedName = `kwdisk:${owner.diskName}-${owner.diskFormat}`
		const unexpectedSeed = before.exists && opened.seeded === true
		if (opened.persistent !== true || opened.complete !== true || opened.notice || unexpectedSeed
			|| (opened.name !== undefined && opened.name !== expectedName)
			|| typeof opened.identity !== 'string' || !opened.identity.startsWith(expectedIdentity)) {
			try { opened.close() } catch { /* best effort */ }
			let detail = ''
			if (opened.notice) { detail = `: ${opened.notice}` } else if (unexpectedSeed) { detail = ': unexpected template seed' }
			throw new Error(`persistent opfs disk check failed${detail}`)
		}
		disk = opened
		diskDetails = { ...diskState(), bytes: before.bytes ?? null }
		boot = { manifest, settings: networkSettings(payload.settings), owner: { ...owner } }
		return diskDetails
	}

	function makeNet() {
		if (boot.settings.network === 'off') { return undefined }
		// The WISP server owns destination policy; no browser-side host/port filter.
		const backend = sdk.wispBackend(boot.settings.wispUrl)
		return new sdk.NetStack({ backend, mac: owner.mac })
	}

	function kernelOptions(signal, restore) {
		const ownGeneration = generation
		const net = makeNet()
		return {
			// This runtime is already a dedicated worker. SMP starts nested CPU
			// workers here; a second kernel worker would only complicate OPFS.
			worker: false,
			kernel: boot.manifest.kernel.url,
			kernelFetch: { cache: 'force-cache' },
			distro: {
				kind: 'http',
				url: boot.manifest.image.url,
				readOnly: true,
				sha256: boot.manifest.image.sha256,
			},
			disks: [disk],
			memoryMiB: boot.settings.memoryMiB,
			memoryFallbackMiB: [],
			cpus: boot.settings.cpuCount,
			jit: true,
			...(net ? { net } : {}),
			...(restore ? { restore } : {}),
			signal,
			log: (message) => post('log', 'kernel-log', null, { message: String(message).slice(0, 500) }, ownGeneration),
			onDiskError: (index, error) => post('diskError', 'disk-error', null, { index, ...requestError(error) }, ownGeneration),
		}
	}

	function watchKernel(instance, ownGeneration) {
		expectedKernelExit = false
		kernelExitObserved = false
		instance.exited.then((exit) => {
			kernelExitObserved = true
			const intentionalStop = expectedKernelExit && exit.kind === 'stopped'
			if (generation === ownGeneration && !intentionalStop) {
				post('exit', 'kernel-exit', null, { kind: exit.kind, code: exit.code, reason: exit.reason }, ownGeneration)
			}
		}, (error) => {
			kernelExitObserved = true
			if (generation === ownGeneration) { post('exit', 'kernel-exit', null, requestError(error), ownGeneration) }
		})
	}

	async function checkedExec(file, args, { user = 1000, cwd = '/workspace', signal } = {}) {
		const completed = await kernel.exec(file, args, {
			user,
			cwd,
			env: fixedEnv(user),
			input: '',
			timeout: VM_WORKER_HANDSHAKE_MS,
			maxBuffer: 4096,
			signal,
		})
		if (completed.exitCode !== 0) {
			throw new Error(`${file} failed (${completed.exitCode}): ${String(completed.stderr).slice(0, 500)}`)
		}
		return completed
	}

	const SMOKE_SCRIPT = `set -eu
[ -L /workspace ]
[ "$(readlink /workspace)" = /data/workspace ]
[ -d /data/workspace ]
[ -w /data/workspace ]
f=$(mktemp /data/workspace/.llmchat-smoke.XXXXXX)
trap 'rm -f "$f"' EXIT HUP INT TERM
printf 'llmchat-r4-opfs\\n' > "$f"
[ "$(cat "$f")" = llmchat-r4-opfs ]
rm -f "$f"
trap - EXIT HUP INT TERM
sync`

	async function initializeKernel(signal) {
		if (kernel.memoryMiB !== boot.settings.memoryMiB) { throw new Error('kernel used an unexpected memory size') }
		if (kernel.stats().cpus !== boot.settings.cpuCount) {
			throw new Error(`kernel did not preserve the requested ${boot.settings.cpuCount}-cpu configuration`)
		}
		if (boot.settings.cpuCount === 2) {
			const cpus = await checkedExec('nproc', [], { user: 1000, cwd: '/workspace', signal })
			if (String(cpus.stdout).trim() !== '2') { throw new Error('the guest did not bring the second CPU online') }
		}
		if (kernel.distro?.label !== 'kwroot'
			|| (kernel.distro?.distro !== undefined && kernel.distro.distro !== boot.manifest.image.kwDistro)
			|| (kernel.distro?.image !== undefined && kernel.distro.image !== boot.manifest.image.kwImage)
			|| (kernel.distro?.sha256 !== undefined && kernel.distro.sha256 !== boot.manifest.image.sha256)) {
			throw new Error('booted distro identity does not match the manifest')
		}
		await checkedExec(VM_WORKER_INIT_HELPER, [], { user: 'root', cwd: '/', signal })
		// KW_DISTRO_HINT=0 intentionally omits the optional host header. The
		// image's own identity files are therefore authoritative as well.
		const distro = await checkedExec('cat', ['/usr/lib/kw-distro'], { user: 'root', cwd: '/', signal })
		const image = await checkedExec('cat', ['/usr/lib/kw-image'], { user: 'root', cwd: '/', signal })
		if (String(distro.stdout).trim() !== boot.manifest.image.kwDistro
			|| String(image.stdout).trim() !== boot.manifest.image.kwImage) {
			throw new Error('guest distro identity files do not match the manifest')
		}
		if (boot.manifest.migration === 'compatible') {
			const overlay = await checkedExec('cat', ['/run/kw-base'], { user: 'root', cwd: '/', signal })
			if (!String(overlay.stdout).split('\n').includes('upper=data')) {
				throw new Error('updated image booted in safe mode instead of retaining the root overlay')
			}
			const lower = await checkedExec('cat', ['/data/distros/kwroot/lower'], { user: 'root', cwd: '/', signal })
			if (String(lower.stdout).trim() !== boot.manifest.image.kwImage) {
				throw new Error('root overlay history does not match the updated image')
			}
			const apk = await checkedExec('sh', ['-c', 'if [ -e /data/distros/kwroot/upper/etc/apk ]; then echo present; else echo absent; fi'], { user: 'root', cwd: '/', signal })
			if (String(apk.stdout).trim() === 'present') {
				throw new Error('compatible image update requires explicit apk database reconciliation in the root overlay')
			}
		}
		await checkedExec('sh', ['-c', SMOKE_SCRIPT], { user: 1000, cwd: '/workspace', signal })
		if (await kernel.sync({ timeout: VM_WORKER_HANDSHAKE_MS }) !== true) { throw new Error('persistent disk sync failed after the opfs smoke test') }
		diskDetails = diskState()
	}

	async function closeKernel() {
		const instance = kernel
		if (instance) { expectedKernelExit = true }
		let failure = null
		if (instance) {
			try {
				await instance.stop({ reason: 'llmchat lifecycle cleanup' })
				kernel = null
			} catch (error) {
				// Keep the uncertain kernel visible to the caller; the main thread
				// invalidates the worker instead of claiming a successful stop.
				expectedKernelExit = false
				error.needsRestart = true
				failure = error
			}
		}
		const openDisk = disk
		disk = null
		diskDetails = null
		if (openDisk) {
			try { openDisk.close() } catch (error) { failure ??= error }
		}
		if (failure) { throw failure }
	}

	async function closeSessions() {
		for (const session of sessions.values()) {
			try { await session.pty.close() } catch { /* best effort */ }
		}
		sessions.clear()
	}

	function watchPty(clientSessionId, pty, ownGeneration, defer = false) {
		const session = { pty, ptySessionId: pty.sessionId, clientSessionId }
		sessions.set(clientSessionId, session)
		const start = () => {
			if (session.pump) { return }
			session.pump = (async () => {
				const reader = pty.output.getReader()
				const textDecoder = new TextDecoder()
				let seq = 0
				try {
					for (;;) {
						const { done, value } = await reader.read()
						if (done) { break }
						const text = textDecoder.decode(value, { stream: true })
						if (text) { post('chunk', 'pty-output', clientSessionId, { stream: 'pty', seq: ++seq, text }, ownGeneration) }
					}
					const rest = textDecoder.decode()
					if (rest) { post('chunk', 'pty-output', clientSessionId, { stream: 'pty', seq: ++seq, text: rest }, ownGeneration) }
				} catch (error) {
					if (generation === ownGeneration && !snapshotting) {
						post('terminalEnd', 'pty-output', clientSessionId, requestError(error), ownGeneration)
					}
				} finally {
					reader.releaseLock()
					if (generation === ownGeneration && !snapshotting) {
						if (sessions.get(clientSessionId) === session) { sessions.delete(clientSessionId) }
						post('terminalEnd', 'pty-output', clientSessionId, { message: 'terminal ended' }, ownGeneration)
					}
				}
			})()
		}
		session.start = start
		if (!defer) { start() }
		return session
	}

	async function attachTerminals(decoded, requested, signal) {
		const ttys = decoded.ttys ?? []
		if (ttys.length > 1) { throw new SnapshotCompatibilityError('snapshot has more than one interactive pty') }
		let descriptors = requested
		if (!descriptors) {
			descriptors = ttys.map((tty) => ({
				clientSessionId: randomUUID(),
				ptySessionId: tty.id,
				cols: tty.cols,
				rows: tty.rows,
			}))
		}
		if (descriptors.length > 1) { throw new SnapshotCompatibilityError('more than one terminal was requested') }
		const attached = []
		for (const descriptor of descriptors) {
			const tty = ttys.find((item) => item.id === descriptor.ptySessionId)
			if (!tty) { throw new SnapshotCompatibilityError('saved detachable pty is missing') }
			const pty = await kernel.attach(tty, {
				cols: descriptor.cols ?? tty.cols,
				rows: descriptor.rows ?? tty.rows,
				replay: true,
				timeout: VM_WORKER_HANDSHAKE_MS,
				signal,
			})
			if (!pty.sessionId) { throw new SnapshotCompatibilityError('restored pty is not detachable') }
			watchPty(descriptor.clientSessionId, pty, generation, true)
			attached.push({
				clientSessionId: descriptor.clientSessionId,
				ptySessionId: pty.sessionId,
				cols: pty.cols,
				rows: pty.rows,
			})
		}
		return attached
	}

	function startPtys() {
		for (const session of sessions.values()) { session.start?.() }
	}

	function snapshotEncodingError(message) {
		return new SnapshotCompatibilityError(`invalid snapshot encoding: ${message}`)
	}

	async function checkSnapshotHeader(blob, expectedMemoryBytes) {
		// KWSNAP1\n, u32le JSON length, JSON header, input, then u32le index + 64 KiB chunks.
		// This is the format in unkernel js/core/snapshot.ts at the pinned SDK commit.
		const prefix = new Uint8Array(await blob.slice(0, SNAPSHOT_MAGIC.length + 4).arrayBuffer())
		if (prefix.byteLength !== SNAPSHOT_MAGIC.length + 4
			|| decoder.decode(prefix.subarray(0, SNAPSHOT_MAGIC.length)) !== SNAPSHOT_MAGIC) {
			throw snapshotEncodingError('bad magic or truncated prefix')
		}
		const headerBytes = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength).getUint32(SNAPSHOT_MAGIC.length, true)
		const dataStart = SNAPSHOT_MAGIC.length + 4 + headerBytes
		if (dataStart > blob.size) { throw snapshotEncodingError('header exceeds the blob') }
		const encodedHeader = new Uint8Array(await blob.slice(SNAPSHOT_MAGIC.length + 4, dataStart).arrayBuffer())
		if (encodedHeader.byteLength !== headerBytes) { throw snapshotEncodingError('truncated header') }
		let header
		try {
			header = JSON.parse(decoder.decode(encodedHeader))
		} catch {
			throw snapshotEncodingError('invalid JSON header')
		}
		if (!header || typeof header !== 'object' || Array.isArray(header)) { throw snapshotEncodingError('invalid header') }
		if (!Number.isSafeInteger(header.memoryBytes) || header.memoryBytes !== expectedMemoryBytes
			|| header.memoryBytes % SNAPSHOT_CHUNK_BYTES !== 0) {
			throw snapshotEncodingError('memoryBytes does not match the boot memory')
		}
		if (!Number.isSafeInteger(header.inputBytes) || header.inputBytes < 0
			|| !Number.isSafeInteger(header.chunks) || header.chunks < 0
			|| header.chunks > header.memoryBytes / SNAPSHOT_CHUNK_BYTES) {
			throw snapshotEncodingError('invalid inputBytes or chunk count')
		}
		const remaining = blob.size - dataStart
		if (header.inputBytes > remaining) { throw snapshotEncodingError('inputBytes exceeds the blob') }
		const chunkBytes = remaining - header.inputBytes
		if (header.chunks > Math.floor(chunkBytes / SNAPSHOT_CHUNK_RECORD_BYTES)
			|| dataStart + header.inputBytes + header.chunks * SNAPSHOT_CHUNK_RECORD_BYTES !== blob.size) {
			throw snapshotEncodingError('chunk records or total length do not match the blob')
		}
		return header
	}

	async function restoreRecord(record, payload, signal) {
		const compatibility = snapshotCompatibilityError(record?.meta, {
			manifest: boot.manifest,
			settings: boot.settings,
			owner,
			disk: diskDetails,
		})
		if (compatibility) { throw new SnapshotCompatibilityError(compatibility) }
		if (!record.blob || record.blob.size !== record.meta.bytes) { throw new SnapshotCompatibilityError('snapshot blob is missing or has the wrong size') }
		// Validate the untrusted lengths before decodeSnapshot() allocates guest memory.
		await checkSnapshotHeader(record.blob, boot.settings.memoryMiB * 1024 * 1024)
		const bytes = new Uint8Array(await record.blob.arrayBuffer())
		if (bytes.byteLength !== record.blob.size) { throw snapshotEncodingError('blob changed while reading') }
		const decoded = sdk.decodeSnapshot(bytes)
		if (decoded.fingerprint !== record.meta.kernelFingerprint || (decoded.cpus ?? 1) !== (record.meta.cpus ?? 1)
			|| (decoded.cpus ?? 1) !== boot.settings.cpuCount) {
			throw new SnapshotCompatibilityError('decoded snapshot header does not match its metadata')
		}
		const decodedPtyIds = (decoded.ttys ?? []).map((tty) => tty.id)
		if (JSON.stringify(decodedPtyIds) !== JSON.stringify(record.meta.ptySessionIds)) {
			throw new SnapshotCompatibilityError('decoded pty sessions do not match their metadata')
		}
		kernel = await sdk.createKernel(kernelOptions(signal, decoded))
		watchKernel(kernel, generation)
		await initializeKernel(signal)
		const terminals = await attachTerminals(decoded, payload.terminals, signal)
		return terminals
	}

	async function diskInfo(bytes = true) {
		return sdk.dataDiskInfo({
			name: owner.diskName,
			version: owner.diskFormat,
			backend: 'opfs',
			bytes,
		})
	}

	async function bootResult(restored, terminals, warning = null) {
		let usage = 0
		try { usage = await getSnapshotStore().usage() } catch { /* best effort */ }
		let info = null
		try { info = await diskInfo() } catch { /* best effort */ }
		return {
			restored,
			terminals,
			actualMemoryMiB: kernel.memoryMiB,
			actualCpuCount: kernel.stats().cpus,
			diskUsage: info?.bytes ?? diskDetails?.bytes ?? null,
			snapshotUsage: usage,
			warning,
		}
	}

	async function bootFresh(signal, warning = null) {
		try {
			kernel = await sdk.createKernel(kernelOptions(signal))
			watchKernel(kernel, generation)
			await initializeKernel(signal)
		} catch (error) {
			await closeKernel()
			throw error
		}
		return bootResult(false, [], warning)
	}

	async function drain(stream, streamName, message) {
		const reader = stream.getReader()
		const textDecoder = new TextDecoder()
		const output = message.output[streamName]
		const sharedSeq = message.sharedSeq
		const append = (part) => {
			if (!part) { return }
			const remaining = VM_WORKER_OUTPUT_CHARS - output.text.length
			const kept = part.slice(0, Math.max(0, remaining))
			output.text += kept
			if (kept) {
				post('chunk', message.requestId, message.sessionId, {
					stream: streamName,
					seq: ++sharedSeq.value,
					text: kept,
					truncated: false,
				}, message.generation)
			}
			if (part.length > kept.length && !output.truncated) {
				output.truncated = true
				post('chunk', message.requestId, message.sessionId, {
					stream: streamName,
					seq: ++sharedSeq.value,
					text: '',
					truncated: true,
				}, message.generation)
			}
		}
		try {
			for (;;) {
				const { done, value } = await reader.read()
				if (done) { break }
				append(textDecoder.decode(value, { stream: true }))
			}
			append(textDecoder.decode())
		} finally {
			reader.releaseLock()
		}
		return output
	}

	async function exec(message, signal) {
		const request = normalizeWorkerExec(message.payload)
		if (!kernel) { throw new Error('vm kernel is not running') }
		const started = now()
		const output = {
			stdout: { text: '', truncated: false },
			stderr: { text: '', truncated: false },
		}
		let process
		let end = null
		let timedOut = false
		const onAbort = () => {
			if (!process || end) { return }
			// Do not close the host stream before the guest status is known:
			// close() alone would look like a clean end and hide orphaned work.
			try { process.kill('SIGKILL') } catch { /* best effort */ }
		}
		const completion = () => {
			const exitCode = end?.type === 'exit' ? end.code : null
			const signalNumber = end?.type === 'signal' ? end.signal : null
			return {
				ok: !timedOut && exitCode === 0 && signalNumber === null,
				exit_code: exitCode,
				signal: signalNumber,
				timed_out: timedOut,
				duration_ms: Math.max(0, now() - started),
				cwd: request.cwd,
				generation: message.generation,
				stdout: output.stdout.text,
				stderr: output.stderr.text,
				stdout_truncated: output.stdout.truncated,
				stderr_truncated: output.stderr.truncated,
				truncated: output.stdout.truncated || output.stderr.truncated,
				needsRestart: timedOut,
			}
		}
		signal.addEventListener('abort', onAbort)
		const timer = setTimer(() => {
			if (signal.aborted) { return }
			timedOut = true
			onAbort()
		}, request.timeoutMs)
		try {
			process = await kernel.spawn(request.file, request.args, {
				pty: false,
				cwd: request.cwd,
				user: 1000,
				env: fixedEnv(1000),
				timeout: VM_WORKER_HANDSHAKE_MS,
				signal,
			})
			if (timedOut || signal.aborted) { onAbort() }
			const outputMessage = { ...message, output, sharedSeq: { value: 0 } }
			const stdout = drain(process.stdout, 'stdout', outputMessage)
			const stderr = drain(process.stderr, 'stderr', outputMessage)
			const stdin = (async () => {
				const writer = process.stdin.getWriter()
				try {
					if (request.input) { await writer.write(request.input) }
					await writer.close()
				} catch (error) {
					if (error?.code !== 'EPIPE') { throw error }
				} finally {
					writer.releaseLock()
				}
			})()
			const results = await Promise.allSettled([process.ended, stdout, stderr, stdin])
			if (results[0].status === 'fulfilled') { end = results[0].value }
			if (signal.aborted && !timedOut) { throw abortError(signal.reason) }
			if (timedOut) { return completion() }
			const failure = results.find((item) => item.status === 'rejected')
			if (failure) { throw failure.reason }
			return completion()
		} catch (error) {
			if (timedOut) { return completion() }
			onAbort()
			if (signal.aborted) {
				const aborted = abortError(signal.reason)
				aborted.needsRestart = !end || !['exit', 'signal'].includes(end.type)
				throw aborted
			}
			if (process && (!end || !['exit', 'signal'].includes(end.type))) { error.needsRestart = true }
			throw error
		} finally {
			clearTimer(timer)
			signal.removeEventListener('abort', onAbort)
		}
	}

	function claimFileTransfer(message, controller) {
		const payload = message.payload
		const requestId = payload?.requestId
		if (typeof requestId !== 'string' || !requestId || requestId.length > 256) {
			throw new Error('invalid vm file transfer requestId')
		}
		if (fileTransfers.has(requestId)) { throw new Error('vm file transfer requestId was already consumed or invalidated') }
		let done
		const record = {
			requestId,
			generation,
			controller,
			state: 'active',
			finished: false,
			done: new Promise((resolve) => { done = resolve }),
			finish: done,
		}
		// Used ids stay in this map for the worker's lifetime, including reset and
		// later generations. A new approval always allocates a fresh random id.
		fileTransfers.set(requestId, record)
		if (payload.generation !== message.generation || message.generation !== generation) {
			record.state = 'invalidated'
			throw new Error('stale vm file transfer generation')
		}
		return record
	}

	function finishFileTransfer(record) {
		if (record.state === 'active') { record.state = 'spent' }
		record.finished = true
		record.finish()
	}

	async function invalidateFileTransfers(reason) {
		// An invalidated id can still be waiting for TERM/KILL cleanup. Lifecycle
		// operations must wait for that cleanup even after a separate cancel RPC.
		const pending = [...fileTransfers.values()].filter((record) => !record.finished)
		for (const record of pending) {
			if (record.state === 'active') {
				record.state = 'invalidated'
				record.controller.abort(reason)
			}
		}
		await Promise.all(pending.map((record) => record.done))
	}

	async function sha256File(bytes) {
		const digest = await cryptoObject.subtle.digest('SHA-256', bytes)
		return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
	}

	async function drainBinary(stream, limit) {
		const reader = stream.getReader()
		const chunks = []
		let size = 0
		let total = 0
		let truncated = false
		try {
			for (;;) {
				const { done, value } = await reader.read()
				if (done) { break }
				const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
				total = Math.min(limit + 1, total + bytes.byteLength)
				if (total > limit) { truncated = true }
				if (size < limit && bytes.byteLength > 0) {
					const kept = bytes.slice(0, Math.min(bytes.byteLength, limit - size))
					chunks.push(kept)
					size += kept.byteLength
				}
			}
		} finally {
			reader.releaseLock()
		}
		return { chunks, size, total, truncated }
	}

	function joinBinary(drained) {
		const bytes = new Uint8Array(drained.size)
		let offset = 0
		for (const chunk of drained.chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return bytes
	}

	function closeFileProcess(state) {
		if (!state.process || state.closeCalled) { return }
		state.closeCalled = true
		try {
			Promise.resolve(state.process.close()).catch(() => { /* no-op */ })
		} catch { /* best effort */ }
	}

	function stopFileProcess(state) {
		if (!state.process || state.end || state.stopping) { return }
		state.stopping = true
		// Only exit/signal is proof that the guest process ended. close() merely
		// closes the host connection and reports "closed" in the pinned SDK.
		try { state.process.kill('SIGTERM') } catch { /* best effort */ }
		state.forceTimer = setTimer(() => {
			state.forceTimer = null
			if (state.end) { return }
			try { state.process.kill('SIGKILL') } catch { /* best effort */ }
			state.closeTimer = setTimer(() => {
				state.closeTimer = null
				if (state.end && ['exit', 'signal'].includes(state.end.type)) { return }
				state.uncertain = true
				closeFileProcess(state)
				state.resolveGiveUp()
			}, VM_FILE_KILL_GRACE_MS)
		}, VM_FILE_KILL_GRACE_MS)
	}

	function fileTimeoutError() {
		const error = new Error('vm file transfer timed out')
		error.name = 'TimeoutError'
		error.needsRestart = true
		return error
	}

	function fileProcessNeedsRestart(state) {
		return Boolean(state.process) && (state.timedOut || state.uncertain || !state.end
			|| !['exit', 'signal'].includes(state.end.type))
	}

	function fileHelperFailure(end, stderr) {
		const exitCode = end?.type === 'exit' ? end.code : null
		const detail = stderr ? `: ${stderr}` : ''
		const error = new Error(`vm file helper failed (${exitCode ?? end?.type ?? 'no status'})${detail}`.slice(0, 500))
		if (exitCode === 3) { error.code = 'EFBIG' }
		if (exitCode === 4) { error.code = 'EEXIST' }
		if (exitCode === 5) { error.code = 'ESIZE' }
		if (!end || !['exit', 'signal'].includes(end.type)) { error.needsRestart = true }
		return error
	}

	async function writeFileInput(process, bytes, ignoreEpipe) {
		const writer = process.stdin.getWriter()
		try {
			if (bytes.byteLength > 0) { await writer.write(bytes) }
			await writer.close()
		} catch (error) {
			if (!ignoreEpipe || error?.code !== 'EPIPE') { throw error }
		} finally {
			writer.releaseLock()
		}
	}

	function parseFileStat(bytes) {
		const match = /^(\d+) (-?\d+) (\d+)\n$/.exec(decoder.decode(bytes))
		if (!match) { throw new Error('invalid vm file stat response') }
		const size = Number(match[1])
		const nanoseconds = Number(match[3])
		if (!Number.isSafeInteger(size) || size > VM_FILE_MAX_BYTES || !Number.isSafeInteger(nanoseconds)
			|| nanoseconds < 0 || nanoseconds > 999_999_999) {
			throw new Error('invalid vm file stat size or mtime')
		}
		return { size, mtime_ns: (BigInt(match[2]) * 1_000_000_000n + BigInt(match[3])).toString() }
	}

	async function fileTransfer(message, controller, direction) {
		claimFileTransfer(message, controller)
		const signal = controller.signal
		let resolveGiveUp
		const giveUp = new Promise((resolve) => { resolveGiveUp = resolve })
		const state = {
			process: null,
			end: null,
			forceTimer: null,
			closeTimer: null,
			timer: null,
			timedOut: false,
			stopping: false,
			uncertain: false,
			closeCalled: false,
			resolveGiveUp,
			giveUp,
		}
		const onAbort = () => stopFileProcess(state)
		signal.addEventListener('abort', onAbort)
		state.timer = setTimer(() => {
			state.timedOut = true
			stopFileProcess(state)
		}, VM_FILE_TIMEOUT_MS)
		try {
			const request = normalizeFilePayload(message.payload, direction)
			if (signal.aborted) { throw abortError(signal.reason, false) }
			if (state.timedOut) { throw fileTimeoutError() }
			if (!kernel) { throw new Error('vm kernel is not running') }
			let input = new Uint8Array(0)
			if (direction === 'import') {
				input = new Uint8Array(request.bytes)
				const digest = await sha256File(input)
				if (digest !== request.sha256) { throw new Error('vm import sha-256 mismatch') }
			}
			if (signal.aborted) { throw abortError(signal.reason, false) }
			if (state.timedOut) { throw fileTimeoutError() }
			if (message.generation !== generation) { throw staleError('stale vm file transfer generation') }

			const root = direction === 'import'
			const args = root
				? ['import', request.path, request.overwrite ? '1' : '0', String(request.size)]
				: [direction === 'stat' ? 'stat' : 'export', request.path]
			state.process = await kernel.spawn(VM_FILE_HELPER, args, {
				pty: false,
				cwd: '/workspace',
				user: root ? 'root' : 1000,
				env: fixedEnv(root ? 'root' : 1000),
				timeout: VM_WORKER_HANDSHAKE_MS,
				signal,
			})
			state.process.ended.then((end) => { state.end = end }, () => { state.uncertain = true })
			if (signal.aborted || state.timedOut) { stopFileProcess(state) }
			let stdoutLimit = VM_FILE_MAX_BYTES
			if (root) { stdoutLimit = VM_FILE_IMPORT_STDOUT_BYTES } else if (direction === 'stat') { stdoutLimit = VM_FILE_STAT_STDOUT_BYTES }
			const stdout = drainBinary(state.process.stdout, stdoutLimit)
			const stderr = drainBinary(state.process.stderr, VM_FILE_STDERR_BYTES)
			const stdin = writeFileInput(state.process, input, !root)
			const settled = Promise.allSettled([state.process.ended, stdout, stderr, stdin])
			const outcome = await Promise.race([
				settled.then((results) => ({ results })),
				giveUp.then(() => ({ giveUp: true })),
			])
			if (outcome.giveUp) {
				if (signal.aborted) { throw abortError(signal.reason, true) }
				if (state.timedOut) { throw fileTimeoutError() }
				const error = new Error('vm file helper status is uncertain')
				error.needsRestart = true
				throw error
			}
			const results = outcome.results
			if (results[0].status === 'fulfilled') { state.end = results[0].value } else { state.uncertain = true }
			if (signal.aborted) { throw abortError(signal.reason, fileProcessNeedsRestart(state)) }
			if (state.timedOut) { throw fileTimeoutError() }
			for (const index of [0, 1, 2]) {
				if (results[index].status === 'rejected') { throw results[index].reason }
			}
			if (!state.end) { throw new Error('vm file helper ended without a status') }
			const stderrText = decoder.decode(joinBinary(results[2].value))
			const exitCode = state.end.type === 'exit' ? state.end.code : null
			if (state.end.type !== 'exit' || exitCode !== 0) { throw fileHelperFailure(state.end, stderrText) }
			if (results[3].status === 'rejected') { throw results[3].reason }

			const metadata = {
				ok: true,
				requestId: request.requestId,
				generation: request.generation,
				profileId: request.profileId,
				path: request.path,
			}
			if (root) {
				if (results[1].value.total !== 0) { throw new Error('vm import helper wrote unexpected stdout') }
				return { payload: { ...metadata, size: request.size, sha256: request.sha256 }, transfer: [] }
			}
			if (results[1].value.truncated) {
				const error = new Error(direction === 'stat' ? 'vm file stat response is too large' : 'vm export exceeds 50 MiB')
				if (direction !== 'stat') { error.code = 'EFBIG' }
				throw error
			}
			const bytes = joinBinary(results[1].value)
			if (direction === 'stat') {
				return { payload: { ...metadata, ...parseFileStat(bytes) }, transfer: [] }
			}
			if (bytes.byteLength > VM_FILE_MAX_BYTES) {
				const error = new Error('vm export exceeds 50 MiB')
				error.code = 'EFBIG'
				throw error
			}
			const digest = await sha256File(bytes)
			if (signal.aborted) { throw abortError(signal.reason, fileProcessNeedsRestart(state)) }
			if (state.timedOut) { throw fileTimeoutError() }
			if (message.generation !== generation) { throw staleError('stale vm file transfer generation') }
			const buffer = bytes.buffer
			return { payload: { ...metadata, size: bytes.byteLength, sha256: digest, bytes: buffer }, transfer: [buffer] }
		} catch (error) {
			if (!state.end && !state.uncertain) { stopFileProcess(state) }
			if (signal.aborted && error.name !== 'AbortError') { throw abortError(signal.reason, fileProcessNeedsRestart(state)) }
			if (state.timedOut && error.name !== 'TimeoutError') { throw fileTimeoutError() }
			if (fileProcessNeedsRestart(state)) { error.needsRestart = true }
			throw error
		} finally {
			if (state.timer !== null) { clearTimer(state.timer) }
			if (state.forceTimer !== null) { clearTimer(state.forceTimer) }
			if (state.closeTimer !== null) { clearTimer(state.closeTimer) }
			signal.removeEventListener('abort', onAbort)
			if (state.end || state.uncertain) { closeFileProcess(state) }
		}
	}

	async function invalidateOldGeneration() {
		const reason = new Error('vm generation changed')
		for (const controller of controllers.values()) { controller.abort(reason) }
		await invalidateFileTransfers(reason)
		await closeSessions()
	}

	async function handle(message) {
		const type = message?.type
		const lifecycle = LIFECYCLE_RPC.has(type)
		const pty = INDEPENDENT_PTY_RPC.has(type)
		// The installer has separate tails, so enforce the lifecycle/pty boundary
		// here as well. Acquisition is synchronous; no await can slip between them.
		if (lifecycle && (activeLifecycle || activePty > 0)) {
			throw new Error(activeLifecycle ? 'another vm lifecycle operation is active' : 'vm pty operation is active; lifecycle operation is rejected')
		}
		if (type === 'exec' && activeLifecycle) {
			// Finite model jobs may share the guest with the interactive pty, but
			// never with boot/restore/snapshot/reset/stop or another ptyOpen.
			throw new Error('vm lifecycle operation is active; exec is rejected')
		}
		if (pty && activeLifecycle) {
			throw new Error('vm lifecycle operation is active; pty access is rejected')
		}
		if (lifecycle) { activeLifecycle = true }
		if (pty) { activePty++ }
		try {
			return await handleRequest(message)
		} finally {
			if (lifecycle) { activeLifecycle = false }
			if (pty) { activePty-- }
		}
	}

	async function handleRequest(message) {
		const { type, requestId, sessionId, payload = {} } = message
		if (type === 'hello') {
			if (owner) {
				if (capability !== message.capability || owner.ownerHash !== message.ownerHash) { throw new Error('vm worker capability mismatch') }
				return result(message, { ready: true })
			}
			if (typeof message.capability !== 'string' || message.capability.length < 16 || typeof message.ownerHash !== 'string'
				|| !/^[0-9a-f]{64}$/.test(message.ownerHash) || !Number.isInteger(message.generation) || message.generation < 0) {
				throw new Error('invalid vm worker hello')
			}
			if (payload.diskName !== `llmchat-${message.ownerHash}`
				|| payload.snapshotDbName !== `llmchat-vm-${message.ownerHash}` || payload.diskFormat !== 'r4'
				|| !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(payload.mac)
				|| (Number.parseInt(payload.mac.slice(0, 2), 16) & 3) !== 2) { throw new Error('invalid vm owner context') }
			await ensureSdk(payload.sdk)
			owner = {
				ownerHash: message.ownerHash,
				diskName: payload.diskName,
				diskFormat: payload.diskFormat,
				snapshotDbName: payload.snapshotDbName,
				mac: payload.mac,
			}
			capability = message.capability
			generation = message.generation
			return result(message, { ready: true })
		}

		if (!owner || message.capability !== capability || message.ownerHash !== owner.ownerHash) {
			throw new Error('vm worker capability mismatch')
		}
		if (type === 'cancel') {
			if (message.generation !== generation) { return null }
			const controller = controllers.get(requestId)
			if (controller) {
				for (const record of fileTransfers.values()) {
					if (record.controller === controller && record.state === 'active') { record.state = 'invalidated' }
				}
				controller.abort(new Error(payload.reason ?? 'aborted'))
			} else {
				// The installer runs cancel ahead of the tail. Remember it until the
				// addressed rpc either starts or its generation is invalidated.
				cancelTombstones.set(`${message.generation}:${requestId}`, payload.reason ?? 'aborted')
			}
			return null
		}
		if (message.generation !== generation) {
			if (!LIFECYCLE_GENERATION.has(type) || message.generation <= generation) { throw new Error('stale vm generation') }
			await invalidateOldGeneration()
			generation = message.generation
			cancelTombstones.clear()
		}
		if (type !== 'hello' && typeof sessionId !== 'string' && sessionId !== null) { throw new Error('invalid vm session id') }

		const cancelKey = `${message.generation}:${requestId}`
		if (cancelTombstones.has(cancelKey)) {
			const reason = cancelTombstones.get(cancelKey)
			cancelTombstones.delete(cancelKey)
			throw abortError(reason, false)
		}
		if (controllers.has(requestId)) { throw new Error('duplicate active vm rpc requestId') }
		const controller = new AbortController()
		controllers.set(requestId, controller)
		try {
			switch (type) {
				case 'boot': {
					if (kernel) { throw new Error('vm kernel is already running') }
					assertOwnerPayload(payload.owner)
					try {
						await openDisk(payload, controller.signal)
						let warning = null
						if (payload.invalidateSnapshot) { await getSnapshotStore().clear() }
						if (payload.restoreIfPresent) {
							const record = await getSnapshotStore().get()
							if (record) {
								try {
									const terminals = await restoreRecord(record, payload, controller.signal)
									if (controller.signal.aborted) { throw abortError(controller.signal.reason, false) }
									const details = await bootResult(true, terminals)
									if (controller.signal.aborted) { throw abortError(controller.signal.reason, false) }
									await getSnapshotStore().clear()
									const response = result(message, details)
									startPtys()
									return response
								} catch (error) {
									await closeSessions()
									await closeKernel()
									if (!(error instanceof SnapshotCompatibilityError)) { throw error }
									// Only a proven incompatible/corrupt snapshot is
									// discarded. Abort and transient SDK errors keep it.
									await getSnapshotStore().clear()
									warning = `snapshot discarded: ${error.message}`
									await openDisk(payload, controller.signal)
								}
							}
						}
						const fresh = await bootFresh(controller.signal, warning)
						if (controller.signal.aborted) { throw abortError(controller.signal.reason, false) }
						return result(message, fresh)
					} catch (error) {
						await closeSessions()
						await closeKernel()
						boot = null
						throw error
					}
				}
				case 'restore': {
					if (kernel) { throw new Error('vm kernel is already running') }
					assertOwnerPayload(payload.owner)
					try {
						await openDisk(payload, controller.signal)
						const record = await getSnapshotStore().get()
						if (!record) { throw new SnapshotCompatibilityError('no snapshot is saved') }
						const terminals = await restoreRecord(record, payload, controller.signal)
						if (controller.signal.aborted) { throw abortError(controller.signal.reason, false) }
						const details = await bootResult(true, terminals)
						if (controller.signal.aborted) { throw abortError(controller.signal.reason, false) }
						await getSnapshotStore().clear()
						const response = result(message, details)
						startPtys()
						return response
					} catch (error) {
						await closeSessions()
						await closeKernel()
						boot = null
						if (error instanceof SnapshotCompatibilityError) { await getSnapshotStore().clear() }
						throw error
					}
				}
				case 'stop': {
					await invalidateFileTransfers(new Error('vm stop invalidated the file transfer'))
					if (kernel && payload.sync !== false && await kernel.sync({ timeout: VM_WORKER_HANDSHAKE_MS }) !== true) {
						throw new Error('vm sync failed; kernel was left running')
					}
					await closeSessions()
					await closeKernel()
					boot = null
					return result(message, { stopped: true })
				}
				case 'reset': {
					await invalidateFileTransfers(new Error('vm reset invalidated the file transfer'))
					await closeSessions()
					await closeKernel()
					await sdk.resetDataDisk({ name: owner.diskName, version: owner.diskFormat, backend: 'opfs' })
					await getSnapshotStore().destroy()
					snapshotStore = null
					boot = null
					return result(message, { reset: true })
				}
				case 'snapshot': {
					if (!kernel || activeFinite > 0 || snapshotting) { throw new Error('vm is not idle for a snapshot') }
					if (boot.settings.memoryMiB > MAX_SNAPSHOT_MEMORY_MIB) { throw new Error('ram snapshots are disabled above 1024 mib') }
					const terminals = payload.terminals ?? []
					if (terminals.length > 1) { throw new Error('only one interactive pty is supported') }
					for (const terminal of terminals) {
						const session = sessions.get(terminal.clientSessionId)
						if (!session?.pty.sessionId || session.ptySessionId !== terminal.ptySessionId) {
							throw new Error('interactive pty is not detachable')
						}
					}
					snapshotting = true
					// snapshot({commit}) stops the SDK kernel itself. Suppress only
					// this intentional exit, not an unrelated guest poweroff.
					expectedKernelExit = true
					let meta = null
					try {
						await kernel.snapshot({
							commitTimeoutMs: payload.commitTimeoutMs ?? 30_000,
							commit: async (snapshot, commitSignal) => {
								diskDetails = diskState()
								meta = buildSnapshotMeta({
									snapshot,
									kernel,
									disk: diskDetails,
									manifest: boot.manifest,
									settings: boot.settings,
									owner,
									terminals,
									createdAt: now(),
								})
								const encoded = sdk.encodeSnapshot(snapshot)
								if (commitSignal.aborted) { throw abortError(commitSignal.reason) }
								meta = await getSnapshotStore().put(meta, encoded)
								if (commitSignal.aborted) {
									await getSnapshotStore().clear()
									throw abortError(commitSignal.reason)
								}
							},
						})
						await closeSessions()
						await closeKernel()
						boot = null
						return result(message, { usage: meta.bytes, meta })
					} catch (error) {
						if (kernel) {
							expectedKernelExit = false
							error.recoverable = !kernelExitObserved && !error.needsRestart
						}
						throw error
					} finally {
						snapshotting = false
					}
				}
				case 'snapshotInfo': {
					const record = await getSnapshotStore().get()
					return result(message, { meta: record?.meta ?? null, usage: record?.blob?.size ?? 0 })
				}
				case 'diskInfo':
					return result(message, { info: await diskInfo(), openDisk: diskDetails })
				case 'exec':
				case 'fileImport':
				case 'fileExport':
				case 'fileStat': {
					if (activeFinite > 0) { throw new Error('another finite vm job is active') }
					activeFinite++
					try {
						if (type === 'exec') { return result(message, await exec(message, controller.signal)) }
						let direction = 'export'
						if (type === 'fileImport') { direction = 'import' } else if (type === 'fileStat') { direction = 'stat' }
						const transferred = await fileTransfer(message, controller, direction)
						return result(message, transferred.payload, transferred.transfer)
					} finally {
						activeFinite--
						if (type !== 'exec') {
							const record = fileTransfers.get(message.payload?.requestId)
							if (record?.controller === controller) { finishFileTransfer(record) }
						}
					}
				}
				case 'ptyOpen': {
					if (!kernel || sessions.size > 0) { throw new Error('only one active interactive pty is allowed') }
					const cols = payload.cols
					const rows = payload.rows
					if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 1000 || rows > 1000) {
						throw new Error('invalid terminal size')
					}
					if (typeof sessionId !== 'string' || !sessionId) { throw new Error('pty needs a client session id') }
					const pty = await kernel.spawn('bash', ['-l'], {
						cols,
						rows,
						detachable: true,
						detachTimeout: 120_000,
						user: 1000,
						cwd: '/workspace',
						env: fixedEnv(1000),
						timeout: VM_WORKER_HANDSHAKE_MS,
						signal: controller.signal,
					})
					if (!pty.sessionId) {
						await pty.close()
						throw new Error('guest did not provide a detachable pty session')
					}
					watchPty(sessionId, pty, generation)
					return result(message, { ptySessionId: pty.sessionId, cols: pty.cols, rows: pty.rows })
				}
				case 'ptyWrite': {
					const session = sessions.get(sessionId)
					if (!session || typeof payload.data !== 'string' || byteLength(payload.data) > VM_WORKER_INPUT_BYTES) {
						throw new Error('invalid pty write')
					}
					await session.pty.write(payload.data)
					return result(message, { written: byteLength(payload.data) })
				}
				case 'ptyResize': {
					const session = sessions.get(sessionId)
					if (!session || !Number.isInteger(payload.cols) || !Number.isInteger(payload.rows)
						|| payload.cols < 1 || payload.rows < 1 || payload.cols > 1000 || payload.rows > 1000) { throw new Error('invalid pty resize') }
					session.pty.resize(payload.cols, payload.rows)
					return result(message, { cols: payload.cols, rows: payload.rows })
				}
				case 'ptyClose': {
					const session = sessions.get(sessionId)
					if (session) {
						await session.pty.close()
						sessions.delete(sessionId)
					}
					return result(message, { closed: true })
				}
				default:
					throw new Error(`unknown vm worker request: ${type}`)
			}
		} finally {
			if (controllers.get(requestId) === controller) { controllers.delete(requestId) }
		}
	}

	async function receive(message) {
		try {
			if (!message || typeof message.type !== 'string' || typeof message.requestId !== 'string'
				|| !Number.isInteger(message.generation)) { throw new Error('invalid vm rpc envelope') }
			return await handle(message)
		} catch (error) {
			// A newer lifecycle rpc can fail the pty/lifecycle boundary before the
			// worker adopts its generation. Its caller has already moved on, so answer
			// with the requested generation after checking the same capability here.
			const newerLifecycle = owner && message?.capability === capability && message?.ownerHash === owner.ownerHash
				&& LIFECYCLE_GENERATION.has(message?.type) && Number.isInteger(message?.generation) && message.generation > generation
			if (message && typeof message.requestId === 'string'
				&& (!owner || message.generation === generation || newerLifecycle)) {
				post('error', message.requestId, message.sessionId ?? null, requestError(error), message.generation)
			}
			return null
		}
	}

	return { receive, get generation() { return generation }, get kernel() { return kernel }, get disk() { return disk } }
}

/**
 * Install the worker without resolving unkernel through vite. The exact SDK
 * module is loaded from the same-origin, hashed manifest asset on hello.
 *
 * @param scope
 * @param runtimeOverride
 */
export function installVmWorker(scope = globalThis, runtimeOverride = null) {
	const runtime = runtimeOverride ?? createVmWorkerRuntime({
		scope,
		loadSdk: async (asset) => {
			if (!Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || !scope.location?.origin) {
				throw new Error('invalid vm sdk asset')
			}
			const url = new URL(asset.url, scope.location.href)
			if (!['http:', 'https:'].includes(url.protocol) || url.origin !== scope.location.origin
				|| url.username || url.password || url.hash) {
				throw new Error('vm sdk module must be same-origin')
			}
			// The URL is deliberately runtime data from the read-only manifest;
			// vite must not replace it with the unbuilt source archive package.
			return import(/* @vite-ignore */ url.href)
		},
	})
	const ready = Promise.resolve(runtime)
	let tail = Promise.resolve()
	let ptyTail = Promise.resolve()
	scope.onmessage = (event) => {
		const message = event.data
		const run = () => Promise.resolve(runtime.receive(message)).catch((error) => {
			scope.postMessage({
				type: 'error',
				requestId: message?.requestId ?? 'worker-init',
				generation: message?.generation ?? 0,
				sessionId: message?.sessionId ?? null,
				payload: requestError(error),
			})
		})
		if (IMMEDIATE_RPC.has(message?.type)) {
			void run()
		} else if (INDEPENDENT_PTY_RPC.has(message?.type)) {
			ptyTail = ptyTail.then(run)
		} else {
			tail = tail.then(run)
		}
	}
	return ready
}

const DedicatedScope = globalThis.DedicatedWorkerGlobalScope
if (typeof DedicatedScope === 'function' && globalThis instanceof DedicatedScope) {
	installVmWorker().catch(() => { /* no-op */ })
}
