<template>
	<div
		class="vm-dock"
		:class="{
			'vm-dock--open': vm.terminal_open,
			'vm-dock--split': vm.view === 'split',
			'vm-dock--compact': isMobile || vm.view === 'split',
		}"
		data-vm-ui
		@keydown="onKeydown">
		<div class="vm-dock__bar">
			<span class="vm-dock__dot" :class="`vm-dock__dot--${vm.status}`" aria-hidden="true" />
			<button
				type="button"
				class="vm-dock__status"
				:title="statusTitle"
				:aria-expanded="vm.terminal_open"
				@click="toggleDock">
				linux-vm · {{ vm.status }} · {{ vm.network_status }}
			</button>
			<span class="vm-dock__context">{{ t('llmchat', 'Lokaler Workspace dieses Browsers für den angemeldeten Nextcloud-Benutzer; kein Geräteabgleich.') }}</span>
			<div class="vm-dock__views" role="group" :aria-label="t('llmchat', 'View')">
				<NcButton
					v-for="entry in views"
					:key="entry.id"
					:pressed="vm.view === entry.id"
					:aria-label="entry.label"
					:title="entry.label"
					variant="tertiary"
					@click="vm.setView(entry.id, chat.activeProfile)">
					<template #icon>
						<component :is="entry.icon" :size="20" />
					</template>
				</NcButton>
			</div>
		</div>

		<section v-show="vm.terminal_open" class="vm-dock__panel" :aria-label="t('llmchat', 'Linux VM dock')">
			<header class="vm-dock__header">
				<div class="vm-dock__tabs" role="tablist">
					<NcButton
						:variant="tab === 'terminal' ? 'primary' : 'tertiary'"
						role="tab"
						:aria-selected="tab === 'terminal'"
						@click="tab = 'terminal'">
						{{ t('llmchat', 'Terminal') }}
					</NcButton>
					<NcButton
						:variant="tab === 'activity' ? 'primary' : 'tertiary'"
						role="tab"
						:aria-selected="tab === 'activity'"
						@click="tab = 'activity'">
						{{ t('llmchat', 'Activity ({count})', { count: vm.activity.length }) }}
					</NcButton>
				</div>
				<span class="vm-dock__meta">
					{{ chat.activeProfile?.name || t('llmchat', 'no profile') }} · {{ vm.ownership }} · {{ memoryMiB }} MiB · queue {{ vm.queue_length }}
				</span>
				<NcButton @click="$emit('openManager')">
					{{ t('llmchat', 'VM settings') }}
				</NcButton>
			</header>

			<NcNoteCard v-if="visibleError" type="error" class="vm-dock__error">
				{{ visibleError }}
			</NcNoteCard>
			<NcNoteCard v-if="vm.restart_required" type="warning" class="vm-dock__error">
				{{ t('llmchat', 'Configuration changed: an explicit fresh restart is required.') }}
			</NcNoteCard>
			<NcNoteCard v-if="config.vmReloadRequired" type="warning" class="vm-dock__error">
				{{ t('llmchat', 'The WISP origin changed. Reload the page so the content security policy allows the new origin.') }}
				<NcButton variant="primary" @click="reload">
					{{ t('llmchat', 'Reload now') }}
				</NcButton>
			</NcNoteCard>

			<div class="vm-dock__body">
				<div v-show="tab === 'terminal'" class="vm-dock__terminal">
					<VmTerminal
						v-show="tab === 'terminal'"
						ref="terminal"
						:active="vm.terminal_open && tab === 'terminal'"
						:profile="chat.activeProfile" />
				</div>

				<div v-show="tab === 'activity'" class="vm-dock__activity" role="tabpanel">
					<div class="vm-dock__activity-tools">
						<NcButton @click="vm.clearActivity()">
							{{ t('llmchat', 'Clear activity') }}
						</NcButton>
						<NcButton :disabled="!canDownloadLog" @click="downloadLog">
							{{ t('llmchat', 'Download terminal log') }}
						</NcButton>
					</div>
					<p v-if="vm.activity.length === 0" class="vm-dock__muted">
						{{ t('llmchat', 'No model or transfer activity yet.') }}
					</p>
					<ol v-else class="vm-dock__activity-list">
						<li v-for="(entry, index) in vm.activity" :key="`${entry.time}-${index}`">
							<span class="vm-dock__activity-source">[{{ entry.source === 'model' ? 'modell' : 'benutzer' }}]</span>
							<span>{{ formatTime(entry.time) }} · {{ entry.kind }} · {{ entry.status }}<span v-if="entry.chatId"> · chat {{ entry.chatId }}</span></span>
							<pre>{{ entry.command }}</pre>
							<span v-if="entry.detail" class="vm-dock__activity-error">{{ entry.detail }}</span>
						</li>
					</ol>
					<p class="vm-dock__muted">
						{{ t('llmchat', 'Model output is never injected into the pty. Finite jobs are serial; the interactive pty runs independently.') }}
					</p>
				</div>
			</div>

			<footer class="vm-dock__controls">
				<NcButton :disabled="!canStartTerminal" @click="startTerminal">
					{{ t('llmchat', 'Start/reconnect pty') }}
				</NcButton>
				<NcButton :disabled="busy" @click="clearTerminal">
					{{ t('llmchat', 'Clear display') }}
				</NcButton>
				<NcButton :disabled="!profileAllowed || vm.lifecycleBusy || busy" @click="restart">
					{{ t('llmchat', 'Restart') }}
				</NcButton>
				<NcButton v-if="vm.status === 'suspended'" :disabled="!profileAllowed || vm.restart_required || vm.lifecycleBusy || busy" @click="resume">
					{{ t('llmchat', 'Resume') }}
				</NcButton>
				<NcButton v-else-if="ramSnapshotsDisabled && ['ready', 'running'].includes(vm.status)" :disabled="!profileAllowed || vm.lifecycleBusy || busy" @click="stopWithoutSnapshot">
					{{ t('llmchat', 'Power off ({size} MiB)', { size: memoryMiB }) }}
				</NcButton>
				<NcButton v-else-if="!ramSnapshotsDisabled && ['ready', 'running'].includes(vm.status)" :disabled="!profileAllowed || vm.restart_required || vm.lifecycleBusy || busy" @click="suspend">
					{{ t('llmchat', 'Suspend') }}
				</NcButton>
				<NcButton v-if="vm.status === 'stopped'" :disabled="!profileAllowed || vm.restart_required || vm.lifecycleBusy || busy" @click="resume">
					{{ t('llmchat', 'Fresh boot') }}
				</NcButton>
				<NcButton :disabled="!vm.canBridge(chat.activeProfile) || vm.restart_required || vm.lifecycleBusy || busy" @click="fileDialog = 'import'">
					{{ t('llmchat', 'Import file') }}
				</NcButton>
				<NcButton :disabled="!vm.canBridge(chat.activeProfile) || vm.restart_required || vm.lifecycleBusy || busy" @click="fileDialog = 'export'">
					{{ t('llmchat', 'Export file') }}
				</NcButton>
				<NcButton :disabled="!canDownloadLog" @click="downloadLog">
					{{ t('llmchat', 'Download log') }}
				</NcButton>
				<NcButton variant="error" :disabled="!profileAllowed || vm.lifecycleBusy || busy" @click="reset">
					{{ t('llmchat', 'Delete all VM data') }}
				</NcButton>
			</footer>

			<form class="vm-dock__prompt" @submit.prevent="usePrompt">
				<input
					v-model="prompt"
					type="text"
					:disabled="!chat.activeId"
					:placeholder="t('llmchat', 'Command as chat message — not executed in the pty')"
					:aria-label="t('llmchat', 'Command as chat message')">
				<NcButton type="submit" :disabled="!chat.activeId || prompt.trim() === ''">
					{{ t('llmchat', 'Put in composer') }}
				</NcButton>
				<span class="vm-dock__muted">{{ t('llmchat', 'Only fills the composer after the click; nothing is executed or sent to the LLM.') }}</span>
			</form>
		</section>

		<VmFileDialog
			v-if="fileDialog"
			:initialDirection="fileDialog"
			:profile="chat.activeProfile"
			@close="fileDialog = null"
			@done="transferDone" />
	</div>
