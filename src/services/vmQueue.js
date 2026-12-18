/**
 * Endliche VM-Aufträge: eine serielle Queue, Abort und exklusive Lifecycle-
 * Operationen. Detachable Ptys gehören bewusst nicht hierher.
 * Node-Test: node --test src/services/vmQueue.test.js
 */

/* eslint @stylistic/max-statements-per-line: off, jsdoc/require-jsdoc: off, jsdoc/require-param: off, jsdoc/require-param-description: off, jsdoc/require-param-type: off */

export class VmQueueFullError extends Error {
	constructor(max) {
		super(`vm queue is full (maximum ${max} waiting jobs)`)
		this.name = 'VmQueueFullError'
	}
}

export function vmAbortError(reason = 'vm job aborted') {
	const error = new Error(reason instanceof Error ? reason.message : String(reason))
	error.name = 'AbortError'
	if (reason !== undefined) { error.cause = reason }

	return error
}

/** Internal invalidation: a normal tool error, not a user/chat abort. */
export function vmStaleError(reason = 'vm job invalidated') {
	const error = new Error(reason instanceof Error ? reason.message : String(reason))
	error.name = 'VmStaleError'
	if (reason !== undefined) { error.cause = reason }

	return error
}

function publicJob(job) {
	if (!job) { return null }
	return {
		source: job.source ?? 'user',
		kind: job.kind,
		chatId: job.chatId ?? null,
		operationId: job.operationId ?? null,
		profileId: job.profileId ?? null,
		generation: job.generation,
		requestId: job.requestId,
	}
}

/**
 * @param {object} options queue options
 * @param {(job: object, signal: AbortSignal) => Promise<unknown>} options.run job runner
 * @param {(state: object) => void} [options.onChange] plain state notifications
 * @param {number} [options.maxPending] bounded waiting queue, excluding the running job
 */
export function createVmQueue({ run, onChange = () => { /* no-op */ }, maxPending = 32 } = {}) {
	if (typeof run !== 'function') { throw new TypeError('vm queue needs a run(job, signal) function') }
	if (!Number.isInteger(maxPending) || maxPending < 0) { throw new RangeError('invalid vm queue limit') }

	const pending = []
	const idleWaiters = new Set()
	let current = null
	let activeLifecycles = 0
	let lifecycleTail = Promise.resolve()

	function changed() {
		onChange({
			queueLength: pending.length,
			currentRun: publicJob(current?.job),
			lifecycle: activeLifecycles > 0,
		})
	}

	function settle(entry, error, value) {
		if (entry.settled) { return }
		entry.settled = true
		entry.job.signal?.removeEventListener('abort', entry.onAbort)
		if (error) { entry.reject(error) } else { entry.resolve(value) }
	}

	function removePending(entry, error) {
		const index = pending.indexOf(entry)
		if (index === -1) { return false }
		pending.splice(index, 1)
		settle(entry, error)
		changed()
		return true
	}

	function clearPending(reason = 'vm queue cleared') {
		const error = vmStaleError(reason)
		for (const entry of pending.splice(0)) { settle(entry, error) }
		changed()
	}

	function wakeIdle() {
		if (current) { return }
		for (const resolve of idleWaiters) { resolve() }
		idleWaiters.clear()
	}

	async function pump() {
		if (current || activeLifecycles > 0 || pending.length === 0) { return }
		const entry = pending.shift()
		current = entry
		changed()

		try {
			if (entry.controller.signal.aborted) { throw vmAbortError(entry.controller.signal.reason) }
			const value = await run(entry.job, entry.controller.signal)
			settle(entry, null, value)
		} catch (error) {
			settle(entry, error)
		} finally {
			if (current === entry) { current = null }
			changed()
			wakeIdle()
			pump()
		}
	}

	function add(job) {
		if (!job || typeof job.kind !== 'string' || typeof job.requestId !== 'string'
			|| !Number.isInteger(job.generation)) {
			return Promise.reject(new TypeError('invalid vm queue job'))
		}
		if (activeLifecycles > 0) { return Promise.reject(vmStaleError('vm lifecycle operation in progress')) }
		if (pending.length >= maxPending && (current !== null || pending.length > 0)) {
			return Promise.reject(new VmQueueFullError(maxPending))
		}
		if (job.signal?.aborted) { return Promise.reject(vmAbortError(job.signal.reason)) }

		return new Promise((resolve, reject) => {
			const controller = new AbortController()
			const entry = { job, controller, resolve, reject, settled: false, onAbort: null }
			entry.onAbort = () => {
				const error = vmAbortError(job.signal.reason)
				controller.abort(job.signal.reason)
				// A running runner still owns its slot until it actually stops. Its
				// caller must not wait for a broken runner after an abort, though.
				if (!removePending(entry, error)) { settle(entry, error) }
			}
			job.signal?.addEventListener('abort', entry.onAbort, { once: true })
			pending.push(entry)
			changed()
			pump()
		})
	}

	function idle() {
		if (!current) { return Promise.resolve() }
		return new Promise((resolve) => idleWaiters.add(resolve))
	}

	function cancelOperation({ chatId = null, operationId = null } = {}) {
		if (operationId === null) { return 0 }
		const matches = (job) => job.operationId === operationId && (chatId === null || job.chatId === chatId)
		let cancelled = 0
		for (const entry of [...pending]) {
			if (matches(entry.job) && removePending(entry, vmAbortError('vm operation aborted'))) { cancelled++ }
		}
		if (current && matches(current.job)) {
			current.controller.abort(new Error('vm operation aborted'))
			settle(current, vmAbortError('vm operation aborted'))
			cancelled++
		}
		return cancelled
	}

	function cancelAll(reason = 'vm queue aborted') {
		clearPending(reason)
		if (current) {
			current.controller.abort(new Error(String(reason)))
			settle(current, vmStaleError(reason))
		}
	}

	async function exclusive(callback, { abortCurrent = true } = {}) {
		activeLifecycles++
		changed()
		clearPending('vm lifecycle operation invalidated queued jobs')
		if (abortCurrent && current) {
			current.controller.abort(new Error('vm lifecycle operation'))
			settle(current, vmStaleError('vm lifecycle operation'))
		}

		const result = lifecycleTail.then(async () => {
			await idle()
			return callback()
		})
		lifecycleTail = result.catch(() => { /* no-op */ })
		try {
			return await result
		} finally {
			activeLifecycles--
			changed()
			wakeIdle()
			pump()
		}
	}

	return {
		add,
		idle,
		clearPending,
		cancelAll,
		cancelOperation,
		exclusive,
		get length() { return pending.length },
		get current() { return publicJob(current?.job) },
		get busy() { return current !== null || pending.length > 0 },
		get lifecycle() { return activeLifecycles > 0 },
	}
}
