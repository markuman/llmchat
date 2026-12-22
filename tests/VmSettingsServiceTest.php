<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Standalone VM settings checks; no PHPUnit or Nextcloud server required.
 * Run from the repository root with: php tests/VmSettingsServiceTest.php
 */

namespace OCP\Config {
	interface IUserConfig {
		public function getValueString(string $userId, string $appName, string $key, string $default = ''): string;
		public function setValueString(string $userId, string $appName, string $key, string $value): void;
		public function deleteUserConfig(string $userId, string $appName, string $key): void;
	}
}

namespace OCA\LlmChat\AppInfo {
	class Application {
		public const APP_ID = 'llmchat';
	}
}

namespace {
	use OCA\LlmChat\Exception\BadRequestException;
	use OCA\LlmChat\Service\SettingsService;
	use OCP\Config\IUserConfig;

	require __DIR__ . '/../lib/Exception/BadRequestException.php';
	require __DIR__ . '/../lib/Service/SettingsService.php';

	final class VmSettingsConfig implements IUserConfig {
		/** @var array<string, string> */
		public array $values = [];
		/** @var list<string> */
		public array $operations = [];

		public function getValueString(string $userId, string $appName, string $key, string $default = ''): string {
			return $this->values[$key] ?? $default;
		}

		public function setValueString(string $userId, string $appName, string $key, string $value): void {
			$this->operations[] = 'set:' . $key . '=' . $value;
			$this->values[$key] = $value;
		}

		public function deleteUserConfig(string $userId, string $appName, string $key): void {
			$this->operations[] = 'delete:' . $key;
			unset($this->values[$key]);
		}
	}

	/** @return array{VmSettingsConfig, SettingsService} */
	function vmSettingsFixture(): array {
		$config = new VmSettingsConfig();
		return [$config, new SettingsService($config)];
	}

	function checkVmSettings(bool $condition, string $message): void {
		if (!$condition) {
			throw new RuntimeException($message);
		}
	}

	function expectVmSettingsBadRequest(callable $callback, string $message = ''): BadRequestException {
		try {
			$callback();
		} catch (BadRequestException $e) {
			return $e;
		}
		throw new RuntimeException($message !== '' ? $message : 'expected BadRequestException, none thrown');
	}

