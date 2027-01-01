/** Run: node --test src/services/chatOperations.test.js
 * Exercises the real chat store with pinia. registerHooks() replaces only
 * browser, network and persistence imports; no browser or new dependency needed.
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

const KEY = Symbol.for('llmchat.chat-operations-test')
const STATE = 'globalThis[Symbol.for("llmchat.chat-operations-test")]'
const harness = { handlers: {} }
globalThis[KEY] = harness

function plain(value) {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function deferred() {
	let resolve
	let reject
	const promise = new Promise((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

async function flush() {
	await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate, label) {
	for (let attempt = 0; attempt < 50; attempt++) {
		if (predicate()) {
			return
		}
		await flush()
	}
	assert.fail(`timed out waiting for ${label}`)
}

function resetHarness() {
	harness.calls = {
		sendWrites: [],
		finalWrites: [],
		completions: [],
		histories: [],
		messageReads: [],
		attachmentReads: [],
		chatWrites: [],
		deletedChats: [],
		deletedMessages: [],
		rewrites: [],
		titles: [],
		archives: [],
		imports: [],
		vmAborts: [],
		vmPreparations: [],
		vmAdapters: [],
		toolDefinitions: [],
	}
	harness.gates = {
		send: null,
		history: null,
		completion: null,
		finalWrite: null,
		chatWrite: null,
		deleteChat: null,
		title: null,
		archive: null,
		reads: new Map(),
	}
	harness.errors = { putMessage: null, putChat: null, storage: null, completion: null, history: null }
	harness.readData = { messages: {}, attachments: {} }
	harness.persisted = { messages: [], attachments: [], chats: [] }
	harness.initialState = {}
	harness.notifications = []
	harness.mcpFunctions = new Set()
	harness.completionContent = 'answer'
	/** one entry per completion call; the plain answer once it is used up */
	harness.script = []
	harness.definitions = []
	harness.executed = []
	/** streamed before the completion resolves or throws */
	harness.partial = ''
	harness.generatedTitle = 'generated title'
	harness.uidSerial = 0
	harness.memoryStore = {
		snapshotFor: async () => {
			throw new Error('unexpected memory snapshot')
		},
	}
	harness.vmAllowed = false
	harness.vmBridge = false
	harness.vmAdapter = null
	harness.vmStore = {
		prepareForProfile: async (profile, options) => {
			harness.calls.vmPreparations.push({ profile, options })
			return harness.vmAllowed
		},
		createModelAdapter: (options) => {
			harness.calls.vmAdapters.push(options)
			if (!harness.vmAdapter) {
				throw new Error('unexpected VM adapter')
			}
			return harness.vmAdapter
		},
		canBridge: () => harness.vmBridge,
		setApprovalPending: () => {},
		abortOperation: (chatId, operationId) => {
			harness.calls.vmAborts.push({ chatId, operationId })
		},
	}
}

