<template>
	<NcDialog
		:name="t('llmchat', 'Allow this action?')"
		data-vm-ui
		:size="isVm ? 'large' : 'normal'"
		:closeOnClickOutside="false"
		@closing="deny">
		<div class="approval">
			<p class="approval__intro">
				{{ intro }}
			</p>
			<p v-if="pending.mcp" class="approval__server">
				{{ pending.mcp.url }}
			</p>

			<template v-if="isVm">
				<dl class="approval__meta">
					<dt>{{ t('llmchat', 'Profile') }}</dt>
					<dd>{{ profileLabel }}</dd>
					<dt>{{ t('llmchat', 'Chat') }}</dt>
					<dd>{{ chatLabel }}</dd>
					<dt>{{ t('llmchat', 'Workspace') }}</dt>
					<dd>{{ workspaceLabel }} — {{ t('llmchat', 'shared local workspace of all VM-authorized chats; cwd is not a sandbox') }}</dd>
					<dt>{{ t('llmchat', 'Network') }}</dt>
					<dd>{{ pending.vm?.network ?? t('llmchat', 'unknown') }}</dd>
					<dt>{{ t('llmchat', 'Finite queue') }}</dt>
					<dd>{{ queueLabel }}</dd>
				</dl>

				<dl class="approval__args">
					<template v-for="(value, key) in vmArgs" :key="key">
						<dt>{{ key }}</dt>
						<dd><pre>{{ formatVm(value) }}</pre></dd>
					</template>
				</dl>

				<section v-if="pending.name === 'vm_bash'" class="approval__script-block">
					<h3>{{ t('llmchat', 'Complete bash script (normalized args[1])') }}</h3>
					<p class="approval__mono">
						args[0] = {{ formatVm(pending.args.args?.[0]) }}
					</p>
					<pre class="approval__script">{{ bashScript }}</pre>
				</section>

				<p v-if="transferHint" class="approval__transfer">
					{{ transferHint }}
				</p>
				<p class="approval__privacy">
					{{ t('llmchat', 'All VM-authorized chats of this local user context share one workspace in this browser. Another profile with VM and optional bridge rights can read files from earlier chats; cwd is not a sandbox.') }}
				</p>
				<p class="approval__privacy">
					{{ t('llmchat', 'stdout, stderr and model-written final answers go to the configured LLM backend. The interactive pty is independent of this finite queue.') }}
				</p>
				<p class="approval__privacy">
					{{ t('llmchat', 'The Nextcloud bridge can copy content in both directions, but only one authorized file at a time; it is not a mount or sync. There is no automatic synchronization with other devices.') }}
				</p>
				<p v-if="pending.vm?.network === 'wisp'" class="approval__privacy">
					{{ t('llmchat', 'With networking enabled, the WISP server decides which destinations are allowed. Only use a server you trust: it sees target names, ports and unencrypted HTTP traffic. TLS remains end-to-end in the guest.') }}
				</p>
			</template>

			<template v-else>
				<dl class="approval__args">
					<template v-for="(value, key) in pending.args" :key="key">
						<dt>{{ key }}</dt>
						<dd>{{ format(value) }}</dd>
					</template>
				</dl>
				<p v-if="Object.keys(pending.args).length === 0" class="approval__args-empty">
					{{ t('llmchat', 'No arguments.') }}
				</p>
			</template>
		</div>

		<template #actions>
			<NcButton @click="deny">
				{{ t('llmchat', 'Deny') }}
			</NcButton>
			<NcButton variant="primary" @click="allow">
				{{ t('llmchat', 'Allow') }}
			</NcButton>
		</template>
	</NcDialog>
</template>

<script>
import NcButton from '@nextcloud/vue/components/NcButton'
import NcDialog from '@nextcloud/vue/components/NcDialog'
import { useChatStore } from '../store/chat.js'

const DESCRIPTIONS = {
	get_current_location: 'The model wants to know where you are. The coordinates of this device will be sent to the model.',
	web_fetch: 'The model wants to fetch a web page. Its content will be sent to the model.',
	nc_search: 'The model wants to search your Nextcloud. Matching titles will be sent to the model.',
	nc_list_collectives: 'The model wants to list your collectives.',
	nc_list_pages: 'The model wants to list the pages of a collective.',
	nc_read_page: 'The model wants to read a collective page. Its content will be sent to the model.',
}

const VM_TOOLS = new Set(['vm_exec', 'vm_bash', 'vm_import_file', 'vm_export_file'])
const FILE_TOOLS = new Set(['vm_import_file', 'vm_export_file'])

