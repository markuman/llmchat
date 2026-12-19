/**
 * Access to this Nextcloud, straight from the browser. DAV reads and guarded
 * binary/text writes for memory profiles and the explicitly approved VM bridge.
 *
 * No PHP proxy involved: the page is same-origin, so the session cookie and
 * CSRF token are already there and every request runs as the logged-in user
 * with their own permissions. A server-side proxy would have to use one fixed
 * account for everybody — strictly worse.
 *
 * Every call goes through `ncFetch`, which always sets the full header set.
 * That is not tidiness. `CORSMiddleware::beforeController()` reacts to a
 * missing CSRF token on a `#[CORS]` controller — which the Notes app is — by
 * calling `$this->session->logout()`. One request built by hand without
 * `requesttoken` logs the user out of Nextcloud mid-chat.
 */

import { getCurrentUser, getRequestToken } from '@nextcloud/auth'
import { generateOcsUrl, generateRemoteUrl, generateUrl } from '@nextcloud/router'

const DEFAULT_LIMIT = 10
/** the OCS search endpoint clamps to 25 server-side anyway */
const MAX_SEARCH_LIMIT = 25
const REQUEST_TIMEOUT_MS = 15000
/** text handed to the model per read; roughly 6k tokens */
export const MAX_TEXT_CHARS = 24000
/**
 * One image per turn, and that image has a ceiling. Base64 inflates by a third
 * on the way out, and a 10 MB photo is already ~13 MB of request body plus
 * whatever the provider charges for it in tokens.
 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
/**
 * Ceiling for anything read as bytes. The character caps only apply *after*
 * the download, so without this a model pointing at an 800 MB scan or a huge
 * log would have the browser pull all of it into memory — and pdf.js would
 * then try to parse it — before a single character got truncated away.
 */
export const MAX_FILE_BYTES = 50 * 1024 * 1024
/** reading a file is not a page fetch — a scan can be slow */
const FILE_TIMEOUT_MS = 120000

/**
 * Byte count in the unit a human would use, for messages the model relays.
 *
 * @param {number} bytes size
 * @return {string} e.g. "1.4 MB" or "820 KB"
 */
function describeBytes(bytes) {
	return bytes >= 1024 * 1024
		? `${(bytes / 1024 / 1024).toFixed(1)} MB`
		: `${Math.round(bytes / 1024)} KB`
}

/**
 * Reads a response body but gives up once it exceeds `limit`.
 *
 * Content-Length alone is not enough: it is absent on a chunked or compressed
 * response, and it is the server's claim rather than a measurement. So the
 * header is used to fail before the transfer starts, and the running total to
 * fail during it.
 *
 * @param {Response} response an ok response
 * @param {number} limit maximum bytes to accept
 * @return {Promise<{bytes: ArrayBuffer}|{error: string}>} body or a message
 */
async function readCapped(response, limit) {
	const declared = Number(response.headers.get('content-length'))
	const tooBig = (size) => ({
		error: `the file is ${describeBytes(size)}, over the ${describeBytes(limit)} limit — `
			+ 'read a smaller file, or ask the user to narrow it down',
	})

	if (Number.isFinite(declared) && declared > limit) {
		// nothing has been transferred yet beyond the headers
		response.body?.cancel()

		return tooBig(declared)
	}

	// no streaming body (older browsers, or a mocked response): fall back to
	// buffering, which is what the caller would have done anyway
	if (!response.body) {
		const bytes = await response.arrayBuffer()

		return bytes.byteLength > limit ? tooBig(bytes.byteLength) : { bytes }
	}

	const reader = response.body.getReader()
	const chunks = []
	let total = 0

	for (;;) {
		const { done, value } = await reader.read()
		if (done) {
			break
		}

		total += value.byteLength
		if (total > limit) {
			// stop the transfer instead of paying for the rest of it
			await reader.cancel()

			return tooBig(total)
		}

		chunks.push(value)
	}

	const bytes = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}

	return { bytes: bytes.buffer }
}