Object.assign(harness.handlers, {
	uid: () => `test-id-${++harness.uidSerial}`,
	async putMessageWithAttachments(message, attachments) {
		const entry = { message: plain(message), attachments: plain(attachments) }
		harness.calls.sendWrites.push(entry)
		if (harness.gates.send) {
			await harness.gates.send.promise
		}
		harness.persisted.messages.push(entry.message)
		harness.persisted.attachments.push(...entry.attachments)
		return entry.message
	},
	async putMessage(message) {
		const stored = plain(message)
		harness.calls.finalWrites.push(stored)
		if (harness.gates.finalWrite) {
			await harness.gates.finalWrite.promise
		}
		if (harness.errors.putMessage) {
			throw harness.errors.putMessage
		}
		harness.persisted.messages.push(stored)
		return stored
	},
	async putChat(chat) {
		const stored = plain(chat)
		harness.calls.chatWrites.push(stored)
		if (harness.gates.chatWrite) {
			await harness.gates.chatWrite.promise
		}
		if (harness.errors.putChat) {
			throw harness.errors.putChat
		}
		harness.persisted.chats.push(stored)
		return stored
	},
	async importChat(chat, messages, attachments) {
		const stored = { chat: plain(chat), messages: plain(messages), attachments: plain(attachments) }
		harness.calls.imports.push(stored)
		harness.persisted.chats.push(stored.chat)
		harness.persisted.messages.push(...stored.messages)
		harness.persisted.attachments.push(...stored.attachments)
		return stored
	},
	async listMessages(chatId) {
		harness.calls.messageReads.push(chatId)
		const gate = harness.gates.reads.get(`messages:${chatId}`)
		if (gate) {
			await gate.promise
		}
		return plain(harness.readData.messages[chatId] ?? [])
	},
	async listAttachments(chatId) {
		harness.calls.attachmentReads.push(chatId)
		const gate = harness.gates.reads.get(`attachments:${chatId}`)
		if (gate) {
			await gate.promise
		}
		return plain(harness.readData.attachments[chatId] ?? [])
	},
	async deleteMessages(ids) {
		harness.calls.deletedMessages.push([...ids])
	},
	async rewriteMessage(message, deletions) {
		harness.calls.rewrites.push({ message: plain(message), deletions: plain(deletions) })
	},
	async storageEstimate() {
		if (harness.errors.storage) {
			throw harness.errors.storage
		}
		return null
	},
	async createChat() {
		throw new Error('unexpected createChat')
	},
	async deleteChat(id) {
		harness.calls.deletedChats.push(id)
		if (harness.gates.deleteChat) {
			await harness.gates.deleteChat.promise
		}
		harness.persisted.chats = harness.persisted.chats.filter((chat) => chat.id !== id)
		harness.persisted.messages = harness.persisted.messages.filter((message) => message.chat_id !== id)
		harness.persisted.attachments = harness.persisted.attachments.filter((attachment) => attachment.chat_id !== id)
	},
	async archive(payload) {
		harness.calls.archives.push(payload)
		if (harness.gates.archive) {
			await harness.gates.archive.promise
		}
		return { path: 'Archive/chat.llmchat' }
	},
	async toApiHistory(messages, attachments, options) {
		const entry = { messages: plain(messages), attachments: plain(attachments), options: plain(options) }
		harness.calls.histories.push(entry)
		if (harness.gates.history) {
			await harness.gates.history.promise
		}
		if (harness.errors.history) {
			throw harness.errors.history
		}
		return entry.messages.map((message) => ({
			role: message.role,
			content: message.content,
			attachments: message.attachments ?? [],
		}))
	},
	async streamCompletion(options) {
		harness.calls.completions.push({
			connection: plain(options.connection),
			profile: plain(options.profile),
			messages: plain(options.messages),
			tools: plain(options.tools),
			signal: options.signal,
		})
		if (harness.gates.completion) {
			await harness.gates.completion.promise
		}
		const scripted = harness.script.shift()
		if (scripted) {
			options.onDelta?.({ content: scripted.content ?? '', reasoning: scripted.reasoning ?? '' })
			return { content: '', reasoning: '', usage: null, toolCalls: [], finishReason: 'stop', ...scripted }
		}
		if (harness.partial) {
			options.onDelta?.({ content: harness.partial, reasoning: '' })
		}
		if (harness.errors.completion) {
			throw harness.errors.completion
		}
		return {
			content: harness.completionContent,
			reasoning: '',
			usage: null,
			toolCalls: [],
			finishReason: 'stop',
		}
	},
	estimateTokens: () => 0,
	splitThink: (content) => ({ content: String(content), reasoning: '' }),
	async generateTitle(options) {
		harness.calls.titles.push(plain(options))
		if (harness.gates.title) {
			await harness.gates.title.promise
		}
		return harness.generatedTitle
	},
	loadState: (app, key, fallback) => (Object.hasOwn(harness.initialState, key)
		? harness.initialState[key]
		: fallback),
	t: (app, text, variables = {}) => text.replace(/\{(\w+)\}/g, (match, key) => variables[key] ?? match),
	parseMemoryCommand: () => null,
	messageText: (content) => String(content ?? ''),
	archiveChat: () => '{"format":"llmchat","version":1,"messages":[]}',
	archiveSlug: () => 'archive-slug',
	loadArchive: async () => {
		throw new Error('unexpected loadArchive')
	},
	readFile: async () => {
		throw new Error('unexpected readFile')
	},
	toolIdOf: () => null,
	needsApproval: () => false,
	confirmToolCall: () => {},
	prepareToolCall: async () => {
		throw new Error('unexpected tool preparation')
	},
	toolDefinitionsFor: (enabled, options) => {
		harness.calls.toolDefinitions.push({ enabled: [...enabled], options })
		return harness.definitions
	},
	executeTool: async (call) => {
		if (harness.definitions.length === 0) {
			throw new Error('unexpected tool execution')
		}
		harness.executed.push(call.id)
		return { content: `result of ${call.id}`, summary: call.id }
	},
	describeFunction: () => null,
	definitionsFor: async () => ({ definitions: [], instructions: [], failures: [] }),
	invalidate: () => {},
})

function handlerModule(names) {
	return names.map((name) => `export function ${name}(...args) { return ${STATE}.handlers.${name}(...args) }`).join('\n')
}

const stubSources = {
	'./api.js': 'export const api = {}',
	'./image.js': 'export const PROVIDER_MAX_BYTES = 1000; export const downscaleImage = async () => { throw new Error("unexpected image") }',
	'./mcp.js': `export const isMcpFunction = (name) => ${STATE}.mcpFunctions.has(name)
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
	'@nextcloud/auth': 'export const getCurrentUser = () => ({ uid: "test-user" })',
	'@nextcloud/axios': 'export default { post: async () => { throw new Error("unexpected axios") } }',
	'@nextcloud/router': 'export const generateUrl = (path) => path; export const generateOcsUrl = (path) => path; export const generateRemoteUrl = (path) => path; export const linkTo = (app, path) => path',
	'@nextcloud/dialogs': ['showError', 'showSuccess', 'showWarning'].map((name) => (
		`export function ${name}(...args) { ${STATE}.notifications.push({ name: '${name}', args }) }`
	)).join('\n'),
	'@nextcloud/l10n': handlerModule(['t']),
	'@nextcloud/initial-state': handlerModule(['loadState']),
	'../services/api.js': 'export const api = { archive: (...args) => globalThis[Symbol.for("llmchat.chat-operations-test")].handlers.archive(...args) }',
	'../services/archive.js': handlerModule(['archiveChat', 'archiveSlug', 'loadArchive']),
	'../services/nextcloud.js': 'export const readFile = (...args) => globalThis[Symbol.for("llmchat.chat-operations-test")].handlers.readFile(...args)',
	'../services/attachmentContent.js': handlerModule(['toApiHistory']),
	'../services/attachments.js': 'export const MAX_ATTACHMENTS = 5',
	'../services/db.js': handlerModule([
		'uid',
		'putMessageWithAttachments',
		'putMessage',
		'putChat',
		'importChat',
		'listMessages',
		'listAttachments',
		'deleteMessages',
		'rewriteMessage',
		'storageEstimate',
		'createChat',
		'deleteChat',
	]),
	'../services/llm.js': handlerModule(['estimateTokens', 'generateTitle', 'splitThink', 'streamCompletion']),
	'../services/mcp.js': `${handlerModule(['describeFunction', 'definitionsFor', 'invalidate'])}\nexport const MCP_OAUTH_CHANNEL = 'test-mcp-oauth'`,
	'../services/memory.js': handlerModule(['messageText', 'parseMemoryCommand']),
	'../services/tools.js': handlerModule(['confirmToolCall', 'executeTool', 'needsApproval', 'prepareToolCall', 'toolDefinitionsFor', 'toolIdOf']),
	'./memory.js': `export function useMemoryStore() { return ${STATE}.memoryStore }`,
	'./vm.js': `export function useVmStore() { return ${STATE}.vmStore }`,
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		const source = stubSources[specifier]
		if (source !== undefined) {
			return {
				url: `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`,
				shortCircuit: true,
			}
		}
		return nextResolve(specifier, context)
	},
})

const { useChatStore } = await import('../store/chat.js')
const { useConfigStore } = await import('../store/config.js')
const actualTools = await import('./tools.js')

function makeConnection(id) {
	return { id: `connection-${id.toLowerCase()}`, base_url: `https://${id.toLowerCase()}.invalid/v1` }
}