export default {
	name: 'ToolApproval',

	components: {
		NcButton,
		NcDialog,
	},

	setup() {
		return { chat: useChatStore() }
	},

	computed: {
		pending() {
			return this.chat.pendingApproval
		},

		isVm() {
			return Boolean(this.pending.vm) || VM_TOOLS.has(this.pending.name)
		},

		intro() {
			if (this.isVm) {
				return FILE_TOOLS.has(this.pending.name)
					? this.t('llmchat', 'The model wants to copy exactly one file between Nextcloud and the shared local VM workspace. Content is accessed only after this approval.')
					: this.t('llmchat', 'The model wants to execute "{tool}" in the shared local Linux VM. Review the complete normalized request before allowing it.', { tool: this.pending.name })
			}
			if (this.pending.mcp) {
				return this.t('llmchat', 'The model wants to run "{tool}" on the MCP server "{server}". The arguments below are sent to that server, and its answer to the model.', {
					tool: this.pending.mcp.tool,
					server: this.pending.mcp.server,
				})
			}
			const known = DESCRIPTIONS[this.pending.name]
			return known
				? this.t('llmchat', known)
				: this.t('llmchat', 'The model wants to run "{tool}".', { tool: this.pending.name })
		},

		vmArgs() {
			const entries = Object.entries(this.pending.args ?? {})
			return this.pending.name === 'vm_bash'
				? Object.fromEntries(entries.filter(([key]) => key !== 'args'))
				: Object.fromEntries(entries)
		},

		bashScript() {
			return this.pending.args?.args?.[1] ?? ''
		},

		profileLabel() {
			return this.label(this.pending.profile, ['name', 'id'])
		},

		chatLabel() {
			return this.label(this.pending.chat, ['title', 'name', 'id'])
		},

		workspaceLabel() {
			return this.pending.args?.cwd ?? this.pending.args?.workspace_path ?? '/workspace'
		},

		queueLabel() {
			const queue = this.pending.vm ?? {}
			const waiting = queue.waiting
				? this.t('llmchat', 'waiting behind another finite job')
				: this.t('llmchat', 'not waiting behind another finite job')
			return this.t('llmchat', '{count} queued · {waiting}; the interactive pty runs independently', {
				count: queue.queueLength ?? 0,
				waiting,
			})
		},

		transferHint() {
			if (!FILE_TOOLS.has(this.pending.name)) {
				return ''
			}
			const args = this.pending.args ?? {}
			return this.t('llmchat', 'Direction: {direction}. Nextcloud: {ncPath}. Workspace: {workspacePath}. Size: {size}. Overwrite: {overwrite}. Nextcloud ETag: {etag}.', {
				direction: args.direction ?? this.pending.name,
				ncPath: args.nc_path,
				workspacePath: args.workspace_path,
				size: args.nc_exists ? (args.nc_size ?? this.t('llmchat', 'unknown')) : this.t('llmchat', 'target does not exist yet'),
				overwrite: args.overwrite ? this.t('llmchat', 'allowed for this confirmed target') : this.t('llmchat', 'false; an existing target is never overwritten'),
				etag: args.nc_etag ?? this.t('llmchat', 'none (new Nextcloud file)'),
			})
		},
	},

	methods: {
		label(value, keys) {
			if (value === null || value === undefined || value === '') {
				return this.t('llmchat', 'unknown')
			}
			if (typeof value !== 'object') {
				return String(value)
			}
			for (const key of keys) {
				if (value[key] !== null && value[key] !== undefined && value[key] !== '') {
					return String(value[key])
				}
			}
			return JSON.stringify(value)
		},

		formatVm(value) {
			if (typeof value === 'string') {
				return value
			}
			return JSON.stringify(value, null, 2) ?? String(value)
		},

		format(value) {
			const text = typeof value === 'string' ? value : JSON.stringify(value)
			return text.length > 300 ? `${text.slice(0, 300)}…` : text
		},

		allow() {
			this.chat.resolveApproval(true)
		},

		deny() {
			this.chat.resolveApproval(false)
		},
	},
}
</script>

<style scoped>
.approval {
	padding: 0 12px 8px;
}

.approval__intro {
	margin: 0 0 10px;
}

.approval__server {
	margin: -4px 0 10px;
	font-size: 0.85em;
	color: var(--color-text-maxcontrast);
	overflow-wrap: anywhere;
}

.approval__meta,
.approval__args {
	display: grid;
	grid-template-columns: auto 1fr;
	gap: 4px 12px;
	margin: 0 0 10px;
	padding: 8px 10px;
	border-radius: var(--border-radius);
	background-color: var(--color-background-dark);
	font-size: 0.9em;
}

.approval__args dt,
.approval__meta dt {
	font-weight: 600;
	color: var(--color-text-maxcontrast);
}

.approval__args dd,
.approval__meta dd {
	margin: 0;
	overflow-wrap: anywhere;
	font-family: var(--font-face-monospace, monospace);
}

.approval__args dd pre,
.approval__script,
.approval__mono {
	max-width: 100%;
	margin: 0;
	overflow: auto;
	white-space: pre-wrap;
	overflow-wrap: anywhere;
	font-family: var(--font-face-monospace, monospace);
}

.approval__args dd pre {
	max-height: 280px;
}

.approval__script-block {
	margin: 10px 0;
}

.approval__script-block h3 {
	margin: 0 0 6px;
	font-size: 1em;
}

.approval__script {
	max-height: 360px;
	padding: 8px;
	border-radius: var(--border-radius);
	background: var(--color-background-dark);
}

.approval__transfer,
.approval__privacy {
	font-size: 0.85em;
	line-height: 1.45;
}

.approval__args-empty {
	margin: 0;
	color: var(--color-text-maxcontrast);
}
</style>
