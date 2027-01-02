/**
 * The line loop of the runner's own stdio MCP servers (`aom ceo-permission-mcp`, `aom browser-mcp`): newline-delimited
 * JSON-RPC on stdin, one reply line per request on `write`, until stdin ends. `handle` returns `undefined` for a
 * notification; a line that is not JSON gets a parse error.
 */
export async function serveJsonRpcLines(
  input: AsyncIterable<string | Buffer>,
  write: (line: string) => void,
  handle: (msg: unknown) => Promise<Record<string, unknown> | undefined>,
): Promise<void> {
  let buf = '';
  const pending: Promise<void>[] = [];
  const dispatch = (line: string) => {
    if (!line.trim()) return;
    pending.push(
      (async () => {
        try {
          const out = await handle(JSON.parse(line));
          if (out) write(`${JSON.stringify(out)}\n`);
        } catch {
          write(
            `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`,
          );
        }
      })(),
    );
  };
  for await (const chunk of input) {
    buf += chunk.toString();
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      dispatch(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  }
  dispatch(buf);
  await Promise.all(pending);
}
