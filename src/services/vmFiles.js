/**
 * Einmalige Nextcloud ↔ /workspace-Dateibrücke nach ausdrücklicher Approval.
 * prepare() liest DAV- und bei Export Workspace-Metadaten; execute() besitzt
 * den seriellen VM-Job. Der Worker-Vertrag ist fileStat/fileImport/fileExport.
 * Node-Test: node --test src/services/vmFiles.test.js
 */

/* eslint @stylistic/max-statements-per-line: off, jsdoc/require-jsdoc: off, jsdoc/require-param: off, jsdoc/require-param-description: off, jsdoc/require-param-type: off */

import * as nc from './nextcloud.js'
import { vmService } from './vm.js'

export const VM_FILE_MAX_BYTES = 50 * 1024 * 1024
export const VM_FILE_HELPER = '/usr/local/sbin/llmchat-vm-file'
export const VM_FILE_RPC_TYPES = Object.freeze({ stat: 'fileStat', import: 'fileImport', export: 'fileExport' })
export const VM_FILE_RPC_TIMEOUT_MS = 120_000

const WORKSPACE_PREFIX = '/workspace/'
const MAX_PATH_BYTES = 4096
const MAX_LEAF_BYTES = 255
const KINDS = new Set(['vm_import_file', 'vm_export_file'])
const ARG_KEYS = new Set(['nc_path', 'workspace_path', 'overwrite'])
const PREPARED_KEYS = new Set([
	'kind',
	'direction',
	'nc_path',
	'workspace_path',
	'overwrite',
	'nc_exists',
	'nc_size',
	'nc_etag',
	'mime',
	'workspace_size',
	'workspace_mtime_ns',
])
const encoder = new TextEncoder()

function byteLength(value) {
	return encoder.encode(value).length
}

function directionFor(kind) {
	return kind === 'vm_import_file' ? 'nextcloud_to_workspace' : 'workspace_to_nextcloud'
}

function hasPermission(stat, permission) {
	return typeof stat.permissions === 'string' && stat.permissions.includes(permission)
}

function parentPath(path) {
	const index = path.lastIndexOf('/')
	return index < 0 ? '' : path.slice(0, index)
}

function assertKind(kind) {
	if (!KINDS.has(kind)) { throw new Error(`unsupported vm file kind: ${kind}`) }
}

function plainObject(value, name) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error(`${name} must be one plain file request`)
	}
	const prototype = Object.getPrototypeOf(value)
	if (prototype !== Object.prototype && prototype !== null) {
		throw new Error(`${name} must be one plain file request`)
	}
}

function validRelativePath(value, name) {
	if (typeof value !== 'string' || !value || value.includes('\0')
		|| value.startsWith('/') || value.endsWith('/') || byteLength(value) >= MAX_PATH_BYTES) {
		throw new Error(`invalid ${name}`)
	}
	const segments = value.split('/')
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')
		|| byteLength(segments[segments.length - 1]) > MAX_LEAF_BYTES) {
		throw new Error(`invalid ${name}: empty, "." and ".." segments are not allowed`)
	}
	return value
}

function normalizeBase(kind, args, allowedKeys) {
	assertKind(kind)
	plainObject(args, 'vm file request')
	if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
		throw new Error('unexpected vm file request field')
	}
	const ncPath = validRelativePath(args.nc_path, 'nc_path')
	if (typeof args.workspace_path !== 'string' || !args.workspace_path.startsWith(WORKSPACE_PREFIX)) {
		throw new Error('workspace_path must be a canonical file path under /workspace')
	}
	const relative = args.workspace_path.slice(WORKSPACE_PREFIX.length)
	validRelativePath(relative, 'workspace_path')
	const overwrite = args.overwrite ?? false
	if (typeof overwrite !== 'boolean') { throw new Error('overwrite must be a boolean') }
	return { nc_path: ncPath, workspace_path: args.workspace_path, overwrite }
}

/** Normalize model/UI arguments before any network or guest access. */
export function normalizeFileArgs(kind, args = {}) {
	return normalizeBase(kind, args, ARG_KEYS)
}

