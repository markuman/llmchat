import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const filename = new URL('../../src/components/VmTerminal.vue', import.meta.url)
const source = readFileSync(filename, 'utf8')
const script = source.match(/<script>([\s\S]*?)<\/script>/)?.[1]
assert.ok(script, 'vm terminal script block exists')
// The queue tests exercise the options object directly. Imports are only needed
// by mounting/createTerminal, which these tests deliberately do not do.
const moduleSource = script.replace(/^import .*$/gm, '')
const component = (await import(`data:text/javascript;base64,${Buffer.from(moduleSource).toString('base64')}`)).default

function harness() {
	const errors = []
	const writes = []
	const context = {
		active: true,
		profile: { id: 'profile-1' },
		vm: {
			generation: 1,
			restart_required: false,
			canUseVm: () => true,
			setTerminalError: (message) => errors.push(message),
			closeDock: () => {},
		},
		...component.data(),
	}
	component.created.call(context)
	Object.assign(context, component.methods)
	Object.defineProperties(context, {
		hasVmAccess: { get() { return component.computed.hasVmAccess.call(context) } },
		shouldRun: { get() { return component.computed.shouldRun.call(context) } },
	})
	context.sessionId = 'session-1'
	context.sessionGeneration = 1
	context.xterm = {
		clears: 0,
		resets: 0,
		write(text, callback) {
			writes.push({ text, callback })
		},
		clear() {
			this.clears += 1
		},
		reset() {
			this.resets += 1
		},
		dispose() {},
	}
	return { context, errors, writes }
}

test('output flood is capped at 2 MiB and logs only after xterm callbacks', () => {
	const { context, errors, writes } = harness()
	const chunk = 'a'.repeat(1024 * 1024)
	context.enqueueOutput(chunk)
	context.enqueueOutput(chunk)
	assert.equal(context.outputQueueBytes, 2 * 1024 * 1024)
	assert.equal(writes.length, 1, 'only one xterm write is in flight')
	assert.equal(context.logBuffer, '')

	context.enqueueOutput('newest chunk must be dropped')
	assert.equal(context.outputQueueBytes, 2 * 1024 * 1024)
	assert.equal(context.outputDroppedChunks, 1)
	assert.equal(context.outputDroppedBytes, Buffer.byteLength('newest chunk must be dropped'))
	assert.match(errors.at(-1), /newest chunk dropped/)
	assert.equal(context.logBuffer, '')

	writes[0].callback()
	assert.equal(context.logBuffer, chunk)
	assert.equal(writes.length, 2)
	assert.equal(context.outputQueueBytes, 1024 * 1024)
	writes[1].callback()
	assert.equal(context.logBuffer, chunk + chunk)
	assert.equal(context.outputQueueBytes, 0)
	assert.equal(context.outputQueue.length, 0)
})

test('clear keeps the log; reset and revoke invalidate blocked callbacks', () => {
	const { context, writes } = harness()
	context.logBuffer = 'download me'
	context.logBytes = Buffer.byteLength(context.logBuffer)
	context.enqueueOutput('secret')
	const blockedCallback = writes[0].callback
	context.clear()
	assert.equal(context.getLog(), 'download me')
	assert.equal(context.xterm.clears, 1)

	context.resetTerminal()
	assert.equal(context.getLog(), '')
	assert.equal(context.outputQueueBytes, 0)
	blockedCallback()
	assert.equal(context.logBuffer, '', 'stale reset callback cannot append sensitive output')

	const revoked = harness()
	revoked.context.enqueueOutput('revoke secret')
	const revokedCallback = revoked.writes[0].callback
	revoked.context.revokeTerminal()
	revokedCallback()
	assert.equal(revoked.context.logBuffer, '')
	assert.equal(revoked.context.xterm, null)
})

test('restart_required is not a rights revocation; generation reset clears old output', () => {
	const { context } = harness()
	context.logBuffer = 'keep during settings change'
	context.vm.restart_required = true
	assert.equal(context.hasVmAccess, true)
	assert.equal(context.shouldRun, false)
	assert.equal(context.getLog(), 'keep during settings change')

	context.vm.restart_required = false
	context.vm.generation = 2
	let syncs = 0
	context.syncTerminal = () => {
		syncs += 1
	}
	component.watch['vm.generation'].call(context, 2, 1)
	assert.equal(context.logBuffer, '')
	assert.equal(context.sessionId, null)
	assert.equal(context.sessionGeneration, null)
	assert.equal(syncs, 1)
})
