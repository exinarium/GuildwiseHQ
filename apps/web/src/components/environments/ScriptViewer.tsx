/**
 * A read-only file or log, shown as plain text: the text is a React child only (escaped), never HTML. Long lines scroll
 * inside the box, so the page itself never scrolls sideways on a phone.
 */
export function ScriptViewer({ label, text, testId }: { label: string; text: string; testId?: string }) {
  return (
    <div className="min-w-0">
      <pre
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable from the keyboard
        tabIndex={0}
        aria-label={label}
        className="max-h-[60vh] max-w-full overflow-auto rounded-control bg-sunken p-3 font-mono text-xs whitespace-pre text-fg"
        data-testid={testId}
      >
        {text}
      </pre>
    </div>
  );
}