function normalizeEtag(value) {
	if (typeof value !== 'string' || !value || value.length > 1024 || /[\0\r\n]/.test(value)) {
		throw new Error('a confirmed nextcloud etag is required')
	}
	return value
}

function normalizeMime(value) {
	if (value === null) { return null }
	if (typeof value !== 'string' || !value || value.length > 255 || /[\0\r\n]/.test(value)) {
		throw new Error('invalid nextcloud mime type')
	}
	return value
}

function normalizeWorkspaceMtime(value) {
	if (typeof value !== 'string' || !/^-?\d{1,64}$/.test(value)) { throw new Error('invalid workspace mtime_ns') }
	return value
}

function normalizeContext(options) {
	if (!options || typeof options !== 'object' || Array.isArray(options)) { throw new Error('invalid vm file context') }
	if (options.context !== undefined && (!options.context || typeof options.context !== 'object' || Array.isArray(options.context))) {
		throw new Error('invalid nested vm file context')
	}
	const context = { ...options, ...(options.context ?? {}) }
	delete context.context
	return context
}

function profileIdFor(context) {
	const profileId = context.profileId ?? context.profile?.id ?? null
	if (profileId !== null && !Number.isInteger(profileId)) { throw new Error('invalid vm profile id') }
	return profileId
}

/** Revalidate the exact, metadata-only object returned by prepare(). */
export function normalizePreparedFile(kind, value) {
	const base = normalizeBase(kind, value, PREPARED_KEYS)
	if (value.kind !== kind || value.direction !== directionFor(kind)) {
		throw new Error('vm file kind or direction does not match the approved request')
	}
	if (typeof value.nc_exists !== 'boolean') { throw new Error('invalid nextcloud existence metadata') }
	if (value.nc_exists) {
		if (!Number.isSafeInteger(value.nc_size) || value.nc_size < 0) {
			throw new Error('invalid nextcloud file size')
		}
		normalizeEtag(value.nc_etag)
	} else if (value.nc_size !== null || value.nc_etag !== null) {
		throw new Error('a missing nextcloud file cannot have size or etag metadata')
	}
	if (kind === 'vm_import_file') {
		if (!value.nc_exists) { throw new Error('the nextcloud import source does not exist') }
		if (value.nc_size > VM_FILE_MAX_BYTES) { throw new Error('the import source exceeds 50 MiB') }
		if (value.workspace_size !== null || value.workspace_mtime_ns !== null) {
			throw new Error('imports must not contain workspace preflight metadata')
		}
	} else {
		if (!Number.isSafeInteger(value.workspace_size) || value.workspace_size < 0) {
			throw new Error('a confirmed workspace file size is required for export')
		}
		if (value.workspace_size > VM_FILE_MAX_BYTES) { throw new Error('the export source exceeds 50 MiB') }
		normalizeWorkspaceMtime(value.workspace_mtime_ns)
	}
	if (kind === 'vm_export_file' && value.nc_exists && !value.overwrite) {
		throw new Error('the nextcloud target exists and overwrite is false')
	}
	return {
		kind,
		direction: directionFor(kind),
		...base,
		nc_exists: value.nc_exists,
		nc_size: value.nc_exists ? value.nc_size : null,
		nc_etag: value.nc_exists ? value.nc_etag : null,
		mime: normalizeMime(value.mime),
		workspace_size: kind === 'vm_import_file' ? null : value.workspace_size,
		workspace_mtime_ns: kind === 'vm_import_file' ? null : normalizeWorkspaceMtime(value.workspace_mtime_ns),
	}
}

function throwIfAborted(signal) {
	if (!signal?.aborted) { return }
	const reason = signal.reason
	if (reason instanceof Error && reason.name === 'AbortError') { throw reason }
	const error = new Error(reason instanceof Error ? reason.message : String(reason ?? 'vm file transfer aborted'))
	error.name = 'AbortError'
	if (reason !== undefined) { error.cause = reason }
	throw error
}

async function abortable(promise, signal) {
	try {
		const result = await promise
		throwIfAborted(signal)
		return result
	} catch (error) {
		if (signal?.aborted) { throwIfAborted(signal) }
		throw error
	}
}

