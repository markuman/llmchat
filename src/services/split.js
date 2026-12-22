/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Share of the height the chat gets when the split view is opened. */
export const DEFAULT_SPLIT = 0.5

/**
 * Smallest useful heights in px. The stylesheet in App.vue enforces the same
 * values, so that a shrinking window (on-screen keyboard) is covered too.
 */
export const MIN_CHAT_HEIGHT = 240
export const MIN_DOCK_HEIGHT = 240

/**
 * Keeps the divider where both halves stay usable. Without room for both
 * minimums there is nothing to choose, and the halves are equal.
 *
 * @param {number} ratio wanted share of the chat, 0 to 1
 * @param {number} height height shared by both halves in px
 * @return {number} share of the chat that fits
 */
export function clampSplit(ratio, height) {
	if (!Number.isFinite(ratio) || !(height > MIN_CHAT_HEIGHT + MIN_DOCK_HEIGHT)) {
		return DEFAULT_SPLIT
	}

	return Math.min(1 - MIN_DOCK_HEIGHT / height, Math.max(MIN_CHAT_HEIGHT / height, ratio))
}
