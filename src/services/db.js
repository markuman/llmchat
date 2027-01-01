/**
 * IndexedDB layer for active chats (spec §6.1).
 *
 * Deliberately not localStorage: 5 MB cap, synchronous API, blocks the main
 * thread. The consequence of storing here is that histories are per browser
 * and per device — that is the point, and the reason the archive exists.
 */

import { toRaw } from 'vue'

const DB_NAME = 'nc_llm'
const DB_VERSION = 3

let dbPromise = null

/**
 * Clears the cache only when this open attempt is still the current one.
 *
 * @param {Promise<IDBDatabase>} promise open attempt
 */
function clearOpenPromise(promise) {
	if (dbPromise === promise) {
		dbPromise = null
	}
}

/**
 * Returns the shared connection or the currently pending open attempt.
 *
 * @return {Promise<IDBDatabase>} shared database connection
 */
function openDb() {
	if (dbPromise) {
		return dbPromise
	}

	const promise = new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION)

		request.onupgradeneeded = (event) => {
			const db = request.result

			if (!db.objectStoreNames.contains('chats')) {
				const chats = db.createObjectStore('chats', { keyPath: 'id' })
				chats.createIndex('updated_at', 'updated_at')
			}

			if (!db.objectStoreNames.contains('messages')) {
				const messages = db.createObjectStore('messages', { keyPath: 'id' })
				messages.createIndex('chat_id', 'chat_id')
			}

			if (!db.objectStoreNames.contains('attachments')) {
				const attachments = db.createObjectStore('attachments', { keyPath: 'id' })
				attachments.createIndex('message_id', 'message_id')
				attachments.createIndex('chat_id', 'chat_id')
			}

			// model list cache (spec §7.4)
			if (event.oldVersion < 2 && !db.objectStoreNames.contains('models')) {
				db.createObjectStore('models', { keyPath: 'connection_id' })
			}
		}

		request.onsuccess = () => {
			const db = request.result
			db.onversionchange = () => {
				db.close()
				clearOpenPromise(promise)
			}
			resolve(db)
		}
		request.onerror = () => {
			clearOpenPromise(promise)
			reject(request.error)
		}
		// A blocked request may still succeed. Let new callers retry without
		// rejecting this one; stale events must not clear a newer promise.
		request.onblocked = () => clearOpenPromise(promise)
	})

	dbPromise = promise
	// Also covers a synchronous indexedDB.open() failure.
	promise.catch(() => clearOpenPromise(promise))

	return promise
}

async function tx(stores, mode, callback) {
	const db = await openDb()

	return new Promise((resolve, reject) => {
		const transaction = db.transaction(stores, mode)
		let result

		transaction.oncomplete = () => resolve(result)
		transaction.onerror = () => reject(transaction.error)
		transaction.onabort = () => reject(transaction.error)

		try {
			result = callback(transaction)
		} catch (error) {
			transaction.abort()
			reject(error)
		}
	})
}

function req(request) {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error)
	})
}

/**
 * Strips Vue reactivity before handing an object to IndexedDB.
 *
 * IndexedDB serialises with the structured clone algorithm, which throws
 * "Proxy object could not be cloned." on reactive objects. Anything that was
 * ever touched through the store — a message whose `tool_log` was appended to
 * during streaming, for instance — is a Proxy, and it fails at write time,
 * long after the code that created it.
 *
 * Doing this in the db layer rather than at the call sites means no future
 * write can reintroduce the bug.
 *
 * @param {object} value plain or reactive object
 * @return {object} structured-cloneable copy
 */
function detach(value) {
	// toRaw only unwraps the outermost proxy; nested arrays stay reactive,
	// so round-trip through JSON — the stored shapes are plain data anyway
	return JSON.parse(JSON.stringify(toRaw(value)))
}

/**
 * Copies attachment containers while leaving Blobs and other structured-clone
 * values intact. Every level is unwrapped: JSON would destroy the bytes, and
 * cloning a reactive nested object directly would throw.
 *
 * @param {object} value plain or reactive attachment value
 * @return {object} structured-clone-safe copy
 */
function detachAttachment(value) {
	const raw = toRaw(value)

	if (Array.isArray(raw)) {
		return raw.map((item) => detachAttachment(item))
	}

	if (raw !== null && typeof raw === 'object') {
		const prototype = Object.getPrototypeOf(raw)
		if (prototype === Object.prototype || prototype === null) {
			return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, detachAttachment(item)]))
		}
	}

	return raw
}

