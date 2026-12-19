import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const app = readFileSync(new URL('../../src/App.vue', import.meta.url), 'utf8')
const dock = readFileSync(new URL('../../src/components/VmDock.vue', import.meta.url), 'utf8')
const terminal = readFileSync(new URL('../../src/components/VmTerminal.vue', import.meta.url), 'utf8')

function selectorSpecificity(selector) {
	return (selector.match(/\.[\w-]+/g) ?? []).length
}

test('vm dock lives in the vertical workspace instead of beside the chat', () => {
	const content = app.match(/<NcAppContent\b[^>]*>([\s\S]*?)<\/NcAppContent>/)?.[1]
	assert.ok(content, 'app content exists')
	assert.equal((app.match(/<VmDock\b/g) ?? []).length, 1, 'exactly one dock is mounted')
	assert.match(content, /<div class="llmchat-workspace">/)
	assert.match(content, /<ChatView[^>]*v-show="!vm\.terminal_open"/)
	assert.match(content, /<VmDock\b/)
	assert.match(app, /\.llmchat-app-content\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;/s)
	assert.match(app, /\.llmchat-workspace\s*\{[^}]*flex:\s*1 1 auto;[^}]*flex-direction:\s*column;[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s)
	assert.match(app, /\.llmchat-workspace > :deep\(\.chat\)[\s\S]*?width:\s*100%;[\s\S]*?min-width:\s*0;/)
	assert.match(app, /\.llmchat-workspace > :deep\(\.chat\)\s*\{[^}]*flex:\s*1 1 auto;[^}]*height:\s*auto;/s)
})

test('open terminal consumes the remaining width and height', () => {
	assert.match(dock, /\.vm-dock--open\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s)
	assert.match(dock, /\.vm-dock\.vm-dock--open \.vm-dock__panel\s*\{[^}]*flex:\s*1 1 auto;[^}]*height:\s*auto;[^}]*max-height:\s*none;/s)
	assert.match(terminal, /\.vm-terminal__view\s*\{[^}]*box-sizing:\s*border-box;/s)

	const desktopOverride = dock.match(/\.vm-dock\.vm-dock--open \.vm-dock__panel\s*\{([^}]*)\}/s)?.[1]
	const basePanel = dock.match(/\.vm-dock__panel\s*\{([^}]*)\}/s)?.[1]
	assert.ok(desktopOverride && basePanel, 'panel base and open override exist')
	const properties = (block) => block.split(';').map((part) => part.trim().split(':', 1)[0])
	assert.deepEqual(properties(basePanel).filter((name) => name === 'height' || name === 'max-height'), ['height', 'max-height'])
	assert.deepEqual(properties(desktopOverride).filter((name) => name === 'height' || name === 'max-height'), ['height', 'max-height'])
	assert.ok(
		selectorSpecificity('.vm-dock.vm-dock--open .vm-dock__panel')
		> selectorSpecificity('.vm-dock__panel'),
		'open override must beat the base panel regardless of source order',
	)
})
