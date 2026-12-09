import browser from './browser-polyfill';
import { getElementXPath, getElementByXPath, setElementHTML } from './dom-utils';
import {
	handleMouseUp,
	planHighlightOverlayRects,
	removeExistingHighlights,
	handleTouchStart,
	handleTouchMove,
	syncHoverListener,
	openHighlightNoteEditor,
	closeHighlightNoteEditor,
} from './highlighter-overlays';
import { detectBrowser, addBrowserClassToHtml } from './browser-detection';
import dayjs from 'dayjs';
import { generalSettings, loadSettings } from './storage-utils';
import { normalizeUrl } from './url-utils';
import { isEditingText } from './editable-event';

/**
 * Helper function to create SVG elements
 */
function createSVG(config: {
	width?: string;
	height?: string;
	viewBox?: string;
	className?: string;
	paths?: string[];
	lines?: Array<{x1: string, y1: string, x2: string, y2: string}>;
}): SVGElement {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
	
	if (config.width) svg.setAttribute('width', config.width);
	if (config.height) svg.setAttribute('height', config.height);
	if (config.viewBox) svg.setAttribute('viewBox', config.viewBox);
	if (config.className) svg.setAttribute('class', config.className);
	
	// Default attributes for all SVGs
	svg.setAttribute('fill', 'none');
	svg.setAttribute('stroke', 'currentColor');
	svg.setAttribute('stroke-width', '2');
	svg.setAttribute('stroke-linecap', 'round');
	svg.setAttribute('stroke-linejoin', 'round');
	
	// Add paths
	if (config.paths) {
		config.paths.forEach(pathData => {
			const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			path.setAttribute('d', pathData);
			svg.appendChild(path);
		});
	}
	
	// Add lines
	if (config.lines) {
		config.lines.forEach(lineData => {
			const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
			line.setAttribute('x1', lineData.x1);
			line.setAttribute('y1', lineData.y1);
			line.setAttribute('x2', lineData.x2);
			line.setAttribute('y2', lineData.y2);
			svg.appendChild(line);
		});
	}
	
	return svg;
}

export type AnyHighlightData = TextHighlightData | ElementHighlightData;

export { normalizeUrl } from './url-utils';

export let highlights: AnyHighlightData[] = [];
export let isApplyingHighlights = false;
export let pageTitle: string = '';

// The bridge interface: every highlighter function that reader-script needs.
// content.js exposes an object of this shape on window.__obsidianHighlighter;
// reader.ts's hl() helper returns it when present (case 2: live page + reader),
// or falls back to the direct local import (case 3: standalone reader.html).
declare global {
	interface Window { __obsidianHighlighter?: HighlighterAPI }
}

export interface HighlighterAPI {
	toggleHighlighterMenu: typeof toggleHighlighterMenu;
	handleTextSelection: typeof handleTextSelection;
	highlightElement: typeof highlightElement;
	applyHighlights: typeof applyHighlights;
	loadHighlights: typeof loadHighlights;
	invalidateHighlightCache: typeof invalidateHighlightCache;
	repositionHighlights: typeof repositionHighlights;
	getHighlights: typeof getHighlights;
	getHighlightRecords: typeof getHighlightRecords;
	getHighlightNotes: typeof getHighlightNotes;
	setHighlightNotes: typeof setHighlightNotes;
	openHighlightNoteEditor: (id: string) => void;
	setPageUrl: typeof setPageUrl;
	setPageTitle: typeof setPageTitle;
	updatePageDomainSettings: typeof updatePageDomainSettings;
	clearHighlights: typeof clearHighlights;
	saveHighlights: typeof saveHighlights;
	updateHighlighterMenu: typeof updateHighlighterMenu;
	removeExistingHighlights: () => void;
	ensureHighlighterCSS: () => void;
}

// URL override for extension pages (e.g. reader page) where
// window.location.href is the extension URL, not the article URL.
let pageUrlOverride: string | null = null;

export function setPageUrl(url: string) {
	pageUrlOverride = url;
}

function getPageUrl(): string {
	return pageUrlOverride || window.location.href;
}

export function setPageTitle(title: string) {
	pageTitle = title;
}

export function updatePageDomainSettings(settings: { site?: string; favicon?: string }) {
	const pageUrl = getPageUrl();
	const hostname = new URL(pageUrl).hostname.replace(/^www\./, '');
	const resolved: Partial<DomainSettings> = {};
	if (settings.site) resolved.site = settings.site;
	if (settings.favicon) {
		try {
			resolved.favicon = new URL(settings.favicon, pageUrl).href;
		} catch {
			resolved.favicon = settings.favicon;
		}
	}
	if (!resolved.site && !resolved.favicon) return;
	browser.storage.local.get('domains').then((result: { domains?: Record<string, DomainSettings> }) => {
		const domains = result.domains || {};
		if (!domains[hostname]) {
			domains[hostname] = {};
		}
		Object.assign(domains[hostname], resolved);
		browser.storage.local.set({ domains });
	});
}

export interface DomainSettings {
	site?: string;
	favicon?: string;
}
// Monotonic version counter bumped on any mutation to `highlights`. Cheaper
// dirty-flag than JSON.stringify on the render hot path (every reposition,
// every storage-change sync for long articles ran two full serializations).
let highlightsVersion = 0;
let lastAppliedVersion = -1;
function bumpHighlightsVersion() { highlightsVersion++; }
let originalLinkClickHandlers: WeakMap<HTMLElement, (event: MouseEvent) => void> = new WeakMap();

interface HistoryAction {
	type: 'add' | 'remove' | 'notes';
	oldHighlights: AnyHighlightData[];
	newHighlights: AnyHighlightData[];
}

let highlightHistory: HistoryAction[] = [];
let redoHistory: HistoryAction[] = [];
const MAX_HISTORY_LENGTH = 30;

// Block elements highlighted as a whole unit rather than as the text inside
// them. Click one (in highlighter mode) to highlight the whole block; when a
// selection fully contains one, it becomes a single element highlight instead
// of being split into per-child text highlights.
export const BLOCK_HIGHLIGHT_TAGS = new Set(['FIGURE', 'PICTURE', 'IMG', 'TABLE', 'PRE']);

// Block containers the text-splitting logic uses to split a multi-block
// selection into one TextHighlightData per paragraph-ish block.
const TEXT_BLOCK_SPLIT_TAGS = [
	'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'FIGCAPTION', 'TD', 'TH'
];

export interface HighlightData {
	id: string;
	xpath: string;
	content: string;
	notes?: string[]; // Annotations
	// When one selection crosses multiple blocks, all resulting highlights
	// share a groupId so they delete, clip, and visually associate together.
	groupId?: string;
}

