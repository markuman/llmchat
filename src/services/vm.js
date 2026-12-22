/**
 * Öffentlicher VM-Singleton und injizierbarer Service für Tools, Chat und UI.
 * Der Worker wird lazy erzeugt; diese Datei importiert niemals unkernel.
 * Node-Test: node --test src/services/vm.test.js
 */

/* eslint @stylistic/max-statements-per-line: off, jsdoc/require-jsdoc: off, jsdoc/require-param: off, jsdoc/require-param-description: off, jsdoc/require-param-type: off */

import { isCompatibleImageUpdate, vmImageFingerprint } from './vmImage.js'
import { createVmQueue, vmAbortError, vmStaleError } from './vmQueue.js'

export const VM_MEMORY_SIZES = Object.freeze([512, 1024, 2048, 4096])
export const VM_CPU_COUNTS = Object.freeze([1, 2])
export const VM_MAX_SNAPSHOT_MEMORY_MIB = 1024
export const VM_DEFAULT_TIMEOUT_MS = 30_000
export const VM_MAX_TIMEOUT_MS = 120_000
export const VM_MAX_SCRIPT_BYTES = 64 * 1024
export const VM_MAX_INPUT_BYTES = 64 * 1024
export const VM_MAX_OUTPUT_CHARS = 24_000
export const VM_MAX_TERMINAL_WRITE_BYTES = 64 * 1024
export const VM_TERMINAL_BUFFER_CHARS = 2_000_000
export const VM_TERMINAL_FLUSH_CHARS = 64 * 1024
export const VM_BOOT_TIMEOUT_MS = 180_000
export const VM_SNAPSHOT_TIMEOUT_MS = 180_000

const VM_RPC_CANCEL_TIMEOUT_MS = 5000
const SMALL_STRING_BYTES = 4096
const encoder = new TextEncoder()
const FINITE_KINDS = new Set(['vm_exec', 'vm_bash'])
const BRIDGE_KINDS = new Set(['vm_import_file', 'vm_export_file'])
const FILE_STAT_KIND = 'vm_file_stat'
const JOB_RPC_TYPES = Object.freeze({
	vm_exec: Object.freeze(['exec']),
	vm_bash: Object.freeze(['exec']),
	vm_import_file: Object.freeze(['fileImport']),
	vm_export_file: Object.freeze(['fileStat', 'fileExport']),
	[FILE_STAT_KIND]: Object.freeze(['fileStat']),
})
const FILE_JOB_KINDS = new Set([...BRIDGE_KINDS, FILE_STAT_KIND])
const FILE_RPC_TYPES = new Set(['fileImport', 'fileExport', 'fileStat'])
const LIFECYCLE_RPC_TYPES = new Set(['boot', 'restore', 'snapshot', 'stop', 'reset'])

export class VmPermissionError extends Error {
	constructor(message = 'vm permission denied') {
		super(message)
		this.name = 'VmPermissionError'
	}
}

export class VmOwnershipError extends Error {
	constructor(message = 'another tab owns this vm') {
		super(message)
		this.name = 'VmOwnershipError'
	}
}

export class VmRestartRequiredError extends Error {
	constructor(message = 'vm settings changed; an explicit restart is required') {
		super(message)
		this.name = 'VmRestartRequiredError'
	}
}

function bytes(value) {
	return encoder.encode(String(value)).length
}

function smallString(value, name, { empty = false } = {}) {
	if (typeof value !== 'string' || (!empty && value.length === 0) || value.includes('\0') || bytes(value) > SMALL_STRING_BYTES) {
		throw new Error(`invalid ${name}`)
	}
	return value
}

function wispUrl(value) {
	if (value === '' || value === undefined || value === null) { return '' }
	if (typeof value !== 'string') { throw new Error('invalid vm wisp url') }
	const url = new URL(value)
	if (url.protocol !== 'wss:' || url.username || url.password || url.hash) { throw new Error('invalid vm wisp url') }
	return url.href
}

/**
 * Strict runtime normalization; invalid network modes never fall back to open net.
 * The legacy allowlist mode is only a migration alias for WISP; its rules are ignored.
 *
 * @param input
 */
export function normalizeVmSettings(input = {}) {
	const memoryMiB = Number(input.vm_memory_mib ?? input.memoryMiB ?? 512)
	const cpuCount = Number(input.vm_cpu_count ?? input.cpuCount ?? 1)
	const idleMinutes = Number(input.vm_idle_minutes ?? input.idleMinutes ?? 10)
	const requestedNetwork = input.vm_network ?? input.network ?? 'off'
	const network = requestedNetwork === 'allowlist' ? 'wisp' : requestedNetwork
	const enabled = (input.vm_enabled ?? input.enabled ?? false) === true
	if (!VM_MEMORY_SIZES.includes(memoryMiB)) { throw new Error('invalid vm memory size') }
	if (!VM_CPU_COUNTS.includes(cpuCount)) { throw new Error('invalid vm cpu count') }
	if (!Number.isInteger(idleMinutes) || idleMinutes < 0 || idleMinutes > 1440) { throw new Error('invalid vm idle timeout') }
	if (!['off', 'wisp'].includes(network)) { throw new Error('invalid vm network mode') }
	const wispUrlValue = wispUrl(input.vm_wisp_url ?? input.wispUrl ?? '')
	if (network === 'wisp' && !wispUrlValue) {
		throw new Error('wisp mode needs a wss wisp url')
	}
	return {
		enabled,
		memoryMiB,
		cpuCount,
		idleMinutes,
		network,
		wispUrl: wispUrlValue,
	}
}

/**
 * Normalize exactly the executable request; free env and other extra keys are dropped.
 *
 * @param kind
 * @param request
 */
export function normalizeExecRequest(kind, request = {}) {
	if (!FINITE_KINDS.has(kind)) { throw new Error(`unsupported finite vm kind: ${kind}`) }
	const cwd = smallString(request.cwd ?? '/workspace', 'cwd')
	const timeoutMs = request.timeout_ms ?? request.timeoutMs ?? VM_DEFAULT_TIMEOUT_MS
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > VM_MAX_TIMEOUT_MS) { throw new Error('invalid vm timeout') }
	let file
	let args
	let input = ''
	if (kind === 'vm_exec') {
		file = smallString(request.command ?? request.file, 'command')
		if (!Array.isArray(request.args ?? []) || (request.args ?? []).length > 64) { throw new Error('invalid vm argument count') }
		args = (request.args ?? []).map((arg) => smallString(arg, 'argument'))
		if (request.input !== undefined && typeof request.input !== 'string') { throw new Error('invalid vm stdin') }
		input = request.input ?? ''
		if (bytes(input) > VM_MAX_INPUT_BYTES) { throw new Error('vm stdin is too large') }
	} else {
		if (typeof request.script !== 'string' || bytes(request.script) > VM_MAX_SCRIPT_BYTES || request.script.includes('\0')) {
			throw new Error('invalid vm bash script')
		}
		file = 'bash'
		args = ['-c', request.script]
	}
	return { kind, file, args, cwd, input, timeoutMs }
}

function normalizeProfileId(value) {
	const profileId = value ?? null
	if (profileId !== null && !Number.isInteger(profileId)) { throw new Error('invalid vm profile id') }
	return profileId
}

function normalizeWorkspacePath(value) {
	let path = smallString(value, 'workspace path')
	if (path.startsWith('/workspace/')) { path = path.slice('/workspace/'.length) }
	if (path.startsWith('/') || path.endsWith('/') || bytes(path) >= 4096) { throw new Error('invalid workspace path') }
	const segments = path.split('/')
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')
		|| bytes(segments[segments.length - 1]) > 255) {
		throw new Error('invalid workspace path')
	}
	return path
}

function normalizeMtimeNs(value) {
	if (typeof value !== 'string' || !/^-?\d{1,64}$/.test(value)) { throw new Error('invalid workspace mtime_ns') }
	return value
}

function normalizeFileStatResult(result, expected) {
	if (!result || result.ok !== true || result.requestId !== expected.requestId
		|| result.generation !== expected.generation || result.profileId !== expected.profileId
		|| result.path !== expected.path) {
		throw new Error('vm worker returned mismatched file-stat metadata')
	}
	if (!Number.isSafeInteger(result.size) || result.size < 0) { throw new Error('invalid workspace file size') }
	return {
		ok: true,
		requestId: result.requestId,
		generation: result.generation,
		profileId: result.profileId,
		path: result.path,
		size: result.size,
		mtime_ns: normalizeMtimeNs(result.mtime_ns),
	}
}

