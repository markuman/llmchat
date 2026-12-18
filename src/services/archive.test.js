/** Run: node --test src/services/archive.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { archiveMarkdown, archiveSlug } from './archive.js'

test('plain archive markdown keeps the existing turn formatting', () => {
	const markdown = archiveMarkdown([
		{ role: 'user', content: 'frage' },
		{ role: 'assistant', content: 'antwort\nzeile 2' },
	])
	assert.equal(markdown, 'frage\n\n---\n\n> > antwort\n> > zeile 2')
})

test('attachment-only turns get numbered relative image and file links', () => {
	const records = [
		{ id: 'image', name: 'shot one.png', kind: 'image' },
		{ id: 'pdf', name: 'document.pdf', kind: 'pdf' },
	]
	const markdown = archiveMarkdown([
		{ role: 'user', content: '', attachments: ['image', 'pdf'] },
		{ role: 'assistant', content: 'fertig' },
	], records, '2026-12-18-test')

	const expected = [
		'![shot one.png](2026-12-18-test.attachments/01-shot_one.png)',
		'',
		'[document.pdf](2026-12-18-test.attachments/02-document.pdf)',
		'',
		'---',
		'',
		'> > fertig',
	].join('\n')
	assert.equal(markdown, expected)
	assert.deepEqual(records.map((record) => record.archive_name), ['01-shot_one.png', '02-document.pdf'])
})

test('numbering continues across turns and markdown labels are escaped', () => {
	const records = [
		{ id: 'one', name: 'a].png', kind: 'image' },
		{ id: 'two', name: 'code.py', kind: 'text' },
	]
	const markdown = archiveMarkdown([
		{ role: 'user', content: 'eins', attachments: ['one'] },
		{ role: 'user', content: 'zwei', attachments: ['two'] },
	], records, 'slug')

	assert.ok(markdown.includes('![a\\].png](slug.attachments/01-a_.png)'))
	assert.ok(markdown.includes('[code.py](slug.attachments/02-code.py)'))
})

test('missing local attachment records abort instead of producing broken links', () => {
	assert.throws(() => archiveMarkdown([
		{ role: 'user', content: '', attachments: ['missing'] },
	], []), /nicht mehr lokal verfügbar/)
})

test('archive slug matches the server date-title shape', () => {
	assert.equal(archiveSlug('Grüße aus Köln', '2026-12-18T23:00:00.000Z'), '2026-12-18-gruesse-aus-koeln')
})
