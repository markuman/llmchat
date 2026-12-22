<template>
	<div class="composer">
		<!--
			One rounded box holds everything that belongs to the input: the
			textarea on top, a toolbar underneath with attachment button,
			profile switcher and send/stop — the way Mistral, Claude and
			OpenWebUI do it. The row below the box is pure metadata.
		-->
		<div
			class="composer__box"
			:class="{ 'composer__box--dragging': dragging }"
			@dragenter="onDragEnter"
			@dragover="onDragOver"
			@dragleave="onDragLeave"
			@drop="onDrop">
			<textarea
				ref="input"
				v-model="text"
				class="composer__textarea"
				:placeholder="placeholder"
				:disabled="!chat.activeProfile || sending"
				rows="1"
				@input="autogrow"
				@keydown="onKeydown"
				@paste="onPaste" />

			<div v-if="files.length" class="composer__attachments">
				<p v-if="filesBlockedByVision" class="composer__vision-warning">
					{{ t('llmchat', 'profil kann keine bilder sehen; bitte profil wechseln oder bild-anhänge entfernen') }}
				</p>
				<AttachmentChips
					:items="files"
					removable
					:disabled="chat.generating || sending"
					@remove="removeFile" />
			</div>

			<div class="composer__toolbar">
				<NcActions
					class="composer__tool"
					:aria-label="t('llmchat', 'Add attachment')"
					:title="t('llmchat', 'Add attachment')"
					:disabled="chat.generating || sending"
					forceMenu>
					<template #icon>
						<Plus :size="20" />
					</template>
					<NcActionButton :closeAfterClick="true" @click="chooseFiles">
						<template #icon>
							<Upload :size="20" />
						</template>
						{{ t('llmchat', 'Datei vom Gerät') }}
					</NcActionButton>
					<NcActionButton v-if="canPickFiles" :closeAfterClick="true" @click="pickFiles">
						<template #icon>
							<Paperclip :size="20" />
						</template>
						{{ t('llmchat', 'Nextcloud-Pfad einfügen') }}
					</NcActionButton>
				</NcActions>
				<input
					ref="fileInput"
					type="file"
					multiple
					hidden
					:accept="fileAccept"
					@change="onFileInput">

				<!-- the only way in: a closed dock takes no room of its own -->
				<NcButton
					v-if="config.settings.vm_enabled"
					class="composer__tool"
					:class="{ 'composer__tool--error': vmFailed && !vm.terminal_open }"
					variant="tertiary"
					:aria-label="t('llmchat', 'Linux VM: {status}', { status: vm.status })"
					:title="t('llmchat', 'Linux VM: {status}', { status: vm.status })"
					:pressed="vm.terminal_open"
					@click="vm.toggleDock(chat.activeProfile)">
					<template #icon>
						<Console :size="20" />
					</template>
				</NcButton>

				<!--
					A menu instead of NcSelect on small screens: the select is a
					search field, so tapping it opens the keyboard, and its minimum
					width pushes the send button out of the box.
				-->
				<NcActions
					v-if="isMobile"
					class="composer__profile-menu"
					:aria-label="t('llmchat', 'Profile')"
					:menuName="selectedProfile?.label ?? t('llmchat', 'Profile')"
					:disabled="chat.generating || sending"
					variant="tertiary"
					forceMenu>
					<template #icon>
						<ChevronDown :size="20" />
					</template>
					<NcActionButton
						v-for="option in profileOptions"
						:key="option.id"
						:closeAfterClick="true"
						:modelValue="option.id === selectedProfile?.id"
						type="radio"
						@click="selectedProfile = option">
						{{ option.label }}
					</NcActionButton>
				</NcActions>

				<!--
					No visible label on purpose: the selected profile name is its
					own label. `ariaLabelCombobox` keeps it announced.
				-->
				<NcSelect
					v-else
					v-model="selectedProfile"
					class="composer__profile"
					:options="profileOptions"
					:clearable="false"
					:disabled="chat.generating || sending"
					:aria-label-combobox="t('llmchat', 'Profile')"
					label="label" />

				<span class="composer__spacer" />

				<NcButton
					v-if="chat.generating"
					class="composer__send"
					variant="error"
					:aria-label="t('llmchat', 'Stop generating')"
					:title="t('llmchat', 'Stop generating (Esc)')"
					@click="chat.abort()">
					<template #icon>
						<StopIcon :size="20" />
					</template>
				</NcButton>
				<NcButton
					v-else
					class="composer__send"
					variant="primary"
					:aria-label="t('llmchat', 'Send')"
					:title="hint"
					:disabled="!canSend"
					@click="submit">
					<template #icon>
						<Send :size="20" />
					</template>
				</NcButton>
			</div>
		</div>

		<!--
			Status bar (spec §5): metadata only, the controls live in the box.
			Small screens have it in the chat menu, see ChatHeader.
		-->
		<div v-if="!isMobile" class="composer__status">
			<span v-if="chat.activeProfile" class="composer__model">
				{{ chat.activeProfile.model }}
			</span>
			<span>{{ n('llmchat', '~%n token in context', '~%n tokens in context', tokens) }}</span>
			<span v-if="costHint">{{ costHint }}</span>
			<span class="composer__hint">{{ hint }}</span>
		</div>
	</div>
