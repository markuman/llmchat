/**
 * Versioned, JSON-based .llmchat archives.
 *
 * The main file contains the conversation and attachment metadata. Binary
 * attachments stay in the sibling .attachments/ directory, as they did with
 * the old Markdown archives; this keeps large files out of the JSON document.
 * Rendered PDF page scans are derived data and are not duplicated; the original
 * PDF, extracted text and coverage metadata are preserved.
 */

export const ARCHIVE_FORMAT = 'llmchat'
export const ARCHIVE_VERSION = 1
export const MAX_ARCHIVE_BYTES = 104857600
export const MAX_ARCHIVE_ATTACHMENT_BYTES = 10485760
export const MAX_ARCHIVE_TOTAL_BYTES = 104857600
export const MAX_ARCHIVE_ATTACHMENTS = 100

const TRANSLITERATION = {
	ä: 'ae',
	ö: 'oe',
	ü: 'ue',
	ß: 'ss',
	à: 'a',
	á: 'a',
	â: 'a',
	ã: 'a',
	å: 'a',
	è: 'e',
	é: 'e',
	ê: 'e',
	ë: 'e',
	ì: 'i',
	í: 'i',
	î: 'i',
	ï: 'i',
	ò: 'o',
	ó: 'o',
	ô: 'o',
	õ: 'o',
	ù: 'u',
	ú: 'u',
	û: 'u',
	ñ: 'n',
	ç: 'c',
}

const ATTACHMENT_METADATA = ['text', 'pages', 'truncated', 'scan_coverage', 'w', 'h']
const ATTACHMENT_KINDS = new Set(['image', 'pdf', 'text'])
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function slugify(title) {
	let slug = String(title ?? '').toLowerCase()
	slug = slug.replace(/[äöüßàáâãåèéêëìíîïòóôõùúûñç]/g, (character) => TRANSLITERATION[character])
	slug = slug.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
	return slug || 'chat'
}

/** Client counterpart of the server's date-title archive slug. */
export function archiveSlug(title, createdAt) {
	const date = new Date(createdAt ?? Date.now())
	const day = Number.isNaN(date.getTime()) ? new Date() : date
	return `${day.toISOString().slice(0, 10)}-${slugify(title)}`.slice(0, 180)
}

/** Keep client links and the server's upload sanitising identical. */
function archiveFilename(name) {
	const clean = String(name ?? '').replace(/[^A-Za-z0-9._-]+/g, '_')
	return (clean && clean !== '.' && clean !== '..' ? clean : 'datei').slice(0, 250)
}

function metadataFrom(record) {
	const metadata = {}
	for (const key of ATTACHMENT_METADATA) {
		if (record[key] !== undefined) {
			metadata[key] = record[key]
		}
	}
	return metadata
}

/**
 * Serializes the visible conversation. Profile, model configuration, system
 * prompts, tool logs and API keys are deliberately not part of an archive.
 * Referenced records get an archive_name so the caller can upload exactly
 * those Blobs beside the main file.
 *
 * @param {Array<object>} messages stored messages
 * @param {Array<object>} attachments stored attachment records
 * @param {object} options archive metadata
 * @return {string} JSON for the .llmchat file, or an empty string for no messages
 */
export function archiveChat(messages, attachments = [], { title = '', createdAt = Date.now(), slug = 'chat' } = {}) {
	let attachmentNumber = 0
	const byId = new Map(attachments.map((attachment) => [attachment.id, attachment]))
	const archivedMessages = []

	for (const message of messages) {
		const content = String(message.content ?? '')
		const ids = Array.isArray(message.attachments) ? message.attachments : []
		const records = ids.map((id) => byId.get(id)).filter(Boolean)
		if (!message.pending && ['user', 'assistant'].includes(message.role) && records.length !== ids.length) {
			throw new Error('ein anhang ist nicht mehr lokal verfügbar; archivierung abgebrochen')
		}
		if (message.pending || (content === '' && records.length === 0) || !['user', 'assistant'].includes(message.role)) {
			continue
		}

		const archivedAttachments = records.map((record) => {
			const number = String(++attachmentNumber).padStart(2, '0')
			record.archive_name = `${number}-${archiveFilename(record.name)}`.slice(0, 250)
			return {
				name: String(record.name ?? 'datei'),
				path: `${slug}.attachments/${record.archive_name}`,
				kind: record.kind,
				mime: record.mime,
				...metadataFrom(record),
			}
		})
		const archived = {
			role: message.role,
			content,
			ts: Number.isFinite(message.ts) ? message.ts : null,
			...(typeof message.reasoning === 'string' && message.reasoning !== '' ? { reasoning: message.reasoning } : {}),
			...(typeof message.model === 'string' && message.model !== '' ? { model: message.model } : {}),
			...(archivedAttachments.length > 0 ? { attachments: archivedAttachments } : {}),
		}
		archivedMessages.push(archived)
	}

	if (archivedMessages.length === 0) {
		return ''
	}
	const date = new Date(createdAt ?? Date.now())
	const created = Number.isNaN(date.getTime()) ? new Date() : date
	return JSON.stringify({
		format: ARCHIVE_FORMAT,
		version: ARCHIVE_VERSION,
		title: String(title ?? '').slice(0, 200),
		created_at: created.toISOString(),
		messages: archivedMessages,
	}, null, 2) + '\n'
}

