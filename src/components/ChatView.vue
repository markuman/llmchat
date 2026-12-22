<template>
	<div class="chat">
		<ChatHeader v-if="chat.activeChat" />

		<!--
			Deliberately not naming the cause: a connection, the SearXNG URL
			and a skill's allowed-domains all land here, and a message that
			says "a connection was added" after switching skills on is simply
			wrong. The remedy is the same in every case.
		-->
		<NcNoteCard v-if="config.reloadRequired" type="warning" class="chat__note">
			{{ t('llmchat', 'A new address was configured. The page must be reloaded before it can be reached.') }}
			<NcButton variant="primary" @click="reload">
				{{ t('llmchat', 'Reload now') }}
			</NcButton>
		</NcNoteCard>

		<NcNoteCard v-if="chat.storageWarning" type="warning" class="chat__note">
			{{ chat.storageWarning }}
		</NcNoteCard>

		<!-- 3.0.0, only when autocompact is off — otherwise it just happens -->
		<NcNoteCard v-if="memoryFull" type="info" class="chat__note">
			{{ t('llmchat', 'The memory "{name}" is almost full. Compact it — merge duplicates and drop outdated facts?', { name: memoryProfile.name }) }}
			<NcButton :disabled="memory.compacting[memoryProfile.id]" @click="compact">
				{{ memory.compacting[memoryProfile.id] ? t('llmchat', 'Compacting…') : t('llmchat', 'Compact now') }}
			</NcButton>
		</NcNoteCard>

		<NcNoteCard v-if="chat.error" type="error" class="chat__note">
			{{ chat.error }}
		</NcNoteCard>

		<div ref="scroller" class="chat__messages" @scroll="onScroll">
			<NcEmptyContent
				v-if="chat.messages.length === 0"
				:name="t('llmchat', 'Ask something')"
				:description="emptyDescription">
				<template #icon>
					<Robot :size="20" />
				</template>
			</NcEmptyContent>

			<ChatMessage
				v-for="message in chat.messages"
				:key="message.id"
				:message="message"
				:highlighted="message.id === chat.highlightId"
				@edit="onEdit" />
		</div>

		<ChatComposer @send="onSend" />
	</div>
</template>

<script>
import NcButton from '@nextcloud/vue/components/NcButton'
import NcEmptyContent from '@nextcloud/vue/components/NcEmptyContent'
import NcNoteCard from '@nextcloud/vue/components/NcNoteCard'
import Robot from 'vue-material-design-icons/Robot.vue'
import ChatComposer from './ChatComposer.vue'
import ChatHeader from './ChatHeader.vue'
import ChatMessage from './ChatMessage.vue'
import { useChatStore } from '../store/chat.js'
import { useConfigStore } from '../store/config.js'
import { useMemoryStore } from '../store/memory.js'

