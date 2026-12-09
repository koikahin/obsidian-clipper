// A page listening in capture sees a shadow host as the event target. The
// composed path still identifies the editor that owns the keystroke.
export function isEditingText(event: Event): boolean {
	return event.composedPath().some(node => node instanceof HTMLElement && (
		node.matches('input, textarea, select, [role="textbox"]') || node.isContentEditable
	));
}
