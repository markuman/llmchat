<template>
	<!-- the focusable separator pattern: https://www.w3.org/WAI/ARIA/apg/patterns/windowsplitter/ -->
	<div
		class="split-handle"
		role="separator"
		tabindex="0"
		aria-orientation="horizontal"
		aria-valuemin="0"
		aria-valuemax="100"
		:aria-valuenow="Math.round(modelValue * 100)"
		:aria-label="t('llmchat', 'Height of chat and terminal')"
		:title="t('llmchat', 'Drag to resize, double-click for equal halves')"
		@pointerdown="onPointerDown"
		@pointermove="onPointerMove"
		@pointerup="onPointerEnd"
		@pointercancel="onPointerEnd"
		@dblclick="$emit('update:modelValue', defaultSplit)"
		@keydown="onKeydown" />
</template>

<script>
import { clampSplit, DEFAULT_SPLIT } from '../services/split.js'

/** One press of an arrow key. */
const KEY_STEP = 0.05

export default {
	name: 'SplitHandle',

	props: {
		/** Share of the height above the handle, 0 to 1. */
		modelValue: {
			type: Number,
			required: true,
		},
	},

	emits: ['update:modelValue'],

	setup() {
		return { defaultSplit: DEFAULT_SPLIT }
	},

	created() {
		/** Distance from the top of the handle to the pointer, null while not dragging. */
		this.grip = null
	},

	methods: {
		/**
		 * @param {number} ratio wanted share of the upper half
		 */
		move(ratio) {
			this.$emit('update:modelValue', clampSplit(ratio, this.sharedHeight()))
		},

		sharedHeight() {
			return this.$el.parentElement.clientHeight - this.$el.offsetHeight
		},

		onPointerDown(event) {
			if (event.button !== 0) {
				return
			}
			// no text selection, but keyboard users expect the focus here
			event.preventDefault()
			this.$el.focus({ preventScroll: true })
			this.$el.setPointerCapture(event.pointerId)
			this.grip = event.clientY - this.$el.getBoundingClientRect().top
		},

		onPointerMove(event) {
			if (this.grip === null) {
				return
			}
			const top = this.$el.parentElement.getBoundingClientRect().top
			this.move((event.clientY - this.grip - top) / this.sharedHeight())
		},

		onPointerEnd() {
			this.grip = null
		},

		onKeydown(event) {
			const target = {
				ArrowUp: this.modelValue - KEY_STEP,
				ArrowDown: this.modelValue + KEY_STEP,
				Home: 0,
				End: 1,
				Enter: DEFAULT_SPLIT,
			}[event.key]
			if (target === undefined) {
				return
			}
			event.preventDefault()
			this.move(target)
		},
	},
}
</script>

<style scoped>
.split-handle {
	position: relative;
	z-index: 11;
	flex: 0 0 auto;
	height: 8px;
	background-color: var(--color-background-dark);
	cursor: row-resize;
	/* the browser must not turn the drag into scrolling */
	touch-action: none;
}

/* a finger needs more than 8px, the layout does not */
.split-handle::before {
	position: absolute;
	inset: -8px 0;
	content: '';
}

.split-handle::after {
	position: absolute;
	inset-block-start: 2px;
	inset-inline-start: calc(50% - 20px);
	width: 40px;
	height: 4px;
	border-radius: 2px;
	background-color: var(--color-border-maxcontrast);
	content: '';
}

.split-handle:hover,
.split-handle:focus-visible {
	background-color: var(--color-primary-element-light);
}

.split-handle:focus-visible {
	outline: 2px solid var(--color-primary-element);
	outline-offset: -2px;
}
</style>
