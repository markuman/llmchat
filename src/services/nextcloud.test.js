/** Run: node --test src/services/nextcloud.test.js */

/* eslint @stylistic/max-statements-per-line: off */

import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const STATE = Symbol.for('llmchat.nextcloud-test')
globalThis[STATE] = { uid: 'alice', token: 'test-token' }
const asModule = (source) => `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL?.endsWith('/src/services/vmFiles.js') && specifier === './vm.js') {
			return { url: asModule('export const vmService = {}'), shortCircuit: true }
		}
		if (specifier === '@nextcloud/auth') {
			return {
				url: asModule(`
					export function getCurrentUser() { return { uid: globalThis[Symbol.for('llmchat.nextcloud-test')].uid } }
					export function getRequestToken() { return globalThis[Symbol.for('llmchat.nextcloud-test')].token }
				`),
				shortCircuit: true,
			}
		}
		if (specifier === '@nextcloud/router') {
			return {
				url: asModule(`
					export function generateRemoteUrl(path) { return 'https://cloud.example/remote.php/' + path }
					export function generateOcsUrl(path) { return 'https://cloud.example/ocs/' + path }
					export function generateUrl(path) { return 'https://cloud.example/' + path }
				`),
				shortCircuit: true,
			}
		}
		return nextResolve(specifier, context)
	},
})

const nc = await import('./nextcloud.js')
const { createVmFiles } = await import('./vmFiles.js')

function deferred() {
	let resolve
	let reject
	const promise = new Promise((res, rej) => { resolve = res; reject = rej })
	return { promise, resolve, reject }
}

function mockFetch(t, implementation) {
	const calls = []
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		calls.push({ url, options })
		return implementation(url, options)
	})
	return calls
}

function pendingFetch(started) {
	return (url, options) => new Promise((resolve, reject) => {
		started.resolve()
		const abort = () => reject(options.signal.reason)
		if (options.signal.aborted) {
			abort()
			return
		}
		options.signal.addEventListener('abort', abort, { once: true })
	})
}

function statXml({ directory = false, length = '123', etag = '&quot;abc&amp;123&quot;', mime = 'application/octet-stream', permissions } = {}) {
	const davPermissions = permissions ?? (directory ? 'RGDNVCK' : 'RGDNVW')
	return `<?xml version="1.0"?>
		<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
			<d:response>
				<d:href>/remote.php/dav/files/alice/Documents/a.bin</d:href>
				<d:propstat><d:prop><d:getetag>"wrong"</d:getetag></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>
				<d:propstat><d:prop>
					<d:resourcetype>${directory ? '<d:collection/>' : ''}</d:resourcetype>
					${directory ? '' : `<d:getcontentlength>${length}</d:getcontentlength>`}
					<d:getetag>${etag}</d:getetag><d:getcontenttype>${mime}</d:getcontenttype>
					<oc:permissions>${davPermissions}</oc:permissions>
				</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
			</d:response>
		</d:multistatus>`
}

test('statFile uses Depth:0 PROPFIND and parses the successful DAV propstat without DOMParser', async (t) => {
	assert.equal(typeof globalThis.DOMParser, 'undefined')
	const calls = mockFetch(t, async () => new Response(statXml(), { status: 207 }))
	const result = await nc.statFile('Documents/a b#ü.bin')

	assert.equal(calls.length, 1)
	assert.equal(calls[0].url, 'https://cloud.example/remote.php/dav/files/alice/Documents/a%20b%23%C3%BC.bin')
	assert.equal(calls[0].options.method, 'PROPFIND')
	assert.equal(calls[0].options.credentials, 'same-origin')
	assert.equal(calls[0].options.headers.Depth, '0')
	assert.equal(calls[0].options.headers['OCS-APIRequest'], 'false')
	assert.equal(calls[0].options.headers.requesttoken, 'test-token')
	assert.match(calls[0].options.body, /getcontentlength/)
	assert.match(calls[0].options.body, /getetag/)
	assert.match(calls[0].options.body, /resourcetype/)
	assert.match(calls[0].options.body, /oc:permissions/)
	assert.deepEqual(result, {
		path: 'Documents/a b#ü.bin',
		is_dir: false,
		size: 123,
		etag: '"abc&123"',
		mime: 'application/octet-stream',
		permissions: 'RGDNVW',
	})
})

test('statFile recognizes collections, missing files, bad XML and unsafe paths', async (t) => {
	const responses = [
		new Response(statXml({ directory: true }), { status: 207 }),
		new Response(null, { status: 404 }),
		new Response('<not-dav/>', { status: 207 }),
		new Response(null, { status: 500 }),
		new Response(statXml().replace('</d:multistatus>', '<d:response><d:prop><d:getcontentlength>1</d:getcontentlength></d:prop></d:response></d:multistatus>'), { status: 207 }),
	]
	const calls = mockFetch(t, async () => responses.shift())

	assert.deepEqual(await nc.statFile('Documents'), {
		path: 'Documents',
		is_dir: true,
		size: null,
		etag: '"abc&123"',
		mime: 'application/octet-stream',
		permissions: 'RGDNVCK',
	})
	assert.deepEqual(await nc.statFile('missing.bin'), { missing: true, path: 'missing.bin' })
	assert.match((await nc.statFile('bad.bin')).error, /invalid webdav response/)
	assert.match((await nc.statFile('failure.bin')).error, /HTTP 500/)
	assert.match((await nc.statFile('multiple.bin')).error, /invalid webdav response/)
	assert.match((await nc.statFile('../secret')).error, /must not contain/)
	assert.match((await nc.statFile('')).error, /file path is required/)
	assert.equal(calls.length, 5)
})

test('vm preflight uses the real statFile contract for read-only shares and the home root', async (t) => {
	const calls = mockFetch(t, async (url) => {
		if (url.endsWith('/Documents/raw.bin')) {
			return new Response(statXml({ permissions: 'GDN' }), { status: 207 })
		}
		if (url.endsWith('/new.bin')) { return new Response(null, { status: 404 }) }
		if (url.endsWith('/dav/files/alice')) {
			return new Response(statXml({ directory: true }), { status: 207 })
		}
		throw new Error(`unexpected DAV url: ${url}`)
	})
	let nextId = 0
	const bridge = createVmFiles({
		nc,
		service: {
			async statFile(request) {
				return {
					ok: true,
					requestId: request.requestId,
					generation: 4,
					profileId: request.profileId,
					path: request.path,
					size: 3,
					mtime_ns: '100',
				}
			},
		},
		crypto: webcrypto,
		randomUUID: () => `dav-${++nextId}`,
	})
	const imported = await bridge.prepare('vm_import_file', {
		nc_path: 'Documents/raw.bin',
		workspace_path: '/workspace/raw.bin',
	})
	assert.equal(imported.nc_exists, true)
	assert.equal(imported.nc_size, 123)
	const exported = await bridge.prepare('vm_export_file', {
		nc_path: 'new.bin',
		workspace_path: '/workspace/new.bin',
	})
	assert.equal(exported.nc_exists, false)
	assert.equal(exported.workspace_size, 3)
	assert.deepEqual(calls.map((call) => call.url), [
		'https://cloud.example/remote.php/dav/files/alice/Documents/raw.bin',
		'https://cloud.example/remote.php/dav/files/alice/new.bin',
		'https://cloud.example/remote.php/dav/files/alice',
	])
})

test('readFile sends If-Match and returns binary bytes plus the response etag', async (t) => {
	const calls = mockFetch(t, async () => new Response(new Uint8Array([0, 255, 1, 2]), {
		status: 200,
		headers: { ETag: '"confirmed"', 'Content-Type': 'application/x-test; charset=binary' },
	}))
	const result = await nc.readFile('Documents/raw.bin', { etag: '"confirmed"' })

	assert.equal(calls[0].options.headers['If-Match'], '"confirmed"')
	assert.equal(calls[0].options.headers['OCS-APIRequest'], 'false')
	assert.equal(calls[0].options.cache, 'no-store')
	assert.equal(result.path, 'Documents/raw.bin')
	assert.equal(result.mime, 'application/x-test')
	assert.equal(result.size, 4)
	assert.equal(result.etag, '"confirmed"')
	assert.deepEqual(new Uint8Array(result.bytes), new Uint8Array([0, 255, 1, 2]))
})

test('readFile combines external abort with its timeout and never converts AbortError to {error}', async (t) => {
	const started = deferred()
	mockFetch(t, pendingFetch(started))
	const controller = new AbortController()
	const pending = nc.readFile('slow.bin', { signal: controller.signal, timeoutMs: 60_000 })
	await started.promise
	controller.abort()
	await assert.rejects(pending, (error) => error === controller.signal.reason && error.name === 'AbortError')
})

test('readFile preserves TimeoutError from the combined signal', async (t) => {
	const started = deferred()
	mockFetch(t, pendingFetch(started))
	const pending = nc.readFile('slow.bin', { timeoutMs: 5 })
	await started.promise
	await assert.rejects(pending, { name: 'TimeoutError' })
})

test('readFile reports etag conflicts and enforces the byte cap', async (t) => {
	const responses = [
		new Response(null, { status: 412 }),
		new Response('too large', { status: 200, headers: { 'Content-Length': '9' } }),
	]
	mockFetch(t, async () => responses.shift())
	const changed = await nc.readFile('raw.bin', { etag: '"old"' })
	assert.equal(changed.conflict, true)
	assert.match(changed.error, /changed since its confirmed etag/)
	assert.match((await nc.readFile('large.bin', { maxBytes: 2 })).error, /over the .* limit/)
})

test('writeFile writes the exact binary view with If-Match and returns the new etag', async (t) => {
	let sent
	const calls = mockFetch(t, async (url, options) => {
		sent = new Uint8Array(await new Response(options.body).arrayBuffer())
		return new Response(null, { status: 200, headers: { ETag: '"new"' } })
	})
	const source = new Uint8Array([9, 0, 255, 4, 8])
	const result = await nc.writeFile('Documents/raw.bin', source.subarray(1, 4), {
		mime: 'application/x-test',
		etag: '"old"',
	})

	assert.deepEqual(sent, new Uint8Array([0, 255, 4]))
	assert.equal(calls[0].options.method, 'PUT')
	assert.equal(calls[0].options.headers['If-Match'], '"old"')
	assert.equal(calls[0].options.headers['If-None-Match'], undefined)
	assert.equal(calls[0].options.headers['Content-Type'], 'application/x-test')
	assert.equal(calls[0].options.headers.requesttoken, 'test-token')
	assert.deepEqual(result, { path: 'Documents/raw.bin', size: 3, etag: '"new"' })
})

test('writeFile uses If-None-Match:* for new files and explains 409/412 without retrying', async (t) => {
	const responses = [
		new Response(null, { status: 201, headers: { ETag: '"created"' } }),
		new Response(null, { status: 409 }),
		new Response(null, { status: 412 }),
	]
	const calls = mockFetch(t, async () => responses.shift())
	const created = await nc.writeFile('new.bin', new Uint8Array([1]))
	assert.equal(calls[0].options.headers['If-None-Match'], '*')
	assert.equal(created.etag, '"created"')

	const missingParent = await nc.writeFile('missing/child.bin', new Uint8Array([1]))
	assert.equal(missingParent.status, 409)
	assert.match(missingParent.error, /parent folder does not exist/)
	const changed = await nc.writeFile('raw.bin', new Uint8Array([1]), { etag: '"old"' })
	assert.equal(changed.conflict, true)
	assert.equal(changed.status, 412)
	assert.match(changed.error, /changed or already exists/)
	assert.equal(calls.length, 3)
})

test('writeFile falls back to HEAD for a missing response etag', async (t) => {
	const calls = mockFetch(t, async (url, options) => {
		if (options.method === 'PUT') { return new Response(null, { status: 204 }) }
		return new Response(null, { status: 200, headers: { 'OC-ETag': '"from-head"' } })
	})
	const result = await nc.writeFile('raw.bin', new ArrayBuffer(0))
	assert.equal(result.etag, '"from-head"')
	assert.deepEqual(calls.map((call) => call.options.method), ['PUT', 'HEAD'])
})

test('writeFile keeps a committed PUT successful when abort interrupts the HEAD', async (t) => {
	const headStarted = deferred()
	const pendingHead = pendingFetch(headStarted)
	const calls = mockFetch(t, (url, options) => options.method === 'PUT'
		? new Response(null, { status: 204 })
		: pendingHead(url, options))
	const controller = new AbortController()
	const pending = nc.writeFile('raw.bin', new Uint8Array([1]), { signal: controller.signal })
	const outcome = pending.then((value) => ({ value }), (error) => ({ error }))
	await headStarted.promise
	controller.abort()
	assert.deepEqual(await outcome, {
		value: { path: 'raw.bin', size: 1, etag: null },
	})
	assert.deepEqual(calls.map((call) => call.options.method), ['PUT', 'HEAD'])
})

test('writeFile and writeText do not swallow external aborts before the PUT completes', async (t) => {
	const started = deferred()
	mockFetch(t, pendingFetch(started))
	const controller = new AbortController()
	const binary = nc.writeFile('slow.bin', new Uint8Array([1]), { signal: controller.signal })
	await started.promise
	controller.abort()
	await assert.rejects(binary, (error) => error === controller.signal.reason)

	const secondStart = deferred()
	t.mock.method(globalThis, 'fetch', pendingFetch(secondStart))
	const secondController = new AbortController()
	const text = nc.writeText('slow.md', 'text', null, { signal: secondController.signal })
	await secondStart.promise
	secondController.abort()
	await assert.rejects(text, (error) => error === secondController.signal.reason)
})

test('writeText remains compatible: markdown body, legacy 409 text and bare conflict result', async (t) => {
	const responses = [
		new Response(null, { status: 200, headers: { ETag: '"text-new"' } }),
		new Response(null, { status: 409 }),
		new Response(null, { status: 412 }),
	]
	const calls = mockFetch(t, async () => responses.shift())
	assert.deepEqual(await nc.writeText('memory.md', 'hello', '"old"'), { etag: '"text-new"' })
	assert.equal(calls[0].options.headers['Content-Type'], 'text/markdown; charset=utf-8')
	assert.equal(await new Response(calls[0].options.body).text(), 'hello')
	assert.deepEqual(await nc.writeText('memory.md', 'hello', null), {
		error: 'parent folder missing — save the memory profile once to create it again',
	})
	assert.deepEqual(await nc.writeText('memory.md', 'hello', '"old"'), { conflict: true })
})

test('writeText keeps its legacy timeout {error} convention', async (t) => {
	mockFetch(t, async () => { throw new DOMException('timed out', 'TimeoutError') })
	assert.deepEqual(await nc.writeText('memory.md', 'hello', null), { error: 'timed out' })
})

test('binary guards reject invalid bodies and etags before fetch', async (t) => {
	const calls = mockFetch(t, async () => new Response(null, { status: 200 }))
	assert.match((await nc.readFile('bad.bin', { etag: '' })).error, /invalid etag/)
	assert.match((await nc.writeFile('bad.bin', 'not bytes')).error, /ArrayBuffer/)
	assert.match((await nc.writeFile('', new ArrayBuffer(0))).error, /file path is required/)
	assert.match((await nc.writeFile('bad.bin', new ArrayBuffer(0), { mime: 'bad\r\nheader' })).error, /content type/)
	assert.equal(calls.length, 0)
})
