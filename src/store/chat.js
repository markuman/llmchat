/**
 * Chat state. Everything lives in IndexedDB; the server is never involved
 * except for archiving.
 */

import { showError, showSuccess, showWarning } from '@nextcloud/dialogs'
import { t } from '@nextcloud/l10n'
import { defineStore } from 'pinia'
import { markRaw } from 'vue'
import { api } from '../services/api.js'
import { archiveChat, archiveSlug, loadArchive } from '../services/archive.js'
import { toApiHistory } from '../services/attachmentContent.js'
import { MAX_ATTACHMENTS } from '../services/attachments.js'
import * as db from '../services/db.js'
import {
	estimateTokens,
	generateTitle,
	splitThink,
	streamCompletion,
} from '../services/llm.js'
import * as mcp from '../services/mcp.js'
import { messageText, parseMemoryCommand } from '../services/memory.js'
import { readFile } from '../services/nextcloud.js'
import {
	confirmToolCall,
	executeTool,
	needsApproval,
	prepareToolCall,
	toolDefinitionsFor,
	toolIdOf,
} from '../services/tools.js'
import { useConfigStore } from './config.js'
import { useMemoryStore } from './memory.js'
import { useVmStore } from './vm.js'

export { archiveChat }

const DAY = 24 * 60 * 60 * 1000

/**
 * Whether a message is part of the conversation the model sees. Memory notes
 * (/remember, /forget — 3.0.0) are shown in the chat but are a conversation
 * with the memory, not with the model.
 *
 * @param {object} message chat message
 * @return {boolean} goes to the model
 */
function isConversation(message) {
	// An assistant message without text says nothing to the model, and strict
	// backends (Mistral) reject the whole request because of it. Checked here
	// rather than when saving, so chats that already contain one work again.
	return message.role === 'user'
		|| (message.role === 'assistant' && String(message.content ?? '').trim() !== '')
}

/**
 * How often one answer may stop to ask (issue #15). Two, not one: the first
 * round of answers can legitimately reveal that something else was ambiguous
 * too. Beyond that it is an interrogation, not a clarification.
 */
const MAX_ASK_USER_CALLS = 2
const VM_TOOL_NAMES = new Set(['vm_exec', 'vm_bash', 'vm_import_file', 'vm_export_file'])

/**
 * Appends the skill catalogue to a profile's system prompt (issue #17).
 *
 * After the user's own instructions, not before: a profile that says "answer
 * only in French" should not have that softened by a paragraph about tools
 * appearing above it. `buildPayload` sends no system message at all when the
 * prompt is empty, so a profile without one gets the catalogue as its whole
 * system prompt, which is exactly right.
 *
 * @param {string|null} systemPrompt the profile's own prompt
 * @param {string} catalogue one line per skill
 * @return {string} combined prompt
 */
function withSkillCatalogue(systemPrompt, catalogue) {
	return appendToPrompt(systemPrompt, catalogue)
}

/**
 * @param {string|null} systemPrompt what is there so far
 * @param {string} section what goes after it
 * @return {string} combined prompt
 */
function appendToPrompt(systemPrompt, section) {
	const own = (systemPrompt ?? '').trim()

	return own === '' ? section : `${own}\n\n${section}`
}

/**
 * What MCP servers say about their own tools in `initialize` (issue #11).
 *
 * Worth the tokens: it is where a server puts the things a tool description
 * has no room for — "a missing warning means missing data, not easy
 * terrain". Labelled with the server it came from, since it is that
 * server's text and not the user's.
 *
 * @param {Array} instructions `{server, text}` from mcp.definitionsFor()
 * @return {string} a prompt section, or an empty string
 */
function mcpInstructionsSection(instructions) {
	if (instructions.length === 0) {
		return ''
	}

	return instructions
		.map(({ server, text }) => `Instructions from the MCP server "${server.name}" `
			+ `(its tools are prefixed mcp_${server.slug}_):\n${text}`)
		.join('\n\n')
}

/**
 * States in which a server cannot answer before the user did something in
 * the settings — asking it anyway would only cost a round trip to hear so.
 */
const MCP_UNUSABLE_STATES = {
	needs_token: 'no token stored',
	needs_auth: 'not signed in',
	needs_client_id: 'needs a client id',
}

/** Sent along when a cut-off answer is continued; never stored, never shown. */
const CONTINUE_PROMPT = 'Your previous answer was cut off. Continue exactly where it stopped. '
	+ 'Do not repeat anything and do not add an introduction.'

/** Sent along once tools are no longer offered; never stored, never shown. */
const ANSWER_PROMPT = 'There are no more tool calls available for this answer. '
	+ 'Do not request any. Answer the user now with what you have, '
	+ 'and say so if something could not be found.'

/**
 * Puts ANSWER_PROMPT at the end of the last tool result. Not a message of its
 * own: a user turn directly after a tool turn is not valid everywhere.
 *
 * @param {Array} messages working copy of the agent loop
 * @return {Array} copy with the note, unchanged without a tool result
 */
function withAnswerPrompt(messages) {
	const index = messages.findLastIndex((message) => message.role === 'tool')

	return messages.map((message, i) => (i === index
		? { ...message, content: `${message.content}\n\n${ANSWER_PROMPT}` }
		: message))
}