function invalidArchive(detail) {
	return new Error(`invalid .llmchat archive: ${detail}`)
}

function parseAttachment(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw invalidArchive('attachment must be an object')
	}
	if (typeof raw.name !== 'string' || typeof raw.path !== 'string' || !ATTACHMENT_KINDS.has(raw.kind)) {
		throw invalidArchive('attachment needs a name, path and supported kind')
	}
	const segments = raw.path.split('/')
	if (raw.path === '' || raw.path.startsWith('/') || raw.path.includes('\\')
		|| segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
		throw invalidArchive('attachment path must be a safe relative path')
	}
	if (raw.mime !== undefined && (typeof raw.mime !== 'string' || /[\0\r\n]/.test(raw.mime))) {
		throw invalidArchive('attachment MIME type is invalid')
	}

	const attachment = {
		name: raw.name.slice(0, 250) || 'datei',
		path: raw.path,
		kind: raw.kind,
		mime: raw.mime ?? '',
	}
	if (typeof raw.text === 'string') {
		attachment.text = raw.text
	}
	if (Number.isInteger(raw.pages) && raw.pages > 0) {
		attachment.pages = raw.pages
	}
	if (typeof raw.truncated === 'boolean') {
		attachment.truncated = raw.truncated
	}
	if (raw.scan_coverage && typeof raw.scan_coverage === 'object' && !Array.isArray(raw.scan_coverage)) {
		attachment.scan_coverage = raw.scan_coverage
	}
	for (const key of ['w', 'h']) {
		if (Number.isFinite(raw[key]) && raw[key] > 0) {
			attachment[key] = raw[key]
		}
	}
	return attachment
}

/**
 * Parses and validates the main JSON document without doing any network I/O.
 *
 * @param {string} content main file contents
 * @return {object} normalized archive data
 */
export function parseArchive(content) {
	let data
	try {
		data = JSON.parse(String(content))
	} catch {
		throw invalidArchive('expected JSON')
	}
	if (!data || typeof data !== 'object' || Array.isArray(data)
		|| data.format !== ARCHIVE_FORMAT || data.version !== ARCHIVE_VERSION
		|| !Array.isArray(data.messages) || data.messages.length === 0) {
		throw invalidArchive('unsupported format, version or message list')
	}
	const createdAt = typeof data.created_at === 'string' ? Date.parse(data.created_at) : NaN
	if (typeof data.created_at !== 'string' || !ISO_DATE.test(data.created_at)
		|| !Number.isFinite(createdAt) || new Date(createdAt).toISOString() !== data.created_at) {
		throw invalidArchive('created_at must be a canonical ISO date')
	}

	let attachmentCount = 0
	const messages = data.messages.map((message, index) => {
		if (!message || typeof message !== 'object' || Array.isArray(message)
			|| !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') {
			throw invalidArchive(`invalid message at index ${index}`)
		}
		if (message.attachments !== undefined && !Array.isArray(message.attachments)) {
			throw invalidArchive(`invalid attachments at message ${index}`)
		}
		const attachments = (message.attachments ?? []).map(parseAttachment)
		if (message.content === '' && attachments.length === 0) {
			throw invalidArchive(`empty message at index ${index}`)
		}
		attachmentCount += attachments.length
		if (attachmentCount > MAX_ARCHIVE_ATTACHMENTS) {
			throw invalidArchive(`more than ${MAX_ARCHIVE_ATTACHMENTS} attachments`)
		}
		return {
			role: message.role,
			content: message.content,
			ts: Number.isFinite(message.ts) ? message.ts : null,
			...(typeof message.reasoning === 'string' ? { reasoning: message.reasoning } : {}),
			...(typeof message.model === 'string' ? { model: message.model } : {}),
			attachments,
		}
	})

	return {
		title: typeof data.title === 'string' ? data.title.slice(0, 200) : '',
		createdAt,
		messages,
	}
}

