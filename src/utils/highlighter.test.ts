// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, expect, vi } from 'vitest';
import browser from './browser-polyfill';
import {
	applyHighlights,
	collapseGroupsForExport,
	createTextQuoteAnchor,
	expandExportedEntries,
	getHighlightNotes,
	getHighlightRecords,
	groupHighlights,
	handleTextSelection,
	highlightElement,
	redo,
	saveHighlights,
	setHighlightNotes,
	undo,
	updateHighlights,
} from './highlighter';
import type { HighlightsStorage } from './highlighter';

const storageEvents = vi.hoisted(() => ({ listener: undefined as Parameters<typeof browser.storage.onChanged.addListener>[0] | undefined }));
vi.mock('./browser-polyfill', async importOriginal => {
	const { default: original } = await importOriginal<typeof import('./browser-polyfill')>();
	return {
		default: {
			...original,
			storage: {
				...original.storage,
				onChanged: {
					...original.storage.onChanged,
					addListener: (listener: typeof storageEvents.listener) => { storageEvents.listener = listener; },
				},
			},
		},
	};
});

function container(text: string): Element {
	const el = document.createElement('p');
	el.textContent = text;
	return el;
}

describe('createTextQuoteAnchor', () => {
	test('captures the text on each side of the selection', () => {
		const el = container('Intro. The term applies here. Outro.');
		const start = 'Intro. '.length;
		const end = start + 'The term applies here.'.length;
		expect(createTextQuoteAnchor(el, start, end)).toEqual({
			prefix: 'Intro. ',
			suffix: ' Outro.',
		});
	});

	test('returns an empty prefix when the selection starts the block', () => {
		const el = container('The term applies here. Outro.');
		const anchor = createTextQuoteAnchor(el, 0, 'The term applies here.'.length);
		expect(anchor?.prefix).toBe('');
		expect(anchor?.suffix).toBe(' Outro.');
	});

	test('caps context at 64 characters per side', () => {
		const pad = 'x'.repeat(100);
		const el = container(`${pad}MIDDLE${pad}`);
		const anchor = createTextQuoteAnchor(el, 100, 106)!;
		expect(anchor.prefix).toBe('x'.repeat(64));
		expect(anchor.suffix).toBe('x'.repeat(64));
	});

	test('returns undefined for a whitespace-only selection', () => {
		const el = container('before    after');
		expect(createTextQuoteAnchor(el, 'before'.length, 'before    '.length)).toBeUndefined();
	});
});

function selectText(start: string, end: string, notes?: string[]): string {
	const range = document.createRange();
	range.setStart(document.querySelector(start)!.firstChild!, 0);
	const endNode = document.querySelector(end)!.firstChild!;
	range.setEnd(endNode, endNode.textContent!.length);
	const selection = document.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
	return handleTextSelection(selection, notes)!;
}

