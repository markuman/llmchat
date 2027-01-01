<?php

declare(strict_types=1);

/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Standalone ArchiveService checks; no PHPUnit or Nextcloud server required.
 * Run from the repository root with: php tests/ArchiveServiceTest.php
 */

namespace OC\Hooks {
	// IRootFolder extends this private server interface, which OCP does not ship.
	interface Emitter {
	}
}

namespace OCA\LlmChat\Service {
	// Deterministic random suffixes for the real service's unqualified call.
	function random_bytes(int $length): string {
		\ArchiveServiceTestRandom::$calls++;
		if (\ArchiveServiceTestRandom::$queue === []) {
			return \random_bytes($length);
		}

		$value = array_shift(\ArchiveServiceTestRandom::$queue);
		if (strlen($value) !== $length) {
			throw new \RuntimeException('invalid random fixture length');
		}
		return $value;
	}
}

namespace {
	use OCA\LlmChat\Exception\BadRequestException;
	use OCA\LlmChat\Service\ArchiveService;
	use OCA\LlmChat\Service\SettingsService;
	use OCP\Files\Cache\ICacheEntry;
	use OCP\Files\File;
	use OCP\Files\Folder;
	use OCP\Files\IFilenameValidator;
	use OCP\Files\IMimeTypeDetector;
	use OCP\Files\InvalidPathException;
	use OCP\Files\IRootFolder;
	use OCP\Files\Mount\IMountPoint;
	use OCP\Files\Node;
	use OCP\Files\NotFoundException;
	use OCP\IL10N;

	spl_autoload_register(static function (string $class): void {
		if (str_starts_with($class, 'OCP\\')) {
			$path = __DIR__ . '/../vendor/nextcloud/ocp/' . str_replace('\\', '/', $class) . '.php';
		} elseif (str_starts_with($class, 'OCA\\LlmChat\\')) {
			$relative = substr($class, strlen('OCA\\LlmChat\\'));
			$path = __DIR__ . '/../lib/' . str_replace('\\', '/', $relative) . '.php';
		} else {
			return;
		}

		if (is_file($path)) {
			require $path;
		}
	});

	final class ArchiveServiceTestRandom {
		/** @var list<string> */
		public static array $queue = [];
		public static int $calls = 0;
	}

	abstract class ArchiveServiceTestNode implements Node {
		public static int $nextId = 1;
		/** @var list<string> */
		public static array $operations = [];
		public static ?ArchiveServiceTestFolder $filesystemUserFolder = null;
		public bool $deleted = false;
		public bool $stale = false;
		public int $id;
		/** @var array<string, ArchiveServiceTestNode> */
		public array $children = [];
		public string $content = '';

		public function __construct(
			public string $name,
			public string $path,
			public ?ArchiveServiceTestFolder $parent = null,
		) {
			$this->id = self::$nextId++;
		}

		public static function folderAt(string $path): ?ArchiveServiceTestFolder {
			$walk = function (?ArchiveServiceTestFolder $folder) use (&$walk, $path): ?ArchiveServiceTestFolder {
				if ($folder === null) {
					return null;
				}
				if ($folder->path === $path) {
					return $folder;
				}
				foreach ($folder->children as $child) {
					if ($child instanceof ArchiveServiceTestFolder) {
						$found = $walk($child);
						if ($found !== null) {
							return $found;
						}
					}
				}
				return null;
			};
			return $walk(self::$filesystemUserFolder);
		}

		public function delete() {
			if ($this->stale) {
				throw new RuntimeException('stale source path: ' . $this->path);
			}
			if ($this->deleted) {
				throw new RuntimeException('already deleted: ' . $this->path);
			}
			if ($this->children !== []) {
				throw new RuntimeException('refusing recursive delete: ' . $this->path);
			}
			if ($this->parent !== null) {
				if (!isset($this->parent->children[$this->name]) || $this->parent->children[$this->name]->deleted) {
					throw new RuntimeException('node not found: ' . $this->path);
				}
				unset($this->parent->children[$this->name]);
			}
			$this->deleted = true;
			self::$operations[] = 'delete:' . $this->path . '#id=' . $this->id;
		}

