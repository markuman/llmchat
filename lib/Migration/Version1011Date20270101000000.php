<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

namespace OCA\LlmChat\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Adds the MCP transport choice. Existing servers keep using the Nextcloud
 * proxy; only an explicit client connection is made by the browser.
 */
class Version1011Date20270101000000 extends SimpleMigrationStep {
	/**
	 * @param Closure(): ISchemaWrapper $schemaClosure
	 */
	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();

		if (!$schema->hasTable('llm_mcp_servers')) {
			return null;
		}

		$table = $schema->getTable('llm_mcp_servers');
		if (!$table->hasColumn('connection_mode')) {
			$table->addColumn('connection_mode', Types::STRING, [
				'notnull' => true,
				'length' => 16,
				'default' => 'server',
			]);
		}

		return $schema;
	}
}
