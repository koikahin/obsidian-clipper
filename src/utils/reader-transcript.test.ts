// @vitest-environment jsdom
import { expect, test, vi } from 'vitest';
import { wireTranscript } from './reader-transcript';

test('YouTube shortcuts yield to a focused note, including across a shadow boundary', () => {
	vi.stubGlobal('CSS', {});
	document.body.innerHTML = `<article>
		<iframe src="https://www.youtube.com/embed/example"></iframe>
		<section class="youtube transcript"><p class="transcript-segment">A passage</p></section>
	</article>`;
	const article = document.querySelector('article')!;
	wireTranscript(document, article, { pinPlayer: false, autoScroll: false, highlightActiveLine: false }, {
		getStickyOffset: () => 0, scrollTo: () => {}, programmaticScroll: () => false,
	});
	const post = vi.spyOn(article.querySelector('iframe')!.contentWindow!, 'postMessage');
	const editor = document.createElement('textarea');
	document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' }).appendChild(editor);
	editor.focus();
	function press(target: HTMLElement, type: string, code: string) {
		return target.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, composed: true, cancelable: true }));
	}
	for (const code of ['Space', 'KeyK', 'KeyJ', 'KeyL', 'ArrowLeft', 'ArrowRight']) {
		expect(press(editor, 'keydown', code)).toBe(true);
		expect(press(editor, 'keyup', code)).toBe(true);
	}
	expect(post).not.toHaveBeenCalled();
	expect(press(article, 'keydown', 'Space')).toBe(false);
	expect(JSON.parse(post.mock.calls[0][0]).func).toBe('playVideo');
	article.remove();
	vi.unstubAllGlobals();
});
