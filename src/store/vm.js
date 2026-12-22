/**
 * Plain Pinia UI state and the narrow VM tool adapter.
 * Workers, kernels, streams, signals and promises never enter Pinia state.
 */

/* eslint @stylistic/max-statements-per-line: off, jsdoc/require-jsdoc: off, jsdoc/require-param: off, jsdoc/require-param-description: off, jsdoc/require-param-type: off */

import { linkTo } from '@nextcloud/router'
import { defineStore } from 'pinia'
import { DEFAULT_SPLIT } from '../services/split.js'
import {
	normalizeExecRequest,
	VmOwnershipError,
	VmPermissionError,
	VmRestartRequiredError,
	vmService,
} from '../services/vm.js'
import { validateVmManifest } from '../services/vmImage.js'
import { vmStaleError } from '../services/vmQueue.js'

const EXEC_KINDS = new Set(['vm_exec', 'vm_bash'])
const FILE_KINDS = new Set(['vm_import_file', 'vm_export_file'])
const MAX_ACTIVITY = 100

let subscribedStore = null
let unsubscribeService = null

export function initialVmState() {
	return {
		enabled: false,
		status: 'disabled',
		supported: null,
		support_reason: '',
		ownership: 'unknown',
		generation: 0,
		current_run: null,
		queue_length: 0,
		pty_status: 'closed',
		terminal_open: false,
		/** Open together with the chat instead of in its place. Kept while closed. */
		terminal_split: false,
		/** Share of the height the chat gets in the split view. */
		terminal_ratio: DEFAULT_SPLIT,
		terminal_error: null,
		memory_mib: 512,
		actual_memory_mib: null,
		cpu_count: 1,
		actual_cpu_count: null,
		disk_usage: null,
		snapshot_usage: null,
		network_status: 'off',
		restart_required: false,
		reload_required: false,
		last_error: null,
		manifest_ready: false,
		activity: [],
	}
}

export function isPlainUiValue(value, depth = 0) {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') {
		return true
	}
	if (typeof value === 'number') {
		return Number.isFinite(value)
	}
	if (depth > 20 || typeof value !== 'object') {
		return false
	}
	if (Array.isArray(value)) {
		return value.every((item) => isPlainUiValue(item, depth + 1))
	}
	try {
		const prototype = Object.getPrototypeOf(value)
		if (prototype !== Object.prototype && prototype !== null) {
			return false
		}
		return Object.values(value).every((item) => isPlainUiValue(item, depth + 1))
	} catch {
		return false
	}
}

function plainCopy(value, depth = 0) {
	if (!isPlainUiValue(value, depth)) {
		throw new TypeError('vm store accepts plain ui data only')
	}
	if (Array.isArray(value)) {
		return value.map((item) => plainCopy(item, depth + 1))
	}
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plainCopy(item, depth + 1)]))
	}
	return value
}

function copyProfile(profile) {
	if (!profile) {
		return null
	}
	const copy = {
		...profile,
		enabled_tools: Array.isArray(profile.enabled_tools) ? [...profile.enabled_tools] : [],
	}
	return Object.freeze({ ...copy, enabled_tools: Object.freeze(copy.enabled_tools) })
}

function signalFrom(options) {
	if (!options) {
		return null
	}
	if (typeof options.aborted === 'boolean' && typeof options.addEventListener === 'function') {
		return options
	}
	return options.signal ?? null
}

function abortFor(signal) {
	if (!signal?.aborted) {
		return null
	}
	if (signal.reason instanceof Error && signal.reason.name === 'AbortError') {
		return signal.reason
	}
	const error = new Error(signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'vm operation aborted'))
	error.name = 'AbortError'
	if (signal.reason !== undefined) {
		error.cause = signal.reason
	}
	return error
}

function throwIfAborted(signal) {
	const error = abortFor(signal)
	if (error) {
		throw error
	}
}

