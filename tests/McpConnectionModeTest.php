<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Standalone MCP connection-mode checks. Run with:
 * php tests/McpConnectionModeTest.php
 */

namespace {
	require __DIR__ . '/../vendor/autoload.php';
}

namespace OCA\LlmChat\Db {
	use OCP\AppFramework\Db\DoesNotExistException;

	class McpServerMapper {
		public array $servers = [];
		private int $nextId = 1;

		public function findAllForUser(string $userId): array {
			return array_values(array_filter(
				$this->servers,
				static fn ($server) => $server->getUserId() === $userId
			));
		}

		public function findForUser(int $id, string $userId): McpServer {
			$server = $this->servers[$id] ?? null;
			if ($server === null || $server->getUserId() !== $userId) {
				throw new DoesNotExistException('not found');
			}

			return $server;
		}

		public function insert(McpServer $server): McpServer {
			$server->setId($this->nextId++);
			$this->servers[$server->getId()] = $server;
			return $server;
		}

		public function update(McpServer $server): McpServer {
			$this->servers[$server->getId()] = $server;
			return $server;
		}

		public function delete(McpServer $server): void {
			unset($this->servers[$server->getId()]);
		}
	}
}

namespace OCA\LlmChat\Service {
	use OCA\LlmChat\Exception\BadRequestException;

	class OutboundUrlGuard {
		public array $validated = [];

		public function validate(
			string $url,
			bool $standardPortsOnly = true,
			string $ownInstanceMessage = 'own instance'
		): string {
			$this->validated[] = $url;
			$host = parse_url($url, PHP_URL_HOST);
			if (in_array($host, ['127.0.0.1', 'localhost', '::1'], true)) {
				throw new BadRequestException('this address is not allowed');
			}

			return $url;
		}
	}
}

namespace {
	use OCA\LlmChat\Db\McpServer;
	use OCA\LlmChat\Db\McpServerMapper;
	use OCA\LlmChat\Exception\BadRequestException;
	use OCA\LlmChat\Service\McpService;
	use OCA\LlmChat\Service\OutboundUrlGuard;
	use OCP\Security\ICrypto;
	use Psr\Log\NullLogger;

	require __DIR__ . '/../vendor/nextcloud/ocp/OCP/DB/Types.php';
	require __DIR__ . '/../vendor/nextcloud/ocp/OCP/AppFramework/Db/Entity.php';
	require __DIR__ . '/../vendor/nextcloud/ocp/OCP/AppFramework/Db/IMapperException.php';
	require __DIR__ . '/../vendor/nextcloud/ocp/OCP/AppFramework/Db/DoesNotExistException.php';
	require __DIR__ . '/../vendor/nextcloud/ocp/OCP/AppFramework/Db/MultipleObjectsReturnedException.php';
	require __DIR__ . '/../vendor/nextcloud/ocp/OCP/Security/ICrypto.php';
	require __DIR__ . '/../lib/Exception/BadRequestException.php';
	require __DIR__ . '/../lib/Exception/McpAuthRequiredException.php';
	require __DIR__ . '/../lib/Exception/NotFoundException.php';
	require __DIR__ . '/../lib/Exception/OAuthException.php';
	require __DIR__ . '/../lib/Service/UrlHelper.php';
	require __DIR__ . '/../lib/Db/McpServer.php';
	require __DIR__ . '/../lib/Service/McpService.php';

	function mcpFixture(): array {
		$mapper = new McpServerMapper();
		$guard = new OutboundUrlGuard();
		$crypto = new class implements ICrypto {
			public function calculateHMAC(string $message, string $password = ''): string {
				return hash_hmac('sha256', $message, $password);
			}
			public function encrypt(string $plaintext, string $password = ''): string {
				return 'encrypted:' . $plaintext;
			}
			public function decrypt(string $authenticatedCiphertext, string $password = ''): string {
				return str_starts_with($authenticatedCiphertext, 'encrypted:')
					? substr($authenticatedCiphertext, 10)
					: '';
			}
		};

		$service = (new ReflectionClass(McpService::class))->newInstanceWithoutConstructor();
		foreach (['mapper' => $mapper, 'guard' => $guard, 'crypto' => $crypto, 'logger' => new NullLogger()] as $name => $value) {
			$property = new ReflectionProperty(McpService::class, $name);
			$property->setValue($service, $value);
		}

		return [$service, $mapper, $guard];
	}

	function checkMcp(bool $condition, string $message): void {
		if (!$condition) {
			throw new RuntimeException($message);
		}
	}

	function expectMcpError(callable $call, string $contains = ''): void {
		try {
			$call();
		} catch (BadRequestException $e) {
			checkMcp($contains === '' || str_contains($e->getMessage(), $contains), 'wrong error: ' . $e->getMessage());
			return;
		}

		throw new RuntimeException('expected BadRequestException');
	}

