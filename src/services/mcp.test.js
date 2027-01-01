/** Run: node --test src/services/mcp.test.js
 * Legacy proxy and direct-browser MCP transports, including streamed answers.
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, beforeEach, test } from 'node:test'

async function unexpected(message) {
	throw new Error(message)
}

const harness = {
	axiosCalls: [],
	fetchCalls: [],
	axiosPost: () => unexpected('unexpected axios'),
}
globalThis.__mcpTransportTest = harness
const STATE = 'globalThis.__mcpTransportTest'
const stubs = {
	'@nextcloud/axios': `export default {
		post: (...args) => ${STATE}.axiosPost(...args),
		isCancel: () => false,
	}`,
	'@nextcloud/router': 'export const generateUrl = (path) => `https://cloud.invalid${path}`',
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (Object.hasOwn(stubs, specifier)) {
			return {
				url: `data:text/javascript;charset=utf-8,${encodeURIComponent(stubs[specifier])}`,
				shortCircuit: true,
			}
		}
		return nextResolve(specifier, context)
	},
})

const {
	McpAuthRequired,
	PROTOCOL_VERSION,
	callTool,
	definitionsFor,
	describeFunction,
	invalidate,
	listTools,
} = await import('./mcp.js')

const originalFetch = globalThis.fetch
const encoder = new TextEncoder()
let nextServerId = 1

function makeServer(overrides = {}) {
	const id = nextServerId++
	return {
		id,
		name: `server-${id}`,
		slug: `server${id}`,
		url: `https://mcp-${id}.invalid/rpc`,
		auth_type: 'none',
		updated_at: 1,
		...overrides,
	}
}

function tool(name) {
	return {
		name,
		description: `${name} description`,
		inputSchema: { type: 'object', properties: {} },
	}
}

function jsonAnswer(request, result, headers = {}) {
	return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...headers },
	})
}

function openSse() {
	return new Response(new ReadableStream({ start() {} }), {
		status: 200,
		headers: { 'Content-Type': 'text/event-stream' },
	})
}

function mockAxios(handler) {
	harness.axiosPost = async (url, body, options) => {
		const request = JSON.parse(body.payload)
		const call = { url, body, options, request }
		harness.axiosCalls.push(call)
		return handler(request, call)
	}
}

function mockFetch(handler) {
	globalThis.fetch = async (url, options) => {
		const request = JSON.parse(options.body)
		const call = { url, options, request }
		harness.fetchCalls.push(call)
		return handler(request, call)
	}
}

function proxyEnvelope(request, result, sessionId = 'legacy-session') {
	return {
		ok: true,
		message: request.id === undefined ? null : { jsonrpc: '2.0', id: request.id, result },
		session_id: sessionId,
	}
}

beforeEach(() => {
	invalidate()
	harness.axiosCalls = []
	harness.fetchCalls = []
	harness.axiosPost = () => unexpected('unexpected axios')
	globalThis.fetch = () => unexpected('unexpected fetch')
})

afterEach(() => {
	globalThis.fetch = originalFetch
	invalidate()
})

test('legacy records keep using the proxy payload and never fetch directly', async () => {
	mockAxios((request) => {
		const result = request.method === 'initialize'
			? { instructions: 'from proxy' }
			: request.method === 'tools/list' ? { tools: [tool('legacy_tool')] } : null
		return { data: proxyEnvelope(request, result) }
	})
	mockFetch(() => unexpected('direct fetch must not be used'))
	const server = makeServer({ auth_type: 'bearer', token: 'must-not-leak' })

	const catalogue = await listTools(server)

	assert.equal(catalogue.instructions, 'from proxy')
	assert.deepEqual(catalogue.tools.map((entry) => entry.name), ['legacy_tool'])
	assert.equal(harness.fetchCalls.length, 0)
	assert.equal(harness.axiosCalls.length, 3)
	assert.deepEqual(harness.axiosCalls.map((call) => call.body.session_id), [null, 'legacy-session', 'legacy-session'])
	for (const call of harness.axiosCalls) {
		assert.equal(call.url, `https://cloud.invalid/apps/llmchat/api/v1/mcp/${server.id}/rpc`)
		assert.deepEqual(Object.keys(call.body).sort(), ['payload', 'session_id'])
		assert.equal(call.body.payload, JSON.stringify(call.request))
		assert.equal(call.body.payload.includes('must-not-leak'), false)
	}
})

test('direct JSON uses raw RPC, bearer auth, session headers and batch answers', async () => {
	mockFetch((request) => {
		if (request.method === 'initialize') {
			return jsonAnswer(request, { instructions: 'direct' }, { 'Mcp-Session-Id': 'direct-session' })
		}
		if (request.method === 'notifications/initialized') {
			return new Response('', { status: 200 })
		}
		return new Response(JSON.stringify([
			{ jsonrpc: '2.0', id: request.id + 1000, result: { tools: [tool('wrong_tool')] } },
			{ jsonrpc: '2.0', id: String(request.id), result: { tools: [tool('direct_tool')] } },
		]), { status: 200, headers: { 'Content-Type': 'application/json' } })
	})
	const server = makeServer({ connection_mode: 'client', auth_type: 'bearer', token: 'direct-secret' })

	const catalogue = await listTools(server)

	assert.equal(catalogue.instructions, 'direct')
	assert.deepEqual(catalogue.tools.map((entry) => entry.name), ['direct_tool'])
	assert.equal(harness.axiosCalls.length, 0)
	assert.equal(harness.fetchCalls.length, 3)
	for (const call of harness.fetchCalls) {
		assert.equal(call.url, server.url)
		assert.equal(call.options.method, 'POST')
		assert.equal(call.options.credentials, 'omit')
		assert.equal(call.options.body, JSON.stringify(call.request))
		assert.equal(call.options.headers['Content-Type'], 'application/json')
		assert.equal(call.options.headers.Accept, 'application/json, text/event-stream')
		assert.equal(call.options.headers.Authorization, 'Bearer direct-secret')
		assert.equal(Object.hasOwn(call.options.headers, 'requestverificationtoken'), false)
	}
	assert.equal(Object.hasOwn(harness.fetchCalls[0].options.headers, 'MCP-Protocol-Version'), false)
	assert.equal(Object.hasOwn(harness.fetchCalls[0].options.headers, 'Mcp-Session-Id'), false)
	for (const call of harness.fetchCalls.slice(1)) {
		assert.equal(call.options.headers['MCP-Protocol-Version'], PROTOCOL_VERSION)
		assert.equal(call.options.headers['Mcp-Session-Id'], 'direct-session')
	}
})

test('direct follow-up requests use the negotiated protocol version', async () => {
	mockFetch((request) => {
		if (request.method === 'initialize') {
			return jsonAnswer(request, { protocolVersion: '2025-03-26' }, { 'Mcp-Session-Id': 'older-session' })
		}
		if (request.method === 'notifications/initialized') {
			return new Response(null, { status: 202 })
		}
		return jsonAnswer(request, { tools: [] })
	})
	const server = makeServer({ connection_mode: 'client' })

	await listTools(server)

	assert.equal(harness.fetchCalls.length, 3)
	for (const call of harness.fetchCalls.slice(1)) {
		assert.equal(call.options.headers['MCP-Protocol-Version'], '2025-03-26')
	}
})

test('direct mode rejects an unsupported negotiated protocol version', async () => {
	mockFetch((request) => jsonAnswer(request, { protocolVersion: '1999-01-01' }))
	const server = makeServer({ connection_mode: 'client' })

	await assert.rejects(listTools(server), /unsupported MCP protocol version/)
	assert.equal(harness.fetchCalls.length, 1)
	assert.equal(harness.axiosCalls.length, 0)
})

test('direct SSE handles split CRLF and multiline data, then cancels an open stream', async () => {
	let cancelled = false
	mockFetch((request) => {
		if (request.method === 'initialize') {
			return jsonAnswer(request, {}, { 'Mcp-Session-Id': 'sse-session' })
		}
		if (request.method === 'notifications/initialized') {
			return new Response(null, { status: 204 })
		}

		const unrelated = { jsonrpc: '2.0', id: request.id + 1000, result: { tools: [tool('wrong_tool')] } }
		const chunks = [
			`event: message\r\nid: unrelated\r\ndata: ${JSON.stringify(unrelated)}\r`,
			'\n\r\ndata: {"jsonrpc":"2.0",\r',
			`\ndata: "id":${JSON.stringify(request.id)},"result":{"tools":[\r\n`,
			'data: {"name":"stream_tool","description":"stream","inputSchema":{"type":"object"}}]}}\r\n\r\n',
		]
		return new Response(new ReadableStream({
			start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(encoder.encode(chunk))
				}
				// Deliberately keep the stream open after the matching answer.
			},
			cancel() {
				cancelled = true
			},
		}), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
	})
	const server = makeServer({ connection_mode: 'client', token: 'must-not-be-sent' })

	const catalogue = await listTools(server)

	assert.deepEqual(catalogue.tools.map((entry) => entry.name), ['stream_tool'])
	assert.equal(cancelled, true)
	assert.equal(harness.fetchCalls.length, 3)
	assert.equal(harness.axiosCalls.length, 0)
	assert.ok(harness.fetchCalls.every((call) => !Object.hasOwn(call.options.headers, 'Authorization')))
})

test('direct 401 becomes the existing auth-required error', async () => {
	mockFetch(() => new Response('denied', { status: 401 }))
	const server = makeServer({ connection_mode: 'client', auth_type: 'bearer', token: 'secret' })

	await assert.rejects(listTools(server), (error) => error instanceof McpAuthRequired && error.server === server)
	assert.equal(harness.fetchCalls.length, 1)
	assert.equal(harness.axiosCalls.length, 0)
})

test('a direct network error explains the browser-side checks and never falls back', async () => {
	mockFetch(() => {
		throw new TypeError('Failed to fetch')
	})
	const server = makeServer({ connection_mode: 'client' })

	await assert.rejects(listTools(server), /CORS\/origin headers, mixed content and private-network rules/)
	assert.equal(harness.axiosCalls.length, 0)
})

test('invalid direct auth and connection modes fail closed without network or proxy', async () => {
	mockFetch(() => unexpected('network must not be reached'))
	const oauth = makeServer({ connection_mode: 'client', auth_type: 'oauth', token: 'secret' })
	const missing = makeServer({ connection_mode: 'client', auth_type: 'bearer' })
	const unknownAuth = makeServer({ connection_mode: 'client', auth_type: 'magic' })
	const unknownMode = makeServer({ connection_mode: 'browser-ish' })

	await assert.rejects(listTools(oauth), /oauth is not supported/)
	await assert.rejects(listTools(missing), McpAuthRequired)
	await assert.rejects(listTools(unknownAuth), /requires auth_type none or bearer/)
	await assert.rejects(listTools(unknownMode), /unsupported MCP connection mode/)
	assert.equal(harness.fetchCalls.length, 0)
	assert.equal(harness.axiosCalls.length, 0)
})

test('a 404 with a session reinitializes and retries the request once', async () => {
	let initializes = 0
	let lists = 0
	mockFetch((request, call) => {
		if (request.method === 'initialize') {
			initializes++
			const session = initializes === 1 ? 'old-session' : 'new-session'
			return jsonAnswer(request, {}, { 'Mcp-Session-Id': session })
		}
		if (request.method === 'notifications/initialized') {
			return new Response(null, { status: 202 })
		}
		lists++
		if (lists === 1) {
			assert.equal(call.options.headers['Mcp-Session-Id'], 'old-session')
			return new Response(null, { status: 404 })
		}
		assert.equal(call.options.headers['Mcp-Session-Id'], 'new-session')
		return jsonAnswer(request, { tools: [tool('recovered_tool')] })
	})
	const server = makeServer({ connection_mode: 'client' })

	const catalogue = await listTools(server)

	assert.deepEqual(catalogue.tools.map((entry) => entry.name), ['recovered_tool'])
	assert.equal(initializes, 2)
	assert.equal(lists, 2)
	assert.equal(harness.fetchCalls.length, 6)
})

test('a 202 to a tool call is not treated as a successful empty result', async () => {
	mockFetch((request) => {
		if (request.method === 'initialize') {
			return jsonAnswer(request, {})
		}
		if (request.method === 'notifications/initialized') {
			return new Response(null, { status: 202 })
		}
		if (request.method === 'tools/list') {
			return jsonAnswer(request, { tools: [tool('side_effect')] })
		}
		return new Response(null, { status: 202 })
	})
	const server = makeServer({ connection_mode: 'client' })
	const { definitions } = await definitionsFor([server])
	const name = definitions[0].function.name

	await assert.rejects(callTool(name, {}), /without answering/)
	assert.equal(harness.fetchCalls.length, 4)
	assert.equal(harness.axiosCalls.length, 0)
})

test('direct responses over 4 MiB are rejected while reading', async () => {
	mockFetch(() => new Response('x'.repeat(4 * 1024 * 1024 + 1), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	}))
	const server = makeServer({ connection_mode: 'client' })

	await assert.rejects(listTools(server), /answer is too large/)
	assert.equal(harness.axiosCalls.length, 0)
})

test('aborting a direct open stream preserves AbortError and aborts fetch', async () => {
	mockFetch(() => openSse())
	const controller = new AbortController()
	const server = makeServer({ connection_mode: 'client' })

	const pending = listTools(server, { signal: controller.signal })
	controller.abort()

	await assert.rejects(pending, { name: 'AbortError' })
	assert.equal(harness.fetchCalls[0].options.signal.aborted, true)
})

test('direct timeout covers an open stream and aborts fetch', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	mockFetch(() => openSse())
	const server = makeServer({ connection_mode: 'client' })

	const pending = listTools(server)
	t.mock.timers.tick(15000)

	await assert.rejects(pending, /did not answer within 15 seconds/)
	assert.equal(harness.fetchCalls[0].options.signal.aborted, true)
})

test('connection mode changes the catalogue key and reinitializes the session', async () => {
	mockAxios((request) => {
		const result = request.method === 'tools/list' ? { tools: [tool('proxy_tool')] } : {}
		return { data: proxyEnvelope(request, result, 'proxy-session') }
	})
	const server = makeServer()
	await listTools(server)
	assert.equal(harness.axiosCalls.length, 3)

	mockFetch((request) => {
		if (request.method === 'notifications/initialized') {
			return new Response(null, { status: 202 })
		}
		const result = request.method === 'tools/list' ? { tools: [tool('direct_tool')] } : {}
		return jsonAnswer(request, result, { 'Mcp-Session-Id': 'direct-session' })
	})
	server.connection_mode = 'client'
	const catalogue = await listTools(server)

	assert.deepEqual(catalogue.tools.map((entry) => entry.name), ['direct_tool'])
	assert.equal(harness.axiosCalls.length, 3)
	assert.equal(harness.fetchCalls.length, 3)
	assert.equal(harness.fetchCalls[1].options.headers['Mcp-Session-Id'], 'direct-session')
})

test('invalidate removes only the requested server registry entries, or all', async () => {
	mockFetch((request) => {
		if (request.method === 'notifications/initialized') {
			return new Response(null, { status: 202 })
		}
		const result = request.method === 'tools/list' ? { tools: [tool('shared_name')] } : {}
		return jsonAnswer(request, result)
	})
	const first = makeServer({ connection_mode: 'client', slug: 'first' })
	const second = makeServer({ connection_mode: 'client', slug: 'second' })
	const { definitions } = await definitionsFor([first, second])
	const names = definitions.map((definition) => definition.function.name)
	assert.equal(names.length, 2)
	assert.ok(names.every((name) => describeFunction(name) !== null))

	invalidate(first.id)
	assert.equal(describeFunction(names[0]), null)
	assert.notEqual(describeFunction(names[1]), null)
	invalidate()
	assert.equal(describeFunction(names[1]), null)
})
