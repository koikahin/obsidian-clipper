import type { AnyHighlightData } from './highlighter';

// Compare the passages shown in the pane with the current selection and notes.
// Extending an annotated passage may keep both its ID and its note text.
export function highlightSnapshot(records: AnyHighlightData[]): string {
	return JSON.stringify(records.map(h => [
		h.id, h.groupId, h.type === 'text' ? h.startOffset : null,
		h.type === 'text' ? h.endOffset : null, h.notes,
	]));
}
