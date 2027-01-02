import { rootCertificates } from 'node:tls';
import {
  makeEnvelope,
  RUNNER_SUBPROTOCOL,
  SIGNED_RUNNER_CLOSE_CODE,
  UNPAIRED_CLOSE_REASON,
  WorkstationLeftSchema,
  WS_CLOSE,
} from '@aom/shared';
import WebSocket from 'ws';

/**
 * What the server said to `workstation.leave`. `older_server`: it does not know the leave socket (an older version, or a
 * proxy that does not pass `/api/runner/leave`); `unreachable`: no answer at all (network, TLS or timeout).
 */
export type LeaveOutcome = 'left' | 'already_unlinked' | 'refused' | 'older_server' | 'unreachable';
export interface LeaveResult {
  outcome: LeaveOutcome;
  detail: string;
}

export const LEAVE_TIMEOUT_MS = 15_000;

/**
 * `guildwise-runner leave`: tells a server that this computer leaves (uninstall), over the one-shot leave socket: a
 * signed hello with purpose 'leave', then `workstation.leave`, then the server's `workstation.left`. Never rejects and
 * settles within `timeoutMs`, whatever the server does; nothing the server sends is run.
 */
export function leaveServer(opts: {
  url: string;
  token: string;
  hello: Record<string, unknown>;
  timeoutMs?: number;
  /** The instance CA (PEM) the service trusts: added to the system roots for this socket only. */
  ca?: string;
}): Promise<LeaveResult> {
  const timeoutMs = opts.timeoutMs ?? LEAVE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket;
    const done = (outcome: LeaveOutcome, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.terminate();
      } catch {
        // already closed
      }
      resolve({ outcome, detail });
    };
    const timer = setTimeout(() => done('unreachable', 'the server did not answer in time'), timeoutMs);
    try {
      ws = new WebSocket(opts.url, RUNNER_SUBPROTOCOL, {
        headers: { Authorization: `Bearer ${opts.token}` },
        handshakeTimeout: timeoutMs,
        ...(opts.ca ? { ca: [...rootCertificates, opts.ca] } : {}),
      });
    } catch (err) {
      done('unreachable', err instanceof Error ? err.message : String(err));
      return;
    }
    ws.on('open', () => {
      try {
        ws.send(JSON.stringify(makeEnvelope('hello', opts.hello)));
        ws.send(JSON.stringify(makeEnvelope('workstation.leave', {})));
      } catch (err) {
        done('unreachable', err instanceof Error ? err.message : String(err));
      }
    });
    ws.on('message', (data) => {
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        return;
      }
      const parsed = WorkstationLeftSchema.safeParse(json);
      if (!parsed.success) return; // anything else is ignored: nothing is acked and nothing runs
      const m = parsed.data;
      if (m.ok && m.alreadyUnlinked)
        done('already_unlinked', 'the server had already unlinked this computer');
      else if (m.ok) done('left', 'the server unlinked this computer');
      else done('refused', `the server refused the leave (${m.reason ?? 'no reason given'})`);
    });
    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      if (code === 401 || code === 403)
        done('refused', `the server rejected the token of this computer (HTTP ${code})`);
      else
        done(
          'older_server',
          `this server does not know how a computer leaves (an older version, or a proxy blocks /api/runner/leave; HTTP ${code})`,
        );
    });
    ws.on('error', (err) => done('unreachable', err.message || 'connection failed'));
    ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString();
      if (code === WS_CLOSE.forbidden && reason === UNPAIRED_CLOSE_REASON)
        done('already_unlinked', 'the server no longer accepts this computer (already unlinked)');
      else if (
        code === WS_CLOSE.unauthorized ||
        code === WS_CLOSE.forbidden ||
        code === SIGNED_RUNNER_CLOSE_CODE
      )
        done(
          'refused',
          `the server rejected the token of this computer (${code}${reason ? ` ${reason}` : ''})`,
        );
      else
        done(
          'older_server',
          `the server closed the connection without an answer (${code}): it may not know how a computer leaves`,
        );
    });
  });
}