// Surrounding text captured at creation, used to disambiguate which occurrence
// of the highlighted text to re-anchor to when the XPath is stale (cross-DOM).
// The highlighted text itself is derived from `content`, so it isn't stored here.
export interface TextQuoteAnchor {
	prefix: string;
	suffix: string;
}

export interface TextHighlightData extends HighlightData {
	type: 'text';
	startOffset: number;
	endOffset: number;
	textQuote?: TextQuoteAnchor;
}

export interface ElementHighlightData extends HighlightData {
	type: 'element';
}

export interface StoredData {
	highlights: AnyHighlightData[];
	url: string;
	title?: string;
}

export type HighlightsStorage = Record<string, StoredData>;

// Highlights saved before URLs were normalized sit under the raw key until their
// page is next opened. Fold that entry into the normalized one, matching on
// content and keeping whichever copy still has an xpath.
export function reconcileLegacyUrlKey(all: HighlightsStorage, rawUrl: string): void {
	const url = normalizeUrl(rawUrl);
	const legacy = all[rawUrl];
	if (url === rawUrl || !legacy) return;

	const existing = all[url];
	if (!existing) {
		all[url] = { ...legacy, url };
		delete all[rawUrl];
		return;
	}

	const positionByContent = new Map<string, number>();
	existing.highlights.forEach((highlight, index) => {
		if (!positionByContent.has(highlight.content)) positionByContent.set(highlight.content, index);
	});
	for (const highlight of legacy.highlights) {
		const at = positionByContent.get(highlight.content);
		if (at === undefined) {
			positionByContent.set(highlight.content, existing.highlights.length);
			existing.highlights.push(highlight);
		} else if (!existing.highlights[at].xpath && highlight.xpath) {
			existing.highlights[at] = highlight;
		}
	}
	existing.title = existing.title ?? legacy.title;
	delete all[rawUrl];
}

export function updateHighlights(newHighlights: AnyHighlightData[]) {
	const oldHighlights = [...highlights];
	highlights = newHighlights;
	bumpHighlightsVersion();
	addToHistory('add', oldHighlights, newHighlights);
}

// Toggle highlighter mode. When active: mouse/touch listeners that create
// highlights from selections and block-clicks are attached, and the floating
// menu appears. When inactive: creation is off, but the hover-delete affordance
// stays available as long as any highlights exist (managed independently via
// syncHoverListener, which checks highlights.length).
export function toggleHighlighterMenu(isActive: boolean) {
	document.body.classList.toggle('obsidian-highlighter-active', isActive);
	if (isActive) {
		document.addEventListener('mouseup', handleMouseUp);
		document.addEventListener('touchstart', handleTouchStart);
		document.addEventListener('touchmove', handleTouchMove);
		document.addEventListener('touchend', handleMouseUp);
		document.addEventListener('keydown', handleKeyDown);
		disableLinkClicks();
		createHighlighterMenu();
		addBrowserClassToHtml();
		browser.runtime.sendMessage({ action: "highlighterModeChanged", isActive: true });
		applyHighlights();
		// If the user had an active text selection before toggling on,
		// convert it into a highlight immediately.
		const selection = document.getSelection();
		if (selection && !selection.isCollapsed) {
			const id = handleTextSelection(selection);
			if (id) openHighlightNoteEditor(id);
		}
	} else {
		closeHighlightNoteEditor();
		document.removeEventListener('mouseup', handleMouseUp);
		document.removeEventListener('touchstart', handleTouchStart);
		document.removeEventListener('touchmove', handleTouchMove);
		document.removeEventListener('touchend', handleMouseUp);
		document.removeEventListener('keydown', handleKeyDown);
		enableLinkClicks();
		removeHighlighterMenu();
		browser.runtime.sendMessage({ action: "highlighterModeChanged", isActive: false });
	}
	syncHoverListener();
}

export function canUndo(): boolean {
	return highlightHistory.length > 0;
}

export function canRedo(): boolean {
	return redoHistory.length > 0;
}

export function undo() {
	if (canUndo()) {
		const lastAction = highlightHistory.pop();
		if (lastAction) {
			redoHistory.push(lastAction);
			highlights = [...lastAction.oldHighlights];
			bumpHighlightsVersion();
			commitHighlightChanges();
			updateUndoRedoButtons();
		}
	}
}

export function redo() {
	if (canRedo()) {
		const nextAction = redoHistory.pop();
		if (nextAction) {
			highlightHistory.push(nextAction);
			highlights = [...nextAction.newHighlights];
			bumpHighlightsVersion();
			commitHighlightChanges();
			updateUndoRedoButtons();
		}
	}
}

function updateUndoRedoButtons() {
	const undoButton = document.getElementById('obsidian-undo-highlights');
	const redoButton = document.getElementById('obsidian-redo-highlights');

	if (undoButton) {
		undoButton.classList.toggle('active', canUndo());
		undoButton.setAttribute('aria-disabled', (!canUndo()).toString());
	}

	if (redoButton) {
		redoButton.classList.toggle('active', canRedo());
		redoButton.setAttribute('aria-disabled', (!canRedo()).toString());
	}
}

async function handleClipButtonClick(e: Event) {
	e.preventDefault();
	const browserType = await detectBrowser();

	try {
		const response = await browser.runtime.sendMessage({action: "openPopup"});
		if (response && typeof response === 'object' && 'success' in response) {
			if (!response.success) {
				throw new Error((response as { error?: string }).error || 'Unknown error');
			}
		} else {
			throw new Error('Invalid response from background script');
		}
	} catch (error) {
		console.error('Error opening popup:', error);
		if (browserType === 'firefox') {
			alert("Additional permissions required. To open Web Clipper from the highlighter, go to about:config and set this to true:\n\nextensions.openPopupWithoutUserGesture.enabled");
		} else {
			console.error('Failed to open popup:', error);
		}
	}
}

