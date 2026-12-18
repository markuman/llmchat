/** Run: node --test src/services/attachments.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	MAX_ATTACHMENT_BYTES,
	MAX_TEXT_BYTES,
	prepareAttachment,
	prepareExtractedPdf,
} from './attachments.js'

function extractedHybrid() {
	return {
		pages: [
			{ page: 1, chars: 5, text: 'alpha' },
			{ page: 3, chars: 4, text: 'beta' },
		],
		pageEntries: [
			{ page: 1, chars: 10 },
			{ page: 2, chars: 0 },
			{ page: 3, chars: 8 },
			{ page: 4, chars: 0 },
			{ page: 5, chars: 0 },
			{ page: 6, chars: 0 },
		],
		num_pages: 6,
		total_chars: 9,
		truncated: true,
	}
}

function scan(page) {
	return {
		page,
		mime: 'image/jpeg',
		bytes: new Blob(['jpeg'], { type: 'image/jpeg' }),
		w: 20,
		h: 10,
	}
}

test('hybrid pdf preparation keeps text and caps scans with explicit missing pages', async () => {
	const rendered = []
	const result = await prepareExtractedPdf(extractedHybrid(), true, async (page) => {
		rendered.push(page)
		return scan(page)
	})

	assert.equal(result.text, 'alpha\n\nbeta')
	assert.equal(result.pages, 6)
	assert.equal(result.truncated, true)
	assert.deepEqual(rendered, [2, 4, 5])
	assert.deepEqual(result.scans.map((image) => image.page), [2, 4, 5])
	assert.deepEqual(result.scan_coverage, {
		textless_pages: [2, 4, 5, 6],
		rendered_pages: [2, 4, 5],
		missing_pages: [6],
	})
})

test('without vision hybrid text remains with missing-page metadata, while pure scans are rejected', async () => {
	let rendered = false
	const render = async (page) => {
		rendered = true
		return scan(page)
	}
	const hybrid = await prepareExtractedPdf(extractedHybrid(), false, render)
	assert.equal(hybrid.text, 'alpha\n\nbeta')
	assert.deepEqual(hybrid.scans, [])
	assert.deepEqual(hybrid.scan_coverage.missing_pages, [2, 4, 5, 6])
	assert.equal(rendered, false)

	await assert.rejects(
		prepareExtractedPdf({
			pages: [],
			pageEntries: [{ page: 1, chars: 0 }, { page: 2, chars: 0 }],
			num_pages: 2,
			total_chars: 0,
			truncated: false,
		}, false, render),
		/pdf seiten 1, 2 haben keinen textlayer; profil kann keine bilder sehen/,
	)
	assert.equal(rendered, false)

	const result = await prepareExtractedPdf({
		pages: [
			{ page: 1, chars: 5, text: 'alpha' },
			{ page: 2, chars: 4, text: 'beta' },
		],
		pageEntries: [{ page: 1, chars: 5 }, { page: 2, chars: 4 }],
		num_pages: 2,
		truncated: false,
	}, false, render)
	assert.equal(result.text, 'alpha\n\nbeta')
	assert.equal(result.truncated, false)
	assert.deepEqual(result.scans, [])
	assert.deepEqual(result.scan_coverage, {
		textless_pages: [],
		rendered_pages: [],
		missing_pages: [],
	})
	assert.equal(rendered, false)
})

test('a failed scan aborts preparation instead of returning partial coverage', async () => {
	await assert.rejects(
		prepareExtractedPdf(extractedHybrid(), true, async (page) => {
			if (page === 4) {
				throw new Error('canvas failed')
			}
			return scan(page)
		}),
		/canvas failed/,
	)
})

for (const [kind, name, type] of [
	['image', 'photo.png', 'image/png'],
	['pdf', 'document.pdf', 'application/pdf'],
	['text', 'notes.txt', 'text/plain'],
]) {
	test(`${kind} over 10 MiB is rejected before arrayBuffer`, async () => {
		let reads = 0
		const file = {
			name,
			type,
			size: MAX_ATTACHMENT_BYTES + 1,
			arrayBuffer: async () => {
				reads++
				return new ArrayBuffer(0)
			},
		}

		await assert.rejects(
			prepareAttachment(file, { vision: true }),
			/maximal 10 mib \(10485760 bytes\) pro anhang/,
		)
		assert.equal(reads, 0)
	})
}

test('the stricter text limit also rejects before arrayBuffer', async () => {
	let reads = 0
	const file = {
		name: 'notes.txt',
		type: 'text/plain',
		size: MAX_TEXT_BYTES + 1,
		arrayBuffer: async () => {
			reads++
			return new ArrayBuffer(0)
		},
	}

	assert.equal(MAX_ATTACHMENT_BYTES, 10485760)
	await assert.rejects(prepareAttachment(file), /textdatei ist größer als 200 kb/)
	assert.equal(reads, 0)
})