</template>

<script>
/* eslint no-control-regex: off -- this filter deliberately matches ANSI control sequences */
import { showError, showSuccess } from '@nextcloud/dialogs'
import { useIsMobile } from '@nextcloud/vue/composables/useIsMobile'
import NcButton from '@nextcloud/vue/components/NcButton'
import NcNoteCard from '@nextcloud/vue/components/NcNoteCard'
import Console from 'vue-material-design-icons/Console.vue'
import MessageText from 'vue-material-design-icons/MessageText.vue'
import ViewAgendaOutline from 'vue-material-design-icons/ViewAgendaOutline.vue'
import VmFileDialog from './VmFileDialog.vue'
import VmTerminal from './VmTerminal.vue'
import { useChatStore } from '../store/chat.js'
import { useConfigStore } from '../store/config.js'
import { useVmStore } from '../store/vm.js'

/**
 * Remove terminal control sequences before creating a local plain-text log.
 *
 * @param {string} value raw terminal or activity text
 * @return {string} plain UTF-8 text
 */
function stripAnsi(value) {
	return String(value)
		.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
		.replace(/\x1b[P_X^][\s\S]*?\x1b\\/g, '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b[@-_]/g, '')
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

export default {
	name: 'VmDock',

	components: {
		Console,
		MessageText,
		NcButton,
		NcNoteCard,
		ViewAgendaOutline,
		VmFileDialog,
		VmTerminal,
	},

	emits: ['openManager'],

	setup() {
		return {
			chat: useChatStore(),
			config: useConfigStore(),
			isMobile: useIsMobile(),
			vm: useVmStore(),
		}
	},

	data() {
		return {
			tab: 'terminal',
			prompt: '',
			fileDialog: null,
			busy: false,
		}
	},

	computed: {
		views() {
			return [
				{ id: 'chat', label: this.t('llmchat', 'Chat only'), icon: 'MessageText' },
				{ id: 'split', label: this.t('llmchat', 'Chat and terminal'), icon: 'ViewAgendaOutline' },
				{ id: 'terminal', label: this.t('llmchat', 'Terminal only'), icon: 'Console' },
			]
		},

		memoryMiB() {
			return this.vm.actual_memory_mib ?? this.vm.memory_mib
		},

		ramSnapshotsDisabled() {
			return this.memoryMiB >= 2048
		},

		profileAllowed() {
			return this.vm.canUseVm(this.chat.activeProfile)
		},

		canStartTerminal() {
			return this.vm.canUseVm(this.chat.activeProfile) && !this.vm.restart_required
				&& ['idle', 'ready', 'running'].includes(this.vm.status)
				&& !this.vm.lifecycleBusy && !this.busy
		},

		canDownloadLog() {
			return this.vm.canUseVm(this.chat.activeProfile)
		},

		visibleError() {
			if (this.vm.last_error) {
				return this.vm.last_error
			}
			if (this.vm.supported === false) {
				return this.vm.support_reason || this.t('llmchat', 'This browser does not support the Linux VM.')
			}
			if (this.vm.ownership === 'blocked') {
				return this.t('llmchat', 'Another tab owns this user\'s VM. No second kernel was started.')
			}
			return this.vm.terminal_error || ''
		},

		statusTitle() {
			return [
				this.vm.support_reason,
				this.vm.last_error,
				this.t('llmchat', 'Disk {disk}, snapshot {snapshot}', {
					disk: this.formatBytes(this.vm.disk_usage),
					snapshot: this.formatBytes(this.vm.snapshot_usage),
				}),
			].filter(Boolean).join('\n')
		},
	},

	watch: {
		'chat.activeProfile': {
			immediate: true,
			handler(profile, oldProfile) {
				if (oldProfile !== undefined && profile?.id !== oldProfile?.id && !this.vm.canUseVm(profile)) {
					this.$refs?.terminal?.revokeTerminal?.()
				}
				// Configuration only: no worker, kernel or pty is created here.
				this.vm.initialize(profile)
			},
		},

		'vm.terminal_open': function(open, wasOpen) {
			if (open && !wasOpen) {
				this.previousFocus = document.activeElement
				this.$nextTick(() => this.$refs.terminal?.focusTerminal())
			}
			if (!open && wasOpen) {
				this.$nextTick(() => {
					const focusInDialog = document.activeElement?.closest?.('[role="dialog"], [aria-modal="true"]')
					if (!this.suppressFocusRestore && !focusInDialog && this.previousFocus?.isConnected) {
						this.previousFocus.focus()
					}
					this.suppressFocusRestore = false
				})
			}
		},
	},

	created() {
		this.previousFocus = null
		this.suppressFocusRestore = false
	},

	mounted() {
		document.addEventListener('keydown', this.onGlobalKeydown)
	},

	beforeUnmount() {
		document.removeEventListener('keydown', this.onGlobalKeydown)
	},

	methods: {
		async toggleDock() {
			if (!this.vm.terminal_open) {
				this.tab = 'terminal'
			}
			await this.vm.toggleDock(this.chat.activeProfile)
		},

		closeDock() {
			this.vm.closeDock()
		},

		reload() {
			window.location.reload()
		},

		onGlobalKeydown(event) {
			if (event.defaultPrevented || event.target?.closest?.('[role="dialog"], [aria-modal="true"]')
				|| event.repeat || event.altKey || !(event.ctrlKey || event.metaKey)
				|| (event.key !== '`' && event.code !== 'Backquote')) {
				return
			}
			event.preventDefault()
			event.stopPropagation()
			this.toggleDock()
		},

		onKeydown(event) {
			if (event.key !== 'Escape' || event.target?.closest?.('.vm-terminal')) {
				return
			}
			event.preventDefault()
			event.stopPropagation()
			this.closeDock()
		},

		async run(action) {
			if (this.busy) {
				return
			}
			this.busy = true
			try {
				await action()
			} catch (error) {
				showError(error.message)
			} finally {
				this.busy = false
			}
		},

		startTerminal() {
			this.$refs.terminal?.syncTerminal()
		},

		clearTerminal() {
			this.$refs.terminal?.clear()
		},

		restart() {
			if (!window.confirm(this.t('llmchat', 'Restart fresh? The workspace is kept; the shell, processes, queued jobs and old snapshots end.'))) {
				return
			}
			this.run(() => this.vm.restartVm(this.chat.activeProfile))
		},

		suspend() {
			if (!window.confirm(this.t('llmchat', 'Suspend with a sensitive local RAM snapshot and stop the kernel? Finite jobs finish first; the detachable shell can be resumed.'))) {
				return
			}
			this.run(() => this.vm.suspendVm(this.chat.activeProfile))
		},

		resume() {
			const fresh = this.vm.status === 'stopped'
			const message = fresh
				? this.t('llmchat', 'Boot fresh? Files are kept; processes and the old shell are not restored. At 2048 MiB or more this is always the resume path because RAM snapshots are disabled.')
				: this.t('llmchat', 'Resume the local snapshot? Transfers and network connections are recreated; the detachable pty is attached again.')
			if (!window.confirm(message)) {
				return
			}
			this.run(() => this.vm.resumeVm(this.chat.activeProfile))
		},

		stopWithoutSnapshot() {
			if (!window.confirm(this.t('llmchat', 'Stop at {size} MiB after sync? No RAM snapshot is written; files stay, but processes and the shell end.', { size: this.memoryMiB }))) {
				return
			}
			this.run(() => this.vm.stopVm(this.chat.activeProfile))
		},

		reset() {
			const answer = window.prompt(this.t('llmchat', 'Permanently delete the VM disk, root overlay, packages, workspace and all sensitive snapshots? Chats and Nextcloud files stay. Type VM DATEN LÖSCHEN to confirm.'))
			if (answer !== 'VM DATEN LÖSCHEN') {
				return
			}
			this.run(() => this.vm.resetVm(this.chat.activeProfile))
		},

		transferDone(result) {
			showSuccess(this.t('llmchat', 'Transferred {size} bytes · sha256 {hash}', {
				size: result.size,
				hash: result.sha256,
			}))
		},

		usePrompt() {
			if (!this.chat.activeId || this.prompt.trim() === '') {
				return
			}
			const text = this.prompt
			this.prompt = ''
			this.suppressFocusRestore = true
			this.chat.pendingPrompt = text
			this.closeDock()
		},

		formatTime(value) {
			return new Date(value).toLocaleTimeString()
		},

		formatActivity(entry) {
			const source = entry.source === 'model' ? '[modell]' : '[benutzer]'
			const chat = entry.chatId ? ` chat=${entry.chatId}` : ''
			const detail = entry.detail ? ` · ${entry.detail}` : ''
			return `${source} ${new Date(entry.time).toISOString()}${chat} · ${entry.kind} · ${entry.status} · ${entry.command}${detail}`
		},

		downloadLog() {
			if (!this.canDownloadLog) {
				return
			}
			const terminal = stripAnsi(this.$refs.terminal?.getLog() ?? '')
			const activity = this.vm.activity.map((entry) => stripAnsi(this.formatActivity(entry))).join('\n')
			const content = `[terminal-scrollback]\n${terminal}\n\n[activity-log]\n${activity}\n`
			const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }))
			const link = document.createElement('a')
			link.href = url
			link.download = `llmchat-vm-${new Date().toISOString().replace(/[:.]/g, '-')}.log`
			link.click()
			setTimeout(() => URL.revokeObjectURL(url), 0)
		},

		formatBytes(value) {
			if (!Number.isFinite(value)) {
				return this.t('llmchat', 'unknown')
			}
			if (value < 1024 * 1024) {
				return this.t('llmchat', '{count} KiB', { count: (value / 1024).toFixed(1) })
			}
			return this.t('llmchat', '{count} MiB', { count: (value / (1024 * 1024)).toFixed(1) })
		},
	},
}
</script>

