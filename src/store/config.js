/**
 * Connections, profiles and user settings.
 *
 * Seeded from the initial state (spec §9) so the profile switcher does not
 * flicker on load; mutations go through the API and update in place.
 */

import { loadState } from '@nextcloud/initial-state'
import { defineStore } from 'pinia'
import { markRaw } from 'vue'
import { api } from '../services/api.js'
import * as mcp from '../services/mcp.js'

/**
 * Bounds of the agent loop's tool budget, mirrored from SettingsService so the
 * slider and the loop cannot disagree.
 */
export const MIN_TOOL_ROUNDS = 3
export const MAX_TOOL_ROUNDS = 7

/**
 * @param {number|string|null|undefined} value raw round count, from the
 *   settings or from a profile
 * @return {number} value inside [MIN_TOOL_ROUNDS, MAX_TOOL_ROUNDS]
 */
function clampRounds(value) {
	const rounds = Number(value ?? MIN_TOOL_ROUNDS)
	if (!Number.isFinite(rounds)) {
		return MIN_TOOL_ROUNDS
	}

	return Math.max(MIN_TOOL_ROUNDS, Math.min(MAX_TOOL_ROUNDS, Math.round(rounds)))
}

function safeState(key, fallback) {
	try {
		return loadState('llmchat', key, fallback)
	} catch {
		return fallback
	}
}

export const VM_SETTING_DEFAULTS = Object.freeze({
	vm_enabled: false,
	vm_memory_mib: 512,
	vm_cpu_count: 1,
	vm_idle_minutes: 10,
	vm_network: 'off',
	vm_wisp_url: '',
})

const DEFAULT_SETTINGS = {
	archive_folder: '/LLM Chats',
	archive_target: 'files',
	compact_mode: false,
	mobile_focus: true,
	markdown_rendering: true,
	show_reasoning: true,
	enter_sends: false,
	default_profile_id: null,
	searxng_url: '',
	max_tool_rounds: MIN_TOOL_ROUNDS,
	skills_enabled: false,
	...VM_SETTING_DEFAULTS,
}

function validVmNetwork(settings) {
	if (settings.vm_network === 'off') {
		return true
	}
	try {
		const wisp = new URL(settings.vm_wisp_url)
		return wisp.protocol === 'wss:' && !wisp.username && !wisp.password && !wisp.hash
	} catch {
		return false
	}
}

export function vmWispOrigin(settings) {
	const network = settings.vm_network === 'allowlist' ? 'wisp' : settings.vm_network
	if (settings.vm_enabled !== true || network !== 'wisp' || !settings.vm_wisp_url) {
		return ''
	}
	try {
		return new URL(settings.vm_wisp_url).origin
	} catch {
		return ''
	}
}

/** Merge per-key defaults and fail closed on corrupt VM settings. */
export function normalizeSettings(raw = {}) {
	const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
	const settings = { ...DEFAULT_SETTINGS, ...source }
	// The retired destination-rule setting is never exposed or used again.
	delete settings.vm_network_allowlist
	settings.vm_enabled = source.vm_enabled === true
	settings.vm_memory_mib = [512, 1024, 2048, 4096].includes(source.vm_memory_mib)
		? source.vm_memory_mib
		: VM_SETTING_DEFAULTS.vm_memory_mib
	settings.vm_cpu_count = [1, 2].includes(source.vm_cpu_count)
		? source.vm_cpu_count
		: VM_SETTING_DEFAULTS.vm_cpu_count
	settings.vm_idle_minutes = Number.isInteger(source.vm_idle_minutes)
		&& source.vm_idle_minutes >= 0 && source.vm_idle_minutes <= 1440
		? source.vm_idle_minutes
		: VM_SETTING_DEFAULTS.vm_idle_minutes
	const requestedNetwork = source.vm_network === 'allowlist' ? 'wisp' : source.vm_network
	settings.vm_network = ['off', 'wisp'].includes(requestedNetwork)
		? requestedNetwork
		: VM_SETTING_DEFAULTS.vm_network
	settings.vm_wisp_url = typeof source.vm_wisp_url === 'string' ? source.vm_wisp_url : ''
	if (!validVmNetwork(settings)) {
		settings.vm_network = 'off'
	}
	return settings
}

/**
 * Issue #19: where the settings footer sends people. Not read from info.xml's
 * `<website>` — that is server-side data and would need a round trip to reach
 * the browser, for a string that changes when the repository moves and not a
 * minute sooner.
 */
export const APP_REPO_URL = 'https://github.com/markuman/llmchat'