function makeProfile(id) {
	const suffix = id.toLowerCase()
	return {
		id: `profile-${suffix}`,
		connection_id: `connection-${suffix}`,
		model: `model-${suffix}`,
		system_prompt: `prompt-${suffix}`,
		enabled_tools: [],
		streaming: false,
		vision: true,
		tool_approval: false,
	}
}

function makeChat(id, profileId) {
	return {
		id,
		title: `${id} title`,
		profile_id: profileId,
		archived_path: null,
		created_at: 1,
		updated_at: 1,
	}
}

function makeMessage(id, chatId, content, role = 'user', attachments = []) {
	return { id, chat_id: chatId, role, content, attachments, ts: 1 }
}

function makeAttachment(id, chatId, messageId) {
	return { id, chat_id: chatId, message_id: messageId, name: `${id}.txt`, kind: 'text', text: `${id} text` }
}

function setupStore() {
	const config = useConfigStore()
	config.connections = [makeConnection('A'), makeConnection('B')]
	config.profiles = [makeProfile('A'), makeProfile('B')]
	config.settings = {
		...config.settings,
		default_profile_id: 'profile-a',
		max_tool_rounds: 3,
		skills_enabled: false,
	}
	config.skills = []
	config.memoryProfiles = []
	config.mcpServers = []
	config.reloadRequired = false

	const aMessages = [
		makeMessage('a-user', 'A', 'a old question', 'user', ['a-old-file']),
		makeMessage('a-assistant', 'A', 'a old answer', 'assistant'),
	]
	const aAttachments = [makeAttachment('a-old-file', 'A', 'a-user')]
	const bMessages = [makeMessage('b-user', 'B', 'b old question')]
	const bAttachments = [makeAttachment('b-old-file', 'B', 'b-user')]
	const cMessages = [makeMessage('c-user', 'C', 'c old question')]
	const cAttachments = [makeAttachment('c-old-file', 'C', 'c-user')]

	const store = useChatStore()
	store.chats = [
		makeChat('A', 'profile-a'),
		makeChat('B', 'profile-b'),
		makeChat('C', 'profile-b'),
	]
	store.activeId = 'A'
	store.messages = plain(aMessages)
	store.attachments = plain(aAttachments)
	store.loading = false
	harness.persisted.chats = plain(store.chats)

	harness.readData = {
		messages: { A: aMessages, B: bMessages, C: cMessages },
		attachments: { A: aAttachments, B: bAttachments, C: cAttachments },
	}

	return { store, config, aMessages, aAttachments, bMessages, bAttachments, cMessages, cAttachments }
}

beforeEach(() => {
	resetHarness()
	setActivePinia(createPinia())
})

test('deferred send invalidated by openChat cannot leak into B or start a completion', async () => {
	const { store, aMessages, aAttachments, bMessages, bAttachments } = setupStore()
	const detachedMessages = store.messages
	const detachedAttachments = store.attachments
	const sendGate = deferred()
	harness.gates.send = sendGate

	const sending = store.send('a new question', [makeAttachment('a-new-file', '', '')])
	await waitFor(() => harness.calls.sendWrites.length === 1, 'deferred send write')
	await store.openChat('B')

	assert.equal(store.activeId, 'B')
	assert.equal(store.operationId, null)
	assert.deepEqual(plain(store.messages), bMessages)
	assert.deepEqual(plain(store.attachments), bAttachments)

	sendGate.resolve()
	assert.equal(await sending, false)
	await flush()

	assert.equal(harness.calls.histories.length, 0)
	assert.equal(harness.calls.completions.length, 0)
	assert.equal(harness.calls.finalWrites.length, 0)
	assert.deepEqual(plain(store.messages), bMessages)
	assert.deepEqual(plain(store.attachments), bAttachments)
	assert.deepEqual(plain(detachedMessages), aMessages)
	assert.deepEqual(plain(detachedAttachments), aAttachments)
	assert.equal(harness.calls.sendWrites[0].message.chat_id, 'A')
	assert.equal(harness.calls.sendWrites[0].attachments[0].chat_id, 'A')
	assert.ok(harness.persisted.messages.every((message) => message.chat_id === 'A'))
	assert.ok(harness.persisted.attachments.every((attachment) => attachment.chat_id === 'A'))
})

