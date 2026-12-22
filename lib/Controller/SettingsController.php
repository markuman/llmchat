<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

namespace OCA\LlmChat\Controller;

use OCA\LlmChat\Service\SettingsService;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\DataResponse;
use OCP\IRequest;
use Psr\Log\LoggerInterface;

class SettingsController extends ApiController {
	public function __construct(
		IRequest $request,
		LoggerInterface $logger,
		?string $userId,
		private SettingsService $service,
	) {
		parent::__construct($request, $logger, $userId);
	}

	#[NoAdminRequired]
	public function show(): DataResponse {
		return $this->handle(fn () => $this->service->get($this->uid()));
	}

	#[NoAdminRequired]
	public function update(
		?string $archive_folder = null,
		?string $archive_target = null,
		?bool $compact_mode = null,
		?bool $markdown_rendering = null,
		?bool $show_reasoning = null,
		?bool $enter_sends = null,
		?int $default_profile_id = null,
		?string $searxng_url = null,
		?int $max_tool_rounds = null,
		?bool $skills_enabled = null,
		mixed $vm_enabled = null,
		mixed $vm_memory_mib = null,
		mixed $vm_cpu_count = null,
		mixed $vm_idle_minutes = null,
		mixed $vm_network = null,
		mixed $vm_wisp_url = null,
		?bool $mobile_focus = null,
	): DataResponse {
		$data = array_filter([
			'archive_folder' => $archive_folder,
			'archive_target' => $archive_target,
			'compact_mode' => $compact_mode,
			'markdown_rendering' => $markdown_rendering,
			'show_reasoning' => $show_reasoning,
			'enter_sends' => $enter_sends,
			'default_profile_id' => $default_profile_id,
			'searxng_url' => $searxng_url,
			'max_tool_rounds' => $max_tool_rounds,
			'skills_enabled' => $skills_enabled,
			'vm_enabled' => $vm_enabled,
			'vm_memory_mib' => $vm_memory_mib,
			'vm_cpu_count' => $vm_cpu_count,
			'vm_idle_minutes' => $vm_idle_minutes,
			'vm_network' => $vm_network,
			'vm_wisp_url' => $vm_wisp_url,
			'mobile_focus' => $mobile_focus,
		], static fn ($v) => $v !== null);

		return $this->handle(fn () => $this->service->update($this->uid(), $data));
	}
}
