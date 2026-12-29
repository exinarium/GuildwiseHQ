import { makeEnvelope, RUNNER_SUBPROTOCOL, ServerToRunnerSchema, WS_CLOSE } from '@aom/shared';
import WebSocket from 'ws';
import {
  handRunCa,
  type InstanceCa,
  serverCaOptions,
  unreachableReason,
  unreachableWords,
} from '../health/instance-ca.ts';
import { ServerUnreachableError } from '../pair-request.ts';

/**
 * `aom-runner rotate-token`: asks the server for a new runner token over an authenticated socket
 * (docs/ARCHITECTURE.md section 18). The old token keeps working until the new one connects, so a failed save
 * never locks the workstation out. The caller stores the returned token.
 */
export function requestRotatedToken(opts: {
  url: string;
  token: string;
  timeoutMs?: number;
  /** The instance CA (PEM) of a hand run: added to the system roots for this socket only. */
  ca?: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(opts.url, RUNNER_SUBPROTOCOL, {
      headers: { Authorization: `Bearer ${opts.token}` },
      handshakeTimeout: opts.timeoutMs ?? 15_000,
      ...serverCaOptions(opts.ca),
    });
    let settled = false;
    const done = (err: Error | null, token?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000);
      } catch {
        // already closed
      }
      if (err) reject(err);
      else resolve(token as string);
    };
    const timer = setTimeout(
      () => done(Object.assign(new Error('the server did not answer in time'), { name: 'TimeoutError' })),
      opts.timeoutMs ?? 15_000,
    );
    ws.on('open', () => ws.send(JSON.stringify(makeEnvelope('token.rotate', {}))));
    ws.on('message', (data) => {
      try {
        const parsed = ServerToRunnerSchema.safeParse(JSON.parse(data.toString()));
        if (parsed.success && parsed.data.type === 'token.rotated') done(null, parsed.data.token);
      } catch {
        // ignore noise
      }
    });
    ws.on('unexpected-response', (_req, res) =>
      done(new Error(`the server rejected the token of this computer (HTTP ${res.statusCode})`)),
    );
    ws.on('error', (err) => done(err));
    ws.on('close', (code) =>
      done(
        new Error(
          code === WS_CLOSE.unauthorized || code === WS_CLOSE.forbidden
            ? 'the server rejected the token of this computer'
            : `connection closed (${code}) before a new token arrived`,
        ),
      ),
    );
  });
}

/**
 * `rotate-token` run by hand: the request with the instance CA of this computer for this socket only. When the server
 * cannot be reached the error names it and the reason in plain words (the token was not changed: it is stored only after
 * a new one arrives); a server's own refusal keeps its message.
 */
export async function rotateTokenByHand(opts: {
  serverUrl: string;
  url: string;
  token: string;
  instanceCa?: () => InstanceCa;
  timeoutMs?: number;
}): Promise<string> {
  const { ca, pem } = handRunCa(opts.instanceCa);
  try {
    return await requestRotatedToken({
      url: opts.url,
      token: opts.token,
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(pem ? { ca: pem } : {}),
    });
  } catch (err) {
    const reason = unreachableReason(err);
    if (reason === 'other') throw err;
    let server = opts.serverUrl;
    try {
      server = new URL(opts.serverUrl).origin;
    } catch {
      // shown as configured
    }
    throw new ServerUnreachableError(server, reason, unreachableWords(reason, ca), undefined, { cause: err });
  }
}