test('complete keeps A profile, connection and history fixed after B opens', async () => {
	const { store, bMessages, bAttachments } = setupStore()
	const completionGate = deferred()
	harness.gates.completion = completionGate
	const context = store.beginOperation()
	const detachedMessages = context.messages
	context.messages.push(makeMessage('a-new', 'A', 'a new question', 'user', ['a-new-file']))
	context.attachments.push(makeAttachment('a-new-file', 'A', 'a-new'))

	const completing = store.complete(context)
	await waitFor(() => harness.calls.completions.length === 1, 'A completion')

	const call = harness.calls.completions[0]
	assert.equal(context.chatId, 'A')
	assert.equal(call.connection.id, 'connection-a')
	assert.equal(call.profile.id, 'profile-a')
	assert.equal(call.profile.model, 'model-a')
	assert.equal(call.profile.system_prompt, 'prompt-a')
	assert.deepEqual(call.messages.map((message) => message.content), [
		'a old question',
		'a old answer',
		'a new question',
	])
	assert.deepEqual(harness.calls.histories[0].attachments.map((attachment) => attachment.id), [
		'a-old-file',
		'a-new-file',
	])
	assert.ok(call.messages.every((message) => !String(message.content).includes('b old')))

	await store.openChat('B')
	assert.equal(context.signal.aborted, true)
	assert.notEqual(context.messages, store.messages)
	completionGate.resolve()
	await completing

	assert.equal(harness.calls.completions.length, 1)
	assert.equal(harness.calls.finalWrites.length, 0)
	assert.deepEqual(plain(store.messages), bMessages)
	assert.deepEqual(plain(store.attachments), bAttachments)
	assert.equal(detachedMessages.some((message) => message.chat_id === 'B'), false)
})

test('deferred send locks retry actions and manual abort cannot strand the operation lock', async () => {
	const { store } = setupStore()
	const sendGate = deferred()
	harness.gates.send = sendGate
	const sending = store.send('a new question', [makeAttachment('a-new-file', '', '')])
	await waitFor(() => harness.calls.sendWrites.length === 1, 'deferred send write')
	const serial = store.operationSerial

	assert.equal(await store.regenerate(), false)
	assert.equal(await store.editAndRetry('a-user', 'changed'), false)
	assert.equal(harness.calls.completions.length, 0)
	assert.equal(harness.calls.deletedMessages.length, 0)
	assert.equal(harness.calls.rewrites.length, 0)

	store.abort()
	assert.equal(store.operationId, serial)
	assert.equal(store.generating, true)
	assert.equal(await store.regenerate(), false)
	assert.equal(await store.editAndRetry('a-user', 'changed'), false)
	assert.equal(await store.send('second question'), false)
	assert.equal(store.operationSerial, serial)
	assert.equal(harness.calls.completions.length, 0)

	sendGate.resolve()
	assert.equal(await sending, true)
	assert.equal(harness.calls.completions.length, 0)
	assert.equal(store.operationId, null, 'settled aborted send must release its operation id')
	assert.equal(store.generating, false, 'settled aborted send must release its generating lock')
})

test('manual abort during completion blocks new operations until the old finally', async () => {
	const { store } = setupStore()
	const completionGate = deferred()
	harness.gates.completion = completionGate
	const context = store.beginOperation()
	const completing = store.complete(context)
	await waitFor(() => harness.calls.completions.length === 1, 'old completion')

	store.abort()
	assert.equal(store.operationId, context.id)
	assert.equal(store.generating, true)
	assert.equal(await store.regenerate(), false)
	assert.equal(await store.editAndRetry('a-user', 'changed'), false)
	assert.equal(await store.send('second question'), false)
	assert.equal(store.operationSerial, context.id)
	assert.equal(harness.calls.completions.length, 1)

	completionGate.resolve()
	await completing
	assert.equal(store.operationId, null)
	assert.equal(store.generating, false)
	assert.equal(store.controller, null)
	assert.equal(harness.calls.completions.length, 1)

	const next = store.beginOperation()
	assert.equal(next.id, context.id + 1)
	store.finishOperation(next)
})

test('openChat detaches old arrays immediately and stale reads cannot overwrite a newer chat', async () => {
	const { store, bMessages, bAttachments, cMessages, cAttachments } = setupStore()
	const oldMessages = store.messages
	const oldAttachments = store.attachments
	const bRead = deferred()
	const cRead = deferred()
	for (const kind of ['messages', 'attachments']) {
		harness.gates.reads.set(`${kind}:B`, bRead)
		harness.gates.reads.set(`${kind}:C`, cRead)
	}

	const openingB = store.openChat('B')
	assert.equal(store.activeId, 'B')
	assert.equal(store.opening, true)
	assert.deepEqual(store.messages, [])
	assert.deepEqual(store.attachments, [])
	assert.notEqual(store.messages, oldMessages)
	assert.notEqual(store.attachments, oldAttachments)
	assert.equal(await store.send('must not start'), false)
	assert.equal(store.operationSerial, 0)

	assert.equal(store.beginOperation(), null)
	assert.equal(store.operationSerial, 0)

	const openingC = store.openChat('C')
	assert.equal(store.activeId, 'C')
	assert.deepEqual(store.messages, [])
	assert.deepEqual(store.attachments, [])
	cRead.resolve()
	await openingC
	assert.deepEqual(plain(store.messages), cMessages)
	assert.deepEqual(plain(store.attachments), cAttachments)

	bRead.resolve()
	await openingB
	assert.equal(store.activeId, 'C')
	assert.equal(store.opening, false)
	assert.deepEqual(plain(store.messages), cMessages)
	assert.deepEqual(plain(store.attachments), cAttachments)
	assert.notDeepEqual(plain(store.messages), bMessages)
	assert.notDeepEqual(plain(store.attachments), bAttachments)
})

