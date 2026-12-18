/**
 * Converts locally stored attachments at the API boundary. Message content in
 * IndexedDB stays a string; only the outgoing OpenAI-compatible request gets
 * multimodal content blocks.
 */

/**
 * Ids of the last two persisted user turns, newest first.
 *
 */
export function recentUserTurnIds(messages) {
	const ids = []
	for (let index = messages.length - 1; index >= 0 && ids.length < 2; index--) {
		const message = messages[index]
		if (message.role === 'user' && !message.pending) {
			ids.push(message.id)
		}
	}
	return new Set(ids)
}

/**
 * Attachment records referenced by a message, in message order.
 *
 */
export function attachmentsForMessage(message, attachments) {
	const byId = new Map(attachments.map((attachment) => [attachment.id, attachment]))
	return (message.attachments ?? []).map((id) => byId.get(id)).filter(Boolean)
}

function textBlock(name, text) {
	return {
		type: 'text',
		text: `### datei: ${name}\n\`\`\`\n${text}\n\`\`\``,
	}
}

function agedStub(name) {
	return { type: 'text', text: `[anhang ${name} aus früherem turn, nicht mehr mitgesendet]` }
}

function blindStub(name) {
	return { type: 'text', text: `[anhang ${name}, nicht mitgesendet: profil kann keine bilder sehen]` }
}

function uniquePages(pages) {
	return [...new Set((Array.isArray(pages) ? pages : [])
		.map(Number)
		.filter((page) => Number.isInteger(page) && page > 0))]
		.sort((a, b) => a - b)
}

function formatPages(pages) {
	const ranges = []
	for (const page of uniquePages(pages)) {
		const last = ranges[ranges.length - 1]
		if (last && page === last[1] + 1) {
			last[1] = page
		} else {
			ranges.push([page, page])
		}
	}
	return ranges
		.map(([first, last]) => (first === last ? String(first) : `${first}–${last}`))
		.join(', ')
}

function samePages(left, right) {
	return left.length === right.length && left.every((page, index) => page === right[index])
}

/** Coverage known from new records, with a best-effort fallback for old scans. */
function pdfCoverage(attachment) {
	const scans = Array.isArray(attachment.scans) ? attachment.scans : []
	const available = uniquePages(scans.map((scan) => scan.page))
	const metadata = attachment.scan_coverage
	const total = Number.isInteger(attachment.pages) && attachment.pages > 0 ? attachment.pages : null
	const allPages = total === null ? [] : Array.from({ length: total }, (_, index) => index + 1)
	const textless = metadata
		? uniquePages(metadata.textless_pages)
		: !attachment.text?.trim() ? uniquePages(allPages) : []
	const rendered = uniquePages(metadata?.rendered_pages ?? available)
	const missing = uniquePages([
		...(metadata?.missing_pages ?? []),
		...textless.filter((page) => !available.includes(page)),
		...rendered.filter((page) => !available.includes(page)),
	])

	return {
		available,
		rendered,
		missing,
		total,
		known: Boolean(metadata) || (total !== null && (available.length > 0 || textless.length > 0)),
	}
}

function scanCoverageNotice(attachment, { vision, imageBudget }) {
	const coverage = pdfCoverage(attachment)
	if (!coverage.known) {
		return ''
	}

	const canSend = vision && imageBudget
	const clauses = []
	if (coverage.rendered.length > 0) {
		const total = coverage.total === null ? '' : ` von ${coverage.total}`
		const sent = canSend && samePages(coverage.rendered, coverage.available)
		clauses.push(`seiten ${formatPages(coverage.rendered)}${total} als bilder gerendert`
			+ (sent ? ' und mitgesendet' : ''))
	}
	if (canSend && coverage.available.length > 0
		&& !samePages(coverage.rendered, coverage.available)) {
		clauses.push(`mitgesendet: seiten ${formatPages(coverage.available)}`)
	}

	const unsent = canSend
		? coverage.missing
		: uniquePages([...coverage.available, ...coverage.missing])
	if (unsent.length > 0) {
		const reason = !vision
			? ': profil kann keine bilder sehen'
			: !imageBudget ? ': aus früherem turn' : ''
		clauses.push(`textlose seiten ${formatPages(unsent)} nicht mitgesendet${reason}`)
	}
	return clauses.join('; ')
}

