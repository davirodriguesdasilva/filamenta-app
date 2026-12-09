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
  /** date_approved do pagamento (null = nunca aprovado). Padrão: 2026-11-10 para "approved". */
  approvedAt?: string | null;
  /** transaction_amount, em reais. Padrão: 19.9. */
  amount?: number;
  /** date_created da fatura. */
  invoiceDate?: string;
  /** Situação que a FATURA mostra (padrão: a do pagamento). Serve para simular fatura atrasada. */
  invoiceStatus?: string;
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
  /** date_created da assinatura. */
  createdAt?: string;
  /** payer_id (null = ausente). Padrão: 123123123. */
  payerId?: number | null;
  /** last_modified (null = ausente). Padrão: 2026-01-02, a mesma data de criação. */
  lastModified?: string | null;
  /** Resumo da assinatura (charged_quantity, last_charged_date, semaphore...). Padrão: ausente. */
  summarized?: Record<string, unknown>;
}

/** Plano de assinatura, como o GET /preapproval_plan/{id} devolve. */
export type FakePlan = Record<string, unknown>;

/** Falha simulada: status HTTP (com a mensagem do corpo, se quiser), erro de rede ou corpo estranho. */
type Failure = { status: number; message?: unknown } | 'network' | { body: unknown };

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
  /** Decide se uma requisição falha. Recebe o caminho, quantas vezes ele já foi chamado e o método. */
  failure: ((path: string, attempt: number, method: string) => Failure | null) | null = null;
  /** Planos que podem servir de modelo, por ID. */
  plans: Record<string, FakePlan> = {};
  /** Corpo de cada POST /preapproval_plan recebido, com o ID dado ao plano novo. */
  readonly createdPlans: Array<{ id: string; body: Record<string, unknown> }> = [];
  /** Corpo de cada PUT /preapproval_plan/{id} recebido. */
  readonly updatedPlans: Array<{ id: string; body: Record<string, unknown> }> = [];
  /** Simula uma API que responde 200 ao PUT de um plano sem mudar nada. */
  ignorePlanUpdates = false;
  /** Link devolvido para um plano criado (para simular resposta estranha). */
  initPointFor = (id: string): string =>
    `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=${id}`;
  private readonly attempts = new Map<string, number>();

  readonly fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    const path = url.pathname;
    this.calls.push(`${path}${url.search}`);
    this.authHeaders.push(init.headers['Authorization'] ?? '');

    const attempt = this.attempts.get(path) ?? 0;
    this.attempts.set(path, attempt + 1);
    const failure = this.failure?.(path, attempt, init.method ?? 'GET') ?? null;
    if (failure === 'network') throw new Error(`connect ECONNRESET ${rawUrl}`);
    if (failure && 'status' in failure) return respond(failure.status, { message: failure.message ?? 'erro simulado' });
    if (failure && 'body' in failure) return respond(200, failure.body);

    if (init.headers['Authorization'] !== `Bearer ${TEST_ACCESS_TOKEN}`) {
      return respond(401, { message: 'invalid access token' });
    }
    if (init.method === 'POST') {
      if (path !== '/preapproval_plan') return respond(404, { message: 'rota desconhecida' });
      const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
      const id = `2c9380840000plano${this.createdPlans.length + 1}`;
      this.createdPlans.push({ id, body });
      return respond(201, { id, init_point: this.initPointFor(id), ...body });
    }
    if (init.method === 'PUT') {
      const target = /^\/preapproval_plan\/([^/]+)$/.exec(path);
      const id = target ? decodeURIComponent(target[1]!) : '';
      const found = this.plans[id];
      if (!found) return respond(404, { message: 'not found' });
      const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
      this.updatedPlans.push({ id, body });
      if (!this.ignorePlanUpdates) this.plans[id] = { ...found, ...body };
      return respond(200, this.plans[id]);
    }
    if (path === '/preapproval/search') return respond(200, this.search(url));
    // Antes da rota do detalhe, que também casaria com "search".
    if (path === '/preapproval_plan/search') return respond(200, this.planSearch(url));
    const plan = /^\/preapproval_plan\/([^/]+)$/.exec(path);
    if (plan) {
      const found = this.plans[decodeURIComponent(plan[1]!)];
      return found ? respond(200, found) : respond(404, { message: 'not found' });
    }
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
          const approvedAt =
            found.approvedAt === undefined
              ? found.status === 'approved'
                ? '2026-11-10T10:00:00.000-04:00'
                : null
              : found.approvedAt;
          return respond(200, {
            id: found.id,
            status: found.status,
            date_approved: approvedAt,
            transaction_amount: found.amount ?? 19.9,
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
      ...(subscription.payerId === null ? {} : { payer_id: subscription.payerId ?? 123123123 }),
      payer_first_name: 'Nome',
      payer_last_name: 'Sobrenome',
      ...(email === undefined ? {} : { payer_email: email }),
      status: subscription.status,
      reason: 'Filamenta',
      date_created: subscription.createdAt ?? '2026-01-02T11:59:52.581-04:00',
      ...(subscription.lastModified === null
        ? {}
        : { last_modified: subscription.lastModified ?? '2026-01-02T11:59:52.581-04:00' }),
      ...(subscription.summarized === undefined ? {} : { summarized: subscription.summarized }),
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

  /** Busca de planos: os de `plans` e os criados por POST (ativos), em páginas. */
  private planSearch(url: URL): Record<string, unknown> {
    const all = [
      ...Object.values(this.plans),
      ...this.createdPlans.map(({ id, body }) => ({ id, status: 'active', init_point: this.initPointFor(id), ...body })),
    ];
    const offset = this.ignoreOffset ? 0 : Number(url.searchParams.get('offset') ?? '0');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? '10'), this.maxPageSize);
    const results = all.slice(offset, offset + limit);
    return this.omitPaging ? { results } : { paging: { offset, limit, total: all.length }, results };
  }

  private invoices(url: URL): Record<string, unknown> {
    const id = url.searchParams.get('preapproval_id');
    const subscription = this.subscriptions.find((s) => s.id === id);
    const all = (subscription?.payments ?? []).map((payment, index) => ({
      id: 6_114_264_375 + index,
      type: 'recurring',
      preapproval_id: id,
      status: 'processed',
      ...(payment.invoiceDate === undefined ? {} : { date_created: payment.invoiceDate }),
      payment: { id: payment.id, status: payment.invoiceStatus ?? payment.status, status_detail: 'accredited' },
    }));
    const offset = Number(url.searchParams.get('offset') ?? '0');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? '10'), this.maxPageSize);
    const results = all.slice(offset, offset + limit);
    return { paging: { offset, limit, total: all.length }, results };
  }
}

function respond(status: number, body: unknown): { ok: boolean; status: number; json(): Promise<unknown> } {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}
