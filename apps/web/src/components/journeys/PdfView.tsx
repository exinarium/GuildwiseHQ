import { useEffect, useRef, useState } from 'react';

/** pdf.js draws at most this many pages in the page; the rest is in the download. */
export const PDF_MAX_PAGES = 50;

/**
 * A PDF drawn to canvases with pdf.js: no PDF script runs (eval off, no scripting), it works under the app's policy
 * and in a browser without a PDF viewer. The bytes come from the file route with the session cookie.
 */
export default function PdfView({ url }: { url: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [more, setMore] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const host = box.current;
    (async () => {
      const pdfjs = await import('pdfjs-dist');
      const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(String(res.status));
      const data = new Uint8Array(await res.arrayBuffer());
      const doc = await pdfjs.getDocument({ data, isEvalSupported: false, disableAutoFetch: true }).promise;
      const pages = Math.min(doc.numPages, PDF_MAX_PAGES);
      for (let n = 1; n <= pages && !cancelled && host; n++) {
        const page = await doc.getPage(n);
        const viewport = page.getViewport({ scale: 1.25 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        canvas.className = 'max-w-full border border-border';
        canvas.dataset.testid = `pdf-page-${n}`;
        const context = canvas.getContext('2d');
        if (!context) continue;
        host.appendChild(canvas);
        await page.render({ canvas, canvasContext: context, viewport }).promise;
      }
      if (!cancelled) {
        setMore(doc.numPages > PDF_MAX_PAGES);
        setState('ok');
      }
    })().catch(() => {
      if (!cancelled) setState('failed');
    });
    return () => {
      cancelled = true;
      if (host) host.replaceChildren();
    };
  }, [url]);
  return (
    <div className="flex flex-col gap-2" data-testid="pdf-view">
      {state === 'loading' && <p className="text-sm text-muted">Opening the PDF…</p>}
      {state === 'failed' && (
        <p className="text-sm text-muted" data-testid="pdf-failed">
          This PDF cannot be shown here. Download it instead.
        </p>
      )}
      <div ref={box} className="flex flex-col gap-2" />
      {more && (
        <p className="text-sm text-muted">
          Only the first {PDF_MAX_PAGES} pages are shown. Download to see the rest.
        </p>
      )}
    </div>
  );
}
