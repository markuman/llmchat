<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Standalone VM page/CSP/manifest checks. Run with:
 * php tests/VmPageControllerTest.php
 */

namespace OCP\AppFramework {
	class Controller {
		public function __construct(...$args) {
		}
	}
}

namespace OCP\AppFramework\Http\Attribute {
	#[\Attribute]
	class NoAdminRequired {
	}
	#[\Attribute]
	class NoCSRFRequired {
	}
}

namespace OCP\AppFramework\Http {
	class ContentSecurityPolicy {
		public bool $wasmAllowed = false;
		/** @var list<string> */
		public array $workerDomains = [];
		/** @var list<string> */
		public array $connectDomains = [];

		public function allowEvalWasm(): void {
			$this->wasmAllowed = true;
		}
		public function addAllowedWorkerSrcDomain(string $domain): void {
			$this->workerDomains[] = $domain;
		}
		public function addAllowedConnectDomain(string $domain): void {
			$this->connectDomains[] = $domain;
		}
	}

	class FeaturePolicy {
		/** @var list<string> */
		public array $geoLocationDomains = [];

		public function addAllowedGeoLocationDomain(string $domain): self {
			$this->geoLocationDomains[] = $domain;
			return $this;
		}
	}

	class TemplateResponse {
		private ?ContentSecurityPolicy $csp = null;
		private ?FeaturePolicy $featurePolicy = null;
		public array $headers = [];
		public function __construct(...$args) {
		}
		public function addHeader(string $name, string $value): void {
			$this->headers[$name] = $value;
		}
		public function setContentSecurityPolicy(ContentSecurityPolicy $csp): void {
			$this->csp = $csp;
		}
		public function getContentSecurityPolicy(): ?ContentSecurityPolicy {
			return $this->csp;
		}
		public function setFeaturePolicy(FeaturePolicy $featurePolicy): void {
			$this->featurePolicy = $featurePolicy;
		}
		public function getFeaturePolicy(): ?FeaturePolicy {
			return $this->featurePolicy;
		}
	}
}

namespace OCP\AppFramework\Services {
	interface IInitialState {
		public function provideInitialState(string $key, mixed $value): void;
	}
}

namespace OCP\App {
	interface IAppManager {
		public function getAppVersion(string $appId): string;
	}
}

namespace OCP {
	interface IRequest {
	}
	class Util {
		public static function addScript(...$args): void {
		}
		public static function addStyle(...$args): void {
		}
	}
}

namespace OCA\LlmChat\AppInfo {
	class Application {
		public const APP_ID = 'llmchat';
	}
}

namespace OCA\LlmChat\Service {
	class SettingsService {
		public function __construct(
			private array $settings,
		) {
		}
		public function get(string $userId): array {
			return $this->settings;
		}
	}
	class ConnectionService {
		public array $connections = [];
		public function findAll(string $userId): array {
			return $this->connections;
		}
		public function toInitialState($connection): array {
			return ['base_url' => $connection->getBaseUrl()];
		}
	}
	class ProfileService {
		public function findAll(string $userId): array {
			return [];
		}
	}
	class SkillService {
		public function __construct(
			private array $skills = [],
		) {
		}
		public function index(string $userId): array {
			return $this->skills;
		}
	}
	class McpService {
		public array $servers = [];
		public function findAll(string $userId): array {
			return $this->servers;
		}
		public function serializeForBrowser($server): array {
			return $server->jsonSerialize();
		}
	}
	class MemoryProfileService {
		public function findAll(string $userId): array {
			return [];
		}
	}
}

namespace OCA\LlmChat\Controller {
	function is_file(string $path): bool {
		return \VmPageManifestFixture::$exists;
	}
	function file_get_contents(string $path): string|false {
		return \VmPageManifestFixture::$raw;
	}
}

namespace {
	use OCA\LlmChat\Controller\PageController;
	use OCA\LlmChat\Service\ConnectionService;
	use OCA\LlmChat\Service\McpService;
	use OCA\LlmChat\Service\MemoryProfileService;
	use OCA\LlmChat\Service\ProfileService;
	use OCA\LlmChat\Service\SettingsService;
	use OCA\LlmChat\Service\SkillService;
	use OCP\App\IAppManager;
	use OCP\AppFramework\Services\IInitialState;
	use OCP\IRequest;