/**
 * SHA-256 over an unambiguous, versioned origin/uid tuple.
 *
 * @param origin
 * @param uid
 * @param root0
 * @param root0.subtle
 */
export async function ownerHash(origin, uid, { subtle = globalThis.crypto?.subtle } = {}) {
	if (typeof uid !== 'string' || uid.length === 0) { throw new Error('a unique nextcloud uid is required') }
	if (!subtle) { throw new Error('webcrypto sha-256 is unavailable') }
	const normalizedOrigin = new URL(origin).origin
	const encoded = encoder.encode(JSON.stringify(['llmchat-vm-owner-v1', normalizedOrigin, uid]))
	const digest = await subtle.digest('SHA-256', encoded)
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function createOwnerContext(origin, uid, options = {}) {
	const hash = await ownerHash(origin, uid, options)
	const macBytes = new Uint8Array(hash.match(/.{2}/g).slice(0, 6).map((byte) => Number.parseInt(byte, 16)))
	macBytes[0] = (macBytes[0] & 0xfc) | 0x02
	return {
		ownerHash: hash,
		diskName: `llmchat-${hash}`,
		diskFormat: 'r4',
		lockName: `llmchat-vm:${hash}`,
		snapshotDbName: `llmchat-vm-${hash}`,
		mac: Array.from(macBytes, (byte) => byte.toString(16).padStart(2, '0')).join(':'),
	}
}

/**
 * Equivalent feature smoke to unkernel checkSupport(), without loading the SDK here.
 *
 * @param root0
 * @param root0.wasm
 * @param root0.timeoutMs
 * @param root0.cpus
 * @param root0.crossOriginIsolated
 * @param root0.sharedArrayBuffer
 * @param root0.worker
 * @param root0.atomics
 */
export async function checkBrowserSupport({
	wasm = globalThis.WebAssembly,
	timeoutMs = 5000,
	cpus = 1,
	crossOriginIsolated = globalThis.crossOriginIsolated,
	sharedArrayBuffer = globalThis.SharedArrayBuffer,
	worker = globalThis.Worker,
	atomics = globalThis.Atomics,
} = {}) {
	const problems = []
	if (cpus === 2) {
		if (crossOriginIsolated !== true || typeof sharedArrayBuffer !== 'function') {
			problems.push('2 CPUs need cross-origin isolation (COOP same-origin and COEP credentialless)')
		}
		if (typeof worker !== 'function' || typeof atomics?.waitAsync !== 'function') {
			problems.push('2 CPUs need Web Workers and Atomics.waitAsync')
		}
	}
	const available = typeof wasm === 'object' && typeof wasm.instantiate === 'function'
	if (!available) { problems.push('WebAssembly is unavailable') }
	const bigint = typeof BigInt === 'function'
	if (!bigint) { problems.push('BigInt is required') }
	let jspi = false
	if (available) {
		if (typeof wasm.Suspending !== 'function' || typeof wasm.promising !== 'function') {
			problems.push('working JSPI is unavailable')
		} else {
			let timer
			try {
				const moduleBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 2, 7, 1, 1, 109, 1, 102, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 103, 0, 1, 10, 6, 1, 4, 0, 16, 0, 11])
				const suspending = new wasm.Suspending(() => new Promise((resolve) => setTimeout(() => resolve(42), 0)))
				const instance = new wasm.Instance(new wasm.Module(moduleBytes), { m: { f: suspending } })
				const promising = wasm.promising(instance.exports.g)
				jspi = await Promise.race([
					promising().then((value) => value === 42),
					new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) }),
				])
			} catch {
				jspi = false
			} finally {
				clearTimeout(timer)
			}
			if (!jspi) { problems.push('JSPI smoke test failed') }
		}
	}
	let memory64 = false
	try {
		memory64 = available && wasm.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0]))
	} catch { /* best effort */ }
	if (!memory64) { problems.push('WebAssembly memory64 is unavailable') }
	return { ok: problems.length === 0, wasm: available, bigint, jspi, memory64, problems }
}

const LIFECYCLE_ACCESS_KINDS = new Set(['vm_restart', 'vm_stop', 'vm_reset', 'vm_snapshot_info', 'vm_disk_info'])

function initialState(settings) {
	return {
		enabled: settings.enabled,
		status: settings.enabled ? 'idle' : 'disabled',
		supported: null,
		support_reason: '',
		ownership: 'unknown',
		generation: 0,
		current_run: null,
		queue_length: 0,
		pty_status: 'closed',
		terminal_open: false,
		terminal_error: null,
		memory_mib: settings.memoryMiB,
		actual_memory_mib: null,
		cpu_count: settings.cpuCount,
		actual_cpu_count: null,
		disk_usage: null,
		snapshot_usage: null,
		network_status: settings.network,
		restart_required: false,
		last_error: null,
		activity: [],
	}
}

function errorFromPayload(payload) {
	const error = new Error(payload?.message ?? 'vm worker request failed')
	error.name = payload?.name ?? 'Error'
	if (payload?.code !== undefined) { error.code = payload.code }
	if (payload?.needsRestart) { error.needsRestart = true }
	return error
}

function publicTerminal(terminal) {
	if (!terminal) { return null }
	return {
		clientSessionId: terminal.clientSessionId,
		ptySessionId: terminal.ptySessionId,
		generation: terminal.generation,
		cols: terminal.cols,
		rows: terminal.rows,
		status: terminal.status,
		droppedBytes: terminal.droppedBytes,
	}
}

function copyMigrationPolicy(value) {
	const policy = value.migrationPolicy ?? value.migration_policy
	if (policy === undefined || policy === null) { return null }
	if (typeof policy !== 'object' || Array.isArray(policy) || typeof policy.type !== 'string') {
		throw new Error('invalid vm manifest migration policy')
	}
	const previousDiskformat = policy.previousDiskformat ?? policy.previous_diskformat
	const previousKwDistro = policy.previousKwDistro ?? policy.previous_kw_distro ?? policy['previous_kw-distro']
	const previousKwImage = policy.previousKwImage ?? policy.previous_kw_image ?? policy['previous_kw-image']
	const previousKernelSha256 = policy.previousKernelSha256 ?? policy.previous_kernel_sha256
	const newDiskformat = policy.newDiskformat ?? policy.new_diskformat
	const newKwDistro = policy.newKwDistro ?? policy.new_kw_distro ?? policy['new_kw-distro']
	const newKwImage = policy.newKwImage ?? policy.new_kw_image ?? policy['new_kw-image']
	const newKernelSha256 = policy.newKernelSha256 ?? policy.new_kernel_sha256
	const kernelChanged = policy.kernelChanged ?? policy.kernel_changed
	const invalidateSnapshots = policy.invalidateSnapshots ?? policy.invalidate_snapshots
	const previous = [
		previousDiskformat,
		previousKwDistro,
		previousKwImage,
		previousKernelSha256,
		newDiskformat,
		newKwDistro,
		newKwImage,
		newKernelSha256,
	]
	if (previous.some((item) => item !== undefined && (typeof item !== 'string' || !item))
		|| typeof kernelChanged !== 'boolean' || typeof invalidateSnapshots !== 'boolean') {
		throw new Error('invalid vm manifest migration history')
	}
	return {
		type: policy.type,
		previousDiskformat,
		previousKwDistro,
		previousKwImage,
		previousKernelSha256,
		newDiskformat,
		newKwDistro,
		newKwImage,
		newKernelSha256,
		kernelChanged,
		invalidateSnapshots,
	}
}