test('post-save storage error preserves the persisted final answer', async () => {
	const { store } = setupStore()
	harness.completionContent = 'persisted final'
	harness.errors.storage = new Error('post-save storage failure')

	assert.equal(await store.send('final question'), true)
	await waitFor(
		() => store.operationId === null && harness.calls.finalWrites.length === 1,
		'post-save completion cleanup',
	)

	const final = harness.calls.finalWrites[0]
	assert.equal(final.chat_id, 'A')
	assert.equal(final.content, 'persisted final')
	assert.equal(final.pending, false)
	assert.ok(harness.persisted.messages.some((message) => message.id === final.id && message.content === 'persisted final'))
	assert.ok(store.messages.some((message) => message.id === final.id && message.content === 'persisted final' && !message.pending))
	assert.equal(store.error, 'post-save storage failure')
	assert.equal(harness.calls.deletedMessages.length, 0)
	assert.equal(harness.calls.completions[0].connection.id, 'connection-a')
	assert.equal(harness.calls.completions[0].profile.id, 'profile-a')
})

test('deleting an unrelated chat preserves the active load and operation', async () => {
	const { store, bMessages, bAttachments } = setupStore()
	const bRead = deferred()
	for (const kind of ['messages', 'attachments']) {
		harness.gates.reads.set(`${kind}:B`, bRead)
	}

	const opening = store.openChat('B')
	const serial = store.openSerial
	const deleting = store.deleteChat('C')
	await deleting

	assert.equal(store.activeId, 'B')
	assert.equal(store.openSerial, serial)
	assert.equal(store.opening, true)
	bRead.resolve()
	await opening
	assert.deepEqual(plain(store.messages), bMessages)
	assert.deepEqual(plain(store.attachments), bAttachments)

	const context = store.beginOperation()
	await store.deleteChat('A')
	assert.equal(context.signal.aborted, false)
	assert.equal(store.operationId, context.id)
	store.finishOperation(context)
})

test('title completion during delete cannot resurrect the chat', async () => {
	const { store } = setupStore()
	store.chats.find((chat) => chat.id === 'A').title = ''
	const context = {
		chatId: 'A',
		messages: store.messages,
		attachments: store.attachments,
		connection: { id: 'connection-a' },
		profile: { id: 'profile-a' },
	}
	const titleGate = deferred()
	const deleteGate = deferred()
	harness.gates.title = titleGate
	harness.gates.deleteChat = deleteGate

	const titling = store.maybeGenerateTitle(context)
	await waitFor(() => harness.calls.titles.length === 1, 'title request')
	const deleting = store.deleteChat('A')
	await waitFor(() => harness.calls.deletedChats.length === 1, 'delete start')
	titleGate.resolve()
	await titling

	assert.equal(harness.calls.chatWrites.length, 0)
	deleteGate.resolve()
	await deleting
	assert.equal(store.chats.some((chat) => chat.id === 'A'), false)
	assert.equal(harness.persisted.chats.some((chat) => chat.id === 'A'), false)
})

test('retry actions without a usable profile never delete the existing history', async () => {
	const { store, config } = setupStore()
	const before = plain(store.messages)
	config.profiles = []
	config.connections = []

	assert.equal(await store.regenerate(), false)
	assert.equal(await store.editAndRetry('a-user', 'replacement'), false)
	assert.deepEqual(plain(store.messages), before)
	assert.equal(harness.calls.deletedMessages.length, 0)
	assert.equal(harness.calls.rewrites.length, 0)
	assert.equal(harness.calls.completions.length, 0)
})

test('an imported archive is editable and can be continued with the default profile', async () => {
	const { store } = setupStore()
	harness.handlers.loadArchive = async () => ({
		title: 'Imported chat',
		createdAt: 1000,
		warnings: [],
		messages: [
			{ role: 'user', content: 'old question', ts: 1, attachments: [] },
			{ role: 'assistant', content: 'old answer', ts: 2, attachments: [] },
		],
	})

	const imported = await store.importArchive('Archive/chat.llmchat')
	assert.equal(imported.title, 'Imported chat')
	assert.equal(imported.profile_id, 'profile-a')
	assert.equal(store.activeId, imported.id)
	assert.deepEqual(store.messages.map((message) => message.content), ['old question', 'old answer'])

	harness.completionContent = 'new answer'
	assert.equal(await store.send('new question'), true)
	await waitFor(() => !store.generating && harness.calls.completions.length === 1, 'continued imported chat')
	const history = harness.calls.histories[0].messages
	assert.deepEqual(history.map((message) => message.content), ['old question', 'old answer', 'new question'])
	assert.equal(harness.calls.completions[0].profile.id, 'profile-a')
	assert.equal(store.messages.at(-1).content, 'new answer')
})