export function createHighlighterMenu() {
	// Check if the menu already exists
	let menu = document.querySelector('.obsidian-highlighter-menu');
	
	// If the menu doesn't exist, create it
	if (!menu) {
		menu = document.createElement('div');
		menu.className = 'obsidian-highlighter-menu';
		document.body.appendChild(menu);
	}
	
	const highlightCount = highlights.length;
	const highlightText = `${highlightCount}`;

	menu.textContent = '';
	
	// Add clip button or no highlights message
	if (highlightCount > 0) {
		const clipButton = document.createElement('button');
		clipButton.id = 'obsidian-clip-button';
		clipButton.className = 'mod-cta';
		clipButton.textContent = 'Clip highlights';
		menu.appendChild(clipButton);
		
		// Add clear highlights button
		const clearButton = document.createElement('button');
		clearButton.id = 'obsidian-clear-highlights';
		clearButton.textContent = highlightText + ' ';
		
		// Add trash icon
		const trashSvg = createSVG({
			width: '16',
			height: '16',
			viewBox: '0 0 24 24',
			className: 'lucide lucide-trash-2',
			paths: [
				'M3 6h18',
				'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6',
				'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2'
			],
			lines: [
				{x1: '10', y1: '11', x2: '10', y2: '17'},
				{x1: '14', y1: '11', x2: '14', y2: '17'}
			]
		});
		clearButton.appendChild(trashSvg);
		menu.appendChild(clearButton);
	} else {
		const noHighlights = document.createElement('span');
		noHighlights.className = 'no-highlights';
		noHighlights.textContent = 'Select elements to highlight';
		menu.appendChild(noHighlights);
	}
	
	// Add undo button
	const undoButton = document.createElement('button');
	undoButton.id = 'obsidian-undo-highlights';
	const undoSvg = createSVG({
		width: '16',
		height: '16',
		viewBox: '0 0 24 24',
		className: 'lucide lucide-undo-2',
		paths: [
			'M9 14 4 9l5-5',
			'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11'
		]
	});
	undoButton.appendChild(undoSvg);
	menu.appendChild(undoButton);
	
	// Add redo button
	const redoButton = document.createElement('button');
	redoButton.id = 'obsidian-redo-highlights';
	const redoSvg = createSVG({
		width: '16',
		height: '16',
		viewBox: '0 0 24 24',
		className: 'lucide lucide-redo-2',
		paths: [
			'm15 14 5-5-5-5',
			'M20 9H9.5A5.5 5.5 0 0 0 4 14.5v0A5.5 5.5 0 0 0 9.5 20H13'
		]
	});
	redoButton.appendChild(redoSvg);
	menu.appendChild(redoButton);
	
	// Add exit button
	const exitButton = document.createElement('button');
	exitButton.id = 'obsidian-exit-highlighter';
	const exitSvg = createSVG({
		width: '16',
		height: '16',
		viewBox: '0 0 24 24',
		className: 'lucide lucide-x',
		paths: [
			'M18 6 6 18',
			'm6 6 12 12'
		]
	});
	exitButton.appendChild(exitSvg);
	menu.appendChild(exitButton);

	// Add event listeners to the buttons we just created
	if (highlightCount > 0) {
		// Use the clearButton and clipButton we already created
		const clearButtonEl = menu.querySelector('#obsidian-clear-highlights') as HTMLButtonElement;
		const clipButtonEl = menu.querySelector('#obsidian-clip-button') as HTMLButtonElement;

		if (clearButtonEl) {
			clearButtonEl.addEventListener('click', clearHighlights);
			clearButtonEl.addEventListener('touchend', (e) => {
				e.preventDefault();
				clearHighlights();
			});
		}

		if (clipButtonEl) {
			clipButtonEl.addEventListener('click', handleClipButtonClick);
			clipButtonEl.addEventListener('touchend', (e) => {
				e.preventDefault();
				handleClipButtonClick(e);
			});
		}
	}

	// Use the buttons we already created
	const exitButtonEl = menu.querySelector('#obsidian-exit-highlighter') as HTMLButtonElement;
	const undoButtonEl = menu.querySelector('#obsidian-undo-highlights') as HTMLButtonElement;
	const redoButtonEl = menu.querySelector('#obsidian-redo-highlights') as HTMLButtonElement;

	if (exitButtonEl) {
		exitButtonEl.addEventListener('click', exitHighlighterMode);
		exitButtonEl.addEventListener('touchend', (e) => {
			e.preventDefault();
			exitHighlighterMode();
		});
	}

	if (undoButtonEl) {
		undoButtonEl.addEventListener('click', undo);
		undoButtonEl.addEventListener('touchend', (e) => {
			e.preventDefault();
			undo();
		});
	}

	if (redoButtonEl) {
		redoButtonEl.addEventListener('click', redo);
		redoButtonEl.addEventListener('touchend', (e) => {
			e.preventDefault();
			redo();
		});
	}

	updateUndoRedoButtons();
}

function removeHighlighterMenu() {
	const menu = document.querySelector('.obsidian-highlighter-menu');
	if (menu) {
		menu.remove();
	}
}

function disableLinkClicks() {
	document.querySelectorAll('a').forEach((link: HTMLElement) => {
		const existingHandler = link.onclick;
		if (existingHandler) {
			originalLinkClickHandlers.set(link, existingHandler as (event: MouseEvent) => void);
		}
		link.onclick = (e: MouseEvent) => {
			e.preventDefault();
			e.stopPropagation();
		};
	});
}

function enableLinkClicks() {
	document.querySelectorAll('a').forEach((link: HTMLElement) => {
		const originalHandler = originalLinkClickHandlers.get(link);
		if (originalHandler) {
			link.onclick = originalHandler;
			originalLinkClickHandlers.delete(link);
		} else {
			link.onclick = null;
		}
	});
}

// Click-to-highlight a block element (figure, picture, img, table, pre).
// Text-containing blocks (paragraphs, headings, etc.) are not highlightable
// by click — those go through selection → TextHighlightData instead.
export function highlightElement(element: Element, notes?: string[]) {
	if (!BLOCK_HIGHLIGHT_TAGS.has(element.tagName.toUpperCase())) return;
	return addHighlights([{
		xpath: getElementXPath(element),
		content: element.outerHTML,
		type: 'element',
		id: nextHighlightId(),
	}], notes);
}

export function handleTextSelection(selection: Selection, notes?: string[]) {
	if (selection.isCollapsed) return;
	const newPieces = getHighlightRanges(selection.getRangeAt(0));
	selection.removeAllRanges();
	if (newPieces.length > 0) return addHighlights(newPieces, notes);
}