function transferError(result, fallback) {
	const error = new Error(result?.error || fallback)
	error.name = 'VmFileTransferError'
	if (result?.conflict) { error.code = 'ETAG_CONFLICT' }
	if (Number.isInteger(result?.status)) { error.status = result.status }
	return error
}

function conflict(message) {
	const error = new Error(message)
	error.name = 'VmFileConflictError'
	error.code = 'ETAG_CONFLICT'
	return error
}

function workspaceConflict() {
	const error = new Error('the workspace source changed after approval; approve the current file again')
	error.name = 'VmFileConflictError'
	error.code = 'WORKSPACE_CHANGED'
	return error
}

function arrayBuffer(value) {
	if (value instanceof ArrayBuffer) { return value }
	if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer) {
		return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
	}
	throw new Error('vm file transfer needs a transferable ArrayBuffer')
}

async function sha256(buffer, cryptoObject) {
	if (!cryptoObject?.subtle) { throw new Error('webcrypto sha-256 is unavailable') }
	const digest = await cryptoObject.subtle.digest('SHA-256', buffer)
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function relativeWorkspacePath(request) {
	return request.workspace_path.slice(WORKSPACE_PREFIX.length)
}

function checkWorkerResult(result, expected) {
	if (!result || result.ok !== true || result.requestId !== expected.requestId
		|| result.generation !== expected.generation || result.profileId !== expected.profileId
		|| result.path !== expected.path) {
		throw new Error('vm worker returned mismatched file-transfer metadata')
	}
	if (!Number.isSafeInteger(result.size) || result.size < 0 || result.size > VM_FILE_MAX_BYTES
		|| !/^[0-9a-f]{64}$/.test(result.sha256)) {
		throw new Error('vm worker returned invalid file size or sha-256')
	}
}

function checkFileStatResult(result, expected) {
	if (!result || result.ok !== true || result.requestId !== expected.requestId
		|| !Number.isSafeInteger(result.generation) || result.generation < 0
		|| (expected.generation !== undefined && result.generation !== expected.generation)
		|| result.profileId !== expected.profileId || result.path !== expected.path) {
		throw new Error('vm worker returned mismatched file-stat metadata')
	}
	if (!Number.isSafeInteger(result.size) || result.size < 0 || result.size > VM_FILE_MAX_BYTES) {
		throw new Error('invalid workspace file size or export source exceeds 50 MiB')
	}
	return {
		ok: true,
		requestId: result.requestId,
		generation: result.generation,
		profileId: result.profileId,
		path: result.path,
		size: result.size,
		mtime_ns: normalizeWorkspaceMtime(result.mtime_ns),
	}
}

/**
 * Injectable bridge factory. Production uses the singleton below; node tests
 * inject fake DAV/RPC edges and never load a browser or unkernel.
 */
export function createVmFiles({
	nc: ncClient = nc,
	service = vmService,
	crypto: cryptoObject = globalThis.crypto,
	randomUUID = () => cryptoObject.randomUUID(),
} = {}) {
	function allocateRequestId() {
		const requestId = randomUUID()
		if (typeof requestId !== 'string' || !requestId || requestId.length > 256 || requestId.includes('\0')) {
			throw new Error('could not allocate a transfer requestId')
		}
		return requestId
	}

	async function statWorkspace(path, profileId, context) {
		if (!service || typeof service.statFile !== 'function') { throw new Error('vm file-stat service is unavailable') }
		const requestId = allocateRequestId()
		const expected = { requestId, profileId, path }
		const result = await abortable(service.statFile({ requestId, profileId, path }, context), context.signal)
		return checkFileStatResult(result, expected)
	}

	async function prepare(kind, args, options = {}) {
		const context = normalizeContext(options)
		const { signal } = context
		throwIfAborted(signal)
		const base = normalizeFileArgs(kind, args)
		const stat = await abortable(ncClient.statFile(base.nc_path, { signal }), signal)
		if (stat?.error) { throw transferError(stat, `could not stat ${base.nc_path}`) }
		if (!stat || typeof stat !== 'object') { throw new Error('invalid nextcloud stat response') }
		if (kind === 'vm_import_file' && stat.missing) {
			throw new Error(`no such nextcloud file: ${base.nc_path}`)
		}
		const exists = !stat.missing
		if (exists && stat.is_dir) { throw new Error('exactly one regular file is allowed, not a directory') }
		if (kind === 'vm_import_file' && !hasPermission(stat, 'G')) {
			throw new Error('the nextcloud source is not readable')
		}
		if (kind === 'vm_export_file' && exists && !hasPermission(stat, 'W')) {
			throw new Error('the nextcloud target is not writable')
		}
		if (kind === 'vm_export_file' && exists && !base.overwrite) {
			throw new Error('the nextcloud target exists and overwrite is false')
		}
		if (kind === 'vm_export_file' && !exists) {
			const parent = await abortable(ncClient.statFile(parentPath(base.nc_path), { signal, allowRoot: true }), signal)
			if (parent?.error) { throw transferError(parent, 'could not stat the nextcloud parent directory') }
			if (!parent || parent.missing || !parent.is_dir) { throw new Error('the nextcloud parent directory does not exist') }
			if (!hasPermission(parent, 'C')) { throw new Error('the nextcloud parent directory is not writable') }
		}
		const metadata = {
			kind,
			direction: directionFor(kind),
			...base,
			nc_exists: exists,
			nc_size: exists ? stat.size : null,
			nc_etag: exists ? stat.etag : null,
			mime: exists ? (stat.mime ?? null) : null,
		}
		if (kind === 'vm_import_file') {
			return normalizePreparedFile(kind, { ...metadata, workspace_size: null, workspace_mtime_ns: null })
		}
		// Imports never touch the guest. Exports approve exact workspace metadata
		// from a separate serialized fileStat job after the DAV preflight. The
		// prepared object has no generation: the store must capture the post-boot
		// service generation and pass it as approvedGeneration to execute().
		const workspace = await statWorkspace(relativeWorkspacePath(base), profileIdFor(context), context)
		return normalizePreparedFile(kind, {
			...metadata,
			workspace_size: workspace.size,
			workspace_mtime_ns: workspace.mtime_ns,
		})
	}

	async function execute(kind, normalized, options = {}) {
		const context = normalizeContext(options)
		const approved = normalizePreparedFile(kind, normalized)
		throwIfAborted(context.signal)
		if (!service || typeof service.enqueueFinite !== 'function') {
			throw new Error('vm service is unavailable')
		}
		const requestId = allocateRequestId()
		const profileId = profileIdFor(context)

		let writeResult = null
		const pending = service.enqueueFinite({
			source: context.source ?? 'model',
			kind,
			request: approved,
			context,
			chatId: context.chatId,
			operationId: context.operationId,
			profileId,
			requestId,
			signal: context.signal,
			approvedGeneration: context.approvedGeneration,
			allowInitialBoot: context.allowInitialBoot,
			run: async ({ request, signal, generation, requestId: jobRequestId, rpc }) => {
				if (jobRequestId !== requestId || !Number.isInteger(generation) || typeof rpc !== 'function') {
					throw new Error('invalid vm file queue context')
				}
				const current = normalizePreparedFile(kind, request)
				throwIfAborted(signal)
				const path = relativeWorkspacePath(current)
				const expected = { requestId, generation, profileId, path }

				if (kind === 'vm_import_file') {
					const file = await abortable(ncClient.readFile(current.nc_path, {
						maxBytes: VM_FILE_MAX_BYTES,
						etag: current.nc_etag,
						signal,
					}), signal)
					if (file?.error) { throw transferError(file, `could not read ${current.nc_path}`) }
					const buffer = arrayBuffer(file?.bytes)
					if (file.path !== current.nc_path || file.size !== current.nc_size
						|| buffer.byteLength !== current.nc_size) {
						throw conflict('the nextcloud import size changed after approval; approve the current file again')
					}
					if (file.etag && file.etag !== current.nc_etag) {
						throw conflict('the nextcloud import etag changed after approval; approve the current file again')
					}
					const digest = await abortable(sha256(buffer, cryptoObject), signal)
					const size = buffer.byteLength
					const payload = {
						...expected,
						overwrite: current.overwrite,
						size,
						sha256: digest,
						bytes: buffer,
					}
					const transferred = await abortable(rpc(VM_FILE_RPC_TYPES.import, payload, {
						signal,
						generation,
						timeoutMs: VM_FILE_RPC_TIMEOUT_MS,
						transfer: [buffer],
					}), signal)
					if (transferred?.error) { throw transferError(transferred, 'vm import helper failed') }
					checkWorkerResult(transferred, expected)
					if (transferred.size !== size || transferred.sha256 !== digest) {
						throw new Error('vm import helper size or sha-256 mismatch')
					}
					return {
						ok: true,
						kind,
						direction: current.direction,
						nc_path: current.nc_path,
						workspace_path: current.workspace_path,
						overwrite: current.overwrite,
						size: current.nc_size,
						sha256: digest,
						etag: file.etag ?? current.nc_etag,
						mime: file.mime ?? current.mime,
						generation,
					}
				}

				// All three RPCs share this job's queue slot, generation and abort
				// signal. Fresh stat ids prevent replay; the export keeps the job id.
				const statApprovedSource = async () => {
					const statExpected = {
						requestId: allocateRequestId(),
						generation,
						profileId,
						path,
					}
					const result = await abortable(rpc(VM_FILE_RPC_TYPES.stat, { ...statExpected }, {
						signal,
						generation,
						timeoutMs: VM_FILE_RPC_TIMEOUT_MS,
					}), signal)
					const workspace = checkFileStatResult(result, statExpected)
					if (workspace.size !== current.workspace_size || workspace.mtime_ns !== current.workspace_mtime_ns) {
						throw workspaceConflict()
					}
				}

				await statApprovedSource()
				const transferred = await abortable(rpc(VM_FILE_RPC_TYPES.export, expected, {
					signal,
					generation,
					timeoutMs: VM_FILE_RPC_TIMEOUT_MS,
				}), signal)
				if (transferred?.error) { throw transferError(transferred, 'vm export helper failed') }
				checkWorkerResult(transferred, expected)
				const buffer = arrayBuffer(transferred.bytes)
				if (transferred.size !== buffer.byteLength) {
					throw new Error('vm export helper size mismatch')
				}
				if (transferred.size !== current.workspace_size) { throw workspaceConflict() }
				await statApprovedSource()
				const digest = await abortable(sha256(buffer, cryptoObject), signal)
				if (transferred.sha256 !== digest) { throw new Error('vm export helper sha-256 mismatch') }
				const mime = current.mime ?? 'application/octet-stream'
				// Keep the write promise: a queue abort must not hide a PUT that
				// has already committed, and no signal check follows a successful write.
				const write = ncClient.writeFile(current.nc_path, buffer, {
					mime,
					etag: current.nc_exists ? current.nc_etag : null,
					signal,
				})
				writeResult = write.then((written) => {
					if (written?.error) { throw transferError(written, `could not write ${current.nc_path}`) }
					return {
						ok: true,
						kind,
						direction: current.direction,
						nc_path: current.nc_path,
						workspace_path: current.workspace_path,
						overwrite: current.overwrite,
						size: buffer.byteLength,
						sha256: digest,
						etag: written.etag ?? null,
						mime,
						workspace_mtime_ns: current.workspace_mtime_ns,
						generation,
					}
				})
				return writeResult
			},
		})
		try {
			return await pending
		} catch (error) {
			// The queue settles a running caller immediately on abort. If the PUT
			// nevertheless committed, its result wins over that earlier rejection.
			if (error?.name === 'AbortError' && writeResult) {
				try {
					return await writeResult
				} catch {
					// The write did not commit; preserve the original abort.
				}
			}
			throw error
		}
	}

	return { prepare, execute }
}

const defaultFiles = createVmFiles()

export function prepare(kind, args, options = {}) {
	return defaultFiles.prepare(kind, args, options)
}

export function execute(kind, normalized, context = {}) {
	return defaultFiles.execute(kind, normalized, context)
}
