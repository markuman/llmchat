/** Run: node --test src/services/tools.test.js
 * VM tool definitions, one-shot normalized approval and store adapter context.
 * Browser/services are stubbed; no kernel, network or Nextcloud is started.
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

const VM_KEY = Symbol.for('llmchat.tools-test-vm')
const VM_STATE = 'globalThis[Symbol.for("llmchat.tools-test-vm")]'
const vmHarness = {}
globalThis[VM_KEY] = vmHarness

const stubs = {
	'@nextcloud/auth': `export const getCurrentUser = () => ${VM_STATE}.user`,
	'@nextcloud/axios': 'export default { post: async () => { throw new Error("unexpected axios") } }',
	'@nextcloud/router': 'export const generateUrl = (path) => path; export const linkTo = (app, path) => path',
	'./api.js': 'export const api = {}',
	'./image.js': 'export const PROVIDER_MAX_BYTES = 1000; export const downscaleImage = async () => { throw new Error("unexpected image") }',
	'./mcp.js': `export const isMcpFunction = () => false
		export const describeFunction = () => null
		export const callTool = async () => { throw new Error("unexpected mcp") }
		export class McpAuthRequired extends Error {}`,
	'./nextcloud.js': `export const MAX_TEXT_CHARS = 24000
		export const MAX_IMAGE_BYTES = 1000
		export const search = async () => ({})
		export const listCollectives = async () => ({})
		export const listPages = async () => ({})
		export const readPage = async () => ({})
		export const searchCollective = async () => ({})
		export const listFiles = async () => ({})
		export const readText = async () => ({})
		export const readFile = async () => ({})`,
	'./pdf.js': 'export const pdfPageToImage = async () => ({}); export const pdfToText = async () => ({})',
	'./skills.js': 'export const checkSkillUrl = () => ({}); export const fetchForSkill = async () => ({})',
	'./chat.js': `export const useChatStore = () => ${VM_STATE}.chatStore`,
	'./config.js': `export const useConfigStore = () => ${VM_STATE}.configStore`,
	'../services/vmFiles.js': `export const prepare = (...args) => ${VM_STATE}.vmFiles.prepare(...args)
		export const execute = (...args) => ${VM_STATE}.vmFiles.execute(...args)`,
	'../services/vmImage.js': 'export const validateVmManifest = (manifest) => manifest',
	'../services/vm.js': `export class VmOwnershipError extends Error {
		constructor(message = 'vm ownership required') { super(message); this.name = 'VmOwnershipError' }
	}
	export class VmPermissionError extends Error {
		constructor(message = 'vm permission required') { super(message); this.name = 'VmPermissionError' }
	}
	export class VmRestartRequiredError extends Error {
		constructor(message = 'vm restart required') { super(message); this.name = 'VmRestartRequiredError' }
	}
	export function normalizeExecRequest(kind, request = {}) {
		if (kind === 'vm_exec') {
			return { kind, file: request.command, args: [...(request.args ?? [])], cwd: request.cwd ?? '/workspace', input: request.input ?? '', timeoutMs: request.timeout_ms ?? 30000 }
		}
		return { kind, file: 'bash', args: ['-c', request.script], cwd: request.cwd ?? '/workspace', input: '', timeoutMs: request.timeout_ms ?? 30000 }
	}
	export const vmService = {
		get generation() { return ${VM_STATE}.service.generation },
		configure: (...args) => ${VM_STATE}.service.configure(...args),
		ensureOwnership: (...args) => ${VM_STATE}.service.ensureOwnership(...args),
		execute: (...args) => ${VM_STATE}.service.execute(...args),
		getState: (...args) => ${VM_STATE}.service.getState(...args),
		subscribe: (...args) => ${VM_STATE}.service.subscribe(...args),
	}`,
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

const {
	APPROVAL_TOOLS,
	MANDATORY_APPROVAL_TOOLS,
	alwaysNeedsApproval,
	confirmToolCall,
	executeTool,
	needsApproval,
	prepareToolCall,
	toolDefinitionsFor,
} = await import('./tools.js')
const { useVmStore } = await import('../store/vm.js')

function call(name, args) {
	return { id: 'call-1', function: { name, arguments: JSON.stringify(args) } }
}

function vmProfile(id, enabledTools = ['linux_vm', 'nc_vm_bridge']) {
	return { id, name: id, enabled_tools: [...enabledTools] }
}

function resetVmHarness() {
	vmHarness.user = { uid: 'test-user' }
	vmHarness.configStore = { settings: { vm_enabled: true }, vmManifest: { manifestVersion: 1 }, vmReloadRequired: false }
	vmHarness.chatStore = { activeProfile: vmProfile('profile-a') }
	vmHarness.calls = { configure: [], ownership: [], execute: [], filePrepare: [], fileExecute: [] }
	vmHarness.service = {
		generation: 7,
		state: {
			enabled: true,
			status: 'idle',
			supported: true,
			ownership: 'owner',
			network_status: 'off',
			queue_length: 0,
			current_run: null,
		},
		async configure(config) {
			vmHarness.calls.configure.push(config)
			return this.getState()
		},
		async ensureOwnership(context) {
			vmHarness.calls.ownership.push(context)
			return this.getState()
		},
		async execute(name, request, context) {
			vmHarness.calls.execute.push({ name, request, context })
			return { ok: true, exit_code: 0, duration_ms: 1, cwd: request.cwd }
		},
		getState() {
			return { ...this.state, generation: this.generation }
		},
		subscribe() {
			return () => {}
		},
	}
	vmHarness.vmFiles = {
		async prepare(name, args, context) {
			vmHarness.calls.filePrepare.push({ name, args, context })
			return {
				kind: name,
				direction: name === 'vm_import_file' ? 'nextcloud_to_workspace' : 'workspace_to_nextcloud',
				nc_path: args.nc_path,
				workspace_path: args.workspace_path,
				overwrite: args.overwrite ?? false,
				nc_exists: true,
				nc_size: 3,
				nc_etag: '"etag-1"',
				mime: 'application/octet-stream',
			}
		},
		async execute(name, request, context) {
			vmHarness.calls.fileExecute.push({ name, request, context })
			return { ok: true, kind: name, size: 3, sha256: 'abc123' }
		},
	}
	globalThis.window = { location: { origin: 'https://cloud.invalid' } }
}

function setupVmStore() {
	resetVmHarness()
	setActivePinia(createPinia())
	const store = useVmStore()
	store.patch({ manifest_ready: true })
	return store
}

test('vm definitions require effective VM and additional bridge permission', () => {
	const enabled = ['linux_vm', 'nc_vm_bridge']
	assert.deepEqual(toolDefinitionsFor(enabled), [])
	assert.deepEqual(
		toolDefinitionsFor(enabled, { vm: true }).map((entry) => entry.function.name),
		['vm_exec', 'vm_bash'],
	)
	assert.deepEqual(
		toolDefinitionsFor(enabled, { vm: true, vmBridge: true }).map((entry) => entry.function.name),
		['vm_exec', 'vm_bash', 'vm_import_file', 'vm_export_file'],
	)
	assert.deepEqual(toolDefinitionsFor(['nc_vm_bridge'], { vm: true, vmBridge: true }), [])
	assert.deepEqual(MANDATORY_APPROVAL_TOOLS, ['mcp'])
	for (const id of ['linux_vm', 'nc_vm_bridge']) {
		assert.ok(APPROVAL_TOOLS.includes(id))
		assert.equal(MANDATORY_APPROVAL_TOOLS.includes(id), false)
	}
	for (const name of ['vm_exec', 'vm_bash', 'vm_import_file', 'vm_export_file']) {
		assert.equal(alwaysNeedsApproval(name), false)
	}
})

test('the exact normalized request is approved, executed once and never replayed', async () => {
	const normalized = {
		kind: 'vm_bash',
		file: 'bash',
		args: ['-c', 'printf "complete script"'],
		cwd: '/workspace',
		input: '',
		timeoutMs: 30000,
	}
	const executed = []
	const adapter = {
		prepare: async (name, args) => {
			assert.equal(name, 'vm_bash')
			assert.equal(args.script, 'printf "complete script"')
			return { request: normalized, network: 'off', queueLength: 2, waiting: true }
		},
		execute: async (name, request) => {
			executed.push({ name, request })
			return {
				ok: true,
				exit_code: 0,
				signal: null,
				timed_out: false,
				duration_ms: 12,
				cwd: '/workspace',
				generation: 4,
				stdout: 'secret output',
				stderr: '',
				stdout_truncated: false,
				stderr_truncated: false,
				truncated: false,
			}
		},
	}
	const toolCall = call('vm_bash', { script: 'printf "complete script"' })
	const prepared = await prepareToolCall(toolCall, { vm: adapter })
	assert.equal(prepared.args, normalized)
	assert.deepEqual(prepared.vm, { network: 'off', queueLength: 2, waiting: true })

	const beforeApproval = await executeTool(toolCall, ['linux_vm'], { vm: adapter })
	assert.match(beforeApproval.content, /tool call is not authorized/)
	assert.equal(executed.length, 0)

	confirmToolCall(toolCall)
	const outcome = await executeTool(toolCall, ['linux_vm'], { vm: adapter })
	assert.equal(executed.length, 1)
	assert.equal(executed[0].request, normalized)
	assert.equal(JSON.parse(outcome.content).stdout, 'secret output')
	assert.doesNotMatch(outcome.summary, /secret output|complete script/)
	assert.match(outcome.summary, /vm_bash.*exit 0.*12 ms/)

	const replay = await executeTool(toolCall, ['linux_vm'], { vm: adapter })
	assert.match(replay.content, /tool call is not authorized/)
	assert.equal(executed.length, 1)
})

test('internal stale lifecycle errors become normal tool errors, not chat aborts', async () => {
	const adapter = {
		prepare: async () => ({
			request: { kind: 'vm_exec', file: 'true', args: [], cwd: '/workspace', input: '', timeoutMs: 30000 },
			network: 'off',
			queueLength: 0,
			waiting: false,
		}),
		execute: async () => {
			const error = new Error('generation changed')
			error.name = 'VmStaleError'
			throw error
		},
	}
	const toolCall = call('vm_exec', { command: 'true' })
	await prepareToolCall(toolCall, { vm: adapter })
	confirmToolCall(toolCall)
	const outcome = await executeTool(toolCall, ['linux_vm'], { vm: adapter })
	assert.match(outcome.content, /generation changed/)
	assert.match(outcome.summary, /generation changed/)
})

test('bridge approval binds metadata and abort is not converted to a tool result', async () => {
	const normalized = {
		kind: 'vm_import_file',
		direction: 'nextcloud_to_workspace',
		nc_path: 'Documents/a.bin',
		workspace_path: '/workspace/a.bin',
		overwrite: false,
		nc_exists: true,
		nc_size: 3,
		nc_etag: '"etag-1"',
		mime: 'application/octet-stream',
	}
	const adapter = {
		prepare: async () => ({ request: normalized, network: 'off', queueLength: 0, waiting: false }),
		execute: async () => {
			throw new DOMException('aborted', 'AbortError')
		},
	}
	const toolCall = call('vm_import_file', {
		nc_path: 'Documents/a.bin',
		workspace_path: '/workspace/a.bin',
	})
	const prepared = await prepareToolCall(toolCall, { vm: adapter })
	assert.equal(prepared.args, normalized)
	confirmToolCall(toolCall)
	await assert.rejects(
		executeTool(toolCall, ['linux_vm', 'nc_vm_bridge'], { vm: adapter }),
		(error) => error.name === 'AbortError',
	)
})

test('operation preparation preserves the active service profile and ordinary configuration still sets it', async () => {
	const store = setupVmStore()
	const controller = new AbortController()
	const operationProfile = vmProfile('profile-operation', ['linux_vm'])

	assert.equal(await store.prepareForProfile(operationProfile, {
		signal: controller.signal,
		operation: true,
	}), true, store.last_error)
	assert.equal(vmHarness.calls.configure.length, 1)
	assert.equal(Object.hasOwn(vmHarness.calls.configure[0], 'profile'), false)
	assert.equal(vmHarness.calls.ownership[0].profile.id, 'profile-operation')

	await store.configureVm(vmProfile('profile-active'))
	assert.equal(vmHarness.calls.configure.length, 2)
	assert.equal(vmHarness.calls.configure[1].profile.id, 'profile-active')
})

test('adapter hands approved generation and initial-boot permission to the service after generation changes', async () => {
	const store = setupVmStore()
	const profile = vmProfile('profile-model', ['linux_vm'])
	const adapter = store.createModelAdapter({
		profile,
		chatId: 'chat-model',
		operationId: 42,
		profileId: profile.id,
	})
	const prepared = await adapter.prepare('vm_bash', { script: 'true' })

	// A lazy boot may advance the generation after approval. The store must not
	// reject it before enqueueFinite() gets its approvedGeneration context.
	vmHarness.service.generation = 8
	vmHarness.service.state = { ...vmHarness.service.state, status: 'ready' }
	vmHarness.chatStore.activeProfile = vmProfile('profile-other')
	await adapter.execute('vm_bash', prepared.request)

	const readyAdapter = store.createModelAdapter({ profile, chatId: 'chat-model', operationId: 42 })
	const readyPrepared = await readyAdapter.prepare('vm_bash', { script: 'true' })
	vmHarness.service.generation = 9
	await readyAdapter.execute('vm_bash', readyPrepared.request)

	assert.equal(vmHarness.calls.execute.length, 2)
	const initialContext = vmHarness.calls.execute[0].context
	const bootedContext = vmHarness.calls.execute[1].context
	assert.equal(initialContext.approvedGeneration, 7)
	assert.equal(initialContext.allowInitialBoot, true)
	assert.equal(bootedContext.approvedGeneration, 8)
	assert.equal(bootedContext.allowInitialBoot, false)
	for (const context of [initialContext, bootedContext]) {
		assert.deepEqual(Object.keys(context).sort(), [
			'allowInitialBoot',
			'approvedGeneration',
			'chatId',
			'operationId',
			'profile',
			'profileId',
			'signal',
			'source',
		])
		assert.equal(context.profile.id, 'profile-model', 'model operations keep their frozen profile')
		assert.equal(context.chatId, 'chat-model')
		assert.equal(context.operationId, 42)
		assert.equal(context.source, 'model')
	}
})

test('file preflight rebinds the approved generation after its lazy boot', async () => {
	const store = setupVmStore()
	const profile = vmProfile('profile-model')
	const adapter = store.createModelAdapter({ profile, chatId: 'chat-export', operationId: 43 })
	const prepareFile = vmHarness.vmFiles.prepare
	vmHarness.vmFiles.prepare = async (...args) => {
		const request = await prepareFile(...args)
		vmHarness.service.generation = 8
		vmHarness.service.state = { ...vmHarness.service.state, status: 'ready' }
		return request
	}
	const prepared = await adapter.prepare('vm_export_file', {
		nc_path: 'Documents/a.bin',
		workspace_path: '/workspace/a.bin',
	})
	await adapter.execute('vm_export_file', prepared.request)

	assert.equal(vmHarness.calls.filePrepare[0].context.approvedGeneration, 7)
	assert.equal(vmHarness.calls.filePrepare[0].context.allowInitialBoot, true)
	assert.equal(vmHarness.calls.fileExecute[0].context.approvedGeneration, 8)
	assert.equal(vmHarness.calls.fileExecute[0].context.allowInitialBoot, false)
})

test('a committed export stays done when abort fires before the store result check', async () => {
	const store = setupVmStore()
	const profile = vmProfile('profile-model')
	const controller = new AbortController()
	const adapter = store.createModelAdapter({
		profile,
		chatId: 'chat-export',
		operationId: 44,
		signal: controller.signal,
	})
	const prepared = await adapter.prepare('vm_export_file', {
		nc_path: 'new.bin',
		workspace_path: '/workspace/new.bin',
	})
	vmHarness.vmFiles.execute = async (name, request, context) => {
		vmHarness.calls.fileExecute.push({ name, request, context })
		controller.abort()
		return { ok: true, kind: name, size: 3, sha256: 'abc123' }
	}

	const result = await adapter.execute('vm_export_file', prepared.request)
	assert.equal(result.ok, true)
	assert.equal(controller.signal.aborted, true)
	assert.deepEqual(store.activity.map((entry) => entry.status), ['running', 'done'])
	assert.equal(store.activity.at(-1).kind, 'vm_export_file')
	assert.equal(store.activity.at(-1).operationId, 44)
})

test('late abort still wins for import and exec results', async () => {
	for (const name of ['vm_import_file', 'vm_exec', 'vm_bash']) {
		const store = setupVmStore()
		const controller = new AbortController()
		const adapter = store.createModelAdapter({
			profile: vmProfile('profile-model'),
			signal: controller.signal,
		})
		const args = name === 'vm_import_file'
			? { nc_path: 'Documents/a.bin', workspace_path: '/workspace/a.bin' }
			: name === 'vm_exec' ? { command: 'true' } : { script: 'true' }
		const prepared = await adapter.prepare(name, args)
		const succeedAfterAbort = async () => {
			controller.abort()
			return { ok: true, kind: name, exit_code: 0, duration_ms: 1, cwd: '/workspace' }
		}
		if (name === 'vm_import_file') {
			vmHarness.vmFiles.execute = succeedAfterAbort
		} else {
			vmHarness.service.execute = succeedAfterAbort
		}

		await assert.rejects(
			adapter.execute(name, prepared.request),
			(error) => error.name === 'AbortError',
			name,
		)
		assert.deepEqual(store.activity.map((entry) => entry.status), ['running', 'aborted'], name)
	}
})

test('a failed adapter execution consumes its prepared entry', async () => {
	const store = setupVmStore()
	const profile = vmProfile('profile-model', ['linux_vm'])
	const adapter = store.createModelAdapter({ profile })
	const prepared = await adapter.prepare('vm_bash', { script: 'true' })
	vmHarness.service.execute = async (name, request, context) => {
		vmHarness.calls.execute.push({ name, request, context })
		throw new Error('execution failed')
	}

	await assert.rejects(adapter.execute('vm_bash', prepared.request), /execution failed/)
	await assert.rejects(adapter.execute('vm_bash', prepared.request), /not prepared/)
	assert.equal(vmHarness.calls.execute.length, 1)
})

test('an aborted adapter execution preserves AbortError and consumes its prepared entry', async () => {
	const store = setupVmStore()
	const profile = vmProfile('profile-model', ['linux_vm'])
	const signal = { aborted: false, reason: undefined }
	const adapter = store.createModelAdapter({ profile, signal })
	const prepared = await adapter.prepare('vm_bash', { script: 'true' })

	signal.aborted = true
	await assert.rejects(
		adapter.execute('vm_bash', prepared.request),
		(error) => error.name === 'AbortError',
	)
	signal.aborted = false
	await assert.rejects(adapter.execute('vm_bash', prepared.request), /not prepared/)
	assert.equal(vmHarness.calls.execute.length, 0)
})

test('manual transfers use the current profile and invalidate preparation after a profile switch', async () => {
	const store = setupVmStore()
	const controller = new AbortController()
	const adapter = store.createTransferAdapter({
		profile: vmProfile('profile-stale'),
		chatId: 'chat-manual',
		signal: controller.signal,
	})
	const prepared = await adapter.prepare('vm_import_file', {
		nc_path: 'Documents/a.bin',
		workspace_path: '/workspace/a.bin',
	})

	assert.equal(vmHarness.calls.filePrepare.length, 1)
	const prepareContext = vmHarness.calls.filePrepare[0].context
	assert.equal(prepareContext.profile.id, 'profile-a', 'the adapter argument must not override activeProfile')
	assert.equal(prepareContext.profileId, 'profile-a')
	assert.equal(prepareContext.chatId, 'chat-manual')
	assert.equal(prepareContext.operationId, null)
	assert.equal(prepareContext.source, 'user')
	assert.equal(prepareContext.signal, controller.signal)
	assert.equal(prepareContext.approvedGeneration, 7)
	assert.equal(prepareContext.allowInitialBoot, true)

	vmHarness.chatStore.activeProfile = vmProfile('profile-b')
	await assert.rejects(
		adapter.execute('vm_import_file', prepared.request),
		/active profile changed after approval/,
	)
	assert.equal(vmHarness.calls.fileExecute.length, 0)

	vmHarness.chatStore.activeProfile = vmProfile('profile-a')
	await assert.rejects(adapter.execute('vm_import_file', prepared.request), /not prepared/)
	assert.equal(vmHarness.calls.fileExecute.length, 0)
})

test('location tool returns coordinates, asks first and reports a refusal to the model', async (t) => {
	const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
	t.after(() => Object.defineProperty(globalThis, 'navigator', original))
	const setGeolocation = (getCurrentPosition) => Object.defineProperty(globalThis, 'navigator', {
		configurable: true,
		value: { geolocation: { getCurrentPosition } },
	})

	assert.equal(needsApproval('get_current_location'), true)
	assert.equal(alwaysNeedsApproval('get_current_location'), false)
	assert.deepEqual(toolDefinitionsFor(['location']).map((entry) => entry.function.name), ['get_current_location'])

	setGeolocation((success) => success({ coords: { latitude: 52.52, longitude: 13.405, accuracy: 30 }, timestamp: 0 }))
	const found = await executeTool(call('get_current_location', {}), ['location'], {})
	assert.equal(JSON.parse(found.content).latitude, 52.52)
	assert.equal(found.summary, '52.52, 13.405 (±30 m)')

	setGeolocation((success, error) => error({ code: 1 }))
	const denied = await executeTool(call('get_current_location', {}), ['location'], {})
	assert.match(JSON.parse(denied.content).error, /does not allow/)

	setGeolocation(() => assert.fail('position read without the tool'))
	const disabled = await executeTool(call('get_current_location', {}), ['datetime'], {})
	assert.match(disabled.content, /not available/)
})