// Split a user selection into one highlight per block it crosses.
// A selection can produce:
//   - TextHighlightData per enclosing paragraph-ish block (P, H1-6, LI, etc.)
//   - ElementHighlightData per block-whitelist element (figure, img, table,
//     pre, picture) fully inside the selection.
// Partial selections of a block-whitelist element fall through to text
// highlights for the text inside it (e.g. text inside a <pre> is still text).
function getHighlightRanges(range: Range): AnyHighlightData[] {
	const newHighlights: AnyHighlightData[] = [];
	if (range.collapsed) return newHighlights;

	// Pass 1: collect block-whitelist elements fully contained in the selection.
	const blockElements: Element[] = [];
	const elementIterator = document.createNodeIterator(
		range.commonAncestorContainer,
		NodeFilter.SHOW_ELEMENT,
		{
			acceptNode: (node) => {
				const el = node as Element;
				if (!BLOCK_HIGHLIGHT_TAGS.has(el.tagName.toUpperCase())) return NodeFilter.FILTER_SKIP;
				return rangeFullyContainsElement(range, el)
					? NodeFilter.FILTER_ACCEPT
					: NodeFilter.FILTER_SKIP;
			}
		}
	);
	let el: Node | null;
	while ((el = elementIterator.nextNode())) {
		const element = el as Element;
		// Skip if already captured as an ancestor.
		if (blockElements.some(e => e.contains(element) && e !== element)) continue;
		blockElements.push(element);
	}

	for (const element of blockElements) {
		newHighlights.push({
			xpath: getElementXPath(element),
			content: element.outerHTML,
			type: 'element',
			id: nextHighlightId(),
		});
	}

	// Pass 2: group text nodes by their enclosing text block, skipping any
	// text inside a captured block-whitelist element (already represented).
	const uniqueParentBlocks = new Set<Element>();
	const textNodeIterator = document.createNodeIterator(
		range.commonAncestorContainer,
		NodeFilter.SHOW_TEXT,
		{
			acceptNode: (node) => {
				if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT;
				if (!node.nodeValue || node.nodeValue.trim().length === 0) return NodeFilter.FILTER_REJECT;
				if (blockElements.some(e => e.contains(node))) return NodeFilter.FILTER_REJECT;
				return NodeFilter.FILTER_ACCEPT;
			}
		}
	);

	let currentTextNode;
	while ((currentTextNode = textNodeIterator.nextNode())) {
		const block = getClosestTextBlock(currentTextNode);
		if (block) uniqueParentBlocks.add(block);
	}

	const sortedBlocks = Array.from(uniqueParentBlocks).sort((a, b) => {
		const pos = a.compareDocumentPosition(b);
		if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
		if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
		return 0;
	});

	for (const blockElement of sortedBlocks) {
		const blockRange = document.createRange();

		let startContainer = range.startContainer;
		let startOffset = range.startOffset;
		let endContainer = range.endContainer;
		let endOffset = range.endOffset;

		if (!blockElement.contains(startContainer) && blockElement !== startContainer) {
			const firstText = findFirstTextNode(blockElement);
			if (!firstText) continue;
			startContainer = firstText;
			startOffset = 0;
		}
		if (!blockElement.contains(endContainer) && blockElement !== endContainer) {
			const lastText = findLastTextNode(blockElement);
			if (!lastText) continue;
			endContainer = lastText;
			endOffset = lastText.textContent?.length || 0;
		}

		try {
			blockRange.setStart(startContainer, startOffset);
			blockRange.setEnd(endContainer, endOffset);
			if (blockRange.collapsed) continue;
			if (!blockElement.contains(blockRange.commonAncestorContainer) && blockElement !== blockRange.commonAncestorContainer) continue;

			// Wrap the selection fragment in a shallow clone of the block so
			// each piece keeps its own <p>/<li>/etc. Range.cloneContents()
			// strips inline ancestors (<em>, <strong>, <a>, …) when the range
			// is entirely inside them, so we walk up from the range's common
			// ancestor and re-wrap in each one up to (not including) the block.
			const innerHtml = sanitizeAndPreserveFormatting(serializeRangePreservingAncestors(blockRange, blockElement));
			if (innerHtml.trim() === '') continue;
			const wrapper = blockElement.cloneNode(false) as Element;
			setElementHTML(wrapper, innerHtml);
			const htmlContent = wrapper.outerHTML;

			const textStartOffset = getTextOffset(blockElement, blockRange.startContainer, blockRange.startOffset);
			const textEndOffset = getTextOffset(blockElement, blockRange.endContainer, blockRange.endOffset);
			newHighlights.push({
				xpath: getElementXPath(blockElement),
				content: htmlContent,
				type: 'text',
				id: nextHighlightId(),
				startOffset: textStartOffset,
				endOffset: textEndOffset,
				textQuote: createTextQuoteAnchor(blockElement, textStartOffset, textEndOffset),
			});
		} catch (e) {
			console.warn('Error creating text highlight for block:', blockElement, e);
		}
	}

	return newHighlights;
}

// Clone the range contents, then re-wrap in any inline ancestors that live
// between the range and the block boundary. Range.cloneContents() only
// includes ancestors the range actually crosses, so a selection entirely
// inside a chain like <p><em><a>text</a></em></p> would otherwise lose the
// <em> and <a>. Walking from the range's commonAncestor back up to (not
// including) the block lets us restore them.
function serializeRangePreservingAncestors(range: Range, block: Element): string {
	const fragment = range.cloneContents();
	let ancestor: Node | null = range.commonAncestorContainer;
	if (ancestor?.nodeType === Node.TEXT_NODE) ancestor = ancestor.parentElement;
	const wrappers: Element[] = [];
	while (ancestor && ancestor !== block && ancestor.nodeType === Node.ELEMENT_NODE) {
		wrappers.push(ancestor as Element);
		ancestor = (ancestor as Element).parentElement;
	}
	let wrapped: Node = fragment;
	for (const w of wrappers) {
		const clone = w.cloneNode(false) as Element;
		clone.appendChild(wrapped);
		wrapped = clone;
	}
	const temp = document.createElement('div');
	temp.appendChild(wrapped);
	const serializer = new XMLSerializer();
	let html = '';
	for (const node of Array.from(temp.childNodes)) {
		if (node.nodeType === Node.ELEMENT_NODE) html += serializer.serializeToString(node);
		else if (node.nodeType === Node.TEXT_NODE) html += node.textContent;
	}
	return html;
}

function rangeFullyContainsElement(range: Range, element: Element): boolean {
	const elRange = document.createRange();
	try {
		elRange.selectNode(element);
		return range.compareBoundaryPoints(Range.START_TO_START, elRange) <= 0 &&
			range.compareBoundaryPoints(Range.END_TO_END, elRange) >= 0;
	} catch {
		return false;
	} finally {
		elRange.detach();
	}
}