test('archive completion during delete cannot resurrect the chat', async () => {
	const { store } = setupStore()
	const archiveGate = deferred()
	const deleteGate = deferred()
	harness.gates.archive = archiveGate
	harness.gates.deleteChat = deleteGate

	const archiving = store.archive()
	await waitFor(() => harness.calls.archives.length === 1, 'archive request')
	const deleting = store.deleteChat('A')
	await waitFor(() => harness.calls.deletedChats.length === 1, 'delete start')
	archiveGate.resolve()
	await archiving

	assert.equal(harness.calls.chatWrites.length, 0)
	deleteGate.resolve()
	await deleting
	assert.equal(store.chats.some((chat) => chat.id === 'A'), false)
	assert.equal(harness.persisted.chats.some((chat) => chat.id === 'A'), false)
})

test('a chat write already in flight is cleaned up after a concurrent delete', async () => {
	const { store } = setupStore()
	const writeGate = deferred()
	harness.gates.chatWrite = writeGate

	const writing = store.touchChatById('A', { title: 'late title' })
	await waitFor(() => harness.calls.chatWrites.length === 1, 'chat write')
	await store.deleteChat('A')
	writeGate.resolve()
	assert.equal(await writing, null)

	assert.equal(store.chats.some((chat) => chat.id === 'A'), false)
	assert.equal(harness.persisted.chats.some((chat) => chat.id === 'A'), false)
	assert.ok(harness.calls.deletedChats.filter((id) => id === 'A').length >= 2)
})

test('MCP and location dialogs follow the profile setting', async () => {
	const names = ['toolIdOf', 'needsApproval', 'prepareToolCall', 'confirmToolCall']
	const saved = Object.fromEntries(names.map((name) => [name, harness.handlers[name]]))
	try {
		for (const name of names) {
			harness.handlers[name] = actualTools[name]
		}
		const store = useChatStore()
		const dialogs = []
		store.requestApproval = async (call, args, required) => {
			dialogs.push({ name: call.function.name, args, required })
			return true
		}
		harness.mcpFunctions.add('mcp_maps_geocode')

		for (const name of ['mcp_maps_geocode', 'get_current_location']) {
			assert.equal(actualTools.needsApproval(name), true)
			const unattended = { id: `${name}-unattended`, function: { name, arguments: '{}' } }
			assert.equal(await store.approveCall(unattended, false), true)
			assert.equal(dialogs.length, 0, `${name} runs without a dialog when approval is off`)

			const confirmed = { id: `${name}-confirmed`, function: { name, arguments: '{}' } }
			assert.equal(await store.approveCall(confirmed, true), true)
			assert.equal(dialogs.length, 1)
			assert.equal(dialogs[0].name, name)
			assert.equal(dialogs[0].required, true)
			dialogs.length = 0
		}
	} finally {
		Object.assign(harness.handlers, saved)
	}
})

test('VM approval follows the profile setting without a separate mandatory dialog', async () => {
	const names = ['toolIdOf', 'needsApproval', 'prepareToolCall', 'confirmToolCall', 'executeTool']
	const saved = Object.fromEntries(names.map((name) => [name, harness.handlers[name]]))
	try {
		for (const name of names) {
			harness.handlers[name] = actualTools[name]
		}
		const executed = []
		const adapter = {
			async prepare(name, args) {
				return {
					request: {
						kind: name,
						file: 'bash',
						args: ['-c', args.script],
						cwd: '/workspace',
						input: '',
						timeoutMs: 30000,
					},
					network: 'off',
					queueLength: 0,
					waiting: false,
				}
			},
			async execute(name, request) {
				executed.push({ name, request })
				return { ok: true, exit_code: 0, duration_ms: 1, cwd: '/workspace' }
			},
		}
		let dialogs = 0
		const store = useChatStore()
		store.requestApproval = async () => {
			dialogs++
			return false
		}
		const call = { id: 'vm-policy', function: { name: 'vm_bash', arguments: '{"script":"true"}' } }

		assert.equal(await store.approveCall(call, false, { vm: adapter }), true)
		const outcome = await actualTools.executeTool(call, ['linux_vm'], { vm: adapter })
		assert.equal(JSON.parse(outcome.content).ok, true)
		assert.equal(executed.length, 1)
		assert.equal(executed[0].request.kind, 'vm_bash')
		assert.equal(dialogs, 0)

		const replay = await actualTools.executeTool(call, ['linux_vm'], { vm: adapter })
		assert.match(replay.content, /tool call is not authorized/)
		assert.equal(executed.length, 1, 'replay cannot execute a second time')

		const denied = { id: 'vm-denied', function: { name: 'vm_bash', arguments: '{"script":"false"}' } }
		assert.equal(await store.approveCall(denied, true, { vm: adapter }), false)
		const deniedOutcome = await actualTools.executeTool(denied, ['linux_vm'], { vm: adapter })
		assert.match(deniedOutcome.content, /tool call is not authorized/)
		assert.equal(executed.length, 1, 'a denied dialog never executes')
		assert.equal(dialogs, 1)
	} finally {
		Object.assign(harness.handlers, saved)
	}
})

