<template>
	<div class="vm-settings">
		<NcNoteCard v-if="vm.last_error" type="error">
			{{ vm.last_error }}
		</NcNoteCard>
		<NcNoteCard v-if="vm.restart_required" type="warning">
			{{ t('llmchat', 'VM settings changed. An explicit fresh restart is required; no running kernel was changed silently.') }}
		</NcNoteCard>
		<NcNoteCard v-if="config.vmReloadRequired" type="warning">
			{{ t('llmchat', 'The WISP origin changed. Reload the page so the content security policy allows the new origin.') }}
		</NcNoteCard>

		<form class="vm-settings__section" @submit.prevent="save">
			<h3>{{ t('llmchat', 'Linux VM') }}</h3>
			<NcCheckboxRadioSwitch v-model="form.enabled" type="switch">
				{{ t('llmchat', 'Enable the shared local Linux VM') }}
			</NcCheckboxRadioSwitch>
			<p class="vm-settings__hint">
				{{ t('llmchat', 'Master switch for model tools, terminal and file bridge. Switching it off stops new jobs and the kernel but keeps disk and snapshots.') }}
			</p>

			<label for="vm-cpus">{{ t('llmchat', 'CPU cores for the next fresh boot') }}</label>
			<select id="vm-cpus" v-model.number="form.cpus">
				<option v-for="count in cpuCounts" :key="count" :value="count">
					{{ count }}
				</option>
			</select>
			<p v-if="form.cpus === 2" class="vm-settings__hint">
				{{ t('llmchat', 'Two CPUs need cross-origin isolation (COOP same-origin and COEP credentialless) and Web Workers. The boot fails instead of silently falling back to one CPU.') }}
			</p>

			<label for="vm-memory">{{ t('llmchat', 'Memory for the next fresh boot') }}</label>
			<select id="vm-memory" v-model.number="form.memory">
				<option v-for="size in memorySizes" :key="size" :value="size">
					{{ size }} MiB
				</option>
			</select>
			<p v-if="form.memory >= 2048" class="vm-settings__hint">
				{{ t('llmchat', 'At 2048 MiB or more, RAM snapshots and resume are disabled. Idle stops after sync; the next access boots fresh and keeps files, not processes or the shell.') }}
			</p>

			<label for="vm-idle">{{ t('llmchat', 'Idle minutes (0 disables automatic suspend/stop)') }}</label>
			<input
				id="vm-idle"
				v-model.number="form.idle"
				type="number"
				min="0"
				max="1440"
				step="1"
				required>

			<label for="vm-network">{{ t('llmchat', 'Network') }}</label>
			<select id="vm-network" v-model="form.network">
				<option value="off">
					{{ t('llmchat', 'off') }}
				</option>
				<option value="wisp">
					{{ t('llmchat', 'via WISP (server decides destinations)') }}
				</option>
			</select>

			<template v-if="form.network === 'wisp'">
				<label for="vm-wisp">{{ t('llmchat', 'WISP URL (wss://, without credentials)') }}</label>
				<input
					id="vm-wisp"
					v-model.trim="form.wispUrl"
					type="text"
					required
					placeholder="wss://wisp.example.org/">
				<p class="vm-settings__hint">
					{{ t('llmchat', 'The WISP server decides which destinations are allowed. Only use a server you trust: it sees target names, ports and unencrypted HTTP traffic. TLS remains end-to-end in the guest.') }}
				</p>
			</template>

			<NcButton variant="primary" type="submit" :disabled="saving || vm.lifecycleBusy">
				{{ saving ? t('llmchat', 'Saving…') : t('llmchat', 'Save VM settings') }}
			</NcButton>
		</form>

		<section class="vm-settings__section">
			<h3>{{ t('llmchat', 'Local storage and snapshots') }}</h3>
			<dl class="vm-settings__status">
				<dt>{{ t('llmchat', 'Status') }}</dt><dd>{{ vm.status }}</dd>
				<dt>{{ t('llmchat', 'Ownership') }}</dt><dd>{{ vm.ownership }}</dd>
				<dt>{{ t('llmchat', 'Memory') }}</dt><dd>{{ vm.actual_memory_mib ?? vm.memory_mib }} MiB</dd>
				<dt>{{ t('llmchat', 'CPU cores') }}</dt><dd>{{ vm.actual_cpu_count ?? vm.cpu_count }}</dd>
				<dt>{{ t('llmchat', 'Disk usage') }}</dt><dd>{{ formatBytes(vm.disk_usage) }}</dd>
				<dt>{{ t('llmchat', 'Snapshot usage') }}</dt><dd>{{ formatBytes(vm.snapshot_usage) }}</dd>
				<dt>{{ t('llmchat', 'Network') }}</dt><dd>{{ vm.network_status }}</dd>
				<dt>{{ t('llmchat', 'Generation') }}</dt><dd>{{ vm.generation }}</dd>
			</dl>
			<p class="vm-settings__hint">
				{{ t('llmchat', 'This is the local workspace of this browser for the logged-in Nextcloud user. Disk and snapshots use OPFS/IndexedDB in addition to chat storage. There is no automatic synchronization with other devices.') }}
			</p>
			<p class="vm-settings__hint">
				{{ t('llmchat', 'Snapshots can contain guest RAM, file contents, shell history and command arguments. Restore needs memory for the encoded snapshot and resets processes, transfers and network connections.') }}
			</p>
			<div class="vm-settings__actions">
				<NcButton :disabled="busy || !profileAllowed" @click="refreshStorage">
					{{ t('llmchat', 'Refresh storage information') }}
				</NcButton>
				<NcButton :disabled="busy || !profileAllowed" @click="restart">
					{{ t('llmchat', 'Fresh restart (keeps workspace)') }}
				</NcButton>
			</div>
		</section>

		<section class="vm-settings__section vm-settings__danger">
			<h3>{{ t('llmchat', 'Delete all VM data') }}</h3>
			<p class="vm-settings__hint">
				{{ t('llmchat', 'This deletes the user disk, root overlay, installed packages, workspace and sensitive snapshots. Chats and Nextcloud files are not deleted. There is no automatic reboot afterwards.') }}
			</p>
			<NcButton
				v-if="!resetArmed"
				variant="error"
				:disabled="busy || !profileAllowed"
				@click="resetArmed = true">
				{{ t('llmchat', 'Delete entire VM data…') }}
			</NcButton>
			<div v-else class="vm-settings__reset">
				<label for="vm-reset-phrase">
					{{ t('llmchat', 'Type VM DATEN LÖSCHEN to confirm permanent deletion') }}
				</label>
				<input
					id="vm-reset-phrase"
					v-model="resetPhrase"
					type="text"
					autocomplete="off">
				<div class="vm-settings__actions">
					<NcButton variant="error" :disabled="busy || resetPhrase !== 'VM DATEN LÖSCHEN'" @click="reset">
						{{ t('llmchat', 'Permanently delete VM data') }}
					</NcButton>
					<NcButton :disabled="busy" @click="disarmReset">
						{{ t('llmchat', 'Cancel') }}
					</NcButton>
				</div>
			</div>
		</section>
	</div>
