/** Run: node --test src/services/attachmentContent.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toApiContent, toApiHistory } from './attachmentContent.js'
import { estimateTokens } from './llm.js'

function image(id, messageId, name = `${id}.png`) {
	return {
		id,
		message_id: messageId,
		name,
		kind: 'image',
		mime: 'image/png',
		bytes: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
		w: 750,
		h: 750,
	}
}

function scan(page) {
	return {
		page,
		mime: 'image/jpeg',
		bytes: new Blob([new Uint8Array([page])], { type: 'image/jpeg' }),
		w: 20,
		h: 20,
	}
}

test('messages without attachments keep their plain string content', async () => {
	assert.equal(await toApiContent({ role: 'user', content: 'hallo' }), 'hallo')
	assert.equal(await toApiContent({ role: 'user', content: 'hallo', attachments: [] }), 'hallo')
})

test('mixed text, pdf and image attachments use openai content blocks', async () => {
	const records = [
		{ id: 'text', name: 'notes.md', kind: 'text', text: 'textinhalt' },
		{ id: 'pdf', name: 'document.pdf', kind: 'pdf', text: 'pdftext', pages: 2 },
		image('image', 'message'),
	]
	const content = await toApiContent({
		role: 'user',
		content: 'zusammenfassen',
		attachments: ['text', 'pdf', 'image'],
	}, { vision: true, attachments: records })

	assert.ok(Array.isArray(content))
	assert.equal(content.length, 4)
	assert.deepEqual(content[0], { type: 'text', text: 'zusammenfassen' })
	assert.match(content[1].text, /### datei: notes\.md/)
	assert.match(content[1].text, /textinhalt/)
	assert.match(content[2].text, /pdftext/)
	assert.deepEqual(content[3], {
		type: 'image_url',
		image_url: { url: 'data:image/png;base64,AQID' },
	})
	assert.equal(content.some((block) => block.type === 'file' || block.type === 'input_file'), false)
})

test('without vision text survives while image and pdf scan pixels become stubs', async () => {
	const records = [
		{ id: 'text', name: 'notes.txt', kind: 'text', text: 'bles' },
		image('image', 'message'),
		{
			id: 'scan',
			name: 'scan.pdf',
			kind: 'pdf',
			text: '',
			pages: 1,
			scans: [{ page: 1, mime: 'image/jpeg', bytes: new Blob(['jpeg']), w: 10, h: 10 }],
		},
	]
	const content = await toApiContent({
		role: 'user',
		content: '',
		attachments: ['text', 'image', 'scan'],
	}, { vision: false, attachments: records })

	assert.match(content[0].text, /bles/)
	assert.match(content[1].text, /profil kann keine bilder sehen/)
	assert.match(content[2].text, /profil kann keine bilder sehen/)
	assert.equal(content.some((block) => block.type === 'image_url'), false)
})

test('imageBudget false ages pixels but not pdf or plain text', async () => {
	const records = [
		image('image', 'message', 'alt.png'),
		{ id: 'pdf', name: 'alt.pdf', kind: 'pdf', text: 'bleibt drin' },
	]
	const content = await toApiContent({
		role: 'user',
		content: '',
		attachments: ['image', 'pdf'],
	}, { vision: true, imageBudget: false, attachments: records })

	assert.equal(content[0].text, '[anhang alt.png aus früherem turn, nicht mehr mitgesendet]')
	assert.match(content[1].text, /bleibt drin/)
})

test('history sends pixels only for the last two user turns', async () => {
	const messages = [
		{ id: 'u1', role: 'user', content: 'eins', attachments: ['i1', 't1'] },
		{ id: 'a1', role: 'assistant', content: 'antwort' },
		{ id: 'u2', role: 'user', content: 'zwei', attachments: ['i2'] },
		{ id: 'a2', role: 'assistant', content: 'antwort' },
		{ id: 'u3', role: 'user', content: 'drei', attachments: ['i3'] },
		{ id: 'u4', role: 'user', content: 'vier', attachments: ['i4'] },
	]
	const records = [
		image('i1', 'u1'),
		image('i2', 'u2'),
		image('i3', 'u3'),
		image('i4', 'u4'),
		{ id: 't1', name: 'alt.txt', kind: 'text', text: 'alter text bleibt' },
	]
	const history = await toApiHistory(messages, records, { vision: true })

	assert.match(history[0].content[1].text, /früherem turn/)
	assert.match(history[0].content[2].text, /alter text bleibt/)
	assert.match(history[2].content[1].text, /früherem turn/)
	assert.equal(history[4].content[1].type, 'image_url')
	assert.equal(history[5].content[1].type, 'image_url')
})

test('pdf scans become labelled image blocks when vision and budget allow them', async () => {
	const record = {
		id: 'scan',
		name: 'scan.pdf',
		kind: 'pdf',
		text: '',
		scans: [{ page: 2, mime: 'image/jpeg', bytes: new Blob([new Uint8Array([4])]), w: 20, h: 20 }],
	}
	const content = await toApiContent({
		role: 'user',
		content: '',
		attachments: ['scan'],
	}, { vision: true, attachments: [record] })

	assert.match(content[0].text, /seite 2/)
	assert.equal(content[1].type, 'image_url')
	assert.match(content[1].image_url.url, /^data:image\/jpeg;base64,/)
})

test('hybrid pdf mapping keeps text and adds truncation, coverage and scan blocks', async () => {
	const record = {
		id: 'hybrid',
		name: 'hybrid.pdf',
		kind: 'pdf',
		text: 'text von seite 1',
		pages: 5,
		truncated: true,
		scans: [scan(2), scan(4)],
		scan_coverage: {
			textless_pages: [2, 4, 5],
			rendered_pages: [2, 4],
			missing_pages: [5],
		},
	}
	const message = { role: 'user', content: 'prüfe das', attachments: ['hybrid'] }
	const content = await toApiContent(message, { vision: true, attachments: [record] })
	const texts = content.filter((block) => block.type === 'text').map((block) => block.text)

	assert.equal(message.content, 'prüfe das')
	assert.ok(texts.some((text) => text.includes('text von seite 1')))
	assert.ok(texts.some((text) => text.includes('pdf-text wurde gekürzt')))
	assert.ok(texts.some((text) => text.includes('seiten 2, 4 von 5 als bilder gerendert und mitgesendet')))
	assert.ok(texts.some((text) => text.includes('textlose seiten 5 nicht mitgesendet')))
	assert.equal(content.filter((block) => block.type === 'image_url').length, 2)
	assert.ok(texts.some((text) => text.includes('seite 2')))
	assert.ok(texts.some((text) => text.includes('seite 4')))
})

test('legacy partial scan coverage and truncation are explicit in outgoing text', async () => {
	const record = {
		id: 'partial',
		name: 'partial.pdf',
		kind: 'pdf',
		text: '',
		pages: 5,
		truncated: true,
		scans: [scan(1), scan(2), scan(3)],
	}
	const content = await toApiContent({
		role: 'user',
		content: '',
		attachments: ['partial'],
	}, { vision: true, attachments: [record] })
	const text = content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')

	assert.match(text, /pdf-text wurde gekürzt/)
	assert.match(text, /seiten 1–3 von 5 als bilder gerendert und mitgesendet/)
	assert.match(text, /textlose seiten 4–5 nicht mitgesendet/)
	assert.equal(content.filter((block) => block.type === 'image_url').length, 3)
})

test('without vision hybrid text survives and unsent scan pages are named', async () => {
	const record = {
		id: 'hybrid',
		name: 'hybrid.pdf',
		kind: 'pdf',
		text: 'text bleibt erhalten',
		pages: 3,
		scans: [scan(2)],
		scan_coverage: {
			textless_pages: [2],
			rendered_pages: [2],
			missing_pages: [],
		},
	}
	const content = await toApiContent({
		role: 'user',
		content: '',
		attachments: ['hybrid'],
	}, { vision: false, attachments: [record] })
	const text = content.map((block) => block.text).join('\n')

	assert.match(text, /text bleibt erhalten/)
	assert.match(text, /seiten 2 von 3 als bilder gerendert/)
	assert.match(text, /textlose seiten 2 nicht mitgesendet: profil kann keine bilder sehen/)
	assert.equal(content.some((block) => block.type === 'image_url'), false)
})

test('token estimate uses w*h/750 only for pixels still in the image budget', () => {
	const messages = [
		{ id: 'old', role: 'user', content: '', attachments: ['old-image'] },
		{ id: 'new', role: 'user', content: '', attachments: ['new-image'] },
		{ id: 'latest', role: 'user', content: '', attachments: ['latest-image'] },
	]
	const records = [image('old-image', 'old'), image('new-image', 'new'), image('latest-image', 'latest')]
	const withVision = estimateTokens(messages, records, true)
	const withoutVision = estimateTokens(messages, records, false)

	// Two current 750*750 images cost 1500 tokens; the aged one is a text stub.
	assert.ok(withVision >= 1500)
	assert.ok(withVision > withoutVision + 1400)
})
