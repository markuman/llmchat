<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

namespace OCA\LlmChat\Service;

use OCA\LlmChat\AppInfo\Application;
use OCA\LlmChat\Exception\BadRequestException;
use OCP\Config\IUserConfig;

class SettingsService {
	/** Tool rounds the agent loop may spend before it has to answer. */
	public const MIN_TOOL_ROUNDS = 3;
	public const MAX_TOOL_ROUNDS = 7;

	private const DEFAULTS = [
		'archive_folder' => '/LLM Chats',
		'archive_target' => 'files',
		'compact_mode' => false,
		'markdown_rendering' => true,
		'show_reasoning' => true,
		// Off by default: Enter adds a line break, Shift+Enter sends — the
		// convention of most LLM chat UIs. On restores the classic
		// "Enter sends" behaviour.
		'enter_sends' => false,
		'default_profile_id' => null,
		'searxng_url' => '',
		'max_tool_rounds' => self::MIN_TOOL_ROUNDS,
		// Issue #17. Off by default: switching it on creates a folder in the
		// user's files, and no setting should do that behind their back.
		'skills_enabled' => false,
		'vm_enabled' => false,
		'vm_memory_mib' => 512,
		'vm_idle_minutes' => 10,
		'vm_network' => 'off',
		'vm_wisp_url' => '',
		'vm_network_allowlist' => '',
	];

	private const VM_SETTINGS = [
		'vm_enabled',
		'vm_memory_mib',
		'vm_idle_minutes',
		'vm_network',
		'vm_wisp_url',
		'vm_network_allowlist',
	];

	public function __construct(
		private IUserConfig $config,
	) {
	}

	public function get(string $userId): array {
		$settings = [];

		foreach (self::DEFAULTS as $key => $default) {
			$raw = $this->config->getValueString($userId, Application::APP_ID, $key);
			$settings[$key] = $raw === '' ? $default : $this->cast($key, $raw);
		}

		// A partially corrupt allowlist must never leave networking enabled.
		if ($settings['vm_network'] === 'allowlist'
			&& ($settings['vm_wisp_url'] === '' || $settings['vm_network_allowlist'] === '')) {
			$settings['vm_network'] = 'off';
		}

		return $settings;
	}

	public function update(string $userId, array $data): array {
		$candidate = $this->get($userId);
		$writes = [];

		// Validate and serialize everything before the first config write. In
		// particular, a valid setting earlier in the request must not survive an
		// invalid VM setting or an invalid cross-field combination later on.
		foreach (self::DEFAULTS as $key => $default) {
			if (!array_key_exists($key, $data)) {
				continue;
			}

			$value = $data[$key];
			if ($value === null) {
				$writes[$key] = null;
				if (in_array($key, self::VM_SETTINGS, true)) {
					$candidate[$key] = $default;
				}
				continue;
			}

			if (in_array($key, self::VM_SETTINGS, true)) {
				$candidate[$key] = $this->validateVmValue($key, $value);
				$writes[$key] = $this->serializeVmValue($key, $candidate[$key]);
			} else {
				// Keep the established normalization behaviour of older settings.
				$writes[$key] = $this->serialize($key, $value);
			}
		}

		if ($candidate['vm_network'] === 'allowlist'
			&& ($candidate['vm_wisp_url'] === '' || $candidate['vm_network_allowlist'] === '')) {
			throw new BadRequestException(
				'vm_network=allowlist requires a valid vm_wisp_url and at least one allowlist rule'
			);
		}

		foreach ($writes as $key => $value) {
			if ($value === null) {
				$this->config->deleteUserConfig($userId, Application::APP_ID, $key);
				continue;
			}

			$this->config->setValueString($userId, Application::APP_ID, $key, $value);
		}

		return $this->get($userId);
	}

	private function cast(string $key, string $raw): mixed {
		return match ($key) {
			'compact_mode', 'markdown_rendering', 'show_reasoning', 'skills_enabled', 'enter_sends' => $raw === '1',
			'default_profile_id' => (int)$raw,
			'max_tool_rounds' => self::clampToolRounds((int)$raw),
			'vm_enabled' => $raw === '1',
			'vm_memory_mib' => in_array($raw, ['256', '512', '1024', '2048'], true) ? (int)$raw : 512,
			'vm_idle_minutes' => $this->castIdleMinutes($raw),
			'vm_network' => in_array($raw, ['off', 'allowlist'], true) ? $raw : 'off',
			'vm_wisp_url' => $this->normalizeWispUrl($raw) ?? '',
			'vm_network_allowlist' => $this->normalizeAllowlist($raw) ?? '',
			default => $raw,
		};
	}