		public function getPath() {
			return $this->path;
		}
		public function getInternalPath() {
			return $this->path;
		}
		public function getId() {
			return $this->id;
		}
		public function getName() {
			return $this->name;
		}
		public function getParent() {
			if ($this->parent === null) {
				throw new RuntimeException('root node has no parent');
			}
			return $this->parent;
		}
		/** @return list<Node> */
		public function getDirectoryListing(?string $mimetypeFilter = null): array {
			return array_values($this->children);
		}
		public function getEtag() {
			return 'etag';
		}
		public function getSize($includeMounts = true) {
			return strlen($this->content);
		}
		public function getMTime() {
			return 0;
		}
		public function getMimetype(): string {
			return 'application/octet-stream';
		}
		public function getMimePart() {
			return 'application';
		}
		public function getStorage() {
			throw new RuntimeException('unused');
		}
		public function isEncrypted() {
			return false;
		}
		public function getPermissions() {
			return 31;
		}
		public function getType() {
			return self::TYPE_FILE;
		}
		public function isReadable() {
			return !$this->deleted;
		}
		public function isUpdateable() {
			return !$this->deleted;
		}
		public function isCreatable() {
			return !$this->deleted;
		}
		public function isDeletable() {
			return !$this->deleted;
		}
		public function isShareable() {
			return false;
		}
		public function isShared() {
			return false;
		}
		public function isMounted() {
			return false;
		}
		public function getMountPoint() {
			throw new RuntimeException('unused');
		}
		public function getOwner() {
			return null;
		}
		public function getChecksum() {
			return '';
		}
		public function getExtension(): string {
			return pathinfo($this->name, PATHINFO_EXTENSION);
		}
		public function getCreationTime(): int {
			return 0;
		}
		public function getUploadTime(): int {
			return 0;
		}
		public function getLastActivity(): int {
			return 0;
		}
		public function getParentId(): int {
			return $this->parent?->id ?? -1;
		}
		public function getMetadata(): array {
			return [];
		}
		public function getData(): ICacheEntry {
			throw new RuntimeException('unused');
		}
		public function move($targetPath) {
			throw new RuntimeException('unused');
		}
		public function copy($targetPath) {
			throw new RuntimeException('unused');
		}
		public function touch($mtime = null) {
		}
		public function stat() {
			return ['size' => strlen($this->content), 'mtime' => 0];
		}
		public function lock($type) {
		}
		public function changeLock($targetType) {
		}
		public function unlock($type) {
		}
	}

	class ArchiveServiceTestFolder extends ArchiveServiceTestNode implements Folder {
		public static ?string $failWritePath = null;
		public static bool $failWriteAfterCreate = false;

		public function getType() {
			return self::TYPE_FOLDER;
		}
		public function getMimetype(): string {
			return self::MIMETYPE_FOLDER;
		}

		public function get($path) {
			if (!isset($this->children[$path]) || $this->children[$path]->deleted) {
				throw new NotFoundException($path);
			}
			return $this->children[$path];
		}

		public function nodeExists($path) {
			return isset($this->children[$path]) && !$this->children[$path]->deleted;
		}

		public function newFolder($path) {
			if ($this->nodeExists($path)) {
				throw new RuntimeException('folder exists: ' . $path);
			}
			$folder = new ArchiveServiceTestFolder($path, $this->path . '/' . $path, $this);
			$this->children[$path] = $folder;
			self::$operations[] = 'mkdir:' . $folder->path;
			return $folder;
		}

		public function newFile($path, $content = null) {
			$fullPath = $this->path . '/' . $path;
			$shouldFail = self::$failWritePath === $fullPath;
			if ($shouldFail && !self::$failWriteAfterCreate) {
				self::$failWritePath = null;
				throw new RuntimeException('injected write failure before create: ' . $path);
			}
			if ($this->nodeExists($path)) {
				throw new RuntimeException('file exists: ' . $path);
			}

			$file = new ArchiveServiceTestFile($path, $fullPath, $this);
			$file->content = is_resource($content) ? stream_get_contents($content) : (string)$content;
			$this->children[$path] = $file;
			self::$operations[] = 'write:' . $fullPath . '#id=' . $file->id;
			if ($shouldFail) {
				self::$failWritePath = null;
				throw new RuntimeException('injected write failure after create: ' . $path);
			}
			return $file;
		}

		public function getRelativePath($path) {
			$prefix = rtrim($this->path, '/') . '/';
			return str_starts_with($path, $prefix) ? substr($path, strlen($prefix)) : null;
		}

		public function getOrCreateFolder(string $path, int $maxRetries = 5): Folder {
			if (!$this->nodeExists($path)) {
				return $this->newFolder($path);
			}
			$folder = $this->get($path);
			if (!$folder instanceof Folder) {
				throw new RuntimeException('not a folder: ' . $path);
			}
			return $folder;
		}

		public function getFullPath($path) {
			return $this->path . '/' . $path;
		}
		public function isSubNode($node) {
			return false;
		}
		public function search($query) {
			return [];
		}
		public function searchByMime($mimetype) {
			return [];
		}
		public function searchByTag($tag, $userId) {
			return [];
		}
		public function searchBySystemTag(string $tagName, string $userId, int $limit = 0, int $offset = 0): array {
			return [];
		}
		public function getById($id) {
			return [];
		}
		public function getFirstNodeById(int $id): ?Node {
			return null;
		}
		public function getFreeSpace() {
			return 1073741824;
		}
		public function getNonExistingName($filename) {
			return $filename;
		}
		public function getRecent($limit, $offset = 0) {
			return [];
		}
		public function verifyPath($fileName, $readonly = false): void {
		}
	}