<style scoped>
.vm-dock {
	position: relative;
	z-index: 10;
	flex: 0 0 auto;
	border-top: 1px solid var(--color-border);
	background: var(--color-main-background);
	color: var(--color-main-text);
}

.vm-dock--open {
	display: flex;
	flex-direction: column;
	flex: 1 1 auto;
	min-width: 0;
	min-height: 0;
}

.vm-dock.vm-dock--open .vm-dock__panel {
	flex: 1 1 auto;
	height: auto;
	min-height: 0;
	max-height: none;
}

.vm-dock__bar,
.vm-dock__header,
.vm-dock__controls,
.vm-dock__prompt,
.vm-dock__activity-tools {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
}

.vm-dock__bar {
	min-height: 36px;
	padding: 3px 8px;
}

.vm-dock__dot {
	width: 9px;
	height: 9px;
	flex: 0 0 auto;
	border-radius: 50%;
	background: var(--color-text-maxcontrast);
}

.vm-dock__dot--ready,
.vm-dock__dot--running {
	background: var(--color-success);
}

.vm-dock__dot--error,
.vm-dock__dot--blocked,
.vm-dock__dot--unsupported {
	background: var(--color-error);
}

.vm-dock__dot--booting,
.vm-dock__dot--restarting,
.vm-dock__dot--suspending {
	background: var(--color-warning);
}

