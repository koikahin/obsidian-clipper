import { renderHighlightExcerpts, renderHighlightFootnotes } from './highlight-note-markdown';
import { ExtractedContent } from '../types/types';
import { createMarkdownContent } from 'defuddle/full';
import { sanitizeFileName } from './string-utils';
import { buildVariables } from './shared';
import browser from './browser-polyfill';
import { debugLog } from './debug';
import { AnyHighlightData, ExportedHighlight, collapseGroupsForExport, groupHighlights } from './highlighter';
import { buildTextRangeFromQuote } from './highlighter-overlays';
import { generalSettings } from './storage-utils';
import {
	wrapElementWithMark,
	wrapRangeWithMark,
	wrapTextWithMark
} from './dom-utils';

function canHighlightElement(element: Element): boolean {
	// List of elements that can't be nested inside mark
	const unsupportedElements = ['img', 'video', 'audio', 'iframe', 'canvas', 'svg', 'math', 'table'];
	
	// Check if the element contains any unsupported elements
	const hasUnsupportedElements = unsupportedElements.some(tag => 
		element.getElementsByTagName(tag).length > 0
	);
	
	// Check if the element itself is an unsupported type
	const isUnsupportedType = unsupportedElements.includes(element.tagName.toLowerCase());
	
	return !hasUnsupportedElements && !isUnsupportedType;
}

function stripHtml(html: string): string {
	const parser = new DOMParser();
	const doc = parser.parseFromString(html, 'text/html');
	return doc.body.textContent || '';
}

function normalizeText(html: string): string {
	return normalizeWhitespace(stripHtml(html));
}

function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

interface ContentResponse {
	content: string;
	selectedHtml: string;
	extractedContent: ExtractedContent;
	schemaOrgData: any;
	fullHtml: string;
	highlights: AnyHighlightData[];
	title: string;
	author: string;
	description: string;
	domain: string;
	favicon: string;
	image: string;
	parseTime: number;
	published: string;
	site: string;
	wordCount: number;
	language: string;
	metaTags: { name?: string | null; property?: string | null; content: string | null }[];
}

async function sendExtractRequest(tabId: number): Promise<ContentResponse> {
	const response = await browser.runtime.sendMessage({
		action: "sendMessageToTab",
		tabId: tabId,
		message: { action: "getPageContent" }
	}) as ContentResponse & { success?: boolean; error?: string };

	// Check for explicit error from background script
	if (response && 'success' in response && !response.success && response.error) {
		throw new Error(response.error);
	}

	if (response && response.content) {
		// Ensure highlights are of the correct type
		if (response.highlights && Array.isArray(response.highlights)) {
			response.highlights = response.highlights.map((highlight: string | AnyHighlightData) => {
				if (typeof highlight === 'string') {
					return {
						type: 'text',
						id: Date.now().toString(),
						xpath: '',
						content: `<div>` + highlight + `</div>`,
						startOffset: 0,
						endOffset: highlight.length
					};
				}
				return highlight as AnyHighlightData;
			});
		} else {
			response.highlights = [];
		}
		return response;
	}

	throw new Error('No content received from page');
}

export async function extractPageContent(tabId: number): Promise<ContentResponse | null> {
	try {
		return await sendExtractRequest(tabId);
	} catch (firstError) {
		// First attempt failed — this commonly happens on Safari after an
		// extension update when a zombie content script (runtime invalidated)
		// responded to ping, preventing re-injection. Force a fresh injection
		// so the new generation's listener takes over, then retry.
		debugLog('Clipper', 'First extraction attempt failed, retrying...', firstError);
		try {
			await browser.runtime.sendMessage({ action: "forceInjectContentScript", tabId });
		} catch {
			// If force-inject fails, proceed anyway — the retry may still work.
		}
		try {
			return await sendExtractRequest(tabId);
		} catch (retryError) {
			console.error('[Obsidian Clipper] Extraction failed after retry:', retryError);
			throw new Error('Web Clipper was not able to start. Please try reloading the page.');
		}
	}
}