	class ArchiveServiceTestFile extends ArchiveServiceTestNode implements File {
		public static ?string $failMovePath = null;
		public static bool $failMoveAfterPublish = false;
		/** @var null|callable(ArchiveServiceTestFile, string): void */
		public static $beforeMove = null;

		public function getContent() {
			return $this->content;
		}
		public function putContent($data) {
			$this->content = is_resource($data) ? stream_get_contents($data) : (string)$data;
		}
		public function getMimeType(): string {
			return 'text/plain';
		}

		public function fopen($mode) {
			$stream = fopen('php://temp', 'r+');
			fwrite($stream, $this->content);
			rewind($stream);
			return $stream;
		}

		public function hash($type, $raw = false) {
			return hash($type, $this->content, $raw);
		}

		public function move($targetPath) {
			self::$operations[] = 'move:' . $this->path . '->' . $targetPath;
			if (self::$beforeMove !== null) {
				$callback = self::$beforeMove;
				self::$beforeMove = null;
				$callback($this, $targetPath);
			}
			if (self::$failMovePath === $targetPath && !self::$failMoveAfterPublish) {
				self::$failMovePath = null;
				throw new RuntimeException('injected move failure before publish');
			}

			$targetParent = ArchiveServiceTestNode::folderAt(dirname($targetPath));
			$targetName = basename($targetPath);
			if (!$targetParent instanceof ArchiveServiceTestFolder) {
				throw new RuntimeException('target parent not found: ' . $targetPath);
			}
			if ($targetParent->nodeExists($targetName)) {
				throw new RuntimeException('move target already exists: ' . $targetPath);
			}
			if ($this->parent === null) {
				throw new RuntimeException('source parent not found');
			}

			// Nextcloud preserves the file ID and may return a different target node.
			$fileId = $this->id;
			$content = $this->content;
			unset($this->parent->children[$this->name]);
			$published = new ArchiveServiceTestFile($targetName, $targetPath, $targetParent);
			$published->id = $fileId;
			$published->content = $content;
			$targetParent->children[$targetName] = $published;
			self::$operations[] = 'publish:' . $targetPath . '#id=' . $fileId;

			if (self::$failMovePath === $targetPath && self::$failMoveAfterPublish) {
				self::$failMovePath = null;
				// If move() throws after rename, its source object retains the old path.
				$this->stale = true;
				throw new RuntimeException('injected move failure after publish');
			}

			$this->path = $targetPath;
			$this->name = $targetName;
			$this->parent = $targetParent;
			return $published;
		}
	}

	class ArchiveServiceTestRoot extends ArchiveServiceTestFolder implements IRootFolder {
		public ArchiveServiceTestFolder $userFolder;

		public function __construct() {
			parent::__construct('', '/root');
			$this->userFolder = new ArchiveServiceTestFolder('user', '/user');
			ArchiveServiceTestNode::$filesystemUserFolder = $this->userFolder;
		}

		public function getUserFolder($userId) {
			return $this->userFolder;
		}
		public function getByIdInPath(int $id, string $path) {
			return [];
		}
		public function getFirstNodeByIdInPath(int $id, string $path): ?Node {
			return null;
		}
		public function getMountsIn(string $mountPoint): array {
			return [];
		}
		public function getNodeFromCacheEntryAndMount(ICacheEntry $cacheEntry, IMountPoint $mountPoint): Node {
			throw new RuntimeException('unused');
		}
		public function getMount(string $mountPoint): IMountPoint {
			throw new RuntimeException('unused');
		}
		public function getAppDataDirectoryName(): string {
			return 'appdata';
		}
	}

	class ArchiveServiceTestSettings extends SettingsService {
		public function __construct() {
		}
		public function get(string $userId): array {
			return ['archive_folder' => '/LLM Chats'];
		}
	}

	class ArchiveServiceTestL10N implements IL10N {
		public function t(string $text, $parameters = []): string {
			return $text;
		}
		public function n(string $text_singular, string $text_plural, int $count, array $parameters = []): string {
			return $count === 1 ? $text_singular : $text_plural;
		}
		public function l(string $type, $data, array $options = []) {
			return '';
		}
		public function getLanguageCode(): string {
			return 'en';
		}
		public function getLocaleCode(): string {
			return 'en_US';
		}
	}

