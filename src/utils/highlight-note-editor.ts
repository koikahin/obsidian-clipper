import { getHighlightNotes, setHighlightNotes } from './highlighter';
import { getMessage } from './i18n';

const NOTE_SAVE_DELAY = 3000;

interface NoteEditor {
	id: string;
	element: HTMLDivElement;
	input: HTMLTextAreaElement;
	lastValue: string;
	saveTimer: ReturnType<typeof setTimeout> | undefined;
	getAnchor: (point?: { x: number; y: number }) => DOMRect | undefined;
	pagePoint?: { x: number; y: number };
}

export let noteEditor: NoteEditor | null = null;

export function showHighlightNoteEditor(
	id: string, removeButton: HTMLButtonElement, getAnchor: NoteEditor['getAnchor'], point?: { x: number; y: number },
): void {
	if (noteEditor?.id === id && noteEditor.element.isConnected) {
		noteEditor.input.focus({ preventScroll: true });
		return;
	}
	closeHighlightNoteEditor();

	const element = document.createElement('div');
	element.className = 'obsidian-highlight-note-editor';
	element.setAttribute('role', 'dialog');
	element.setAttribute('aria-label', getMessage('highlightNote'));

	const input = document.createElement('textarea');
	input.rows = 1;
	input.dir = 'auto';
	input.placeholder = getMessage('addHighlightNote');
	input.setAttribute('aria-label', getMessage('highlightNote'));
	input.value = getHighlightNotes(id).join('\n\n');
	element.append(input, removeButton);

	const editor: NoteEditor = {
		id, element, input, getAnchor, lastValue: input.value, saveTimer: undefined,
		pagePoint: point && { x: point.x + window.scrollX, y: point.y + window.scrollY },
	};
	element.addEventListener('input', () => {
		positionHighlightNoteEditor();
		clearTimeout(editor.saveTimer);
		editor.saveTimer = setTimeout(() => saveHighlightNoteEditor(editor), NOTE_SAVE_DELAY);
	});
	element.addEventListener('focusout', event => {
		if (noteEditor === editor && !(event.relatedTarget instanceof Node && element.contains(event.relatedTarget))) {
			closeHighlightNoteEditor();
		}
	});
	element.addEventListener('keydown', event => {
		event.stopPropagation();
		if (event.key === 'Escape' && !event.isComposing) {
			event.preventDefault();
			closeHighlightNoteEditor();
		}
	});
	element.addEventListener('keyup', event => event.stopPropagation());
	element.addEventListener('keypress', event => event.stopPropagation());
	element.addEventListener('click', event => event.stopPropagation());
	noteEditor = editor;
	document.body.appendChild(element);
	positionHighlightNoteEditor();
	input.focus({ preventScroll: true });
	input.setSelectionRange(input.value.length, input.value.length);
}

// The model is updated synchronously so a clip can read pending edits in the
// same turn. Preserve a merged note array until the combined text is edited.
function saveHighlightNoteEditor(editor: NoteEditor): void {
	clearTimeout(editor.saveTimer);
	editor.saveTimer = undefined;
	const value = editor.input.value;
	if (value === editor.lastValue) return;
	editor.lastValue = value;
	setHighlightNotes(editor.id, value.trim() ? [value] : []);
}

export function flushHighlightNoteEditor(): void {
	if (noteEditor) saveHighlightNoteEditor(noteEditor);
}

export function closeHighlightNoteEditor(): void {
	const editor = noteEditor;
	if (!editor) return;
	noteEditor = null;
	editor.element.remove();
	saveHighlightNoteEditor(editor);
}

export function positionHighlightNoteEditor(): void {
	if (!noteEditor) return;
	const { element, input, getAnchor, pagePoint } = noteEditor;
	const point = pagePoint && { x: pagePoint.x - window.scrollX, y: pagePoint.y - window.scrollY };
	const rect = getAnchor(point);
	const visual = window.visualViewport;
	const viewportLeft = visual?.offsetLeft ?? 0;
	const viewportTop = visual?.offsetTop ?? 0;
	const viewportWidth = visual?.width ?? window.innerWidth;
	const viewportHeight = visual?.height ?? window.innerHeight;
	const gap = 8;
	element.style.maxWidth = `${Math.max(0, viewportWidth - gap * 2)}px`;
	const scrollTop = input.scrollTop;
	input.style.height = 'auto';
	input.style.height = `${input.scrollHeight}px`;
	input.scrollTop = scrollTop;
	const width = element.offsetWidth;
	const height = element.offsetHeight;
	const x = rect ? (rect.left + rect.right) / 2 : point?.x ?? viewportLeft + viewportWidth / 2;
	const y = rect?.top ?? point?.y ?? viewportTop + viewportHeight / 2;
	const above = y - height - gap;
	const top = above >= viewportTop + gap ? above : (rect?.bottom ?? y) + gap;
	element.style.left = `${Math.max(viewportLeft + gap, Math.min(x - width / 2, viewportLeft + viewportWidth - width - gap))}px`;
	element.style.top = `${Math.max(viewportTop + gap, Math.min(top, viewportTop + viewportHeight - height - gap))}px`;
}

window.addEventListener('pagehide', flushHighlightNoteEditor);
