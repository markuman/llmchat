/** Run: node --test src/services/archive.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { archiveChat, archiveSlug, loadArchive, parseArchive } from './archive.js'

const CREATED = '2026-12-18T23:00:00.000Z'

test('archive JSON preserves the conversation without configuration or tool logs', () => {
	const content = archiveChat([
		{ role: 'user', content: 'frage\nmit zeilenumbruch', ts: 10, tool_log: [{ secret: true }] },
		{ role: 'assistant', content: 'antwort', ts: 20, reasoning: 'gedanke', model: 'model-a' },
		{ role: 'note', content: 'nicht exportieren' },
		{ role: 'user', content: 'pending', pending: true },
	], [], { title: 'Grüße aus Köln', createdAt: CREATED, slug: 'slug' })
	const data = JSON.parse(content)

	assert.equal(data.format, 'llmchat')
	assert.equal(data.version, 1)
	assert.equal(data.title, 'Grüße aus Köln')
	assert.equal(data.created_at, CREATED)
	assert.deepEqual(data.messages.map((message) => message.content), ['frage\nmit zeilenumbruch', 'antwort'])
	assert.equal(data.messages[1].reasoning, 'gedanke')
	assert.equal(data.messages[1].model, 'model-a')
	assert.equal(JSON.stringify(data).includes('secret'), false)
	assert.equal(JSON.stringify(data).includes('profile'), false)
	assert.equal(parseArchive(content).createdAt, Date.parse(CREATED))
})

test('attachments get numbered relative paths and metadata but no inline bytes', () => {
	const records = [
		{ id: 'image', name: 'shot one.png', kind: 'image', mime: 'image/png', bytes: new Blob(['image']), w: 20, h: 10 },
		{ id: 'text', name: 'notes.txt', kind: 'text', mime: 'text/plain', bytes: new Blob(['text']), text: 'textinhalt' },
	]
	const content = archiveChat([
		{ role: 'user', content: '', attachments: ['image', 'text'], ts: 1 },
		{ role: 'assistant', content: 'fertig', ts: 2 },
	], records, { title: 'chat', createdAt: CREATED, slug: 'slug' })
	const data = JSON.parse(content)
	const attachments = data.messages[0].attachments

	assert.deepEqual(attachments.map((attachment) => attachment.path), [
		'slug.attachments/01-shot_one.png',
		'slug.attachments/02-notes.txt',
	])
	assert.equal(attachments[0].w, 20)
	assert.equal(attachments[1].text, 'textinhalt')
	assert.equal(attachments.some((attachment) => 'bytes' in attachment), false)
	assert.deepEqual(records.map((record) => record.archive_name), ['01-shot_one.png', '02-notes.txt'])
})

test('missing local attachment records abort instead of producing broken references', () => {
	assert.throws(() => archiveChat([
		{ role: 'user', content: '', attachments: ['missing'] },
	], []), /nicht mehr lokal verfügbar/)
	assert.equal(archiveChat([{ role: 'note', content: 'nur notiz' }]), '')
})

test('parser rejects unsupported documents and unsafe attachment paths', () => {
	assert.throws(() => parseArchive('not json'), /expected JSON/)
	assert.throws(() => parseArchive(JSON.stringify({ format: 'llmchat', version: 99, messages: [] })), /unsupported/)
	const data = {
		format: 'llmchat',
		version: 1,
		created_at: CREATED,
		messages: [{ role: 'user', content: 'x', attachments: [{ name: 'x', path: '../secret', kind: 'text' }] }],
	}
	assert.throws(() => parseArchive(JSON.stringify(data)), /safe relative path/)
	assert.throws(() => parseArchive(JSON.stringify({
		format: 'llmchat',
		version: 1,
		created_at: CREATED,
		messages: [{ role: 'user', content: '' }],
	})), /empty message/)
	assert.throws(() => parseArchive(JSON.stringify({
		format: 'llmchat',
		version: 1,
		created_at: 'tomorrow',
		messages: [{ role: 'user', content: 'x' }],
	})), /canonical ISO/)
})

test('loader reads the main file and sidecar blobs relative to the archive', async () => {
	const content = archiveChat([
		{ role: 'user', content: 'datei bitte', attachments: ['text'], ts: 1 },
	], [{ id: 'text', name: 'notes.txt', kind: 'text', mime: 'text/plain', text: 'gespeichert' }], {
		title: 'chat',
		createdAt: CREATED,
		slug: 'chat',
	})
	const files = new Map([
		['Archive/chat.llmchat', { bytes: new TextEncoder().encode(content), mime: 'application/json' }],
		['Archive/chat.attachments/01-notes.txt', { bytes: new TextEncoder().encode('bytes'), mime: 'text/plain' }],
	])
	const reads = []
	const result = await loadArchive('Archive/chat.llmchat', async (path) => {
		reads.push(path)
		return files.get(path) ?? { error: 'missing' }
	})

	assert.deepEqual(reads, ['Archive/chat.llmchat', 'Archive/chat.attachments/01-notes.txt'])
	assert.equal(result.warnings.length, 0)
	assert.equal(result.messages[0].attachments[0].text, 'gespeichert')
	assert.ok(result.messages[0].attachments[0].bytes instanceof Blob)
	assert.equal(await result.messages[0].attachments[0].bytes.text(), 'bytes')
	assert.equal('path' in result.messages[0].attachments[0], false)
})

test('loader refuses attachments outside the exact archive sidecar', async () => {
	for (const path of ['secret.txt', 'other.attachments/secret.txt', 'chat.attachments/nested/secret.txt']) {
		const document = {
			format: 'llmchat',
			version: 1,
			created_at: CREATED,
			messages: [{
				role: 'user',
				content: 'x',
				attachments: [{ name: 'secret', path, kind: 'text', mime: 'text/plain' }],
			}],
		}
		await assert.rejects(loadArchive('Archive/chat.llmchat', async (requestPath) => ({
			bytes: new TextEncoder().encode(requestPath === 'Archive/chat.llmchat' ? JSON.stringify(document) : 'secret'),
		})), /inside chat\.attachments/)
	}
})

test('loader prefers the detected MIME for corrected binary attachments', async () => {
	const document = {
		format: 'llmchat',
		version: 1,
		created_at: CREATED,
		messages: [{
			role: 'user',
			content: 'bild',
			attachments: [{ name: 'shot.webp', path: 'chat.attachments/01-shot.jpg', kind: 'image', mime: 'image/webp' }],
		}],
	}
	const result = await loadArchive('chat.llmchat', async (path) => (path === 'chat.llmchat'
		? { bytes: new TextEncoder().encode(JSON.stringify(document)) }
		: { bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg; charset=binary' }))

	assert.equal(result.messages[0].attachments[0].mime, 'image/jpeg')
	assert.equal(result.messages[0].attachments[0].bytes.type, 'image/jpeg')
})

test('loader rejects a kind that contradicts the detected MIME', async () => {
	const document = {
		format: 'llmchat',
		version: 1,
		created_at: CREATED,
		messages: [{
			role: 'user',
			content: 'bild',
			attachments: [{ name: 'shot.png', path: 'chat.attachments/01-shot.png', kind: 'image', mime: 'image/png' }],
		}],
	}
	await assert.rejects(loadArchive('chat.llmchat', async (path) => (path === 'chat.llmchat'
		? { bytes: new TextEncoder().encode(JSON.stringify(document)) }
		: { bytes: new Uint8Array([1]), mime: 'text/plain' })), /kind\/MIME mismatch/)
})

test('PDF scan omission is explicit instead of silently losing context', async () => {
	const document = {
		format: 'llmchat',
		version: 1,
		created_at: CREATED,
		messages: [{
			role: 'user',
			content: 'pdf',
			attachments: [{
				name: 'doc.pdf',
				path: 'chat.attachments/01-doc.pdf',
				kind: 'pdf',
				mime: 'application/pdf',
				scan_coverage: { rendered_pages: [1] },
			}],
		}],
	}
	const result = await loadArchive('chat.llmchat', async (path) => (path === 'chat.llmchat'
		? { bytes: new TextEncoder().encode(JSON.stringify(document)) }
		: { bytes: new Uint8Array([1]), mime: 'application/pdf' }))

	assert.match(result.warnings[0], /rendered PDF page images/)
	assert.equal(result.messages[0].attachments[0].kind, 'pdf')
})

test('missing or empty sidecars leave readable text and report a warning', async () => {
	const content = archiveChat([
		{ role: 'user', content: '', attachments: ['image'] },
	], [{ id: 'image', name: 'shot.png', kind: 'image', mime: 'image/png' }], {
		title: 'chat',
		createdAt: CREATED,
		slug: 'chat',
	})
	for (const failure of [{ error: 'missing' }, { bytes: new ArrayBuffer(0) }]) {
		const result = await loadArchive('chat.llmchat', async (path) => (
			path === 'chat.llmchat'
				? { bytes: new TextEncoder().encode(content) }
				: failure
		))

		assert.equal(result.warnings.length, 1)
		assert.equal(result.messages[0].content, '[attachment could not be imported]')
		assert.deepEqual(result.messages[0].attachments, [])
	}
})

test('archive slug matches the server date-title shape', () => {
	assert.equal(archiveSlug('Grüße aus Köln', CREATED), '2026-12-18-gruesse-aus-koeln')
})