function copyManifest(value) {
	if (!value || value.manifestVersion !== 1) { throw new Error('invalid normalized vm manifest') }
	const initialR4 = value.initialR4 ?? value.initial_r4 ?? false
	if (typeof initialR4 !== 'boolean') { throw new Error('invalid vm manifest initial_r4') }
	const manifest = {
		manifestVersion: 1,
		sdkVersion: value.sdkVersion,
		sdk: { url: value.sdk?.url, bytes: value.sdk?.bytes, sha256: value.sdk?.sha256 },
		kernelVersion: value.kernelVersion,
		baseVersion: value.baseVersion,
		abiVersion: value.abiVersion === undefined || value.abiVersion === null ? '' : String(value.abiVersion),
		kernel: { url: value.kernel?.url, bytes: value.kernel?.bytes, sha256: value.kernel?.sha256 },
		image: {
			url: value.image?.url,
			bytes: value.image?.bytes,
			sha256: value.image?.sha256,
			version: value.image?.version,
			kwDistro: value.image?.kwDistro,
			kwImage: value.image?.kwImage,
		},
		dataDiskTemplate: {
			url: value.dataDiskTemplate?.url,
			bytes: value.dataDiskTemplate?.bytes,
			sha256: value.dataDiskTemplate?.sha256,
		},
		diskFormat: value.diskFormat,
		migration: value.migration,
		initialR4,
		migrationPolicy: copyMigrationPolicy(value),
	}
	for (const name of ['sdkVersion', 'kernelVersion', 'baseVersion', 'abiVersion']) {
		if (typeof manifest[name] !== 'string' || !manifest[name]) { throw new Error(`invalid vm manifest ${name}`) }
	}
	for (const asset of [manifest.sdk, manifest.kernel, manifest.image, manifest.dataDiskTemplate]) {
		if (typeof asset.url !== 'string' || !/^https?:\/\//.test(asset.url)
			|| !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
			throw new Error('invalid vm manifest asset')
		}
	}
	for (const name of ['version', 'kwDistro', 'kwImage']) {
		if (typeof manifest.image[name] !== 'string' || !manifest.image[name]) { throw new Error(`invalid vm manifest image ${name}`) }
	}
	if (!['none', 'kernel-update', 'compatible', 'new-root-overlay', 'new-disk-format'].includes(manifest.migration)) {
		throw new Error('invalid vm manifest migration')
	}
	const policy = manifest.migrationPolicy
	const previousFields = ['previousDiskformat', 'previousKwDistro', 'previousKwImage', 'previousKernelSha256']
	const hasPrevious = previousFields.some((name) => typeof policy?.[name] === 'string')
	const initial = manifest.initialR4 && policy?.type === 'new-root-overlay' && !hasPrevious
		&& policy.kernelChanged === false && policy.invalidateSnapshots === true
	const unchangedUpdate = !manifest.initialR4 && policy?.type === 'none'
		&& policy.previousDiskformat === manifest.diskFormat
		&& policy.previousKwDistro === manifest.image.kwDistro
		&& policy.previousKwImage === manifest.image.kwImage
		&& policy.previousKernelSha256 === manifest.kernel.sha256
		&& policy.kernelChanged === false && policy.invalidateSnapshots === false
	const compatibleUpdate = isCompatibleImageUpdate(manifest)
	if (manifest.migration === 'none' && !initial && !unchangedUpdate) {
		throw new Error('vm manifest migration none requires explicit initial_r4 or previous manifest history')
	}
	if (manifest.migration === 'compatible' && !compatibleUpdate) {
		throw new Error('invalid compatible vm image migration history')
	}
	if (manifest.migration !== 'none' && manifest.initialR4) {
		throw new Error('initial_r4 manifest cannot require a migration')
	}
	return manifest
}

function copyProfile(profile) {
	if (profile === null || profile === undefined) { return null }
	if (typeof profile !== 'object') { throw new TypeError('invalid vm profile') }
	return {
		...profile,
		enabled_tools: Array.isArray(profile.enabled_tools) ? [...profile.enabled_tools] : profile.enabled_tools,
	}
}

let workerBlobUrl = null

/**
 * The page is cross-origin isolated (COEP) for SMP. A worker script fetched
 * from a URL then needs COEP/CORP headers of its own, which the web server
 * does not send for static app files: the worker dies with an empty error.
 * Blob workers inherit the page's policy, so the bundle is fetched once and
 * started from a blob URL. The SDK does the same for its CPU workers.
 */
async function createBlobWorker() {
	if (!workerBlobUrl) {
		workerBlobUrl = (async () => {
			const { default: url } = await import('./vmWorker.js?worker&url')
			const response = await fetch(url, { credentials: 'same-origin' })
			if (!response.ok) { throw new Error(`vm worker http ${response.status}`) }
			const blob = new Blob([await response.text()], { type: 'text/javascript' })
			return URL.createObjectURL(blob)
		})()
		workerBlobUrl.catch(() => { workerBlobUrl = null })
	}
	return new Worker(await workerBlobUrl, { type: 'module', name: 'llmchat-vm' })
}

/**
 * Create an isolated service. All browser/SDK edges are injectable for node.
 * The default export below is inert until configure()/an allowed operation.
 *
 * @param options
 */