/**
 * Build the mandatory same-origin CSRF/OCS header set.
 *
 * @param {object} extra additional or overriding headers
 * @return {object} fetch headers
 */
function headers(extra = {}) {
	return {
		// mandatory — see the file comment on the logout hazard
		requesttoken: getRequestToken() ?? '',
		// doubles as a valid CSRF check for OCS routes (Request::passesCSRFCheck)
		'OCS-APIRequest': 'true',
		// without it OCS answers XML
		Accept: 'application/json',
		// makes DAV reply with a dummy auth scheme instead of triggering the
		// browser's native basic-auth popup on 401
		'X-Requested-With': 'XMLHttpRequest',
		...extra,
	}
}

/**
 * @param {string} url absolute path on this instance
 * @param {object} [options] fetch options
 * @return {Promise<Response>} the raw response
 */
async function ncFetch(url, options = {}) {
	const { signal, timeoutMs = REQUEST_TIMEOUT_MS, ...fetchOptions } = options
	const timeout = AbortSignal.timeout(timeoutMs)

	return fetch(url, {
		method: 'GET',
		credentials: 'same-origin',
		...fetchOptions,
		// AbortSignal.any() preserves the original AbortError/TimeoutError reason.
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		headers: headers(options.headers),
	})
}

/**
 * Unwraps the `{ocs: {meta, data}}` envelope and turns failures into thrown
 * errors carrying a message the model can act on.
 *
 * @param {string} url ocs url
 * @return {Promise<object>} the `data` payload
 */
async function ocs(url) {
	const response = await ncFetch(url)

	if (!response.ok) {
		let detail = ''
		try {
			const body = await response.json()
			detail = body?.ocs?.meta?.message ?? ''
		} catch {
			// non-JSON error body, status alone will have to do
		}
		throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
	}

	const body = await response.json()

	return body?.ocs?.data ?? body
}

/**
 * Lists the search providers this user actually has. Provider ids are not
 * hardcoded because a provider disappears from the list when its app is
 * disabled — a fixed id would just 404.
 *
 * @return {Promise<Array<{id: string, name: string}>>} providers
 */
export async function searchProviders() {
	const data = await ocs(generateOcsUrl('search/providers'))

	return (Array.isArray(data) ? data : []).map((p) => ({ id: p.id, name: p.name }))
}

/**
 * Unified search across the user's Nextcloud.
 *
 * @param {string} term what to look for
 * @param {object} [options] options
 * @param {string} [options.provider] restrict to one provider id
 * @param {number} [options.limit] per provider
 * @return {Promise<object>} results grouped by provider
 */
export async function search(term, { provider = null, limit = DEFAULT_LIMIT } = {}) {
	const query = String(term ?? '').trim()
	if (query === '') {
		// the endpoint answers 400 "No valid filters provided" for an empty
		// term, which is a confusing thing to hand a model
		return { error: 'a search term is required' }
	}

	const providers = provider
		? [{ id: provider, name: provider }]
		: await searchProviders()

	if (providers.length === 0) {
		return { term: query, results: [], note: 'no search providers are available' }
	}

	const capped = Math.min(Math.max(1, limit), MAX_SEARCH_LIMIT)

	const settled = await Promise.allSettled(providers.map(async (p) => {
		const url = generateOcsUrl('search/providers/{providerId}/search', { providerId: p.id })
			+ `?${new URLSearchParams({ term: query, limit: String(capped) })}`
		const data = await ocs(url)

		return {
			provider: p.id,
			entries: (data?.entries ?? []).map((e) => ({
				title: e.title ?? '',
				subline: e.subline ?? '',
				// relative link into the web UI, useful for the user but
				// deliberately not something the model should fetch
				url: e.resourceUrl ?? '',
			})),
		}
	}))

	const results = settled
		.filter((r) => r.status === 'fulfilled' && r.value.entries.length > 0)
		.map((r) => r.value)

	if (results.length === 0) {
		return {
			term: query,
			results: [],
			note: 'Nothing found in this Nextcloud. Do not guess — say that the search '
				+ 'returned nothing.',
		}
	}

	return { term: query, results }
}

