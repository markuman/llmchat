<template>
	<div class="vm-terminal" data-vm-ui @click="focusTerminal">
		<div
			ref="container"
			class="vm-terminal__view"
			role="region"
			:aria-label="t('llmchat', 'Interactive Linux terminal')"
			@keydown="onKeydown" />
	</div>
</template>

<script>
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useVmStore } from '../store/vm.js'

import '@xterm/xterm/css/xterm.css'

const MAX_LOG_BYTES = 2 * 1024 * 1024
const MAX_LOG_LINES = 5000
const MAX_OUTPUT_QUEUE_BYTES = 2 * 1024 * 1024
const encoder = new TextEncoder()

/**
 * @param {string} text terminal output
 * @return {number} UTF-8 byte length
 */
function byteLength(text) {
	return encoder.encode(text).length
}

/**
 * @param {string} text buffered terminal output
 * @return {string} suffix containing at most 5000 lines
 */
function capLines(text) {
	let lines = 0
	for (let index = text.length - 1; index >= 0; index--) {
		if (text[index] === '\n') {
			lines += 1
			if (lines > MAX_LOG_LINES) {
				return text.slice(index + 1)
			}
		}
	}
	return text
}

export default {
	name: 'VmTerminal',

	props: {
		active: {
			type: Boolean,
			default: false,
		},

		profile: {
			type: Object,
			default: null,
		},
	},

	setup() {
		return { vm: useVmStore() }
	},

	data() {
		return {
			sessionId: null,
			outputDroppedBytes: 0,
			outputDroppedChunks: 0,
		}
	},

	computed: {
		// A settings change requiring a restart is not a permission revocation.
		// Keep the display and its downloadable log until rights or generation end.
		hasVmAccess() {
			return this.vm.canUseVm(this.profile)
		},

		shouldRun() {
			return this.active && this.hasVmAccess && !this.vm.restart_required
		},
	},

	watch: {
		// Hiding the dock or changing tabs is not a permission change. Only
		// revoke the sensitive buffers when access or the profile actually changes.
		hasVmAccess(access, hadAccess) {
			if (hadAccess && !access) {
				this.revokeTerminal()
				return
			}
			this.syncTerminal()
		},

		'profile.id': function(id, oldId) {
			if (id === oldId) {
				return
			}
			if (!this.hasVmAccess) {
				this.revokeTerminal()
				return
			}
			// A profile change with continuing VM rights keeps the same xterm
			// and detachable pty. Only rebind the output subscription.
			this.detach()
			if (this.sessionId) {
				this.attach(this.sessionId)
			} else {
				this.syncTerminal()
			}
		},

		shouldRun() {
			this.syncTerminal()
		},

		'vm.pty_status': function(status) {
			if (['ended', 'error', 'closed'].includes(status)) {
				this.detach()
				this.sessionId = null
				this.sessionGeneration = null
				this.opening = null
				return
			}
			this.syncTerminal()
		},

		'vm.generation': function(generation, oldGeneration) {
			if (generation === oldGeneration) {
				return
			}
			// Lazy boot advances the generation while openTerminal is pending.
			// That operation and its reset event own this transition.
			if (this.opening) {
				this.syncTerminal()
				return
			}
			const hasSensitiveSession = Boolean(this.sessionId || this.logBuffer || this.outputQueueBytes)
			if (hasSensitiveSession && this.sessionGeneration !== generation) {
				this.resetTerminal()
				this.syncTerminal()
				return
			}
			// A restored reset event has already cleared the old buffers and
			// scheduled reattachment. Do not reset or focus that session twice.
			if (!hasSensitiveSession) {
				this.syncTerminal()
			}
		},
	},

	created() {
		// Deliberately non-reactive: xterm, disposables and promises are view-local.
		this.xterm = null
		this.fitAddon = null
		this.inputDisposable = null
		this.unsubscribe = null
		this.resizeObserver = null
		this.resizeFrame = null
		this.resizeListening = false
		this.replayTimer = null
		this.opening = null
		this.epoch = 0
		this.sessionGeneration = null
		this.destroyed = false
		this.logBuffer = ''
		this.logBytes = 0
		this.logProfileId = null
		this.lastSize = ''
		this.inputChain = Promise.resolve()
		// One xterm write is in flight; its bytes count towards the same cap as
		// the waiting chunks. Callbacks carry a token so invalidated writes cannot
		// append output or disturb a newer queue.
		this.outputQueue = []
		this.outputQueueBytes = 0
		this.outputWrite = null
	},

	mounted() {
		this.createTerminal()
		this.syncTerminal()
	},

	beforeUnmount() {
		this.destroyed = true
		this.opening = null
		this.detach()
		clearTimeout(this.replayTimer)
		this.replayTimer = null
		this.inputChain = Promise.resolve()
		this.clearSensitiveBuffers()
		this.clear()
		this.disposeTerminal()
		if (this.resizeFrame !== null) {
			window.cancelAnimationFrame(this.resizeFrame)
		}
		this.resizeObserver?.disconnect()
		this.resizeObserver = null
		window.removeEventListener('resize', this.scheduleFit)
		this.resizeListening = false
	},

	methods: {
		createTerminal() {
			if (this.xterm || !this.$refs.container) {
				return
			}
			this.xterm = new Terminal({
				scrollback: MAX_LOG_LINES,
				fontSize: 13,
				fontFamily: 'var(--font-face-monospace, monospace)',
				cursorBlink: true,
			})
			this.fitAddon = new FitAddon()
			this.xterm.loadAddon(this.fitAddon)
			this.xterm.open(this.$refs.container)
			this.inputDisposable = this.xterm.onData((data) => this.write(data))
			if (typeof ResizeObserver !== 'undefined') {
				if (!this.resizeObserver) {
					this.resizeObserver = new ResizeObserver(() => this.scheduleFit())
					this.resizeObserver.observe(this.$refs.container)
				}
			} else if (!this.resizeListening) {
				window.addEventListener('resize', this.scheduleFit)
				this.resizeListening = true
			}
		},

		disposeTerminal() {
			this.clearOutputQueue()
			this.inputDisposable?.dispose()
			this.inputDisposable = null
			this.xterm?.dispose()
			this.xterm = null
			this.fitAddon = null
		},

		appendLog(text) {
			if (!text || !this.hasVmAccess) {
				return
			}
			this.logProfileId = this.profile?.id ?? null
			this.logBytes += byteLength(text)
			this.logBuffer += text
			if (this.logBytes > MAX_LOG_BYTES) {
				// Remove whole code points: each removes at least one UTF-8 byte.
				let start = Math.ceil(this.logBytes - MAX_LOG_BYTES)
				const before = this.logBuffer.charCodeAt(start - 1)
				const after = this.logBuffer.charCodeAt(start)
				if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
					start += 1
				}
				this.logBuffer = this.logBuffer.slice(start)
			}
			const capped = capLines(this.logBuffer)
			if (capped.length !== this.logBuffer.length) {
				this.logBuffer = capped
			}
			this.logBytes = byteLength(this.logBuffer)
		},

		// Clear only the visible terminal. The independent log and activity stay
		// available for download until a reset or revocation explicitly erases them.
		clear() {
			this.xterm?.clear()
		},

		clearSensitiveBuffers() {
			this.clearOutputQueue()
			this.logBuffer = ''
			this.logBytes = 0
			this.logProfileId = null
		},

		getLog() {
			// Revocation clears the buffer in revokeTerminal(); an authorized
			// profile change deliberately keeps the shared local terminal log.
			return this.hasVmAccess ? this.logBuffer : ''
		},

		clearOutputQueue() {
			// Dropping the token is intentional: an old xterm callback may still
			// arrive after reset/revoke, but must not touch the new queue or log.
			this.outputQueue = []
			this.outputQueueBytes = 0
			this.outputWrite = null
		},

		outputItemCurrent(item) {
			return !this.destroyed && item.epoch === this.epoch
				&& item.sessionId === this.sessionId
				&& item.profileId === (this.profile?.id ?? null)
				&& this.hasVmAccess
		},

		dropOutput(bytes) {
			// Backpressure policy: keep accepted chunks in order and drop the
			// newest incoming chunk whole, rather than splitting UTF-8/ANSI data.
			this.outputDroppedBytes += bytes
			this.outputDroppedChunks += 1
			const message = `Terminal output queue full (2 MiB); newest chunk dropped. Total dropped: ${this.outputDroppedChunks} chunks, ${this.outputDroppedBytes} bytes.`
			this.vm.setTerminalError(message)
		},

		enqueueOutput(text) {
			if (!text || !this.xterm || !this.hasVmAccess || this.destroyed) {
				return
			}
			const bytes = byteLength(text)
			if (bytes > MAX_OUTPUT_QUEUE_BYTES - this.outputQueueBytes) {
				this.dropOutput(bytes)
				return
			}
			this.outputQueue.push({
				text,
				bytes,
				epoch: this.epoch,
				sessionId: this.sessionId,
				profileId: this.profile?.id ?? null,
			})
			this.outputQueueBytes += bytes
			this.flushOutput()
		},

		flushOutput() {
			if (this.outputWrite) {
				return
			}
			// Remove invalidated entries without recursion; normally detach has
			// already emptied the queue, but this also covers direct state changes.
			while (this.outputQueue.length > 0 && !this.outputItemCurrent(this.outputQueue[0])) {
				this.outputQueueBytes -= this.outputQueue.shift().bytes
			}
			const item = this.outputQueue[0]
			if (!item || !this.xterm) {
				return
			}
			const write = { item }
			this.outputWrite = write
			const finished = () => {
				if (this.outputWrite !== write) {
					return
				}
				this.outputWrite = null
				if (this.outputQueue[0] !== item) {
					return
				}
				this.outputQueue.shift()
				this.outputQueueBytes -= item.bytes
				// xterm's callback is the commit point for both display and log.
				if (this.outputItemCurrent(item)) {
					this.appendLog(item.text)
				}
				this.flushOutput()
			}
			try {
				this.xterm.write(item.text, finished)
			} catch (error) {
				if (this.outputWrite !== write) {
					return
				}
				this.outputWrite = null
				if (this.outputQueue[0] === item) {
					this.outputQueue.shift()
					this.outputQueueBytes -= item.bytes
				}
				this.vm.setTerminalError(error.message)
				this.flushOutput()
			}
		},

		detach() {
			// Invalidate callbacks even when a service calls one after unsubscribe.
			this.epoch += 1
			this.clearOutputQueue()
			const unsubscribe = this.unsubscribe
			this.unsubscribe = null
			unsubscribe?.()
		},

		resetTerminal() {
			// Generation resets erase old output but do not revoke the profile or
			// close the dock. The next sync may explicitly open a fresh pty.
			this.opening = null
			this.detach()
			clearTimeout(this.replayTimer)
			this.replayTimer = null
			this.sessionId = null
			this.sessionGeneration = null
			this.lastSize = ''
			this.inputChain = Promise.resolve()
			this.xterm?.reset()
			this.clearSensitiveBuffers()
			this.clear()
		},

		revokeTerminal() {
			// Invalidate pending opens as well as the current subscription. Merely
			// setting active=false (dock/tab) never comes through this method.
			this.resetTerminal()
			this.disposeTerminal()
			this.vm.closeDock()
		},

		attach(sessionId) {
			this.detach()
			const epoch = this.epoch
			const profileId = this.profile?.id ?? null
			this.sessionGeneration = this.vm.generation
			const unsubscribe = this.vm.subscribeTerminal(sessionId, (event) => {
				if (epoch !== this.epoch || this.sessionId !== sessionId || !this.hasVmAccess
					|| (this.profile?.id ?? null) !== profileId) {
					return
				}
				if (event.type === 'chunk') {
					this.enqueueOutput(event.text ?? '')
				}
				if (event.type === 'reset') {
					this.detach()
					this.xterm?.reset()
					this.clearSensitiveBuffers()
					this.clear()
					this.lastSize = ''
					const resetEpoch = this.epoch
					if (event.restored) {
						this.sessionGeneration = this.vm.generation
						clearTimeout(this.replayTimer)
						this.replayTimer = setTimeout(() => {
							this.replayTimer = null
							if (resetEpoch === this.epoch && this.sessionId === sessionId && this.hasVmAccess
								&& (this.profile?.id ?? null) === profileId) {
								this.attach(sessionId)
							}
						}, 0)
					} else {
						this.sessionId = null
						this.sessionGeneration = null
					}
				}
			}, this.profile)
			// subscribeTerminal may synchronously replay a chunk or reset event.
			// Do not resurrect a subscription which that callback already revoked.
			if (epoch !== this.epoch || this.sessionId !== sessionId || !this.hasVmAccess
				|| (this.profile?.id ?? null) !== profileId) {
				unsubscribe?.()
				return
			}
			this.unsubscribe = unsubscribe
		},

		async syncTerminal() {
			if (!this.shouldRun || this.destroyed) {
				return
			}
			this.createTerminal()
			if (!this.xterm) {
				return
			}
			const epoch = this.epoch
			const profileId = this.profile?.id ?? null
			await this.$nextTick()
			if (this.destroyed || epoch !== this.epoch || !this.shouldRun || !this.xterm
				|| (this.profile?.id ?? null) !== profileId) {
				return
			}
			this.fit()
			if (this.sessionId) {
				if (!this.unsubscribe && !['suspended', 'suspending'].includes(this.vm.pty_status)) {
					try {
						this.attach(this.sessionId)
					} catch {
						this.sessionId = null
					}
				}
				return
			}
			if (this.opening || !['idle', 'ready', 'running'].includes(this.vm.status)) {
				return
			}
			const operation = {}
			const profile = this.profile
			const openEpoch = this.epoch
			this.opening = operation
			try {
				const terminal = await this.vm.openTerminal(
					profile,
					Math.max(2, this.xterm.cols),
					Math.max(1, this.xterm.rows),
				)
				if (this.destroyed || this.opening !== operation || openEpoch !== this.epoch || !this.xterm
					|| !this.shouldRun || (this.profile?.id ?? null) !== profileId) {
					return
				}
				this.sessionId = terminal.clientSessionId
				this.lastSize = `${terminal.cols}x${terminal.rows}`
				// Clear stale open errors before subscribing: synchronous replay can
				// already report backpressure and must not have that error erased.
				this.vm.setTerminalError(null)
				this.attach(this.sessionId)
				await this.$nextTick()
				if (this.destroyed || this.opening !== operation || !this.shouldRun) {
					return
				}
				this.fit()
			} catch (error) {
				if (!this.destroyed && this.opening === operation && this.shouldRun
					&& (this.profile?.id ?? null) === profileId) {
					this.vm.setTerminalError(error.message)
				}
			} finally {
				if (this.opening === operation) {
					this.opening = null
				}
			}
		},

		write(data) {
			if (!this.sessionId || !this.shouldRun || this.destroyed) {
				return
			}
			const sessionId = this.sessionId
			const profile = this.profile
			const profileId = this.profile?.id ?? null
			const epoch = this.epoch
			this.inputChain = this.inputChain
				.then(() => {
					if (this.destroyed || epoch !== this.epoch || this.sessionId !== sessionId
						|| !this.shouldRun || (this.profile?.id ?? null) !== profileId) {
						return null
					}
					return this.vm.writeTerminal(sessionId, data, profile)
				})
				.catch((error) => {
					if (!this.destroyed && epoch === this.epoch && this.sessionId === sessionId
						&& this.hasVmAccess && (this.profile?.id ?? null) === profileId) {
						this.vm.setTerminalError(error.message)
					}
				})
		},

		scheduleFit() {
			if (this.resizeFrame !== null) {
				return
			}
			this.resizeFrame = window.requestAnimationFrame(() => {
				this.resizeFrame = null
				this.fit()
			})
		},

		fit() {
			if (!this.shouldRun || this.destroyed || !this.xterm || !this.$refs.container?.clientWidth) {
				return
			}
			try {
				this.fitAddon.fit()
			} catch {
				return
			}
			const size = `${this.xterm.cols}x${this.xterm.rows}`
			if (this.sessionId && size !== this.lastSize && this.vm.pty_status === 'ready' && this.hasVmAccess) {
				const sessionId = this.sessionId
				const profile = this.profile
				const profileId = this.profile?.id ?? null
				const epoch = this.epoch
				this.lastSize = size
				this.vm.resizeTerminal(sessionId, this.xterm.cols, this.xterm.rows, profile)
					.catch((error) => {
						if (!this.destroyed && epoch === this.epoch && this.sessionId === sessionId
							&& this.hasVmAccess && (this.profile?.id ?? null) === profileId) {
							this.vm.setTerminalError(error.message)
						}
					})
			}
		},

		focusTerminal() {
			if (this.shouldRun && !this.destroyed) {
				this.xterm?.focus()
			}
		},

		onKeydown(event) {
			// xterm has already encoded Escape for the pty; do not abort the chat too.
			if (event.key === 'Escape') {
				event.stopPropagation()
			}
		},
	},
}
</script>

<style scoped>
.vm-terminal,
.vm-terminal__view {
	width: 100%;
	height: 100%;
	min-height: 120px;
	background: var(--color-main-background);
}

.vm-terminal__view {
	outline: none;
}

.vm-terminal__view:focus-within {
	outline: 2px solid var(--color-primary-element);
	outline-offset: -2px;
}

.vm-terminal__view :deep(.xterm) {
	box-sizing: border-box;
	height: 100%;
	/* FitAddon subtracts this padding when calculating the terminal rows. */
	padding: 6px;
}
</style>
