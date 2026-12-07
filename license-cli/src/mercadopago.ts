/**
 * Mercado Pago: busca de assinaturas (preapproval) de um plano.
 *
 * Referência usada (conferida em 07/12/2026 na documentação pública):
 *  - GET /preapproval/search?preapproval_plan_id=...   → { paging: { offset, limit, total }, results: [...] }
 *    cada item traz id, preapproval_plan_id, status, payer_id, next_payment_date; o exemplo
 *    oficial da busca NÃO traz o e-mail do pagador;
 *  - GET /preapproval/{id}                             → detalhe da assinatura;
 *  - GET /authorized_payments/search?preapproval_id=…  → faturas, cada uma com payment.id e payment.status;
 *  - GET /v1/payments/{id}                             → pagamento, com payer.email.
 *
 * Por isso o e-mail é procurado em cascata: no item da busca, no detalhe da assinatura e, por
 * último, no pagador de um pagamento aprovado daquela assinatura.
 *
 * ATENÇÃO: a documentação não lista os valores de `status` nem os parâmetros de paginação
 * da busca. Este código assume status "authorized" para assinatura ativa e paginação por
 * offset/limit (os campos que voltam em `paging`). Para não depender do que não está
 * documentado:
 *  - o status NÃO é enviado como filtro: todas as assinaturas do plano são lidas e o status
 *    é conferido aqui (um filtro com valor errado devolveria uma lista vazia sem erro);
 *  - a paginação para quando uma página não traz nenhuma assinatura nova, mesmo que a API
 *    ignore o offset.
 * Rode `sync --dry-run` com credenciais de teste antes de confiar nele em produção (veja o
 * README).
 */
import { ProviderError, type ActiveSubscription, type PaymentProvider, type ProviderListing } from './provider.js';

const API_BASE = 'https://api.mercadopago.com';
const PAGE_SIZE = 50;
/** Trava de segurança contra paginação que não avança. */
const MAX_PAGES = 2000;
const ACTIVE_STATUS = 'authorized';

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface MercadoPagoOptions {
  accessToken: string;
  fetch?: FetchLike;
  /** Tempo máximo por requisição, em milissegundos. */
  timeoutMs?: number;
  /** Tentativas extras em erro temporário (429 ou 5xx). */
  retries?: number;
  /** Espera entre tentativas; injetável para os testes não dormirem de verdade. */
  sleep?: (ms: number) => Promise<void>;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

function emailOf(value: unknown): string {
  const email = text(value).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

export class MercadoPagoProvider implements PaymentProvider {
  readonly name = 'mercadopago';
  private readonly accessToken: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: MercadoPagoOptions) {
    if (options.accessToken.trim() === '') throw new ProviderError('MP_ACCESS_TOKEN não informado.');
    this.accessToken = options.accessToken.trim();
    this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.retries = options.retries ?? 2;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** GET com autenticação. O erro informa só o caminho e o status HTTP. */
  private async get(path: string, query: Record<string, string> = {}): Promise<Json> {
    const url = new URL(API_BASE + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      try {
        const response = await this.fetchImpl(url.toString(), {
          headers: { Authorization: `Bearer ${this.accessToken}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        status = response.status;
        if (response.ok) {
          const body = await response.json();
          if (!isObject(body)) throw new ProviderError(`Mercado Pago: resposta inesperada em ${path}.`);
          return body;
        }
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        // Falha de rede ou tempo esgotado: tenta de novo, sem repassar o erro original
        // (ele pode citar a URL completa).
        if (attempt >= this.retries) throw new ProviderError(`Mercado Pago: falha de rede em ${path}.`);
        await this.sleep(500 * 2 ** attempt);
        continue;
      }
      const temporary = status === 429 || status >= 500;
      if (!temporary || attempt >= this.retries) {
        throw new ProviderError(`Mercado Pago: HTTP ${status} em ${path}.`);
      }
      await this.sleep(500 * 2 ** attempt);
    }
  }

  /** E-mail do pagador de um pagamento aprovado da assinatura, ou ''. */
  private async emailFromPayments(subscriptionId: string): Promise<string> {
    const invoices = await this.get('/authorized_payments/search', { preapproval_id: subscriptionId });
    const results = Array.isArray(invoices['results']) ? invoices['results'] : [];
    for (const invoice of results) {
      if (!isObject(invoice) || !isObject(invoice['payment'])) continue;
      const payment = invoice['payment'];
      if (text(payment['status']) !== 'approved') continue;
      const paymentId = text(payment['id']);
      if (!/^\d+$/.test(paymentId)) continue;
      const detail = await this.get(`/v1/payments/${paymentId}`);
      const email = isObject(detail['payer']) ? emailOf(detail['payer']['email']) : '';
      if (email) return email;
    }
    return '';
  }

  private async resolveEmail(item: Json, subscriptionId: string): Promise<string> {
    const direct = emailOf(item['payer_email']);
    if (direct) return direct;
    const detail = await this.get(`/preapproval/${encodeURIComponent(subscriptionId)}`);
    const fromDetail = emailOf(detail['payer_email']);
    if (fromDetail) return fromDetail;
    return this.emailFromPayments(subscriptionId);
  }

  async listActiveSubscriptions(planId: string): Promise<ProviderListing> {
    const subscriptions: ActiveSubscription[] = [];
    const seen = new Set<string>();
    let incomplete = 0;
    let offset = 0;

    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new ProviderError('Mercado Pago: paginação não termina.');
      const body = await this.get('/preapproval/search', {
        preapproval_plan_id: planId,
        offset: String(offset),
        limit: String(PAGE_SIZE),
      });
      if (!Array.isArray(body['results'])) {
        throw new ProviderError('Mercado Pago: resposta sem a lista "results" em /preapproval/search.');
      }
      const results = body['results'];
      let fresh = 0;

      for (const raw of results) {
        if (!isObject(raw)) continue;
        const id = text(raw['id']);
        if (id === '' || seen.has(id)) continue;
        seen.add(id);
        fresh += 1;
        // Status e plano são conferidos aqui: não dependemos de a API filtrar.
        if (text(raw['status']) !== ACTIVE_STATUS) continue;
        if (text(raw['preapproval_plan_id']) !== planId) continue;

        const nextPayment = text(raw['next_payment_date']);
        if (nextPayment === '' || Number.isNaN(Date.parse(nextPayment))) {
          incomplete += 1;
          continue;
        }
        const payerEmail = await this.resolveEmail(raw, id);
        if (payerEmail === '') {
          incomplete += 1;
          continue;
        }
        subscriptions.push({
          id,
          planId,
          payerEmail,
          nextPaymentAt: new Date(nextPayment).toISOString(),
        });
      }

      const paging = isObject(body['paging']) ? body['paging'] : {};
      const total = Number(paging['total']);
      offset += results.length;
      // Para quando a página vem vazia, quando nada nela é novo (a API ignorou o offset)
      // ou quando já passamos do total informado.
      if (results.length === 0 || fresh === 0) break;
      if (Number.isFinite(total) && offset >= total) break;
    }
    return { subscriptions, incomplete };
  }
}