	class ArchiveServiceTestMimeDetector implements IMimeTypeDetector {
		public string $mime = 'image/png';
		/** @var list<string> */
		public array $paths = [];
		public function detectContent(string $path): string {
			$this->paths[] = $path;
			return $this->mime;
		}
		public function detectPath($path) {
			return $this->mime;
		}
		public function detect($path) {
			return $this->mime;
		}
		public function getSecureMimeType($mimeType) {
			return $mimeType;
		}
		public function detectString($data) {
			return $this->mime;
		}
		public function mimeTypeIcon($mimeType) {
			return '';
		}
		public function getAllAliases(): array {
			return [];
		}
		public function getAllMappings(): array {
			return [];
		}
		public function getAllNamings(): array {
			return [];
		}
	}

	class ArchiveServiceTestFilenameValidator implements IFilenameValidator {
		/** @var list<string> */
		public array $validated = [];
		public ?string $reject = null;

		public function isFilenameValid(string $filename): bool {
			try {
				$this->validateFilename($filename);
				return true;
			} catch (InvalidPathException) {
				return false;
			}
		}

		public function validateFilename(string $filename): void {
			$this->validated[] = $filename;
			if ($this->reject === $filename) {
				throw new InvalidPathException('rejected by fixture: ' . $filename);
			}
		}

		public function sanitizeFilename(string $name, ?string $charReplacement = null): string {
			return $name;
		}
	}

	/**
	 * @return array{ArchiveServiceTestRoot, ArchiveServiceTestMimeDetector, ArchiveServiceTestFilenameValidator, ArchiveService}
	 */
	function archiveServiceFixture(): array {
		ArchiveServiceTestNode::$nextId = 1;
		ArchiveServiceTestNode::$operations = [];
		ArchiveServiceTestNode::$filesystemUserFolder = null;
		ArchiveServiceTestFolder::$failWritePath = null;
		ArchiveServiceTestFolder::$failWriteAfterCreate = false;
		ArchiveServiceTestFile::$failMovePath = null;
		ArchiveServiceTestFile::$failMoveAfterPublish = false;
		ArchiveServiceTestFile::$beforeMove = null;
		ArchiveServiceTestRandom::$queue = [];
		ArchiveServiceTestRandom::$calls = 0;

		$root = new ArchiveServiceTestRoot();
		$mime = new ArchiveServiceTestMimeDetector();
		$validator = new ArchiveServiceTestFilenameValidator();
		$service = new ArchiveService($root, new ArchiveServiceTestSettings(), new ArchiveServiceTestL10N(), $mime, $validator);
		return [$root, $mime, $validator, $service];
	}

	function queueArchiveRandom(string ...$values): void {
		ArchiveServiceTestRandom::$queue = array_values(array_map(
			static fn (string $value): string => hex2bin($value),
			$values
		));
	}

	/** @return array{name: string, tmp_name: string, error: int, size: int, type: string} */
	function archiveUpload(string $path, string $name, ?int $declaredSize = null): array {
		return [
			'name' => $name,
			'tmp_name' => $path,
			'error' => UPLOAD_ERR_OK,
			'size' => $declaredSize ?? filesize($path),
			'type' => 'application/octet-stream',
		];
	}

