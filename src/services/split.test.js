/** Run: node --test src/services/split.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clampSplit, DEFAULT_SPLIT, MIN_CHAT_HEIGHT, MIN_DOCK_HEIGHT } from './split.js'

test('split starts in the middle', () => {
	assert.equal(DEFAULT_SPLIT, 0.5)
	assert.equal(clampSplit(DEFAULT_SPLIT, 1000), 0.5)
})

test('neither half can be dragged below its minimum', () => {
	assert.equal(clampSplit(0, 1000) * 1000, MIN_CHAT_HEIGHT)
	assert.equal(Math.round((1 - clampSplit(1, 1000)) * 1000), MIN_DOCK_HEIGHT)
	assert.equal(clampSplit(0.6, 1000), 0.6)
})

test('without room for both minimums the halves are equal', () => {
	assert.equal(clampSplit(0.9, 300), 0.5)
	assert.equal(clampSplit(0.9, 0), 0.5)
	assert.equal(clampSplit(NaN, 1000), 0.5)
})