</template>

<script>
import { FilePickerClosed, getFilePickerBuilder, showError } from '@nextcloud/dialogs'
import { useIsMobile } from '@nextcloud/vue/composables/useIsMobile'
import NcActionButton from '@nextcloud/vue/components/NcActionButton'
import NcActions from '@nextcloud/vue/components/NcActions'
import NcButton from '@nextcloud/vue/components/NcButton'
import NcSelect from '@nextcloud/vue/components/NcSelect'
import ChevronDown from 'vue-material-design-icons/ChevronDown.vue'
import Console from 'vue-material-design-icons/Console.vue'
import Paperclip from 'vue-material-design-icons/Paperclip.vue'
import Plus from 'vue-material-design-icons/Plus.vue'
import Send from 'vue-material-design-icons/Send.vue'
// aliased: <Stop> collides with the reserved SVG element name
import StopIcon from 'vue-material-design-icons/Stop.vue'
import Upload from 'vue-material-design-icons/Upload.vue'
import AttachmentChips from './AttachmentChips.vue'
import { attachmentKind, MAX_ATTACHMENTS, prepareAttachment } from '../services/attachments.js'
import { estimateTokens } from '../services/llm.js'
import { parseMemoryCommand } from '../services/memory.js'
import { quotePath, relativeToHome } from '../services/paths.js'
import { useChatStore } from '../store/chat.js'
import { useConfigStore } from '../store/config.js'
import { useVmStore } from '../store/vm.js'

/**
 * Very rough per-token price used only as an order-of-magnitude hint for
 * OpenRouter. Anything more precise would mean shipping a price table that
 * goes stale within a week.
 */
const ROUGH_USD_PER_1K = 0.002
const FILE_ACCEPT = 'image/*,application/pdf,text/*,.md,.csv,.json,.jsonl,.log,.js,.mjs,.ts,.tsx,.jsx,.py,.rb,.php,.java,.c,.h,.cpp,.hpp,.cs,.go,.rs,.sh,.sql,.xml,.yml,.yaml,.toml,.vue'

/**
 * @return {string} unique id for an attachment draft
 */