function sameValue(one, two) {
	if (one === two) {
		return true
	}
	if (!one || !two || typeof one !== 'object' || typeof two !== 'object' || Array.isArray(one) !== Array.isArray(two)) {
		return false
	}
	if (Array.isArray(one)) {
		return one.length === two.length && one.every((item, index) => sameValue(item, two[index]))
	}
	const oneKeys = Object.keys(one)
	const twoKeys = Object.keys(two)
	return oneKeys.length === twoKeys.length
		&& oneKeys.every((key) => Object.hasOwn(two, key) && sameValue(one[key], two[key]))
}

function errorMessage(error) {
	return error?.message ?? String(error ?? 'unknown vm error')
}

function activityCommand(name, request) {
	let command
	if (name === 'vm_bash') {
		command = `bash -c ${request.args?.[1] ?? ''}`
	} else if (name === 'vm_exec') {
		command = [request.file, ...(request.args ?? [])].join(' ')
	} else {
		command = `${request.direction}: ${request.nc_path} ↔ ${request.workspace_path}`
	}
	return command.slice(0, 500)
}

function queueMetadata() {
	const state = vmService.getState()
	return {
		network: state.network_status,
		queueLength: state.queue_length,
		waiting: Boolean(state.current_run || state.queue_length > 0),
	}
}

/** The service accepts raw exec arguments, so rebuild them from the frozen normalized request. */
function execServiceArgs(name, request) {
	if (name === 'vm_bash') {
		return {
			script: request.args[1],
			cwd: request.cwd,
			timeout_ms: request.timeoutMs,
		}
	}
	return {
		command: request.file,
		args: [...request.args],
		cwd: request.cwd,
		input: request.input,
		timeout_ms: request.timeoutMs,
	}
}

