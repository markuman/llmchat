<template>
	<NcDialog
		:name="t('llmchat', 'VM file transfer')"
		data-vm-ui
		size="normal"
		:closeOnClickOutside="false"
		@closing="cancel">
		<div class="vm-file">
			<p>{{ t('llmchat', 'Copy exactly one regular file, up to 50 MiB. This is not a mount or synchronization.') }}</p>

			<div class="vm-file__directions" role="group" :aria-label="t('llmchat', 'Transfer direction')">
				<NcButton
					:variant="direction === 'import' ? 'primary' : 'tertiary'"
					:disabled="busy || Boolean(prepared)"
					@click="setDirection('import')">
					{{ t('llmchat', 'Nextcloud → /workspace') }}
				</NcButton>
				<NcButton
					:variant="direction === 'export' ? 'primary' : 'tertiary'"
					:disabled="busy || Boolean(prepared)"
					@click="setDirection('export')">
					{{ t('llmchat', '/workspace → Nextcloud') }}
				</NcButton>
			</div>

			<form @submit.prevent="prepared ? execute() : prepare()">
				<label for="vm-file-nc-path">{{ t('llmchat', 'Nextcloud path (relative to your home)') }}</label>
				<input
					id="vm-file-nc-path"
					v-model="ncPath"
					type="text"
					required
					:disabled="busy || Boolean(prepared)"
					placeholder="Documents/example.bin"
					@input="invalidate">

				<label for="vm-file-workspace-path">{{ t('llmchat', 'Workspace file path') }}</label>
				<input
					id="vm-file-workspace-path"
					v-model="workspacePath"
					type="text"
					required
					:disabled="busy || Boolean(prepared)"
					placeholder="/workspace/example.bin"
					@input="invalidate">

				<NcCheckboxRadioSwitch
					:modelValue="overwrite"
					:disabled="busy || Boolean(prepared)"
					@update:modelValue="setOverwrite">
					{{ t('llmchat', 'Overwrite an existing target file') }}
				</NcCheckboxRadioSwitch>

				<p v-if="!prepared" class="vm-file__hint">
					{{ metadataHint }}
				</p>

				<section v-if="prepared" class="vm-file__confirmation">
					<h3>{{ t('llmchat', 'Confirm this exact transfer') }}</h3>
					<dl>
						<dt>{{ t('llmchat', 'Direction') }}</dt>
						<dd>{{ prepared.direction }}</dd>
						<dt>{{ t('llmchat', 'Nextcloud exists') }}</dt>
						<dd>{{ prepared.nc_exists ? t('llmchat', 'yes') : t('llmchat', 'no') }}</dd>
						<dt v-if="prepared.nc_exists">
							{{ ncSizeLabel }}
						</dt>
						<dd v-if="prepared.nc_exists">
							{{ formatBytes(prepared.nc_size) }}
						</dd>
						<dt v-if="prepared.nc_etag">
							{{ ncEtagLabel }}
						</dt>
						<dd v-if="prepared.nc_etag" class="vm-file__mono">
							{{ prepared.nc_etag }}
						</dd>
						<dt v-if="hasWorkspaceSize">
							{{ t('llmchat', 'Guest workspace size') }}
						</dt>
						<dd v-if="hasWorkspaceSize">
							{{ formatBytes(prepared.workspace_size) }}
						</dd>
						<dt v-if="hasWorkspaceMtime">
							{{ t('llmchat', 'Guest workspace mtime (ns)') }}
						</dt>
						<dd v-if="hasWorkspaceMtime" class="vm-file__mono">
							{{ prepared.workspace_mtime_ns ?? t('llmchat', 'unknown') }}
						</dd>
						<dt>{{ t('llmchat', 'Overwrite') }}</dt>
						<dd>{{ prepared.overwrite ? t('llmchat', 'allowed for this target') : t('llmchat', 'never; an existing target aborts') }}</dd>
						<dt>{{ t('llmchat', 'Network') }}</dt>
						<dd>{{ transferMeta.network }}</dd>
						<dt>{{ t('llmchat', 'Queue') }}</dt>
						<dd>{{ transferMeta.queueLength }} · {{ transferMeta.waiting ? t('llmchat', 'waiting behind another finite job') : t('llmchat', 'no finite job ahead') }}</dd>
					</dl>
					<p class="vm-file__hint">
						{{ t('llmchat', 'The interactive terminal runs independently. Confirmed metadata and paths are checked again before any content is copied.') }}
					</p>
					<NcButton :disabled="busy" @click="invalidate">
						{{ t('llmchat', 'Change details') }}
					</NcButton>
				</section>
			</form>

			<p v-if="error" class="vm-file__error" role="alert">
				{{ error }}
			</p>
			<p v-if="!canUseActiveProfile" class="vm-file__error" role="alert">
				{{ t('llmchat', 'The active profile changed or lost its VM bridge permission. Close this dialog and try again with the current profile.') }}
			</p>
		</div>

		<template #actions>
			<NcButton @click="cancel">
				{{ t('llmchat', 'Cancel') }}
			</NcButton>
			<NcButton
				variant="primary"
				:disabled="busy || !canPrepare"
				@click="prepared ? execute() : prepare()">
				{{ busy ? t('llmchat', 'Working…') : (prepared ? confirmLabel : t('llmchat', 'Read metadata')) }}
			</NcButton>
		</template>
	</NcDialog>
</template>

<script>
import NcButton from '@nextcloud/vue/components/NcButton'
import NcCheckboxRadioSwitch from '@nextcloud/vue/components/NcCheckboxRadioSwitch'
import NcDialog from '@nextcloud/vue/components/NcDialog'
import { useChatStore } from '../store/chat.js'
import { useVmStore } from '../store/vm.js'

