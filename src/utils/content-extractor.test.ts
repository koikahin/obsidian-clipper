// @vitest-environment jsdom
import { afterEach, describe, test, expect } from 'vitest';
import { initializePageContent, processHighlights } from './content-extractor';
import { AnyHighlightData, TextHighlightData } from './highlighter';
import { generalSettings } from './storage-utils';

// Default settings already use highlighterEnabled + 'highlight-inline', the
// behavior these tests exercise.

function textHighlight(content: string, options: Partial<TextHighlightData> = {}): TextHighlightData {
	// xpath is empty so processing goes straight to the content-based path,
	// matching the common case where the recorded xpath (live/reader DOM)
	// doesn't resolve against the extracted article content.
	return { type: 'text', id: '1767225600000', xpath: '', content, startOffset: 0, endOffset: 0, ...options };
}

describe('processHighlights — highlight-inline', () => {
	const article = '<p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p>';

	test('wraps a whole-paragraph highlight', () => {
		const result = processHighlights(article, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p>'),
		]);
		expect(result).toContain('<mark>A seismic shift is rocking the healthcare industry. Much like Uber once did.</mark>');
	});

	// Regression for #446 / #852: a sentence highlighted within a paragraph was
	// dropped because it never equaled the full paragraph text.
	test('wraps a sentence highlighted within a paragraph', () => {
		const result = processHighlights(article, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry.</p>'),
		]);
		expect(result).toContain('<mark>A seismic shift is rocking the healthcare industry.</mark>');
		expect(result).toContain('Much like Uber once did.');
	});

	// A partial highlight crossing an inline element must still wrap (the range
	// spans nodes, so it uses extractContents rather than surroundContents).
	test('wraps a partial highlight that spans an inline element', () => {
		const withLink = '<p>A <a href="#">seismic</a> shift is rocking the healthcare industry. Much like Uber.</p>';
		const result = processHighlights(withLink, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry.</p>'),
		]);
		const mark = new DOMParser().parseFromString(result, 'text/html').querySelector('mark');
		expect(mark).not.toBeNull();
		expect(mark!.textContent?.replace(/\s+/g, ' ').trim()).toBe('A seismic shift is rocking the healthcare industry.');
		// The link must survive inside the mark, proving the range crossed it.
		expect(mark!.querySelector('a')).not.toBeNull();
	});
});

