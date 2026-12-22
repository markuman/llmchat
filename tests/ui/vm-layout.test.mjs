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
	assert.match(content, /<div\s+class="llmchat-workspace"/)
	assert.match(content, /<ChatView[^>]*v-show="vm\.view !== 'terminal'"/)
	assert.match(content, /<VmDock\b/)
	assert.match(app, /\.llmchat-app-content\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;/s)
	assert.match(app, /\.llmchat-workspace\s*\{[^}]*flex:\s*1 1 auto;[^}]*flex-direction:\s*column;[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s)
	assert.match(app, /\.llmchat-workspace > :deep\(\.chat\)[\s\S]*?width:\s*100%;[\s\S]*?min-width:\s*0;/)
	assert.match(app, /\.llmchat-workspace > :deep\(\.chat\)\s*\{[^}]*flex:\s*1 1 auto;[^}]*height:\s*auto;/s)
})

test('open terminal consumes the remaining width and height', () => {
	assert.match(dock, /\.vm-dock--open\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s)
	assert.match(dock, /\.vm-dock\.vm-dock--open \.vm-dock__panel\s*\{[^}]*flex:\s*1 1 auto;[^}]*height:\s*auto;[^}]*max-height:\s*none;/s)
	assert.match(terminal, /\.vm-terminal__view :deep\(\.xterm\)\s*\{[^}]*box-sizing:\s*border-box;[^}]*padding:\s*6px;/s)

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

test('vm resource choices default to one CPU and 512 MiB', () => {
	const settings = readFileSync(new URL('../../src/components/VmTab.vue', import.meta.url), 'utf8')
	assert.match(settings, /cpuCounts:\s*\[1, 2\]/)
	assert.match(settings, /memorySizes:\s*\[512, 1024, 2048, 4096\]/)
	assert.match(settings, /cpus:\s*1,\s*\n\s*memory:\s*512,/)
	assert.match(settings, /vm_cpu_count:\s*this\.form\.cpus/)
	assert.match(settings, /vm_memory_mib:\s*this\.form\.memory/)
})

test('a closed dock takes no room, the composer button opens it on every screen', () => {
	assert.match(dock, /\.vm-dock:not\(\.vm-dock--open\)\s*\{\s*display:\s*none;/)
	const composer = readFileSync(new URL('../../src/components/ChatComposer.vue', import.meta.url), 'utf8')
	assert.match(composer, /<NcButton\s+v-if="config\.settings\.vm_enabled"\s+class="composer__tool"/)
	assert.equal((composer.match(/vm\.toggleDock\(/g) ?? []).length, 1, 'exactly one button')
})

test('split view divides the height and shares its minimums with the drag handle', async () => {
	const { MIN_CHAT_HEIGHT, MIN_DOCK_HEIGHT } = await import('../../src/services/split.js')
	assert.match(app, /<SplitHandle v-if="vm\.view === 'split'" v-model="vm\.terminal_ratio"/)
	const chat = app.match(/--split > :deep\(\.setup-hint\)\s*\{([^}]*)\}/)?.[1] ?? ''
	const terminalHalf = app.match(/--split > :deep\(\.vm-dock\)\s*\{([^}]*)\}/)?.[1] ?? ''
	assert.match(chat, /flex:\s*var\(--llm-split\) 1 0;/)
	assert.match(terminalHalf, /flex:\s*calc\(1 - var\(--llm-split\)\) 1 0;/)
	assert.ok(chat.includes(`min(${MIN_CHAT_HEIGHT}px,`), 'chat minimum')
	assert.ok(terminalHalf.includes(`min(${MIN_DOCK_HEIGHT}px,`), 'terminal minimum')
})