	$failures = 0;
	$tests = 0;
	function runMcpTest(string $name, callable $test): void {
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

	runMcpTest('new servers default to the proxy and row mapping understands client mode', static function (): void {
		[$service] = mcpFixture();
		$server = $service->create('u', ['name' => 'public', 'url' => 'https://mcp.example/rpc']);
		checkMcp($server->getConnectionMode() === 'server', 'default is not server');
		checkMcp($server->jsonSerialize()['connection_mode'] === 'server', 'mode missing from JSON');

		$fromRow = McpServer::fromRow(['connection_mode' => 'client']);
		checkMcp($fromRow->getConnectionMode() === 'client', 'row mapping lost client mode');
	});

	runMcpTest('only direct client connections may save localhost without the SSRF guard', static function (): void {
		[$service, , $guard] = mcpFixture();
		$server = $service->create('u', [
			'name' => 'freecad',
			'url' => 'http://127.0.0.1:39280/mcp',
			'connection_mode' => 'client',
		]);
		checkMcp($server->getConnectionMode() === 'client', 'client mode was not saved');
		checkMcp($guard->validated === [], 'browser URL went through the server SSRF guard');

		expectMcpError(static fn () => $service->create('u', [
			'name' => 'local proxy',
			'url' => 'http://127.0.0.1:39280/mcp',
		]), 'not allowed');
	});

	runMcpTest('client OAuth is rejected on create and on either side of an update', static function (): void {
		[$service] = mcpFixture();
		expectMcpError(static fn () => $service->create('u', [
			'name' => 'bad',
			'url' => 'http://127.0.0.1:39280',
			'connection_mode' => 'client',
			'auth_type' => 'oauth',
		]), 'OAuth');

		$client = $service->create('u', [
			'name' => 'client',
			'url' => 'http://127.0.0.1:39280',
			'connection_mode' => 'client',
		]);
		expectMcpError(static fn () => $service->update($client->getId(), 'u', ['auth_type' => 'oauth']), 'OAuth');

		$oauth = $service->create('u', [
			'name' => 'oauth',
			'url' => 'https://mcp.example/rpc',
			'auth_type' => 'oauth',
		]);
		expectMcpError(static fn () => $service->update($oauth->getId(), 'u', ['connection_mode' => 'client']), 'OAuth');
	});

	runMcpTest('only client bearer serialization returns the decrypted token', static function (): void {
		[$service] = mcpFixture();
		$client = $service->create('u', [
			'name' => 'direct',
			'url' => 'http://127.0.0.1:39280',
			'connection_mode' => 'client',
			'auth_type' => 'bearer',
			'token' => 'secret',
		]);
		checkMcp(!array_key_exists('token', $client->jsonSerialize()), 'entity JSON leaked a token');
		checkMcp($service->serializeForBrowser($client)['token'] === 'secret', 'direct bearer token missing');

		$proxy = $service->create('u', [
			'name' => 'proxy',
			'url' => 'https://mcp.example/rpc',
			'auth_type' => 'bearer',
			'token' => 'server-secret',
		]);
		checkMcp(!array_key_exists('token', $service->serializeForBrowser($proxy)), 'proxy token reached browser');

		$client->setAuthType('none');
		checkMcp(!array_key_exists('token', $service->serializeForBrowser($client)), 'none connection leaked a token');
	});

	runMcpTest('updates preserve client mode and revalidate a local URL when switching to proxy', static function (): void {
		[$service] = mcpFixture();
		$server = $service->create('u', [
			'name' => 'direct',
			'url' => 'http://127.0.0.1:39280',
			'connection_mode' => 'client',
		]);
		$service->update($server->getId(), 'u', ['name' => 'renamed']);
		checkMcp($server->getConnectionMode() === 'client', 'unrelated update reset client mode');

		expectMcpError(static fn () => $service->update($server->getId(), 'u', [
			'connection_mode' => 'server',
		]), 'not allowed');
		checkMcp($server->getConnectionMode() === 'client', 'failed transport switch changed the entity');
	});

	runMcpTest('unknown connection and authentication types fail closed', static function (): void {
		[$service] = mcpFixture();
		expectMcpError(static fn () => $service->create('u', [
			'name' => 'bad mode',
			'url' => 'https://mcp.example/rpc',
			'connection_mode' => 'browser-ish',
		]), 'connection mode');
		expectMcpError(static fn () => $service->create('u', [
			'name' => 'bad auth',
			'url' => 'http://127.0.0.1:39280',
			'connection_mode' => 'client',
			'auth_type' => 'none-ish',
		]), 'authentication type');
	});

	runMcpTest('the server RPC endpoint refuses direct client entries', static function (): void {
		[$service] = mcpFixture();
		$server = $service->create('u', [
			'name' => 'direct',
			'url' => 'http://127.0.0.1:39280',
			'connection_mode' => 'client',
		]);
		expectMcpError(static fn () => $service->rpc(
			$server->getId(),
			'u',
			'{"jsonrpc":"2.0","id":1,"method":"ping"}',
			null
		), 'direct browser');
	});

	echo "summary: $tests tests, $failures failures\n";
	exit($failures === 0 ? 0 : 1);
}