	require __DIR__ . '/../lib/Exception/BadRequestException.php';
	require __DIR__ . '/../lib/Service/UrlHelper.php';
	require __DIR__ . '/../lib/Controller/PageController.php';

	final class VmPageManifestFixture {
		public static bool $exists = false;
		public static string|false $raw = false;
	}

	final class VmPageInitialState implements IInitialState {
		/** @var array<string, mixed> */
		public array $values = [];
		public function provideInitialState(string $key, mixed $value): void {
			$this->values[$key] = $value;
		}
	}

	final class VmPageAppManager implements IAppManager {
		public function getAppVersion(string $appId): string {
			return '4.0.0';
		}
	}

	final class VmPageRequest implements IRequest {
	}

	final class VmPageConnection {
		public function __construct(
			private string $baseUrl,
		) {
		}
		public function getBaseUrl(): string {
			return $this->baseUrl;
		}
	}

	final class VmPageMcpServer {
		public function __construct(
			private string $url,
			private string $connectionMode = 'server',
		) {
		}
		public function getUrl(): string {
			return $this->url;
		}
		public function getConnectionMode(): string {
			return $this->connectionMode;
		}
		public function jsonSerialize(): array {
			return ['url' => $this->url, 'connection_mode' => $this->connectionMode];
		}
	}

	/** @return array{PageController, VmPageInitialState} */
	function vmPageFixture(array $settings = [], array $connections = [], array $skills = [], array $mcpServers = []): array {
		VmPageManifestFixture::$exists = false;
		VmPageManifestFixture::$raw = false;
		$settings = array_merge([
			'searxng_url' => '',
			'vm_network' => 'off',
			'vm_wisp_url' => '',
		], $settings);
		$initialState = new VmPageInitialState();
		$connectionService = new ConnectionService();
		$connectionService->connections = $connections;
		$mcpService = new McpService();
		$mcpService->servers = $mcpServers;
		$controller = new PageController(
			new VmPageRequest(),
			$initialState,
			new VmPageAppManager(),
			$connectionService,
			new ProfileService(),
			new SettingsService($settings),
			new SkillService($skills),
			$mcpService,
			new MemoryProfileService(),
			'u'
		);
		return [$controller, $initialState];
	}

	function checkVmPage(bool $condition, string $message): void {
		if (!$condition) {
			throw new RuntimeException($message);
		}
	}

	$failures = 0;
	$tests = 0;
	function runVmPageTest(string $name, callable $test): void {
		global $failures, $tests;
		$tests++;
		try {
			$test();
			echo "ok $tests - $name\n";
		} catch (Throwable $e) {
			$failures++;
			echo "not ok $tests - $name: " . $e->getMessage() . "\n";
		}
	}

	runVmPageTest('WASM and same-origin worker CSP are unconditional; offline WISP is absent', static function (): void {
		[$controller, $initialState] = vmPageFixture([
			'vm_wisp_url' => 'wss://configured-but-off.example/wisp',
		]);
		$response = $controller->index();
		$csp = $response->getContentSecurityPolicy();
		checkVmPage($csp !== null && $csp->wasmAllowed, 'WASM CSP missing');
		checkVmPage($csp?->workerDomains === ["'self'", 'blob:'], 'same-origin worker CSP missing');
		checkVmPage($csp?->connectDomains === [], 'offline page gained a connect source');
		checkVmPage($initialState->values['vm_manifest'] === [], 'missing manifest fallback is not empty');
		checkVmPage($response->headers['Cross-Origin-Opener-Policy'] === 'same-origin', 'COOP missing for optional SMP');
		checkVmPage($response->headers['Cross-Origin-Embedder-Policy'] === 'credentialless', 'COEP missing for optional SMP');
	});

	runVmPageTest('the browser may ask for the position, but only for this origin', static function (): void {
		[$controller] = vmPageFixture();
		$policy = $controller->index()->getFeaturePolicy();
		checkVmPage($policy?->geoLocationDomains === ["'self'"], 'geolocation is not limited to this origin');
	});