function draftId() {
	return globalThis.crypto?.randomUUID?.()
		?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * @param {DataTransfer} dataTransfer payload of a drag event
 * @return {boolean} whether the payload contains files
 */
function hasFilePayload(dataTransfer) {
	return Array.from(dataTransfer?.types ?? []).includes('Files')
		|| (dataTransfer?.files?.length ?? 0) > 0
}

export default {
	name: 'ChatComposer',

	components: {
		AttachmentChips,
		ChevronDown,
		Console,
		NcActionButton,
		NcActions,
		NcButton,
		NcSelect,
		Paperclip,
		Plus,
		Send,
		StopIcon,
		Upload,
	},

	emits: ['send'],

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
			text: '',
			files: [],
			sending: false,
			dragging: false,
			fileAccept: FILE_ACCEPT,
			/** where the file picker reopens; not persisted, one session is enough */
			lastPickerPath: '/',
		}
	},

	computed: {
		canSend() {
			const hasContent = this.text.trim() !== '' || this.files.some((file) => file.status === 'ready')
			const settled = this.files.every((file) => file.status === 'ready')

			return hasContent && settled && !this.filesBlockedByVision && !this.chat.generating && !this.chat.opening
				&& !this.sending && Boolean(this.chat.activeProfile)
		},

		filesBlockedByVision() {
			return this.chat.activeProfile?.vision !== true && this.files.some((file) => file.status === 'ready'
				&& (file.kind === 'image' || file.scans?.length > 0))
		},

		vmFailed() {
			return ['error', 'blocked', 'unsupported'].includes(this.vm.status)
		},

		profileOptions() {
			return this.config.usableProfiles.map((p) => ({ id: p.id, label: p.name }))
		},

		/**
		 * Issue #16: only worth offering when the model can do something with
		 * the path. Tied to `nc_read` rather than shown unconditionally —
		 * pasting a path into a profile without file tools produces a
		 * confident answer about a file nobody read.
		 */
		canPickFiles() {
			return this.chat.activeProfile?.enabled_tools?.includes('nc_read') === true
		},

		selectedProfile: {
			get() {
				const profile = this.chat.activeProfile
				return profile ? { id: profile.id, label: profile.name } : null
			},

			set(option) {
				if (option?.id) {
					this.chat.setProfile(option.id)
				}
			},
		},

		tokens() {
			const records = this.readyRecords()
			const draft = {
				id: 'draft',
				role: 'user',
				content: this.text,
				attachments: records.map((record) => record.id),
			}
			const messages = this.chat.messages
				.filter((message) => ['user', 'assistant'].includes(message.role))
			if (this.text.trim() !== '' || records.length > 0) {
				messages.push(draft)
			}
			return estimateTokens(
				messages,
				[...this.chat.attachments, ...records],
				this.chat.activeProfile?.vision === true,
			)
		},

		placeholder() {
			return this.chat.activeProfile
				? this.t('llmchat', 'Message the model…')
				: this.t('llmchat', 'Create a profile to start chatting')
		},

		/**
		 * Which modifier combination submits, mirrored in the hint next to
		 * the status bar. Default (enter_sends off): Enter breaks the line,
		 * Shift+Enter sends — the convention of the big chat UIs.
		 */
		hint() {
			return this.config.settings.enter_sends
				? this.t('llmchat', 'Enter sends, Shift+Enter adds a line break')
				: this.t('llmchat', 'Shift+Enter sends, Enter adds a line break')
		},

		costHint() {
			const connection = this.chat.activeConnection
			if (connection?.provider_hint !== 'openrouter') {
				return null
			}

			const usd = (this.tokens / 1000) * ROUGH_USD_PER_1K

			return this.t('llmchat', '≈ ${amount} per request (rough)', { amount: usd.toFixed(4) })
		},
	},

	watch: {
		/**
		 * Switching chats clears the draft — except when something queued a
		 * prompt for the chat being switched *to* (issue #20). The Files
		 * action creates the chat and sets the text in the same breath, and
		 * this watcher runs after both.
		 */
		'chat.activeId': function() {
			this.text = this.chat.takePendingPrompt()
			this.clearFiles()
			this.$nextTick(this.focusEnd)
		},

		'chat.pendingPrompt': async function(prompt) {
			if (!prompt) {
				return
			}
			// Files/init park a prompt while newChat() has activeId=null. Leave it
			// for the established activeId watcher instead of stealing it early.
			await this.$nextTick()
			if (!this.chat.activeId || this.chat.pendingPrompt !== prompt) {
				return
			}
			this.text = this.chat.takePendingPrompt()
			this.$nextTick(this.focusEnd)
		},

		// the split view allows less height, and a hidden textarea has none
		'vm.view': function() {
			this.$nextTick(this.autogrow)
		},
	},

	mounted() {
		// the store may have been initialised before this component existed
		const pending = this.chat.takePendingPrompt()
		if (pending) {
			this.text = pending
			this.$nextTick(this.focusEnd)
		}
	},

	methods: {
		readyRecords() {
			return this.files.filter((file) => file.status === 'ready').map((file) => {
				const record = { ...file }
				delete record.status
				delete record.error
				return record
			})
		},

		clearFiles() {
			this.files = []
			this.dragging = false
			if (this.$refs.fileInput) {
				this.$refs.fileInput.value = ''
			}
		},

		removeFile(id) {
			this.files = this.files.filter((file) => file.id !== id)
		},

		chooseFiles() {
			this.$refs.fileInput?.click()
		},

		onFileInput(event) {
			this.addFiles(event.target.files)
			event.target.value = ''
		},

		onPaste(event) {
			const files = Array.from(event.clipboardData?.files ?? [])
			if (files.length === 0) {
				return
			}
			event.preventDefault()
			const pastedText = event.clipboardData?.getData('text/plain') ?? ''
			if (pastedText !== '') {
				const input = this.$refs.input
				const start = input?.selectionStart ?? this.text.length
				const end = input?.selectionEnd ?? start
				this.text = this.text.slice(0, start) + pastedText + this.text.slice(end)
				this.$nextTick(() => {
					input?.setSelectionRange(start + pastedText.length, start + pastedText.length)
					this.autogrow()
				})
			}
			this.addFiles(files)
		},

		onDragEnter(event) {
			if (hasFilePayload(event.dataTransfer)) {
				event.preventDefault()
				this.dragging = true
			}
		},

		onDragOver(event) {
			if (hasFilePayload(event.dataTransfer)) {
				event.preventDefault()
			}
		},

		onDragLeave() {
			this.dragging = false
		},

		onDrop(event) {
			this.dragging = false
			const files = Array.from(event.dataTransfer?.files ?? [])
			if (files.length === 0) {
				return
			}
			event.preventDefault()
			this.addFiles(files)
		},

		async addFiles(fileList) {
			const incoming = Array.from(fileList)
			if (incoming.length === 0 || this.chat.generating || this.sending) {
				return
			}

			const room = Math.max(0, MAX_ATTACHMENTS - this.files.length)
			if (incoming.length > room) {
				showError(this.t('llmchat', 'maximal 5 anhänge pro nachricht; weitere dateien wurden abgelehnt'))
			}

			const drafts = incoming.slice(0, room).map((file) => ({
				id: draftId(),
				name: file.name || 'datei',
				mime: file.type,
				kind: attachmentKind(file),
				bytes: file,
				status: 'processing',
				file,
			}))
			this.files = [...this.files, ...drafts]

			await Promise.all(drafts.map(async (draft) => {
				let prepared
				try {
					prepared = {
						...(await prepareAttachment(draft.file, { vision: this.chat.activeProfile?.vision === true })),
						id: draft.id,
						status: 'ready',
					}
				} catch (error) {
					prepared = {
						id: draft.id,
						name: draft.name,
						mime: draft.mime,
						kind: draft.kind,
						bytes: draft.bytes,
						status: 'error',
						error: error.message,
					}
				}
				const index = this.files.findIndex((file) => file.id === draft.id)
				if (index !== -1) {
					this.files.splice(index, 1, prepared)
				}
			}))
		},

		onKeydown(event) {
			if (event.key !== 'Enter' || event.isComposing) {
				return
			}

			// An on-screen keyboard has no Shift+Enter, and automatic capitals
			// can report Shift without anybody pressing it. There Enter is
			// always a line break and the button sends.
			if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) {
				return
			}

			// enter_sends on: Enter submits, Shift+Enter adds a line break.
			// Off (default): Enter adds a line break, Shift+Enter submits.
			const sends = this.config.settings.enter_sends ? !event.shiftKey : event.shiftKey
			if (sends) {
				event.preventDefault()
				this.submit()
			}
		},

		submit() {
			if (!this.canSend) {
				return
			}
			const records = this.readyRecords()
			if (records.length > 0 && parseMemoryCommand(this.text.trim())) {
				showError(this.t('llmchat', 'anhänge können nicht zusammen mit einem memory-befehl gesendet werden'))
				return
			}

			this.sending = true
			this.$emit('send', this.text, records, (stored) => {
				this.sending = false
				if (!stored) {
					return
				}
				this.text = ''
				this.clearFiles()
				this.$nextTick(this.autogrow)
			})
		},

		autogrow() {
			const el = this.$refs.input
			if (!el) {
				return
			}

			el.style.height = 'auto'
			// A long draft must not push the conversation out of a small screen
			// (innerHeight shrinks with the keyboard) or out of its half.
			const share = this.vm.view === 'split' ? 0.15 : 0.3
			const max = this.isMobile || this.vm.view === 'split'
				? Math.max(88, Math.round(window.innerHeight * share))
				: 320
			el.style.height = `${Math.min(el.scrollHeight, max)}px`
		},

		/** Resizes and puts the caret after the text, ready to type. */
		focusEnd() {
			this.autogrow()

			const el = this.$refs.input
			if (!el || this.text === '') {
				return
			}

			el.focus()
			el.setSelectionRange(this.text.length, this.text.length)
		},

		/**
		 * Issue #16: pick files in the Files dialog and drop their paths into
		 * the prompt.
		 *
		 * Inserted as plain relative paths — no markdown link, no attachment
		 * chip. That is exactly what `nc_read_text`, `nc_read_pdf` and
		 * `nc_read_image` take as their `path` argument, so the model can pass
		 * it straight through instead of translating a display form back into
		 * one. Delimited, because a space in a filename otherwise reads as two
		 * paths.
		 */
		async pickFiles() {
			let picked
			try {
				const picker = getFilePickerBuilder(this.t('llmchat', 'Pick files for the model'))
					.setMultiSelect(true)
					// directories too: "summarise everything in here" is a
					// reasonable ask when nc_list_files exists
					.allowDirectories()
					.startAt(this.lastPickerPath)
					// the picker has no confirm button unless one is supplied
					.addButton({
						label: this.t('llmchat', 'Insert path'),
						variant: 'primary',
						callback: () => {},
					})
					.build()

				picked = await picker.pick()
			} catch (error) {
				// Cancelling *is* a rejection here, so the normal path arrives
				// as an exception and must stay quiet. Anything else is a real
				// failure, and swallowing it leaves a button that does nothing
				// and says nothing — so it gets a toast rather than a console
				// line nobody has open. Matched by class, not by `error.name`:
				// the bundled class sets no name, so that would read "Error"
				// and silence everything.
				if (!(error instanceof FilePickerClosed)) {
					showError(this.t('llmchat', 'Could not open the file picker: {message}', {
						message: error?.message ?? String(error),
					}))
				}

				return
			}

			// single-select still resolves to a bare string in some versions
			const paths = (Array.isArray(picked) ? picked : [picked])
				.filter((path) => typeof path === 'string' && path !== '')
				// the tools address files relative to the home, the picker
				// returns them rooted at it
				.map(relativeToHome)
				.filter(Boolean)

			if (paths.length === 0) {
				return
			}

			// reopen where the last pick happened: files that belong to one
			// question usually live in one folder
			const parent = paths[0].split('/').slice(0, -1).join('/')
			this.lastPickerPath = `/${parent}`

			const insert = paths.map(quotePath).join(' ')
			this.text = this.text === '' ? `${insert} ` : `${this.text.replace(/\s*$/, '')} ${insert} `

			this.$nextTick(this.focusEnd)
		},
	},
}
</script>

