<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

namespace OCA\LlmChat\Service;

use OCA\LlmChat\Exception\BadRequestException;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\IFilenameValidator;
use OCP\Files\IMimeTypeDetector;
use OCP\Files\InvalidPathException;
use OCP\Files\IRootFolder;
use OCP\Files\Node;
use OCP\Files\NotFoundException as FilesNotFoundException;
use OCP\Files\NotPermittedException;
use OCP\IL10N;

/**
 * Writes archived chats into the user's files (spec §6.2).
 *
 * The server does the writing — not the browser via WebDAV — so that the
 * path logic lives in exactly one place.
 */
class ArchiveService {
	private const int MAX_FILES = 100;
	private const int MAX_FILE_SIZE = 10485760;
	private const int MAX_TOTAL_SIZE = 104857600;
	/** @var list<string> */
	private const array ALLOWED_MIMES = [
		'image/png',
		'image/jpeg',
		'image/webp',
		'image/gif',
		'application/pdf',
		'application/json',
		'application/ld+json',
		'application/ndjson',
		'application/x-ndjson',
		'application/javascript',
		'application/x-javascript',
		'application/xml',
		'application/x-httpd-php',
		'application/x-php',
		'application/x-sh',
		'application/x-shellscript',
		'application/x-python',
		'application/x-ruby',
		'application/x-perl',
		'application/sql',
		'application/yaml',
		'application/x-yaml',
		'application/toml',
		'application/x-toml',
	];

	public function __construct(
		private IRootFolder $rootFolder,
		private SettingsService $settings,
		private IL10N $l10n,
		private IMimeTypeDetector $mimeTypeDetector,
		private IFilenameValidator $filenameValidator,
	) {
	}

	/**
	 * @param array{title?: mixed, markdown?: mixed, created_at?: mixed, slug?: mixed, attachment_count?: mixed, files?: mixed} $data
	 * @return array{path: string, name: string, file_id: int}
	 */
	public function store(string $userId, array $data): array {
		$title = trim((string)($data['title'] ?? ''));
		if ($title === '') {
			$title = $this->l10n->t('Untitled chat');
		}

		$body = (string)($data['markdown'] ?? '');
		if (trim($body) === '') {
			throw new BadRequestException('markdown must not be empty');
		}

		$created = $this->parseDate((string)($data['created_at'] ?? ''));
		$settings = $this->settings->get($userId);

		// Validate every upload and the expected count before creating folders.
		// The count also detects PHP silently dropping parts above max_file_uploads.
		$uploads = $this->validateUploads($data['files'] ?? null);
		$expectedCount = $data['attachment_count'] ?? 0;
		if (!is_int($expectedCount) || $expectedCount < 0 || $expectedCount !== count($uploads)) {
			throw new BadRequestException('attachment count does not match the uploaded files');
		}
		$clientSlug = null;
		$base = $created->format('Y-m-d') . '-' . $this->slug($title);
		if ($expectedCount > 0) {
			$clientSlug = $this->validateSlug($data['slug'] ?? null);
			$base = $clientSlug;
		}

		$userFolder = $this->rootFolder->getUserFolder($userId);
		$createdFolders = [];
		$createdFiles = [];
		$targetDir = null;
		$filename = null;
		$publishAttempted = false;
		$publishedFileId = null;

		try {
			$targetDir = $this->ensureFolder(
				$userFolder,
				trim($settings['archive_folder'], '/') . '/' . $created->format('Y'),
				$createdFolders
			);

			$content = rtrim($body) . "\n";
			if ($clientSlug !== null) {
				// A random suffix makes the sidecar and the final markdown name
				// unique without a check-then-create race between two archives.
				$finalSlug = $this->uniqueAttachmentSlug($targetDir, $clientSlug);
				$filename = $finalSlug . '.md';
				$this->validateFilename($filename);
				$this->validateFilename($finalSlug . '.attachments');
				$content = $this->rewriteAttachmentLinks($content, $clientSlug, $finalSlug, $uploads);
				$attachmentDir = $targetDir->newFolder($finalSlug . '.attachments');
				$createdFolders[] = $attachmentDir;

				foreach ($uploads as $upload) {
					$stream = fopen($upload['tmp_name'], 'rb');
					if ($stream === false) {
						throw new \RuntimeException('could not read upload: ' . $upload['name']);
					}

					try {
						$createdFiles[] = $attachmentDir->newFile($upload['name'], $stream);
					} finally {
						/** @psalm-suppress RedundantCondition Nextcloud may close the stream itself. */
						if (is_resource($stream)) {
							fclose($stream);
						}
					}
				}

				// Stage markdown inside the new, uniquely owned sidecar. It becomes
				// visible at its final path only after every attachment succeeded.
				$markdown = $attachmentDir->newFile('.llmchat-archive.md', $content);
				$createdFiles[] = $markdown;
				$publishAttempted = true;
				$publishedFileId = $markdown->getId();
				$file = $markdown->move($targetDir->getFullPath($filename));
				$createdFiles[] = $file;
			} else {
				// The plain JSON archive keeps its historical name and write path.
				$filename = $this->uniqueName($targetDir, $base);
				$this->validateFilename($filename);
				$file = $targetDir->newFile($filename, $content);
				$createdFiles[] = $file;
			}

			return [
				'path' => $userFolder->getRelativePath($file->getPath()) ?? $file->getPath(),
				'name' => $file->getName(),
				'file_id' => $file->getId(),
			];
		} catch (\Throwable $e) {
			try {
				// move() can throw after publishing. Check the staged file's identity,
				// not just its path: another writer may have won the target name.
				if ($publishAttempted && $targetDir instanceof Folder && is_string($filename)
					&& $targetDir->nodeExists($filename)
				) {
					$node = $targetDir->get($filename);
					if ($node instanceof File && $node->getId() === $publishedFileId) {
						// The returned move node can already be tracked under its new
						// path. A duplicate delete is harmless; a stale source path is not.
						$createdFiles[] = $node;
					}
				}
			} catch (\Throwable) {
				// Cleanup must not hide the exception that caused the rollback.
			}
			$this->cleanup($createdFiles, $createdFolders);
			throw $e;
		}
	}

