/** Run: node --test src/services/db.test.js */

import { IDBFactory, IDBVersionChangeEvent } from 'fake-indexeddb'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { reactive } from 'vue'

const DB_NAME = 'nc_llm'
let db
let moduleId = 0

beforeEach(async () => {
	globalThis.indexedDB = new IDBFactory()
	// A fresh module instance resets the deliberately module-local connection cache.
	db = await import(`./db.js?test=${++moduleId}`)
})

function requestResult(request) {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error)
	})
}

function openRaw(version = 3, upgrade) {
	const request = globalThis.indexedDB.open(DB_NAME, version)
	if (upgrade) {
		request.onupgradeneeded = upgrade
	}
	return requestResult(request)
}

async function rawTx(stores, mode, callback) {
	const connection = await openRaw()
	try {
		return await new Promise((resolve, reject) => {
			const transaction = connection.transaction(stores, mode)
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
	} finally {
		connection.close()
	}
}

function putAttachments(attachments) {
	return rawTx('attachments', 'readwrite', (transaction) => {
		const store = transaction.objectStore('attachments')
		attachments.forEach((attachment) => store.put(attachment))
	})
}

async function readAll(storeName) {
	const connection = await openRaw()
	try {
		const transaction = connection.transaction(storeName, 'readonly')
		return await requestResult(transaction.objectStore(storeName).getAll())
	} finally {
		connection.close()
	}
}

function chat(id, updatedAt = 1) {
	return {
		id,
		title: id,
		profile_id: null,
		archived_path: null,
		created_at: updatedAt,
		updated_at: updatedAt,
	}
}

function message(id, chatId, ts = 1, content = id) {
	return { id, chat_id: chatId, role: 'user', content, ts }
}

function attachment(id, messageId, chatId) {
	return {
		id,
		message_id: messageId,
		chat_id: chatId,
		name: `${id}.png`,
		kind: 'image',
		mime: 'image/png',
		bytes: new Blob([id], { type: 'image/png' }),
	}
}

function versionChangeEvent() {
	return new IDBVersionChangeEvent('versionchange', { oldVersion: 3, newVersion: 4 })
}

test('v2 databases migrate to v3 with attachment indexes and retain existing data', async () => {
	const legacyChat = chat('legacy', 10)
	const legacyMessage = message('legacy-message', 'legacy', 20)
	const connection = await openRaw(2, (event) => {
		const raw = event.target.result
		const chats = raw.createObjectStore('chats', { keyPath: 'id' })
		chats.createIndex('updated_at', 'updated_at')
		chats.put(legacyChat)
		const messages = raw.createObjectStore('messages', { keyPath: 'id' })
		messages.createIndex('chat_id', 'chat_id')
		messages.put(legacyMessage)
		raw.createObjectStore('models', { keyPath: 'connection_id' })
	})
	connection.close()

	assert.deepEqual(await db.listChats(), [legacyChat])
	assert.deepEqual(await db.listMessages('legacy'), [legacyMessage])

	const raw = await openRaw()
	assert.equal(raw.version, 3)
	assert.deepEqual(Array.from(raw.objectStoreNames).sort(), ['attachments', 'chats', 'messages', 'models'])
	const transaction = raw.transaction(['chats', 'messages', 'attachments'], 'readonly')
	assert.ok(transaction.objectStore('chats').indexNames.contains('updated_at'))
	assert.ok(transaction.objectStore('messages').indexNames.contains('chat_id'))
	const attachments = transaction.objectStore('attachments')
	assert.equal(attachments.keyPath, 'id')
	assert.equal(attachments.index('message_id').keyPath, 'message_id')
	assert.equal(attachments.index('chat_id').keyPath, 'chat_id')
	raw.close()
})

test('Blob bytes and nested scan Blobs survive reactive attachment roundtrips', async () => {
	const record = reactive({
		id: 'pdf',
		message_id: 'message',
		chat_id: 'chat',
		name: 'document.pdf',
		kind: 'pdf',
		mime: 'application/pdf',
		bytes: new Blob([new Uint8Array([1, 2, 3])], { type: 'application/pdf' }),
		scans: reactive([{
			page: 1,
			mime: 'image/jpeg',
			bytes: new Blob([new Uint8Array([4, 5, 6])], { type: 'image/jpeg' }),
			w: 10,
			h: 20,
		}]),
	})
	await db.putMessageWithAttachments(message('message', 'chat'), [record])

	const [stored] = await db.listAttachments('chat')
	assert.ok(stored.bytes instanceof Blob)
	assert.equal(stored.bytes.type, 'application/pdf')
	assert.deepEqual(new Uint8Array(await stored.bytes.arrayBuffer()), new Uint8Array([1, 2, 3]))
	assert.ok(stored.scans[0].bytes instanceof Blob)
	assert.equal(stored.scans[0].bytes.type, 'image/jpeg')
	assert.deepEqual(new Uint8Array(await stored.scans[0].bytes.arrayBuffer()), new Uint8Array([4, 5, 6]))
	assert.equal(stored.scans[0].w, 10)
	assert.equal(stored.scans[0].h, 20)
})

test('message and attachment writes commit atomically and roll back on failure', async () => {
	const validMessage = message('valid', 'chat')
	await db.putMessageWithAttachments(validMessage, [attachment('valid-file', 'valid', 'chat')])
	assert.deepEqual(await db.listMessages('chat'), [validMessage])
	assert.deepEqual((await db.listAttachments('chat')).map((item) => item.id), ['valid-file'])

	await assert.rejects(db.putMessageWithAttachments(message('invalid', 'chat', 2), [{
		message_id: 'invalid',
		chat_id: 'chat',
	}]), { name: 'DataError' })

	assert.deepEqual(await db.listMessages('chat'), [validMessage])
	assert.deepEqual((await db.listAttachments('chat')).map((item) => item.id), ['valid-file'])
})

test('importChat stores a complete editable chat atomically', async () => {
	const imported = chat('imported', 10)
	const importedMessage = message('imported-message', 'imported', 20)
	const importedAttachment = attachment('imported-file', 'imported-message', 'imported')
	const stored = await db.importChat(imported, [importedMessage], [importedAttachment])

	assert.deepEqual(stored.chat, imported)
	assert.deepEqual(await db.getChat('imported'), imported)
	assert.deepEqual(await db.listMessages('imported'), [importedMessage])
	assert.equal((await db.listAttachments('imported'))[0].bytes instanceof Blob, true)

	await assert.rejects(db.importChat(chat('broken'), [message('broken-message', 'broken')], [{
		message_id: 'broken-message',
		chat_id: 'broken',
	}]), { name: 'DataError' })
	assert.equal(await db.getChat('broken'), undefined)
	assert.deepEqual(await db.listMessages('broken'), [])
})

test('deleteMessages, deleteChat and deleteAllChats cascade through attachments', async () => {
	await db.putChat(chat('one'))
	await db.putChat(chat('two', 2))
	await db.putMessageWithAttachments(message('m1', 'one', 1), [attachment('a1', 'm1', 'one')])
	await db.putMessageWithAttachments(message('m2', 'one', 2), [
		attachment('a2', 'm2', 'one'),
		attachment('stale-chat', 'm2', 'other'),
	])
	await db.putMessageWithAttachments(message('m3', 'two', 3), [attachment('a3', 'm3', 'two')])
	await putAttachments([{ id: 'orphan', message_id: 'missing', chat_id: 'one' }])

	await db.deleteMessages(['m1'])
	assert.deepEqual((await db.listMessages('one')).map((item) => item.id), ['m2'])
	assert.deepEqual((await readAll('attachments')).map((item) => item.id).sort(), ['a2', 'a3', 'orphan', 'stale-chat'])

	await db.deleteChat('one')
	assert.deepEqual((await db.listChats()).map((item) => item.id), ['two'])
	assert.deepEqual(await db.listMessages('one'), [])
	assert.deepEqual((await readAll('attachments')).map((item) => item.id), ['a3'])

	const cached = await db.cacheModels('connection', ['model'])
	await db.deleteAllChats()
	assert.deepEqual(await db.listChats(), [])
	assert.deepEqual(await readAll('messages'), [])
	assert.deepEqual(await readAll('attachments'), [])
	assert.deepEqual(await db.getCachedModels('connection'), cached)
})

test('rewriteMessage replaces the message and applies both deletion cascades', async () => {
	await db.putMessageWithAttachments(message('edit', 'chat', 1, 'old'), [
		attachment('keep', 'edit', 'chat'),
		attachment('remove', 'edit', 'chat'),
	])
	await db.putMessageWithAttachments(message('tail', 'chat', 2), [attachment('tail-file', 'tail', 'chat')])
	await db.putMessageWithAttachments(message('other', 'chat', 3), [attachment('other-file', 'other', 'chat')])
	const replacement = { ...message('edit', 'chat', 1, 'new'), role: 'assistant' }

	assert.deepEqual(await db.rewriteMessage(replacement, {
		deleteMessageIds: ['tail'],
		deleteAttachmentIds: ['remove'],
	}), replacement)
	const messages = await db.listMessages('chat')
	assert.deepEqual(messages.map((item) => item.id), ['edit', 'other'])
	assert.equal(messages[0].content, 'new')
	assert.equal(messages[0].role, 'assistant')
	assert.deepEqual((await readAll('attachments')).map((item) => item.id).sort(), ['keep', 'other-file'])
})

test('versionchange closes the connection and later operations reopen', async () => {
	const factory = globalThis.indexedDB
	const realOpen = factory.open.bind(factory)
	const requests = []
	factory.open = (...args) => {
		const request = realOpen(...args)
		requests.push(request)
		return request
	}

	await db.putChat(chat('chat'))
	const first = requests[0].result
	let closeCalls = 0
	const close = first.close.bind(first)
	first.close = () => {
		closeCalls += 1
		close()
	}
	first.dispatchEvent(versionChangeEvent())
	assert.equal(closeCalls, 1)

	const secondWrite = db.putChat(chat('chat', 2))
	// A stale connection event must not clear the newer opening promise.
	first.dispatchEvent(versionChangeEvent())
	await secondWrite
	assert.equal(requests.length, 2)
	await db.putChat(chat('chat', 3))
	assert.equal(requests.length, 2)
	assert.equal((await db.getChat('chat')).updated_at, 3)
})

test('rejected and synchronously failed opens permit retries', async () => {
	const factory = globalThis.indexedDB
	const realOpen = factory.open.bind(factory)
	let calls = 0
	factory.open = (...args) => {
		calls += 1
		if (calls === 1) {
			throw new Error('synchronous open failure')
		}
		if (calls === 2) {
			const request = { error: new Error('asynchronous open failure') }
			globalThis.queueMicrotask(() => request.onerror())
			return request
		}
		return realOpen(...args)
	}

	await assert.rejects(db.listChats(), /synchronous open failure/)
	await assert.rejects(db.listChats(), /asynchronous open failure/)
	await db.putChat(chat('retry'))
	assert.equal(calls, 3)
	assert.equal((await db.getChat('retry')).id, 'retry')
	assert.equal(calls, 3)
})

test('blocked opens allow retry and stale success cannot replace the newer cache entry', async () => {
	const factory = globalThis.indexedDB
	const realOpen = factory.open.bind(factory)
	let calls = 0
	let staleRequest
	let currentRequest
	factory.open = (...args) => {
		calls += 1
		if (calls === 1) {
			staleRequest = {}
			return staleRequest
		}
		currentRequest = realOpen(...args)
		return currentRequest
	}

	const staleOperation = db.listChats()
	staleRequest.onblocked()
	await db.listChats()
	assert.equal(calls, 2)
	const currentConnection = currentRequest.result

	const staleConnection = await requestResult(realOpen(DB_NAME, 3))
	staleRequest.result = staleConnection
	staleRequest.onsuccess()
	await staleOperation
	staleConnection.close()

	// If the stale success had replaced the cache, this event would leave the
	// stale promise cached and the next operation would not open a new connection.
	currentConnection.dispatchEvent(versionChangeEvent())
	await db.listChats()
	assert.equal(calls, 3)
})