describe('logical highlight notes', () => {
	beforeEach(() => {
		document.elementFromPoint ??= () => null;
		document.body.innerHTML = '<p id="first">First</p><p id="second">Second</p><p id="third">Third</p><p id="fourth">Fourth</p>';
		updateHighlights([]);
	});

	afterEach(async () => {
		updateHighlights([]);
		applyHighlights();
		await saveHighlights();
		vi.restoreAllMocks();
	});

	test('stores one copy after the last piece in reading order, including element pieces', () => {
		document.querySelector('#second')!.before(document.createElement('img'));
		const id = selectText('#first', '#third', ['One note']);
		const records = getHighlightRecords();

		expect(records.map(h => h.type)).toEqual(['text', 'element', 'text', 'text']);
		expect(records.map(h => h.notes)).toEqual([undefined, undefined, undefined, ['One note']]);
		expect(records[3].id).toBe(id);
		expect(getHighlightNotes(records[0].id)).toEqual(['One note']);
	});

	test('preserves notes when expanding a group backwards and forwards', () => {
		selectText('#second', '#third', ['Original']);
		selectText('#first', '#second', ['Added on the left']);
		expect(getHighlightRecords().map(h => h.notes)).toEqual([undefined, undefined, ['Original', 'Added on the left']]);

		const id = selectText('#third', '#fourth');
		const expanded = getHighlightRecords();
		expect(expanded.map(h => h.notes)).toEqual([undefined, undefined, undefined, ['Original', 'Added on the left']]);
		expect(expanded[3].id).toBe(id);
		expect(groupHighlights(expanded)).toHaveLength(1);

		undo();
		expect(getHighlightRecords().map(h => h.notes)).toEqual([undefined, undefined, ['Original', 'Added on the left']]);
		redo();
		expect(getHighlightRecords()).toEqual(expanded);
	});

	test('joins every touched group while preserving separate entries with equal text', () => {
		selectText('#first', '#second', ['Same text']);
		selectText('#third', '#fourth', ['Same text']);
		expect(groupHighlights(getHighlightRecords())).toHaveLength(2);

		const id = selectText('#second', '#third', ['Bridge']);
		const records = getHighlightRecords();
		expect(groupHighlights(records)).toHaveLength(1);
		expect(getHighlightNotes(id)).toEqual(['Same text', 'Same text', 'Bridge']);
		expect(records.slice(0, -1).every(h => h.notes === undefined)).toBe(true);
		undo();
		expect(groupHighlights(getHighlightRecords())).toHaveLength(2);
	});

	test('preserves a text note when an element absorbs its selection', () => {
		document.body.innerHTML = '<pre id="code">Code sample</pre>';
		const pre = document.querySelector('#code')!;
		const paragraph = document.createElement('p');
		paragraph.id = 'code-line';
		paragraph.textContent = pre.textContent;
		pre.replaceChildren(paragraph);
		selectText('#code-line', '#code-line', ['Text note']);

		const id = highlightElement(pre, ['Block note'])!;
		expect(getHighlightRecords()).toMatchObject([{ id, type: 'element', notes: ['Text note', 'Block note'] }]);
		undo();
		expect(getHighlightRecords()).toMatchObject([{ type: 'text', notes: ['Text note'] }]);
	});

	test('reads legacy notes on earlier pieces and makes note replacement undoable', () => {
		const imported = expandExportedEntries([{ text: 'First\n\nSecond', notes: ['Imported'] }]);
		expect(imported.map(h => h.notes)).toEqual([undefined, ['Imported']]);
		const legacy = [{ ...imported[0], notes: ['Earlier'] }, imported[1]];
		updateHighlights(legacy);
		const id = legacy[0].id;
		expect(getHighlightNotes(id)).toEqual(['Earlier', 'Imported']);

		setHighlightNotes(id, ['Updated']);
		expect(getHighlightRecords().map(h => h.notes)).toEqual([undefined, ['Updated']]);
		expect(collapseGroupsForExport(getHighlightRecords())[0].notes).toEqual(['Updated']);
		undo();
		expect(getHighlightRecords()).toEqual(legacy);
		redo();
		expect(getHighlightNotes(id)).toEqual(['Updated']);
		setHighlightNotes(id, []);
		expect(getHighlightRecords().map(h => h.notes)).toEqual([undefined, undefined]);
	});

	test('saves successive edits in order and ignores an older storage event', async () => {
		let stored: { highlights?: HighlightsStorage } = {};
		let finishFirstWrite!: () => void;
		const firstWrite = new Promise<void>(resolve => { finishFirstWrite = resolve; });
		let firstSaved: HighlightsStorage | undefined;
		vi.spyOn(browser.storage.local, 'get').mockImplementation(async () => structuredClone(stored));
		const writes = vi.spyOn(browser.storage.local, 'set').mockImplementation(async data => {
			if (!firstSaved) {
				firstSaved = (data as typeof stored).highlights;
				await firstWrite;
			}
			stored = structuredClone(data as typeof stored);
		});

		const id = selectText('#first', '#second', ['Original']);
		setHighlightNotes(id, ['Updated']);
		try {
			await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
		} finally {
			finishFirstWrite();
		}
		await saveHighlights();

		expect(Object.values(stored.highlights ?? {})[0].highlights[1].notes).toEqual(['Updated']);
		storageEvents.listener?.({ highlights: { newValue: firstSaved } }, 'local');
		await vi.waitFor(() => expect(browser.storage.local.get).toHaveBeenCalledTimes(4));
		expect(getHighlightNotes(id)).toEqual(['Updated']);
	});
});