	/**
	 * @return list<array{name: string, client_name: string, tmp_name: string}>
	 */
	private function validateUploads(mixed $raw): array {
		$uploads = $this->normalizeUploads($raw);
		if (count($uploads) > self::MAX_FILES) {
			throw new BadRequestException('too many attachments (maximum ' . self::MAX_FILES . ')');
		}

		$result = [];
		$names = [];
		$declaredTotal = 0;
		$actualTotal = 0;

		foreach ($uploads as $index => $upload) {
			foreach (['name', 'tmp_name', 'error', 'size'] as $key) {
				if (!array_key_exists($key, $upload)) {
					throw new BadRequestException('invalid upload structure at index ' . $index);
				}
			}

			$clientName = $upload['name'];
			$tmpName = $upload['tmp_name'];
			$error = $upload['error'];
			$declaredSize = $upload['size'];
			if (!is_string($clientName) || !is_string($tmpName) || !is_int($error) || !is_int($declaredSize)) {
				throw new BadRequestException('invalid upload structure at index ' . $index);
			}
			if ($error !== UPLOAD_ERR_OK) {
				throw new BadRequestException('upload failed at index ' . $index . ' (error ' . $error . ')');
			}
			if ($declaredSize < 0) {
				throw new BadRequestException('invalid upload size at index ' . $index);
			}

			$name = $this->sanitizeFilename($clientName);

			if ($tmpName === '' || !is_file($tmpName) || !is_readable($tmpName)) {
				throw new BadRequestException('upload is not a readable file at index ' . $index);
			}
			$actualSize = filesize($tmpName);
			if ($actualSize === false) {
				throw new BadRequestException('could not determine upload size at index ' . $index);
			}
			$declaredTotal += $declaredSize;
			$actualTotal += $actualSize;
			if ($declaredTotal > self::MAX_TOTAL_SIZE || $actualTotal > self::MAX_TOTAL_SIZE) {
				throw new BadRequestException('attachments exceed the 100 MB total limit');
			}
			if ($declaredSize > self::MAX_FILE_SIZE || $actualSize > self::MAX_FILE_SIZE) {
				throw new BadRequestException('attachment exceeds the 10 MB limit: ' . $name);
			}

			$mime = strtolower(trim(explode(';', $this->mimeTypeDetector->detectContent($tmpName))[0]));
			if (!$this->isAllowedMime($mime)) {
				throw new BadRequestException('attachment content type is not allowed: ' . $name);
			}

			// Canvas re-encodes direct JPEG/WebP uploads as JPEG. Do not leave a
			// .webp name on those JPEG bytes: Nextcloud Text and other clients
			// use the extension as one of their rendering hints.
			$name = $this->filenameForMime($name, $mime);
			$this->validateFilename($name);
			$duplicateKey = strtolower($name);
			if (isset($names[$duplicateKey])) {
				throw new BadRequestException('duplicate attachment name: ' . $name);
			}
			$names[$duplicateKey] = true;

			$result[] = [
				'name' => $name,
				'client_name' => $clientName,
				'tmp_name' => $tmpName,
			];
		}

		return $result;
	}