export async function initializePageContent(
	content: string,
	selectedHtml: string,
	extractedContent: ExtractedContent,
	currentUrl: string,
	schemaOrgData: any,
	fullHtml: string,
	highlights: AnyHighlightData[],
	title: string,
	author: string,
	description: string,
	favicon: string,
	image: string,
	published: string,
	site: string,
	wordCount: number,
	language: string,
	metaTags: { name?: string | null; property?: string | null; content: string | null }[]
) {
	try {
		currentUrl = currentUrl.replace(/#:~:text=[^&]+(&|$)/, '');

		let selectedMarkdown = '';
		if (selectedHtml) {
			content = selectedHtml;
			selectedMarkdown = createMarkdownContent(selectedHtml, currentUrl);
		}

		const highlightsData = collapseGroupsForExport(highlights, c => createMarkdownContent(c, currentUrl));
		const { html, markdown } = renderClippedContent(content, highlights, highlightsData, currentUrl);

		const noteName = sanitizeFileName(title);

		const currentVariables = buildVariables({
			title,
			author,
			content: markdown,
			contentHtml: html,
			url: currentUrl,
			fullHtml,
			description,
			favicon,
			image,
			published,
			site,
			language,
			wordCount,
			selection: selectedMarkdown,
			selectionHtml: selectedHtml,
			highlights: highlights.length > 0 ? JSON.stringify(highlightsData) : '',
			schemaOrgData,
			metaTags,
			extractedContent,
		});

		debugLog('Variables', 'Available variables:', currentVariables);

		return {
			noteName,
			currentVariables
		};
	} catch (error: unknown) {
		console.error('Error in initializePageContent:', error);
		if (error instanceof Error) {
			throw new Error(`Unable to initialize page content: ${error.message}`);
		} else {
			throw new Error('Unable to initialize page content: Unknown error');
		}
	}
}

function renderClippedContent(content: string, highlights: AnyHighlightData[], entries: ExportedHighlight[], url: string) {
	const behavior = generalSettings.highlightBehavior;
	if (behavior === 'highlights-and-notes') {
		return {
			html: processHighlights(content, highlights),
			markdown: renderHighlightExcerpts(entries),
		};
	}
	if (generalSettings.highlighterEnabled && behavior === 'highlight-inline' && entries.some(entry => entry.notes?.length)) {
		const excerpts = groupHighlights(highlights).map((records, index) => ({ records, ...entries[index] }));
		const { body, marks } = markInlineHighlights(content, highlights);
		const html = body.innerHTML;
		return { html, markdown: renderHighlightFootnotes(body, marks, excerpts, url) };
	}
	const html = processHighlights(content, highlights);
	return { html, markdown: createMarkdownContent(html, url) };
}

export function processHighlights(content: string, highlights: AnyHighlightData[]): string {
	const behavior = generalSettings.highlightBehavior;
	if (behavior === 'highlights-and-notes') {
		return highlights.map(highlight => highlight.content).join('');
	}

	// First check if highlighter is enabled and we have highlights
	if (!generalSettings.highlighterEnabled || !highlights?.length) {
		return content;
	}

	if (behavior === 'replace-content') {
		return highlights.map(highlight => highlight.content).join('');
	}

	if (behavior === 'highlight-inline') {
		return markInlineHighlights(content, highlights).body.innerHTML;
	}

	// Default fallback
	return content;
}

function markInlineHighlights(content: string, highlights: AnyHighlightData[]) {
	const body = new DOMParser().parseFromString(content, 'text/html').body;
	const marks = new Map<AnyHighlightData, HTMLElement>();
	for (const highlight of filterAndSortHighlights(highlights)) {
		const mark = processHighlight(highlight, body);
		if (mark) marks.set(highlight, mark);
	}
	return { body, marks };
}

function filterAndSortHighlights(highlights: AnyHighlightData[]): AnyHighlightData[] {
	return highlights
		.filter(h => h.xpath?.trim() || h.content?.trim())
		.sort((a, b) => {
			if (a.xpath && a.xpath === b.xpath && a.type === 'text' && b.type === 'text') {
				return b.startOffset - a.startOffset;
			}
			return 0;
		});
}

function processHighlight(highlight: AnyHighlightData, root: HTMLElement): HTMLElement | undefined {
	try {
		if (highlight.xpath) {
			const mark = processXPathHighlight(highlight, root);
			if (mark) return mark;
		}
		// Reader and the extracted article can have different DOMs. Use the
		// saved context to distinguish repeated phrases in the source.
		if (highlight.type === 'text' && highlight.textQuote) {
			const range = buildTextRangeFromQuote(highlight, root);
			if (range) return wrapRangeWithMark(range);
		}
		return processContentBasedHighlight(highlight, root);
	} catch (error) {
		debugLog('Highlights', 'Error processing highlight:', error);
	}
}

function processXPathHighlight(highlight: AnyHighlightData, root: HTMLElement): HTMLElement | undefined {
	const element = root.ownerDocument.evaluate(
		highlight.xpath,
		root,
		null,
		XPathResult.FIRST_ORDERED_NODE_TYPE,
		null
	).singleNodeValue as Element;

	if (!element || !root.contains(element)) return;

	const content = normalizeText(highlight.content);
	if (highlight.type === 'element') {
		if (canHighlightElement(element) && normalizeWhitespace(element.textContent || '') === content) {
			return wrapElementWithMark(element);
		}
		return;
	}

	const selectedText = element.textContent?.slice(highlight.startOffset, highlight.endOffset) || '';
	// XPath may resolve to a different block in the extracted article.
	if (!content || normalizeWhitespace(selectedText) !== content) return;
	return wrapTextWithMark(element, highlight);
}

function processContentBasedHighlight(highlight: AnyHighlightData, root: HTMLElement): HTMLElement | undefined {
	const contentDiv = new DOMParser().parseFromString(highlight.content, 'text/html').body;

	// Images and tables cannot take an inline mark. The original element
	// still provides a position for its annotation's Markdown reference.
	const block = contentDiv.firstElementChild;
	if (highlight.type === 'element' && block instanceof HTMLElement && !canHighlightElement(block)) {
		const match = Array.from(root.getElementsByTagName(block.tagName)).find(candidate =>
			candidate instanceof HTMLElement && candidate.isEqualNode(block));
		if (match instanceof HTMLElement) return match;
	}

	const paragraphs = Array.from(contentDiv.querySelectorAll('p'));
	if (paragraphs.length) {
		return processContentParagraphs(paragraphs, root);
	}

	// For non-paragraph blocks (td, li, blockquote, etc.), match by
	// element type to avoid false positives when the same text appears
	// in a different element (e.g., "iPhone 16e" in a <p> AND a <td>).
	const searchText = contentDiv.textContent?.trim();
	if (!searchText) return;
	const sourceRoot = contentDiv.firstElementChild;
	const sourceTag = sourceRoot?.tagName?.toLowerCase();
	if (sourceTag && sourceTag !== 'p') {
		const normalizedSearchText = normalizeWhitespace(searchText);
		const candidates = Array.from(root.querySelectorAll(sourceTag));
		for (const candidate of candidates) {
			const candidateText = candidate.textContent || '';
			if (normalizeWhitespace(candidateText) === normalizedSearchText && canHighlightElement(candidate)) {
				return wrapElementWithMark(candidate);
			}
			const mark = markMatchingText(candidate, searchText);
			if (mark) return mark;
		}
	}

	// The whole-body fallback stays single-node so a range can't span blocks.
	const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let node: Node | null;
	while ((node = walker.nextNode())) {
		const index = node.textContent?.indexOf(searchText) ?? -1;
		if (index === -1) continue;
		const range = root.ownerDocument.createRange();
		range.setStart(node, index);
		range.setEnd(node, index + searchText.length);
		const mark = root.ownerDocument.createElement('mark');
		range.surroundContents(mark);
		return mark;
	}
}

function processContentParagraphs(sourceParagraphs: Element[], root: HTMLElement): HTMLElement | undefined {
	// Strip each target paragraph's text once, reused across every source
	// paragraph and both the exact and substring passes below.
	const targets = Array.from(root.querySelectorAll('p'))
		.map(p => ({ el: p, text: p.textContent?.trim() || '' }));

	let lastMark: HTMLElement | undefined;
	for (const sourceParagraph of sourceParagraphs) {
		const sourceText = sourceParagraph.textContent?.trim();
		if (!sourceText) continue;
		debugLog('Highlights', 'Looking for paragraph:', sourceText);

		// Try an exact whole-paragraph match first.
		const exact = targets.find(t => t.text === sourceText);
		if (exact) {
			debugLog('Highlights', 'Found matching paragraph:', exact.el.outerHTML);
			lastMark = wrapElementWithMark(exact.el);
			continue;
		}

		// A sentence highlighted within a paragraph is stored as that fragment
		// wrapped in a shallow <p>, so it never equals the full paragraph. Mark
		// the substring inside the containing paragraph (fixes #446 / #852).
		const container = targets.find(t => t.text.includes(sourceText));
		if (container) {
			debugLog('Highlights', 'Found containing paragraph for partial highlight:', container.el.outerHTML);
			lastMark = markMatchingText(container.el, sourceText) ?? lastMark;
		}
	}
	return lastMark;
}

function markMatchingText(root: Element, searchText: string): HTMLElement | undefined {
	const startOffset = root.textContent?.indexOf(searchText) ?? -1;
	if (searchText && startOffset !== -1) {
		return wrapTextWithMark(root, { startOffset, endOffset: startOffset + searchText.length });
	}
}
