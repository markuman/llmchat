<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Standalone VM profile-tool checks. Run with:
 * php tests/VmProfileServiceTest.php
 */

namespace {
	use OCA\LlmChat\Service\ProfileService;

	require __DIR__ . '/../lib/Service/ProfileService.php';

	function checkVmProfile(bool $condition, string $message): void {
		if (!$condition) {
			throw new RuntimeException($message);
		}
	}

	$failures = 0;
	$tests = 0;
	function runVmProfileTest(string $name, callable $test): void {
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

	runVmProfileTest('both VM tool ids are accepted without changing legacy ids', static function (): void {
		$expected = ['datetime', 'location', 'ask_user', 'web_search', 'web_fetch', 'nc_read', 'skills', 'mcp', 'linux_vm', 'nc_vm_bridge'];
		checkVmProfile($expected === ProfileService::TOOL_IDS, 'tool id list mismatch');
	});

	runVmProfileTest('normalization accepts new ids but never grants them to an existing selection', static function (): void {
		$service = (new ReflectionClass(ProfileService::class))->newInstanceWithoutConstructor();
		$normalize = new ReflectionMethod(ProfileService::class, 'normalizeTools');

		$existing = $normalize->invoke($service, 'datetime,nc_read');
		checkVmProfile($existing === 'datetime,nc_read', 'existing profile gained a VM right');

		$location = $normalize->invoke($service, ['datetime', 'location']);
		checkVmProfile($location === 'datetime,location', 'location was not accepted');

		$new = $normalize->invoke($service, ['linux_vm', 'nc_vm_bridge', 'linux_vm', 'unknown']);
		checkVmProfile($new === 'linux_vm,nc_vm_bridge', 'new ids were not normalized correctly');
	});

	echo "summary: $tests tests, $failures failures\n";
	exit($failures === 0 ? 0 : 1);
}
