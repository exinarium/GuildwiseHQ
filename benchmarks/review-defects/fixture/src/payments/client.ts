import type { Money } from '../money/money.ts';
import { type Logger, redact } from '../util/log.ts';

export interface FetchResponse {
  status: number;
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<FetchResponse>;

export interface PaymentClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl: FetchLike;
  logger: Logger;
}

export type ChargeResult = { ok: true; chargeId: string } | { ok: false; status: number };

export class PaymentClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly logger: Logger;

  constructor(options: PaymentClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl ?? 'https://payments.example.test';
    this.fetchImpl = options.fetchImpl;
    this.logger = options.logger;
    this.logger.info('payment client ready', redact({ baseUrl: this.baseUrl, apiKey: this.apiKey }));
  }

  async charge(orderId: string, amount: Money): Promise<ChargeResult> {
    const url = `${this.baseUrl}/v1/charges`;
    const headers = { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' };
    const body = JSON.stringify({ reference: orderId, amount: amount.cents, currency: amount.currency });
    const res = await this.fetchImpl(url, { method: 'POST', headers, body });
    if (res.status >= 200 && res.status < 300) {
      const data = (await res.json()) as { id: string };
      return { ok: true, chargeId: data.id };
    }
    return { ok: false, status: res.status };
  }
}