export function createVmService(options = {}) {
	const navigatorObject = options.navigator ?? globalThis.navigator
	const cryptoObject = options.crypto ?? globalThis.crypto
	const randomUUID = options.randomUUID ?? (() => cryptoObject.randomUUID())
	const setTimer = options.setTimeout ?? globalThis.setTimeout
	const clearTimer = options.clearTimeout ?? globalThis.clearTimeout
	const now = options.now ?? Date.now
	const supportCheck = options.supportCheck ?? checkBrowserSupport
	const workerFactory = options.workerFactory ?? createBlobWorker

	let settings = normalizeVmSettings(options.settings)
	let manifest = options.manifest ? copyManifest(options.manifest) : null
	let activeProfile = copyProfile(options.profile)
	let owner = null
	let ownerKey = null
	let generation = 0
	let state = initialState(settings)
	let worker = null
	let workerPromise = null
	let capability = null
	let lockPromise = null
	let releaseLock = null
	let lockDone = null
	let bootPromise = null
	let terminalPromise = null
	let supportPromise = null
	let configurationTail = Promise.resolve()
	let activeBootSignature = null
	let bootSequence = 0
	let lastBootTransition = null
	let internalLifecycle = false
	let approvalPending = false
	let idleTimer = null
	const pending = new Map()
	const terminals = new Map()
	const terminalListeners = new Map()
	const listeners = new Set()
	const queue = createVmQueue({
		run: runJob,
		maxPending: options.maxPending ?? 32,
		onChange: ({ queueLength, currentRun }) => publish({
			queue_length: queueLength,
			current_run: currentRun,
			status: currentRun && state.status === 'ready' ? 'running' : (!currentRun && state.status === 'running' ? 'ready' : state.status),
		}),
	})

	function publish(patch) {
		state = { ...state, ...patch }
		const snapshot = { ...state, activity: [...state.activity], current_run: state.current_run ? { ...state.current_run } : null }
		for (const listener of listeners) {
			try { listener(snapshot) } catch { /* best effort */ }
		}
	}

	function logActivity(entry) {
		const activity = [...state.activity, {
			time: now(),
			source: entry.source ?? 'user',
			kind: entry.kind,
			chatId: entry.chatId ?? null,
			status: entry.status,
		}].slice(-100)
		publish({ activity })
	}

	function signature() {
		if (!manifest) { return null }
		return JSON.stringify({
			settings: {
				memoryMiB: settings.memoryMiB,
				cpuCount: settings.cpuCount,
				network: settings.network,
				wispUrl: settings.wispUrl,
			},
			image: vmImageFingerprint(manifest),
		})
	}

	function assertConfiguration() {
		if (!settings.enabled) { throw new VmPermissionError('vm is disabled') }
		if (!owner) { throw new VmPermissionError('vm owner is not configured') }
		if (!manifest) { throw new Error('vm image manifest is not configured') }
		if (manifest.diskFormat !== 'r4') { throw new Error('unsupported vm disk format') }
		if (!['none', 'compatible'].includes(manifest.migration)) {
			throw new Error('vm disk/image migration requires an explicit supported migration')
		}
	}

	function assertBootConfiguration() {
		assertConfiguration()
	}

	async function assertAccess(kind, context = {}, { ownership = false } = {}) {
		if (!settings.enabled) { throw new VmPermissionError('vm is disabled') }
		if (state.supported === false) { throw new VmPermissionError(state.support_reason || 'vm is unsupported') }
		if (state.restart_required && !LIFECYCLE_ACCESS_KINDS.has(kind)) { throw new VmRestartRequiredError() }
		const profile = Object.hasOwn(context, 'profile') ? context.profile : activeProfile
		if (options.authorize) {
			const allowed = await options.authorize({ kind, context, profile })
			if (!allowed) { throw new VmPermissionError() }
		} else {
			if (!profile || !Array.isArray(profile.enabled_tools) || !profile.enabled_tools.includes('linux_vm')) {
				throw new VmPermissionError('profile has no linux_vm permission')
			}
			if ((BRIDGE_KINDS.has(kind) || kind === FILE_STAT_KIND) && !profile.enabled_tools.includes('nc_vm_bridge')) {
				throw new VmPermissionError('profile has no nc_vm_bridge permission')
			}
		}
		if (ownership && (!owner || state.ownership !== 'owner')) { throw new VmOwnershipError() }
	}

	async function checkSupport() {
		if (supportPromise) { return supportPromise }
		supportPromise = Promise.resolve(supportCheck({ cpus: settings.cpuCount })).then((report) => {
			publish({
				supported: report.ok,
				support_reason: report.problems?.join('; ') ?? '',
				status: report.ok ? (settings.enabled ? state.status : 'disabled') : 'unsupported',
			})
			return report
		}).catch((error) => {
			supportPromise = null
			throw error
		})
		return supportPromise
	}

	async function acquireOwnership() {
		if (state.ownership === 'owner') { return }
		if (lockPromise) { return lockPromise }
		assertConfiguration()
		if (!navigatorObject?.locks?.request) { throw new VmOwnershipError('navigator.locks is unavailable') }
		const expectedOwner = owner
		lockPromise = (async () => {
			let acquire
			let release
			let settled = false
			const acquired = new Promise((resolve) => { acquire = resolve })
			const released = new Promise((resolve) => { release = resolve })
			const finish = (value) => {
				if (settled) { return }
				settled = true
				acquire(value)
			}
			const done = navigatorObject.locks.request(expectedOwner.lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
				finish({ ok: Boolean(lock) })
				if (!lock) { return false }
				await released
				return true
			})
			done.catch((error) => finish({ error }))
			const result = await acquired
			if (result.error) { throw result.error }
			if (!result.ok) {
				await done
				publish({ ownership: 'blocked', status: 'blocked', last_error: 'another tab owns this user\'s vm' })
				throw new VmOwnershipError()
			}
			if (owner !== expectedOwner) {
				release()
				await done
				throw new VmOwnershipError('vm owner changed while acquiring the tab lock')
			}
			releaseLock = release
			lockDone = done
			publish({ ownership: 'owner', status: state.status === 'blocked' ? 'idle' : state.status, last_error: null })
		})().finally(() => { lockPromise = null })
		return lockPromise
	}

	async function releaseOwnership() {
		const release = releaseLock
		const done = lockDone
		releaseLock = null
		lockDone = null
		if (release) { release() }
		if (done) { await done }
		publish({ ownership: 'released' })
	}

	function settleRequest(entry, error, value) {
		if (!pending.has(entry.requestId)) { return }
		pending.delete(entry.requestId)
		clearTimer(entry.timer)
		entry.signal?.removeEventListener('abort', entry.onAbort)
		if (error) { entry.reject(error) } else { entry.resolve(value) }
	}

	function cancelMessage(entry, reason) {
		if (!worker || entry.generation !== generation) { return }
		try {
			worker.postMessage({
				type: 'cancel',
				requestId: entry.requestId,
				generation: entry.generation,
				sessionId: entry.sessionId,
				payload: { reason: String(reason ?? 'aborted') },
				ownerHash: owner?.ownerHash,
				capability,
			})
		} catch { /* best effort */ }
	}

	function failRequest(entry, error, waitForWorker = false) {
		if (!entry.failure) { entry.failure = error }
		cancelMessage(entry, entry.failure)
		if (!waitForWorker) {
			settleRequest(entry, entry.failure)
			return
		}
		// File helpers need their TERM/HUP cleanup before the next queue slot.
		// Normal responses win. At the deadline the whole worker is invalidated:
		// releasing only this promise could let the next job share a busy guest.
		clearTimer(entry.timer)
		entry.timer = setTimer(() => fileRpcCleanupDeadline(entry), VM_RPC_CANCEL_TIMEOUT_MS)
	}

	function failLifecycleRequest(entry, error) {
		if (pending.get(entry.requestId) !== entry || entry.generation !== generation) { return }
		const source = worker
		worker = null
		capability = null
		try { source?.terminate() } catch { /* the generation is invalid either way */ }
		generation++
		activeBootSignature = null
		clearTerminals()
		queue.clearPending('vm lifecycle failure invalidated queued jobs')
		publish({
			generation,
			status: 'error',
			restart_required: true,
			last_error: error.message,
			pty_status: 'ended',
		})
		for (const pendingEntry of [...pending.values()]) {
			settleRequest(pendingEntry, pendingEntry === entry ? error : vmStaleError('vm worker terminated'))
		}
	}

	function sendRpc(type, payload, {
		signal,
		timeoutMs = 30_000,
		sessionId = null,
		onChunk = null,
		transfer = [],
		generation: requestGeneration = generation,
	} = {}) {
		if (!worker || !owner) { return Promise.reject(new Error('vm worker is not available')) }
		if (requestGeneration !== generation) { return Promise.reject(vmStaleError('stale vm generation')) }
		if (signal?.aborted) { return Promise.reject(vmAbortError(signal.reason)) }
		const requestId = randomUUID()
		return new Promise((resolve, reject) => {
			const entry = {
				requestId,
				type,
				generation: requestGeneration,
				sessionId,
				resolve,
				reject,
				signal,
				onChunk,
				lastSeq: 0,
				timer: null,
				onAbort: null,
				failure: null,
			}
			entry.onAbort = () => {
				const error = vmAbortError(signal.reason)
				if (LIFECYCLE_RPC_TYPES.has(type)) {
					failLifecycleRequest(entry, error)
					return
				}
				// The worker reports whether the process tree actually ended. Never
				// force a fresh boot merely because the user pressed stop.
				failRequest(entry, error, FILE_RPC_TYPES.has(type) || type === 'exec')
			}
			entry.timer = setTimer(() => {
				const error = new Error(`vm ${type} timed out`)
				error.name = 'TimeoutError'
				if (LIFECYCLE_RPC_TYPES.has(type)) {
					failLifecycleRequest(entry, error)
					return
				}
				failRequest(entry, error, FILE_RPC_TYPES.has(type) || type === 'exec')
			}, timeoutMs)
			pending.set(requestId, entry)
			signal?.addEventListener('abort', entry.onAbort, { once: true })
			try {
				worker.postMessage({
					type,
					requestId,
					generation: requestGeneration,
					sessionId,
					payload,
					ownerHash: owner.ownerHash,
					capability,
				}, transfer)
			} catch (error) {
				settleRequest(entry, error)
			}
		})
	}

	function terminalAllowed(profile = activeProfile) {
		return Boolean(settings.enabled && !state.restart_required && state.supported === true && state.ownership === 'owner'
			&& profile && Array.isArray(profile.enabled_tools) && profile.enabled_tools.includes('linux_vm'))
	}

	function flushTerminal(terminal, chunk, replay = false) {
		if (terminal.flushTimer !== null || terminal.generation !== generation || !terminal.buffer || !terminalAllowed()) { return }
		const listeners = terminalListeners.get(terminal.clientSessionId)
		if (!listeners?.size) { return }
		const deliver = terminal.buffer.slice(0, VM_TERMINAL_FLUSH_CHARS)
		terminal.buffer = terminal.buffer.slice(deliver.length)
		for (const listener of listeners) {
			try { listener({ type: 'chunk', ...chunk, text: deliver, replay }) } catch { /* best effort */ }
		}
		if (terminal.buffer && terminalListeners.get(terminal.clientSessionId)?.size) {
			terminal.flushTimer = setTimer(() => {
				terminal.flushTimer = null
				flushTerminal(terminal, chunk)
			}, 0)
		}
	}

	function terminalChunk(message) {
		const terminal = terminals.get(message.sessionId)
		if (!terminal || terminal.generation !== message.generation) { return }
		if (!terminalAllowed()) {
			// Do not replay sensitive output after a profile/master-switch revocation.
			terminal.buffer = ''
			if (Number.isInteger(message.payload?.seq)) { terminal.lastSeq = message.payload.seq }
			return
		}
		const chunk = message.payload ?? {}
		if (!Number.isInteger(chunk.seq) || chunk.seq <= terminal.lastSeq) { return }
		terminal.lastSeq = chunk.seq
		const text = typeof chunk.text === 'string' ? chunk.text : ''
		const buffered = (terminal.buffer ?? '') + text
		const excess = Math.max(0, buffered.length - VM_TERMINAL_BUFFER_CHARS)
		if (excess > 0) { terminal.droppedBytes += bytes(buffered.slice(0, excess)) }
		terminal.buffer = buffered.slice(-VM_TERMINAL_BUFFER_CHARS)
		flushTerminal(terminal, chunk)
		noteActivity()
	}

	function handleMessage(source, message) {
		if (source !== worker || !message || message.generation !== generation || !owner
			|| (message.ownerHash && message.ownerHash !== owner.ownerHash)) { return }
		if (message.type === 'chunk' && message.sessionId) {
			terminalChunk(message)
			return
		}
		const entry = pending.get(message.requestId)
		if (message.type === 'chunk') {
			if (!entry || entry.failure || entry.generation !== message.generation || entry.sessionId !== message.sessionId) { return }
			const chunk = message.payload ?? {}
			if (!Number.isInteger(chunk.seq) || chunk.seq <= entry.lastSeq) { return }
			entry.lastSeq = chunk.seq
			entry.onChunk?.(chunk)
			return
		}
		if (message.type === 'diskError') {
			publish({ last_error: message.payload?.message ?? 'vm disk error' })
			return
		}
		if (message.type === 'terminalEnd' && message.sessionId) {
			const terminal = terminals.get(message.sessionId)
			if (terminal && terminal.generation === message.generation && !internalLifecycle
				&& !['suspended', 'suspending'].includes(state.status) && terminal.status !== 'suspended') {
				terminal.status = 'ended'
				publish({ pty_status: 'ended', terminal_error: message.payload?.message ?? null })
			}
			return
		}
		if (message.type === 'exit') {
			const expectedExit = message.payload?.kind === 'stopped'
				&& ['stopped', 'suspended', 'disabled'].includes(state.status)
			if (!expectedExit) {
				workerFailed(source, new Error(message.payload?.reason ?? message.payload?.message ?? 'vm kernel exited'))
			}
			return
		}
		if (!entry || entry.generation !== message.generation || entry.sessionId !== message.sessionId) { return }
		if (message.type === 'result') {
			if (entry.failure && message.payload?.needsRestart) { entry.failure.needsRestart = true }
			settleRequest(entry, entry.failure, message.payload)
		}
		if (message.type === 'error') {
			if (entry.failure && message.payload?.needsRestart) { entry.failure.needsRestart = true }
			const failure = entry.failure ?? errorFromPayload(message.payload)
			if (LIFECYCLE_RPC_TYPES.has(entry.type) && !message.payload?.recoverable) {
				failLifecycleRequest(entry, failure)
			} else {
				settleRequest(entry, failure)
			}
		}
	}

	function workerFailed(source, error) {
		if (source !== worker) { return }
		const failure = error instanceof Error ? error : new Error(error?.message ?? 'vm worker failed')
		worker = null
		capability = null
		try { source.terminate() } catch { /* best effort */ }
		generation++
		activeBootSignature = null
		clearTerminals()
		queue.clearPending('vm worker failure invalidated queued jobs')
		publish({
			generation,
			status: 'error',
			restart_required: true,
			last_error: failure.message,
			pty_status: 'ended',
		})
		for (const entry of [...pending.values()]) { settleRequest(entry, failure) }
	}

	async function ensureWorker() {
		if (worker) { return worker }
		if (workerPromise) { return workerPromise }
		assertConfiguration()
		workerPromise = (async () => {
			const source = await workerFactory()
			const expectedOwner = owner
			worker = source
			capability = randomUUID()
			source.onmessage = (event) => handleMessage(source, event.data)
			source.onerror = (event) => workerFailed(source, event.error ?? new Error(event.message ?? 'vm worker failed'))
			try {
				await sendRpc('hello', {
					sdk: manifest.sdk,
					diskName: expectedOwner.diskName,
					diskFormat: expectedOwner.diskFormat,
					snapshotDbName: expectedOwner.snapshotDbName,
					mac: expectedOwner.mac,
				}, { timeoutMs: 10_000 })
				return source
			} catch (error) {
				source.terminate()
				if (worker === source) { worker = null }
				capability = null
				throw error
			}
		})().finally(() => { workerPromise = null })
		return workerPromise
	}

	async function rpc(type, payload, rpcOptions = {}) {
		await ensureWorker()
		return sendRpc(type, payload, rpcOptions)
	}

	function clearIdle() {
		if (idleTimer !== null) { clearTimer(idleTimer) }
		idleTimer = null
	}

	function noteActivity() {
		clearIdle()
		if (!settings.enabled || settings.idleMinutes === 0 || internalLifecycle || approvalPending || state.restart_required
			|| !['ready', 'running'].includes(state.status)) { return }
		idleTimer = setTimer(() => {
			idleTimer = null
			if (state.status === 'running' || queue.busy || internalLifecycle || approvalPending) { return }
			const operation = settings.memoryMiB > VM_MAX_SNAPSHOT_MEMORY_MIB ? stopInternal(true) : suspendInternal(true)
			operation.catch((error) => publish({ last_error: error.message }))
		}, settings.idleMinutes * 60_000)
	}

	function notifyTerminalReset(restored) {
		for (const [sessionId, sessionListeners] of terminalListeners) {
			for (const listener of sessionListeners) {
				try { listener({ type: 'reset', restored, sessionId }) } catch { /* best effort */ }
			}
		}
	}

	function clearTerminalTimers() {
		for (const terminal of terminals.values()) {
			if (terminal.flushTimer !== null) { clearTimer(terminal.flushTimer) }
			terminal.flushTimer = null
		}
	}

	function clearTerminals() {
		notifyTerminalReset(false)
		clearTerminalTimers()
		terminals.clear()
		terminalListeners.clear()
	}

	function applyBootResult(result, requestedSignature) {
		activeBootSignature = requestedSignature
		if (result.restored) {
			notifyTerminalReset(true)
			clearTerminalTimers()
			terminals.clear()
			const attached = new Set((result.terminals ?? []).map((item) => item.clientSessionId))
			for (const sessionId of terminalListeners.keys()) {
				if (!attached.has(sessionId)) { terminalListeners.delete(sessionId) }
			}
			for (const item of result.terminals ?? []) {
				terminals.set(item.clientSessionId, { ...item, generation, status: 'ready', lastSeq: 0, droppedBytes: 0, buffer: '', flushTimer: null })
			}
		} else {
			clearTerminals()
		}
		publish({
			status: 'ready',
			actual_memory_mib: result.actualMemoryMiB,
			actual_cpu_count: result.actualCpuCount,
			memory_mib: settings.memoryMiB,
			cpu_count: settings.cpuCount,
			disk_usage: result.diskUsage ?? state.disk_usage,
			snapshot_usage: result.snapshotUsage ?? 0,
			network_status: settings.network,
			restart_required: requestedSignature !== signature(),
			last_error: result.warning ?? null,
			pty_status: terminals.size ? 'ready' : 'closed',
			terminal_error: null,
			generation,
		})
		noteActivity()
		return result
	}

	async function bootLocked({ restoreIfPresent = true, invalidateSnapshot = false, prepareGeneration = true } = {}) {
		assertBootConfiguration()
		const requestedSignature = signature()
		if (prepareGeneration) {
			generation++
			publish({ generation, status: 'booting' })
		} else {
			publish({ status: 'booting' })
		}
		try {
			const result = await rpc('boot', {
				owner: {
					diskName: owner.diskName,
					diskFormat: owner.diskFormat,
					snapshotDbName: owner.snapshotDbName,
					mac: owner.mac,
				},
				settings: {
					memoryMiB: settings.memoryMiB,
					cpuCount: settings.cpuCount,
					network: settings.network,
					wispUrl: settings.wispUrl,
				},
				manifest,
				restoreIfPresent: restoreIfPresent && manifest.migration !== 'compatible',
				invalidateSnapshot: invalidateSnapshot || manifest.migration === 'compatible',
			}, { timeoutMs: VM_BOOT_TIMEOUT_MS })
			return applyBootResult(result, requestedSignature)
		} catch (error) {
			activeBootSignature = null
			publish({ status: 'error', last_error: error.message, pty_status: 'ended' })
			throw error
		}
	}

	async function restoreLocked() {
		assertBootConfiguration()
		if (manifest.migration === 'compatible') {
			throw new VmRestartRequiredError('the updated vm image requires a fresh boot; old ram snapshots are not restored')
		}
		const requestedSignature = signature()
		generation++
		publish({ generation, status: 'booting' })
		try {
			const result = await rpc('restore', {
				owner: {
					diskName: owner.diskName,
					diskFormat: owner.diskFormat,
					snapshotDbName: owner.snapshotDbName,
					mac: owner.mac,
				},
				settings: {
					memoryMiB: settings.memoryMiB,
					cpuCount: settings.cpuCount,
					network: settings.network,
					wispUrl: settings.wispUrl,
				},
				manifest,
				terminals: [...terminals.values()].map(publicTerminal),
			}, { timeoutMs: VM_BOOT_TIMEOUT_MS })
			return applyBootResult(result, requestedSignature)
		} catch (error) {
			activeBootSignature = null
			publish({ status: 'error', last_error: error.message, pty_status: 'ended' })
			throw error
		}
	}

	async function ensureOwnership(context = {}) {
		assertBootConfiguration()
		await assertAccess('vm_ownership', context)
		const report = await checkSupport()
		if (!report.ok) { throw new VmPermissionError(report.problems.join('; ')) }
		await acquireOwnership()
		return getState()
	}

	async function ensureBooted(context = {}) {
		assertBootConfiguration()
		await assertAccess('vm_boot', context)
		const report = await checkSupport()
		if (!report.ok) { throw new VmPermissionError(report.problems.join('; ')) }
		if (bootPromise) { return bootPromise }
		const currentSignature = signature()
		if (state.restart_required || (activeBootSignature && activeBootSignature !== currentSignature)) {
			throw new VmRestartRequiredError()
		}
		if (activeBootSignature && ['ready', 'running'].includes(state.status)) { return getState() }
		bootPromise = (async () => {
			internalLifecycle = true
			try {
				return await queue.exclusive(async () => {
					await acquireOwnership()
					// restart() has its own lifecycle slot and does not share
					// bootPromise. Re-check after the queue wait so a completed
					// restart is reused instead of booting a second kernel.
					const latestSignature = signature()
					if (state.restart_required || (activeBootSignature && activeBootSignature !== latestSignature)) {
						throw new VmRestartRequiredError()
					}
					if (activeBootSignature && ['ready', 'running'].includes(state.status)) { return getState() }
					const kind = state.status === 'suspended' && manifest.migration !== 'compatible' ? 'restore' : 'boot'
					lastBootTransition = {
						sequence: ++bootSequence,
						fromGeneration: generation,
						fromStatus: state.status,
						kind,
					}
					return kind === 'restore'
						? restoreLocked()
						: bootLocked({ restoreIfPresent: true })
				})
			} finally {
				internalLifecycle = false
				noteActivity()
			}
		})()
		try {
			return await bootPromise
		} finally {
			bootPromise = null
		}
	}

	async function stopLocked({ sync = true } = {}) {
		if (!worker) { return }
		await sendRpc('stop', { sync }, { timeoutMs: VM_BOOT_TIMEOUT_MS })
		activeBootSignature = null
		for (const terminal of terminals.values()) { terminal.status = 'ended' }
	}

	function terminateWorker() {
		const source = worker
		worker = null
		capability = null
		if (source) { source.terminate() }
		for (const entry of [...pending.values()]) { settleRequest(entry, vmStaleError('vm worker terminated')) }
	}

	function fileRpcCleanupDeadline(entry) {
		if (pending.get(entry.requestId) !== entry || entry.generation !== generation) { return }
		const failure = entry.failure ?? new Error('vm file rpc cleanup timed out')
		const source = worker
		worker = null
		capability = null
		try { source?.terminate() } catch { /* the generation is invalid either way */ }
		generation++
		activeBootSignature = null
		clearTerminals()
		publish({
			generation,
			status: 'error',
			pty_status: 'ended',
			restart_required: true,
			last_error: `${failure.message}; vm worker terminated`,
		})
		queue.clearPending('file rpc cleanup deadline invalidated queued jobs')
		// Rejections run as microtasks, after termination and queue invalidation.
		for (const pendingEntry of [...pending.values()]) {
			settleRequest(pendingEntry, pendingEntry === entry
				? failure
				: vmStaleError('file rpc cleanup deadline terminated the vm worker'))
		}
	}

	async function stopInternal(internal = false, { release = false, sync = true } = {}) {
		if (!internal) { await assertAccess('vm_stop', {}, { ownership: false }) }
		clearIdle()
		return queue.exclusive(async () => {
			internalLifecycle = true
			try {
				generation++
				publish({ generation, status: settings.enabled ? 'stopped' : 'disabling' })
				clearTerminals()
				await stopLocked({ sync })
				if (release) {
					terminateWorker()
					await releaseOwnership()
				}
				publish({
					status: settings.enabled ? 'stopped' : 'disabled',
					pty_status: 'closed',
					actual_memory_mib: null,
					actual_cpu_count: null,
					current_run: null,
				})
			} catch (error) {
				publish({ status: 'error', pty_status: 'ended', restart_required: true, last_error: error.message })
				throw error
			} finally {
				internalLifecycle = false
			}
		})
	}

	async function restart() {
		assertBootConfiguration()
		await assertAccess('vm_restart')
		const report = await checkSupport()
		if (!report.ok) { throw new VmPermissionError(report.problems.join('; ')) }
		await acquireOwnership()
		clearIdle()
		return queue.exclusive(async () => {
			internalLifecycle = true
			try {
				generation++
				publish({ generation, status: 'restarting' })
				clearTerminals()
				await stopLocked({ sync: true })
				// A stopped worker may still hold the old manifest.sdk. Always replace
				// it on explicit restart so boot is preceded by hello with the new sdk.
				// The tab lock deliberately remains held across worker replacement.
				activeBootSignature = null
				terminateWorker()
				return await bootLocked({
					restoreIfPresent: false,
					invalidateSnapshot: true,
					prepareGeneration: false,
				})
			} catch (error) {
				publish({
					status: activeBootSignature ? 'ready' : 'error',
					pty_status: 'ended',
					restart_required: true,
					last_error: error.message,
				})
				throw error
			} finally {
				internalLifecycle = false
				noteActivity()
			}
		})
	}

	async function suspendInternal(internal = false) {
		if (settings.memoryMiB > VM_MAX_SNAPSHOT_MEMORY_MIB) { throw new Error('ram snapshots are disabled above 1024 mib; use stop instead') }
		if (!internal) {
			await assertAccess('vm_suspend')
			await ensureBooted()
		}
		if (state.status === 'suspended') { return getState() }
		clearIdle()
		return queue.exclusive(async () => {
			internalLifecycle = true
			publish({ status: 'suspending' })
			try {
				const result = await rpc('snapshot', {
					commitTimeoutMs: 30_000,
					terminals: [...terminals.values()].map(publicTerminal),
				}, { timeoutMs: VM_SNAPSHOT_TIMEOUT_MS })
				for (const terminal of terminals.values()) { terminal.status = 'suspended' }
				publish({
					status: 'suspended',
					pty_status: terminals.size ? 'suspended' : 'closed',
					snapshot_usage: result.usage,
					actual_memory_mib: null,
					actual_cpu_count: null,
					last_error: null,
				})
				return result
			} catch (error) {
				// A kernel exit during snapshot invalidates the worker. Never paint
				// that failed lifecycle back as a ready, reusable kernel.
				publish({
					status: state.restart_required ? 'error' : (queue.current ? 'running' : 'ready'),
					last_error: error.message,
				})
				noteActivity()
				throw error
			} finally {
				internalLifecycle = false
				noteActivity()
			}
		}, { abortCurrent: false })
	}

	async function resetDataDisk() {
		assertConfiguration()
		// Deny before queue.exclusive() invalidates unrelated work; recheck after
		// the wait because the active profile may change meanwhile.
		await assertAccess('vm_reset')
		clearIdle()
		return queue.exclusive(async () => {
			// Acquire after the lifecycle wait: a previous reset may have released
			// the tab lock while this intent was queued.
			await assertAccess('vm_reset')
			await acquireOwnership()
			internalLifecycle = true
			try {
				generation++
				publish({ generation, status: 'restarting' })
				clearTerminals()
				await rpc('reset', {}, { timeoutMs: VM_BOOT_TIMEOUT_MS })
				terminateWorker()
				await releaseOwnership()
				activeBootSignature = null
				publish({
					status: 'stopped',
					pty_status: 'closed',
					actual_memory_mib: null,
					actual_cpu_count: null,
					disk_usage: 0,
					snapshot_usage: 0,
					restart_required: false,
				})
			} catch (error) {
				publish({ status: 'error', pty_status: 'ended', restart_required: true, last_error: error.message })
				throw error
			} finally {
				internalLifecycle = false
			}
		})
	}

	async function cleanupUncertainJob() {
		// The queue slot is still held: no subsequent job can enter the VM while
		// a possibly orphaned process tree is removed by a fresh boot.
		internalLifecycle = true
		queue.clearPending('process-tree cleanup invalidated queued jobs')
		try {
			generation++
			publish({ generation, status: 'restarting' })
			clearTerminals()
			await stopLocked({ sync: true })
			await bootLocked({ restoreIfPresent: false, invalidateSnapshot: true, prepareGeneration: false })
			return true
		} catch (error) {
			publish({ status: 'error', pty_status: 'ended', restart_required: true, last_error: `process-tree cleanup failed: ${error.message}` })
			return false
		} finally {
			internalLifecycle = false
		}
	}

	function approvalFor(job, context) {
		const topGeneration = job.approvedGeneration
		const contextGeneration = context.approvedGeneration
		if (topGeneration !== undefined && contextGeneration !== undefined && topGeneration !== contextGeneration) {
			throw vmStaleError('conflicting approved vm generations')
		}
		const approvedGeneration = topGeneration ?? contextGeneration
		const topAllow = job.allowInitialBoot
		const contextAllow = context.allowInitialBoot
		if (topAllow !== undefined && contextAllow !== undefined && topAllow !== contextAllow) {
			throw new Error('conflicting allowInitialBoot values')
		}
		const allowInitialBoot = topAllow ?? contextAllow ?? false
		if (typeof allowInitialBoot !== 'boolean') { throw new Error('allowInitialBoot must be a boolean') }
		if (approvedGeneration === undefined) {
			if (allowInitialBoot) { throw new Error('allowInitialBoot needs approvedGeneration') }
			return null
		}
		if (!Number.isSafeInteger(approvedGeneration) || approvedGeneration < 0) {
			throw new Error('invalid approved vm generation')
		}
		return { approvedGeneration, allowInitialBoot }
	}

	async function runJob(job, signal) {
		// The queue generation is the generation assigned after any permitted lazy
		// boot. approvedGeneration is rebound to that value at enqueue time; both
		// checks together discard every job queued across a later lifecycle change.
		if (job.generation !== generation || job.approvedGeneration !== generation) {
			throw vmStaleError('stale vm job generation')
		}
		await assertAccess(job.kind, job.context, { ownership: true })
		if (job.generation !== generation || job.approvedGeneration !== generation) {
			throw vmStaleError('stale vm job generation')
		}
		noteActivity()
		logActivity({ ...job, status: 'running' })
		const rpcPromises = new Set()
		const allowedRpcTypes = JOB_RPC_TYPES[job.kind]
		const trackedRpc = (type, payload, rpcOptions = {}) => {
			if (!allowedRpcTypes.includes(type)) {
				return Promise.reject(new VmPermissionError(`vm ${job.kind} jobs may only use ${allowedRpcTypes.join(' or ')} rpc`))
			}
			const promise = sendRpc(type, payload, {
				...rpcOptions,
				signal,
				generation: job.generation,
			})
			rpcPromises.add(promise)
			promise.then(() => rpcPromises.delete(promise), () => rpcPromises.delete(promise))
			return promise
		}
		try {
			let result
			if (typeof job.run === 'function') {
				result = await job.run({
					request: job.request,
					context: job.context,
					signal,
					generation: job.generation,
					requestId: job.requestId,
					rpc: trackedRpc,
				})
			} else if (FINITE_KINDS.has(job.kind)) {
				result = await sendRpc('exec', job.request, {
					signal,
					generation: job.generation,
					timeoutMs: job.request.timeoutMs + 35_000,
					onChunk: job.context?.onChunk,
				})
			} else {
				throw new Error(`vm ${job.kind} job needs an explicit runner`)
			}
			logActivity({ ...job, status: result?.timed_out ? 'timeout' : 'done' })
			if (result?.needsRestart) { await cleanupUncertainJob() }
			if (result && typeof result === 'object') {
				const publicResult = { ...result }
				delete publicResult.needsRestart
				return publicResult
			}
			return result
		} catch (error) {
			logActivity({ ...job, status: error.name === 'AbortError' ? 'aborted' : 'error' })
			if (error.needsRestart && !queue.lifecycle && job.generation === generation) { await cleanupUncertainJob() }
			throw error
		} finally {
			if (FILE_JOB_KINDS.has(job.kind) && rpcPromises.size > 0) {
				await Promise.allSettled([...rpcPromises])
			}
			noteActivity()
		}
	}

	async function enqueueFinite(job) {
		const kind = job?.kind
		if (!Object.hasOwn(JOB_RPC_TYPES, kind)) { throw new Error(`unsupported vm job kind: ${kind}`) }
		if (internalLifecycle || queue.lifecycle) { throw vmStaleError('vm lifecycle operation in progress') }
		const supplied = job.context ?? {}
		const context = {
			...supplied,
			profile: copyProfile(Object.hasOwn(supplied, 'profile') ? supplied.profile : activeProfile),
		}
		await assertAccess(kind, context)
		const approval = approvalFor(job, context)
		// A job arriving after its approved generation is already late. The sole
		// exception is completed below: this enqueue may perform one fresh boot.
		if (approval && approval.approvedGeneration !== generation) {
			throw vmStaleError('vm generation changed after approval')
		}
		const sequenceBeforeBoot = bootSequence
		const bootResult = await ensureBooted(context)
		if (approval && approval.approvedGeneration !== generation) {
			const transition = lastBootTransition
			const permittedInitialBoot = approval.allowInitialBoot
				&& generation === approval.approvedGeneration + 1
				&& transition?.sequence === sequenceBeforeBoot + 1
				&& transition.fromGeneration === approval.approvedGeneration
				&& ['idle', 'stopped'].includes(transition.fromStatus)
				&& transition.kind === 'boot'
				&& bootResult?.restored !== true
			if (!permittedInitialBoot) { throw vmStaleError('vm generation changed after approval') }
		}
		const boundGeneration = generation
		await assertAccess(kind, context, { ownership: true })
		if (generation !== boundGeneration) { throw vmStaleError('vm generation changed before queueing') }
		return queue.add({
			source: job.source ?? context.source ?? 'user',
			kind,
			chatId: job.chatId ?? context.chatId ?? null,
			operationId: job.operationId ?? context.operationId ?? null,
			profileId: job.profileId ?? context.profileId ?? context.profile?.id ?? null,
			generation: boundGeneration,
			approvedGeneration: boundGeneration,
			allowInitialBoot: approval?.allowInitialBoot ?? false,
			requestId: job.requestId ?? randomUUID(),
			signal: job.signal ?? context.signal,
			request: job.request,
			context,
			run: job.run,
		})
	}

	async function execute(kind, request, context = {}) {
		const normalized = normalizeExecRequest(kind, request)
		const result = await enqueueFinite({
			source: context.source ?? 'model',
			kind,
			request: normalized,
			context,
			chatId: context.chatId,
			operationId: context.operationId,
			profileId: context.profileId,
			requestId: context.requestId,
			signal: context.signal,
		})
		return result
	}

	async function statFile(request = {}, context = {}) {
		if (!request || typeof request !== 'object' || Array.isArray(request)
			|| Object.keys(request).some((key) => !['path', 'requestId', 'profileId'].includes(key))) {
			throw new Error('invalid vm file-stat request')
		}
		const path = normalizeWorkspacePath(request.path)
		const requestId = smallString(request.requestId ?? context.requestId ?? randomUUID(), 'file-stat requestId')
		if (requestId.length > 256) { throw new Error('invalid vm file-stat requestId') }
		const statContext = {
			...context,
			profile: copyProfile(Object.hasOwn(context, 'profile') ? context.profile : activeProfile),
		}
		const profileId = normalizeProfileId(Object.hasOwn(request, 'profileId')
			? request.profileId
			: statContext.profileId ?? statContext.profile?.id)
		return enqueueFinite({
			kind: FILE_STAT_KIND,
			request: { path },
			context: statContext,
			profileId,
			requestId,
			signal: statContext.signal,
			approvedGeneration: statContext.approvedGeneration,
			allowInitialBoot: statContext.allowInitialBoot,
			run: async ({ request: statRequest, generation, requestId: jobRequestId, rpc }) => {
				const result = await rpc('fileStat', {
					requestId: jobRequestId,
					generation,
					profileId,
					path: statRequest.path,
				}, { timeoutMs: VM_DEFAULT_TIMEOUT_MS })
				return normalizeFileStatResult(result, {
					requestId: jobRequestId,
					generation,
					profileId,
					path: statRequest.path,
				})
			},
		})
	}

	async function openTerminal({ profile = activeProfile, cols = 80, rows = 24 } = {}) {
		if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 1000 || rows > 1000) {
			throw new Error('invalid terminal size')
		}
		const accessProfile = copyProfile(profile)
		await assertAccess('vm_terminal', { profile: accessProfile })
		await ensureBooted({ profile: accessProfile })
		await assertAccess('vm_terminal', { profile: accessProfile }, { ownership: true })
		const existing = [...terminals.values()].find((terminal) => terminal.generation === generation && terminal.status === 'ready')
		if (existing) { return publicTerminal(existing) }
		if (terminalPromise) { return terminalPromise }
		for (const [sessionId, terminal] of terminals) {
			if (terminal.status === 'ended') {
				terminals.delete(sessionId)
				terminalListeners.delete(sessionId)
			}
		}
		terminalPromise = (async () => {
			const clientSessionId = randomUUID()
			const terminal = {
				clientSessionId,
				ptySessionId: null,
				profile: copyProfile(accessProfile),
				generation,
				cols,
				rows,
				status: 'opening',
				lastSeq: 0,
				droppedBytes: 0,
				buffer: '',
				flushTimer: null,
			}
			terminals.set(clientSessionId, terminal)
			try {
				const result = await rpc('ptyOpen', { cols, rows }, {
					sessionId: clientSessionId,
					timeoutMs: 35_000,
				})
				terminal.ptySessionId = result.ptySessionId
				terminal.status = 'ready'
				publish({ pty_status: 'ready', terminal_error: null })
				noteActivity()
				return publicTerminal(terminal)
			} catch (error) {
				terminals.delete(clientSessionId)
				publish({ pty_status: 'error', terminal_error: error.message })
				throw error
			}
		})()
		try {
			return await terminalPromise
		} finally {
			terminalPromise = null
		}
	}

	function terminalFor(sessionId) {
		const terminal = terminals.get(sessionId)
		if (!terminal || terminal.generation !== generation || terminal.status !== 'ready') { throw new Error('terminal session is not active') }
		return terminal
	}

	async function writeTerminal(sessionId, data, { profile = activeProfile } = {}) {
		await assertAccess('vm_terminal', { profile }, { ownership: true })
		const terminal = terminalFor(sessionId)
		if (typeof data !== 'string' || bytes(data) > VM_MAX_TERMINAL_WRITE_BYTES) { throw new Error('invalid terminal input') }
		await rpc('ptyWrite', { data }, { sessionId, timeoutMs: 10_000 })
		noteActivity()
		return publicTerminal(terminal)
	}

	async function resizeTerminal(sessionId, cols, rows, { profile = activeProfile } = {}) {
		await assertAccess('vm_terminal', { profile }, { ownership: true })
		const terminal = terminalFor(sessionId)
		if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 1000 || rows > 1000) {
			throw new Error('invalid terminal size')
		}
		await rpc('ptyResize', { cols, rows }, { sessionId, timeoutMs: 10_000 })
		terminal.cols = cols
		terminal.rows = rows
		noteActivity()
		return publicTerminal(terminal)
	}

	async function closeTerminal(sessionId, { profile = activeProfile } = {}) {
		await assertAccess('vm_terminal', { profile }, { ownership: true })
		const terminal = terminals.get(sessionId)
		if (!terminal) { return }
		if (terminal.status === 'opening' && terminalPromise) {
			await terminalPromise.catch(() => {})
			return closeTerminal(sessionId, { profile })
		}
		try {
			if (terminal.status === 'ready') { await rpc('ptyClose', {}, { sessionId, timeoutMs: 10_000 }) }
		} finally {
			if (terminal.flushTimer !== null) { clearTimer(terminal.flushTimer) }
			terminals.delete(sessionId)
			terminalListeners.delete(sessionId)
			publish({ pty_status: terminals.size ? 'ready' : 'closed' })
		}
	}

	async function snapshotInfo() {
		assertConfiguration()
		await assertAccess('vm_snapshot_info')
		await acquireOwnership()
		const result = await rpc('snapshotInfo', {}, { timeoutMs: 30_000 })
		publish({ snapshot_usage: result.usage })
		return result
	}

	async function diskInfo() {
		assertConfiguration()
		await assertAccess('vm_disk_info')
		await acquireOwnership()
		const result = await rpc('diskInfo', {}, { timeoutMs: 30_000 })
		publish({ disk_usage: result.info?.bytes ?? result.openDisk?.bytes ?? null })
		return result
	}

	async function configureNow(config) {
		const nextSettings = normalizeVmSettings({ ...settings, ...config.settings })
		const nextManifest = config.manifest ? copyManifest(config.manifest) : manifest
		let nextOwner = owner
		let nextOwnerKey = ownerKey
		if (config.origin !== undefined || config.uid !== undefined) {
			if (!config.origin || !config.uid) { throw new Error('both origin and uid are required') }
			nextOwner = await createOwnerContext(config.origin, config.uid, { subtle: cryptoObject?.subtle })
			nextOwnerKey = JSON.stringify([new URL(config.origin).origin, config.uid])
		}
		if (nextOwnerKey !== ownerKey && owner) {
			await stopInternal(true, { release: true, sync: true })
			terminateWorker()
			clearTerminals()
			activeBootSignature = null
			generation++
		}
		owner = nextOwner
		ownerKey = nextOwnerKey
		if (settings.cpuCount !== nextSettings.cpuCount) { supportPromise = null }
		settings = nextSettings
		manifest = nextManifest
		if (config.profile !== undefined) { activeProfile = copyProfile(config.profile) }
		const changed = activeBootSignature && activeBootSignature !== signature()
		const stopRequired = !settings.enabled && state.status !== 'disabled'
		publish({
			enabled: settings.enabled,
			memory_mib: settings.memoryMiB,
			cpu_count: settings.cpuCount,
			network_status: settings.network,
			restart_required: Boolean(changed || state.restart_required),
			status: !settings.enabled ? 'disabled' : (['disabled', 'stopped'].includes(state.status) ? 'idle' : state.status),
			generation,
		})
		if (stopRequired) { await stopInternal(true, { release: true, sync: true }) }
		if (!settings.enabled) {
			publish({ status: 'disabled', enabled: false })
		} else if (state.restart_required) {
			clearIdle()
		} else {
			noteActivity()
		}
		return getState()
	}

	function configure(config) {
		const result = configurationTail.then(() => configureNow(config))
		configurationTail = result.catch(() => { /* no-op */ })
		return result
	}

	function getState() {
		return {
			...state,
			activity: [...state.activity],
			current_run: state.current_run ? { ...state.current_run } : null,
		}
	}

	return {
		configure,
		checkSupport,
		ensureOwnership,
		ensureBooted,
		execute,
		enqueueFinite,
		statFile,
		openTerminal,
		writeTerminal,
		resizeTerminal,
		closeTerminal,
		subscribeTerminal(sessionId, listener, profile = activeProfile) {
			const terminal = terminals.get(sessionId)
			if (!terminal) { throw new Error('unknown terminal session') }
			if (!terminalAllowed(profile)) { throw new VmPermissionError('terminal permission denied') }
			if (!terminalListeners.has(sessionId)) { terminalListeners.set(sessionId, new Set()) }
			const sessionListeners = terminalListeners.get(sessionId)
			const wrapped = (event) => {
				if (terminalAllowed()) { listener(event) }
			}
			sessionListeners.add(wrapped)
			flushTerminal(terminal, { stream: 'pty', seq: terminal.lastSeq }, true)
			return () => {
				sessionListeners.delete(wrapped)
				if (sessionListeners.size === 0 && terminal.flushTimer !== null) {
					clearTimer(terminal.flushTimer)
					terminal.flushTimer = null
				}
			}
		},
		listTerminals: () => [...terminals.values()].map(publicTerminal),
		suspend: () => suspendInternal(false),
		resume: ensureBooted,
		restart,
		stop: () => stopInternal(false),
		resetDataDisk,
		snapshotInfo,
		diskInfo,
		abortOperation: (chatId, operationId) => queue.cancelOperation({ chatId, operationId }),
		setApprovalPending(pending) {
			const next = Boolean(pending)
			if (approvalPending === next) { return }
			approvalPending = next
			if (approvalPending) { clearIdle() } else { noteActivity() }
		},
		setActiveProfile(profile) { activeProfile = copyProfile(profile) },
		getState,
		getOwnerContext: () => owner ? { ...owner } : null,
		subscribe(listener) {
			listeners.add(listener)
			listener(getState())
			return () => listeners.delete(listener)
		},
		get queueLength() { return queue.length },
		get generation() { return generation },
	}
}

/** Lazy public singleton; importing this module creates no worker or kernel. */
export const vmService = createVmService()