/**
 * Lists the user's collectives.
 *
 * @return {Promise<object>} collectives
 */
export async function listCollectives() {
	const data = await ocs(generateOcsUrl('apps/collectives/api/v1.0/collectives'))

	const collectives = (data?.collectives ?? []).map((c) => ({
		id: c.id,
		name: c.name,
		emoji: c.emoji ?? null,
	}))

	return collectives.length === 0
		? { collectives: [], note: 'this user has no collectives' }
		: { collectives }
}

/**
 * Lists the pages of one collective. Metadata only — the text lives in a file
 * and is fetched separately, see readPage().
 *
 * @param {number} collectiveId collective
 * @return {Promise<object>} pages
 */
export async function listPages(collectiveId) {
	const data = await ocs(generateOcsUrl('apps/collectives/api/v1.0/collectives/{id}/pages', { id: collectiveId }))

	const pages = (data?.pages ?? []).map((p) => ({
		id: p.id,
		title: p.title,
		// kept so readPage() does not have to look them up again
		file_name: p.fileName,
		file_path: p.filePath ?? '',
		collective_path: p.collectivePath ?? '',
		modified: p.timestamp ?? null,
	}))

	return pages.length === 0
		? { pages: [], note: 'this collective has no pages' }
		: { pages }
}

/**
 * Reads the markdown of one collective page.
 *
 * Two requests, because Collectives has no content API — its own Vue app does
 * exactly the same: OCS for the metadata, then a WebDAV GET for the file. A
 * plain GET needs no CSRF token, but sending one costs nothing.
 *
 * @param {number} collectiveId collective
 * @param {number} pageId page
 * @return {Promise<object>} page with content
 */
export async function readPage(collectiveId, pageId) {
	const data = await ocs(generateOcsUrl('apps/collectives/api/v1.0/collectives/{cid}/pages/{pid}', {
		cid: collectiveId,
		pid: pageId,
	}))

	const page = data?.page
	if (!page) {
		return { error: 'page not found' }
	}

	const uid = getCurrentUser()?.uid
	if (!uid) {
		return { error: 'could not determine the current user' }
	}

	// each segment separately — encoding the joined path would escape the
	// slashes and produce a single bogus filename
	const segments = [page.collectivePath ?? '', page.filePath ?? '', page.fileName ?? '']
		.filter(Boolean)
		.flatMap((part) => part.split('/'))
		.filter(Boolean)
		.map(encodeURIComponent)

	const url = generateRemoteUrl(`dav/files/${encodeURIComponent(uid)}/${segments.join('/')}`)

	const response = await ncFetch(url, { headers: { Accept: 'text/markdown, text/plain, */*' } })
	if (!response.ok) {
		return { error: `could not read the page file (HTTP ${response.status})` }
	}

	const raw = await response.text()
	const truncated = raw.length > MAX_TEXT_CHARS

	return {
		title: page.title,
		collective_id: collectiveId,
		page_id: pageId,
		content: truncated ? raw.slice(0, MAX_TEXT_CHARS) : raw,
		truncated,
	}
}

/**
 * Full text search inside one collective.
 *
 * @param {number} collectiveId collective
 * @param {string} term what to look for
 * @return {Promise<object>} matching pages
 */
export async function searchCollective(collectiveId, term) {
	const query = String(term ?? '').trim()
	if (query === '') {
		return { error: 'a search term is required' }
	}

	const url = generateOcsUrl('apps/collectives/api/v1.0/collectives/{id}/search', { id: collectiveId })
		+ `?${new URLSearchParams({ searchString: query })}`
	const data = await ocs(url)

	const pages = (data?.pages ?? []).map((p) => ({
		id: p.id,
		title: p.title,
		modified: p.timestamp ?? null,
	}))

	return pages.length === 0 ? { pages: [], note: 'no matching pages' } : { pages }
}