function archivePath(path, relativePath) {
	const segments = String(path ?? '').split('/').filter(Boolean)
	const filename = segments.pop() ?? ''
	if (!filename.toLowerCase().endsWith('.llmchat')) {
		throw invalidArchive('the main file must have a .llmchat extension')
	}
	const sidecar = `${filename.slice(0, -'.llmchat'.length)}.attachments`
	const parts = relativePath.split('/')
	if (parts.length !== 2 || parts[0] !== sidecar || parts[1] === ''
		|| parts[1] === '.' || parts[1] === '..') {
		throw invalidArchive(`attachment path must be inside ${sidecar}`)
	}
	return [...segments, sidecar, parts[1]].join('/')
}

function defaultMime(kind) {
	return kind === 'image' ? 'image/png' : kind === 'pdf' ? 'application/pdf' : 'text/plain'
}

function importedMime(descriptor, uploaded) {
	const detected = String(uploaded.mime ?? '').split(';')[0].trim().toLowerCase()
	// The server may correct an image extension after inspecting its bytes.
	// A specific detected type wins so a kind/MIME contradiction is visible;
	// generic octet-stream carries no useful information and falls back to JSON.
	if (detected !== '' && detected !== 'application/octet-stream') {
		return detected
	}
	return descriptor.mime || detected || defaultMime(descriptor.kind)
}

function mimeMatchesKind(kind, mime) {
	if (kind === 'image') {
		return mime.startsWith('image/')
	}
	if (kind === 'pdf') {
		return mime === 'application/pdf'
	}
	return !mime.startsWith('image/') && mime !== 'application/pdf'
}

/**
 * Reads an archive and its available attachments through the injected DAV
 * reader. A missing sidecar does not destroy the conversation: those
 * attachments are omitted and reported in warnings instead.
 *
 * @param {string} path main file relative to the user's home
 * @param {function(string, object): Promise<object>} readFile DAV reader
 * @return {Promise<object>} normalized messages with Blob attachments and warnings
 */
export async function loadArchive(path, readFile) {
	if (!String(path ?? '').toLowerCase().endsWith('.llmchat')) {
		throw invalidArchive('the main file must have a .llmchat extension')
	}
	const main = await readFile(path, { maxBytes: MAX_ARCHIVE_BYTES })
	if (main.error) {
		throw new Error(main.error)
	}
	if (!main.bytes || main.bytes.byteLength === 0) {
		throw invalidArchive('the main file is empty')
	}
	const parsed = parseArchive(new TextDecoder('utf-8', { fatal: false }).decode(main.bytes))
	const warnings = []
	let totalBytes = 0
	const messages = []

	for (const message of parsed.messages) {
		const attachments = []
		for (const descriptor of message.attachments) {
			const sourcePath = archivePath(path, descriptor.path)
			let uploaded
			try {
				uploaded = await readFile(sourcePath, {
					maxBytes: MAX_ARCHIVE_ATTACHMENT_BYTES,
				})
			} catch (error) {
				warnings.push(`${descriptor.name}: ${error.message}`)
				continue
			}
			if (uploaded.error || !uploaded.bytes || uploaded.bytes.byteLength === 0) {
				warnings.push(`${descriptor.name}: ${uploaded.error ?? 'file is empty'}`)
				continue
			}
			const size = uploaded.bytes.byteLength
			totalBytes += size
			if (totalBytes > MAX_ARCHIVE_TOTAL_BYTES) {
				throw invalidArchive('attachments exceed the 100 MB total limit')
			}
			const mime = importedMime(descriptor, uploaded)
			if (!mimeMatchesKind(descriptor.kind, mime)) {
				throw invalidArchive(`attachment kind/MIME mismatch: ${descriptor.name}`)
			}
			const metadata = { ...descriptor }
			delete metadata.path
			const attachment = {
				...metadata,
				mime,
				bytes: new Blob([uploaded.bytes], { type: mime }),
			}
			if (attachment.kind === 'text' && typeof attachment.text !== 'string') {
				attachment.text = new TextDecoder('utf-8', { fatal: false }).decode(uploaded.bytes)
			}
			const renderedPages = attachment.scan_coverage?.rendered_pages
			if (attachment.kind === 'pdf' && Array.isArray(renderedPages) && renderedPages.length > 0) {
				warnings.push(`${descriptor.name}: rendered PDF page images are not included in the archive`)
			}
			attachments.push(attachment)
		}
		messages.push({
			...message,
			// An attachment-only turn must not turn into an empty user message
			// that a strict LLM backend would reject on the next send.
			content: message.content === '' && message.attachments.length > 0 && attachments.length === 0
				? '[attachment could not be imported]'
				: message.content,
			attachments,
		})
	}

	return { ...parsed, messages, warnings }
}
