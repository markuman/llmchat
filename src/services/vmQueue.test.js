/** Run: node --test src/services/vmQueue.test.js */

/* eslint @stylistic/max-statements-per-line: off */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createVmQueue, VmQueueFullError } from './vmQueue.js'

function deferred() {
	let resolve
	let reject
	const promise = new Promise((res, rej) => { resolve = res; reject = rej })
	return { promise, resolve, reject }
}

function job(id, extra = {}) {
	return {
		source: 'model',
		kind: 'vm_exec',
		chatId: 'chat-a',
		operationId: 7,
		profileId: 3,
		generation: 1,
		requestId: id,
		request: { secret: 'not public state' },
		...extra,
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('finite jobs run serially and public state contains no request or signal', async () => {
	const first = deferred()
	const running = []
	const states = []
	const queue = createVmQueue({
		run: async (item) => {
			running.push(item.requestId)
			if (item.requestId === 'one') { await first.promise }
			return item.requestId
		},
		onChange: (state) => states.push(state),
	})
	const one = queue.add(job('one'))
	const two = queue.add(job('two'))
	await tick()
	assert.deepEqual(running, ['one'])
	assert.equal(queue.length, 1)
	assert.equal(queue.current.requestId, 'one')
	assert.equal('request' in queue.current, false)
	assert.equal('signal' in queue.current, false)
	first.resolve()
	assert.deepEqual(await Promise.all([one, two]), ['one', 'two'])
	assert.deepEqual(running, ['one', 'two'])
	assert.equal(queue.busy, false)
	assert.ok(states.every((state) => state.currentRun === null || !('request' in state.currentRun)))
})

test('waiting queue is bounded and a runner failure does not poison the chain', async () => {
	const gate = deferred()
	const queue = createVmQueue({
		maxPending: 1,
		run: async (item) => {
			if (item.requestId === 'one') { await gate.promise }
			if (item.requestId === 'two') { throw new Error('expected failure') }
			return item.requestId
		},
	})
	const one = queue.add(job('one'))
	const two = queue.add(job('two'))
	const full = queue.add(job('three'))
	await assert.rejects(full, VmQueueFullError)
	gate.resolve()
	assert.equal(await one, 'one')
	await assert.rejects(two, /expected failure/)
	const three = queue.add(job('three'))
	assert.equal(await three, 'three')
})

test('zero waiting slots still allows the immediately running job', async () => {
	const gate = deferred()
	const queue = createVmQueue({ maxPending: 0, run: () => gate.promise })
	const one = queue.add(job('one'))
	await assert.rejects(queue.add(job('two')), VmQueueFullError)
	gate.resolve('done')
	assert.equal(await one, 'done')
})

test('operation abort removes only matching queued jobs and signals a running job', async () => {
	const started = deferred()
	const aborted = deferred()
	const queue = createVmQueue({
		run: async (item, signal) => {
			if (item.requestId === 'running') {
				started.resolve()
				await new Promise((resolve) => {
					signal.addEventListener('abort', () => {
						aborted.resolve()
						resolve()
					}, { once: true })
				})
			}
			return item.requestId
		},
	})
	const controller = new AbortController()
	const running = queue.add(job('running', { operationId: 1, signal: controller.signal }))
	const matching = queue.add(job('matching', { operationId: 2 }))
	const other = queue.add(job('other', { chatId: 'chat-b', operationId: 2 }))
	const runningRejection = assert.rejects(running, { name: 'AbortError' })
	const matchingRejection = assert.rejects(matching, { name: 'AbortError' })
	await started.promise
	assert.equal(queue.cancelOperation({ chatId: 'chat-a', operationId: 2 }), 1)
	await matchingRejection
	controller.abort(new Error('chat changed'))
	await runningRejection
	await aborted.promise
	assert.equal(await other, 'other')
})

test('exclusive lifecycle aborts work, rejects new jobs and waits for the runner', async () => {
	const started = deferred()
	const stopped = deferred()
	const events = []
	const queue = createVmQueue({
		run: async (item, signal) => {
			events.push(`start:${item.requestId}`)
			started.resolve()
			signal.addEventListener('abort', () => {
				events.push('abort')
				setTimeout(() => {
					events.push('stopped')
					stopped.resolve()
				}, 5)
			}, { once: true })
			await stopped.promise
			events.push(`end:${item.requestId}`)
		},
	})
	const running = queue.add(job('running'))
	const runningRejection = assert.rejects(running, { name: 'VmStaleError' })
	await started.promise
	const lifecycle = queue.exclusive(async () => {
		events.push('lifecycle')
		await assert.rejects(queue.add(job('new')), { name: 'VmStaleError' })
	})
	await runningRejection
	await lifecycle
	assert.deepEqual(events, ['start:running', 'abort', 'stopped', 'end:running', 'lifecycle'])
	assert.equal(queue.lifecycle, false)
})

test('graceful exclusive waits for the current finite job without aborting it', async () => {
	const gate = deferred()
	const queue = createVmQueue({ run: () => gate.promise })
	const running = queue.add(job('running'))
	const lifecycle = queue.exclusive(() => 'snapshot', { abortCurrent: false })
	let settled = false
	lifecycle.then(() => { settled = true })
	await tick()
	assert.equal(settled, false)
	gate.resolve('finished')
	assert.equal(await running, 'finished')
	assert.equal(await lifecycle, 'snapshot')
})