<style scoped>
.composer {
	flex: 0 0 auto;
	padding: 8px max(16px, calc((100% - 900px) / 2)) 10px;
	border-top: 1px solid var(--color-border);
}

/* the input is one box: textarea on top, toolbar with the controls below */
.composer__box {
	display: flex;
	flex-direction: column;
	border: 1px solid var(--color-border);
	/* rounder than NC's own --border-radius-large: this box should read as
	   one chat input, not as a form field */
	border-radius: 16px;
	background-color: var(--color-main-background);
	transition: border-color 100ms ease-in-out, box-shadow 100ms ease-in-out;
}

.composer__box:focus-within,
.composer__box--dragging {
	border-color: var(--color-primary-element);
	box-shadow: 0 0 0 1px var(--color-primary-element);
}

.composer__attachments {
	padding: 4px 12px;
}

.composer__vision-warning {
	margin: 0 0 6px;
	color: var(--color-error);
	font-size: 0.8em;
}

.composer__textarea {
	width: 100%;
	min-height: 44px;
	max-height: 320px;
	margin: 0;
	padding: 12px 16px 4px;
	border: none;
	border-radius: 16px 16px 0 0;
	background: transparent;
	box-shadow: none;
	resize: none;
	overflow-y: auto;
}

.composer__textarea:focus {
	outline: none;
	box-shadow: none;
}