test('agent loop forwards operation flag and frozen context to the VM store', async () => {
	const { store, config } = setupStore()
	config.profiles[0].enabled_tools = ['linux_vm', 'nc_vm_bridge']
	harness.vmAllowed = true
	harness.vmBridge = true
	harness.vmAdapter = { prepare: async () => {}, execute: async () => {} }
	const context = store.beginOperation()
	const placeholder = {
		id: 'pending-answer',
		chat_id: 'A',
		role: 'assistant',
		content: '',
		reasoning: '',
		pending: true,
	}
	context.messages.push(placeholder)

	try {
		await store.runAgentLoop({ context, history: [], placeholder, signal: context.signal })
	} finally {
		store.finishOperation(context)
	}

	assert.equal(harness.calls.vmPreparations.length, 1)
	const preparation = harness.calls.vmPreparations[0]
	assert.equal(preparation.profile.id, 'profile-a')
	assert.equal(preparation.options.operation, true)
	assert.equal(preparation.options.signal, context.signal)
	assert.equal(harness.calls.vmAdapters.length, 1)
	const adapter = harness.calls.vmAdapters[0]
	assert.equal(adapter.profile.id, 'profile-a')
	assert.equal(adapter.chatId, 'A')
	assert.equal(adapter.operationId, context.id)
	assert.equal(adapter.profileId, 'profile-a')
	assert.equal(adapter.signal, context.signal)
	assert.equal(harness.calls.toolDefinitions.length, 1)
	assert.equal(harness.calls.toolDefinitions[0].options.vm, true)
	assert.equal(harness.calls.toolDefinitions[0].options.vmBridge, true)
})

/** @return {Error} what streamCompletion throws when the connection drops */
function lostConnection() {
	return Object.assign(new Error('connection lost'), { name: 'LlmError', kind: 'interrupted' })
}

/**
 * @param {object} store chat store
 * @param {object} [patch] fields of the cut-off answer
 * @return {object} the cut-off answer, last in chat A
 */
function cutOffLastAnswer(store, patch = {}) {
	const message = { ...makeMessage('a-assistant', 'A', 'first half ', 'assistant'), reasoning: '', aborted: true, interrupted: true, ...patch }
	store.messages.splice(store.messages.length - 1, 1, message)
	return message
}

test('a lost connection keeps the partial answer', async () => {
	const { store } = setupStore()
	const before = store.messages.length
	harness.partial = 'first half '
	harness.errors.completion = lostConnection()
	await store.complete(store.beginOperation())

	assert.equal(store.messages.length, before + 1)
	const kept = plain(store.messages.at(-1))
	assert.equal(kept.content, 'first half ')
	assert.equal(kept.pending, false)
	assert.equal(kept.aborted, true)
	assert.equal(kept.interrupted, true)
	assert.equal(store.error, 'connection lost')
	assert.deepEqual(harness.calls.finalWrites, [kept])
	assert.equal(store.generating, false)
})

test('a manual stop is not reported as an interruption', async () => {
	const { store } = setupStore()
	harness.partial = 'first half '
	harness.errors.completion = new DOMException('aborted', 'AbortError')
	await store.complete(store.beginOperation())

	assert.equal(store.messages.at(-1).aborted, true)
	assert.equal(store.messages.at(-1).interrupted, undefined)
	assert.equal(store.error, null)
})

test('a failure before the first text leaves no empty answer behind', async () => {
	const { store } = setupStore()
	const before = plain(store.messages)
	harness.errors.completion = lostConnection()
	await store.complete(store.beginOperation())

	assert.deepEqual(plain(store.messages), before)
	assert.equal(harness.calls.finalWrites.length, 0)
	assert.equal(store.error, 'connection lost')
})

test('an answer that cannot be stored stays visible and reports the error', async () => {
	const { store } = setupStore()
	harness.partial = 'answer'
	harness.errors.putMessage = new Error('quota exceeded')
	await store.complete(store.beginOperation())

	assert.equal(store.messages.at(-1).content, 'answer')
	assert.equal(store.messages.at(-1).pending, false)
	assert.equal(store.error, 'quota exceeded')
	assert.equal(store.generating, false)
})

test('continue appends to the same message, without tools and without storing the instruction', async () => {
	const { store, config } = setupStore()
	config.profiles[0].enabled_tools = ['web_search']
	const before = store.messages.length
	cutOffLastAnswer(store, { tool_log: [{ name: 'web_search', summary: 'found' }] })
	harness.partial = 'second half'
	harness.completionContent = 'second half'

	assert.equal(await store.continueAnswer(), true)
	await waitFor(() => !store.generating, 'continued answer')

	assert.equal(store.messages.length, before)
	const merged = plain(store.messages.at(-1))
	assert.equal(merged.id, 'a-assistant')
	assert.equal(merged.content, 'first half second half')
	assert.equal(merged.aborted, undefined)
	assert.equal(merged.interrupted, undefined)
	assert.deepEqual(merged.tool_log, [{ name: 'web_search', summary: 'found' }])
	assert.deepEqual(harness.calls.finalWrites, [merged])

	const [request] = harness.calls.completions
	assert.deepEqual(request.messages.slice(-2).map((message) => message.role), ['assistant', 'user'])
	assert.equal(request.messages.at(-2).content, 'first half ')
	assert.deepEqual(request.profile.enabled_tools, [])
	assert.deepEqual(plain(config.profiles[0].enabled_tools), ['web_search'], 'the profile itself is untouched')
})