// Sanitize HTML content while preserving formatting
function sanitizeAndPreserveFormatting(html: string): string {
	// Use DOMParser for safer HTML parsing
	const parser = new DOMParser();
	const doc = parser.parseFromString(html, 'text/html');

	// Remove any script tags
	doc.querySelectorAll('script').forEach(el => el.remove());

	// Strip inline style attributes — highlights should store semantic HTML, not presentation
	doc.querySelectorAll('[style]').forEach(el => el.removeAttribute('style'));

	// Get the body content and serialize it back
	const serializer = new XMLSerializer();
	let result = '';

	// Serialize all child nodes of the body
	Array.from(doc.body.childNodes).forEach(node => {
		if (node.nodeType === Node.ELEMENT_NODE) {
			result += serializer.serializeToString(node);
		} else if (node.nodeType === Node.TEXT_NODE) {
			result += node.textContent;
		}
	});

	// Close any unclosed tags
	return balanceTags(result);
}

// Balance HTML tags to ensure proper nesting
function balanceTags(html: string): string {
	const openingTags: string[] = [];
	const regex = /<\/?([a-z]+)[^>]*>/gi;
	let match;

	while ((match = regex.exec(html)) !== null) {
		if (match[0].startsWith('</')) {
			// Closing tag
			const lastOpenTag = openingTags.pop();
			if (lastOpenTag !== match[1].toLowerCase()) {
				// Mismatched tag, add it back
				if (lastOpenTag) openingTags.push(lastOpenTag);
			}
		} else {
			// Opening tag
			openingTags.push(match[1].toLowerCase());
		}
	}

	// Close any remaining open tags
	let balancedHtml = html;
	while (openingTags.length > 0) {
		const tag = openingTags.pop();
		balancedHtml += `</${tag}>`;
	}

	return balancedHtml;
}

// Calculate the text offset within a container element
function getTextOffset(container: Element, targetNode: Node, targetOffset: number): number {
	// TreeWalker.currentNode initially points at the root element (the filter
	// only affects traversal, not the starting position). Advance past it so
	// we only sum actual text nodes — otherwise we add the whole container's
	// textContent.length at the start and overshoot every offset.
	const treeWalker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
	let offset = 0;
	let node: Node | null = treeWalker.nextNode();
	while (node) {
		if (node === targetNode) return offset + targetOffset;
		offset += node.textContent?.length || 0;
		node = treeWalker.nextNode();
	}
	return offset;
}

// Capture ~64 chars of text on each side of a highlight within its block, used
// to pick the right occurrence when re-anchoring by text across DOMs.
const TEXT_QUOTE_CONTEXT_LENGTH = 64;

export function createTextQuoteAnchor(container: Element, startOffset: number, endOffset: number): TextQuoteAnchor | undefined {
	const text = container.textContent || '';
	if (!text.slice(startOffset, endOffset).trim()) return undefined;
	return {
		prefix: text.slice(Math.max(0, startOffset - TEXT_QUOTE_CONTEXT_LENGTH), startOffset),
		suffix: text.slice(endOffset, endOffset + TEXT_QUOTE_CONTEXT_LENGTH),
	};
}

let lastHighlightId = 0;

function nextHighlightId(): string {
	lastHighlightId = Math.max(Date.now(), lastHighlightId + 1);
	while (highlights.some(h => h.id === String(lastHighlightId))) lastHighlightId++;
	return String(lastHighlightId);
}

function addHighlights(newPieces: AnyHighlightData[], notes: string[] = []): string {
	const oldHighlights = highlights;
	const working = [...oldHighlights];
	const mergedPieces = new Set<AnyHighlightData>();
	const absorbedPieces = new Set<AnyHighlightData>();
	const absorbedGroups = new Set<string>();

	for (const piece of newPieces) {
		let merged = piece;
		let overlap = working.findIndex(h => doHighlightsOverlap(h, merged) || areHighlightsAdjacent(h, merged));
		while (overlap !== -1) {
			const [existing] = working.splice(overlap, 1);
			mergedPieces.delete(existing);
			absorbedPieces.add(existing);
			if (existing.groupId) absorbedGroups.add(existing.groupId);
			merged = mergeHighlights(existing, merged);
			// The merged range may now reach a highlight the new piece didn't touch.
			overlap = working.findIndex(h => doHighlightsOverlap(h, merged) || areHighlightsAdjacent(h, merged));
		}
		working.push(merged);
		mergedPieces.add(merged);
	}

	const isAbsorbedGroup = (h: AnyHighlightData) => h.groupId !== undefined && absorbedGroups.has(h.groupId);
	sortHighlightRecords(working);
	const logicalPieces = working.filter(h => mergedPieces.has(h) || isAbsorbedGroup(h));
	const lastPiece = logicalPieces[logicalPieces.length - 1];
	const logicalPieceSet = new Set(logicalPieces);
	const allNotes = oldHighlights
		.filter(h => absorbedPieces.has(h) || isAbsorbedGroup(h))
		.flatMap(h => h.notes ?? [])
		.concat(notes);
	const groupId = oldHighlights.find(isAbsorbedGroup)?.groupId
		?? (logicalPieces.length > 1 ? `grp_${newPieces[0].id}` : undefined);

	const next = working.map(h => {
		if (!logicalPieceSet.has(h)) return h;
		const grouped = h.groupId === groupId ? h : { ...h, groupId };
		return withHighlightNotes(grouped, h === lastPiece ? allNotes : []);
	});
	if (next.length !== oldHighlights.length || next.some((h, i) => h !== oldHighlights[i])) {
		highlights = next;
		bumpHighlightsVersion();
		addToHistory('add', oldHighlights, next);
		commitHighlightChanges();
	}
	return lastPiece.id;
}

