/**
 * Mercado Pago de mentira para os testes: responde às mesmas rotas que o `sync` consulta,
 * com o formato dos exemplos da documentação oficial. Nenhuma requisição sai da máquina.
 */
import type { FetchLike } from '../mercadopago.js';

export const TEST_ACCESS_TOKEN = 'TEST-0000-token-de-teste';

export interface FakePayment {
  id: number;
  status: string;
  /** E-mail do pagador no detalhe do pagamento. */
  email?: string;
}

export interface FakeSubscription {
  id: string;
  planId: string;
  status: string;
  nextPaymentDate?: string | null;
  /** E-mail já no item da busca (o exemplo oficial não traz). */
  searchEmail?: string;
  /** E-mail no detalhe da assinatura. */
  detailEmail?: string;
  payments?: FakePayment[];
}

type Failure = { status: number } | 'network' | { body: unknown };

export class FakeMercadoPago {
  subscriptions: FakeSubscription[] = [];
  /** Caminho + query de cada requisição recebida, na ordem. */
  readonly calls: string[] = [];
  /** Cabeçalhos Authorization recebidos. */
  readonly authHeaders: string[] = [];
  /** Tamanho máximo de página que o servidor aceita. */
  maxPageSize = 50;
  /** Simula uma API que ignora o parâmetro offset. */
  ignoreOffset = false;
  /** Simula uma API que ignora o filtro de plano. */
  ignorePlanFilter = false;
  /** Omite o bloco `paging` das respostas. */
  omitPaging = false;
  /** Decide se uma requisição falha. Recebe o caminho e quantas vezes ele já foi chamado. */
  failure: ((path: string, attempt: number) => Failure | null) | null = null;
  private readonly attempts = new Map<string, number>();

  readonly fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    const path = url.pathname;
    this.calls.push(`${path}${url.search}`);
    this.authHeaders.push(init.headers['Authorization'] ?? '');

    const attempt = this.attempts.get(path) ?? 0;
    this.attempts.set(path, attempt + 1);
    const failure = this.failure?.(path, attempt) ?? null;
    if (failure === 'network') throw new Error(`connect ECONNRESET ${rawUrl}`);
    if (failure && 'status' in failure) return respond(failure.status, { message: 'erro simulado' });
    if (failure && 'body' in failure) return respond(200, failure.body);

    if (init.headers['Authorization'] !== `Bearer ${TEST_ACCESS_TOKEN}`) {
      return respond(401, { message: 'invalid access token' });
    }
    if (path === '/preapproval/search') return respond(200, this.search(url));
    if (path === '/authorized_payments/search') return respond(200, this.invoices(url));
    const detail = /^\/preapproval\/([^/]+)$/.exec(path);
    if (detail) {
      const found = this.subscriptions.find((s) => s.id === decodeURIComponent(detail[1]!));
      return found ? respond(200, this.item(found, found.detailEmail)) : respond(404, { message: 'not found' });
    }
    const payment = /^\/v1\/payments\/(\d+)$/.exec(path);
    if (payment) {
      for (const subscription of this.subscriptions) {
        const found = subscription.payments?.find((p) => String(p.id) === payment[1]);
        if (found) {
          return respond(200, {
            id: found.id,
            status: found.status,
            payer: found.email === undefined ? { id: '123' } : { id: '123', email: found.email },
          });
        }
      }
      return respond(404, { message: 'not found' });
    }
    return respond(404, { message: 'rota desconhecida' });
  };

  private item(subscription: FakeSubscription, email: string | undefined): Record<string, unknown> {
    return {
      id: subscription.id,
      payer_id: 123123123,
      payer_first_name: 'Nome',
      payer_last_name: 'Sobrenome',
      ...(email === undefined ? {} : { payer_email: email }),
      status: subscription.status,
      reason: 'Filamenta',
      date_created: '2026-01-02T11:59:52.581-04:00',
      last_modified: '2026-01-02T11:59:52.581-04:00',
      preapproval_plan_id: subscription.planId,
      ...(subscription.nextPaymentDate === null
        ? {}
        : { next_payment_date: subscription.nextPaymentDate ?? '2027-01-02T11:59:52.581-04:00' }),
      auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: 19.9, currency_id: 'BRL' },
    };
  }

  private search(url: URL): Record<string, unknown> {
    const planId = url.searchParams.get('preapproval_plan_id');
    const matching = this.subscriptions.filter((s) => this.ignorePlanFilter || s.planId === planId);
    const offset = this.ignoreOffset ? 0 : Number(url.searchParams.get('offset') ?? '0');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? '10'), this.maxPageSize);
    const page = matching.slice(offset, offset + limit).map((s) => this.item(s, s.searchEmail));
    return this.omitPaging ? { results: page } : { paging: { offset, limit, total: matching.length }, results: page };
  }

  private invoices(url: URL): Record<string, unknown> {
    const id = url.searchParams.get('preapproval_id');
    const subscription = this.subscriptions.find((s) => s.id === id);
    const results = (subscription?.payments ?? []).map((payment, index) => ({
      id: 6_114_264_375 + index,
      type: 'recurring',
      preapproval_id: id,
      status: 'processed',
      payment: { id: payment.id, status: payment.status, status_detail: 'accredited' },
    }));
    return { paging: { offset: 0, limit: 10, total: results.length }, results };
  }
}

function respond(status: number, body: unknown): { ok: boolean; status: number; json(): Promise<unknown> } {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}
