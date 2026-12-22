<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Standalone VM settings-controller checks. Run with:
 * php tests/VmSettingsControllerTest.php
 */

namespace OCP\Config {
	interface IUserConfig {
		public function getValueString(string $userId, string $appName, string $key, string $default = ''): string;
		public function setValueString(string $userId, string $appName, string $key, string $value): void;
		public function deleteUserConfig(string $userId, string $appName, string $key): void;
	}
}

namespace OCP\AppFramework {
	class Controller {
		public function __construct(...$args) {
		}
	}

	class Http {
		public const STATUS_BAD_REQUEST = 400;
		public const STATUS_NOT_FOUND = 404;
		public const STATUS_CONFLICT = 409;
		public const STATUS_INTERNAL_SERVER_ERROR = 500;
	}
}

namespace OCP\AppFramework\Http {
	class DataResponse {
		public function __construct(
			private mixed $data = [],
			private int $status = 200,
		) {
		}
		public function getData(): mixed {
			return $this->data;
		}
		public function getStatus(): int {
			return $this->status;
		}
	}
}

namespace OCP\AppFramework\Http\Attribute {
	#[\Attribute]
	class NoAdminRequired {
	}
}

namespace OCP {
	interface IRequest {
	}
}

namespace Psr\Log {
	interface LoggerInterface {
		public function error($message, array $context = []): void;
	}
}

namespace OCA\LlmChat\AppInfo {
	class Application {
		public const APP_ID = 'llmchat';
	}
}

namespace {
	use OCA\LlmChat\Controller\SettingsController;
	use OCA\LlmChat\Service\SettingsService;
	use OCP\Config\IUserConfig;
	use OCP\IRequest;
	use Psr\Log\LoggerInterface;

	require __DIR__ . '/../lib/Exception/BadRequestException.php';
	require __DIR__ . '/../lib/Exception/NotFoundException.php';
	require __DIR__ . '/../lib/Exception/ConflictException.php';
	require __DIR__ . '/../lib/Service/SettingsService.php';
	require __DIR__ . '/../lib/Controller/ApiController.php';
	require __DIR__ . '/../lib/Controller/SettingsController.php';

	final class VmControllerConfig implements IUserConfig {
		/** @var array<string, string> */
		public array $values = [];
		/** @var list<string> */
		public array $operations = [];

		public function getValueString(string $userId, string $appName, string $key, string $default = ''): string {
			return $this->values[$key] ?? $default;
		}
		public function setValueString(string $userId, string $appName, string $key, string $value): void {
			$this->operations[] = 'set:' . $key;
			$this->values[$key] = $value;
		}
		public function deleteUserConfig(string $userId, string $appName, string $key): void {
			$this->operations[] = 'delete:' . $key;
			unset($this->values[$key]);
		}
	}

	final class VmControllerRequest implements IRequest {
	}

	final class VmControllerLogger implements LoggerInterface {
		public function error($message, array $context = []): void {
			throw new RuntimeException('unexpected internal error: ' . (string)$message);
		}
	}

	/** @return array{VmControllerConfig, SettingsController} */
	function vmControllerFixture(): array {
		$config = new VmControllerConfig();
		$controller = new SettingsController(
			new VmControllerRequest(),
			new VmControllerLogger(),
			'u',
			new SettingsService($config)
		);
		return [$config, $controller];
	}

	function checkVmController(bool $condition, string $message): void {
		if (!$condition) {
			throw new RuntimeException($message);
		}
	}

	$failures = 0;
	$tests = 0;
	function runVmControllerTest(string $name, callable $test): void {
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

	runVmControllerTest('false, zero and empty strings reach the service', static function (): void {
		[$config, $controller] = vmControllerFixture();
		$response = $controller->update(
			vm_enabled: false,
			vm_cpu_count: 2,
			vm_idle_minutes: 0,
			vm_network: 'off',
			vm_wisp_url: ''
		);
		checkVmController($response->getStatus() === 200, 'valid update did not return 200');
		checkVmController($config->values['vm_enabled'] === '0', 'false was filtered out');
		checkVmController($config->values['vm_cpu_count'] === '2', 'CPU count was filtered out');
		checkVmController($config->values['vm_idle_minutes'] === '0', 'zero was filtered out');
		checkVmController(array_key_exists('vm_wisp_url', $config->values), 'empty WISP URL was filtered out');
		checkVmController(count($config->operations) === 5, 'unexpected write count');
	});

	runVmControllerTest('invalid VM scalars and arrays become HTTP 400 without writes', static function (): void {
		foreach ([
			['vm_enabled', 'false'],
			['vm_memory_mib', []],
			['vm_cpu_count', 3],
			['vm_idle_minutes', '0'],
			['vm_network', 'ON'],
		] as [$key, $value]) {
			[$config, $controller] = vmControllerFixture();
			$response = $controller->update(...[$key => $value]);
			checkVmController($response->getStatus() === 400, "$key did not return HTTP 400");
			checkVmController($config->operations === [], "$key caused a write");
		}
	});

	runVmControllerTest('cross-field failures become HTTP 400 before valid sibling writes', static function (): void {
		[$config, $controller] = vmControllerFixture();
		$response = $controller->update(vm_enabled: true, vm_network: 'wisp');
		checkVmController($response->getStatus() === 400, 'incomplete WISP configuration did not return HTTP 400');
		checkVmController($config->operations === [], 'incomplete WISP configuration caused a sibling write');
	});

	runVmControllerTest('legacy false values still pass through', static function (): void {
		[$config, $controller] = vmControllerFixture();
		$response = $controller->update(compact_mode: false, enter_sends: false);
		checkVmController($response->getStatus() === 200, 'legacy update failed');
		checkVmController($config->values['compact_mode'] === '0', 'legacy false was filtered out');
		checkVmController($config->values['enter_sends'] === '0', 'legacy enter_sends false was filtered out');
	});

	runVmControllerTest('mobile focus defaults to on and can be switched off', static function (): void {
		[$config, $controller] = vmControllerFixture();
		checkVmController($controller->show()->getData()['mobile_focus'] === true, 'mobile_focus is not on by default');
		$response = $controller->update(mobile_focus: false);
		checkVmController($response->getStatus() === 200, 'mobile_focus update failed');
		checkVmController($config->values['mobile_focus'] === '0', 'mobile_focus false was filtered out');
		checkVmController($response->getData()['mobile_focus'] === false, 'mobile_focus false was not returned');
	});

	echo "summary: $tests tests, $failures failures\n";
	exit($failures === 0 ? 0 : 1);
}