/**
 * Turns a path relative to the user's home into an absolute WebDAV url.
 *
 * Each segment is encoded on its own — encoding the joined path would escape
 * the slashes and produce one bogus filename, same reasoning as in readPage().
 *
 * @param {string} path relative path, may be empty for the home itself
 * @return {{url: string, clean: string}|{error: string}} url plus the
 *   normalised path, or a message for the model
 */
function davUrl(path) {
	const uid = getCurrentUser()?.uid
	if (!uid) {
		return { error: 'could not determine the current user' }
	}

	const segments = String(path ?? '').split('/').filter(Boolean)

	// Refused rather than stripped. Dropping them would turn
	// "Documents/../secret.txt" into "Documents/secret.txt" and hand the model
	// a different file than it asked for, without a word about it — a wrong
	// answer is worse than an error. Escaping the home is not the concern
	// here: DAV resolves the path itself and stops at the user's root.
	if (segments.some((segment) => segment === '.' || segment === '..')) {
		return { error: 'the path must not contain "." or ".." segments — use a plain relative path' }
	}

	const base = `dav/files/${encodeURIComponent(uid)}`
	const encoded = segments.map(encodeURIComponent)

	return {
		url: generateRemoteUrl(encoded.length ? `${base}/${encoded.join('/')}` : base),
		clean: segments.join('/'),
	}
}

const PROPFIND_BODY = '<?xml version="1.0" encoding="UTF-8"?>'
	+ '<d:propfind xmlns:d="DAV:"><d:prop>'
	+ '<d:displayname/><d:getcontenttype/><d:getcontentlength/><d:resourcetype/>'
	+ '</d:prop></d:propfind>'

const STAT_PROPFIND_BODY = '<?xml version="1.0" encoding="UTF-8"?>'
	+ '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop>'
	+ '<d:getcontenttype/><d:getcontentlength/><d:getetag/><d:resourcetype/><oc:permissions/>'
	+ '</d:prop></d:propfind>'

/**
 * Return the contents of same-named XML elements, independent of their namespace
 * prefix. This small DAV-only parser keeps statFile() usable in node tests; it
 * does not resolve entities or fetch external resources.
 *
 * @param {string} xml xml fragment
 * @param {string} name local element name
 * @return {string[]} element bodies
 */
function xmlElements(xml, name) {
	const tag = `(?:[A-Za-z_][\\w.-]*:)?${name}`
	const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, 'gi')
	return [...xml.matchAll(pattern)].map((match) => match[1])
}

/**
 * @param {string} xml xml fragment
 * @param {string} name local element name
 * @return {string|null} first element body
 */
function xmlElement(xml, name) {
	return xmlElements(xml, name)[0] ?? null
}

/**
 * @param {string} xml xml fragment
 * @param {string} name local element name
 * @return {boolean} whether an opening or self-closing tag exists
 */
function hasXmlElement(xml, name) {
	const tag = `(?:[A-Za-z_][\\w.-]*:)?${name}`
	return new RegExp(`<${tag}\\b[^>]*>`, 'i').test(xml)
}

/**
 * @param {string} value xml text
 * @return {string} decoded text
 */
function decodeXml(value) {
	const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
	return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
		if (entity[0] !== '#') {
			return entities[entity.toLowerCase()]
		}
		const hex = entity[1].toLowerCase() === 'x'
		const number = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
		const valid = Number.isInteger(number) && number >= 0 && number <= 0x10ffff
		return valid ? String.fromCodePoint(number) : match
	})
}

/**
 * @param {string} xml xml fragment
 * @param {string} name local element name
 * @return {string} decoded, trimmed text
 */
function xmlText(xml, name) {
	const body = xmlElement(xml, name)
	return body === null ? '' : decodeXml(body.replace(/<[^>]*>/g, '')).trim()
}

/**
 * Parse the single successful propstat from a Depth:0 response.
 *
 * @param {string} xml webdav multistatus document
 * @return {object|null} file metadata
 */