export default {
	name: 'ChatView',

	components: {
		ChatComposer,
		ChatHeader,
		ChatMessage,
		NcButton,
		NcEmptyContent,
		NcNoteCard,
		Robot,
	},

	setup() {
		return {
			chat: useChatStore(),
			config: useConfigStore(),
			memory: useMemoryStore(),
		}
	},

	data() {
		return {
			/** stop yanking the view down while the user is reading scrollback */
			stickToBottom: true,
			highlightTimer: null,
		}
	},

	computed: {
		emptyDescription() {
			const profile = this.chat.activeProfile

			return profile
				? this.t('llmchat', 'Using {model}. Your browser talks to the model directly.', { model: profile.model })
				: this.t('llmchat', 'Set up a profile first.')
		},

		memoryProfile() {
			return this.config.memoryProfileFor(this.chat.activeProfile)
		},

		memoryFull() {
			return Boolean(this.memoryProfile && this.memory.full[this.memoryProfile.id])
		},

		lastContent() {
			const last = this.chat.messages[this.chat.messages.length - 1]

			// `aborted` too: it adds a button below the text without changing it
			return last ? `${this.chat.messages.length}:${last.content.length}:${last.aborted === true}` : '0'
		},
	},

	watch: {
		lastContent() {
			this.$nextTick(this.scrollToBottom)
		},

		'chat.activeId': function() {
			this.stickToBottom = true
			this.$nextTick(this.scrollToBottom)
		},

		/**
		 * a search hit was opened: go there instead of to the bottom
		 *
		 * @param {string} id message id to highlight
		 */
		'chat.highlightId': function(id) {
			clearTimeout(this.highlightTimer)
			if (!id) {
				return
			}

			this.stickToBottom = false
			this.$nextTick(() => this.scrollToMessage(id))
			// the flash has done its job after a few seconds
			this.highlightTimer = setTimeout(() => {
				this.chat.highlightId = null
			}, 4000)
		},
	},

	created() {
		this.scrollerHeight = 0
	},

	mounted() {
		// The keyboard, the split view and a growing draft all take height away
		// without a scroll event. Whoever was at the end stays there.
		this.resizeObserver = new ResizeObserver(() => {
			this.scrollerHeight = this.$refs.scroller?.clientHeight ?? 0
			this.scrollToBottom()
		})
		this.resizeObserver.observe(this.$refs.scroller)
		document.addEventListener('keydown', this.onKeydown)
		document.addEventListener('click', this.onCopyClick)
	},

	beforeUnmount() {
		this.resizeObserver.disconnect()
		clearTimeout(this.highlightTimer)
		document.removeEventListener('keydown', this.onKeydown)
		document.removeEventListener('click', this.onCopyClick)
	},

	methods: {
		onScroll() {
			const el = this.$refs.scroller
			// A new height that the observer has not handled yet, or no height
			// at all behind the terminal: not the user scrolling away.
			if (!el?.clientHeight || el.clientHeight !== this.scrollerHeight) {
				return
			}

			this.stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
		},

		scrollToMessage(id) {
			// the messages are rendered by v-for, so no ref list — one query
			// against the scroller is cheaper than maintaining refs
			const el = this.$refs.scroller?.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
			el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
		},

		scrollToBottom() {
			const el = this.$refs.scroller
			if (el && this.stickToBottom) {
				el.scrollTop = el.scrollHeight
			}
		},

		onSend(text, files, onStored) {
			this.stickToBottom = true
			this.chat.send(text, files).then(onStored).catch((error) => {
				this.chat.error = error.message
				onStored?.(false)
			})
		},

		onEdit({ id, content, attachmentIds }, onStored) {
			this.chat.editAndRetry(id, content, attachmentIds).then(onStored).catch((error) => {
				this.chat.error = error.message
				onStored?.(false)
			})
		},

		/**
		 * Esc aborts generation (spec §5).
		 *
		 * @param {KeyboardEvent} event document key event
		 */
		onKeydown(event) {
			if (event.target?.closest?.('[data-vm-ui]')) {
				return
			}
			if (event.key === 'Escape' && this.chat.generating) {
				event.preventDefault()
				this.chat.abort()
			}
		},

		/**
		 * Copy buttons live inside v-html output, so they cannot have Vue
		 * listeners — one delegated handler instead.
		 *
		 * @param {MouseEvent} event delegated click event
		 */
		async onCopyClick(event) {
			const button = event.target.closest?.('.llm-code__copy')
			if (!button) {
				return
			}

			try {
				await navigator.clipboard.writeText(decodeURIComponent(button.dataset.code ?? ''))
				const original = button.textContent
				button.textContent = this.t('llmchat', 'Copied')
				setTimeout(() => {
					button.textContent = original
				}, 1500)
			} catch {
				// clipboard blocked, nothing sensible to do
			}
		},

		reload() {
			window.location.reload()
		},

		compact() {
			this.memory.compactNow(this.memoryProfile, this.chat.activeProfile)
		},
	},
}
</script>

<style scoped>
.chat {
	display: flex;
	flex-direction: column;
	height: 100%;
	min-height: 0;
}

.chat__note {
	margin: 8px 16px 0;
}

.chat__messages {
	flex: 1 1 auto;
	min-height: 0;
	overflow-y: auto;
	padding: 12px max(16px, calc((100% - 900px) / 2));
}
</style>
