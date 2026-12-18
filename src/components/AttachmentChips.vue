<template>
	<div v-if="items.length" class="attachments">
		<div
			v-for="item in items"
			:key="item.id"
			class="attachment"
			:class="{ 'attachment--error': item.status === 'error' }">
			<img
				v-if="urls[item.id]"
				class="attachment__thumb"
				:src="urls[item.id]"
				:alt="item.name">
			<FileDocumentOutline v-else-if="item.kind === 'pdf'" :size="28" class="attachment__icon" />
			<FileCodeOutline v-else :size="28" class="attachment__icon" />

			<div class="attachment__label">
				<span class="attachment__name" :title="item.name">{{ item.name }}</span>
				<span v-if="item.status === 'processing'" class="attachment__status">
					{{ t('llmchat', 'wird verarbeitet…') }}
				</span>
				<span v-else-if="item.status === 'error'" class="attachment__error">
					{{ item.error }}
				</span>
			</div>

			<NcButton
				v-if="removable"
				variant="tertiary"
				:disabled="disabled"
				:aria-label="t('llmchat', 'Remove attachment {name}', { name: item.name })"
				:title="t('llmchat', 'Remove attachment')"
				@click="$emit('remove', item.id)">
				<template #icon>
					<Close :size="16" />
				</template>
			</NcButton>
		</div>
	</div>
</template>

<script>
import NcButton from '@nextcloud/vue/components/NcButton'
import Close from 'vue-material-design-icons/Close.vue'
import FileCodeOutline from 'vue-material-design-icons/FileCodeOutline.vue'
import FileDocumentOutline from 'vue-material-design-icons/FileDocumentOutline.vue'

export default {
	name: 'AttachmentChips',

	components: { Close, FileCodeOutline, FileDocumentOutline, NcButton },

	props: {
		items: { type: Array, default: () => [] },
		removable: { type: Boolean, default: false },
		disabled: { type: Boolean, default: false },
	},

	emits: ['remove'],

	data() {
		return { urls: {} }
	},

	watch: {
		items: {
			immediate: true,
			deep: true,
			handler() {
				this.syncUrls()
			},
		},
	},

	beforeUnmount() {
		Object.values(this.urls).forEach((url) => URL.revokeObjectURL(url))
	},

	methods: {
		syncUrls() {
			Object.values(this.urls).forEach((url) => URL.revokeObjectURL(url))
			this.urls = {}
			for (const item of this.items) {
				if (item.kind === 'image' && item.bytes) {
					this.urls[item.id] = URL.createObjectURL(item.bytes)
				}
			}
		},
	},
}
</script>

<style scoped>
.attachments {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
}

.attachment {
	display: flex;
	align-items: center;
	gap: 7px;
	max-width: 100%;
	min-width: 180px;
	padding: 5px 5px 5px 7px;
	border: 1px solid var(--color-border);
	border-radius: var(--border-radius-large);
	background: var(--color-background-hover);
}

.attachment--error {
	border-color: var(--color-error);
}

.attachment__thumb,
.attachment__icon {
	flex: 0 0 auto;
	width: 36px;
	height: 36px;
	border-radius: var(--border-radius);
	color: var(--color-text-maxcontrast);
}

.attachment__thumb {
	object-fit: cover;
}

.attachment__label {
	display: flex;
	flex: 1 1 auto;
	flex-direction: column;
	min-width: 0;
}

.attachment__name {
	overflow: hidden;
	font-size: 0.82em;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.attachment__status,
.attachment__error {
	font-size: 0.75em;
	color: var(--color-text-maxcontrast);
}

.attachment__error {
	color: var(--color-error);
	white-space: normal;
}
</style>