function parseStatXml(xml) {
	const responses = xmlElements(xml, 'response')
	if (responses.length !== 1) {
		return null
	}
	const response = responses[0]
	const propstats = xmlElements(response, 'propstat')
	const successful = propstats.find((propstat) => /\b200\b/.test(xmlText(propstat, 'status')))
	if (propstats.length > 0 && !successful) {
		return null
	}
	const prop = xmlElement(successful ?? response, 'prop') ?? successful ?? response
	const resourceType = xmlElement(prop, 'resourcetype') ?? ''
	const isDir = hasXmlElement(resourceType, 'collection')
	const length = xmlText(prop, 'getcontentlength')
	if (!isDir && !/^\d+$/.test(length)) {
		return null
	}
	const size = Number(length)
	if (!isDir && !Number.isSafeInteger(size)) {
		return null
	}

	const permissions = xmlText(prop, 'permissions')
	return {
		is_dir: isDir,
		size: isDir ? null : size,
		etag: xmlText(prop, 'getetag') || null,
		mime: xmlText(prop, 'getcontenttype') || null,
		...(permissions ? { permissions } : {}),
	}
}

/**
 * Stats one file without reading its content.
 *
 * @param {string} path file relative to the user's home
 * @param {object} [options] options
 * @param {AbortSignal} [options.signal] external abort signal
 * @param {number} [options.timeoutMs] request timeout
 * @param {boolean} [options.allowRoot] allow the empty path for the home root
 * @return {Promise<object>} metadata, `{missing:true}`, or `{error}`
 */
export async function statFile(path, { signal, timeoutMs = REQUEST_TIMEOUT_MS, allowRoot = false } = {}) {
	const target = davUrl(path)
	if (target.error) {
		return target
	}
	if (!target.clean && !allowRoot) {
		return { error: 'a file path is required' }
	}

	const response = await ncFetch(target.url, {
		method: 'PROPFIND',
		signal,
		timeoutMs,
		headers: {
			Depth: '0',
			'OCS-APIRequest': 'false',
			Accept: 'application/xml',
			'Content-Type': 'application/xml; charset=utf-8',
		},
		body: STAT_PROPFIND_BODY,
	})
	if (response.status === 404) {
		return { missing: true, path: target.clean }
	}
	if (!response.ok) {
		return { error: `could not stat ${target.clean} (HTTP ${response.status})` }
	}

	const metadata = parseStatXml(await response.text())
	if (!metadata) {
		return { error: `could not stat ${target.clean}: invalid webdav response` }
	}
	return { path: target.clean, ...metadata }
}

/**
 * Lists one directory of the user's files, by path relative to their home.
 *
 * Relative paths on purpose: that is what the user sees in the Files app and
 * what nc_search hands back, so the model can go straight from a search hit to
 * a read without translating anything.
 *
 * @param {string} [path] directory relative to the home, empty for the root
 * @return {Promise<object>} entries, directories first
 */
export async function listFiles(path = '') {
	const target = davUrl(path)
	if (target.error) {
		return target
	}

	const response = await ncFetch(target.url, {
		method: 'PROPFIND',
		headers: {
			Depth: '1',
			// this is DAV, not OCS — the OCS marker would be a lie here, but
			// the CSRF token still has to go out (see the file comment)
			'OCS-APIRequest': 'false',
			Accept: 'application/xml',
			'Content-Type': 'application/xml; charset=utf-8',
		},
		body: PROPFIND_BODY,
	})

	if (!response.ok) {
		return response.status === 404
			? { error: `no such directory: ${target.clean || '/'}` }
			: { error: `could not list the directory (HTTP ${response.status})` }
	}

	const doc = new DOMParser().parseFromString(await response.text(), 'application/xml')
	const prefix = new URL(target.url, window.location.origin).pathname.replace(/\/+$/, '')

	const files = [...doc.getElementsByTagNameNS('DAV:', 'response')]
		.map((entry) => {
			const href = entry.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent ?? ''
			const isDir = entry.getElementsByTagNameNS('DAV:', 'collection').length > 0
			const text = (tag) => entry.getElementsByTagNameNS('DAV:', tag)[0]?.textContent ?? ''
			// href is url-encoded and absolute; make it relative to the request
			const relative = decodeURIComponent(href.replace(/\/+$/, ''))
				.replace(decodeURIComponent(prefix), '')
				.replace(/^\/+/, '')

			return {
				name: text('displayname') || relative.split('/').pop() || '',
				path: [target.clean, relative].filter(Boolean).join('/'),
				is_dir: isDir,
				size: isDir ? null : Number(text('getcontentlength') || 0),
				mime: isDir ? null : (text('getcontenttype') || null),
			}
		})
		// the first response is the directory itself
		.filter((entry) => entry.path !== target.clean && entry.name !== '')
		.sort((a, b) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name) : (a.is_dir ? -1 : 1)))

	return files.length === 0
		? { path: target.clean, files: [], note: 'this directory is empty' }
		: { path: target.clean, files }
}