	function archiveJson(string $attachmentPath, ?string $secondAttachmentPath = null): string {
		$attachments = [[
			'name' => 'photo',
			'path' => $attachmentPath,
			'kind' => 'image',
			'mime' => 'image/webp',
		]];
		if ($secondAttachmentPath !== null) {
			$attachments[] = [
				'name' => 'second',
				'path' => $secondAttachmentPath,
				'kind' => 'image',
				'mime' => 'image/png',
			];
		}
		return json_encode([
			'format' => 'llmchat',
			'version' => 1,
			'created_at' => '2026-01-02T03:04:05.000Z',
			'messages' => [
				[
					'role' => 'user',
					'content' => 'before ' . $attachmentPath,
					'attachments' => $attachments,
				],
				['role' => 'assistant', 'content' => 'after ' . $attachmentPath],
			],
		], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
	}

	/**
	 * @return array{title?: mixed, content?: mixed, created_at?: mixed, slug?: mixed, attachment_count?: mixed, files?: mixed}
	 */
	function multipartArchiveData(string $uploadPath, string $name = '01.png'): array {
		return [
			'title' => 'ignored',
			'content' => archiveJson('client.attachments/' . $name),
			'created_at' => '2026-01-02T03:04:05.000Z',
			'slug' => 'client',
			'attachment_count' => 1,
			'files' => [archiveUpload($uploadPath, $name)],
		];
	}

	function archiveYear(ArchiveServiceTestRoot $root): ArchiveServiceTestFolder {
		$archive = $root->userFolder->newFolder('LLM Chats');
		assert($archive instanceof ArchiveServiceTestFolder);
		$year = $archive->newFolder('2026');
		assert($year instanceof ArchiveServiceTestFolder);
		$year->newFile('keep.txt', 'keep');
		ArchiveServiceTestNode::$operations = [];
		return $year;
	}

	function archiveFile(ArchiveServiceTestFolder $folder, string $name): ArchiveServiceTestFile {
		$node = $folder->get($name);
		if (!$node instanceof ArchiveServiceTestFile) {
			throw new RuntimeException('not a fake file: ' . $folder->path . '/' . $name);
		}
		return $node;
	}

	function archiveFolder(ArchiveServiceTestFolder $folder, string $name): ArchiveServiceTestFolder {
		$node = $folder->get($name);
		if (!$node instanceof ArchiveServiceTestFolder) {
			throw new RuntimeException('not a fake folder: ' . $folder->path . '/' . $name);
		}
		return $node;
	}

	function checkArchive(bool $condition, string $message): void {
		if (!$condition) {
			throw new RuntimeException($message);
		}
	}

	function expectArchiveBadRequest(callable $callback): BadRequestException {
		try {
			$callback();
		} catch (BadRequestException $e) {
			return $e;
		}
		throw new RuntimeException('expected BadRequestException, none thrown');
	}

	function expectArchiveWriteFailure(callable $callback, string $message): void {
		try {
			$callback();
		} catch (RuntimeException $e) {
			checkArchive($e->getMessage() === $message, 'unexpected exception: ' . $e->getMessage());
			return;
		}
		throw new RuntimeException('expected write/move failure, none thrown');
	}

	function checkArchiveRollback(ArchiveServiceTestFolder $year, string $finalName): void {
		checkArchive(archiveFile($year, 'keep.txt')->content === 'keep', 'preexisting keep.txt changed');
		checkArchive(!$year->nodeExists($finalName), 'final archive remains after rollback');
		$sidecar = substr($finalName, 0, -strlen('.llmchat')) . '.attachments';
		checkArchive(!$year->nodeExists($sidecar), 'sidecar remains after rollback');
		checkArchive(count($year->getDirectoryListing()) === 1, 'unexpected nodes remain in year folder');
	}

	function archiveOperationIndex(string $prefix): int|false {
		foreach (ArchiveServiceTestNode::$operations as $index => $operation) {
			if (str_starts_with($operation, $prefix)) {
				return $index;
			}
		}
		return false;
	}

	$failures = 0;
	$tests = 0;
	function runArchiveTest(string $name, callable $test): void {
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

	$tempDir = sys_get_temp_dir() . '/llmchat-archive-service-test-' . getmypid() . '-' . bin2hex(random_bytes(4));
	if (!mkdir($tempDir, 0700, true) && !is_dir($tempDir)) {
		throw new RuntimeException('could not create temp directory: ' . $tempDir);
	}
	$cleanupTemp = static function () use ($tempDir): void {
		$paths = glob($tempDir . '/*');
		foreach ($paths === false ? [] : $paths as $path) {
			if (is_file($path)) {
				unlink($path);
			}
		}
		if (is_dir($tempDir)) {
			rmdir($tempDir);
		}
	};
	register_shutdown_function($cleanupTemp);
	$uploadPath = $tempDir . '/upload.bin';
	file_put_contents($uploadPath, 'actual-image-bytes');

	runArchiveTest('plain JSON accepts missing, null and zero attachment_count', static function (): void {
		foreach (['missing' => null, 'null' => null, 'zero' => 0] as $case => $count) {
			[$root, $mime, $validator, $service] = archiveServiceFixture();
			$content = '{"format":"llmchat","version":1,"created_at":"2026-01-02T03:04:05.000Z","messages":[{"role":"user","content":"question"},{"role":"assistant","content":"answer"}]}';
			$data = [
				'title' => 'Hello World',
				'content' => $content,
				'created_at' => '2026-01-02T03:04:05.000Z',
			];
			if ($case !== 'missing') {
				$data['attachment_count'] = $count;
			}

			$result = $service->store('u', $data);
			checkArchive($result['name'] === '2026-01-02-hello-world.llmchat', "$case: historical filename changed");
			$archive = archiveFolder($root->userFolder, 'LLM Chats');
			$year = archiveFolder($archive, '2026');
			checkArchive(archiveFile($year, $result['name'])->content === $content . "\n", "$case: archive changed");
			checkArchive(count($year->getDirectoryListing()) === 1, "$case: unexpected sidecar");
			checkArchive(ArchiveServiceTestRandom::$calls === 0, "$case: random suffix used");
			checkArchive(in_array($result['name'], $validator->validated, true), "$case: validator not called");
		}
	});

	runArchiveTest('invalid archive JSON is rejected before writes', static function (): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$data = [
			'title' => 'Hello World',
			'content' => '{not json',
			'created_at' => '2026-01-02T03:04:05.000Z',
		];
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		$data['content'] = '{"format":"llmchat","version":1,"created_at":"2026-01-02T03:04:05.000Z","messages":[]}';
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		$data['content'] = '{"format":"llmchat","version":1,"created_at":"2026-01-02T03:04:05.000Z","messages":[{"role":"user","content":""}]}';
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		$data['content'] = '{"format":"llmchat","version":1,"created_at":"tomorrow","messages":[{"role":"user","content":"x"}]}';
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		$data['content'] = archiveJson('client.attachments/01.png');
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		checkArchive(!$root->userFolder->nodeExists('LLM Chats'), 'invalid JSON wrote folders');
	});

	runArchiveTest('multipart references must match the uploaded files', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		queueArchiveRandom('0123456789ab');
		$data = multipartArchiveData($uploadPath);
		$data['content'] = archiveJson('client.attachments/missing.png');
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		checkArchive(!$year->nodeExists('client-0123456789ab.llmchat'), 'mismatched archive was published');
		checkArchive(!$year->nodeExists('client-0123456789ab.attachments'), 'mismatched sidecar remains');
	});