.vm-dock__status {
	padding: 4px 6px;
	border: 0;
	background: transparent;
	color: inherit;
	font-weight: 600;
	cursor: pointer;
}

.vm-dock__context {
	flex: 1 1 280px;
	color: var(--color-text-maxcontrast);
	font-size: 0.78em;
}

.vm-dock__panel {
	display: flex;
	flex-direction: column;
	height: 320px;
	max-height: 45vh;
	border-top: 1px solid var(--color-border);
}

.vm-dock__header {
	padding: 4px 8px;
}

.vm-dock__tabs {
	display: flex;
	gap: 4px;
}

.vm-dock__meta {
	flex: 1 1 auto;
	color: var(--color-text-maxcontrast);
	font-size: 0.8em;
}

.vm-dock__error {
	margin: 2px 8px;
}

.vm-dock__body {
	display: flex;
	flex: 1 1 auto;
	min-height: 0;
}

.vm-dock__terminal {
	flex: 1 1 auto;
	min-width: 0;
	min-height: 0;
	overflow: hidden;
}

.vm-dock__activity {
	flex: 1 1 auto;
	min-height: 0;
	padding: 6px 10px;
	overflow-y: auto;
}

.vm-dock__activity-list {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin: 6px 0;
	padding-left: 24px;
}