/**
 * Reads one file as raw bytes, up to `maxBytes`.
 *
 * Deliberately without an Accept header: Nextcloud renders some types when
 * asked nicely, and for an image or a PDF the bytes are the whole point.
 *
 * @param {string} path file relative to the home
 * @param {object} [options] options
 * @param {number} [options.maxBytes] ceiling, defaults to MAX_FILE_BYTES
 * @param {AbortSignal} [options.signal] external abort signal
 * @param {string|null} [options.etag] confirmed etag for If-Match
 * @param {number} [options.timeoutMs] hard request/body timeout
 * @return {Promise<object>} `{path, mime, size, etag, bytes}` or `{error}`
 */
export async function readFile(path, {
	maxBytes = MAX_FILE_BYTES,
	signal,
	etag = null,
	timeoutMs = FILE_TIMEOUT_MS,
} = {}) {
	const target = davUrl(path)
	if (target.error) {
		return target
	}
	if (!target.clean) {
		return { error: 'a file path is required' }
	}
	if (etag !== null && (typeof etag !== 'string' || !etag || /[\r\n]/.test(etag))) {
		return { error: 'invalid etag' }
	}

	const response = await ncFetch(target.url, {
		signal,
		timeoutMs,
		cache: etag ? 'no-store' : 'default',
		headers: {
			'OCS-APIRequest': 'false',
			Accept: '*/*',
			...(etag ? { 'If-Match': etag } : {}),
		},
	})
	if (response.status === 412) {
		return {
			conflict: true,
			error: `${target.clean} changed since its confirmed etag (HTTP 412) — stat it and approve the read again`,
		}
	}
	if (!response.ok) {
		return response.status === 404
			? { error: `no such file: ${target.clean}` }
			: { error: `could not read the file (HTTP ${response.status})` }
	}

	const body = await readCapped(response, maxBytes)
	if (body.error) {
		return { error: `${target.clean}: ${body.error}` }
	}

	return {
		path: target.clean,
		mime: (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim(),
		size: body.bytes.byteLength,
		etag: etagOf(response),
		bytes: body.bytes,
	}
}

/**
 * Reads a text file and truncates it.
 *
 * @param {string} path file relative to the home
 * @param {number} [maxChars] cap
 * @return {Promise<object>} `{path, text, chars, truncated}` or `{error}`
 */
export async function readText(path, maxChars = MAX_TEXT_CHARS) {
	// Only maxChars characters survive, so there is no point in transferring a
	// gigabyte of log file first. Four bytes per character covers the widest
	// UTF-8 sequence, plus a megabyte of slack so a file that is merely a bit
	// too long still reads and reports itself as truncated rather than
	// failing outright.
	const file = await readFile(path, {
		maxBytes: Math.min(maxChars * 4 + 1024 * 1024, MAX_FILE_BYTES),
	})
	if (file.error) {
		return file
	}

	// fatal: false — a stray byte in a log file should not lose the whole read
	const raw = new TextDecoder('utf-8', { fatal: false }).decode(file.bytes)
	const truncated = raw.length > maxChars

	return {
		path: file.path,
		mime: file.mime,
		text: truncated ? raw.slice(0, maxChars) : raw,
		chars: truncated ? maxChars : raw.length,
		truncated,
	}
}

/**
 * The ETag of a DAV response. Nextcloud sends both headers, quoted; passed on
 * exactly as received, because that is the form `If-Match` wants back.
 *
 * @param {Response} response any DAV response
 * @return {string|null} etag
 */
function etagOf(response) {
	return response.headers.get('ETag') ?? response.headers.get('OC-ETag') ?? null
}

/**
 * Reads a text file *with* its ETag, for read-modify-write (3.0.0, memory).
 *
 * Not readText(): that truncates silently, which is fine for a model reading
 * a log and fatal for a file that is about to be written back — the cut-off
 * part would be gone. Here an oversized file is an error instead. The limit
 * is three times what the memory profile allows, so a file that grew past
 * its size still reads (and gets compacted) rather than locking up.
 *
 * `cache: 'no-store'`: a cached body with a cached ETag would make every
 * write a guaranteed 412, or worse, a cached 404 would hide the file.
 *
 * @param {string} path file relative to the home
 * @param {number} maxChars the memory profile's max_chars
 * @return {Promise<{text: string, etag: string|null}|{missing: true}|{error: string}>} result
 */
export async function readTextWithEtag(path, maxChars) {
	const target = davUrl(path)
	if (target.error) {
		return target
	}

	const limit = maxChars * 3
	let response
	try {
		response = await ncFetch(target.url, {
			cache: 'no-store',
			headers: { 'OCS-APIRequest': 'false', Accept: 'text/markdown, text/plain, */*' },
		})
	} catch (error) {
		return { error: error.message }
	}

	if (response.status === 404) {
		return { missing: true }
	}
	if (!response.ok) {
		return { error: `could not read ${target.clean} (HTTP ${response.status})` }
	}

	// four bytes per character is the widest UTF-8 sequence
	const body = await readCapped(response, limit * 4)
	if (body.error) {
		return { error: `${target.clean}: ${body.error}` }
	}

	const text = new TextDecoder('utf-8', { fatal: false }).decode(body.bytes)
	if (text.length > limit) {
		// compact reads through here too, so past this point nothing in the
		// app can shrink the file any more — say what still works
		return { error: `${target.clean} is ${text.length} characters, more than three times this memory's limit — too big to read or compact automatically. Shorten it by hand, or raise the memory's maximum size` }
	}

	return { text, etag: etagOf(response) }
}

/**
 * @param {Error} error fetch failure
 * @param {AbortSignal|undefined} signal external signal
 * @return {boolean} whether the failure must remain an abort/timeout rejection
 */
function isAbortFailure(error, signal) {
	return signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError'
}

/**
 * Writes exactly one binary body with an etag guard. An etag means replace only
 * that version; null means create only if no file exists.
 *
 * @param {string} path file relative to the home
 * @param {ArrayBuffer|ArrayBufferView} bytes binary body
 * @param {object} [options] options
 * @param {string} [options.mime] content type
 * @param {string|null} [options.etag] confirmed old etag, null for a new file
 * @param {AbortSignal} [options.signal] external abort signal
 * @param {number} [options.timeoutMs] request timeout
 * @return {Promise<object>} `{path,size,etag}`, `{conflict:true,error}`, or `{error}`
 */
export async function writeFile(path, bytes, {
	mime = 'application/octet-stream',
	etag = null,
	signal,
	timeoutMs = FILE_TIMEOUT_MS,
} = {}) {
	const target = davUrl(path)
	if (target.error) {
		return target
	}
	if (!target.clean) {
		return { error: 'a file path is required' }
	}
	if (!(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) {
		return { error: 'writeFile needs an ArrayBuffer or an ArrayBuffer view' }
	}
	if (typeof mime !== 'string' || !mime || /[\0\r\n]/.test(mime)) {
		return { error: 'invalid content type' }
	}
	if (etag !== null && (typeof etag !== 'string' || !etag || /[\r\n]/.test(etag))) {
		return { error: 'invalid etag' }
	}

	const guard = etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }
	let response
	try {
		response = await ncFetch(target.url, {
			method: 'PUT',
			signal,
			timeoutMs,
			headers: {
				'OCS-APIRequest': 'false',
				Accept: 'application/xml, text/plain, */*',
				'Content-Type': mime,
				...guard,
			},
			body: bytes,
		})
	} catch (error) {
		if (isAbortFailure(error, signal)) {
			throw error
		}
		return { error: error?.message ?? String(error) }
	}

	if (response.status === 412) {
		return {
			status: 412,
			conflict: true,
			error: `could not write ${target.clean}: the file changed or already exists; confirm its current etag and approve the write again (HTTP 412)`,
		}
	}
	if (response.status === 409) {
		return {
			status: 409,
			error: `could not write ${target.clean}: the parent folder does not exist (HTTP 409)`,
		}
	}
	if (!response.ok) {
		return { status: response.status, error: `could not write ${target.clean} (HTTP ${response.status})` }
	}

	let fresh = etagOf(response)
	if (!fresh) {
		// Some proxies drop the header on PUT. The write already happened, so a
		// failed follow-up HEAD must not be reported as a failed write.
		try {
			const head = await ncFetch(target.url, {
				method: 'HEAD',
				signal,
				timeoutMs,
				cache: 'no-store',
				headers: { 'OCS-APIRequest': 'false' },
			})
			fresh = head.ok ? etagOf(head) : null
		} catch {
			// The PUT already committed. A cancelled or failed metadata lookup
			// must not turn that successful write into an abort or error.
		}
	}

	return { path: target.clean, size: bytes.byteLength, etag: fresh }
}

/**
 * Writes a text file through writeFile(), preserving the memory caller's
 * positional etag argument and its `{conflict:true}` retry convention.
 *
 * @param {string} path file relative to the home
 * @param {string} text new content
 * @param {string|null} etag what the content was based on, null for a new file
 * @param {object} [options] options
 * @param {AbortSignal} [options.signal] external abort signal
 * @return {Promise<{etag: string|null}|{conflict: true}|{error: string}>} result
 */
export async function writeText(path, text, etag, { signal } = {}) {
	let written
	try {
		written = await writeFile(path, new TextEncoder().encode(text), {
			mime: 'text/markdown; charset=utf-8',
			etag,
			signal,
			timeoutMs: REQUEST_TIMEOUT_MS,
		})
	} catch (error) {
		// The memory caller historically received timeout/network failures as
		// {error}; explicit aborts still propagate to the operation owner.
		if (error?.name === 'TimeoutError' && !signal?.aborted) {
			return { error: error.message }
		}
		throw error
	}
	if (written.conflict) {
		return { conflict: true }
	}
	if (written.status === 409) {
		return { error: 'parent folder missing — save the memory profile once to create it again' }
	}
	if (written.error) {
		return { error: written.error }
	}
	return { etag: written.etag }
}

/**
 * The Files app, opened on the folder of `path` with the file selected.
 *
 * @param {string} path file relative to the home
 * @return {string} url
 */
export function filesAppUrl(path) {
	const segments = String(path ?? '').split('/').filter(Boolean)
	const name = segments.pop() ?? ''
	const dir = `/${segments.join('/')}`

	return generateUrl('/apps/files/?dir={dir}&scrollto={name}', { dir, name })
}

/**
 * Base64 for an ArrayBuffer.
 *
 * Chunked because `String.fromCharCode(...bytes)` spreads every byte into an
 * argument, and a few hundred kB of those blow the call stack.
 *
 * @param {ArrayBuffer} buffer bytes
 * @return {string} base64, without a data-uri prefix
 */
export function arrayBufferToBase64(buffer) {
	const bytes = new Uint8Array(buffer)
	const chunk = 8192
	let binary = ''

	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
	}

	return btoa(binary)
}
