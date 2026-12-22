/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { n, t } from '@nextcloud/l10n'
import { createPinia } from 'pinia'
import { createApp } from 'vue'
import App from './App.vue'
import { setCopyLabel } from './services/markdown.js'

import './css/app.css'

setCopyLabel(t('llmchat', 'Copy'))

// Chrome lays the on-screen keyboard over the page by default, and the composer
// with it. The template belongs to Nextcloud, so its tag is extended here.
const viewport = document.querySelector('meta[name="viewport"]')
if (viewport && !viewport.content.includes('interactive-widget')) {
	viewport.content += ', interactive-widget=resizes-content'
}

const app = createApp(App)

app.use(createPinia())

app.config.globalProperties.t = t
app.config.globalProperties.n = n

app.mount('#llmchat')