function sortHighlightRecords(records: AnyHighlightData[]) {
	// Precompute positions once. The previous implementation called
	// getElementByXPath and getBoundingClientRect inside the comparator, which
	// forced synchronous layout O(n log n) times per sort.
	const positions = new Map<AnyHighlightData, { top: number; left: number; element: Element }>();
	for (const h of records) {
		const el = getElementByXPath(h.xpath);
		if (el) {
			const rect = el.getBoundingClientRect();
			positions.set(h, { top: rect.top + window.scrollY, left: rect.left, element: el });
		}
	}
	records.sort((a, b) => {
		const pa = positions.get(a);
		const pb = positions.get(b);
		if (!pa || !pb) return 0;
		const dy = pa.top - pb.top;
		if (dy !== 0) return dy;
		if (a.type === 'text' && b.type === 'text' && a.xpath === b.xpath) {
			return a.startOffset - b.startOffset;
		}
		const dx = pa.left - pb.left;
		if (dx !== 0) return dx;
		const order = pa.element.compareDocumentPosition(pb.element);
		if (order & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
		if (order & Node.DOCUMENT_POSITION_PRECEDING) return 1;
		return 0;
	});
}

export function sortHighlights() {
	highlights = [...highlights];
	sortHighlightRecords(highlights);
}

function doHighlightsOverlap(highlight1: AnyHighlightData, highlight2: AnyHighlightData): boolean {
	// Same xpath means the same element by construction — short-circuit before
	// the DOM lookup, which can fail for namespaced elements (MathML, SVG)
	// because document.evaluate() doesn't resolve unprefixed names outside
	// the HTML namespace. Without this, re-clicking a <math> produces duplicates.
	if (highlight1.xpath === highlight2.xpath) {
		if (highlight1.type === 'text' && highlight2.type === 'text') {
			return highlight1.startOffset < highlight2.endOffset && highlight2.startOffset < highlight1.endOffset;
		}
		return true;
	}

	const element1 = getElementByXPath(highlight1.xpath);
	const element2 = getElementByXPath(highlight2.xpath);

	if (!element1 || !element2) return false;

	// Check if one element contains the other
	return element1.contains(element2) || element2.contains(element1);
}

function areHighlightsAdjacent(highlight1: AnyHighlightData, highlight2: AnyHighlightData): boolean {
	if (highlight1.type === 'text' && highlight2.type === 'text' && highlight1.xpath === highlight2.xpath) {
		return highlight1.endOffset === highlight2.startOffset || highlight2.endOffset === highlight1.startOffset;
	}
	return false;
}

function mergeHighlights(h1: AnyHighlightData, h2: AnyHighlightData): AnyHighlightData {
	// Element + text on the same region: the element wins (covers the whole block).
	if (h1.type === 'element' && h2.type === 'text') return h1;
	if (h2.type === 'element' && h1.type === 'text') return h2;

	// Same xpath = same element. Merge text offsets; dedupe element highlights.
	// Done without DOM resolution so this works for MathML/SVG (document.evaluate
	// can't find namespaced nodes in HTML docs).
	if (h1.xpath === h2.xpath) {
		if (h1.type === 'text' && h2.type === 'text') {
			const startOffset = Math.min(h1.startOffset, h2.startOffset);
			const endOffset = Math.max(h1.endOffset, h2.endOffset);
			if (startOffset === h1.startOffset && endOffset === h1.endOffset) return h1;
			if (startOffset === h2.startOffset && endOffset === h2.endOffset) return h2;
			const el = getElementByXPath(h1.xpath);
			return {
				...h1,
				content: el?.textContent?.slice(startOffset, endOffset) ?? h1.content,
				startOffset,
				endOffset,
				textQuote: el ? createTextQuoteAnchor(el, startOffset, endOffset) : undefined,
			};
		}
		return h1;
	}

	// Different xpaths — reachable when one contains the other (caller only
	// merges overlapping highlights). Outer wins; inner is absorbed.
	const el1 = getElementByXPath(h1.xpath);
	const el2 = getElementByXPath(h2.xpath);
	if (el1 && el2) {
		if (el1.contains(el2)) return h1;
		if (el2.contains(el1)) return h2;
	}
	return h1;
}

let highlightSaveQueue: Promise<void> = Promise.resolve();
const pendingHighlightSaves = new Map<string, number>();
let storageSyncVersion = 0;

export function saveHighlights() {
	const rawUrl = getPageUrl();
	const url = normalizeUrl(rawUrl);
	const title = pageTitle || document.title || undefined;
	const data: StoredData = { highlights, url, title };
	pendingHighlightSaves.set(url, (pendingHighlightSaves.get(url) ?? 0) + 1);

	// Keep read-modify-write operations in order when the user edits again
	// before the previous save has reached extension storage.
	highlightSaveQueue = highlightSaveQueue.then(async () => {
		const result = await browser.storage.local.get('highlights');
		const allHighlights = (result.highlights || {}) as HighlightsStorage;
		if (data.highlights.length) {
			allHighlights[url] = data;
		} else {
			delete allHighlights[url];
			if (rawUrl !== url) delete allHighlights[rawUrl];
		}
		await browser.storage.local.set({ highlights: allHighlights });
	}).catch(error => {
		console.error('Failed to save highlights:', error);
	}).finally(() => {
		const remaining = (pendingHighlightSaves.get(url) ?? 1) - 1;
		if (remaining) pendingHighlightSaves.set(url, remaining);
		else pendingHighlightSaves.delete(url);
	});
	if (data.highlights.length > 0) {
		const ogSiteName = document.querySelector('meta[property="og:site_name"]')?.getAttribute('content');
		if (ogSiteName) {
			const hostname = new URL(rawUrl).hostname.replace(/^www\./, '');
			browser.storage.local.get('domains').then((result: { domains?: Record<string, DomainSettings> }) => {
				const domains = result.domains || {};
				if (!domains[hostname]?.site) {
					if (!domains[hostname]) domains[hostname] = {};
					domains[hostname].site = ogSiteName;
					browser.storage.local.set({ domains });
				}
			});
		}
	}
	return highlightSaveQueue;
}

export function invalidateHighlightCache() {
	lastAppliedVersion = -1;
}

export function repositionHighlights() {
	invalidateHighlightCache();
	applyHighlights();
}

export function applyHighlights() {
	if (isApplyingHighlights) return;
	if (highlightsVersion === lastAppliedVersion) return;

	isApplyingHighlights = true;

	// Always clear — deleting the last highlight must also tear down its
	// overlay, so we can't early-return on highlights.length === 0.
	removeExistingHighlights();

	highlights.forEach((highlight) => {
		// container may be null when the stored XPath doesn't resolve against the
		// current DOM (e.g. highlight made in a different view — live vs reader,
		// or a regenerated reader). planHighlightOverlayRects handles that: text
		// highlights re-anchor by content, element highlights skip.
		const container = getElementByXPath(highlight.xpath);
		planHighlightOverlayRects(container, highlight);
	});

	lastAppliedVersion = highlightsVersion;
	isApplyingHighlights = false;
	syncHoverListener();
}

// Apply, save, and update UI after highlight changes.
// The popup/side-panel detects changes via storage.local.onChanged.
function commitHighlightChanges() {
	applyHighlights();
	saveHighlights();
	updateHighlighterMenu();
}

export function getHighlights(): string[] {
	return highlights.map(h => h.content);
}

export function getHighlightRecords(): AnyHighlightData[] {
	return [...highlights];
}

function getLogicalHighlightPieces(id: string): AnyHighlightData[] {
	const piece = highlights.find(h => h.id === id);
	if (!piece) return [];
	return piece.groupId ? highlights.filter(h => h.groupId === piece.groupId) : [piece];
}

export function getHighlightNotes(id: string): string[] {
	return getLogicalHighlightPieces(id).flatMap(h => h.notes ?? []);
}

function withHighlightNotes(piece: AnyHighlightData, notes: string[]): AnyHighlightData {
	if (!notes.length) {
		if (!piece.notes?.length) return piece;
		const { notes: _, ...withoutNotes } = piece;
		return withoutNotes;
	}
	if (piece.notes?.length === notes.length && piece.notes.every((note, i) => note === notes[i])) {
		return piece;
	}
	return { ...piece, notes: [...notes] };
}

export function setHighlightNotes(id: string, notes: string[]): void {
	const pieces = getLogicalHighlightPieces(id);
	if (!pieces.length) return;
	sortHighlightRecords(pieces);
	const lastPiece = pieces[pieces.length - 1];
	const pieceSet = new Set(pieces);
	const next = highlights.map(h => pieceSet.has(h) ? withHighlightNotes(h, h === lastPiece ? notes : []) : h);
	if (next.every((h, i) => h === highlights[i])) return;

	const oldHighlights = highlights;
	highlights = next;
	const wasApplied = lastAppliedVersion === highlightsVersion;
	bumpHighlightsVersion();
	// Editing a note leaves its range and overlay unchanged.
	if (wasApplied) lastAppliedVersion = highlightsVersion;
	addToHistory('notes', oldHighlights, next);
	saveHighlights();
}

// Group highlights that share a groupId (produced by a single multi-block
// selection) so export/display treats them as one logical highlight. Ungrouped
// highlights pass through as single-element arrays. Order is preserved.
export function groupHighlights(highlights: AnyHighlightData[]): AnyHighlightData[][] {
	const groups: AnyHighlightData[][] = [];
	const byGroupId = new Map<string, AnyHighlightData[]>();
	for (const h of highlights) {
		if (h.groupId) {
			const existing = byGroupId.get(h.groupId);
			if (existing) {
				existing.push(h);
				continue;
			}
			const arr: AnyHighlightData[] = [h];
			byGroupId.set(h.groupId, arr);
			groups.push(arr);
		} else {
			groups.push([h]);
		}
	}
	return groups;
}

export interface ExportedHighlight {
	text: string;
	timestamp: string;
	notes?: string[];
}

// Export shape used by every highlight-export surface (highlights.html,
// options-page export, clip-to-Obsidian content-extractor). Coalesces group
// members into one entry, joining content with blank lines; merges notes.
// `transformContent` lets the clipper path run its content through
// createMarkdownContent while the JSON exports pass it through verbatim.
export function collapseGroupsForExport(
	highlights: AnyHighlightData[],
	transformContent?: (content: string) => string,
): ExportedHighlight[] {
	return groupHighlights(highlights).map(group => {
		const parts = transformContent
			? group.map(h => transformContent(h.content))
			: group.map(h => h.content);
		const mergedNotes = group.flatMap(h => h.notes ?? []);
		const entry: ExportedHighlight = {
			text: parts.join('\n\n'),
			timestamp: dayjs(parseInt(group[0].id)).toISOString(),
		};
		if (mergedNotes.length > 0) entry.notes = mergedNotes;
		return entry;
	});
}

// Inverse of collapseGroupsForExport, for files written before exports carried
// full records. A group arrives as one entry with its members joined by a blank
// line, so split them apart and regroup. Ids come from the entry timestamp, with
// later members offset to keep their order.
export function expandExportedEntries(
	entries: { text: string; timestamp?: string; notes?: string[] }[],
): TextHighlightData[] {
	const records: TextHighlightData[] = [];

	entries.forEach((entry, entryIndex) => {
		const parsed = entry.timestamp ? dayjs(entry.timestamp) : null;
		const baseMs = parsed && parsed.isValid() ? parsed.valueOf() : Date.now();
		const parts = entry.text.split('\n\n').filter(part => part.length > 0);
		const groupId = parts.length > 1 ? `import-${baseMs}-${entryIndex}` : undefined;

		parts.forEach((part, index) => {
			records.push({
				id: String(baseMs + index),
				type: 'text',
				xpath: '',
				startOffset: 0,
				endOffset: 0,
				content: part,
				...(groupId ? { groupId } : {}),
				...(index === parts.length - 1 && entry.notes?.length ? { notes: [...entry.notes] } : {}),
			});
		});
	});

	return records;
}

export interface ExportedPage {
	url: string;
	title?: string;
	highlights: ExportedHighlight[];
	data: AnyHighlightData[];
}

// One page of a highlights export file. `highlights` is the readable view and
// must keep the same shape as the {{highlights}} template variable, so DOM
// internals go in `data`, which lets an import restore the page exactly.
export function buildExportedPage(
	url: string,
	highlights: AnyHighlightData[],
	title?: string,
): ExportedPage {
	return {
		url,
		...(title ? { title } : {}),
		highlights: collapseGroupsForExport(highlights),
		data: highlights,
	};
}

// Cross-tab sync: when another tab/extension page (e.g. highlights.html)
// deletes or modifies highlights for this URL, pick up the change.
// The bridge check ensures only the owning module instance acts: if the
// bridge exists and points to a DIFFERENT copy of applyHighlights (i.e.,
// we're reader-script but content.js owns the bridge), we skip — content.js's
// listener will handle it. Without this, both bundles render and you get
// duplicate overlays / delete buttons.
browser.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local' || !changes.highlights) return;
	const bridge = window.__obsidianHighlighter;
	if (bridge && bridge.applyHighlights !== applyHighlights) return;
	const url = normalizeUrl(getPageUrl());
	const syncVersion = ++storageSyncVersion;
	if (pendingHighlightSaves.has(url)) return;
	const newAll = (changes.highlights.newValue || {}) as HighlightsStorage;
	const newForUrl = newAll[url]?.highlights ?? [];
	if (JSON.stringify(newForUrl) === JSON.stringify(highlights)) return;

	// An event for an older local save can arrive after the save queue drains.
	// Load the current stored value before replacing the active highlights.
	const localVersion = highlightsVersion;
	browser.storage.local.get('highlights').then(result => {
		if (syncVersion !== storageSyncVersion || localVersion !== highlightsVersion
			|| pendingHighlightSaves.has(url) || url !== normalizeUrl(getPageUrl())) return;
		const all = (result.highlights || {}) as HighlightsStorage;
		const current = all[url]?.highlights ?? [];
		if (JSON.stringify(current) === JSON.stringify(highlights)) return;
		highlights = current;
		bumpHighlightsVersion();
		applyHighlights();
		updateHighlighterMenu();
	}).catch(error => console.error('Failed to sync highlights:', error));
});