.vm-dock__activity-list li {
	padding: 4px 6px;
	border-radius: var(--border-radius);
	background: var(--color-background-hover);
	font-size: 0.8em;
}

.vm-dock__activity-list pre {
	max-height: 80px;
	margin: 3px 0;
	overflow: auto;
	white-space: pre-wrap;
	overflow-wrap: anywhere;
	font-family: var(--font-face-monospace, monospace);
}

.vm-dock__activity-source {
	margin-right: 6px;
	font-weight: 700;
}

.vm-dock__activity-error {
	color: var(--color-error);
}

.vm-dock__controls {
	max-height: 76px;
	padding: 4px 8px;
	overflow-y: auto;
	border-top: 1px solid var(--color-border);
}

.vm-dock__prompt {
	padding: 5px 8px;
	border-top: 1px solid var(--color-border);
}

.vm-dock__prompt input {
	flex: 1 1 240px;
	min-width: 0;
}

.vm-dock__prompt .vm-dock__muted {
	flex-basis: 100%;
}

.vm-dock__muted {
	color: var(--color-text-maxcontrast);
	font-size: 0.78em;
}

.vm-dock button:focus-visible,
.vm-dock input:focus-visible {
	outline: 2px solid var(--color-primary-element);
	outline-offset: 2px;
}