export const useConfigStore = defineStore('config', {
	state: () => ({
		/**
		 * Installed app version, straight from the app manager (issue #19).
		 * Empty when the initial state is missing, which is what the footer
		 * checks before claiming a version it does not know.
		 */
		version: safeState('version', ''),
		connections: safeState('connections', []),
		profiles: safeState('profiles', []),
		settings: normalizeSettings(safeState('settings', {})),
		/** Read-only generated asset manifest; never mutable user settings. */
		vmManifest: safeState('vm_manifest', null),
		/** Origin allowed by the CSP of the currently loaded page. */
		vmCspOrigin: vmWispOrigin(normalizeSettings(safeState('settings', {}))),
		/** VM-only reload/restart hints; these must not block ordinary chats. */
		vmReloadRequired: false,
		vmRestartRequired: false,
		/**
		 * Skill metadata (issue #17): `{id, name, description, domains, path}`
		 * each, never a body. Seeded from the initial state because the
		 * descriptions go into the very first system prompt — a fetch here
		 * would mean the first message of a session silently has no skills.
		 */
		skills: safeState('skills', []),
		/**
		 * External MCP servers (issue #11). Server-mode tokens stay on the
		 * server; only direct client+bearer connections include their token.
		 */
		mcpServers: safeState('mcp_servers', []),
		/**
		 * Memory profiles (3.0.0): name, path and recap/compact knobs. The
		 * file contents are never in here — see store/memory.js.
		 */
		memoryProfiles: safeState('memory_profiles', []),
		/**
		 * Urls known to the CSP of the *currently loaded page* — connections,
		 * direct MCP clients, the SearXNG instance and skill hosts. Anything
		 * added later needs a reload before the browser can reach it (spec §7.1).
		 */
		cspBaseUrls: [
			...safeState('connections', []).map((c) => c.base_url),
			...safeState('mcp_servers', [])
				.filter((server) => server.connection_mode === 'client')
				.map((server) => server.url),
			safeState('settings', {}).searxng_url,
			...safeState('skills', []).flatMap((s) => (s.domains ?? []).map((d) => `https://${d}`)),
		].filter(Boolean),
		reloadRequired: false,
		/** issue #11, see watchMcpSignIn() */
		mcpSignInChannel: null,
		mcpSignInListener: null,
	}),

	getters: {
		hasConnections: (state) => state.connections.length > 0,
		hasProfiles: (state) => state.profiles.length > 0,
		/** Requested profile rights; browser support/ownership are checked by the VM store. */
		vmRequested: (state) => (profile) => Boolean(state.settings.vm_enabled
			&& profile?.enabled_tools?.includes('linux_vm')),
		vmBridgeRequested: (state) => (profile) => Boolean(state.settings.vm_enabled
			&& profile?.enabled_tools?.includes('linux_vm')
			&& profile?.enabled_tools?.includes('nc_vm_bridge')),

		/**
		 * Tool rounds the agent loop may spend. Clamped here rather than at
		 * the call site: a stored value from an older version, or from a
		 * hand-edited config, must not unbound the loop.
		 */
		toolRounds: (state) => clampRounds(state.settings.max_tool_rounds),

		/**
		 * The budget a given profile runs with: its own `tool_rounds` if set,
		 * otherwise the general setting. A profile that chains a search into
		 * a fetch needs more rounds than a plain chat profile, and paying for
		 * that globally is the wrong trade.
		 */
		toolRoundsFor() {
			return (profile) => {
				const own = profile?.tool_rounds
				if (own === null || own === undefined || own === '') {
					return this.toolRounds
				}

				return clampRounds(own)
			}
		},

		sortedProfiles: (state) => [...state.profiles].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),

		connectionById: (state) => (id) => state.connections.find((c) => c.id === id) ?? null,

		profileById: (state) => (id) => state.profiles.find((p) => p.id === id) ?? null,

		defaultProfile(state) {
			const configured = state.settings.default_profile_id
			if (configured) {
				const match = state.profiles.find((p) => p.id === configured)
				if (match) {
					return match
				}
			}

			return state.profiles.find((p) => p.is_default) ?? this.sortedProfiles[0] ?? null
		},

		/** Profiles whose connection still exists — anything else cannot be used. */
		usableProfiles(state) {
			return this.sortedProfiles.filter((p) => state.connections.some((c) => c.id === p.connection_id))
		},

		/**
		 * Skills the `skills` tool can actually offer (issue #17).
		 *
		 * A skill with no description is dropped rather than listed: the
		 * description *is* the thing the model chooses on, and a bare name in
		 * the catalogue costs tokens to say nothing.
		 */
		usableSkills: (state) => (
			state.settings.skills_enabled
				? state.skills.filter((skill) => skill.description)
				: []
		),

		hasSkills() {
			return this.usableSkills.length > 0
		},

		/**
		 * The catalogue as it goes into the system prompt. One line per skill:
		 * enough for the model to pick one, small enough to send every time.
		 */
		skillCatalogue() {
			if (!this.hasSkills) {
				return ''
			}

			const lines = this.usableSkills
				.map((skill) => `- ${skill.id}: ${skill.name} — ${skill.description}`)
				.join('\n')

			return 'Available skills — procedures the user has written down for specific '
				+ 'tasks. When one matches what is being asked, call `skill_read` with its '
				+ 'id and follow it, instead of searching the web or improvising. Reading a '
				+ 'skill is cheap; ignoring one that applies produces a worse answer.\n\n'
				+ lines
		},

		/** Issue #11: the servers a profile with the `mcp` tool draws from. */
		enabledMcpServers: (state) => state.mcpServers.filter((server) => server.enabled),

		hasMcpServers() {
			return this.enabledMcpServers.length > 0
		},

		mcpServerById: (state) => (id) => state.mcpServers.find((s) => s.id === id) ?? null,

		memoryProfileById: (state) => (id) => state.memoryProfiles.find((m) => m.id === id) ?? null,

		/**
		 * The memory profile a chat profile reads, or null for incognito —
		 * including when it points at one that no longer exists.
		 */
		memoryProfileFor() {
			return (profile) => (profile?.memory_profile_id ? this.memoryProfileById(profile.memory_profile_id) : null)
		},

		/**
		 * Hosts the loaded page may reach for skills. The tool checks against
		 * this rather than trusting the skill body, so a fetch that the CSP
		 * would block fails with an explanation instead of a bare TypeError.
		 *
		 * Taken from every skill, not only the usable ones: a skill with no
		 * description is never offered but its host is in the page's CSP all
		 * the same, and this list has to describe what the page can reach.
		 * Empty when skills are off, so the tool cannot outlive the switch.
		 */
		skillDomains: (state) => (
			state.settings.skills_enabled
				? [...new Set(state.skills.flatMap((skill) => skill.domains ?? []))]
				: []
		),
	},

	actions: {
		async reloadConnections() {
			this.connections = await api.listConnections()
		},

		async reloadProfiles() {
			this.profiles = await api.listProfiles()
		},

		markCspStale(baseUrl) {
			if (baseUrl && !this.cspBaseUrls.includes(baseUrl)) {
				this.reloadRequired = true
			}
		},

		async createConnection(payload) {
			await api.createConnection(payload)
			await this.reloadConnections()
			this.markCspStale(payload.base_url)
		},

		async updateConnection(id, payload) {
			const before = this.connectionById(id)
			await api.updateConnection(id, payload)
			await this.reloadConnections()

			// only a changed base_url invalidates the CSP; renaming does not
			if (payload.base_url && payload.base_url !== before?.base_url) {
				this.markCspStale(payload.base_url)
			}
		},

		async deleteConnection(id) {
			await api.deleteConnection(id)
			await this.reloadConnections()
		},

		async createProfile(payload) {
			const profile = await api.createProfile(payload)
			await this.reloadProfiles()

			return profile
		},

		async updateProfile(id, payload) {
			const profile = await api.updateProfile(id, payload)
			await this.reloadProfiles()

			return profile
		},

		async deleteProfile(id) {
			await api.deleteProfile(id)
			await this.reloadProfiles()
		},

		async duplicateProfile(id) {
			const copy = await api.duplicateProfile(id)
			await this.reloadProfiles()

			return copy
		},

		async reorderProfiles(ids) {
			this.profiles = await api.reorderProfiles(ids)
		},

		async importProfiles(profiles, connectionId) {
			const created = await api.importProfiles(profiles, connectionId)
			await this.reloadProfiles()

			return created
		},

		async saveSettings(patch) {
			this.settings = normalizeSettings(await api.updateSettings(patch))

			// the browser queries SearXNG directly, so a new instance url is
			// not in the running page's CSP yet — same rule as connections
			this.markCspStale(this.settings.searxng_url)
			// Compare with the loaded page, not with the previous form value:
			// returning to the already allowed origin needs no reload.
			this.vmReloadRequired = vmWispOrigin(this.settings) !== this.vmCspOrigin

			const { vmService } = await import('../services/vm.js')
			const { useVmStore } = await import('./vm.js')
			useVmStore().patch({ reload_required: this.vmReloadRequired })
			await vmService.configure({ settings: this.settings })
			this.vmRestartRequired = vmService.getState().restart_required
		},

		async reloadMemoryProfiles() {
			this.memoryProfiles = await api.listMemoryProfiles()
		},

		async createMemoryProfile(payload) {
			const created = await api.createMemoryProfile(payload)
			await this.reloadMemoryProfiles()

			return created
		},

		async updateMemoryProfile(id, payload) {
			const updated = await api.updateMemoryProfile(id, payload)
			await this.reloadMemoryProfiles()

			return updated
		},

		async deleteMemoryProfile(id) {
			await api.deleteMemoryProfile(id)
			await this.reloadMemoryProfiles()
		},

		async reloadMcpServers() {
			this.mcpServers = await api.listMcpServers()
			// another tab may have added a direct server since this page loaded
			this.mcpServers
				.filter((server) => server.connection_mode === 'client')
				.forEach((server) => this.markCspStale(server.url))
		},

		async createMcpServer(payload) {
			const server = await api.createMcpServer(payload)
			if (server.connection_mode === 'client') {
				this.markCspStale(server.url)
			}
			await this.reloadMcpServers()

			return server
		},

		async updateMcpServer(id, payload) {
			const server = await api.updateMcpServer(id, payload)
			if (server.connection_mode === 'client') {
				this.markCspStale(server.url)
			}
			// the tool list and the session may both be stale now
			mcp.invalidate(id)
			await this.reloadMcpServers()

			return server
		},

		async deleteMcpServer(id) {
			await api.deleteMcpServer(id)
			mcp.invalidate(id)
			await this.reloadMcpServers()
		},

		/**
		 * @param {number} id server
		 * @return {Promise<string>} the url for the sign-in popup
		 */
		async connectMcpServer(id) {
			const { auth_url: authUrl } = await api.connectMcpServer(id)

			return authUrl
		},

		async disconnectMcpServer(id) {
			await api.disconnectMcpServer(id)
			mcp.invalidate(id)
			await this.reloadMcpServers()
		},

		/**
		 * Listens for the OAuth popup (issue #11). In the store rather than
		 * the settings tab, so a sign-in finished after the modal was closed
		 * still lands: the next chat turn reads the server list from here.
		 *
		 * @param {((result: object) => void)|null} [onResult] called with the popup's report
		 */
		watchMcpSignIn(onResult = null) {
			this.mcpSignInListener = onResult
			if (this.mcpSignInChannel || typeof BroadcastChannel === 'undefined') {
				return
			}

			const channel = new BroadcastChannel(mcp.MCP_OAUTH_CHANNEL)
			channel.onmessage = async ({ data }) => {
				if (data?.type !== mcp.MCP_OAUTH_CHANNEL) {
					return
				}
				if (data.server_id) {
					mcp.invalidate(data.server_id)
				}
				try {
					await this.reloadMcpServers()
				} catch {
					// the next page load has it
				}
				this.mcpSignInListener?.(data)
			}
			this.mcpSignInChannel = markRaw(channel)
		},

		async reloadSkills() {
			this.skills = await api.listSkills()
			// a skill file added or edited since the page loaded can name a
			// host the running page's CSP has never heard of
			this.skills
				.flatMap((skill) => skill.domains ?? [])
				.forEach((domain) => this.markCspStale(`https://${domain}`))
		},

		/**
		 * Switches skills on or off (issue #17).
		 *
		 * Turning them on creates the folder and the example skill; turning
		 * them off deletes nothing. The files are the user's, and a toggle is
		 * not consent to remove something they may have spent an evening
		 * writing.
		 *
		 * @param {boolean} enabled new state
		 * @return {Promise<object|null>} provisioning result when switched on
		 */
		async setSkillsEnabled(enabled) {
			await this.saveSettings({ skills_enabled: enabled })

			if (!enabled) {
				this.skills = []

				return null
			}

			try {
				const result = await api.provisionSkills()
				await this.reloadSkills()

				return result
			} catch (error) {
				// The setting saved but the folder did not get created — no
				// quota, a file in the way, a full disk. Leaving the switch on
				// would show "enabled" next to an empty list and no reason
				// why, so it goes back off and the caller reports the actual
				// error. The user can fix the cause and try again, instead of
				// wondering which of the two halves failed.
				await this.saveSettings({ skills_enabled: false })
				this.skills = []

				throw error
			}
		},
	},
})
