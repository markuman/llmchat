<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

namespace OCA\LlmChat\Controller;

use OCA\LlmChat\AppInfo\Application;
use OCA\LlmChat\Service\ConnectionService;
use OCA\LlmChat\Service\McpService;
use OCA\LlmChat\Service\MemoryProfileService;
use OCA\LlmChat\Service\ProfileService;
use OCA\LlmChat\Service\SettingsService;
use OCA\LlmChat\Service\SkillService;
use OCA\LlmChat\Service\UrlHelper;
use OCP\App\IAppManager;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\FeaturePolicy;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\AppFramework\Services\IInitialState;
use OCP\IRequest;
use OCP\Util;

class PageController extends Controller {
	public function __construct(
		IRequest $request,
		private IInitialState $initialState,
		private IAppManager $appManager,
		private ConnectionService $connections,
		private ProfileService $profiles,
		private SettingsService $settings,
		private SkillService $skills,
		private McpService $mcp,
		private MemoryProfileService $memoryProfiles,
		private ?string $userId,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function index(): TemplateResponse {
		$userId = (string)$this->userId;

		$connections = $this->connections->findAll($userId);

		// Connections and profiles go into the initial state instead of being
		// fetched — otherwise the profile switcher flickers on load (spec §9).
		$this->initialState->provideInitialState(
			'connections',
			array_map(fn ($c) => $this->connections->toInitialState($c), $connections)
		);
		$this->initialState->provideInitialState(
			'profiles',
			array_map(static fn ($p) => $p->jsonSerialize(), $this->profiles->findAll($userId))
		);
		$settings = $this->settings->get($userId);
		$this->initialState->provideInitialState('settings', $settings);

		// Generated image metadata is read-only and separate from mutable user
		// settings. A missing or corrupt optional manifest disables VM loading,
		// rather than preventing the whole chat page from rendering.
		$vmManifest = [];
		$manifestPath = dirname(__DIR__, 2) . '/assets/vm/manifest.json';
		if (is_file($manifestPath)) {
			$rawManifest = @file_get_contents($manifestPath);
			if (is_string($rawManifest)) {
				$decodedManifest = json_decode($rawManifest, true);
				if (is_array($decodedManifest) && !array_is_list($decodedManifest)) {
					$vmManifest = $decodedManifest;
				}
			}
		}
		$this->initialState->provideInitialState('vm_manifest', $vmManifest);

		// Issue #17: metadata only, never the bodies. This is what goes into
		// every system prompt, so it has to be here rather than fetched — and
		// it has to stay small.
		$skills = $this->skills->index($userId);
		$this->initialState->provideInitialState('skills', $skills);

		// Server-mode tokens stay on the server. Only a direct client+bearer
		// connection gets its own token back for requests from this browser.
		$mcpServers = $this->mcp->findAll($userId);
		$this->initialState->provideInitialState(
			'mcp_servers',
			array_map(fn ($s) => $this->mcp->serializeForBrowser($s), $mcpServers)
		);

		// 3.0.0: name, path and the recap/compact settings — the user's own,
		// path included, since the browser is what reads the file. The
		// content is not in here: it is read over WebDAV when a chat needs it.
		$this->initialState->provideInitialState(
			'memory_profiles',
			array_map(static fn ($m) => $m->jsonSerialize(), $this->memoryProfiles->findAll($userId))
		);

		// Issue #19: the installed version, read from the app manager rather
		// than hardcoded — a constant next to info.xml is a second place to
		// forget on release day, and it would report the version the bundle
		// was built from instead of the one actually installed.
		$this->initialState->provideInitialState(
			'version',
			$this->appManager->getAppVersion(Application::APP_ID)
		);

		Util::addScript(Application::APP_ID, Application::APP_ID . '-main');
		Util::addStyle(Application::APP_ID, Application::APP_ID . '-style');

		// Taken from the same listing that went into the initial state, rather
		// than asked for separately: the policy and what the browser believes
		// it may reach then cannot disagree.
		$skillDomains = [];
		foreach ($skills as $skill) {
			foreach ($skill['domains'] as $domain) {
				$skillDomains[$domain] = true;
			}
		}

		$response = new TemplateResponse(Application::APP_ID, 'main');
		// Optional SMP workers need shared WebAssembly memory. Credentialless
		// isolation keeps cross-origin images usable without sending their credentials.
		$response->addHeader('Cross-Origin-Opener-Policy', 'same-origin');
		$response->addHeader('Cross-Origin-Embedder-Policy', 'credentialless');
		$response->setContentSecurityPolicy(
			$this->buildCsp(
				$connections,
				$mcpServers,
				(string)$settings['searxng_url'],
				array_keys($skillDomains),
				($settings['vm_enabled'] ?? false) && ($settings['vm_network'] ?? 'off') === 'wisp'
					? (string)($settings['vm_wisp_url'] ?? '')
					: ''
			)
		);

		// Nextcloud switches geolocation off for every page, and then the
		// browser refuses without asking anybody. This only lets the question
		// through: the user still has to allow it, and to enable the tool.
		$featurePolicy = new FeaturePolicy();
		$featurePolicy->addAllowedGeoLocationDomain("'self'");
		$response->setFeaturePolicy($featurePolicy);

		return $response;
	}

	/**
	 * Spec §7.1: Nextcloud's default CSP blocks every external fetch, so each
	 * user's base urls have to be whitelisted for connect-src — host *and*
	 * port, since `127.0.0.1` and `127.0.0.1:11434` are distinct sources.
	 *
	 * The SearXNG instance is in here for the same reason: the browser queries
	 * it directly, so the server never sees the search terms. Direct MCP client
	 * URLs are included too; proxy-mode MCP URLs are not browser destinations.
	 *
	 * So are the hosts a skill declares (issue #17), on the same principle and
	 * with one extra restriction: https only. A connection may be plain http
	 * because it is usually `localhost`, where TLS buys nothing; a skill talks
	 * to a public API over the internet, and there is no reason to let a line
	 * in a Markdown file open an http source in the page's policy.
	 *
	 * Note the consequence: this happens at page load. A connection created
	 * later in the modal is not in the running page's CSP, which is why the
	 * frontend reloads after a base_url change.
	 *
	 * @param \OCA\LlmChat\Db\Connection[] $connections
	 * @param \OCA\LlmChat\Db\McpServer[] $mcpServers
	 * @param list<string> $skillDomains bare hostnames declared by the skills
	 */
	private function buildCsp(
		array $connections,
		array $mcpServers,
		string $searxngUrl,
		array $skillDomains = [],
		string $vmWispUrl = '',
	): ContentSecurityPolicy {
		$csp = new ContentSecurityPolicy();
		$csp->allowEvalWasm();
		$csp->addAllowedWorkerSrcDomain("'self'");
		// unkernel starts secondary SMP CPUs from inline blob workers.
		$csp->addAllowedWorkerSrcDomain('blob:');

		$urls = array_map(static fn ($c) => $c->getBaseUrl(), $connections);
		foreach ($mcpServers as $server) {
			if ($server->getConnectionMode() === 'client') {
				$urls[] = $server->getUrl();
			}
		}
		if ($searxngUrl !== '') {
			$urls[] = $searxngUrl;
		}
		if ($vmWispUrl !== '') {
			$urls[] = $vmWispUrl;
		}
		foreach ($skillDomains as $domain) {
			$urls[] = 'https://' . $domain;
		}

		$seen = [];
		foreach ($urls as $url) {
			$source = UrlHelper::cspSource($url);
			if ($source === null || isset($seen[$source])) {
				continue;
			}
			$seen[$source] = true;
			$csp->addAllowedConnectDomain($source);
		}

		return $csp;
	}
}