/* closed, the dock is a button in the composer */
.vm-dock:not(.vm-dock--open) {
	display: none;
}

.vm-dock__views {
	display: flex;
	flex: 0 0 auto;
	gap: 2px;
	margin-inline-start: auto;
}

/* the navigation toggle sits on top of the start of this bar */
.vm-dock:not(.vm-dock--split) .vm-dock__bar {
	padding-inline-start: calc(16px + var(--default-clickable-area, 44px));
}

/* small screens and the split view: one line per bar, the rest is terminal */
.vm-dock--compact .vm-dock__context,
.vm-dock--compact .vm-dock__meta,
.vm-dock--compact .vm-dock__prompt {
	display: none;
}

.vm-dock--compact .vm-dock__status {
	flex: 0 1 auto;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.vm-dock--compact .vm-dock__bar,
.vm-dock--compact .vm-dock__header,
.vm-dock--compact .vm-dock__controls {
	flex-wrap: nowrap;
}

/* they scroll sideways, so without `flex` they would shrink in height */
.vm-dock--compact .vm-dock__header,
.vm-dock--compact .vm-dock__controls {
	flex: 0 0 auto;
	overflow-x: auto;
}

.vm-dock--compact .vm-dock__header > *,
.vm-dock--compact .vm-dock__controls > * {
	flex: 0 0 auto;
}
</style>