async function imageBlock(image) {
	const bytes = new Uint8Array(await image.bytes.arrayBuffer())
	let binary = ''
	// String.fromCharCode(...bytes) overflows the stack on phone photos.
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
	}

	return {
		type: 'image_url',
		image_url: { url: `data:${image.mime};base64,${btoa(binary)}` },
	}
}

async function pdfBlocks(attachment, { vision, imageBudget }) {
	const blocks = []
	const hasText = Boolean(attachment.text?.trim())
	if (hasText) {
		blocks.push(textBlock(attachment.name, attachment.text))
	}

	const notices = []
	if (attachment.truncated === true || attachment.extracted?.truncated === true) {
		notices.push('pdf-text wurde gekürzt; nur der gespeicherte textauszug wurde mitgesendet')
	}
	const coverageNotice = scanCoverageNotice(attachment, { vision, imageBudget })
	if (coverageNotice) {
		notices.push(coverageNotice)
	}
	for (const notice of notices) {
		blocks.push({ type: 'text', text: `[anhang ${attachment.name}: ${notice}]` })
	}

	const scans = Array.isArray(attachment.scans) ? attachment.scans : []
	if (scans.length === 0) {
		if (!hasText && notices.length === 0) {
			blocks.push({ type: 'text', text: `[anhang ${attachment.name}: kein lesbarer text vorhanden]` })
		}
		return blocks
	}
	if (!vision || !imageBudget) {
		// New records already name the exact unsent pages above. Keep the old
		// generic stub only for legacy records without coverage information.
		if (!coverageNotice) {
			blocks.push(vision ? agedStub(attachment.name) : blindStub(attachment.name))
		}
		return blocks
	}

	for (const image of scans) {
		blocks.push({ type: 'text', text: `### datei: ${attachment.name} — seite ${image.page}` })
		blocks.push(await imageBlock(image))
	}
	return blocks
}

/**
 * Maps one stored message to OpenAI chat content.
 *
 * `imageBudget` says whether this message belongs to the last two user turns.
 * Text and extracted PDF text ignore that budget; pixels do not.
 *
 * @param {object} message stored message, attachments contains record ids
 * @param {object} options mapping options
 * @param {boolean} options.vision whether the active profile can see images
 * @param {boolean} options.imageBudget whether pixels may be sent for this turn
 * @param {Array<object>} options.attachments all local records for the chat
 * @return {Promise<string|Array<object>>} OpenAI-compatible content
 */
export async function toApiContent(message, { vision = false, imageBudget = true, attachments = [] } = {}) {
	if (!Array.isArray(message.attachments) || message.attachments.length === 0) {
		return String(message.content ?? '')
	}

	const blocks = []
	const content = String(message.content ?? '')
	if (content !== '') {
		blocks.push({ type: 'text', text: content })
	}

	for (const attachment of attachmentsForMessage(message, attachments)) {
		if (attachment.kind === 'text') {
			blocks.push(textBlock(attachment.name, attachment.text ?? ''))
			continue
		}
		if (attachment.kind === 'pdf') {
			// Text never hides scans: hybrid PDFs contribute both kinds of blocks.
			blocks.push(...await pdfBlocks(attachment, { vision, imageBudget }))
			continue
		}

		const images = attachment.kind === 'image' ? [attachment] : (attachment.scans ?? [])
		if (images.length === 0) {
			blocks.push({ type: 'text', text: `[anhang ${attachment.name}: kein lesbarer text vorhanden]` })
			continue
		}
		if (!vision) {
			blocks.push(blindStub(attachment.name))
			continue
		}
		if (!imageBudget) {
			blocks.push(agedStub(attachment.name))
			continue
		}

		for (const image of images) {
			blocks.push(await imageBlock(image))
		}
	}

	return blocks
}

/**
 * Maps a whole visible history and applies the two-user-turn image aging.
 *
 */
export async function toApiHistory(messages, attachments, { vision = false } = {}) {
	const recent = recentUserTurnIds(messages)
	const history = []
	for (const message of messages) {
		history.push({
			role: message.role,
			content: await toApiContent(message, {
				vision,
				imageBudget: recent.has(message.id),
				attachments,
			}),
		})
	}
	return history
}
