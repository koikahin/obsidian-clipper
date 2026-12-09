// @vitest-environment jsdom
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import {
	renderTextHighlight,
	clearTextHighlights,
	openHighlightNoteEditor,
	flushHighlightNoteEditor,
	closeHighlightNoteEditor,
} from './highlighter-overlays';
import { applyHighlights, getHighlightNotes, getHighlightRecords, toggleHighlighterMenu, updateHighlights } from './highlighter';
import { getElementXPath } from './dom-utils';

// Capture ranges handed to the CSS Custom Highlight API (not implemented in
// jsdom), so we can assert what renderTextHighlight resolved.
const addedRanges: Range[] = [];

beforeAll(() => {
	class MockHighlight {
		priority = 0;
		add(range: Range) { addedRanges.push(range); }
		clear() { addedRanges.length = 0; }
	}
	(window as unknown as { Highlight: unknown }).Highlight = MockHighlight;
	(globalThis as unknown as { Highlight: unknown }).Highlight = MockHighlight;
	(globalThis as unknown as { CSS: unknown }).CSS = { highlights: new Map() };
});

beforeEach(() => {
	clearTextHighlights();
	addedRanges.length = 0;
});

describe('renderTextHighlight', () => {
	test('resolves a highlight by its stored XPath + offsets', () => {
		document.body.innerHTML = '<p>Hello world.</p>';
		const p = document.querySelector('p')!;
		renderTextHighlight({ id: '1', xpath: getElementXPath(p), startOffset: 0, endOffset: 5 });
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('Hello');
	});

	// Regression: a highlight made in a different DOM (live vs reader, or a
	// regenerated reader view) has a stale XPath. It must still render by
	// falling back to locating its stored content text.
	test('falls back to content text when the XPath is stale', () => {
		document.body.innerHTML =
			'<article><p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p></article>';
		renderTextHighlight({
			id: '2',
			xpath: '/html[1]/body[1]/div[7]/p[42]', // does not resolve
			startOffset: 0,
			endOffset: 0,
			content: '<p>A seismic shift is rocking the healthcare industry.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('A seismic shift is rocking the healthcare industry.');
	});

	test('skips the highlighter UI chrome when searching by content', () => {
		// Same text appears in a reader settings panel; the fallback must match
		// the article copy, not the chrome.
		document.body.innerHTML =
			'<div class="obsidian-reader-settings">Reader settings</div>' +
			'<article><p>Reader settings make the page easier to read.</p></article>';
		renderTextHighlight({
			id: '3',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>Reader settings make the page easier to read.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		const container = addedRanges[0].startContainer.parentElement;
		expect(container?.closest('article')).not.toBeNull();
	});

	// A highlight spanning an inline element (e.g. a link mid-sentence) is split
	// across multiple text nodes; the content fallback must still span them.
	test('falls back across inline elements within the highlighted text', () => {
		document.body.innerHTML = '<article><p>A <a href="#">seismic</a> shift is here.</p></article>';
		renderTextHighlight({
			id: '5',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>A seismic shift is here.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('A seismic shift is here.');
	});

	// A stale XPath can resolve to a *different* element with different text.
	// renderTextHighlight must reject that and re-anchor by content.
	test('rejects an XPath that resolves to the wrong text and falls back', () => {
		document.body.innerHTML =
			'<article><p>Wrong paragraph text.</p><p>Correct sentence to find.</p></article>';
		const wrongP = document.querySelector('p')!;
		renderTextHighlight({
			id: '6',
			xpath: getElementXPath(wrongP), // resolves, but to the wrong paragraph
			startOffset: 0,
			endOffset: 'Wrong paragraph text.'.length,
			content: '<p>Correct sentence to find.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('Correct sentence to find.');
	});

	// The same prose can be spaced differently across DOMs (raw textContent
	// keeps source newlines/indentation). Matching is whitespace-normalized.
	test('matches across differing whitespace', () => {
		document.body.innerHTML = '<article><p>the quick   brown\n      fox jumps over</p></article>';
		renderTextHighlight({
			id: '7',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>the quick brown fox jumps over</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString().replace(/\s+/g, ' ').trim()).toBe('the quick brown fox jumps over');
	});

	// When the exact text occurs more than once, stored prefix/suffix context
	// selects the correct occurrence rather than always the first.
	test('uses prefix/suffix context to pick the right duplicate', () => {
		document.body.innerHTML =
			'<article>' +
			'<p>Intro paragraph. The term applies here. More intro text.</p>' +
			'<p>Second paragraph. The term applies here. Closing remarks.</p>' +
			'</article>';
		const secondP = document.querySelectorAll('p')[1];
		renderTextHighlight({
			id: '8',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>The term applies here.</p>',
			textQuote: { prefix: 'Second paragraph. ', suffix: ' Closing remarks.' },
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('The term applies here.');
		// Must anchor inside the *second* paragraph, not the first.
		expect(secondP.contains(addedRanges[0].startContainer)).toBe(true);
	});

	test('renders nothing when neither XPath nor content matches', () => {
		document.body.innerHTML = '<article><p>Unrelated text.</p></article>';
		renderTextHighlight({
			id: '4',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>This sentence is not on the page.</p>',
		});
		expect(addedRanges).toHaveLength(0);
	});
});

describe('highlight note editor', () => {
	const point = { clientX: 40, clientY: 60 };
	const selector = '.obsidian-highlight-note-editor';
	let paragraph: HTMLParagraphElement;

	beforeEach(() => {
		vi.useFakeTimers();
		Object.defineProperty(Range.prototype, 'getClientRects', {
			configurable: true,
			value: () => [new DOMRect(30, 55, 50, 12)],
		});
		document.body.innerHTML = '<p>Quick brown fox.</p>';
		paragraph = document.querySelector('p')!;
	});

	afterEach(() => {
		closeHighlightNoteEditor();
		if (document.body.classList.contains('obsidian-highlighter-active')) toggleHighlighterMenu(false);
		updateHighlights([]);
		applyHighlights();
		delete (Range.prototype as Partial<Range>).getClientRects;
		vi.useRealTimers();
	});

	function seedHighlight(notes: string[] = []) {
		updateHighlights([{
			id: 'note', type: 'text', xpath: getElementXPath(paragraph), content: 'Quick',
			startOffset: 0, endOffset: 5, notes,
		}]);
		applyHighlights();
	}

	function getInput() {
		return document.querySelector<HTMLTextAreaElement>(`${selector} textarea`)!;
	}

	function editNote(text: string) {
		const input = getInput();
		input.value = text;
		input.dispatchEvent(new Event('input', { bubbles: true }));
		return input;
	}

	function click(target: HTMLElement) {
		target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...point }));
	}

	test('opens and focuses the editor on click without triggering the underlying page click', () => {
		seedHighlight(['Saved note']);
		const pageClick = vi.fn();
		paragraph.addEventListener('click', pageClick);
		click(paragraph);
		expect(pageClick).not.toHaveBeenCalled();
		expect(getInput().value).toBe('Saved note');
		expect(document.activeElement).toBe(getInput());
	});

	test('debounces typing and flushes the latest edit on Escape without leaving highlighter mode', () => {
		toggleHighlighterMenu(true);
		seedHighlight();
		openHighlightNoteEditor('note');
		editNote('First line');
		vi.advanceTimersByTime(2500);
		const input = editNote('First line\nSecond line');
		vi.advanceTimersByTime(2999);
		expect(getHighlightNotes('note')).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(getHighlightNotes('note')).toEqual(['First line\nSecond line']);
		expect(document.activeElement).toBe(input);
		editNote('Saved immediately');
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		expect(getHighlightNotes('note')).toEqual(['Saved immediately']);
		expect(getInput()).toBeNull();
		expect(document.body.classList.contains('obsidian-highlighter-active')).toBe(true);
	});

	test('keeps untouched merged notes distinct, combining them only after an edit', () => {
		seedHighlight(['First note\r\nWith a second line', 'Second note']);
		openHighlightNoteEditor('note');
		expect(getInput().value).toBe('First note\nWith a second line\n\nSecond note');
		closeHighlightNoteEditor();
		expect(getHighlightNotes('note')).toEqual(['First note\r\nWith a second line', 'Second note']);
		openHighlightNoteEditor('note');
		editNote(`${getInput().value}\nUpdated`);
		flushHighlightNoteEditor();
		expect(getHighlightNotes('note')).toEqual(['First note\nWith a second line\n\nSecond note\nUpdated']);
	});

	test('flushes pending text on pagehide and clears a note edited to whitespace', () => {
		seedHighlight();
		openHighlightNoteEditor('note');
		editNote('Pending note');
		window.dispatchEvent(new Event('pagehide'));
		expect(getHighlightNotes('note')).toEqual(['Pending note']);
		editNote(' \n ');
		closeHighlightNoteEditor();
		expect(getHighlightNotes('note')).toEqual([]);
	});

	test('creates a highlight and opens its editor before the click that ends text selection', () => {
		toggleHighlighterMenu(true);
		paragraph.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', ...point }));
		const selection = window.getSelection()!;
		const range = document.createRange();
		range.setStart(paragraph.firstChild!, 0);
		range.setEnd(paragraph.firstChild!, 5);
		selection.removeAllRanges();
		selection.addRange(range);
		paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, ...point }));

		expect(getHighlightRecords()).toHaveLength(1);
		const editor = getInput();
		expect(document.activeElement).toBe(editor);
		const pageClick = vi.fn();
		paragraph.addEventListener('click', pageClick);
		click(paragraph);
		expect(pageClick).not.toHaveBeenCalled();
		expect(getInput()).toBe(editor);
		expect(getHighlightRecords()).toHaveLength(1);
	});

	test('opens the editor for a touch selection reported by native selection handles', () => {
		toggleHighlighterMenu(true);
		paragraph.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', ...point }));
		window.getSelection()!.setBaseAndExtent(paragraph.firstChild!, 0, paragraph.firstChild!, 5);
		document.dispatchEvent(new Event('selectionchange'));
		vi.advanceTimersByTime(300);
		expect(getHighlightRecords()).toHaveLength(1);
		expect(document.activeElement).toBe(getInput());
	});

	test('opens on block highlighting and removes the block from the editor', () => {
		document.elementFromPoint ??= () => null;
		toggleHighlighterMenu(true);
		const figure = document.createElement('figure');
		figure.appendChild(document.createElement('img'));
		document.body.appendChild(figure);
		figure.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', ...point }));
		figure.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, ...point }));
		expect(getHighlightRecords().map(record => record.type)).toEqual(['element']);
		expect(document.activeElement).toBe(getInput());
		document.querySelector<HTMLButtonElement>(`${selector} button`)!.click();
		expect(getInput()).toBeNull();
		expect(getHighlightRecords()).toEqual([]);
	});
});
