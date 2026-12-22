/** Run: node --test src/services/llm.test.js */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ERR_INTERRUPTED, streamCompletion } from './llm.js'

const connection = {
	base_url: 'https://api.mistral.ai/v1',
	provider_hint: 'openai_compatible',
}

function profile(streaming) {
	return {
		model: 'mistral-5-0-nano',
		streaming,
		reasoning: true,
	}
}

function mockFetch(t, response) {
	const original = globalThis.fetch
	globalThis.fetch = async () => response
	t.after(() => {
		globalThis.fetch = original
	})
}

test('non-streaming mistral thinking chunks are split from answer text', async (t) => {
	mockFetch(t, new Response(JSON.stringify({
		choices: [{
			message: {
				role: 'assistant',
				content: [
					{
						type: 'thinking',
						thinking: [
							{ type: 'text', text: 'erst ' },
							{ type: 'text', text: 'denken' },
						],
					},
					{ type: 'text', text: 'das ist die antwort' },
				],
			},
			finish_reason: 'stop',
		}],
	}), { status: 200 }))
	const deltas = []

	const result = await streamCompletion({
		connection,
		profile: profile(false),
		messages: [{ role: 'user', content: 'hallo' }],
		onDelta: (delta) => deltas.push(delta),
	})

	assert.equal(result.content, 'das ist die antwort')
	assert.equal(result.reasoning, 'erst denken')
	assert.deepEqual(deltas, [{ content: 'das ist die antwort', reasoning: 'erst denken' }])
	assert.equal(result.content.includes('[object Object]'), false)
})

test('streaming mistral content changes from thinking chunks to plain text', async (t) => {
	const chunks = [
		{
			choices: [{
				delta: {
					content: [{
						type: 'thinking',
						thinking: [{ type: 'text', text: 'ich ' }],
					}],
				},
			}],
		},
		{
			choices: [{
				delta: {
					content: [
						{
							type: 'thinking',
							thinking: [{ type: 'text', text: 'denke' }],
							closed: true,
						},
						{ type: 'text', text: 'hallo' },
					],
				},
			}],
		},
		{ choices: [{ delta: { content: ' welt' } }] },
	]
	const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
	mockFetch(t, new Response(body, { status: 200 }))
	const deltas = []

	const result = await streamCompletion({
		connection,
		profile: profile(true),
		messages: [{ role: 'user', content: 'hallo' }],
		onDelta: (delta) => deltas.push(delta),
	})

	assert.equal(result.content, 'hallo welt')
	assert.equal(result.reasoning, 'ich denke')
	assert.equal(deltas.map((delta) => delta.content).join(''), 'hallo welt')
	assert.equal(deltas.map((delta) => delta.reasoning).join(''), 'ich denke')
})

test('plain content and separate reasoning fields keep working', async (t) => {
	mockFetch(t, new Response(JSON.stringify({
		choices: [{
			message: {
				role: 'assistant',
				content: 'antwort',
				reasoning_content: 'gedanken',
			},
		}],
	}), { status: 200 }))

	const result = await streamCompletion({
		connection,
		profile: profile(false),
		messages: [{ role: 'user', content: 'hallo' }],
	})

	assert.equal(result.content, 'antwort')
	assert.equal(result.reasoning, 'gedanken')
})

/**
 * @param {Error} error what the second read fails with
 * @return {Response} stream that breaks after one delta
 */
function breakingResponse(error) {
	let reads = 0
	return new Response(new ReadableStream({
		pull(controller) {
			if (reads++ === 0) {
				controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"half"}}]}\n\n'))
			} else {
				controller.error(error)
			}
		},
	}), { status: 200 })
}

test('a connection lost mid-answer is reported as an interruption', async (t) => {
	const cause = new TypeError('network error')
	mockFetch(t, breakingResponse(cause))
	const deltas = []

	await assert.rejects(streamCompletion({
		connection,
		profile: profile(true),
		messages: [{ role: 'user', content: 'hallo' }],
		onDelta: (delta) => deltas.push(delta.content),
	}), (error) => error.kind === ERR_INTERRUPTED && error.cause === cause)
	assert.deepEqual(deltas, ['half'])
})

test('a manual stop mid-answer stays an AbortError', async (t) => {
	mockFetch(t, breakingResponse(new DOMException('aborted', 'AbortError')))

	await assert.rejects(streamCompletion({
		connection,
		profile: profile(true),
		messages: [{ role: 'user', content: 'hallo' }],
	}), { name: 'AbortError' })
})