.composer__toolbar {
	display: flex;
	align-items: center;
	gap: 4px;
	padding: 4px 8px 6px;
}

.composer__spacer {
	flex: 1 1 auto;
}

/*
 * Round icon buttons, like the send/mic buttons of the big chat UIs. The
 * extra .composer__box in the selector outranks NcButton's own scoped
 * min-height/padding rules.
 */
.composer__box .composer__tool,
.composer__box .composer__send {
	flex: 0 0 auto;
	justify-content: center;
	width: 36px;
	min-width: 36px;
	height: 36px;
	min-height: 36px;
	padding: 0;
	border-radius: 50%;
}

.composer__box .composer__tool :deep(button) {
	justify-content: center;
	width: 36px;
	min-width: 36px;
	height: 36px;
	min-height: 36px;
	padding: 0;
	border-radius: 50%;
}

.composer__box .composer__tool--error {
	color: var(--color-element-error);
}

/* the profile switcher as a borderless chip inside the toolbar. The scope
   attribute lands on .composer__toolbar (ours), so these selectors come
   out at (0,5,0) — ahead of NcSelect's own .nc-select… .vs__dropdown-toggle
   at (0,4,0), which would otherwise win the border-radius. */
.composer__profile {
	flex: 0 1 auto;
	min-width: 0;
	max-width: 240px;
}