	$failures = 0;
	$tests = 0;
	function runVmSettingsTest(string $name, callable $test): void {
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

	runVmSettingsTest('six VM defaults and legacy defaults', static function (): void {
		[, $service] = vmSettingsFixture();
		$settings = $service->get('u');
		$expected = [
			'vm_enabled' => false,
			'vm_memory_mib' => 512,
			'vm_cpu_count' => 1,
			'vm_idle_minutes' => 10,
			'vm_network' => 'off',
			'vm_wisp_url' => '',
		];
		foreach ($expected as $key => $value) {
			checkVmSettings(array_key_exists($key, $settings), "missing $key");
			checkVmSettings($settings[$key] === $value, "wrong default for $key");
		}
		checkVmSettings($settings['archive_folder'] === '/LLM Chats', 'legacy archive default changed');
		checkVmSettings($settings['markdown_rendering'] === true, 'legacy boolean default changed');
		checkVmSettings($settings['max_tool_rounds'] === 3, 'legacy tool rounds default changed');
	});

	runVmSettingsTest('valid VM write normalizes and persists all six settings', static function (): void {
		[$config, $service] = vmSettingsFixture();
		$settings = $service->update('u', [
			'vm_enabled' => true,
			'vm_memory_mib' => 1024,
			'vm_cpu_count' => 2,
			'vm_idle_minutes' => 0,
			'vm_network' => 'wisp',
			'vm_wisp_url' => '  WSS://ExAmPle.COM.:8443/wisp?x=1  ',
		]);

		checkVmSettings($settings['vm_enabled'] === true, 'vm_enabled type/value mismatch');
		checkVmSettings($settings['vm_memory_mib'] === 1024, 'vm_memory_mib type/value mismatch');
		checkVmSettings($settings['vm_cpu_count'] === 2, 'vm_cpu_count type/value mismatch');
		checkVmSettings($settings['vm_idle_minutes'] === 0, 'zero idle minutes not preserved');
		checkVmSettings($settings['vm_network'] === 'wisp', 'valid WISP mode rejected');
		checkVmSettings($settings['vm_wisp_url'] === 'wss://example.com:8443/wisp?x=1', 'WISP URL not normalized');
		checkVmSettings(!array_key_exists('vm_network_allowlist', $settings), 'retired rules were exposed');
		checkVmSettings($config->values['vm_enabled'] === '1', 'boolean not serialized');
		checkVmSettings($config->values['vm_memory_mib'] === '1024', 'memory not serialized');
		checkVmSettings($config->values['vm_cpu_count'] === '2', 'CPU count not serialized');
		checkVmSettings($config->values['vm_idle_minutes'] === '0', 'zero not serialized');
		checkVmSettings(count($config->operations) === 6, 'unexpected write count');
	});

	runVmSettingsTest('memory and idle boundaries', static function (): void {
		foreach ([512, 1024, 2048, 4096] as $memory) {
			[, $service] = vmSettingsFixture();
			checkVmSettings($service->update('u', ['vm_memory_mib' => $memory])['vm_memory_mib'] === $memory, "memory $memory rejected");
		}
		foreach ([1, 2] as $cpus) {
			[, $service] = vmSettingsFixture();
			checkVmSettings($service->update('u', ['vm_cpu_count' => $cpus])['vm_cpu_count'] === $cpus, "CPU count $cpus rejected");
		}
		foreach ([0, 1, 1440] as $idle) {
			[, $service] = vmSettingsFixture();
			checkVmSettings($service->update('u', ['vm_idle_minutes' => $idle])['vm_idle_minutes'] === $idle, "idle $idle rejected");
		}
	});

	runVmSettingsTest('strict scalar validation happens before every write', static function (): void {
		$cases = [
			'vm_enabled' => [0, 1, 'true', 'false', [], new stdClass()],
			'vm_memory_mib' => ['512', 512.0, 128, 0, 256, true, []],
			'vm_cpu_count' => ['1', 1.0, 0, 3, true, []],
			'vm_idle_minutes' => ['10', 1.5, -1, 1441, true, []],
			'vm_network' => ['OFF', 'on', true, []],
			'vm_wisp_url' => [false, 123, []],
		];
		foreach ($cases as $key => $values) {
			foreach ($values as $invalid) {
				[$config, $service] = vmSettingsFixture();
				$config->values['archive_folder'] = '/old';
				expectVmSettingsBadRequest(static fn () => $service->update('u', [
					'archive_folder' => '/new',
					'vm_enabled' => true,
					$key => $invalid,
				]));
				checkVmSettings($config->operations === [], "$key invalid value caused a write");
				checkVmSettings($config->values['archive_folder'] === '/old', "$key invalid value changed earlier data");
			}
		}
	});

	runVmSettingsTest('WISP URL rejects wrong schemes, credentials, fragments and malformed origins', static function (): void {
		$invalid = [
			'http://example.com',
			'https://example.com',
			'example.com',
			'wss:///path',
			'wss://user@example.com',
			'wss://user:pass@example.com',
			'wss://@example.com',
			'wss://example.com/#fragment',
			'wss://example.com#',
			'wss://exa mple.com',
			"wss://example.com/\n",
			'wss://example.com:0',
			'wss://example.com:65536',
			'wss://example.com:abc',
			'wss://127.1',
		];
		foreach ($invalid as $url) {
			[$config, $service] = vmSettingsFixture();
			expectVmSettingsBadRequest(
				static fn () => $service->update('u', ['vm_wisp_url' => $url]),
				"invalid WISP URL accepted: $url"
			);
			checkVmSettings($config->operations === [], "invalid WISP URL wrote: $url");
		}
	});

	runVmSettingsTest('WISP URL permits IP endpoints but normalizes their origin', static function (): void {
		[, $service] = vmSettingsFixture();
		$settings = $service->update('u', ['vm_wisp_url' => 'WSS://127.0.0.1:8443/wisp']);
		checkVmSettings($settings['vm_wisp_url'] === 'wss://127.0.0.1:8443/wisp', 'IPv4 WISP endpoint changed');

		[, $service] = vmSettingsFixture();
		$settings = $service->update('u', ['vm_wisp_url' => 'WSS://[::1]:443/wisp']);
		checkVmSettings($settings['vm_wisp_url'] === 'wss://[::1]:443/wisp', 'IPv6 WISP endpoint changed');
	});

	runVmSettingsTest('retired destination rules are ignored instead of validated or persisted', static function (): void {
		[$config, $service] = vmSettingsFixture();
		$settings = $service->update('u', [
			'vm_network' => 'wisp',
			'vm_wisp_url' => 'wss://wisp.example',
			'vm_network_allowlist' => "not a rule\n127.0.0.1:22",
		]);
		checkVmSettings($settings['vm_network'] === 'wisp', 'WISP mode was rejected');
		checkVmSettings(!array_key_exists('vm_network_allowlist', $settings), 'retired rules were returned');
		checkVmSettings(!array_key_exists('vm_network_allowlist', $config->values), 'retired rules were written');
	});

	runVmSettingsTest('IDNA is normalized with intl and fails closed without it', static function (): void {
		$hasIntl = function_exists('idn_to_ascii') && defined('INTL_IDNA_VARIANT_UTS46')
			&& defined('IDNA_NONTRANSITIONAL_TO_ASCII');
		[$config, $service] = vmSettingsFixture();
		if (!$hasIntl) {
			expectVmSettingsBadRequest(static fn () => $service->update('u', ['vm_wisp_url' => 'wss://bücher.example/wisp']));
			checkVmSettings($config->operations === [], 'Unicode without intl caused a write');
			return;
		}

		$settings = $service->update('u', ['vm_wisp_url' => 'wss://bücher.example/wisp']);
		checkVmSettings($settings['vm_wisp_url'] === 'wss://xn--bcher-kva.example/wisp', 'IDNA WISP mismatch');
		$settings = $service->update('u', ['vm_wisp_url' => 'wss://ß.de/wisp']);
		checkVmSettings($settings['vm_wisp_url'] === 'wss://xn--zca.de/wisp', 'transitional IDNA folding differs from the browser');
	});

	runVmSettingsTest('WISP endpoint validation is atomic in both directions', static function (): void {
		foreach ([
			['vm_network' => 'wisp'],
			['vm_network' => 'wisp', 'vm_wisp_url' => ''],
		] as $data) {
			[$config, $service] = vmSettingsFixture();
			$data['vm_enabled'] = true;
			expectVmSettingsBadRequest(static fn () => $service->update('u', $data));
			checkVmSettings($config->operations === [], 'incomplete WISP configuration caused a write');
		}

		[$config, $service] = vmSettingsFixture();
		$config->values = [
			'vm_network' => 'wisp',
			'vm_wisp_url' => 'wss://wisp.example',
		];
		expectVmSettingsBadRequest(static fn () => $service->update('u', ['vm_wisp_url' => '']));
		checkVmSettings($config->operations === [], 'clearing the WISP URL caused a partial write');
		checkVmSettings($config->values['vm_wisp_url'] !== '', 'clearing the WISP URL changed stored data');

		[$config, $service] = vmSettingsFixture();
		$config->values = [
			'vm_network' => 'wisp',
			'vm_wisp_url' => 'wss://wisp.example',
		];
		$settings = $service->update('u', [
			'vm_network' => 'off',
			'vm_wisp_url' => '',
		]);
		checkVmSettings($settings['vm_network'] === 'off', 'switching network off failed');
		checkVmSettings(count($config->operations) === 2, 'switching off did not write both values');
	});

	runVmSettingsTest('corrupt stored scalars normalize to safe defaults without writes', static function (): void {
		$cases = [
			['vm_enabled', 'yes', false],
			['vm_memory_mib', '513', 512],
			['vm_memory_mib', '256.0', 512],
			['vm_memory_mib', '256', 512],
			['vm_cpu_count', '3', 1],
			['vm_cpu_count', '2.0', 1],
			['vm_idle_minutes', '-1', 10],
			['vm_idle_minutes', '1441', 10],
			['vm_idle_minutes', '1.5', 10],
			['vm_idle_minutes', '0001', 10],
			['vm_network', 'open', 'off'],
			['vm_wisp_url', 'https://wisp.example', ''],
		];
		foreach ($cases as [$key, $raw, $expected]) {
			[$config, $service] = vmSettingsFixture();
			$config->values[$key] = $raw;
			$settings = $service->get('u');
			checkVmSettings($settings[$key] === $expected, "corrupt $key was not normalized: $raw");
			checkVmSettings($config->operations === [], "reading corrupt $key wrote config");
		}
	});

	runVmSettingsTest('corrupt stored network combinations always fail closed', static function (): void {
		$cases = [
			['vm_network' => 'wisp'],
			['vm_network' => 'wisp', 'vm_wisp_url' => ''],
			['vm_network' => 'wisp', 'vm_wisp_url' => 'wss://user@wisp.example'],
			['vm_network' => 'wisp', 'vm_wisp_url' => 'https://wisp.example'],
			['vm_network' => 'open', 'vm_wisp_url' => 'wss://wisp.example'],
		];
		foreach ($cases as $values) {
			[$config, $service] = vmSettingsFixture();
			$config->values = $values;
			checkVmSettings($service->get('u')['vm_network'] === 'off', 'corrupt network combination stayed enabled');
			checkVmSettings($config->operations === [], 'fail-closed read wrote config');
		}

		[$config, $service] = vmSettingsFixture();
		$config->values = [
			'vm_network' => 'wisp',
			'vm_wisp_url' => 'WSS://WISP.EXAMPLE.:443/wisp',
			'vm_network_allowlist' => 'ignored.example:443',
		];
		$settings = $service->get('u');
		checkVmSettings($settings['vm_network'] === 'wisp', 'valid stored network was disabled');
		checkVmSettings($settings['vm_wisp_url'] === 'wss://wisp.example:443/wisp', 'stored WISP URL not normalized');
		checkVmSettings(!array_key_exists('vm_network_allowlist', $settings), 'retired rules were returned');

		[$config, $service] = vmSettingsFixture();
		$config->values = [
			'vm_network' => 'allowlist',
			'vm_wisp_url' => 'wss://wisp.example',
			'vm_network_allowlist' => 'ignored.example:443',
		];
		checkVmSettings($service->get('u')['vm_network'] === 'wisp', 'legacy mode did not migrate to WISP');
	});

	runVmSettingsTest('manifest fields are not mutable settings and legacy normalization remains', static function (): void {
		[$config, $service] = vmSettingsFixture();
		$settings = $service->update('u', [
			'vm_image_version' => 'forged',
			'vm_image_sha256' => 'forged',
			'archive_target' => 'invalid-legacy-value',
			'max_tool_rounds' => 99,
		]);
		checkVmSettings(!array_key_exists('vm_image_version', $settings), 'image version became mutable');
		checkVmSettings(!array_key_exists('vm_image_sha256', $settings), 'image hash became mutable');
		checkVmSettings($settings['archive_target'] === 'files', 'legacy archive normalization changed');
		checkVmSettings($settings['max_tool_rounds'] === 7, 'legacy tool-round clamp changed');
		checkVmSettings(count($config->operations) === 2, 'read-only manifest keys caused writes');
	});

	echo "summary: $tests tests, $failures failures\n";
	exit($failures === 0 ? 0 : 1);
}