</template>

<script>
import { showError, showSuccess } from '@nextcloud/dialogs'
import NcButton from '@nextcloud/vue/components/NcButton'
import NcCheckboxRadioSwitch from '@nextcloud/vue/components/NcCheckboxRadioSwitch'
import NcNoteCard from '@nextcloud/vue/components/NcNoteCard'
import { useChatStore } from '../store/chat.js'
import { useConfigStore } from '../store/config.js'
import { useVmStore } from '../store/vm.js'

export default {
	name: 'VmTab',

	components: {
		NcButton,
		NcCheckboxRadioSwitch,
		NcNoteCard,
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
			form: {
				enabled: false,
				cpus: 1,
				memory: 512,
				idle: 10,
				network: 'off',
				wispUrl: '',
			},

			cpuCounts: [1, 2],
			memorySizes: [512, 1024, 2048, 4096],
			saving: false,
			busy: false,
			resetArmed: false,
			resetPhrase: '',
		}
	},

	computed: {
		profileAllowed() {
			return this.vm.canUseVm(this.chat.activeProfile)
		},
	},

	created() {
		this.readForm()
	},

	methods: {
		readForm() {
			const settings = this.config.settings
			this.form = {
				enabled: settings.vm_enabled === true,
				cpus: settings.vm_cpu_count ?? 1,
				memory: settings.vm_memory_mib ?? 512,
				idle: settings.vm_idle_minutes ?? 10,
				network: settings.vm_network ?? 'off',
				wispUrl: settings.vm_wisp_url ?? '',
			}
		},

		async save() {
			this.saving = true
			try {
				await this.config.saveSettings({
					vm_enabled: this.form.enabled,
					vm_cpu_count: this.form.cpus,
					vm_memory_mib: this.form.memory,
					vm_idle_minutes: this.form.idle,
					vm_network: this.form.network,
					vm_wisp_url: this.form.wispUrl,
				})
				this.readForm()
				if (!await this.vm.initialize(this.chat.activeProfile)) {
					throw new Error(this.vm.last_error || this.t('llmchat', 'VM configuration failed'))
				}
				showSuccess(this.t('llmchat', 'VM settings saved'))
			} catch (error) {
				showError(error.message)
			} finally {
				this.saving = false
			}
		},

		async refreshStorage() {
			this.busy = true
			try {
				await this.vm.refreshStorage(this.chat.activeProfile)
			} catch (error) {
				showError(error.message)
			} finally {
				this.busy = false
			}
		},

		async restart() {
			if (!window.confirm(this.t('llmchat', 'Restart the VM fresh? The workspace is kept, but the shell, processes, queued jobs and old snapshots end.'))) {
				return
			}
			this.busy = true
			try {
				await this.vm.restartVm(this.chat.activeProfile)
				showSuccess(this.t('llmchat', 'VM restarted with the same workspace'))
			} catch (error) {
				showError(error.message)
			} finally {
				this.busy = false
			}
		},

		async reset() {
			if (this.resetPhrase !== 'VM DATEN LÖSCHEN') {
				return
			}
			this.busy = true
			try {
				await this.vm.resetVm(this.chat.activeProfile)
				this.disarmReset()
				showSuccess(this.t('llmchat', 'VM disk and snapshots deleted; chats and Nextcloud files were kept'))
			} catch (error) {
				showError(error.message)
			} finally {
				this.busy = false
			}
		},

		disarmReset() {
			this.resetArmed = false
			this.resetPhrase = ''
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
			if (value < 1024 * 1024 * 1024) {
				return this.t('llmchat', '{count} MiB', { count: (value / (1024 * 1024)).toFixed(1) })
			}
			return this.t('llmchat', '{count} GiB', { count: (value / (1024 * 1024 * 1024)).toFixed(2) })
		},
	},
}
</script>

<style scoped>
.vm-settings {
	display: flex;
	flex-direction: column;
	gap: 20px;
}

.vm-settings__section {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 8px;
	max-width: 640px;
}

.vm-settings__section h3 {
	margin: 0;
	font-size: 1.05em;
}

.vm-settings__section input,
.vm-settings__section select,
.vm-settings__section textarea {
	width: 100%;
	max-width: 520px;
}

.vm-settings__hint {
	margin: 0;
	color: var(--color-text-maxcontrast);
	font-size: 0.85em;
	line-height: 1.45;
}

.vm-settings__status {
	display: grid;
	grid-template-columns: minmax(120px, auto) 1fr;
	gap: 4px 12px;
	margin: 0;
}

.vm-settings__status dt {
	font-weight: 600;
}

.vm-settings__status dd {
	margin: 0;
}

.vm-settings__actions {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
}

.vm-settings__danger {
	padding-top: 12px;
	border-top: 1px solid var(--color-border);
}

.vm-settings__reset {
	display: flex;
	flex-direction: column;
	gap: 8px;
	width: 100%;
}
</style>