	runVmPageTest('only the active WISP origin joins legacy connect sources', static function (): void {
		[$controller] = vmPageFixture(
			[
				'searxng_url' => 'https://search.example/',
				'vm_enabled' => true,
				'vm_network' => 'wisp',
				'vm_wisp_url' => 'wss://wisp.example:8443/path?ignored=1',
			],
			[new VmPageConnection('http://127.0.0.1:11434/v1')],
			[['domains' => ['skill.example', 'skill.example']]]
		);
		$csp = $controller->index()->getContentSecurityPolicy();
		$expected = [
			'http://127.0.0.1:11434',
			'https://search.example',
			'wss://wisp.example:8443',
			'https://skill.example',
		];
		checkVmPage($csp?->connectDomains === $expected, 'connect-src mismatch: ' . json_encode($csp?->connectDomains));
		checkVmPage(!in_array('https://guest.example', $csp?->connectDomains ?? [], true), 'guest target leaked into CSP');
		checkVmPage($csp?->wasmAllowed === true, 'WASM CSP regressed with external sources');
		checkVmPage($csp?->workerDomains === ["'self'", 'blob:'], 'worker CSP regressed with external sources');
	});

	runVmPageTest('master-off keeps a configured WISP origin out of connect-src', static function (): void {
		[$controller] = vmPageFixture([
			'vm_enabled' => false,
			'vm_network' => 'wisp',
			'vm_wisp_url' => 'wss://wisp.example/wisp',
		]);
		$csp = $controller->index()->getContentSecurityPolicy();
		checkVmPage($csp?->connectDomains === [], 'master-off page gained a WISP connect source');
		checkVmPage($csp?->wasmAllowed === true, 'master-off removed WASM CSP');
	});

	runVmPageTest('only direct MCP client origins join connect-src and duplicates collapse', static function (): void {
		[$controller, $initialState] = vmPageFixture([], [], [], [
			new VmPageMcpServer('http://127.0.0.1:39280/mcp', 'client'),
			new VmPageMcpServer('http://127.0.0.1:39280/other', 'client'),
			new VmPageMcpServer('https://mcp.example:8443/rpc', 'client'),
			new VmPageMcpServer('https://proxy.example/rpc'),
			new VmPageMcpServer('https://legacy.example/rpc', ''),
		]);
		$csp = $controller->index()->getContentSecurityPolicy();
		$expected = ['http://127.0.0.1:39280', 'https://mcp.example:8443'];
		checkVmPage($csp?->connectDomains === $expected, 'MCP connect-src mismatch: ' . json_encode($csp?->connectDomains));
		checkVmPage(count($initialState->values['mcp_servers']) === 5, 'MCP initial state lost servers');
	});

	runVmPageTest('valid manifest is provided separately from mutable settings', static function (): void {
		[$controller, $initialState] = vmPageFixture();
		VmPageManifestFixture::$exists = true;
		VmPageManifestFixture::$raw = '{"kernel":"kernel.wasm","vm_image_version":"1","nested":{"ok":true}}';
		$controller->index();
		$expected = ['kernel' => 'kernel.wasm', 'vm_image_version' => '1', 'nested' => ['ok' => true]];
		checkVmPage($initialState->values['vm_manifest'] === $expected, 'manifest initial state mismatch');
		checkVmPage(!array_key_exists('vm_image_version', $initialState->values['settings']), 'manifest leaked into settings');
	});

	runVmPageTest('missing, unreadable, corrupt and non-object manifests use empty fallback', static function (): void {
		foreach ([
			[false, false],
			[true, false],
			[true, '{'],
			[true, 'null'],
			[true, '"scalar"'],
			[true, '[1,2,3]'],
		] as [$exists, $raw]) {
			[$controller, $initialState] = vmPageFixture();
			VmPageManifestFixture::$exists = $exists;
			VmPageManifestFixture::$raw = $raw;
			$response = $controller->index();
			checkVmPage($initialState->values['vm_manifest'] === [], 'unsafe manifest fallback');
			checkVmPage($response->getContentSecurityPolicy()?->wasmAllowed === true, 'bad manifest removed WASM CSP');
		}
	});

	echo "summary: $tests tests, $failures failures\n";
	exit($failures === 0 ? 0 : 1);
}