	/**
	 * Accept PHP's repeated-files[] shape and a plain list of upload arrays.
	 *
	 * @return list<array<mixed>>
	 */
	private function normalizeUploads(mixed $raw): array {
		if ($raw === null || $raw === []) {
			return [];
		}
		if (!is_array($raw)) {
			throw new BadRequestException('invalid files upload structure');
		}

		if (array_is_list($raw)) {
			foreach ($raw as $upload) {
				if (!is_array($upload)) {
					throw new BadRequestException('invalid files upload structure');
				}
			}
			return $raw;
		}

		$columns = [];
		foreach (['name', 'tmp_name', 'error', 'size'] as $key) {
			if (!array_key_exists($key, $raw) || !is_array($raw[$key]) || !array_is_list($raw[$key])) {
				throw new BadRequestException('invalid files upload structure');
			}
			$columns[$key] = $raw[$key];
		}

		$count = count($columns['name']);
		foreach ($columns as $column) {
			if (count($column) !== $count) {
				throw new BadRequestException('invalid files upload structure');
			}
		}

		$uploads = [];
		for ($index = 0; $index < $count; $index++) {
			$uploads[] = [
				'name' => $columns['name'][$index],
				'tmp_name' => $columns['tmp_name'][$index],
				'error' => $columns['error'][$index],
				'size' => $columns['size'][$index],
			];
		}
		return $uploads;
	}

	private function sanitizeFilename(string $name): string {
		if ($name === '' || str_contains($name, "\0") || str_contains($name, '/') || str_contains($name, '\\')) {
			throw new BadRequestException('attachment name contains a path or invalid character');
		}

		$name = preg_replace('/[^A-Za-z0-9._-]+/', '_', $name) ?? '';
		if ($name === '' || $name === '.' || $name === '..' || strlen($name) > 250) {
			throw new BadRequestException('invalid attachment name');
		}
		return $name;
	}

	private function validateFilename(string $name): void {
		try {
			$this->filenameValidator->validateFilename($name);
		} catch (InvalidPathException $e) {
			throw new BadRequestException('invalid attachment filename: ' . $name, 0, $e);
		}
	}

	private function validateSlug(mixed $slug): string {
		if (!is_string($slug) || strlen($slug) > 180
			|| preg_match('/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/D', $slug) !== 1
		) {
			throw new BadRequestException('invalid attachment archive slug');
		}
		return $slug;
	}

	private function isAllowedMime(string $mime): bool {
		$mime = strtolower(trim(explode(';', $mime)[0]));
		return str_starts_with($mime, 'text/') || in_array($mime, self::ALLOWED_MIMES, true);
	}

	private function filenameForMime(string $name, string $mime): string {
		$extension = match ($mime) {
			'image/png' => 'png',
			'image/jpeg' => 'jpg',
			'image/webp' => 'webp',
			'image/gif' => 'gif',
			'application/pdf' => 'pdf',
			default => null,
		};
		if ($extension === null) {
			return $name;
		}

		$base = preg_replace('/\.[^.]*$/D', '', $name) ?? $name;
		if ($base === '' || $base === '.' || $base === '..') {
			$base = 'datei';
		}
		return substr($base, 0, 240) . '.' . $extension;
	}