export default {
	name: 'VmFileDialog',

	components: {
		NcButton,
		NcCheckboxRadioSwitch,
		NcDialog,
	},

	props: {
		initialDirection: {
			type: String,
			default: 'import',
			validator: (value) => ['import', 'export'].includes(value),
		},

		profile: {
			type: Object,
			default: null,
		},
	},

	emits: ['close', 'done'],

	setup() {
		return {
			chat: useChatStore(),
			vm: useVmStore(),
		}
	},

	data() {
		return {
			direction: this.initialDirection,
			ncPath: '',
			workspacePath: '/workspace/',
			overwrite: false,
			prepared: null,
			transferMeta: { network: 'off', queueLength: 0, waiting: false },
			busy: false,
			error: '',
		}
	},

	computed: {
		kind() {
			return this.direction === 'import' ? 'vm_import_file' : 'vm_export_file'
		},

		confirmLabel() {
			return this.direction === 'import'
				? this.t('llmchat', 'Confirm import')
				: this.t('llmchat', 'Confirm export')
		},

		canUseActiveProfile() {
			return Boolean(this.profile && this.chat.activeProfile?.id === this.profile.id && this.vm.canBridge(this.chat.activeProfile))
		},

		canPrepare() {
			return this.canUseActiveProfile && this.ncPath.trim() !== '' && this.workspacePath.trim() !== ''
		},

		metadataHint() {
			return this.direction === 'export'
				? this.t('llmchat', 'The export preflight reads Nextcloud target and guest workspace metadata only (size, modification time and ETag). No file contents are read before your final confirmation.')
				: this.t('llmchat', 'The import preflight reads Nextcloud source metadata only. No file contents are read before your final confirmation.')
		},

		ncSizeLabel() {
			return this.direction === 'export'
				? this.t('llmchat', 'Nextcloud target size')
				: this.t('llmchat', 'Nextcloud source size')
		},

		ncEtagLabel() {
			return this.direction === 'export'
				? this.t('llmchat', 'Nextcloud target ETag')
				: this.t('llmchat', 'Nextcloud source ETag')
		},

		hasWorkspaceSize() {
			return this.prepared?.workspace_size !== null && this.prepared?.workspace_size !== undefined
		},

		hasWorkspaceMtime() {
			return this.prepared?.workspace_mtime_ns !== null && this.prepared?.workspace_mtime_ns !== undefined
		},
	},

	created() {
		this.controller = new AbortController()
		this.adapter = this.vm.createTransferAdapter({
			profile: this.profile,
			chatId: this.chat.activeId,
			signal: this.controller.signal,
		})
	},

	beforeUnmount() {
		if (this.busy) {
			this.controller.abort()
		}
	},

	methods: {
		args() {
			return {
				nc_path: this.ncPath.trim(),
				workspace_path: this.workspacePath.trim(),
				overwrite: this.overwrite,
			}
		},

		setDirection(direction) {
			this.direction = direction
			this.invalidate()
		},

		setOverwrite(value) {
			this.overwrite = value
			this.invalidate()
		},

		invalidate() {
			if (!this.busy) {
				this.prepared = null
				this.error = ''
			}
		},

		async prepare() {
			if (!this.canPrepare || this.busy) {
				return
			}
			this.busy = true
			this.error = ''
			try {
				const result = await this.adapter.prepare(this.kind, this.args())
				this.prepared = result.request
				this.transferMeta = {
					network: result.network,
					queueLength: result.queueLength,
					waiting: result.waiting,
				}
			} catch (error) {
				this.prepared = null
				this.error = error.message
			} finally {
				this.busy = false
			}
		},

		async execute() {
			if (!this.prepared || !this.canUseActiveProfile || this.busy) {
				return
			}
			this.busy = true
			this.error = ''
			try {
				const result = await this.adapter.execute(this.kind, this.prepared)
				this.$emit('done', result)
				this.$emit('close')
			} catch (error) {
				if (error.name !== 'AbortError') {
					this.error = error.message
				}
			} finally {
				this.busy = false
			}
		},

		cancel() {
			if (this.busy) {
				this.controller.abort()
			}
			this.$emit('close')
		},

		formatBytes(value) {
			if (!Number.isFinite(value)) {
				return this.t('llmchat', 'unknown')
			}
			if (value < 1024) {
				return this.t('llmchat', '{count} B', { count: value })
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
.vm-file {
	display: flex;
	flex-direction: column;
	gap: 10px;
	padding: 0 12px 12px;
}

.vm-file form,
.vm-file__confirmation {
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.vm-file input {
	width: 100%;
}

.vm-file__directions {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
}

.vm-file__hint {
	margin: 0;
	color: var(--color-text-maxcontrast);
	font-size: 0.85em;
}

.vm-file__confirmation {
	padding: 10px;
	border-radius: var(--border-radius);
	background: var(--color-background-dark);
}

.vm-file__confirmation h3 {
	margin: 0;
	font-size: 1em;
}

.vm-file__confirmation dl {
	display: grid;
	grid-template-columns: minmax(100px, auto) 1fr;
	gap: 4px 10px;
	margin: 0;
}

.vm-file__confirmation dt {
	font-weight: 600;
}

.vm-file__confirmation dd {
	margin: 0;
	overflow-wrap: anywhere;
}

.vm-file__mono {
	font-family: var(--font-face-monospace, monospace);
}

.vm-file__error {
	margin: 0;
	color: var(--color-error);
	white-space: pre-wrap;
}
</style>
