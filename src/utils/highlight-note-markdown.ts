import { createMarkdownContent } from 'defuddle/full';
import type { AnyHighlightData, ExportedHighlight } from './highlighter';

type HighlightExcerpt = ExportedHighlight & { records: AnyHighlightData[] };

export function renderHighlightExcerpts(excerpts: ExportedHighlight[]): string {
	return excerpts.flatMap(({ text, notes }) => {
		const quote = text.split('\n').map(line => line ? `> ${line}` : '>').join('\n');
		return [quote, ...(notes ?? [])];
	}).join('\n\n');
}

export function renderHighlightFootnotes(
	body: HTMLElement,
	marks: Map<AnyHighlightData, HTMLElement>,
	excerpts: HighlightExcerpt[],
	url: string,
): string {
	const annotations: { anchor: Element; notes: string[] }[] = [];
	for (const { records, notes } of excerpts) {
		if (!notes?.length) continue;
		let lastMark: HTMLElement | undefined;
		for (const highlight of records) {
			const mark = marks.get(highlight);
			if (mark && body.contains(mark) && (!lastMark || (lastMark.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING))) {
				lastMark = mark;
			}
		}
		if (!lastMark) continue;
		// A reference inside a link label or code span may be treated as literal text.
		let anchor: Element = lastMark;
		for (let parent = lastMark.parentElement; parent && parent !== body; parent = parent.parentElement) {
			if (parent.matches('a, code, pre, mark')) anchor = parent;
		}
		annotations.push({ anchor, notes });
	}

	// Keep references out of HTML-to-Markdown escaping and insert them after conversion.
	// Wait until all ranges are marked so reference text cannot shift their offsets.
	let markerPrefix = 'OBSIDIANCLIPPERFOOTNOTE';
	while (body.innerHTML.includes(markerPrefix) || body.textContent?.includes(markerPrefix)) markerPrefix += 'X';
	annotations.sort((a, b) => {
		if (a.anchor === b.anchor) return 0;
		return a.anchor.compareDocumentPosition(b.anchor) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
	});
	const markers = annotations.map((annotation, index) => ({ ...annotation, token: `${markerPrefix}${index}Z` }));
	// Insert backwards so multiple references after the same link keep their order.
	for (let i = markers.length - 1; i >= 0; i--) markers[i].anchor.after(markers[i].token);
	let markdown = createMarkdownContent(body.innerHTML, url);
	const definitions: string[] = [];
	let index = 1;
	for (const { token, notes } of markers) {
		if (!markdown.includes(token)) continue;
		while (markdown.toLowerCase().includes(`[^highlight-${index}]`)) index++;
		const reference = `[^highlight-${index++}]`;
		markdown = markdown.replace(token, reference);
		const [firstLine, ...continued] = notes.join('\n\n').split(/\r\n?|\n/);
		definitions.push([`${reference}: ${firstLine}`, ...continued.map(line => line ? `    ${line}` : '')].join('\n'));
	}
	return [markdown, ...definitions].join('\n\n');
}