export function uid() {
	if (globalThis.crypto?.randomUUID) {
		return globalThis.crypto.randomUUID()
	}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export async function listChats() {
	const chats = await tx(['chats'], 'readonly', (t) => req(t.objectStore('chats').getAll()))

	return (chats ?? []).sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
}

export async function getChat(id) {
	return tx(['chats'], 'readonly', (t) => req(t.objectStore('chats').get(id)))
}

export async function putChat(chat) {
	const plain = detach(chat)
	await tx(['chats'], 'readwrite', (t) => t.objectStore('chats').put(plain))

	return plain
}

export async function createChat({ profileId, title = '' }) {
	const now = Date.now()

	return putChat({
		id: uid(),
		title,
		profile_id: profileId ?? null,
		archived_path: null,
		created_at: now,
		updated_at: now,
	})
}

export async function deleteChat(id) {
	await tx(['chats', 'messages', 'attachments'], 'readwrite', (t) => {
		const messages = t.objectStore('messages')
		const attachments = t.objectStore('attachments')
		t.objectStore('chats').delete(id)

		// Chat id catches orphans; message ids also catch records with a stale
		// or missing chat_id. Both lookups are started before the callback ends.
		const chatAttachments = attachments.index('chat_id').getAll(id)
		chatAttachments.onsuccess = () => {
			chatAttachments.result.forEach((attachment) => attachments.delete(attachment.id))
		}

		const chatMessages = messages.index('chat_id').getAll(id)
		chatMessages.onsuccess = () => {
			chatMessages.result.forEach((message) => {
				messages.delete(message.id)
				const messageAttachments = attachments.index('message_id').getAll(message.id)
				messageAttachments.onsuccess = () => {
					messageAttachments.result.forEach((attachment) => attachments.delete(attachment.id))
				}
			})
		}
	})
}

/**
 * Deletes every chat, message and attachment in one transaction. The model
 * list cache stays: it belongs to the connections, not to the chats.
 */
export async function deleteAllChats() {
	await tx(['chats', 'messages', 'attachments'], 'readwrite', (t) => {
		t.objectStore('chats').clear()
		t.objectStore('messages').clear()
		t.objectStore('attachments').clear()
	})
}

export async function listMessages(chatId) {
	const messages = await tx(['messages'], 'readonly', (t) => req(t.objectStore('messages').index('chat_id').getAll(chatId)))

	return (messages ?? []).sort((a, b) => a.ts - b.ts)
}

/**
 * Lists the attachments belonging to a chat.
 *
 * @param {string} chatId chat id
 * @return {Promise<Array<object>>} attachments in storage order
 */
export async function listAttachments(chatId) {
	const attachments = await tx(['attachments'], 'readonly', (t) => req(t.objectStore('attachments').index('chat_id').getAll(chatId)))

	return attachments ?? []
}

export async function putMessage(message) {
	const plain = detach(message)
	await tx(['messages'], 'readwrite', (t) => t.objectStore('messages').put(plain))

	return plain
}

/**
 * Writes a message and its binary attachment records atomically.
 *
 * @param {object} message message to store
 * @param {Array<object>} attachments attachment records
 * @return {Promise<object>} the stored message
 */
export async function putMessageWithAttachments(message, attachments = []) {
	const plain = detach(message)
	const plainAttachments = toRaw(attachments).map((attachment) => detachAttachment(attachment))

	await tx(['messages', 'attachments'], 'readwrite', (t) => {
		t.objectStore('messages').put(plain)
		const store = t.objectStore('attachments')
		plainAttachments.forEach((attachment) => store.put(attachment))
	})

	return plain
}

/**
 * Imports a complete chat in one transaction. A failed attachment write must
 * not leave a partially imported conversation behind.
 *
 * @param {object} chat chat record
 * @param {Array<object>} messages messages belonging to the chat
 * @param {Array<object>} attachments binary attachment records
 * @return {Promise<object>} the detached records that were stored
 */
export async function importChat(chat, messages, attachments) {
	const plainChat = detach(chat)
	const plainMessages = messages.map((message) => detach(message))
	const plainAttachments = attachments.map((attachment) => detachAttachment(attachment))

	await tx(['chats', 'messages', 'attachments'], 'readwrite', (t) => {
		t.objectStore('chats').put(plainChat)
		const messageStore = t.objectStore('messages')
		plainMessages.forEach((message) => messageStore.put(message))
		const attachmentStore = t.objectStore('attachments')
		plainAttachments.forEach((attachment) => attachmentStore.put(attachment))
	})

	return { chat: plainChat, messages: plainMessages, attachments: plainAttachments }
}

/**
 * Merges `patch` into a stored message, in one transaction.
 *
 * For updates that arrive after the message was written and possibly after
 * the user moved on to another chat — the recap status (3.0.0). A message
 * that was deleted in the meantime (regenerate, delete chat) stays deleted.
 *
 * @param {string} id message id
 * @param {object} patch fields to set
 */
export async function patchMessage(id, patch) {
	const plain = detach(patch)

	await tx(['messages'], 'readwrite', (t) => {
		const store = t.objectStore('messages')
		const request = store.get(id)
		request.onsuccess = () => {
			if (request.result) {
				store.put({ ...request.result, ...plain })
			}
		}
	})
}

/**
 * Deletes attachments by their record ids.
 *
 * @param {Array<string>} ids attachment ids
 */
export async function deleteAttachments(ids) {
	await tx(['attachments'], 'readwrite', (t) => {
		const store = t.objectStore('attachments')
		ids.forEach((id) => store.delete(id))
	})
}

export async function deleteMessages(ids) {
	await tx(['messages', 'attachments'], 'readwrite', (t) => {
		const messages = t.objectStore('messages')
		const attachments = t.objectStore('attachments')

		ids.forEach((id) => {
			messages.delete(id)
			const request = attachments.index('message_id').getAll(id)
			request.onsuccess = () => {
				request.result.forEach((attachment) => attachments.delete(attachment.id))
			}
		})
	})
}

/**
 * Rewrites one message and all deletions belonging to an edit in one transaction.
 *
 * @param {object} message replacement message
 * @param {object} deletions messages and attachments to remove
 * @param {Array<string>} deletions.deleteMessageIds tail message ids
 * @param {Array<string>} deletions.deleteAttachmentIds individually removed ids
 * @return {Promise<object>} the stored message
 */
export async function rewriteMessage(message, { deleteMessageIds = [], deleteAttachmentIds = [] } = {}) {
	const plain = detach(message)
	await tx(['messages', 'attachments'], 'readwrite', (t) => {
		const messages = t.objectStore('messages')
		const attachments = t.objectStore('attachments')
		messages.put(plain)
		deleteAttachmentIds.forEach((id) => attachments.delete(id))
		deleteMessageIds.forEach((id) => {
			messages.delete(id)
			const request = attachments.index('message_id').getAll(id)
			request.onsuccess = () => {
				request.result.forEach((attachment) => attachments.delete(attachment.id))
			}
		})
	})

	return plain
}

/**
 * Cuts a readable excerpt around a match.
 *
 * @param {string} content full message text
 * @param {number} at index of the match
 * @param {number} length length of the matched term
 * @return {string} excerpt with ellipses where it was cut
 */
function excerpt(content, at, length) {
	const before = 50
	const after = 110

	const start = Math.max(0, at - before)
	const end = Math.min(content.length, at + length + after)
	// newlines and code indentation would make the list jump around
	const text = content.slice(start, end).replace(/\s+/g, ' ').trim()

	return `${start > 0 ? '…' : ''}${text}${end < content.length ? '…' : ''}`
}

/**
 * Full-text search over all stored messages (issue #6).
 *
 * IndexedDB has no text index, so this is a cursor scan: every message is
 * visited once, inside a single read transaction, and the scan stops as soon
 * as `limit` hits are found. That is deliberate — the alternative is
 * maintaining an inverted index on every write, which costs storage and a
 * migration to fix chats written before it existed. A scan over a few thousand
 * messages takes single-digit milliseconds, which is well below the debounce
 * the UI already applies.
 *
 * All terms must appear (AND); the excerpt is cut around the first one.
 *
 * @param {string} query whitespace-separated terms
 * @param {object} options search options
 * @param {number} options.limit caps the number of hits
 * @return {Promise<Array<object>>} hits, in storage order
 */
export async function searchMessages(query, { limit = 60 } = {}) {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
	if (terms.length === 0) {
		return []
	}

	const db = await openDb()

	return new Promise((resolve, reject) => {
		const transaction = db.transaction(['messages'], 'readonly')
		const request = transaction.objectStore('messages').openCursor()
		const hits = []

		request.onsuccess = () => {
			const cursor = request.result
			if (!cursor || hits.length >= limit) {
				resolve(hits)
				return
			}

			const message = cursor.value
			const content = typeof message.content === 'string' ? message.content : ''
			const haystack = content.toLowerCase()

			// the excerpt is centred on whichever term appears first
			let first = -1
			let centreLength = 0

			const matchesAll = terms.every((term) => {
				const at = haystack.indexOf(term)
				if (at === -1) {
					return false
				}
				if (first === -1 || at < first) {
					first = at
					centreLength = term.length
				}

				return true
			})

			if (matchesAll) {
				hits.push({
					chat_id: message.chat_id,
					message_id: message.id,
					role: message.role,
					ts: message.ts ?? 0,
					excerpt: excerpt(content, first, centreLength),
				})
			}

			cursor.continue()
		}

		request.onerror = () => reject(request.error)
		transaction.onabort = () => reject(transaction.error)
	})
}

export async function getCachedModels(connectionId) {
	const entry = await tx(['models'], 'readonly', (t) => req(t.objectStore('models').get(connectionId)))

	return entry ?? null
}

export async function cacheModels(connectionId, models) {
	const entry = detach({ connection_id: connectionId, models, fetched_at: Date.now() })
	await tx(['models'], 'readwrite', (t) => t.objectStore('models').put(entry))

	return entry
}

export async function dropCachedModels(connectionId) {
	await tx(['models'], 'readwrite', (t) => t.objectStore('models').delete(connectionId))
}

/**
 * Spec §11: at least warn before the quota bites. Returns null when the
 * browser does not expose an estimate.
 */
export async function storageEstimate() {
	if (!navigator.storage?.estimate) {
		return null
	}

	try {
		const { usage = 0, quota = 0 } = await navigator.storage.estimate()
		if (!quota) {
			return null
		}

		return { usage, quota, ratio: usage / quota }
	} catch {
		return null
	}
}