	runArchiveTest('attachment kind must match the detected MIME', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		$mime->mime = 'text/plain';
		queueArchiveRandom('0123456789ab');
		expectArchiveBadRequest(static fn () => $service->store('u', multipartArchiveData($uploadPath)));
		checkArchive(!$year->nodeExists('client-0123456789ab.llmchat'), 'MIME-mismatched archive was published');
		checkArchive(!$year->nodeExists('client-0123456789ab.attachments'), 'MIME-mismatched sidecar remains');
	});

	runArchiveTest('multipart layout, staged move, path rewrite and MIME extension correction', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		$mime->mime = 'image/jpeg; charset=binary';
		queueArchiveRandom('0123456789ab');
		$data = multipartArchiveData($uploadPath, '01-photo.webp');
		$data['content'] = archiveJson('client.attachments/01-photo.webp');
		// Use PHP's actual repeated files[] upload shape, not just a normalized list.
		$data['files'] = [
			'name' => ['01-photo.webp'],
			'type' => ['application/octet-stream'],
			'tmp_name' => [$uploadPath],
			'error' => [UPLOAD_ERR_OK],
			'size' => [filesize($uploadPath)],
		];

		$result = $service->store('u', $data);
		$finalName = 'client-0123456789ab.llmchat';
		$sidecarName = 'client-0123456789ab.attachments';
		checkArchive($result['name'] === $finalName, 'unexpected random final name');
		checkArchive($result['path'] === 'LLM Chats/2026/' . $finalName, 'unexpected result path');
		$archive = archiveFile($year, $finalName);
		$document = json_decode($archive->content, true, flags: JSON_THROW_ON_ERROR);
		checkArchive($document['messages'][0]['attachments'][0]['path'] === 'client-0123456789ab.attachments/01-photo.jpg', 'archive path mismatch');
		checkArchive($document['messages'][0]['attachments'][0]['mime'] === 'image/jpeg', 'archive MIME metadata mismatch');
		checkArchive($document['messages'][0]['content'] === 'before client.attachments/01-photo.webp', 'message text was rewritten');
		checkArchive($document['messages'][1]['content'] === 'after client.attachments/01-photo.webp', 'answer text was rewritten');
		checkArchive($result['file_id'] === $archive->getId(), 'result file ID mismatch');
		$sidecar = archiveFolder($year, $sidecarName);
		checkArchive(archiveFile($sidecar, '01-photo.jpg')->content === 'actual-image-bytes', 'attachment bytes changed');
		checkArchive(count($sidecar->getDirectoryListing()) === 1, 'staged archive or extra file remains');
		checkArchive(!$sidecar->nodeExists('.llmchat-archive.llmchat'), 'staged archive was not moved');
		checkArchive(archiveFile($year, 'keep.txt')->content === 'keep', 'preexisting data changed');
		checkArchive($mime->paths === [$uploadPath], 'content MIME detector calls mismatch');
		foreach (['01-photo.jpg', $finalName, $sidecarName] as $name) {
			checkArchive(in_array($name, $validator->validated, true), 'validator missed ' . $name);
		}

		$base = '/user/LLM Chats/2026/';
		$attachmentWrite = archiveOperationIndex('write:' . $base . $sidecarName . '/01-photo.jpg#id=');
		$stageWrite = archiveOperationIndex('write:' . $base . $sidecarName . '/.llmchat-archive.llmchat#id=');
		$move = archiveOperationIndex('move:' . $base . $sidecarName . '/.llmchat-archive.llmchat->' . $base . $finalName);
		checkArchive($attachmentWrite !== false && $stageWrite !== false && $move !== false, 'write/stage/move operation missing');
		checkArchive($attachmentWrite < $stageWrite && $stageWrite < $move, 'wrong attachment/stage/move order');
		checkArchive(archiveOperationIndex('write:' . $base . $finalName . '#id=') === false, 'final archive was written directly');
	});

	runArchiveTest('attachment_count must be an integer and exactly match uploads', static function () use ($uploadPath): void {
		foreach ([2, '1', null, 'missing'] as $count) {
			[$root, $mime, $validator, $service] = archiveServiceFixture();
			$data = multipartArchiveData($uploadPath);
			if ($count === 'missing') {
				unset($data['attachment_count']);
			} else {
				$data['attachment_count'] = $count;
			}
			expectArchiveBadRequest(static fn () => $service->store('u', $data));
			checkArchive(!$root->userFolder->nodeExists('LLM Chats'), 'count mismatch wrote folders');
		}
	});

	runArchiveTest('10 MiB limit accepts the declared boundary and rejects one byte over', static function () use ($uploadPath, $tempDir): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		queueArchiveRandom('0123456789ab');
		$data = multipartArchiveData($uploadPath);
		$data['files'] = [archiveUpload($uploadPath, '01.png', 10485760)];
		$result = $service->store('u', $data);
		checkArchive($year->nodeExists($result['name']), 'exact declared 10 MiB boundary was rejected');

		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$data = multipartArchiveData($uploadPath);
		$data['files'] = [archiveUpload($uploadPath, '01.png', 10485761)];
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		checkArchive(!$root->userFolder->nodeExists('LLM Chats'), 'declared size over 10 MiB wrote folders');

		// A sparse file checks the actual-size boundary without writing 10 MiB of data.
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$largePath = $tempDir . '/sparse-over-limit.bin';
		$handle = fopen($largePath, 'wb');
		checkArchive(is_resource($handle), 'could not create sparse upload');
		checkArchive(ftruncate($handle, 10485761), 'could not size sparse upload');
		fclose($handle);
		clearstatcache(true, $largePath);
		$data = multipartArchiveData($largePath);
		expectArchiveBadRequest(static fn () => $service->store('u', $data));
		checkArchive(!$root->userFolder->nodeExists('LLM Chats'), 'actual size over 10 MiB wrote folders');
	});

	runArchiveTest('invalid filename and actual MIME are rejected before writes', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$validator->reject = '01-blocked.png';
		$e = expectArchiveBadRequest(static fn () => $service->store('u', multipartArchiveData($uploadPath, '01-blocked.png')));
		checkArchive(str_contains($e->getMessage(), 'invalid attachment filename'), 'validator error not wrapped');
		checkArchive($e->getPrevious() instanceof InvalidPathException, 'validator exception not preserved');
		checkArchive(!$root->userFolder->nodeExists('LLM Chats'), 'invalid filename wrote folders');

		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$mime->mime = 'application/octet-stream';
		$e = expectArchiveBadRequest(static fn () => $service->store('u', multipartArchiveData($uploadPath)));
		checkArchive(str_contains($e->getMessage(), 'content type is not allowed'), 'unexpected MIME error');
		checkArchive(!$root->userFolder->nodeExists('LLM Chats'), 'invalid MIME wrote folders');
	});

	runArchiveTest('random suffix retries collisions without touching existing nodes', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		$year->newFile('client-aaaaaaaaaaaa.llmchat', 'preexisting archive');
		$year->newFile('client-bbbbbbbbbbbb.md', 'preexisting markdown');
		$existing = $year->newFolder('client-bbbbbbbbbbbb.attachments');
		assert($existing instanceof ArchiveServiceTestFolder);
		$existing->newFile('keep.txt', 'preexisting sidecar data');
		queueArchiveRandom('aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc');

		$result = $service->store('u', multipartArchiveData($uploadPath));
		checkArchive($result['name'] === 'client-cccccccccccc.llmchat', 'collision retry failed');
		checkArchive(ArchiveServiceTestRandom::$calls === 3, 'random attempt count mismatch');
		checkArchive(archiveFile($year, 'client-aaaaaaaaaaaa.llmchat')->content === 'preexisting archive', 'archive collision victim changed');
		checkArchive(!$year->nodeExists('client-aaaaaaaaaaaa.attachments'), 'sidecar created at archive collision');
		checkArchive(!$year->nodeExists('client-bbbbbbbbbbbb.llmchat'), 'archive created at sidecar collision');
		checkArchive(archiveFile($year, 'client-bbbbbbbbbbbb.md')->content === 'preexisting markdown', 'old Markdown archive changed');
		$existing = archiveFolder($year, 'client-bbbbbbbbbbbb.attachments');
		checkArchive(archiveFile($existing, 'keep.txt')->content === 'preexisting sidecar data', 'sidecar collision victim changed');
		$created = archiveFolder($year, 'client-cccccccccccc.attachments');
		checkArchive(archiveFile($created, '01.png')->content === 'actual-image-bytes', 'free suffix archive incomplete');
	});

	runArchiveTest('rollback removes attachment written before an injected failure', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		queueArchiveRandom('0123456789ab');
		$data = multipartArchiveData($uploadPath);
		$data['content'] = archiveJson('client.attachments/01.png', 'client.attachments/02.png');
		$data['files'] = [archiveUpload($uploadPath, '01.png'), archiveUpload($uploadPath, '02.png')];
		$data['attachment_count'] = 2;
		ArchiveServiceTestFolder::$failWritePath = '/user/LLM Chats/2026/client-0123456789ab.attachments/02.png';
		ArchiveServiceTestFolder::$failWriteAfterCreate = true;

		expectArchiveWriteFailure(static fn () => $service->store('u', $data), 'injected write failure after create: 02.png');
		checkArchiveRollback($year, 'client-0123456789ab.llmchat');
		checkArchive(archiveOperationIndex('delete:/user/LLM Chats/2026/client-0123456789ab.attachments/02.png#id=') !== false, 'untracked partial attachment was not removed');
	});

	runArchiveTest('rollback removes staged archive written before an injected failure', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		queueArchiveRandom('0123456789ab');
		ArchiveServiceTestFolder::$failWritePath = '/user/LLM Chats/2026/client-0123456789ab.attachments/.llmchat-archive.llmchat';
		ArchiveServiceTestFolder::$failWriteAfterCreate = true;

		expectArchiveWriteFailure(static fn () => $service->store('u', multipartArchiveData($uploadPath)), 'injected write failure after create: .llmchat-archive.llmchat');
		checkArchiveRollback($year, 'client-0123456789ab.llmchat');
	});

	runArchiveTest('rollback handles move failure before publish', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		queueArchiveRandom('0123456789ab');
		ArchiveServiceTestFile::$failMovePath = '/user/LLM Chats/2026/client-0123456789ab.llmchat';
		ArchiveServiceTestFile::$failMoveAfterPublish = false;

		expectArchiveWriteFailure(static fn () => $service->store('u', multipartArchiveData($uploadPath)), 'injected move failure before publish');
		checkArchiveRollback($year, 'client-0123456789ab.llmchat');
	});

	runArchiveTest('rollback removes published archive when move throws afterwards', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		queueArchiveRandom('0123456789ab');
		ArchiveServiceTestFile::$failMovePath = '/user/LLM Chats/2026/client-0123456789ab.llmchat';
		ArchiveServiceTestFile::$failMoveAfterPublish = true;

		expectArchiveWriteFailure(static fn () => $service->store('u', multipartArchiveData($uploadPath)), 'injected move failure after publish');
		checkArchiveRollback($year, 'client-0123456789ab.llmchat');
		$deletes = array_values(array_filter(
			ArchiveServiceTestNode::$operations,
			static fn (string $operation): bool => str_starts_with($operation, 'delete:/user/LLM Chats/2026/client-0123456789ab.llmchat#id=')
		));
		checkArchive(count($deletes) === 1, 'published target was not deleted exactly once');
	});

	runArchiveTest('move target race preserves a foreign archive file', static function () use ($uploadPath): void {
		[$root, $mime, $validator, $service] = archiveServiceFixture();
		$year = archiveYear($root);
		queueArchiveRandom('0123456789ab');
		$racerId = null;
		ArchiveServiceTestFile::$beforeMove = static function (ArchiveServiceTestFile $source, string $targetPath) use ($year, &$racerId): void {
			$racer = $year->newFile(basename($targetPath), 'preexisting racer');
			$racerId = $racer->getId();
			checkArchive($racerId !== $source->getId(), 'race fixture IDs unexpectedly match');
		};

		expectArchiveWriteFailure(
			static fn () => $service->store('u', multipartArchiveData($uploadPath)),
			'move target already exists: /user/LLM Chats/2026/client-0123456789ab.llmchat'
		);
		$foreign = archiveFile($year, 'client-0123456789ab.llmchat');
		checkArchive($foreign->getId() === $racerId, 'foreign target identity changed');
		checkArchive($foreign->content === 'preexisting racer', 'foreign target content changed');
		checkArchive(archiveFile($year, 'keep.txt')->content === 'keep', 'preexisting keep.txt changed');
		checkArchive(!$year->nodeExists('client-0123456789ab.attachments'), 'new sidecar remains after move collision');
		checkArchive(archiveOperationIndex('delete:/user/LLM Chats/2026/client-0123456789ab.llmchat#id=') === false, 'rollback deleted foreign target');
	});

	$cleanupTemp();
	echo "summary: $tests tests, $failures failures\n";
	exit($failures === 0 ? 0 : 1);
}