.composer__box .composer__toolbar :deep(.composer__profile .vs__dropdown-toggle) {
	min-height: 34px;
	height: 34px;
	padding: 0 4px 0 12px;
	border: none;
	border-radius: 999px;
	background-color: var(--color-background-hover);
	box-shadow: none;
}

.composer__box .composer__toolbar :deep(.composer__profile .vs__dropdown-toggle:hover) {
	background-color: var(--color-background-dark);
}

.composer__box .composer__toolbar :deep(.composer__profile .vs__selected) {
	margin: 0;
	padding: 0;
	overflow: hidden;
	font-size: 0.85em;
	white-space: nowrap;
	text-overflow: ellipsis;
}

.composer__box .composer__toolbar :deep(.composer__profile .vs__search) {
	min-height: 30px;
	height: 30px;
	margin: 0;
	padding: 0;
	font-size: 0.85em;
}

.composer__box .composer__toolbar :deep(.composer__profile .vs__actions) {
	padding: 0 8px 0 4px;
}

.composer__box .composer__toolbar :deep(.composer__profile .vs__dropdown-menu) {
	font-size: 0.9em;
}

.composer__status {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 4px 12px;
	margin-top: 4px;
	color: var(--color-text-maxcontrast);
	font-size: 0.78em;
}

.composer__model {
	font-family: var(--font-face-monospace, monospace);
}

.composer__hint {
	margin-inline-start: auto;
}

/* in the split view of a very low window every line counts */
@media (height < 500px) {
	.composer__status {
		display: none;
	}
}

@media (width < 1024px) {
	.composer {
		padding: 6px 8px 8px;
	}

	.composer__textarea {
		padding: 10px 12px 2px;
		/* below 16px iOS zooms into the page on focus */
		font-size: 16px;
	}

	/* the menu takes what is left between the icon buttons */
	.composer__profile-menu {
		flex: 0 1 auto;
		min-width: 0;
	}

	.composer__profile-menu :deep(button) {
		max-width: 100%;
	}

	/* bigger touch targets */
	.composer__box .composer__tool,
	.composer__box .composer__send {
		width: 40px;
		min-width: 40px;
		height: 40px;
		min-height: 40px;
	}
}
</style>