	private function serialize(string $key, mixed $value): string {
		return match ($key) {
			'compact_mode', 'markdown_rendering', 'show_reasoning', 'skills_enabled', 'enter_sends' => $value ? '1' : '0',
			'archive_folder' => $this->normalizeFolder((string)$value),
			'archive_target' => in_array($value, ['files'], true) ? $value : 'files',
			'searxng_url' => $this->normalizeSearxngUrl((string)$value),
			'max_tool_rounds' => (string)self::clampToolRounds((int)$value),
			default => (string)$value,
		};
	}

	private function castIdleMinutes(string $raw): int {
		if (!preg_match('/^(0|[1-9][0-9]*)$/D', $raw) || strlen($raw) > 4) {
			return 10;
		}

		$value = (int)$raw;
		return $value <= 1440 ? $value : 10;
	}

	private function validateVmValue(string $key, mixed $value): mixed {
		switch ($key) {
			case 'vm_enabled':
				if (!is_bool($value)) {
					throw new BadRequestException('vm_enabled must be a boolean');
				}
				return $value;
			case 'vm_memory_mib':
				if (!is_int($value) || !in_array($value, [256, 512, 1024, 2048], true)) {
					throw new BadRequestException('vm_memory_mib must be one of 256, 512, 1024, 2048');
				}
				return $value;
			case 'vm_idle_minutes':
				if (!is_int($value) || $value < 0 || $value > 1440) {
					throw new BadRequestException('vm_idle_minutes must be an integer between 0 and 1440');
				}
				return $value;
			case 'vm_network':
				if (!is_string($value) || !in_array($value, ['off', 'allowlist'], true)) {
					throw new BadRequestException('vm_network must be off or allowlist');
				}
				return $value;
			case 'vm_wisp_url':
				if (!is_string($value)) {
					throw new BadRequestException('vm_wisp_url must be a string');
				}
				$url = $this->normalizeWispUrl($value);
				if ($url === null) {
					throw new BadRequestException('vm_wisp_url must be a valid wss URL without credentials or a fragment');
				}
				return $url;
			case 'vm_network_allowlist':
				if (!is_string($value)) {
					throw new BadRequestException('vm_network_allowlist must be a string');
				}
				$allowlist = $this->normalizeAllowlist($value);
				if ($allowlist === null) {
					throw new BadRequestException(
						'vm_network_allowlist must contain at most 100 valid hostname:80 or hostname:443 rules'
					);
				}
				return $allowlist;
		}

		throw new BadRequestException('unknown VM setting');
	}

	private function serializeVmValue(string $key, mixed $value): string {
		return match ($key) {
			'vm_enabled' => $value ? '1' : '0',
			default => (string)$value,
		};
	}

	/**
	 * The browser runs the agent loop, so this bound is advisory — but storing
	 * a sane value keeps a hand-edited config from turning into an endless
	 * tool loop, and the front end reads the same range.
	 *
	 * Public and static because the per-profile override (ProfileService) has
	 * to land in exactly the same range as this general setting.
	 */
	public static function clampToolRounds(int $rounds): int {
		return max(self::MIN_TOOL_ROUNDS, min(self::MAX_TOOL_ROUNDS, $rounds));
	}