export async function loadHighlights() {
	const url = normalizeUrl(getPageUrl());
	const rawUrl = getPageUrl();
	const result = await browser.storage.local.get('highlights');
	const allHighlights = (result.highlights || {}) as HighlightsStorage;

	// Check normalized key first, then fall back to raw URL for old entries
	let storedData = allHighlights[url];
	if (!storedData && rawUrl !== url && allHighlights[rawUrl]) {
		// Migrate old entry to normalized key
		storedData = allHighlights[rawUrl];
		storedData.url = url;
		allHighlights[url] = storedData;
		delete allHighlights[rawUrl];
		browser.storage.local.set({ highlights: allHighlights });
	}

	if (storedData && Array.isArray(storedData.highlights) && storedData.highlights.length > 0) {
		highlights = storedData.highlights;
		const migrated = migrateStoredHighlights();
		bumpHighlightsVersion();
		await loadSettings();
		// Always render so the click-to-remove affordance works regardless
		// of highlighter mode.
		applyHighlights();
		if (generalSettings.alwaysShowHighlights) {
			document.body.classList.add('obsidian-highlighter-always-show');
		}
		if (migrated) saveHighlights();
	} else {
		highlights = [];
		bumpHighlightsVersion();
	}
	lastAppliedVersion = highlightsVersion;
}

