/**
 * Prepares direct user attachments once, when they are added to the composer.
 * Only the resulting Blobs are persisted; original phone-image metadata never
 * reaches IndexedDB or the model for JPEG/WebP inputs.
 */

export const MAX_ATTACHMENTS = 5
export const MAX_ATTACHMENT_BYTES = 10485760
export const MAX_TEXT_BYTES = 200 * 1024
export const PDF_SCAN_PAGES = 3

const IMAGE_MIMES = new Set([
	'image/png',
	'image/jpeg',
	'image/jpg',
	'image/webp',
	'image/gif',
])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
const TEXT_MIMES = new Set([
	'application/json',
	'application/ld+json',
	'application/ndjson',
	'application/x-ndjson',
	'application/javascript',
	'application/x-javascript',
	'application/xml',
	'application/sql',
	'application/yaml',
	'application/x-yaml',
	'application/toml',
	'application/x-toml',
	'application/x-sh',
	'application/x-shellscript',
	'application/x-python',
	'application/x-httpd-php',
])
const TEXT_EXTENSIONS = new Set([
	'txt',
	'text',
	'md',
	'markdown',
	'csv',
	'json',
	'jsonl',
	'ndjson',
	'log',
	'xml',
	'html',
	'htm',
	'css',
	'scss',
	'sass',
	'less',
	'js',
	'mjs',
	'cjs',
	'jsx',
	'ts',
	'tsx',
	'vue',
	'svelte',
	'py',
	'rb',
	'php',
	'java',
	'c',
	'h',
	'cc',
	'cpp',
	'cxx',
	'hpp',
	'cs',
	'go',
	'rs',
	'swift',
	'kt',
	'kts',
	'sh',
	'bash',
	'zsh',
	'fish',
	'ps1',
	'sql',
	'yml',
	'yaml',
	'toml',
	'ini',
	'cfg',
	'conf',
	'lua',
	'r',
	'pl',
	'pm',
	'dart',
	'ex',
	'exs',
	'erl',
	'hs',
	'scala',
	'groovy',
	'gradle',
	'cmake',
	'make',
	'dockerfile',
])

function extension(name) {
	return name.includes('.') ? name.split('.').pop().toLowerCase() : name.toLowerCase()
}

/**
 * Returns image/pdf/text, or null for formats outside the direct-upload scope.
 *
 */
export function attachmentKind(file) {
	const mime = String(file.type ?? '').split(';')[0].toLowerCase()
	const ext = extension(file.name ?? '')
	if (IMAGE_MIMES.has(mime) || IMAGE_EXTENSIONS.has(ext)) {
		return 'image'
	}
	if (mime === 'application/pdf' || ext === 'pdf') {
		return 'pdf'
	}
	if (mime.startsWith('text/') || TEXT_MIMES.has(mime) || TEXT_EXTENSIONS.has(ext)) {
		return 'text'
	}
	return null
}