	private function normalizeWispUrl(string $url): ?string {
		if (preg_match('/[\x00-\x1f\x7f]/', $url)) {
			return null;
		}
		$url = trim($url);
		if ($url === '') {
			return '';
		}
		if (preg_match('/[\x00-\x20\x7f]/', $url)) {
			return null;
		}

		try {
			$parts = parse_url($url);
		} catch (\ValueError) {
			return null;
		}
		if ($parts === false || !isset($parts['scheme'], $parts['host'])
			|| strtolower($parts['scheme']) !== 'wss'
			|| isset($parts['user']) || isset($parts['pass'])
			|| array_key_exists('fragment', $parts)
			|| (isset($parts['port']) && ($parts['port'] < 1 || $parts['port'] > 65535))) {
			return null;
		}

		$host = $parts['host'];
		$ipHost = $host;
		if (str_starts_with($ipHost, '[') && str_ends_with($ipHost, ']')) {
			$ipHost = substr($ipHost, 1, -1);
		}
		if (filter_var($ipHost, FILTER_VALIDATE_IP) !== false) {
			$normalizedHost = filter_var($ipHost, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false
				? '[' . strtolower($ipHost) . ']'
				: strtolower($ipHost);
		} else {
			$normalizedHost = $this->normalizeHostname($host);
			if ($normalizedHost === null) {
				return null;
			}
		}

		$normalized = 'wss://' . $normalizedHost;
		if (isset($parts['port'])) {
			$normalized .= ':' . $parts['port'];
		}
		if (isset($parts['path'])) {
			$normalized .= $parts['path'];
		}
		if (array_key_exists('query', $parts)) {
			$normalized .= '?' . $parts['query'];
		}

		return $normalized;
	}

	private function normalizeAllowlist(string $value): ?string {
		if (preg_match('/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/', $value)) {
			return null;
		}
		$value = trim($value);
		if ($value === '') {
			return '';
		}

		$lines = preg_split('/\r\n|\n|\r/', $value);
		if ($lines === false || count($lines) > 100) {
			return null;
		}

		$normalized = [];
		foreach ($lines as $line) {
			$line = trim($line);
			if (!preg_match('/^([^:]+):([0-9]+)$/D', $line, $matches)
				|| ($matches[2] !== '80' && $matches[2] !== '443')) {
				return null;
			}

			$hostname = $this->normalizeHostname($matches[1]);
			if ($hostname === null) {
				return null;
			}
			$normalized[] = $hostname . ':' . $matches[2];
		}

		return implode("\n", $normalized);
	}

	private function normalizeHostname(string $hostname): ?string {
		if ($hostname === '') {
			return null;
		}

		if (preg_match('/[\x80-\xff]/', $hostname)) {
			// Silently leaving a Unicode name unchanged would make the browser
			// and the WISP resolver compare different names. Fail closed when
			// the IDNA implementation is unavailable instead.
			if (!function_exists('idn_to_ascii') || !defined('INTL_IDNA_VARIANT_UTS46')
				|| !defined('IDNA_NONTRANSITIONAL_TO_ASCII')) {
				return null;
			}
			try {
				// Match the browser's non-transitional UTS #46 processing (ß stays
				// ß and becomes xn--zca, instead of being folded to "ss").
				$hostname = idn_to_ascii($hostname, constant('IDNA_NONTRANSITIONAL_TO_ASCII'), constant('INTL_IDNA_VARIANT_UTS46'));
			} catch (\Throwable) {
				return null;
			}
			if (!is_string($hostname) || $hostname === '') {
				return null;
			}
		}

		$hostname = strtolower($hostname);
		if (str_ends_with($hostname, '.')) {
			$hostname = substr($hostname, 0, -1);
		}
		if ($hostname === '' || str_ends_with($hostname, '.') || strlen($hostname) > 253) {
			return null;
		}

		// Besides regular IP addresses, reject numeric, octal-looking and hex
		// forms which a resolver could interpret as an IP literal.
		if (filter_var($hostname, FILTER_VALIDATE_IP) !== false
			|| preg_match('/^[0-9.]+$/D', $hostname)
			|| preg_match('/(^|\.)0x[0-9a-f]+(\.|$)/i', $hostname)) {
			return null;
		}

		foreach (explode('.', $hostname) as $label) {
			if (strlen($label) > 63 || !preg_match('/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/D', $label)) {
				return null;
			}
		}

		return $hostname;
	}

	private function normalizeSearxngUrl(string $url): string {
		$url = trim($url);
		if ($url === '') {
			return '';
		}

		// A schemeless "127.0.0.1:8888" parses as path+port with no host, so it
		// used to be discarded silently — the field looked saved but was not.
		// Assume https, except for the loopback host, which rarely has TLS.
		if (!preg_match('#^[a-z][a-z0-9+.-]*://#i', $url)) {
			$isLoopback = (bool)preg_match('#^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)(:|/|$)#i', $url);
			$url = ($isLoopback ? 'http://' : 'https://') . $url;
		}

		$parts = parse_url($url);
		if ($parts === false) {
			return '';
		}

		$scheme = strtolower($parts['scheme'] ?? '');
		if (!isset($parts['host']) || ($scheme !== 'http' && $scheme !== 'https')) {
			return '';
		}

		return rtrim($url, '/');
	}

	private function normalizeFolder(string $folder): string {
		$folder = '/' . trim(str_replace('\\', '/', $folder), '/');

		return $folder === '/' ? '/LLM Chats' : $folder;
	}
}
