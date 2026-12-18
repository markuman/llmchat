/** Markdown archive rendering, including relative direct-attachment links. */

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

function blockquote(text, depth) {
	const marker = Array(depth).fill('>').join(' ')
	return text.split('\n')
		.map((line) => (line.trim() === '' ? marker : `${marker} ${line}`))
		.join('\n')
}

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

function archiveLabel(name) {
	return String(name ?? '').replace(/([\\[\]])/g, '\\$1')
}

/**
 * Renders user text plainly and assistant answers as double blockquotes.
 * Referenced records get an archive_name so the caller can append exactly
 * those Blobs to the multipart request. Attachment-only turns are retained.
 */
export function archiveMarkdown(messages, attachments = [], slug = 'chat') {
	let markdown = ''
	let previousRole = null
	let attachmentNumber = 0
	const byId = new Map(attachments.map((attachment) => [attachment.id, attachment]))

	for (const message of messages) {
		const content = String(message.content ?? '').replace(/^(\s*\n)+/, '').trimEnd()
		const ids = message.attachments ?? []
		const records = ids.map((id) => byId.get(id)).filter(Boolean)
		if (!message.pending && ['user', 'assistant'].includes(message.role) && records.length !== ids.length) {
			throw new Error('ein anhang ist nicht mehr lokal verfügbar; archivierung abgebrochen')
		}
		if (message.pending || (content === '' && records.length === 0) || !['user', 'assistant'].includes(message.role)) {
			continue
		}

		const links = records.map((record) => {
			const number = String(++attachmentNumber).padStart(2, '0')
			record.archive_name = `${number}-${archiveFilename(record.name)}`.slice(0, 250)
			const url = `${slug}.attachments/${record.archive_name}`
			const label = archiveLabel(record.name)
			return record.kind === 'image' ? `![${label}](${url})` : `[${label}](${url})`
		})
		const turn = [content, ...links].filter((part) => part !== '').join('\n\n')

		if (previousRole !== null) {
			markdown += previousRole === message.role ? '\n\n' : '\n\n---\n\n'
		}
		markdown += message.role === 'assistant' ? blockquote(turn, 2) : turn
		previousRole = message.role
	}

	return markdown
}