function normalizedMime(file, kind) {
	const mime = String(file.type ?? '').split(';')[0].toLowerCase()
	if (kind === 'image') {
		if (mime === 'image/jpg') {
			return 'image/jpeg'
		}
		if (IMAGE_MIMES.has(mime)) {
			return mime
		}
		const ext = extension(file.name)
		return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`
	}
	if (kind === 'pdf') {
		return 'application/pdf'
	}
	return mime || 'text/plain'
}

function id() {
	return globalThis.crypto?.randomUUID?.()
		?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function blobFromBase64(b64, mime) {
	const binary = atob(b64)
	const bytes = new Uint8Array(binary.length)
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index)
	}
	return new Blob([bytes], { type: mime })
}

async function prepareImage(buffer, mime) {
	const { downscaleImage } = await import('./image.js')
	// Only small PNG screenshots may keep their original encoding. Everything
	// else goes through canvas: orientation is applied and metadata is dropped.
	const forceReencode = mime !== 'image/png' || buffer.byteLength >= 1024 * 1024
	const result = await downscaleImage(buffer, mime, { forceReencode, requireDecode: true })
	if (result.error) {
		throw new Error(result.error)
	}

	return {
		mime: result.mime,
		bytes: blobFromBase64(result.b64, result.mime),
		w: result.width,
		h: result.height,
	}
}

/**
 * Turns extracted PDF data into the persisted direct-attachment shape.
 * `renderPage` is injected here so the page selection and coverage accounting
 * can be tested without pdf.js or a browser canvas.
 *
 * @param {object} extracted result from pdfToText
 * @param {boolean} vision whether the profile can see images
 * @param {function(number): Promise<object>} renderPage asynchronous page renderer
 * @return {Promise<object>} persistable PDF fields
 */
export async function prepareExtractedPdf(extracted, vision, renderPage) {
	const entries = extracted.pageEntries ?? extracted.allPages ?? extracted.pages ?? []
	const textless = [...new Set(entries
		.filter((entry) => entry.chars === 0
			|| (entry.chars === undefined && String(entry.text ?? '').trim() === ''))
		.map((entry) => entry.page))]
		.sort((a, b) => a - b)

	const hasText = extracted.pages.some((page) => String(page.text ?? '').trim() !== '')
	// A wholly scanned PDF is unusable without vision. A hybrid PDF keeps its
	// text and explicitly reports the pages that cannot be rendered instead.
	if (!vision && !hasText && textless.length > 0) {
		const label = textless.length === 1 ? 'seite' : 'seiten'
		const verb = textless.length === 1 ? 'hat' : 'haben'
		throw new Error(`pdf ${label} ${textless.join(', ')} ${verb} keinen textlayer; `
			+ 'profil kann keine bilder sehen')
	}

	const result = {
		mime: 'application/pdf',
		text: extracted.pages.map((page) => page.text).join('\n\n'),
		pages: extracted.num_pages,
		truncated: extracted.truncated === true,
		scans: [],
	}

	// Keep the original three-page budget. Further textless pages are recorded
	// as missing and named in the outgoing notice instead of disappearing.
	for (const page of textless.slice(0, PDF_SCAN_PAGES)) {
		if (vision) {
			result.scans.push(await renderPage(page))
		}
	}

	const rendered = result.scans.map((scan) => scan.page)
	result.scan_coverage = {
		textless_pages: textless,
		rendered_pages: rendered,
		missing_pages: textless.filter((page) => !rendered.includes(page)),
	}
	return result
}

async function preparePdf(buffer, vision) {
	// Dynamic avoids evaluating browser-only dependencies when node imports
	// this module for the size-validation tests; Vite resolves them in the browser.
	const [{ pdfPageToImage, pdfToText }, { PROVIDER_MAX_BYTES }] = await Promise.all([
		import('./pdf.js'),
		import('./image.js'),
	])
	const extracted = await pdfToText(buffer, { vision })

	return prepareExtractedPdf(extracted, vision, async (page) => {
		const image = await pdfPageToImage(buffer, page)
		if (image.error) {
			throw new Error(image.error)
		}
		if (image.size > PROVIDER_MAX_BYTES) {
			throw new Error(`pdf-seite ${page} ist als bild größer als 5 mib (provider-limit)`)
		}
		return {
			page,
			mime: image.mime,
			bytes: blobFromBase64(image.b64, image.mime),
			w: image.width,
			h: image.height,
		}
	})
}

/**
 * Validates and processes one File. Errors are thrown for the composer to show
 * directly on its chip; nothing is written to IndexedDB here.
 *
 */
export async function prepareAttachment(file, { vision = false } = {}) {
	const kind = attachmentKind(file)
	if (!kind) {
		throw new Error('dateityp wird nicht unterstützt (bilder, pdf oder text/code)')
	}
	if (file.size > MAX_ATTACHMENT_BYTES) {
		throw new Error(`datei ist ${file.size} bytes groß; maximal 10 mib (10485760 bytes) pro anhang`)
	}
	if (kind === 'image' && !vision) {
		throw new Error('profil kann keine bilder sehen')
	}
	if (kind === 'text' && file.size > MAX_TEXT_BYTES) {
		throw new Error('textdatei ist größer als 200 kb')
	}

	const buffer = await file.arrayBuffer()
	const prepared = kind === 'image'
		? await prepareImage(buffer, normalizedMime(file, kind))
		: kind === 'pdf'
			? { bytes: file, ...(await preparePdf(buffer, vision)) }
			: { bytes: file, text: new TextDecoder('utf-8').decode(buffer) }

	return {
		id: id(),
		chat_id: null,
		message_id: null,
		name: file.name || 'datei',
		kind,
		mime: normalizedMime(file, kind),
		...prepared,
	}
}
