/**
 * Read-only VM-Assetmanifest. Dateinamen werden gegen die Manifest-Origin
 * aufgelöst; Hashes und Bytegrößen bleiben verbindliche Release-Angaben.
 * Node-Test: node --test src/services/vmImage.test.js
 */

/* eslint @stylistic/max-statements-per-line: off, jsdoc/require-jsdoc: off, jsdoc/require-param: off, jsdoc/require-param-description: off, jsdoc/require-param-type: off */

export const VM_DISK_FORMAT = 'r4'
export const VM_MANIFEST_VERSION = 1
export const VM_MANIFEST_MAX_BYTES = 1024 * 1024

const HEX256 = /^[0-9a-f]{64}$/
const MIGRATIONS = new Set(['none', 'kernel-update', 'compatible', 'new-root-overlay', 'new-disk-format'])

function text(value, name, max = 160) {
	if (typeof value !== 'string' || value.length === 0 || value.length > max) {
		throw new Error(`invalid vm manifest: ${name}`)
	}
	return value
}

function asset(value, name, base) {
	if (!value || typeof value !== 'object') { throw new Error(`invalid vm manifest: ${name}`) }
	const file = text(value.file, `${name}.file`, 500)
	if (!Number.isSafeInteger(value.bytes) || value.bytes < 0) { throw new Error(`invalid vm manifest: ${name}.bytes`) }
	if (typeof value.sha256 !== 'string' || !HEX256.test(value.sha256)) { throw new Error(`invalid vm manifest: ${name}.sha256`) }
	const url = new URL(file, base)
	if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin
		|| url.username || url.password || url.hash) {
		throw new Error(`invalid vm manifest: ${name} must be a same-origin asset`)
	}
	return { url: url.href, bytes: value.bytes, sha256: value.sha256 }
}

/**
 * Validates and normalizes the release manifest. Unknown disk formats are
 * refused rather than reseeded or migrated implicitly.
 *
 * @param {object} raw parsed manifest
 * @param {string|URL} base manifest URL used for relative asset names
 */
export function validateVmManifest(raw, base) {
	const baseUrl = new URL(base)
	if (!raw || raw.manifest_version !== VM_MANIFEST_VERSION) { throw new Error('unsupported vm manifest version') }
	if (raw.disk_format !== VM_DISK_FORMAT) { throw new Error(`unsupported vm disk format: ${raw.disk_format}`) }
	if (!MIGRATIONS.has(raw.migration)) { throw new Error('invalid vm manifest: migration') }
	if (raw.abi_version === undefined || raw.abi_version === null) { throw new Error('invalid vm manifest: abi_version') }
	if (raw.initial_r4 !== undefined && typeof raw.initial_r4 !== 'boolean') { throw new Error('invalid vm manifest: initial_r4') }
	if (!raw.migration_policy || typeof raw.migration_policy !== 'object' || Array.isArray(raw.migration_policy)) {
		throw new Error('invalid vm manifest: migration_policy')
	}

	const image = asset(raw.image, 'image', baseUrl)
	const kwDistro = text(raw.image.kw_distro, 'image.kw_distro', 64)
	if (!/^[a-z0-9]+$/.test(kwDistro)) { throw new Error('invalid vm manifest: image.kw_distro') }

	return {
		manifestVersion: VM_MANIFEST_VERSION,
		sdkVersion: text(raw.sdk_version, 'sdk_version'),
		sdk: asset(raw.sdk_module, 'sdk_module', baseUrl),
		kernelVersion: text(raw.kernel_version, 'kernel_version'),
		baseVersion: text(raw.base_version, 'base_version'),
		abiVersion: text(String(raw.abi_version), 'abi_version', 64),
		kernel: asset(raw.kernel, 'kernel', baseUrl),
		image: {
			...image,
			version: text(raw.image.version, 'image.version'),
			kwDistro,
			kwImage: text(raw.image.kw_image, 'image.kw_image'),
		},
		dataDiskTemplate: asset(raw.data_disk_template, 'data_disk_template', baseUrl),
		diskFormat: VM_DISK_FORMAT,
		migration: raw.migration,
		initialR4: raw.initial_r4 ?? false,
		migrationPolicy: { ...raw.migration_policy },
	}
}

