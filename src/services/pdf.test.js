/** Run: node --test src/services/pdf.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPdfTextAccumulator } from './pdf.js'

test('pageEntries keeps empty and post-cap pages without changing pages semantics', () => {
	const accumulation = createPdfTextAccumulator(5)
	accumulation.add(1, 'abcdef')
	accumulation.add(2, '')
	accumulation.add(3, 'xy')

	assert.deepEqual(accumulation.result(), {
		pages: [{ page: 1, chars: 5, text: 'abcde' }],
		pageEntries: [
			{ page: 1, chars: 6 },
			{ page: 2, chars: 0 },
			{ page: 3, chars: 2 },
		],
		total_chars: 5,
		truncated: true,
	})
})

test('uncapped extraction retains its old pages shape and describes empty pages separately', () => {
	const accumulation = createPdfTextAccumulator(100)
	accumulation.add(1, 'alpha')
	accumulation.add(2, '')
	accumulation.add(3, 'beta')

	assert.deepEqual(accumulation.result(), {
		pages: [
			{ page: 1, chars: 5, text: 'alpha' },
			{ page: 3, chars: 4, text: 'beta' },
		],
		pageEntries: [
			{ page: 1, chars: 5 },
			{ page: 2, chars: 0 },
			{ page: 3, chars: 4 },
		],
		total_chars: 9,
		truncated: false,
	})
})

test('a cap exactly at a page boundary is not truncation when later pages are empty', () => {
	const accumulation = createPdfTextAccumulator(5)
	accumulation.add(1, 'alpha')
	accumulation.add(2, '')

	assert.equal(accumulation.result().truncated, false)
	assert.deepEqual(accumulation.result().pageEntries, [
		{ page: 1, chars: 5 },
		{ page: 2, chars: 0 },
	])
})
