<template>
	<NcContent appName="llmchat" :class="{ 'llm-compact': config.settings.compact_mode }">
		<ChatNavigation @openManager="openManager" />

		<NcAppContent class="llmchat-app-content">
			<div
				class="llmchat-workspace"
				:class="{ 'llmchat-workspace--split': vm.view === 'split' }"
				:style="{ '--llm-split': vm.terminal_ratio }">
				<SetupHint v-if="!config.hasProfiles && !chat.activeChat" v-show="vm.view !== 'terminal'" @openManager="openManager(null)" />
				<!-- an imported archive remains readable even before a profile exists -->
				<ChatView v-if="config.hasProfiles || chat.activeChat" v-show="vm.view !== 'terminal'" />
				<SplitHandle v-if="vm.view === 'split'" v-model="vm.terminal_ratio" />

				<!-- exactly one cross-chat dock and exactly one mounted terminal -->
				<VmDock @openManager="openManager('vm')" />
			</div>
		</NcAppContent>

		<ManagerModal
			v-if="managerOpen"
			:initialTab="managerTab"
			@close="managerOpen = false" />

		<!-- at app level: the agent loop keeps running when the chat view scrolls -->
		<ToolApproval v-if="chat.pendingApproval" />
		<ToolQuestions v-if="chat.pendingQuestions" />
	</NcContent>
</template>

<script>
import NcAppContent from '@nextcloud/vue/components/NcAppContent'
import NcContent from '@nextcloud/vue/components/NcContent'
import ChatNavigation from './components/ChatNavigation.vue'
import ChatView from './components/ChatView.vue'
import ManagerModal from './components/ManagerModal.vue'
import SetupHint from './components/SetupHint.vue'
import SplitHandle from './components/SplitHandle.vue'
import ToolApproval from './components/ToolApproval.vue'
import ToolQuestions from './components/ToolQuestions.vue'
import VmDock from './components/VmDock.vue'
import { quotePath, relativeToHome } from './services/paths.js'
import { createWakeLock } from './services/wakeLock.js'
import { useChatStore } from './store/chat.js'
import { useConfigStore } from './store/config.js'
import { useVmStore } from './store/vm.js'

/** No prompt in a link may be longer than this. Nothing needs it to be. */
const MAX_PROMPT_CHARS = 4000

/**
 * Reads what the page was opened with (issue #20 and .llmchat imports).
 *
 * `?path=` comes from the Files action and is a file path, so it arrives
 * quoted — the same treatment the file picker gives a path, for the same
 * reason. `?prompt=` is free text for anyone linking into the app. `?archive=`
 * names a .llmchat file to import instead of starting a new conversation.
 *
 * The parameters are dropped from the address bar afterwards: they have been
 * consumed, and leaving them there means reloading the page silently starts a
 * second chat or imports the same file again.
 *
 * @return {{prompt: string, archive: string}} startup options for the chat store
 */
function initialOptions() {
	let params
	try {
		params = new URLSearchParams(window.location.search)
	} catch {
		return { prompt: '', archive: '' }
	}

	// Truncated before quoting, not after: cutting the result would drop the
	// closing quote and leave the model with a path that runs into whatever
	// the user types next. Nothing legitimate comes near the limit — but a
	// path is the one input here whose delimiters carry meaning.
	const path = relativeToHome(params.get('path') ?? '').trim().slice(0, MAX_PROMPT_CHARS)
	const archive = relativeToHome(params.get('archive') ?? '').trim().slice(0, MAX_PROMPT_CHARS)
	const prompt = path === ''
		? (params.get('prompt') ?? '').trim().slice(0, MAX_PROMPT_CHARS)
		: `${quotePath(path)} `

	if (prompt === '' && archive === '') {
		return { prompt: '', archive: '' }
	}

	try {
		params.delete('path')
		params.delete('prompt')
		params.delete('archive')
		const query = params.toString()
		window.history.replaceState(
			window.history.state,
			'',
			window.location.pathname + (query === '' ? '' : `?${query}`) + window.location.hash,
		)
	} catch {
		// a browser that refuses replaceState still gets the startup options
	}

	return { prompt, archive }
}

export default {
	name: 'App',

	components: {
		ChatNavigation,
		ChatView,
		ManagerModal,
		NcAppContent,
		NcContent,
		SetupHint,
		SplitHandle,
		ToolApproval,
		ToolQuestions,
		VmDock,
	},

	setup() {
		return {
			chat: useChatStore(),
			config: useConfigStore(),
			vm: useVmStore(),
		}
	},

	data() {
		return {
			managerOpen: false,
			managerTab: null,
		}
	},

	watch: {
		// phones and tablets only: a desktop may lock its screen as it likes,
		// that does not suspend the page
		'chat.generating': function(generating) {
			if (generating && window.matchMedia('(pointer: coarse)').matches) {
				this.wakeLock.acquire()
			} else {
				this.wakeLock.release()
			}
		},

		// Hidden is the CSS default, so the header does not flash while the
		// app loads. Only opting out needs a class.
		'config.settings.mobile_focus': {
			immediate: true,
			handler(enabled) {
				document.body.classList.toggle('llmchat-show-header', enabled === false)
			},
		},
	},

	created() {
		// not in data(): there is nothing to react to
		this.wakeLock = createWakeLock()
	},

	mounted() {
		this.chat.init(initialOptions())
	},

	methods: {
		/**
		 * @param {string|null} tab tab to land on, null lets the modal decide
		 */
		openManager(tab = null) {
			this.managerTab = typeof tab === 'string' ? tab : null
			this.managerOpen = true
		},
	},
}
</script>

<style scoped>
.llmchat-app-content {
	flex: 1 1 0;
	min-width: 0;
}

.llmchat-workspace {
	display: flex;
	flex: 1 1 auto;
	flex-direction: column;
	width: 100%;
	height: 100%;
	min-width: 0;
	min-height: 0;
	overflow: hidden;
}

.llmchat-workspace > :deep(.chat),
.llmchat-workspace > :deep(.vm-dock),
.llmchat-workspace > :deep(.setup-hint) {
	width: 100%;
	min-width: 0;
}

.llmchat-workspace > :deep(.chat) {
	flex: 1 1 auto;
	height: auto;
	min-height: 0;
}

/*
 * Split view: both halves share the height by --llm-split. The minimums are the
 * ones from services/split.js; half of the height wins where both do not fit.
 */
.llmchat-workspace--split > :deep(.chat),
.llmchat-workspace--split > :deep(.setup-hint) {
	flex: var(--llm-split) 1 0;
	min-height: min(240px, 50% - 4px);
	overflow: hidden;
}

.llmchat-workspace--split > :deep(.vm-dock) {
	flex: calc(1 - var(--llm-split)) 1 0;
	min-height: min(240px, 50% - 4px);
}
</style>