/** Whether the manifest proves the one supported image-update path. */
export function isCompatibleImageUpdate(manifest) {
	const policy = manifest?.migrationPolicy
	const kernel = manifest?.kernel?.sha256
	const previousKernel = policy?.previousKernelSha256
	return manifest?.migration === 'compatible' && manifest.initialR4 === false
		&& policy?.type === 'compatible-image-update'
		&& policy.previousDiskformat === manifest.diskFormat
		&& policy.newDiskformat === manifest.diskFormat
		&& policy.previousKwDistro === manifest.image?.kwDistro
		&& policy.newKwDistro === manifest.image?.kwDistro
		&& typeof policy.previousKwImage === 'string'
		&& policy.previousKwImage !== manifest.image?.kwImage
		&& policy.newKwImage === manifest.image?.kwImage
		&& /^[0-9a-f]{64}$/.test(previousKernel ?? '')
		&& policy.newKernelSha256 === kernel
		&& policy.kernelChanged === (previousKernel !== kernel)
		&& policy.invalidateSnapshots === true
}

/**
 * The identity which must not change underneath a restored snapshot.
 *
 * @param manifest
 */
export function vmImageFingerprint(manifest) {
	return {
		sdkVersion: manifest.sdkVersion,
		sdkUrl: manifest.sdk.url,
		sdkSha256: manifest.sdk.sha256,
		kernelVersion: manifest.kernelVersion,
		kernelUrl: manifest.kernel.url,
		kernelSha256: manifest.kernel.sha256,
		baseVersion: manifest.baseVersion,
		abiVersion: manifest.abiVersion,
		imageVersion: manifest.image.version,
		imageUrl: manifest.image.url,
		imageSha256: manifest.image.sha256,
		kwDistro: manifest.image.kwDistro,
		kwImage: manifest.image.kwImage,
		diskFormat: manifest.diskFormat,
		migration: manifest.migration,
		initialR4: manifest.initialR4,
		migrationPolicy: manifest.migrationPolicy,
	}
}

/**
 * Fetch and validate one manifest; asset bytes are deliberately not downloaded.
 *
 * @param manifestUrl
 * @param root0
 * @param root0.fetch
 * @param root0.signal
 * @param root0.maxBytes
 */
export async function loadVmImage(manifestUrl, { fetch: fetchImpl = globalThis.fetch, signal, maxBytes = VM_MANIFEST_MAX_BYTES } = {}) {
	if (typeof fetchImpl !== 'function') { throw new Error('fetch is unavailable') }
	const url = new URL(manifestUrl)
	if (!['http:', 'https:'].includes(url.protocol)) { throw new Error('invalid vm manifest url') }
	const response = await fetchImpl(url, { signal, credentials: 'same-origin' })
	if (!response.ok) { throw new Error(`vm manifest http ${response.status}`) }
	if (Number(response.headers?.get?.('content-length')) > maxBytes) { throw new Error('vm manifest is too large') }
	const bytes = await response.arrayBuffer()
	if (bytes.byteLength > maxBytes) { throw new Error('vm manifest is too large') }
	let raw
	try {
		raw = JSON.parse(new TextDecoder().decode(bytes))
	} catch (error) {
		throw new Error('invalid vm manifest json', { cause: error })
	}
	return validateVmManifest(raw, url)
}

/**
 * Small non-reactive loader with a shared in-flight request and plain UI state.
 *
 * @param manifestUrl
 * @param options
 */
export function createVmImageLoader(manifestUrl, options = {}) {
	let state = { status: 'idle', manifest: null, error: null }
	let inFlight = null
	const listeners = new Set()

	function publish(patch) {
		state = { ...state, ...patch }
		for (const listener of listeners) { listener({ ...state }) }
	}

	function load() {
		if (state.status === 'ready') { return Promise.resolve(state.manifest) }
		if (inFlight) { return inFlight }
		publish({ status: 'loading', error: null })
		inFlight = loadVmImage(manifestUrl, options).then((manifest) => {
			publish({ status: 'ready', manifest, error: null })
			return manifest
		}).catch((error) => {
			publish({ status: 'error', manifest: null, error: error.message })
			throw error
		}).finally(() => { inFlight = null })
		return inFlight
	}

	return {
		load,
		getState: () => ({ ...state }),
		subscribe(listener) {
			listeners.add(listener)
			listener({ ...state })
			return () => listeners.delete(listener)
		},
	}
}