// One-time migration for highlights saved before the Highlighter 2.0 refactor.
// Returns true if any data was changed (caller should persist).
function migrateStoredHighlights(): boolean {
	let changed = false;
	for (let i = highlights.length - 1; i >= 0; i--) {
		const h = highlights[i];

		// 1. Convert removed 'complex' type → 'element' (renders as overlay).
		if ((h as any).type === 'complex') {
			(h as any).type = 'element';
			delete (h as any).startOffset;
			delete (h as any).endOffset;
			changed = true;
		}

		// 2. Fix inflated text offsets. Old getTextOffset/findTextNodeAtOffset
		//    both included the root element's textContent.length on the first
		//    TreeWalker iteration (a bug that canceled at render time). After
		//    the fix, offsets are natural character positions. Detect old format
		//    by checking startOffset >= textContent.length — in new format,
		//    startOffset is always < textContent.length.
		if (h.type === 'text') {
			const el = getElementByXPath(h.xpath);
			if (el) {
				const len = el.textContent?.length ?? 0;
				if (len > 0 && h.startOffset >= len) {
					h.startOffset -= len;
					h.endOffset -= len;
					changed = true;
				}
				// 3. Backfill the text-quote anchor for highlights saved before it
				//    existed, so they can re-anchor across DOMs like new ones.
				if (!h.textQuote) {
					h.textQuote = createTextQuoteAnchor(el, h.startOffset, h.endOffset);
					if (h.textQuote) changed = true;
				}
			}
		}
	}
	return changed;
}

export function clearHighlights() {
	const url = normalizeUrl(getPageUrl());
	const oldHighlights = highlights;
	highlights = [];
	bumpHighlightsVersion();
	applyHighlights();
	updateHighlighterMenu();
	if (oldHighlights.length) addToHistory('remove', oldHighlights, []);
	void saveHighlights().then(() => {
		console.log('Highlights cleared for:', url);
		browser.runtime.sendMessage({ action: "highlightsCleared" });
	});
}

export function updateHighlighterMenu() {
	removeHighlighterMenu();
	if (document.body.classList.contains('obsidian-highlighter-active')) {
		createHighlighterMenu();
	}
}

function handleKeyDown(event: KeyboardEvent) {
	if (event.defaultPrevented || event.isComposing || isEditingText(event)) return;
	if (event.key === 'Escape' && document.body.classList.contains('obsidian-highlighter-active')) {
		exitHighlighterMode();
	} else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
		event.preventDefault();
		if (event.shiftKey) {
			redo();
		} else {
			undo();
		}
	}
}

function exitHighlighterMode() {
	console.log('Exiting highlighter mode');
	toggleHighlighterMenu(false);
	browser.runtime.sendMessage({ action: "setHighlighterMode", isActive: false });

	// Remove highlight overlays if "Always show highlights" is off
	if (!generalSettings.alwaysShowHighlights) {
		removeExistingHighlights();
	}
}

function addToHistory(type: 'add' | 'remove' | 'notes', oldHighlights: AnyHighlightData[], newHighlights: AnyHighlightData[]) {
	highlightHistory.push({ type, oldHighlights, newHighlights });
	if (highlightHistory.length > MAX_HISTORY_LENGTH) {
		highlightHistory.shift();
	}
	// Clear redo history when a new action is performed
	redoHistory = [];
	updateUndoRedoButtons();
}

// Nearest ancestor block that wraps a text selection fragment (the unit by
// which a multi-block selection is split into separate highlights).
function getClosestTextBlock(node: Node | null): Element | null {
	let current: Node | null = node;
	while (current) {
		if (current.nodeType === Node.ELEMENT_NODE) {
			const el = current as Element;
			// Transcript timestamp <strong> must not act as a block — otherwise
			// a cross-segment selection walks up past it and snaps to the outer
			// <p>, pulling the timestamp column into the highlight.
			if (el.parentElement?.classList.contains('transcript-segment')) {
				if (el.tagName === 'STRONG') return null;
				if (el.classList.contains('transcript-segment-text')) return el;
			}
			const tag = el.tagName.toUpperCase();
			if (TEXT_BLOCK_SPLIT_TAGS.includes(tag)) {
				// A <p> wrapped in a semantic container (LI, BLOCKQUOTE,
				// FIGCAPTION) is common markup; prefer the container so the
				// stored content carries the wrapper and renders with its
				// styling in highlights.html.
				if (tag === 'P') {
					const parentTag = el.parentElement?.tagName.toUpperCase();
					if (parentTag === 'LI' || parentTag === 'BLOCKQUOTE' || parentTag === 'FIGCAPTION') {
						return el.parentElement!;
					}
				}
				return el;
			}
		}
		current = current.parentElement;
	}
	return null;
}

function findFirstTextNode(element: Element): Text | null {
	const treeWalker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	return treeWalker.firstChild() as Text | null;
}

function findLastTextNode(element: Element): Text | null {
	const treeWalker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	let lastNode = null;
	let currentNode;
	while(currentNode = treeWalker.nextNode()) {
		lastNode = currentNode;
	}
	return lastNode as Text | null;
}