	/**
	 * @param list<array{name: string, client_name: string, tmp_name: string}> $uploads
	 */
	private function rewriteAttachmentLinks(
		string $body,
		string $clientSlug,
		string $finalSlug,
		array $uploads,
	): string {
		foreach ($uploads as $upload) {
			$oldLink = $clientSlug . '.attachments/' . $upload['client_name'];
			$newLink = $finalSlug . '.attachments/' . $upload['name'];
			if ($oldLink !== $newLink) {
				$body = str_replace($oldLink, $newLink, $body);
			}
		}

		if ($clientSlug !== $finalSlug) {
			$body = str_replace(
				$clientSlug . '.attachments/',
				$finalSlug . '.attachments/',
				$body
			);
		}
		return $body;
	}

	private function parseDate(string $raw): \DateTimeImmutable {
		if ($raw === '') {
			return new \DateTimeImmutable();
		}

		try {
			return new \DateTimeImmutable($raw);
		} catch (\Exception) {
			return new \DateTimeImmutable();
		}
	}

	/**
	 * @param list<Folder> $createdFolders folders created by this request, for rollback
	 * @throws NotPermittedException
	 */
	private function ensureFolder(Folder $root, string $relativePath, array &$createdFolders): Folder {
		$current = $root;

		foreach (explode('/', $relativePath) as $segment) {
			$segment = $this->sanitizeSegment($segment);
			if ($segment === '') {
				continue;
			}

			try {
				$node = $current->get($segment);
				if (!$node instanceof Folder) {
					throw new BadRequestException('archive path is blocked by a file: ' . $segment);
				}
				$current = $node;
			} catch (FilesNotFoundException) {
				$current = $current->newFolder($segment);
				$createdFolders[] = $current;
			}
		}

		return $current;
	}

	private function uniqueAttachmentSlug(Folder $folder, string $base): string {
		do {
			$slug = $base . '-' . bin2hex(random_bytes(6));
		} while ($folder->nodeExists($slug . '.md') || $folder->nodeExists($slug . '.attachments'));

		return $slug;
	}

	private function uniqueName(Folder $folder, string $base): string {
		$slug = $base;
		$counter = 2;

		while ($folder->nodeExists($slug . '.md')) {
			$slug = $base . '-' . $counter;
			$counter++;
		}

		return $slug . '.md';
	}

	/**
	 * @param list<Node> $files
	 * @param list<Folder> $folders
	 */
	private function cleanup(array $files, array $folders): void {
		foreach (array_reverse($files) as $file) {
			try {
				$file->delete();
			} catch (\Throwable) {
				// Rollback must not hide the exception that caused it.
			}
		}

		foreach (array_reverse($folders) as $folder) {
			try {
				// The sidecar folder itself is new and unique. If newFile()
				// threw after creating a node, that node is not in $files yet;
				// remove it here instead of leaving a partial archive behind.
				if (str_ends_with($folder->getName(), '.attachments')) {
					foreach ($folder->getDirectoryListing() as $node) {
						try {
							$node->delete();
						} catch (\Throwable) {
							// Already removed through $files, or concurrent cleanup.
						}
					}
				}

				// Parent folders may be shared with concurrent writes: only
				// remove them when this request left them completely empty.
				if ($folder->getDirectoryListing() === []) {
					$folder->delete();
				}
			} catch (\Throwable) {
				// Rollback must not hide the exception that caused it.
			}
		}
	}

	private function sanitizeSegment(string $segment): string {
		$segment = str_replace(['/', '\\', "\0"], '', trim($segment));

		return $segment === '.' || $segment === '..' ? '' : $segment;
	}

	private function slug(string $title): string {
		$slug = mb_strtolower($title, 'UTF-8');
		$slug = strtr($slug, [
			'ä' => 'ae', 'ö' => 'oe', 'ü' => 'ue', 'ß' => 'ss',
			'à' => 'a', 'á' => 'a', 'â' => 'a', 'ã' => 'a', 'å' => 'a',
			'è' => 'e', 'é' => 'e', 'ê' => 'e', 'ë' => 'e',
			'ì' => 'i', 'í' => 'i', 'î' => 'i', 'ï' => 'i',
			'ò' => 'o', 'ó' => 'o', 'ô' => 'o', 'õ' => 'o',
			'ù' => 'u', 'ú' => 'u', 'û' => 'u',
			'ñ' => 'n', 'ç' => 'c',
		]);
		$slug = preg_replace('/[^a-z0-9]+/u', '-', $slug) ?? '';
		$slug = trim($slug, '-');
		$slug = mb_substr($slug, 0, 60);

		return $slug === '' ? 'chat' : $slug;
	}
}