describe('clipping highlight notes', () => {
	const behavior = generalSettings.highlightBehavior;
	const url = 'https://example.com/article';
	const getVariables = async (article: string, highlights: AnyHighlightData[]) => (await initializePageContent(
		article, '', {}, url, undefined, article, highlights, 'Article', '', '', '', '', '', '', 0, '', [],
	)).currentVariables;

	afterEach(() => {
		generalSettings.highlightBehavior = behavior;
	});

	test('quotes all excerpts and puts notes below their grouped passage', async () => {
		generalSettings.highlightBehavior = 'highlights-and-notes';
		const variables = await getVariables('<p>Full article</p>', [
			textHighlight('<p>Before</p>'),
			textHighlight('<p>A <a href="/reference">reference</a>.</p>', { groupId: 'group', notes: ['First line\nSecond line'] }),
			textHighlight('<p>And <em>context</em>.</p>', { groupId: 'group', notes: ['Another note'] }),
			textHighlight('<p>After</p>'),
		]);

		const excerpts = JSON.parse(variables['{{highlights}}']);
		expect(excerpts).toEqual([
			{ text: 'Before', timestamp: '2026-01-01T00:00:00.000Z' },
			{ text: 'A [reference](/reference).\n\nAnd *context*.', timestamp: '2026-01-01T00:00:00.000Z', notes: ['First line\nSecond line', 'Another note'] },
			{ text: 'After', timestamp: '2026-01-01T00:00:00.000Z' },
		]);
		expect(variables['{{content}}']).toBe([
			'> Before', '',
			'> A [reference](/reference).', '>', '> And *context*.', '',
			'First line', 'Second line', '', 'Another note', '',
			'> After',
		].join('\n'));
	});

	test('keeps the highlights-only body empty until there is a highlight', async () => {
		generalSettings.highlightBehavior = 'highlights-and-notes';
		const empty = await getVariables('<p>Full article</p>', []);
		expect(empty['{{content}}']).toBe('');
		expect(empty['{{contentHtml}}']).toBe('');

		const quoted = await getVariables('<p>Full article</p>', [textHighlight('<p>One highlight</p>')]);
		expect(quoted['{{content}}']).toBe('> One highlight');
	});

	test('uses the original replacement behavior even when the highlights have notes', async () => {
		generalSettings.highlightBehavior = 'replace-content';
		const article = '<p>Full article</p>';
		const empty = await getVariables(article, []);
		expect(empty['{{content}}']).toBe('Full article');

		const excerpts = await getVariables(article, [
			textHighlight('<p>One highlight</p>', { notes: ['My note'] }),
			textHighlight('<p>Another highlight</p>'),
		]);
		expect(excerpts['{{content}}']).toBe('One highlight\n\nAnother highlight');
		expect(JSON.parse(excerpts['{{highlights}}'])[0].notes).toEqual(['My note']);
	});

	test('attaches two notes to their own highlights in the same paragraph', async () => {
		const text = 'A seismic shift is rocking healthcare. Much like Uber once did.';
		const xpath = '/html[1]/body[1]/p[1]';
		const variables = await getVariables('<p>A <a href="/reference">seismic</a> shift is rocking healthcare. Much like <strong>Uber</strong> once did.</p>', [
			textHighlight('<p>Uber</p>', { xpath, startOffset: text.indexOf('Uber'), endOffset: text.indexOf('Uber') + 'Uber'.length, notes: ['Second highlight'] }),
			textHighlight('<p>A seismic shift</p>', { xpath, startOffset: 0, endOffset: 'A seismic shift'.length, notes: ['First line\nSecond line\n\nSecond paragraph', 'Another note'] }),
		]);

		const markdown = variables['{{content}}'];
		expect(markdown).toContain('==A [seismic](/reference) shift==[^highlight-1] is rocking healthcare.');
		expect(markdown).toContain('Much like **==Uber==[^highlight-2]** once did.');
		expect(markdown).toContain('[^highlight-1]: First line\n    Second line\n\n    Second paragraph\n\n    Another note');
		expect(markdown).toContain('[^highlight-2]: Second highlight');
		expect(variables['{{contentHtml}}']).toContain('<strong><mark>Uber</mark></strong>');
		expect(variables['{{contentHtml}}']).not.toContain('OBSIDIANCLIPPERFOOTNOTE');
	});

	test('puts a group reference after the last marked block and outside a link', async () => {
		const variables = await getVariables('<p>Before the group starts.</p><p>Its last <a href="/end">piece</a> is here.</p><p>Unannotated.</p>', [
			textHighlight('<p>group starts.</p>', { groupId: 'group', notes: ['Group note'] }),
			textHighlight('<p>piece</p>', { groupId: 'group' }),
			textHighlight('<p>Unannotated.</p>'),
		]);

		const markdown = variables['{{content}}'];
		expect(markdown).toBe([
			'Before the ==group starts.==', '',
			'Its last [==piece==](/end)[^highlight-1] is here.', '',
			'==Unannotated.==', '', '[^highlight-1]: Group note',
		].join('\n'));
	});

	test('re-anchors repeated phrases by surrounding text when the Reader path is stale', async () => {
		const variables = await getVariables('<p>First time.</p><p>Second time.</p>', [
			textHighlight('<p>time</p>', { textQuote: { prefix: 'Second ', suffix: '.' }, notes: ['Only the second'] }),
		]);
		expect(variables['{{content}}']).toContain('First time.\n\nSecond ==time==[^highlight-1].');
	});

	test('keeps a note on an image in the full article', async () => {
		const image = '<img src="photo.jpg" alt="Heron">';
		const variables = await getVariables('<p>' + image + '</p>', [{
			id: '1767225600000', type: 'element', xpath: '', content: image, notes: ['Look at the wing'],
		}]);
		expect(variables['{{content}}']).toContain('![Heron](photo.jpg)[^highlight-1]');
		expect(variables['{{content}}']).toContain('[^highlight-1]: Look at the wing');
	});

	test('retains article footnotes and skips highlight references with no in-article match', async () => {
		const article = '<p>New highlight.<sup id="fnref:highlight-1"><a href="#fn:highlight-1">1</a></sup></p>'
			+ '<div id="footnotes"><ol><li id="fn:highlight-1">Article footnote</li></ol></div>';
		const variables = await getVariables(article, [
			textHighlight('<p>New highlight.</p>', { notes: ['Highlight note'] }),
			textHighlight('<p>Missing text.</p>', { notes: ['Unmatched note'] }),
		]);
		const markdown = variables['{{content}}'];
		expect(markdown).toContain('==New highlight.==[^highlight-2][^highlight-1]');
		expect(markdown).toContain('[^highlight-1]: Article footnote');
		expect(markdown).toContain('[^highlight-2]: Highlight note');
		expect(markdown).not.toContain('Unmatched note');
		expect(JSON.parse(variables['{{highlights}}'])[1].notes).toEqual(['Unmatched note']);
	});

	test('leaves article content unchanged in no-highlights mode', async () => {
		generalSettings.highlightBehavior = 'no-highlights';
		const variables = await getVariables('<p>The entire article.</p>', [textHighlight('<p>article.</p>', { notes: ['Note'] })]);

		expect(variables['{{content}}']).toBe('The entire article.');
		expect(variables['{{contentHtml}}']).toBe('<p>The entire article.</p>');
		expect(JSON.parse(variables['{{highlights}}'])[0].notes).toEqual(['Note']);
	});
});
