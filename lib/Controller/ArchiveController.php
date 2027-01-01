<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

namespace OCA\LlmChat\Controller;

use OCA\LlmChat\Service\ArchiveService;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\DataResponse;
use OCP\IRequest;
use Psr\Log\LoggerInterface;

class ArchiveController extends ApiController {
	public function __construct(
		IRequest $request,
		LoggerInterface $logger,
		?string $userId,
		private ArchiveService $service,
	) {
		parent::__construct($request, $logger, $userId);
	}

	/**
	 * JSON archives keep the title/date name. Multipart attachment archives
	 * also supply the client slug used in their relative paths. Profile, model
	 * and system prompt are not part of the archive. The pre-5.0 markdown
	 * field is intentionally no longer accepted.
	 */
	#[NoAdminRequired]
	public function store(
		string $title,
		string $content,
		?string $created_at = null,
		?string $slug = null,
		?int $attachment_count = null,
	): DataResponse {
		return $this->handle(fn () => $this->service->store($this->uid(), [
			'title' => $title,
			'content' => $content,
			'created_at' => $created_at,
			'slug' => $slug,
			'attachment_count' => $attachment_count,
			'files' => $this->request->getUploadedFile('files'),
		]));
	}
}