function createAdapter(store, options, source) {
	const frozenProfile = source === 'user' ? null : copyProfile(options.profile)
	const chatId = options.chatId ?? null
	const operationId = options.operationId ?? null
	const signal = options.signal ?? null
	const prepared = []

	async function currentProfile() {
		if (source !== 'user') {
			return frozenProfile
		}
		// Manual transfers follow the visible chat/profile. A dynamic import
		// avoids a module-load cycle: chat.js imports this store statically.
		const { useChatStore } = await import('./chat.js')
		return copyProfile(useChatStore().activeProfile)
	}

	function profileIdFor(profile) {
		if (source === 'user') {
			return profile?.id ?? null
		}
		return options.profileId ?? profile?.id ?? null
	}

	function assertAccess(name, profile, ownership = true) {
		return store.assertOperationAccess(profile, name, { ownership })
	}

	function operationContext(entry, profile = entry.profile) {
		return {
			signal,
			profile,
			chatId,
			operationId,
			profileId: entry.profileId,
			source,
			approvedGeneration: entry.generation,
			allowInitialBoot: !entry.booted,
		}
	}

	function discardStaleProfiles(profile) {
		if (source !== 'user') {
			return
		}
		for (let index = prepared.length - 1; index >= 0; index--) {
			if (!sameValue(prepared[index].profile, profile)) {
				prepared.splice(index, 1)
			}
		}
	}

	function throwProfileChanged() {
		const error = new Error('active profile changed after approval; prepare the request again')
		store.rememberError(error)
		throw error
	}

	async function prepare(name, args) {
		throwIfAborted(signal)
		if (!EXEC_KINDS.has(name) && !FILE_KINDS.has(name)) {
			throw new Error(`unsupported vm tool: ${name}`)
		}
		const profile = await currentProfile()
		throwIfAborted(signal)
		await assertAccess(name, profile)
		const state = vmService.getState()
		const entry = {
			name,
			request: null,
			profile,
			profileId: profileIdFor(profile),
			generation: vmService.generation,
			// enqueueFinite() permits one fresh boot only from idle/stopped.
			// Suspended/restoring and an already running boot keep the old
			// generation bound and therefore require a fresh approval.
			booted: !['idle', 'stopped'].includes(state.status),
		}
		let request
		if (EXEC_KINDS.has(name)) {
			request = normalizeExecRequest(name, args)
		} else {
			const vmFiles = await import('../services/vmFiles.js')
			request = await vmFiles.prepare(name, args, operationContext(entry))
		}
		throwIfAborted(signal)
		await assertAccess(name, profile)
		throwIfAborted(signal)
		const latestProfile = await currentProfile()
		throwIfAborted(signal)
		if (source === 'user' && !sameValue(profile, latestProfile)) {
			throwProfileChanged()
		}
		entry.profile = latestProfile
		entry.profileId = profileIdFor(latestProfile)
		// File preflight (especially export stat) may itself have performed the
		// permitted initial boot. Any other generation change invalidates the
		// request; never rebind old metadata to a restarted kernel silently.
		const latestState = vmService.getState()
		const latestGeneration = vmService.generation
		if (latestGeneration !== entry.generation) {
			const ownInitialPreflightBoot = name === 'vm_export_file' && !entry.booted
				&& latestGeneration === entry.generation + 1
				&& ['ready', 'running'].includes(latestState.status)
			if (!ownInitialPreflightBoot) {
				throw vmStaleError('vm generation changed during request preparation')
			}
		}
		entry.generation = latestGeneration
		entry.booted = !['idle', 'stopped'].includes(latestState.status)
		entry.request = plainCopy(request)
		const result = { request: plainCopy(entry.request), ...queueMetadata() }
		discardStaleProfiles(latestProfile)
		prepared.push(entry)
		if (prepared.length > 16) {
			prepared.shift()
		}
		return result
	}

	async function execute(name, normalized) {
		const index = prepared.findLastIndex((entry) => entry.name === name && sameValue(entry.request, normalized))
		if (index === -1) {
			throwIfAborted(signal)
			throw new Error('vm request was not prepared or does not match the approved request')
		}
		// Consume before every await/throw: errors and aborts cannot replay it.
		const [entry] = prepared.splice(index, 1)
		throwIfAborted(signal)
		const profile = await currentProfile()
		throwIfAborted(signal)
		if (source === 'user' && !sameValue(entry.profile, profile)) {
			discardStaleProfiles(profile)
			throwProfileChanged()
		}
		discardStaleProfiles(profile)
		await assertAccess(name, profile)
		throwIfAborted(signal)
		const latestProfile = await currentProfile()
		throwIfAborted(signal)
		if (source === 'user' && !sameValue(profile, latestProfile)) {
			discardStaleProfiles(latestProfile)
			throwProfileChanged()
		}
		discardStaleProfiles(latestProfile)
		const context = operationContext(entry, latestProfile)
		store.addActivity({
			source,
			kind: name,
			chatId,
			operationId,
			profileId: context.profileId,
			status: 'running',
			command: activityCommand(name, entry.request),
		})
		try {
			let result
			if (EXEC_KINDS.has(name)) {
				result = await vmService.execute(name, execServiceArgs(name, entry.request), context)
			} else {
				const vmFiles = await import('../services/vmFiles.js')
				result = await vmFiles.execute(name, entry.request, context)
			}
			// A confirmed Nextcloud PUT stays successful even if the chat signal
			// fired while the queue was settling. The chat owner still sees abort.
			if (name !== 'vm_export_file' || result?.ok !== true) { throwIfAborted(signal) }
			store.addActivity({
				source,
				kind: name,
				chatId,
				operationId,
				profileId: context.profileId,
				status: result?.timed_out ? 'timeout' : 'done',
				command: activityCommand(name, entry.request),
			})
			return plainCopy(result)
		} catch (error) {
			store.addActivity({
				source,
				kind: name,
				chatId,
				operationId,
				profileId: context.profileId,
				status: error.name === 'AbortError' ? 'aborted' : 'error',
				command: activityCommand(name, entry.request),
				detail: errorMessage(error).slice(0, 500),
			})
			if (error.name !== 'AbortError') {
				store.rememberError(error)
			}
			throw error
		}
	}

	return {
		prepare,
		execute,
		getState: () => plainCopy(vmService.getState()),
	}
}

export function canUseVm(state, profile) {
	return Boolean(state.enabled && state.supported === true && state.ownership === 'owner'
		&& !(state.network_status === 'wisp' && state.reload_required)
		&& profile && Array.isArray(profile.enabled_tools) && profile.enabled_tools.includes('linux_vm'))
}

export function canBridge(state, profile) {
	return Boolean(canUseVm(state, profile) && profile.enabled_tools.includes('nc_vm_bridge'))
}