export const useChatStore = defineStore('chat', {
	state: () => ({
		chats: [],
		messages: [],
		attachments: [],
		activeId: null,
		loading: true,
		generating: false,
		/** Set synchronously before the first await of send/edit/regenerate. */
		operationId: null,
		operationSerial: 0,
		operationChatId: null,
		/** True while a chat transition owns the visible history arrays. */
		opening: false,
		deletedChatIds: [],
		/** Guards against two openChat() reads resolving out of order. */
		openSerial: 0,
		error: null,
		storageWarning: null,
		/** markRaw'ed on assignment: fetch rejects a reactive proxy of AbortSignal */
		controller: null,
		/**
		 * Set while the agent loop waits for the user to approve a tool call:
		 * `{name, args, resolve}`. The resolver is markRaw'ed — a reactive
		 * proxy of a function is still callable, but there is no reason to
		 * track it.
		 */
		pendingApproval: null,
		/**
		 * Set while the agent loop waits for the user to answer an `ask_user`
		 * call (issue #15): `{questions, resolve}`. Same shape and the same
		 * markRaw reasoning as `pendingApproval`, but a separate slot — a
		 * model can ask a question about a call that is itself awaiting
		 * approval, and one field would then lose one of the two.
		 */
		pendingQuestions: null,
		/**
		 * Chat search (issue #6). `token` guards against a slow scan for an
		 * older query overwriting the results of a newer one.
		 */
		search: {
			query: '',
			running: false,
			hits: [],
			token: 0,
		},
		/** Message the search jumped to; ChatView scrolls to it and flashes it. */
		highlightId: null,
		/**
		 * Text to drop into the composer of the next chat (issue #20).
		 *
		 * A field rather than a prop, because whoever sets it — the Files
		 * action arriving as a URL parameter, today — is nowhere near the
		 * composer component. The composer takes it and clears it, so it
		 * applies exactly once.
		 */
		pendingPrompt: '',
		/**
		 * Message ids whose recap runs in this page load (3.0.0). A stored
		 * "dreaming" that is not in here was interrupted by a reload.
		 */
		liveRecaps: [],
	}),

	getters: {
		activeChat: (state) => state.chats.find((c) => c.id === state.activeId) ?? null,

		activeProfile() {
			const config = useConfigStore()
			const chat = this.activeChat

			return (chat && config.profileById(chat.profile_id)) ?? config.defaultProfile
		},

		activeConnection() {
			const config = useConfigStore()
			const profile = this.activeProfile

			return profile ? config.connectionById(profile.connection_id) : null
		},

		contextTokens() {
			return estimateTokens(
				this.messages.filter(isConversation),
				this.attachments,
				this.activeProfile?.vision === true,
			)
		},

		/**
		 * Grouped for the sidebar: today / this week / older (spec §5).
		 *
		 */
		groupedChats: (state) => {
			const now = Date.now()
			const startOfToday = new Date().setHours(0, 0, 0, 0)
			const weekAgo = now - 7 * DAY

			const groups = [
				{ id: 'today', label: t('llmchat', 'Today'), chats: [] },
				{ id: 'week', label: t('llmchat', 'This week'), chats: [] },
				{ id: 'older', label: t('llmchat', 'Older'), chats: [] },
			]

			state.chats.forEach((chat) => {
				const ts = chat.updated_at ?? chat.created_at ?? 0
				if (ts >= startOfToday) {
					groups[0].chats.push(chat)
				} else if (ts >= weekAgo) {
					groups[1].chats.push(chat)
				} else {
					groups[2].chats.push(chat)
				}
			})

			return groups.filter((group) => group.chats.length > 0)
		},

		searchActive: (state) => state.search.query.trim() !== '',

		searchTerms: (state) => state.search.query.toLowerCase().split(/\s+/).filter(Boolean),

		/**
		 * Hits grouped per chat, newest chat first. A chat whose *title*
		 * matches shows up even when none of its messages do — that is how
		 * people look for a conversation they already named.
		 *
		 */
		searchResults(state) {
			const terms = this.searchTerms
			const groups = new Map()

			const groupFor = (chat) => {
				if (!groups.has(chat.id)) {
					groups.set(chat.id, { chat, hits: [], titleMatch: false })
				}

				return groups.get(chat.id)
			}

			state.chats.forEach((chat) => {
				const title = (chat.title ?? '').toLowerCase()
				if (terms.length > 0 && terms.every((term) => title.includes(term))) {
					groupFor(chat).titleMatch = true
				}
			})

			state.search.hits.forEach((hit) => {
				const chat = state.chats.find((c) => c.id === hit.chat_id)
				// messages of a deleted chat cannot happen, but a stale hit list
				// during a delete can
				if (chat) {
					groupFor(chat).hits.push(hit)
				}
			})

			return [...groups.values()]
				.map((group) => ({
					...group,
					hits: [...group.hits].sort((a, b) => a.ts - b.ts),
				}))
				.sort((a, b) => (b.chat.updated_at ?? 0) - (a.chat.updated_at ?? 0))
		},
	},

	actions: {
		/**
		 * Captures everything an answer may use before its first await. The
		 * history arrays stay referenced by the operation even after openChat()
		 * replaces the visible arrays, so a late result cannot enter another chat.
		 *
		 * @return {object|null} fixed operation context, or null while busy/transitioning
		 */
		beginOperation() {
			if (this.opening || this.operationId !== null || this.generating) {
				return null
			}
			const config = useConfigStore()
			const chat = this.activeChat
			const profile = (chat && config.profileById(chat.profile_id)) ?? config.defaultProfile
			const controller = markRaw(new AbortController())
			const id = ++this.operationSerial

			this.operationId = id
			this.operationChatId = chat?.id ?? null
			this.generating = true
			this.controller = controller

			return {
				id,
				chatId: chat?.id ?? null,
				profile,
				connection: profile ? config.connectionById(profile.connection_id) : null,
				messages: this.messages,
				attachments: this.attachments,
				controller,
				signal: controller.signal,
			}
		},

		/** @param {object} context operation context */
		isOperationCurrent(context) {
			return this.operationId === context.id && !context.signal.aborted
				&& !this.deletedChatIds.includes(context.chatId)
		},

		/**
		 * Manual stop may still persist a partial answer, but an invalidated or
		 * deleted chat may not receive late writes.
		 *
		 * @param {object} context operation context
		 */
		canWriteOperation(context) {
			return this.operationId === context.id && !this.deletedChatIds.includes(context.chatId)
		},

		/** @param {object} context operation context */
		finishOperation(context) {
			if (this.operationId !== context.id) {
				return
			}
			useVmStore().setApprovalPending(false)
			useVmStore().abortOperation(context.chatId, context.id)
			this.operationId = null
			this.operationChatId = null
			this.generating = false
			this.controller = null
			this.pendingApproval = null
			this.pendingQuestions = null
		},

		/**
		 * Creates the chat for an operation that started without an active chat.
		 *
		 * @param {object} context operation context
		 * @return {Promise<object>} captured chat
		 */
		async ensureOperationChat(context) {
			if (context.chatId) {
				return this.chats.find((chat) => chat.id === context.chatId && !this.deletedChatIds.includes(chat.id))
			}

			const chat = await db.createChat({ profileId: context.profile?.id ?? null })
			if (!this.isOperationCurrent(context) || this.opening) {
				// The user changed chats or wiped history while the create was in
				// flight. Do not leave a ghost chat or attach later messages to it.
				await db.deleteChat(chat.id).catch(() => {})
				return null
			}
			context.chatId = chat.id
			this.operationChatId = chat.id
			this.chats = [chat, ...this.chats.filter((entry) => entry.id !== chat.id)]
			if (this.activeId === null) {
				this.activeId = chat.id
				this.messages = context.messages
				this.attachments = context.attachments
			}
			return chat
		},

		/**
		 * Writes a chat only while its id is not tombstoned. A delete may start
		 * while IndexedDB is writing; in that case remove a possibly resurrected
		 * record again and never update the visible chat list.
		 *
		 * @param {object} chat complete chat record
		 * @param {object} options write options
		 * @param {boolean} options.moveToFront move the updated chat to the top
		 * @return {Promise<object|null>} stored chat, or null when deleted/missing
		 */
		async writeChat(chat, { moveToFront = false } = {}) {
			const chatId = chat.id
			if (this.deletedChatIds.includes(chatId)) {
				return null
			}

			const stored = await db.putChat(chat)
			if (this.deletedChatIds.includes(chatId)) {
				// The write transaction may have been queued behind the delete.
				// Do not let that late write resurrect the chat after a reload.
				await db.deleteChat(chatId)
				return null
			}

			const index = this.chats.findIndex((entry) => entry.id === chatId)
			if (index === -1) {
				return null
			}
			this.chats.splice(index, 1)
			if (moveToFront) {
				this.chats = [stored, ...this.chats]
			} else {
				this.chats.splice(index, 0, stored)
			}
			return stored
		},

		/**
		 * @param {string} chatId captured chat id
		 * @param {object} patch fields to update
		 */
		async touchChatById(chatId, patch = {}) {
			const chat = this.chats.find((entry) => entry.id === chatId)
			if (!chat || this.deletedChatIds.includes(chatId)) {
				return null
			}

			return this.writeChat(
				{ ...chat, ...patch, updated_at: Date.now() },
				{ moveToFront: true },
			)
		},

		/**
		 * @param {object} [options] startup options
		 * @param {string} [options.prompt] text to open a fresh chat with
		 *   (issue #20). Anything else opens the most recent chat as usual.
		 * @param {string} [options.archive] .llmchat file to import and open
		 */
		async init({ prompt = '', archive = '' } = {}) {
			this.loading = true
			try {
				this.chats = await db.listChats()

				if (archive) {
					await this.importArchive(archive)
				} else if (prompt) {
					// A new chat, not the last one: arriving from a file is a
					// new question, and appending it to whatever conversation
					// happened to be open last would be a surprise — worse,
					// a silent one, since the old messages are still context.
					this.pendingPrompt = prompt
					await this.newChat()
				} else if (this.chats.length > 0) {
					await this.openChat(this.chats[0].id)
				}

				await this.checkStorage()
			} catch (error) {
				this.error = error.message
			} finally {
				this.loading = false
			}
		},

		/**
		 * Hands the pending prompt to whoever asks first, once (issue #20).
		 *
		 * @return {string} the text, or an empty string
		 */
		takePendingPrompt() {
			const prompt = this.pendingPrompt
			this.pendingPrompt = ''

			return prompt
		},

		async checkStorage() {
			const estimate = await db.storageEstimate()
			if (estimate && estimate.ratio > 0.8) {
				this.storageWarning = t(
					'llmchat',
					'Local storage is {percent}% full. Archive or delete old chats.',
					{ percent: Math.round(estimate.ratio * 100) },
				)
			} else {
				this.storageWarning = null
			}
		},

		/**
		 * @param {string} id chat to open
		 * @param {object} options open options
		 * @param {string|null} options.highlight marks a message for the view
		 *   to scroll to; set it here rather than afterwards so the view does
		 *   not first jump to the bottom and then to the message
		 */
		async openChat(id, { highlight = null } = {}) {
			const serial = ++this.openSerial
			this.opening = true
			this.abort({ invalidate: true })
			this.highlightId = null
			this.activeId = id
			// Detach synchronously: no new operation may capture the old arrays
			// together with the new chat id while the read is in flight.
			this.messages = []
			this.attachments = []

			try {
				const [messages, attachments] = await Promise.all([
					db.listMessages(id),
					db.listAttachments(id),
				])
				if (serial !== this.openSerial || this.activeId !== id) {
					return
				}
				this.messages = messages
				this.attachments = attachments
				this.highlightId = highlight
			} catch (error) {
				if (serial === this.openSerial && this.activeId === id) {
					this.activeId = null
					this.error = error.message
				}
			} finally {
				if (serial === this.openSerial) {
					this.opening = false
				}
			}
		},

		/**
		 * Runs a search over the local history. Callers debounce.
		 *
		 * @param {string} query whitespace-separated terms
		 */
		async runSearch(query) {
			this.search.query = query

			if (query.trim() === '') {
				this.search.hits = []
				this.search.running = false

				return
			}

			const token = ++this.search.token
			this.search.running = true

			try {
				const hits = await db.searchMessages(query)
				// a later query already started — its results win
				if (token === this.search.token) {
					this.search.hits = hits
				}
			} catch (error) {
				if (token === this.search.token) {
					this.search.hits = []
					this.error = error.message
				}
			} finally {
				if (token === this.search.token) {
					this.search.running = false
				}
			}
		},

		clearSearch() {
			this.search.token++
			this.search.query = ''
			this.search.hits = []
			this.search.running = false
		},

		/**
		 * Opens the chat a hit belongs to and marks the message so the view can
		 * scroll to it.
		 *
		 * @param {object} hit entry from `searchResults`
		 */
		async openHit(hit) {
			const target = hit.message_id ?? null

			if (hit.chat_id !== this.activeId) {
				await this.openChat(hit.chat_id, { highlight: target })
				return
			}

			// clicking the same hit twice must flash again, and a watcher does
			// not fire when the value ends up unchanged — so drop it first and
			// let the current tick flush
			if (this.highlightId === target) {
				this.highlightId = null
				await new Promise((resolve) => setTimeout(resolve, 0))
			}

			this.highlightId = target
		},

		async newChat() {
			const config = useConfigStore()
			const serial = ++this.openSerial
			this.opening = true
			this.abort({ invalidate: true })
			this.clearSearch()
			this.activeId = null
			this.messages = []
			this.attachments = []

			try {
				const chat = await db.createChat({ profileId: config.defaultProfile?.id ?? null })
				if (serial !== this.openSerial) {
					await db.deleteChat(chat.id).catch(() => {})
					return null
				}
				this.chats = [chat, ...this.chats]
				this.activeId = chat.id
				return chat
			} finally {
				if (serial === this.openSerial) {
					this.opening = false
				}
			}
		},

		async ensureChat() {
			return this.activeChat ?? await this.newChat()
		},

		async touchChat(patch = {}) {
			return this.activeId ? this.touchChatById(this.activeId, patch) : null
		},

		async renameChat(title) {
			await this.touchChat({ title: title.trim().slice(0, 200) })
		},

		async setProfile(profileId) {
			await this.touchChat({ profile_id: profileId })
		},

		async deleteChat(id) {
			// Deleting an unrelated chat must not invalidate the active load or
			// abort its operation. Only the affected chat owns a transition.
			const affectsCurrent = this.activeId === id || this.operationChatId === id
			const serial = affectsCurrent ? ++this.openSerial : this.openSerial
			if (affectsCurrent) {
				this.opening = true
				this.abort({ invalidate: true })
			}
			if (!this.deletedChatIds.includes(id)) {
				this.deletedChatIds.push(id)
			}
			if (this.activeId === id) {
				this.activeId = null
				this.messages = []
				this.attachments = []
			}

			try {
				await db.deleteChat(id)
				this.chats = this.chats.filter((chat) => chat.id !== id)
				this.attachments = this.attachments.filter((attachment) => attachment.chat_id !== id)
				this.search.hits = this.search.hits.filter((hit) => hit.chat_id !== id)
				if (affectsCurrent && serial === this.openSerial && this.activeId === null && this.chats.length > 0) {
					await this.openChat(this.chats[0].id)
				}
			} finally {
				if (affectsCurrent && serial === this.openSerial) {
					this.opening = false
				}
			}
		},

		/**
		 * Deletes every chat in this browser. Archived files are untouched —
		 * they live on the server, this only clears the local history, which
		 * is per device anyway.
		 *
		 * @return {Promise<number>} how many chats were deleted
		 */
		async deleteAllChats() {
			const count = this.chats.length
			const serial = ++this.openSerial
			this.opening = true
			this.deletedChatIds.push(...this.chats.map((chat) => chat.id))

			// the in-memory state goes before the abort, not after: the
			// aborted answer's catch keeps a partial answer via putMessage,
			// and an in-flight title looks its chat up in this.chats —
			// with the state gone first, neither finds anything to write
			// into. Aborting first would also race the clear transaction
			// and could leave an orphaned message behind.
			this.clearSearch()
			this.chats = []
			this.activeId = null
			this.messages = []
			this.attachments = []
			this.highlightId = null
			this.abort({ invalidate: true })

			try {
				await db.deleteAllChats()
				await this.checkStorage()
				return count
			} finally {
				if (serial === this.openSerial) {
					this.opening = false
				}
			}
		},

		abort({ invalidate = false } = {}) {
			const operationId = this.operationId
			const chatId = this.operationChatId
			if (operationId !== null) {
				// Cancel only this operation's finite VM jobs. The shared kernel,
				// workspace and interactive pty deliberately keep running.
				useVmStore().abortOperation(chatId, operationId)
			}
			// A manual stop keeps the operation id until its finally. Chat
			// transitions invalidate immediately and detach their arrays themselves.
			if (invalidate) {
				this.operationId = null
				this.operationChatId = null
			}
			// release anything waiting on the user first, otherwise the loop
			// stays parked on a promise that nobody will ever resolve
			this.resolveApproval(false)
			this.resolveQuestions(null)
			this.controller?.abort()
			if (invalidate) {
				this.controller = null
				this.generating = false
			}
		},

		/**
		 * Sends a user message and streams the answer. Prepared attachment
		 * records and the message are written in one IndexedDB transaction.
		 *
		 * @param {string} text user input; empty is allowed with attachments
		 * @param {Array<object>} files prepared attachment records
		 * @return {Promise<boolean>} whether a message or memory command was accepted
		 */
		async send(text, files = []) {
			const content = text.trim()
			if ((content === '' && files.length === 0) || this.generating || this.operationId !== null || this.opening) {
				return false
			}
			if (files.length > MAX_ATTACHMENTS) {
				showWarning(t('llmchat', 'maximal 5 anhänge pro nachricht'))
				return false
			}

			const command = parseMemoryCommand(content)
			if (command) {
				if (files.length > 0) {
					showWarning(t('llmchat', 'anhänge können nicht zusammen mit einem memory-befehl gesendet werden'))
					return false
				}
				return this.memoryCommand(content, command)
			}

			const context = this.beginOperation()
			try {
				const chat = await this.ensureOperationChat(context)
				if (!chat) {
					if (this.isOperationCurrent(context)) {
						throw new Error(t('llmchat', 'Der chat wurde zwischenzeitlich gelöscht.'))
					}
					this.finishOperation(context)
					return false
				}
				if (!this.isOperationCurrent(context)) {
					this.finishOperation(context)
					return false
				}

				const message = {
					id: db.uid(),
					chat_id: context.chatId,
					role: 'user',
					content,
					attachments: files.map((file) => file.id),
					ts: Date.now(),
				}
				const records = files.map((file) => ({
					...file,
					chat_id: context.chatId,
					message_id: message.id,
				}))

				await db.putMessageWithAttachments(message, records)
				if (!this.canWriteOperation(context)) {
					this.finishOperation(context)
					return false
				}
				// These are the operation's own arrays. If openChat() replaced the
				// visible arrays meanwhile, they are detached and cannot leak into it.
				context.messages.push(message)
				context.attachments.push(...records)
				if (!this.isOperationCurrent(context)) {
					this.finishOperation(context)
					return true
				}

				this.complete(context).catch((error) => {
					if (this.isOperationCurrent(context) && this.activeId === context.chatId) {
						this.error = error.message
					}
				})
				return true
			} catch (error) {
				this.finishOperation(context)
				throw error
			}
		},

		/**
		 * Regenerates the last assistant answer (spec §5).
		 *
		 * With a profile id, the answer is produced by that profile — and the
		 * chat switches to it for good. Anything else would be a hidden mode:
		 * the composer would still show the old profile while the next message
		 * silently went somewhere else.
		 *
		 * @param {number|null} profileId profile to answer with, or null for the current one
		 * @return {Promise<boolean>} whether regeneration started
		 */
		async regenerate(profileId = null) {
			if (this.generating || this.operationId !== null || this.opening || !this.activeId) {
				return false
			}

			const context = this.beginOperation()
			try {
				if (profileId && profileId !== this.activeChat?.profile_id) {
					const config = useConfigStore()
					const profile = config.profileById(profileId)
					if (!profile) {
						this.finishOperation(context)
						return false
					}
					context.profile = profile
					context.connection = config.connectionById(profile.connection_id)
					if (!context.connection) {
						this.error = t('llmchat', 'No usable profile — set up a connection and a profile first.')
						this.finishOperation(context)
						return false
					}
					await this.touchChatById(context.chatId, { profile_id: profileId })
				}
				if (!context.profile || !context.connection) {
					this.error = t('llmchat', 'No usable profile — set up a connection and a profile first.')
					this.finishOperation(context)
					return false
				}
				if (!this.isOperationCurrent(context)) {
					this.finishOperation(context)
					return false
				}

				const lastAssistant = [...context.messages].reverse().find((message) => message.role === 'assistant')
				if (lastAssistant) {
					await db.deleteMessages([lastAssistant.id])
					if (!this.isOperationCurrent(context)) {
						this.finishOperation(context)
						return false
					}
					const index = context.messages.findIndex((message) => message.id === lastAssistant.id)
					if (index !== -1) {
						context.messages.splice(index, 1)
					}
				}

				this.complete(context).catch((error) => {
					if (this.isOperationCurrent(context) && this.activeId === context.chatId) {
						this.error = error.message
					}
				})
				return true
			} catch (error) {
				if (this.isOperationCurrent(context) && this.activeId === context.chatId) {
					this.error = error.message
				}
				this.finishOperation(context)
				return false
			}
		},

		/**
		 * Continues the last answer after a lost connection or a manual stop.
		 * The new text is appended to the same message.
		 *
		 * Runs without tools: a tool round clears the text shown so far, which
		 * here is the text to be saved. The results of earlier tool calls are
		 * not part of the chat and therefore not available either.
		 *
		 * @return {Promise<boolean>} whether a completion was started
		 */
		async continueAnswer() {
			const message = this.messages[this.messages.length - 1]
			if (this.generating || this.operationId !== null || this.opening || !this.activeId
				|| message?.role !== 'assistant' || !message.aborted || !message.content) {
				return false
			}

			const context = this.beginOperation()
			if (context.profile) {
				context.profile = { ...context.profile, enabled_tools: [] }
			}
			this.complete(context, { resume: { ...message } }).catch((error) => {
				if (this.isOperationCurrent(context) && this.activeId === context.chatId) {
					this.error = error.message
				}
			})
			return true
		},

		/**
		 * Edits a user message and drops everything after it, then regenerates
		 * ("edit & retry from here", spec §5). Attachments stay unless their ids
		 * are explicitly removed from attachmentIds.
		 *
		 * @param {string} messageId message to edit
		 * @param {string} newContent replacement text
		 * @param {Array<string>|null} attachmentIds attachment ids to keep
		 * @return {Promise<boolean>} whether the edit was persisted
		 */
		async editAndRetry(messageId, newContent, attachmentIds = null) {
			if (this.generating || this.operationId !== null || this.opening || !this.activeId) {
				return false
			}

			const context = this.beginOperation()
			if (!context.profile || !context.connection) {
				this.error = t('llmchat', 'No usable profile — set up a connection and a profile first.')
				this.finishOperation(context)
				return false
			}
			try {
				const index = context.messages.findIndex((message) => message.id === messageId)
				if (index === -1) {
					this.finishOperation(context)
					return false
				}

				const original = context.messages[index]
				const keptIds = attachmentIds ?? original.attachments ?? []
				const content = newContent.trim()
				if (content === '' && keptIds.length === 0) {
					this.finishOperation(context)
					return false
				}
				const removedIds = (original.attachments ?? []).filter((id) => !keptIds.includes(id))
				const tailIds = context.messages.slice(index + 1).map((message) => message.id)
				const edited = { ...original, content, attachments: keptIds }
				await db.rewriteMessage(edited, {
					deleteMessageIds: tailIds,
					deleteAttachmentIds: removedIds,
				})
				if (!this.canWriteOperation(context)) {
					this.finishOperation(context)
					return false
				}

				context.messages.splice(index, context.messages.length - index, edited)
				const keptAttachments = context.attachments.filter((attachment) => !removedIds.includes(attachment.id)
					&& !tailIds.includes(attachment.message_id))
				context.attachments.splice(0, context.attachments.length, ...keptAttachments)
				if (!this.isOperationCurrent(context)) {
					this.finishOperation(context)
					return true
				}

				this.complete(context).catch((error) => {
					if (this.isOperationCurrent(context) && this.activeId === context.chatId) {
						this.error = error.message
					}
				})
				return true
			} catch (error) {
				this.finishOperation(context)
				throw error
			}
		},

		/**
		 * @param {object} context fixed operation context
		 * @param {object} [options] completion options
		 * @param {object|null} [options.resume] cut-off answer to continue in place
		 */
		async complete(context, { resume = null } = {}) {
			const config = useConfigStore()
			const { profile, connection, chatId } = context

			if (!this.isOperationCurrent(context)) {
				this.finishOperation(context)
				return
			}
			if (!profile || !connection) {
				if (this.isOperationCurrent(context) && this.activeId === chatId) {
					this.error = t('llmchat', 'No usable profile — set up a connection and a profile first.')
				}
				this.finishOperation(context)
				return
			}

			if (config.reloadRequired) {
				if (this.isOperationCurrent(context) && this.activeId === chatId) {
					this.error = t('llmchat', 'A new address was configured. Reload the page before chatting.')
				}
				this.finishOperation(context)
				return
			}

			if (this.isOperationCurrent(context) && this.activeId === chatId) {
				this.error = null
			}
			const signal = context.signal
			const placeholder = resume
				? { ...resume, model: profile.model, pending: true, aborted: undefined, interrupted: undefined }
				: {
						id: db.uid(),
						chat_id: chatId,
						role: 'assistant',
						content: '',
						reasoning: '',
						model: profile.model,
						ts: Date.now(),
						pending: true,
					}
			if (resume) {
				// Only in memory. The stored copy stays the cut-off answer until
				// the new one is complete.
				const index = context.messages.findIndex((message) => message.id === resume.id)
				context.messages.splice(index, 1, placeholder)
			} else {
				context.messages.push(placeholder)
			}

			const sourceMessages = context.messages
				.filter((message) => !message.pending && isConversation(message))
			const memoryProfile = config.memoryProfileFor(profile)
			let persisted = false

			try {
				// Only this main history gets attachments. Title, recap, compact and
				// other side calls continue to receive plain text elsewhere.
				const history = await toApiHistory(
					resume ? [...sourceMessages, resume] : sourceMessages,
					context.attachments,
					{ vision: profile.vision === true },
				)
				if (resume) {
					history.push({ role: 'user', content: CONTINUE_PROMPT })
				}
				if (!this.isOperationCurrent(context)) {
					throw new DOMException('aborted', 'AbortError')
				}
				const memorySnapshot = memoryProfile
					? await useMemoryStore().snapshotFor(chatId, memoryProfile, profile)
					: null
				if (!this.isOperationCurrent(context)) {
					throw new DOMException('aborted', 'AbortError')
				}

				const result = await this.runAgentLoop({
					context,
					history,
					placeholder,
					signal,
					memorySection: memorySnapshot?.section ?? '',
				})
				if (!this.isOperationCurrent(context)) {
					throw new DOMException('aborted', 'AbortError')
				}

				// backends that use inline <think> instead of a separate field
				const split = splitThink(result.content)
				const target = context.messages.find((message) => message.id === placeholder.id)
				const final = {
					...placeholder,
					content: (resume?.content ?? '') + (split.content || result.content),
					reasoning: [target?.reasoning ?? '', split.reasoning].filter(Boolean).join('\n').trim(),
					tool_log: target?.tool_log?.length ? target.tool_log : undefined,
					usage: result.usage ?? null,
					pending: false,
				}
				if (final.content.trim() === '') {
					// kept for its tool log and reasoning; ChatMessage says why
					// there is no text, isConversation() keeps it from the model
					final.empty_reason = result.finishReason ?? 'unknown'
				}

				if (!this.canWriteOperation(context)) {
					throw new DOMException('aborted', 'AbortError')
				}
				await db.putMessage(final)
				persisted = true
				const index = context.messages.findIndex((message) => message.id === placeholder.id)
				if (index !== -1) {
					context.messages.splice(index, 1, final)
				}
				if (!this.isOperationCurrent(context)) {
					return
				}

				await this.touchChatById(chatId)
				if (this.isOperationCurrent(context)) {
					await this.maybeGenerateTitle(context)
				}

				// not awaited: recap runs next to the chat, the next message
				// does not wait for the memory to be written
				if (this.isOperationCurrent(context) && memoryProfile?.recap_enabled && final.content.trim() !== '') {
					const question = [...sourceMessages].reverse().find((message) => message.role === 'user')
					this.startRecap({
						memoryProfile,
						chatProfile: profile,
						messageId: final.id,
						question: messageText(question?.content),
						answer: messageText(final.content),
					}).catch(() => {})
				}

				if (this.isOperationCurrent(context)) {
					await this.checkStorage()
				}
			} catch (error) {
				const aborted = error.name === 'AbortError'
				const target = context.messages.find((message) => message.id === placeholder.id)
				const index = context.messages.findIndex((message) => message.id === placeholder.id)

				if (persisted) {
					// Post-save title/storage errors must not delete an answer that
					// is already safely in IndexedDB.
					if (!aborted && this.isOperationCurrent(context) && this.activeId === chatId) {
						this.error = error.message
					}
				} else if (target?.content && index !== -1 && this.canWriteOperation(context)) {
					// keep what already arrived, it is still useful — whether the
					// user stopped it or the connection did. Re-find the index
					// after the await: a transition may have changed the array.
					const kept = { ...target, pending: false, aborted: true, interrupted: !aborted || undefined }
					let failure = aborted ? null : error
					try {
						await db.putMessage(kept)
					} catch (storageError) {
						// still on screen, and the user learns that it is not stored
						failure ??= storageError
					}
					const latestIndex = context.messages.findIndex((message) => message.id === placeholder.id)
					if (latestIndex !== -1) {
						context.messages.splice(latestIndex, 1, kept)
					}
					if (failure && this.canWriteOperation(context) && this.activeId === chatId) {
						this.error = failure.message
					}
				} else {
					if (index !== -1 && target?.pending) {
						context.messages.splice(index, 1)
					}
					if (!aborted && this.isOperationCurrent(context) && this.activeId === chatId) {
						this.error = error.message
					}
				}
			} finally {
				this.finishOperation(context)
			}
		},

		/**
		 * Resolves the pending approval dialog.
		 *
		 * @param {boolean} approved what the user clicked
		 */
		resolveApproval(approved) {
			const pending = this.pendingApproval
			this.pendingApproval = null
			useVmStore().setApprovalPending(false)
			pending?.resolve(approved)
		},

		/**
		 * Blocks until the user approves a tool call, or resolves immediately
		 * when approval is off for this profile.
		 *
		 * @param {object} call the tool call
		 * @param {object} args parsed arguments
		 * @param {boolean} required whether the profile asks for approval
		 * @param {object} details VM and profile/chat metadata for the dialog
		 * @return {Promise<boolean>} true when the call may run
		 */
		requestApproval(call, args, required, details = {}) {
			if (!required) {
				return Promise.resolve(true)
			}

			// the approval dialog names the server a call goes to (issue #11)
			const entry = mcp.describeFunction(call.function.name)

			return new Promise((resolve) => {
				useVmStore().setApprovalPending(true)
				this.pendingApproval = markRaw({
					name: call.function.name,
					args,
					mcp: entry ? { server: entry.server.name, url: entry.server.url, tool: entry.tool.name } : null,
					vm: details.vm ?? null,
					profile: details.profile ?? null,
					chat: details.chat ?? null,
					resolve,
				})
			})
		},

		/**
		 * Lists the tools of every enabled MCP server for this turn (issue
		 * #11). Whatever does not work ends up in the tool log with a reason
		 * — the user should see why a server's tools are missing, and a
		 * toast per message would be noise.
		 *
		 * @param {object} context fixed operation context
		 * @param {object} placeholder the pending assistant message
		 * @param {AbortSignal} signal this answer's signal
		 * @return {Promise<{definitions: Array, instructions: Array}>} for the loop
		 */
		async loadMcpTools(context, placeholder, signal) {
			const config = useConfigStore()
			const note = (name, summary) => {
				const target = context.messages.find((m) => m.id === placeholder.id)
				if (target) {
					target.tool_log = [...(target.tool_log ?? []), { name, summary }]
				}
			}

			const usable = []
			for (const server of config.enabledMcpServers) {
				const problem = MCP_UNUSABLE_STATES[server.auth_state]
				if (problem) {
					note(`mcp_${server.slug}`, `${server.name}: ${problem} — its tools are not offered`)
				} else {
					usable.push(server)
				}
			}

			if (usable.length === 0) {
				return { definitions: [], instructions: [] }
			}

			const { definitions, instructions, failures } = await mcp.definitionsFor(usable, {
				signal,
			})

			failures.forEach(({ server, message, authRequired }) => {
				const authProblem = server.connection_mode === 'client'
					? (server.auth_type === 'bearer' ? 'a valid bearer token is required' : 'the server requires authentication')
					: 'sign-in required'
				note(`mcp_${server.slug}`, authRequired
					? `${server.name}: ${authProblem} — its tools are not offered`
					: `${server.name}: ${message} — its tools are not offered`)
			})
			if (failures.some((f) => f.authRequired)) {
				config.reloadMcpServers().catch(() => {})
			}

			return { definitions, instructions }
		},

		/**
		 * Resolves the pending question dialog.
		 *
		 * @param {object|null} answers `{questionId: string}`, or null when
		 *   the dialog was dismissed
		 */
		resolveQuestions(answers) {
			const pending = this.pendingQuestions
			this.pendingQuestions = null
			pending?.resolve(answers)
		},

		/**
		 * Blocks until the user answers what the model asked (issue #15).
		 *
		 * Handed to the tool executor as a callback rather than called from
		 * it: `executeTool` knows nothing about the store, and this is the
		 * only tool whose result comes from the UI.
		 *
		 * @param {Array} questions normalised questions
		 * @param {AbortSignal} signal this answer's signal
		 * @return {Promise<object|null>} answers by question id, null on dismiss
		 */
		askUser(questions, signal) {
			// nothing would ever resolve this: the dialog is already gone
			if (signal.aborted) {
				return Promise.resolve(null)
			}

			return new Promise((resolve) => {
				this.pendingQuestions = markRaw({ questions, resolve })
			})
		},

		/**
		 * Mini agent loop.
		 *
		 * Tool rounds run on an *ephemeral* copy of the history: the
		 * assistant's tool_calls messages and the tool results never enter
		 * the persisted chat. Only the final answer does — the user's context
		 * stays clean, and the next completion does not re-send kilobytes of
		 * fetched page text. What happened is kept in `tool_log` for display.
		 *
		 * Bounded at the configured tool budget (3–7, the profile's own value
		 * if it has one, otherwise the general setting): a model that keeps
		 * calling tools gets one final round without tools instead of looping
		 * forever. A model that used tools and then returns nothing at all is
		 * asked once more, also without tools.
		 *
		 * @param {object} options loop options
		 * @param {object} options.context fixed chat/profile/connection/history context
		 * @param {Array} options.history user-visible messages, without tool turns
		 * @param {object} options.placeholder the pending assistant message
		 * @param {AbortSignal} options.signal this answer's signal — see complete()
		 * @param {string} [options.memorySection] the memory, as a prompt section
		 * @return {Promise<{content: string, usage: object|null}>} final completion
		 */
		async runAgentLoop({ context, history, placeholder, signal, memorySection = '' }) {
			const config = useConfigStore()
			const { connection, profile } = context
			const maxRounds = config.toolRoundsFor(profile)

			const onDelta = ({ content, reasoning }) => {
				const target = context.messages.find((m) => m.id === placeholder.id)
				if (!target) {
					return
				}
				target.content += content
				target.reasoning += reasoning
			}

			const enabledTools = Array.isArray(profile.enabled_tools) ? profile.enabled_tools : []
			// without the vision flag the image tools are not even offered —
			// a text-only model would just fill its context with base64
			const vision = profile.vision === true
			const vmStore = useVmStore()
			// regenerate() may already have replaced context.profile. This is
			// therefore deliberately derived here, from the final frozen profile.
			const vmAllowed = await vmStore.prepareForProfile(profile, { signal, operation: true })
			let vmAdapter = null
			if (vmAllowed) {
				vmAdapter = vmStore.createModelAdapter({
					profile,
					chatId: context.chatId,
					operationId: context.id,
					profileId: profile.id,
					signal,
				})
			}
			const vmBridge = vmAllowed && vmStore.canBridge(profile)
			if (signal.aborted) {
				throw new DOMException('aborted', 'AbortError')
			}

			// Issue #11: whatever the MCP servers list right now. Loaded per
			// turn (cached per page load in mcp.js) and fault tolerant — a
			// server that is down costs its own tools, not the chat.
			const mcpTools = enabledTools.includes('mcp')
				? await this.loadMcpTools(context, placeholder, signal)
				: { definitions: [], instructions: [] }

			let definitions = toolDefinitionsFor(enabledTools, {
				vision,
				mcp: mcpTools.definitions,
				vm: vmAllowed,
				vmBridge,
			})

			// Issue #17: the skill catalogue rides along with the profile's
			// system prompt rather than being pushed into `history`, so it
			// stays out of the persisted chat and out of the token estimate
			// for messages the user actually wrote. Only when the profile has
			// the tool — a model told about skills it cannot read will
			// describe them instead of using them.
			let effectiveProfile = enabledTools.includes('skills') && config.hasSkills
				? { ...profile, system_prompt: withSkillCatalogue(profile.system_prompt, config.skillCatalogue) }
				: profile
			const mcpSection = mcpInstructionsSection(mcpTools.instructions)
			if (mcpSection !== '') {
				effectiveProfile = {
					...effectiveProfile,
					system_prompt: appendToPrompt(effectiveProfile.system_prompt, mcpSection),
				}
			}
			// 3.0.0: last, after everything that is instructions — the
			// memory is context about the user, not a rule
			if (memorySection !== '') {
				effectiveProfile = {
					...effectiveProfile,
					system_prompt: appendToPrompt(effectiveProfile.system_prompt, memorySection),
				}
			}
			// web_search runs in the browser and needs the instance url
			const approvalRequired = profile.tool_approval !== false
			let imagesSent = 0
			// The 5-question cap lives in the tool definition, so it is five
			// questions *per call*. A model with a seven-round budget could
			// ask in every one of them, and a chat that interrogates you once
			// per round has stopped being useful — so the budget is counted
			// across the whole answer.
			//
			// Counted here rather than around the call, because only the
			// executor knows whether a call was a real question: one with an
			// empty `questions` array never reaches a dialog, and spending an
			// attempt on the model's own malformed JSON would punish it for a
			// mistake it can still fix.
			let askUserCalls = 0

			const toolOptions = {
				searxngUrl: config.settings.searxng_url ?? '',
				vision,
				// Narrow capability only: no connection, API key or config store.
				vm: vmAdapter,
				// Issue #17: the hosts the *loaded page* may reach, which is
				// exactly what went into its CSP. Read from the store rather
				// than from the skill the model just read, so a skill edited
				// since page load cannot promise a fetch the browser will
				// then refuse.
				skillDomains: config.skillDomains,
				// MCP calls can take their time; stop means stop
				signal,
				// ask_user is answered by the UI, so the executor gets a way
				// back into the store instead of a service call
				askUser: (questions) => {
					if (++askUserCalls > MAX_ASK_USER_CALLS) {
						return Promise.resolve(false)
					}

					return this.askUser(questions, signal)
				},
			}

			// ephemeral working copy — never persisted
			const loopMessages = [...history]
			let result
			// set after an empty reply: one more request, then it is over
			let retrying = false

			for (let round = 0; ; round++) {
				const lastRound = retrying || round >= maxRounds
				const tools = !lastRound && definitions.length > 0 ? definitions : undefined

				result = await streamCompletion({
					connection,
					// a second identical request would likely end the same way
					profile: retrying
						? { ...effectiveProfile, system_prompt: appendToPrompt(effectiveProfile.system_prompt, ANSWER_PROMPT) }
						: effectiveProfile,
					messages: lastRound ? withAnswerPrompt(loopMessages) : loopMessages,
					tools,
					signal,
					onDelta,
				})

				// Some models request tools even when none are offered. Nobody
				// would read the results after the last round, so those calls
				// are not run.
				if (lastRound || !result.toolCalls?.length) {
					const usedTools = loopMessages.length > history.length
					const empty = splitThink(result.content).content.trim() === ''
					// "length": the token limit is used up, asking again
					// would only use it up again
					if (!empty || retrying || !usedTools || result.finishReason === 'length') {
						break
					}
					retrying = true
					const target = context.messages.find((m) => m.id === placeholder.id)
					if (target) {
						target.content = ''
					}
					continue
				}

				// text produced alongside tool calls is intermediate thinking
				// aloud — drop it from the UI so only the final answer remains
				const target = context.messages.find((m) => m.id === placeholder.id)
				if (target) {
					target.content = ''
				}

				// some backends (Ollama) omit call ids; the tool message's
				// tool_call_id must match the assistant turn, so fill them in
				// *before* both sides reference them
				result.toolCalls.forEach((call, i) => {
					if (!call.id) {
						call.id = `call_${round}_${i}`
					}
				})

				loopMessages.push({
					role: 'assistant',
					content: result.content || null,
					tool_calls: result.toolCalls,
				})

				for (const call of result.toolCalls) {
					if (signal.aborted) {
						throw new DOMException('aborted', 'AbortError')
					}

					let outcome
					try {
						if (await this.approveCall(call, approvalRequired, toolOptions, {
							profile: { id: profile.id, name: profile.name },
							chat: {
								id: context.chatId,
								title: this.chats.find((chat) => chat.id === context.chatId)?.title ?? '',
							},
						})) {
							outcome = await executeTool(call, enabledTools, toolOptions)
						} else {
							// the model gets a plain refusal and can carry on;
							// aborting the whole turn would lose the answer
							outcome = {
								content: JSON.stringify({ error: 'the user declined this tool call' }),
								summary: 'declined by you',
							}
						}
					} catch (error) {
						if (error?.name === 'AbortError') {
							throw error
						}
						const vmCall = VM_TOOL_NAMES.has(call.function.name)
						if (vmCall) {
							// Metadata preflight is allowed by the spec, but its errors
							// must not become a Nextcloud/guest existence oracle for the model.
							showWarning(error.message ?? 'vm request preparation failed')
						}
						const message = vmCall
							? 'the vm request could not be prepared; approve a current request again'
							: (error.message ?? 'tool preparation failed')
						outcome = {
							content: JSON.stringify({ error: message }),
							summary: `${call.function.name} failed: ${message}`,
						}
					}
					if (signal.aborted) {
						throw new DOMException('aborted', 'AbortError')
					}

					// Issue #11: a server that wants a sign-in is gone for the
					// rest of this answer. The model was told as much; taking
					// the definitions away makes sure it cannot try anyway.
					if (outcome.authRequired) {
						const lost = outcome.authRequired
						definitions = definitions.filter((d) => mcp.describeFunction(d.function.name)?.server.id !== lost.id)
						let warning = t('llmchat', 'The MCP server "{name}" needs you to sign in again — Settings → MCP servers.', { name: lost.name })
						if (lost.connection_mode === 'client') {
							warning = lost.auth_type === 'bearer'
								? t('llmchat', 'The MCP server "{name}" needs a valid bearer token — Settings → MCP servers.', { name: lost.name })
								: t('llmchat', 'The MCP server "{name}" requires authentication — Settings → MCP servers.', { name: lost.name })
						}
						showWarning(warning)
						config.reloadMcpServers().catch(() => {})
					}

					// one image per answer, hard: two photos in one turn is
					// rarely what the user meant and always what the token
					// bill notices
					if (outcome.image && ++imagesSent > 1) {
						outcome = {
							content: JSON.stringify({
								error: 'one image per answer is the hard limit — you already '
									+ 'loaded one. Answer with what you have, or ask the user '
									+ 'which file matters.',
							}),
							summary: 'skipped — one image per answer',
						}
					}

					if (target) {
						if (!target.tool_log) {
							target.tool_log = []
						}
						target.tool_log.push({
							name: call.function.name,
							summary: outcome.summary,
						})
					}

					loopMessages.push({
						role: 'tool',
						tool_call_id: call.id,
						content: outcome.content,
					})

					// A tool result is a plain string in every OpenAI-compatible
					// API — image blocks are only valid on a user message. So
					// the tool answers with metadata and the picture arrives
					// right after it, which is also how the model is told to
					// expect it in the tool description.
					if (outcome.image) {
						loopMessages.push({
							role: 'user',
							content: [
								{ type: 'text', text: `Attached: ${outcome.image.label}` },
								{
									type: 'image_url',
									image_url: { url: `data:${outcome.image.mime};base64,${outcome.image.b64}` },
								},
							],
						})
					}
				}
			}

			return result
		},

		/**
		 * Asks the user about one call, unless the tool is harmless enough to
		 * run unattended or the profile switched approval off.
		 *
		 * @param {object} call the tool call
		 * @param {boolean} approvalRequired profile setting
		 * @param {object} options narrow tool adapters
		 * @param {object} details profile/chat metadata for the dialog
		 * @return {Promise<boolean>} whether to run it
		 */
		async approveCall(call, approvalRequired, options = {}, details = {}) {
			// VM/bridge calls still need a normalized one-shot request without a dialog.
			if (!approvalRequired || !needsApproval(call.function.name)) {
				const toolId = toolIdOf(call.function.name)
				if (toolId === 'linux_vm' || toolId === 'nc_vm_bridge') {
					await prepareToolCall(call, options)
					// This is policy authorization, not a user dialog confirmation.
					confirmToolCall(call)
				}
				return true
			}

			const prepared = await prepareToolCall(call, options)
			const approved = await this.requestApproval(call, prepared.args, true, {
				...details,
				vm: prepared.vm,
			})
			if (approved) {
				confirmToolCall(call)
			}
			return approved
		},

		/**
		 * Sets fields on a message, wherever it is now: in the open chat, or
		 * only in IndexedDB because the user moved on.
		 *
		 * @param {string} id message id
		 * @param {object} patch fields
		 */
		async patchMessage(id, patch) {
			const local = this.messages.find((m) => m.id === id)
			if (local) {
				Object.assign(local, patch)
			}
			await db.patchMessage(id, patch)
		},

		/**
		 * Queues a recap and mirrors its progress on the message (3.0.0).
		 * Fire and forget: errors end up on the message, never as a throw.
		 *
		 * @param {object} options see useMemoryStore().recap()
		 */
		async startRecap(options) {
			const memory = useMemoryStore()
			const { messageId } = options
			this.liveRecaps = [...this.liveRecaps, messageId]

			// The automatic compact runs queued *behind* this recap, so it
			// always reports after the result below has been written. It only
			// adds to the log; the status stays whatever the recap said.
			// usage per side call, so what the memory costs is visible next
			// to the answer that caused it rather than nowhere
			let log = []
			let usage = []
			const onCompacted = (entry, compactUsage) => {
				log = [...log, entry]
				usage = compactUsage ? [...usage, { call: 'compact', ...compactUsage }] : usage
				this.patchMessage(messageId, { memory_log: log, memory_usage: usage }).catch(() => {})
			}

			try {
				await this.patchMessage(messageId, {
					memory_status: 'dreaming',
					memory_log: [],
					memory_error: null,
					memory_profile_id: options.memoryProfile.id,
					memory_undone: false,
					memory_usage: [],
				})
				const result = await memory.recap({ ...options, onCompacted })
				log = [...result.log, ...log]
				usage = result.usage ? [{ call: 'recap', ...result.usage }, ...usage] : usage
				await this.patchMessage(messageId, {
					memory_status: result.status,
					memory_log: log,
					memory_error: result.error ?? null,
					memory_usage: usage,
				})
			} catch (error) {
				await this.patchMessage(messageId, { memory_status: 'error', memory_error: error.message })
					.catch(() => {})
			} finally {
				this.liveRecaps = this.liveRecaps.filter((id) => id !== messageId)
			}
		},

		/**
		 * Undo for the memory change shown on a message — only offered while
		 * it is still the last write of this session.
		 *
		 * @param {object} message message carrying the memory log
		 */
		async undoMemory(message) {
			const memoryProfile = useConfigStore().memoryProfileById(message.memory_profile_id)
			if (!memoryProfile) {
				return
			}

			if (await useMemoryStore().undo(memoryProfile)) {
				await this.patchMessage(message.id, { memory_undone: true })
			}
		},

		/**
		 * `/remember …` and `/forget …`: no chat call at all, straight into
		 * the memory with an explicit instruction. Shown as a note in the
		 * chat that never goes to the model.
		 *
		 * @param {string} content what the user typed
		 * @param {{kind: string, text: string}} command parsed command
		 * @return {Promise<boolean>} whether the note was persisted
		 */
		async memoryCommand(content, command) {
			if (this.generating || this.operationId !== null || this.opening) {
				return false
			}
			const context = this.beginOperation()
			try {
				const config = useConfigStore()
				const memoryProfile = config.memoryProfileFor(context.profile)
				if (!memoryProfile) {
					showWarning(t('llmchat', 'This profile is incognito — give it a memory under Settings → Profiles.'))
					return false
				}
				if (command.text === '') {
					showWarning(command.kind === 'remember'
						? t('llmchat', 'Remember what? Write it after /remember.')
						: t('llmchat', 'Forget what? Write it after /forget.'))
					return false
				}

				const chat = await this.ensureOperationChat(context)
				if (!chat || !this.isOperationCurrent(context)) {
					return false
				}
				const note = {
					id: db.uid(),
					chat_id: context.chatId,
					role: 'note',
					kind: 'memory_note',
					content,
					ts: Date.now(),
				}
				await this.touchChatById(context.chatId)
				if (!this.canWriteOperation(context)) {
					return false
				}
				await db.putMessage(note)
				if (!this.canWriteOperation(context)) {
					return false
				}
				context.messages.push(note)

				if (!this.isOperationCurrent(context)) {
					return true
				}
				this.startRecap({
					memoryProfile,
					chatProfile: context.profile,
					messageId: note.id,
					question: command.text,
					answer: '',
					command,
				}).catch((error) => {
					if (this.activeId === context.chatId) {
						this.error = error.message
					}
				})
				return true
			} finally {
				this.finishOperation(context)
			}
		},

		/**
		 * Spec §5.1: generated once after the first exchange, cached, never
		 * regenerated. Falls back to the first 40 characters on failure.
		 * Uses only the captured operation context, never the currently open chat.
		 *
		 * @param {object} context fixed operation context
		 */
		async maybeGenerateTitle(context) {
			const chat = this.chats.find((entry) => entry.id === context.chatId)
			if (!chat || chat.title) {
				return
			}

			const question = context.messages.find((message) => message.role === 'user')
			const answer = context.messages.find((message) => message.role === 'assistant')
			if (!question || !answer) {
				return
			}

			const firstAttachment = context.attachments.find((attachment) => question.attachments?.includes(attachment.id))
			const fallback = question.content.slice(0, 40).trim()
				|| firstAttachment?.name?.slice(0, 40)
				|| t('llmchat', 'chat mit anhang')

			let title = fallback
			try {
				title = (await generateTitle({
					connection: context.connection,
					profile: context.profile,
					question: question.content,
					answer: answer.content,
				})) || fallback
			} catch {
				// the fallback title is already set
			}

			// gone while generating, renamed by hand, or wiped by delete-all:
			// nothing to write into. The id, not activeId, selects the target.
			const current = this.chats.find((entry) => entry.id === context.chatId)
			if (!current || current.title) {
				return
			}

			await this.writeChat({ ...current, title })
		},

		/**
		 * Imports a .llmchat file as a normal, editable local chat. Fresh ids
		 * keep it independent from every chat already in this browser; the
		 * default profile is assigned so the next send works immediately.
		 *
		 * @param {string} path archive path relative to the user's home
		 * @return {Promise<object|null>} the imported chat, or null on failure
		 */
		async importArchive(path) {
			const sourcePath = String(path ?? '').replace(/^\/+/, '')
			if (!sourcePath) {
				return null
			}
			const serial = ++this.openSerial
			this.opening = true
			this.abort({ invalidate: true })
			this.clearSearch()
			this.pendingPrompt = ''

			try {
				const imported = await loadArchive(sourcePath, readFile)
				if (serial !== this.openSerial) {
					return null
				}
				const config = useConfigStore()
				const chatId = db.uid()
				const chat = {
					id: chatId,
					title: imported.title || t('llmchat', 'Untitled chat'),
					profile_id: config.defaultProfile?.id ?? null,
					archived_path: sourcePath,
					created_at: imported.createdAt,
					updated_at: Date.now(),
				}
				const messages = []
				const attachments = []
				imported.messages.forEach((item, index) => {
					const messageId = db.uid()
					const records = item.attachments.map((file) => ({
						...file,
						id: db.uid(),
						chat_id: chatId,
						message_id: messageId,
					}))
					messages.push({
						id: messageId,
						chat_id: chatId,
						role: item.role,
						content: item.content,
						ts: Number.isFinite(item.ts) ? item.ts : imported.createdAt + index,
						attachments: records.map((record) => record.id),
						...(item.reasoning !== undefined ? { reasoning: item.reasoning } : {}),
						...(item.model !== undefined ? { model: item.model } : {}),
					})
					attachments.push(...records)
				})

				const stored = await db.importChat(chat, messages, attachments)
				if (serial !== this.openSerial) {
					await db.deleteChat(chatId).catch(() => {})
					return null
				}
				this.chats = [stored.chat, ...this.chats]
				this.activeId = stored.chat.id
				this.messages = stored.messages
				this.attachments = stored.attachments
				this.highlightId = null
				this.error = null
				if (imported.warnings.length > 0) {
					showWarning(t('llmchat', 'Some attachment data could not be imported; the chat text is still available.'))
				}
				showSuccess(t('llmchat', 'Imported {path}. You can continue chatting.', { path: sourcePath }))
				return stored.chat
			} catch (error) {
				if (serial === this.openSerial) {
					this.error = error.message
					showError(t('llmchat', 'Could not open chat: {message}', { message: error.message }))
				}
				return null
			} finally {
				if (serial === this.openSerial) {
					this.opening = false
				}
			}
		},

		/**
		 * Spec §6.2: the server writes the file, the browser only supplies the
		 * JSON document. The chat stays in the browser and gets marked archived.
		 *
		 * Only the conversation goes into the file — no profile, model or
		 * system prompt. The archive can be imported again and continued.
		 */
		async archive() {
			const chat = this.activeChat
			if (!chat || this.messages.length === 0) {
				return
			}

			const chatId = chat.id
			const createdAt = new Date(chat.created_at ?? Date.now()).toISOString()
			const title = chat.title || t('llmchat', 'Untitled chat')

			try {
				// Never mix the captured title with a newly opened chat's mutable
				// state while awaiting IndexedDB or the archive request.
				const [messages, records] = await Promise.all([
					db.listMessages(chatId),
					db.listAttachments(chatId),
				])
				const slug = archiveSlug(title, createdAt)
				const content = archiveChat(messages, records, { title, createdAt, slug })
				if (content === '') {
					return
				}
				const files = records.filter((record) => record.archive_name)

				let payload = { title, content, created_at: createdAt }
				if (files.length > 0) {
					payload = new FormData()
					payload.append('title', title)
					payload.append('content', content)
					payload.append('created_at', createdAt)
					payload.append('slug', slug)
					payload.append('attachment_count', String(files.length))
					for (const record of files) {
						payload.append('files[]', record.bytes, record.archive_name)
					}
				}
				const result = await api.archive(payload)

				const current = this.chats.find((entry) => entry.id === chatId)
				if (current) {
					await this.writeChat({
						...current,
						archived_path: result.path,
						updated_at: Date.now(),
					})
				}
				showSuccess(t('llmchat', 'Archived to {path}', { path: result.path }))

				return result
			} catch (error) {
				showError(t('llmchat', 'Could not archive: {message}', { message: error.message }))
				throw error
			}
		},
	},
})