test('a second interruption while continuing keeps both parts', async () => {
	const { store } = setupStore()
	cutOffLastAnswer(store)
	harness.partial = 'second '
	harness.errors.completion = lostConnection()
	assert.equal(await store.continueAnswer(), true)
	await waitFor(() => !store.generating, 'interrupted continuation')

	assert.equal(store.messages.at(-1).content, 'first half second ')
	assert.equal(store.messages.at(-1).interrupted, true)
	assert.equal(harness.calls.finalWrites.at(-1).content, 'first half second ')
})

test('switching chats while continuing leaves the stored partial answer alone', async () => {
	const { store, bMessages } = setupStore()
	cutOffLastAnswer(store)
	const gate = deferred()
	harness.gates.completion = gate
	harness.partial = 'late'
	assert.equal(await store.continueAnswer(), true)
	await waitFor(() => harness.calls.completions.length === 1, 'continuation request')

	await store.openChat('B')
	gate.resolve()
	await flush()
	await flush()
	assert.equal(harness.calls.finalWrites.length, 0)
	assert.deepEqual(plain(store.messages), bMessages)
})

test('only a cut-off last answer can be continued', async () => {
	const { store } = setupStore()
	assert.equal(await store.continueAnswer(), false, 'complete answer')
	cutOffLastAnswer(store, { content: '' })
	assert.equal(await store.continueAnswer(), false, 'nothing to continue')
	cutOffLastAnswer(store)
	store.messages.push(makeMessage('a-next', 'A', 'next question'))
	assert.equal(await store.continueAnswer(), false, 'not the last message')
	assert.equal(harness.calls.completions.length, 0)
	assert.equal(store.generating, false)
})

/**
 * A model that searches in every round of the budget (3 in setupStore).
 *
 * @param {...object} finals what it returns once the budget is spent
 * @return {object} store and operation context
 */
function setupToolRun(...finals) {
	const { store } = setupStore()
	harness.definitions = [{ type: 'function', function: { name: 'web_search' } }]
	harness.script = [...[1, 2, 3].map((n) => toolTurn(`search-${n}`)), ...finals]
	const context = store.beginOperation()
	context.messages.push(makeMessage('a-new', 'A', 'a new question'))
	return { store, context }
}

function toolTurn(id) {
	return { toolCalls: [{ id, type: 'function', function: { name: 'web_search', arguments: '{}' } }] }
}

test('the round after the tool budget has no tools and tells the model to answer', async () => {
	const { store, context } = setupToolRun({ content: 'the answer' })
	await store.complete(context)

	assert.equal(harness.calls.completions.length, 4)
	const last = harness.calls.completions[3]
	assert.equal(last.tools, undefined)
	assert.equal(last.messages.at(-1).role, 'tool')
	assert.match(last.messages.at(-1).content, /^result of search-3\n\n.*no more tool calls/s)
	// only the final request carries the note
	assert.ok(harness.calls.completions.slice(0, 3)
		.every((call) => !JSON.stringify(call.messages).includes('no more tool calls')))
	assert.equal(harness.calls.finalWrites.at(-1).content, 'the answer')
})

test('tool calls after the budget are not executed, and the model is asked once more', async () => {
	const { store, context } = setupToolRun(toolTurn('search-4'), { content: 'the answer' })
	await store.complete(context)

	assert.deepEqual(harness.executed, ['search-1', 'search-2', 'search-3'])
	assert.equal(harness.calls.completions.length, 5)
	assert.equal(harness.calls.completions[4].tools, undefined)
	assert.match(harness.calls.completions[4].profile.system_prompt, /^prompt-a\n\n.*no more tool calls/s)
	const final = harness.calls.finalWrites.at(-1)
	assert.equal(final.content, 'the answer')
	assert.equal(final.tool_log.length, 3)
})

test('text next to a tool call after the budget is the answer', async () => {
	const { store, context } = setupToolRun({ ...toolTurn('search-4'), content: 'the answer' })
	await store.complete(context)

	assert.equal(harness.calls.completions.length, 4)
	assert.equal(harness.calls.finalWrites.at(-1).content, 'the answer')
})

test('an empty reply inside the budget is asked again as well', async () => {
	const { store } = setupStore()
	harness.definitions = [{ type: 'function', function: { name: 'web_search' } }]
	harness.script = [toolTurn('search-1'), { reasoning: 'hm' }, { content: 'the answer' }]
	await store.complete(store.beginOperation())

	assert.equal(harness.calls.completions.length, 3)
	assert.equal(harness.calls.finalWrites.at(-1).content, 'the answer')
})

test('a reply cut off by the token limit is not asked again', async () => {
	const { store, context } = setupToolRun({ reasoning: 'long', finishReason: 'length' })
	await store.complete(context)

	assert.equal(harness.calls.completions.length, 4)
	assert.equal(harness.calls.finalWrites.at(-1).empty_reason, 'length')
})

test('an answer that stays empty is kept for display but never sent again', async () => {
	const { store, context } = setupToolRun({ reasoning: 'hm' }, { reasoning: 'hm' })
	await store.complete(context)

	assert.equal(harness.calls.completions.length, 5)
	const empty = store.messages.at(-1)
	assert.equal(empty.content, '')
	assert.equal(empty.empty_reason, 'stop')
	assert.equal(empty.tool_log.length, 3)

	harness.script = []
	await store.send('?')
	await waitFor(() => store.messages.at(-1).content === 'answer', 'the follow-up answer')
	const sent = harness.calls.completions.at(-1).messages
	assert.ok(sent.every((message) => message.role !== 'assistant' || message.content))
	assert.equal(sent.at(-1).content, '?')
})