export const useVmStore = defineStore('vm', {
	state: initialVmState,
	getters: {
		canUseVm: (state) => (profile) => canUseVm(state, profile),
		canBridge: (state) => (profile) => canBridge(state, profile),
		/** What the workspace shows: 'chat', 'split' or 'terminal'. */
		view: (state) => {
			if (!state.terminal_open) {
				return 'chat'
			}
			return state.terminal_split ? 'split' : 'terminal'
		},
		lifecycleBusy: (state) => ['booting', 'suspending', 'restarting'].includes(state.status),
	},
	actions: {
		patch(patch) {
			const allowed = initialVmState()
			for (const [key, value] of Object.entries(patch)) {
				if (Object.hasOwn(allowed, key)) {
					this[key] = plainCopy(value)
				}
			}
		},

		applyServiceState(snapshot) {
			const patch = {}
			for (const key of Object.keys(initialVmState())) {
				// Dock visibility and the enriched activity log belong to this store.
				if (!['terminal_open', 'terminal_split', 'terminal_ratio', 'activity', 'manifest_ready'].includes(key) && Object.hasOwn(snapshot, key)) {
					patch[key] = snapshot[key]
				}
			}
			this.patch(patch)
		},

		ensureSubscription() {
			if (subscribedStore === this && unsubscribeService) {
				return
			}
			unsubscribeService?.()
			subscribedStore = this
			unsubscribeService = vmService.subscribe((snapshot) => subscribedStore?.applyServiceState(snapshot))
		},

		rememberError(error) {
			if (error?.name === 'VmStaleError') { return }
			const patch = { last_error: errorMessage(error) }
			if (error instanceof VmOwnershipError || error?.name === 'VmOwnershipError') {
				patch.ownership = 'blocked'
				patch.status = 'blocked'
			} else if (error?.name === 'VmManifestError') {
				patch.status = 'error'
			} else if (this.supported === false) {
				patch.status = 'unsupported'
			} else if (!this.enabled && !['blocked', 'unsupported'].includes(this.status)) {
				patch.status = 'disabled'
			} else if (!['blocked', 'unsupported', 'disabled'].includes(this.status) && error?.name !== 'AbortError') {
				patch.status = 'error'
			}
			this.patch(patch)
		},

		async configureVm(profile, options = {}) {
			const signal = signalFrom(options)
			const { useConfigStore } = await import('./config.js')
			const config = useConfigStore()
			this.ensureSubscription()
			throwIfAborted(signal)
			const settings = { ...config.settings }
			const { getCurrentUser } = await import('@nextcloud/auth')
			const user = getCurrentUser()
			const uid = user?.uid

			if (settings.vm_enabled === true && !uid) {
				await vmService.configure({
					settings: { ...settings, vm_enabled: false },
					...(options.operation ? {} : { profile: null }),
				})
				this.patch({ enabled: false, manifest_ready: false, status: 'blocked' })
				throw new VmPermissionError('a unique nextcloud uid is required for the vm')
			}

			let manifest = null
			if (settings.vm_enabled === true) {
				try {
					if (!config.vmManifest) {
						throw new Error('vm manifest initial state is missing')
					}
					const manifestUrl = new URL(linkTo('llmchat', 'assets/vm/manifest.json'), window.location.origin).href
					manifest = validateVmManifest(config.vmManifest, manifestUrl)
				} catch (error) {
					await vmService.configure({
						settings: { ...settings, vm_enabled: false },
						...(options.operation ? {} : { profile: null }),
					})
					this.patch({ enabled: false, manifest_ready: false })
					const failure = new Error(errorMessage(error), { cause: error })
					failure.name = 'VmManifestError'
					throw failure
				}
			}

			await vmService.configure({
				settings,
				manifest,
				...(uid ? { origin: window.location.origin, uid } : {}),
				// A regenerated/model operation must not replace the active
				// profile used by the interactive dock. Its adapter carries the
				// frozen operation profile explicitly instead. Omitting the key
				// (rather than sending null) preserves the service's active profile.
				...(options.operation ? {} : { profile: copyProfile(profile) }),
			})
			this.patch({ manifest_ready: Boolean(manifest), reload_required: config.vmReloadRequired })
			this.applyServiceState(vmService.getState())
			throwIfAborted(signal)
			return true
		},

		async initialize(profile) {
			try {
				return await this.configureVm(profile)
			} catch (error) {
				this.rememberError(error)
				return false
			}
		},

		async prepareForProfile(profile, options = {}) {
			const signal = signalFrom(options)
			try {
				throwIfAborted(signal)
				await this.configureVm(profile, { signal, operation: options.operation === true })
				const { useConfigStore } = await import('./config.js')
				const config = useConfigStore()
				if (config.settings.vm_enabled !== true) {
					this.patch({ status: 'disabled', last_error: 'vm is disabled in settings' })
					return false
				}
				if (!profile?.enabled_tools?.includes('linux_vm')) {
					if (!options.operation) {
						this.patch({ status: 'blocked', last_error: 'the active profile has no linux_vm permission' })
					}
					return false
				}
				throwIfAborted(signal)
				await vmService.ensureOwnership({ profile: copyProfile(profile) })
				throwIfAborted(signal)
				this.applyServiceState(vmService.getState())
				const allowed = canUseVm(this, copyProfile(profile))
				this.patch({ last_error: allowed ? null : (this.last_error || 'vm permission denied') })
				return allowed
			} catch (error) {
				if (error?.name === 'AbortError' && signal) {
					throw error
				}
				this.rememberError(error)
				return false
			}
		},

		async assertOperationAccess(profile, name, { ownership = true } = {}) {
			const { useConfigStore } = await import('./config.js')
			const config = useConfigStore()
			const state = vmService.getState()
			this.applyServiceState(state)
			const deny = (error) => {
				this.rememberError(error)
				throw error
			}
			if (config.settings.vm_enabled !== true || !state.enabled) {
				deny(new VmPermissionError('vm is disabled'))
			}
			if (!this.manifest_ready) {
				deny(new VmPermissionError('vm image manifest is not configured'))
			}
			if (state.supported !== true) {
				deny(new VmPermissionError(state.support_reason || 'vm is unsupported'))
			}
			if (config.vmReloadRequired && config.settings.vm_network === 'wisp') {
				deny(new VmRestartRequiredError('reload the page before using the new wisp origin'))
			}
			if (state.restart_required && !['vm_restart', 'vm_stop', 'vm_reset', 'vm_snapshot_info', 'vm_disk_info'].includes(name)) {
				deny(new VmRestartRequiredError())
			}
			if (ownership && state.ownership !== 'owner') {
				deny(new VmOwnershipError())
			}
			if (!profile?.enabled_tools?.includes('linux_vm')) {
				deny(new VmPermissionError('profile has no linux_vm permission'))
			}
			if (FILE_KINDS.has(name) && !profile.enabled_tools.includes('nc_vm_bridge')) {
				deny(new VmPermissionError('profile has no nc_vm_bridge permission'))
			}
			return state
		},

		createModelAdapter({ profile, chatId = null, operationId = null, profileId = null, signal = null }) {
			return createAdapter(this, { profile, chatId, operationId, profileId, signal }, 'model')
		},

		createTransferAdapter({ profile, chatId = null, signal = null }) {
			return createAdapter(this, { profile, chatId, operationId: null, profileId: profile?.id ?? null, signal }, 'user')
		},

		addActivity(entry) {
			const plain = {
				time: entry.time ?? Date.now(),
				source: entry.source ?? 'user',
				kind: entry.kind,
				chatId: entry.chatId ?? null,
				operationId: entry.operationId ?? null,
				profileId: entry.profileId ?? null,
				status: entry.status,
				command: entry.command ?? '',
				detail: entry.detail ?? '',
			}
			this.activity.push(plainCopy(plain))
			if (this.activity.length > MAX_ACTIVITY) {
				this.activity.splice(0, this.activity.length - MAX_ACTIVITY)
			}
		},

		clearActivity() {
			this.activity = []
		},

		async openDock(profile) {
			this.patch({ terminal_open: true })
			return this.prepareForProfile(profile)
		},

		closeDock() {
			this.patch({ terminal_open: false })
		},

		async toggleDock(profile) {
			if (this.terminal_open) {
				this.closeDock()
				return false
			}
			await this.openDock(profile)
			return true
		},

		/**
		 * @param {string} view 'chat', 'split' or 'terminal'
		 * @param {object|null} profile profile the VM is prepared for when the dock opens
		 */
		async setView(view, profile) {
			if (view === 'chat') {
				this.closeDock()
				return
			}
			this.patch({ terminal_split: view === 'split' })
			if (!this.terminal_open) {
				await this.openDock(profile)
			}
		},

		setTerminalError(message) {
			this.patch({ terminal_error: message ? String(message).slice(0, 1000) : null })
		},

		subscribeTerminal(sessionId, listener, profile) {
			if (!canUseVm(this, profile)) {
				throw new VmPermissionError('terminal permission denied')
			}
			return vmService.subscribeTerminal(sessionId, listener, copyProfile(profile))
		},

		async openTerminal(profile, cols = 80, rows = 24) {
			await this.assertOperationAccess(profile, 'vm_terminal')
			try {
				return plainCopy(await vmService.openTerminal({ profile: copyProfile(profile), cols, rows }))
			} catch (error) {
				this.rememberError(error)
				throw error
			}
		},

		async writeTerminal(sessionId, data, profile) {
			await this.assertOperationAccess(profile, 'vm_terminal')
			try {
				return plainCopy(await vmService.writeTerminal(sessionId, data, { profile: copyProfile(profile) }))
			} catch (error) {
				this.setTerminalError(errorMessage(error))
				throw error
			}
		},

		async resizeTerminal(sessionId, cols, rows, profile) {
			await this.assertOperationAccess(profile, 'vm_terminal')
			try {
				return plainCopy(await vmService.resizeTerminal(sessionId, cols, rows, { profile: copyProfile(profile) }))
			} catch (error) {
				this.setTerminalError(errorMessage(error))
				throw error
			}
		},

		async restartVm(profile) {
			await this.configureVm(profile)
			await this.assertOperationAccess(profile, 'vm_restart', { ownership: false })
			try {
				await vmService.restart()
				return plainCopy(vmService.getState())
			} catch (error) {
				this.rememberError(error)
				throw error
			}
		},

		async suspendVm(profile) {
			await this.configureVm(profile)
			await this.assertOperationAccess(profile, 'vm_suspend', { ownership: false })
			try {
				await vmService.suspend()
				return plainCopy(vmService.getState())
			} catch (error) {
				this.rememberError(error)
				throw error
			}
		},

		async resumeVm(profile) {
			await this.configureVm(profile)
			await this.assertOperationAccess(profile, 'vm_resume', { ownership: false })
			try {
				await vmService.resume({ profile: copyProfile(profile) })
				return plainCopy(vmService.getState())
			} catch (error) {
				this.rememberError(error)
				throw error
			}
		},

		async stopVm(profile) {
			await this.configureVm(profile)
			await this.assertOperationAccess(profile, 'vm_stop', { ownership: false })
			try {
				await vmService.stop()
				return plainCopy(vmService.getState())
			} catch (error) {
				this.rememberError(error)
				throw error
			}
		},

		async resetVm(profile) {
			await this.configureVm(profile)
			await this.assertOperationAccess(profile, 'vm_reset', { ownership: false })
			try {
				await vmService.resetDataDisk()
				return plainCopy(vmService.getState())
			} catch (error) {
				this.rememberError(error)
				throw error
			}
		},

		async refreshStorage(profile) {
			if (!await this.prepareForProfile(profile)) {
				throw new Error(this.last_error || 'vm permission denied')
			}
			try {
				await vmService.snapshotInfo()
				await vmService.diskInfo()
				return plainCopy(vmService.getState())
			} catch (error) {
				this.rememberError(error)
				throw error
			}
		},

		abortOperation(chatId, operationId) {
			return vmService.abortOperation(chatId, operationId)
		},

		setApprovalPending(pending) {
			vmService.setApprovalPending(pending)
		},

		getState() {
			return plainCopy(this.$state)
		},

		resetUi() {
			this.$patch(initialVmState())
		},
	},
})
