import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8')

/**
 * @param {string} source stylesheet or component source
 * @return {string} everything inside the small-screen media query
 */
function mobileBlock(source) {
	const start = source.indexOf('@media (width < 1024px) {')
	assert.notEqual(start, -1, 'small-screen media query exists')
	let depth = 0
	for (let i = source.indexOf('{', start); i < source.length; i++) {
		if (source[i] === '{') {
			depth++
		} else if (source[i] === '}' && --depth === 0) {
			return source.slice(start, i + 1)
		}
	}
	assert.fail('small-screen media query is closed')
}

test('focus mode hides the header and gives its height back to the content', () => {
	const css = mobileBlock(read('css/app.css'))
	assert.match(css, /body:has\(> #content\.app-llmchat\):not\(\.llmchat-show-header\) > #header\s*\{\s*display:\s*none;/)
	const content = css.match(/body:not\(\.llmchat-show-header\) > #content\.app-llmchat\s*\{([^}]*)\}/)?.[1]
	assert.ok(content, 'content override exists')
	for (const variable of ['--header-height', '--body-container-margin', '--body-container-radius', '--body-height']) {
		assert.ok(content.includes(`${variable}:`), `${variable} is overridden together with the others`)
	}
})

test('header height is never overridden where modals inherit it', () => {
	const files = [
		'App.vue',
		'css/app.css',
		...readdirSync(new URL('../../src/components/', import.meta.url)).map((name) => `components/${name}`),
	]
	for (const file of files) {
		for (const [, selector] of read(file).matchAll(/([^{};]*)\{[^{}]*--header-height\s*:/g)) {
			assert.match(selector, /#content\.app-llmchat\s*$/, `${file}: ${selector.trim()}`)
		}
	}
})

test('focus mode can be switched off and has a way back to nextcloud', () => {
	assert.match(read('App.vue'), /'config\.settings\.mobile_focus':\s*\{\s*immediate:\s*true/)
	assert.match(read('components/GeneralTab.vue'), /save\('mobile_focus', \$event\)/)
	const navigation = read('components/ChatNavigation.vue')
	assert.match(navigation, /v-if="isMobile && config\.settings\.mobile_focus"/)
	assert.match(navigation, /generateUrl\('\/apps\/files\/'\)/)
})

test('small screens replace status bar, closed dock and profile select', () => {
	const composer = read('components/ChatComposer.vue')
	assert.match(composer, /<div v-if="!isMobile" class="composer__status">/)
	assert.match(composer, /v-if="isMobile && config\.settings\.vm_enabled"/)
	assert.match(composer, /<NcActions\s+v-if="isMobile"\s+class="composer__profile-menu"/)
	assert.match(composer, /<NcSelect\s+v-else/)
	assert.match(mobileBlock(composer), /\.composer__textarea\s*\{[^}]*font-size:\s*16px;/)
	assert.match(read('components/ChatHeader.vue'), /<NcActionText v-if="isMobile[^>]*activeProfile\.model/)
})

test('open terminal is not squeezed into a bottom sheet on small screens', () => {
	const css = mobileBlock(read('components/VmDock.vue'))
	assert.doesNotMatch(css, /position:\s*fixed/)
	assert.doesNotMatch(css, /\.vm-dock__panel/)
	const hidden = css.match(/\{\s*([^{}]*)\{\s*display:\s*none;/)?.[1] ?? ''
	for (const selector of ['.vm-dock:not(.vm-dock--open)', '.vm-dock__context', '.vm-dock__meta', '.vm-dock__bar-toggle', '.vm-dock__prompt']) {
		assert.ok(hidden.includes(selector), `${selector} is hidden`)
	}
	assert.match(css, /\.vm-dock__bar\s*\{[^}]*padding-inline-start:/)
})

test('settings tabs scroll instead of shrinking', () => {
	const modal = read('components/ManagerModal.vue')
	assert.match(modal, /\.manager__tabs\s*\{[^}]*flex:\s*0 0 auto;[^}]*overflow-x:\s*auto;/)
	assert.match(modal, /\.manager__tabs > \*\s*\{\s*flex:\s*0 0 auto;/)
})

test('one breakpoint for css and useIsMobile', () => {
	for (const name of readdirSync(new URL('../../src/components/', import.meta.url))) {
		assert.doesNotMatch(read(`components/${name}`), /@media \(max-width:\s*700px\)/, name)
	}
})
