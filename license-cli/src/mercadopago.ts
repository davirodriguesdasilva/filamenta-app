/**
 * Mercado Pago: busca de assinaturas (preapproval) de um plano.
 *
 * Referência usada (conferida em 07/12/2026 na documentação pública):
 *  - GET /preapproval/search?preapproval_plan_id=...   → { paging: { offset, limit, total }, results: [...] }
 *    cada item traz id, preapproval_plan_id, status, payer_id, next_payment_date; o exemplo
 *    oficial da busca NÃO traz o e-mail do pagador;
 *  - GET /preapproval/{id}                             → detalhe da assinatura;
 *  - GET /authorized_payments/search?preapproval_id=…  → faturas, cada uma com payment.id e payment.status;
 *  - GET /v1/payments/{id}                             → pagamento, com payer.email,
 *    status, date_approved e transaction_amount;
 *  - GET /preapproval_plan/{id} e POST /preapproval_plan → plano de assinatura (afiliados e
 *    planos padrão): o POST devolve id e init_point, o link de assinatura do plano;
 *  - GET /preapproval_plan/search → planos da conta, com paginação offset/limit; cada item traz
 *    id, status ("active" ou "canceled"), external_reference, auto_recurring e init_point.
 *  - PUT /preapproval_plan/{id} → atualiza o plano; o corpo aceita payment_methods_allowed,
 *    com as listas payment_types e payment_methods de objetos { id } (conferida em 08/12/2026).
 *    A documentação não lista os valores aceitos: os usados aqui são os tipos de pagamento do
 *    Mercado Pago (credit_card, account_money, ticket para boleto, bank_transfer para Pix...).
 *
 * O que libera a licença é o PAGAMENTO, não a situação da assinatura nem a data da próxima
 * cobrança (essa data avança mesmo quando a cobrança é recusada). Para cada assinatura:
 *  1. as faturas dela (authorized_payments) dizem quais pagamentos existem;
 *  2. o pagamento (v1/payments) diz a situação de hoje e quando foi aprovado. A situação que
 *     vem na fatura não é usada para liberar: ela pode estar atrasada depois de um estorno;
 *  3. se as faturas não trouxerem nenhum pagamento aprovado, vale o resumo da própria
 *     assinatura (`summarized`: quantas cobranças foram feitas e a data da última), desde que
 *     o farol dela não indique cobrança com problema. É a rede de segurança para um cliente
 *     que pagou não ficar sem licença se as faturas vierem diferentes do esperado; o sync
 *     conta e avisa quando isso acontece, porque por esse caminho um estorno não é percebido.
 *
 * O e-mail é procurado em cascata: no item da busca, no pagador do pagamento e, por último,
 * no detalhe da assinatura.
 *
 * ATENÇÃO: a documentação não lista os valores de `status` nem os parâmetros de paginação
 * da busca. Este código assume status "authorized" para assinatura ativa, "pending" para
 * assinatura ainda sem meio de pagamento e paginação por offset/limit (os campos que voltam
 * em `paging`). Para não depender do que não está documentado:
 *  - o status NÃO é enviado como filtro: todas as assinaturas do plano são lidas e o status
 *    é conferido aqui (um filtro com valor errado devolveria uma lista vazia sem erro);
 *  - a paginação para quando uma página não traz nenhuma assinatura nova, mesmo que a API
 *    ignore o offset.
 * Acompanhe a primeira assinatura de verdade pelo resumo da execução (veja o README).
 */
import {
  ProviderError,
  type AffiliateProvider,
  type NewPlan,
  type PaidSubscription,
  type PaymentProvider,
  type PaymentRecord,
  type PlanCopy,
  type PlanPayments,
  type PlanProvider,
  type PlanRecord,
  type ProviderListing,
  type SubscriptionPayment,
  type SubscriptionRecord,
} from './provider.js';
import { isMercadoPagoPlanLink } from './vendor/license-format.js';

const API_BASE = 'https://api.mercadopago.com';
const PAGE_SIZE = 50;
/** Trava de segurança contra paginação que não avança. */
const MAX_PAGES = 2000;
/** Nome gravado no campo `source` das licenças emitidas pelo sync. */
export const PROVIDER_NAME = 'mercadopago';
const ACTIVE_STATUS = 'authorized';
/** Assinatura ainda sem meio de pagamento: nunca houve cobrança. */
const PENDING_STATUS = 'pending';
/** Pagamento que continua valendo: aprovado, ou em disputa ainda sem resultado. */
const PAID = new Set(['approved', 'in_mediation']);
/** Pagamento aprovado que foi desfeito: reembolso ou contestação no cartão. */
const REVERSED = new Set(['refunded', 'charged_back']);
/** Pagamento que não foi nem será aprovado; uma nova tentativa gera outro pagamento. */
const NEVER_APPROVED = new Set(['rejected', 'cancelled']);
/** Farol da assinatura quando há cobrança atrasada ou recusada. */
const TROUBLED = new Set(['yellow', 'red']);
/** A fatura nasce no dia da cobrança; a aprovação pode vir dias depois (novas tentativas). */
const INVOICE_MARGIN_MS = 15 * 86_400_000;
/** Limite de pagamentos consultados por assinatura a cada execução. */
const MAX_PAYMENT_CHECKS = 8;

export type FetchLike = (
  url: string,
  init: { method?: 'GET' | 'POST' | 'PUT'; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{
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

/**
 * Caminho como aparece nas mensagens de erro. O log do Actions é público: o número da
 * assinatura ou do pagamento de um cliente não é escrito. IDs de plano são públicos e ficam.
 */
function shownPath(path: string): string {
  for (const prefix of ['/preapproval/', '/v1/payments/']) {
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    if (rest !== '' && rest !== 'search' && !rest.includes('/')) return `${prefix}…`;
  }
  return path;
}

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

/** Campos de auto_recurring copiados do plano modelo para o plano do afiliado. */
const RECURRING_FIELDS = [
  'frequency',
  'frequency_type',
  'repetitions',
  'billing_day',
  'billing_day_proportional',
  'free_trial',
  'transaction_amount',
  'currency_id',
] as const;

/**
 * Tipos de pagamento que os planos aceitam, os mesmos dos termos de uso: cartão de crédito e
 * saldo da conta Mercado Pago. Boleto, Pix, cartão de débito e os demais ficam de fora.
 */
export const PLAN_PAYMENT_TYPES: readonly string[] = ['account_money', 'credit_card'];

/** payment_methods_allowed dos planos: só os tipos acima, sem liberar meios avulsos. */
function allowedPayments(): Json {
  return { payment_types: PLAN_PAYMENT_TYPES.map((id) => ({ id })), payment_methods: [] };
}

/** IDs de uma lista de objetos { id }, sem vazios nem repetidos, em ordem alfabética. */
function idsOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const ids = list.map((item) => (isObject(item) ? text(item['id']) : '')).filter((id) => id !== '');
  return [...new Set(ids)].sort();
}

/** Meios de pagamento de um plano, como o GET /preapproval_plan/{id} devolve. */
function paymentsOf(planId: string, plan: Json): PlanPayments {
  const allowed = isObject(plan['payment_methods_allowed']) ? plan['payment_methods_allowed'] : {};
  const paymentTypes = idsOf(allowed['payment_types']);
  const paymentMethods = idsOf(allowed['payment_methods']);
  const restricted =
    paymentMethods.length === 0 &&
    paymentTypes.length === PLAN_PAYMENT_TYPES.length &&
    PLAN_PAYMENT_TYPES.every((id) => paymentTypes.includes(id));
  return { planId, status: text(plan['status']), paymentTypes, paymentMethods, restricted };
}

/**
 * Motivo que o Mercado Pago dá ao recusar a criação ou a mudança de um plano, curto e em uma
 * linha. A resposta trata do plano enviado, não de clientes; mesmo assim, qualquer coisa com
 * cara de e-mail ou de token é trocada antes de ir para o log.
 */
async function refusal(response: { json(): Promise<unknown> }): Promise<string> {
  let message = '';
  try {
    const body = await response.json();
    message = isObject(body) ? text(body['message']) : '';
  } catch {
    return '';
  }
  const clean = message
    .replace(/[^\s@()<>[\]{},;:"']+@[^\s@()<>[\]{},;:"']+/g, '[e-mail]')
    .replace(/\b(?:APP_USR|TEST)-[\w-]+/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return clean === '' ? '' : ` Motivo: ${clean}`;
}

/** Situações de um pagamento que já foi aprovado em algum momento. */
const ONCE_APPROVED = new Set(['approved', 'refunded', 'charged_back', 'in_mediation']);

function isoOrEmpty(value: unknown): string {
  const raw = text(value);
  const time = Date.parse(raw);
  return raw === '' || Number.isNaN(time) ? '' : new Date(time).toISOString();
}

/**
 * Data da última cobrança feita, pelo resumo da própria assinatura; null se não houve cobrança,
 * se o resumo não veio ou se o farol indica cobrança atrasada ou recusada.
 */
function lastCharge(subscription: Json): number | null {
  const summary = subscription['summarized'];
  if (!isObject(summary) || TROUBLED.has(text(summary['semaphore']))) return null;
  const charges = Number(summary['charged_quantity']);
  const at = Date.parse(text(summary['last_charged_date']));
  return Number.isFinite(charges) && charges >= 1 && !Number.isNaN(at) ? at : null;
}

/** Ordem dos IDs de pagamento (numéricos e crescentes no tempo), sem perder precisão. */
function comparePaymentIds(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

export class MercadoPagoProvider implements PaymentProvider, AffiliateProvider, PlanProvider {
  readonly name = PROVIDER_NAME;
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
          if (!isObject(body)) {
            throw new ProviderError(`Mercado Pago: resposta inesperada em ${shownPath(path)}.`, status);
          }
          return body;
        }
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        // Falha de rede ou tempo esgotado: tenta de novo, sem repassar o erro original
        // (ele pode citar a URL completa).
        if (attempt >= this.retries) {
          throw new ProviderError(`Mercado Pago: falha de rede em ${shownPath(path)}.`);
        }
        await this.sleep(500 * 2 ** attempt);
        continue;
      }
      const temporary = status === 429 || status >= 500;
      if (!temporary || attempt >= this.retries) {
        throw new ProviderError(`Mercado Pago: HTTP ${status} em ${shownPath(path)}.`, status);
      }
      await this.sleep(500 * 2 ** attempt);
    }
  }

  /**
   * POST e PUT sem novas tentativas: criar duas vezes o mesmo plano por causa de uma resposta
   * perdida seria pior do que falhar e pedir para rodar de novo. Na recusa, o erro traz o
   * motivo que o Mercado Pago der.
   */
  private async send(method: 'POST' | 'PUT', path: string, payload: Json): Promise<Json> {
    let body: unknown;
    try {
      const response = await this.fetchImpl(API_BASE + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new ProviderError(`Mercado Pago: HTTP ${response.status} em ${path}.${await refusal(response)}`);
      }
      body = await response.json();
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(`Mercado Pago: falha de rede em ${path}.`);
    }
    if (!isObject(body)) throw new ProviderError(`Mercado Pago: resposta inesperada em ${path}.`);
    return body;
  }

  /**
   * Pagamentos da assinatura aprovados desde `sinceMs`, do mais novo para o mais antigo. Para
   * no primeiro que continua valendo: os anteriores não mudam o período pago. Devolve também
   * o e-mail do pagador, quando o pagamento o traz.
   */
  private async recentPayments(
    subscriptionId: string,
    sinceMs: number,
  ): Promise<{ payments: SubscriptionPayment[]; email: string }> {
    const invoices: Array<{ paymentId: string; status: string; at: number }> = [];
    try {
      await this.eachResult('/authorized_payments/search', { preapproval_id: subscriptionId }, (raw) => {
        if (!isObject(raw['payment'])) return;
        const paymentId = text(raw['payment']['id']);
        if (!/^\d+$/.test(paymentId)) return;
        const at = Date.parse(text(raw['date_created']) || text(raw['debit_date']));
        // Fatura sem data conta como nova: não dá para saber que é antiga.
        invoices.push({
          paymentId,
          status: text(raw['payment']['status']),
          at: Number.isNaN(at) ? Number.POSITIVE_INFINITY : at,
        });
      });
    } catch (error) {
      // A busca de faturas recusada de vez (400 ou 404) ou respondida num formato desconhecido
      // (200 sem a lista) não derruba a sincronização de todos: esta assinatura fica sem
      // faturas e quem chama recorre ao resumo dela. Erro temporário, de rede ou de credencial
      // continua abortando.
      if (error instanceof ProviderError && [200, 400, 404].includes(error.status ?? 0)) {
        return { payments: [], email: '' };
      }
      throw error;
    }
    // Mais novas primeiro; no empate (ou sem data), o pagamento de ID maior é o mais novo.
    invoices.sort((a, b) => b.at - a.at || comparePaymentIds(b.paymentId, a.paymentId));

    const payments: SubscriptionPayment[] = [];
    let email = '';
    let checks = 0;
    for (const invoice of invoices) {
      if (invoice.at < sinceMs - INVOICE_MARGIN_MS) break;
      if (NEVER_APPROVED.has(invoice.status)) continue;
      if (checks >= MAX_PAYMENT_CHECKS) break;
      checks += 1;
      const detail = await this.get(`/v1/payments/${invoice.paymentId}`);
      if (email === '' && isObject(detail['payer'])) email = emailOf(detail['payer']['email']);
      const approvedAt = isoOrEmpty(detail['date_approved']);
      if (approvedAt === '') continue;
      // Daqui para trás tudo é mais antigo que o período que interessa.
      if (Date.parse(approvedAt) < sinceMs) break;
      const status = text(detail['status']);
      const state = PAID.has(status) ? 'paid' : REVERSED.has(status) ? 'reversed' : null;
      if (state === null) continue;
      payments.push({ approvedAt, state });
      if (state === 'paid') break;
    }
    return { payments, email };
  }

  /** E-mail do pagador no detalhe da assinatura, ou ''. */
  private async detailEmail(subscriptionId: string): Promise<string> {
    const detail = await this.get(`/preapproval/${encodeURIComponent(subscriptionId)}`);
    return emailOf(detail['payer_email']);
  }

  /**
   * Percorre todas as páginas de uma busca, entregando cada item novo (com id) uma única vez.
   * Para quando a página vem vazia, quando nada nela é novo (a API ignorou o offset) ou quando
   * já passou do total informado.
   */
  private async eachResult(
    path: string,
    query: Record<string, string>,
    visit: (item: Json, id: string) => Promise<void> | void,
  ): Promise<void> {
    const seen = new Set<string>();
    let offset = 0;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new ProviderError('Mercado Pago: paginação não termina.');
      const body = await this.get(path, { ...query, offset: String(offset), limit: String(PAGE_SIZE) });
      if (!Array.isArray(body['results'])) {
        throw new ProviderError(`Mercado Pago: resposta sem a lista "results" em ${path}.`, 200);
      }
      const results = body['results'];
      let fresh = 0;
      for (const raw of results) {
        if (!isObject(raw)) continue;
        const id = text(raw['id']);
        if (id === '' || seen.has(id)) continue;
        seen.add(id);
        fresh += 1;
        await visit(raw, id);
      }
      const paging = isObject(body['paging']) ? body['paging'] : {};
      const total = Number(paging['total']);
      offset += results.length;
      if (results.length === 0 || fresh === 0) break;
      if (Number.isFinite(total) && offset >= total) break;
    }
  }

  async listPaidSubscriptions(planId: string, since: Date): Promise<ProviderListing> {
    const sinceMs = since.getTime();
    const subscriptions: PaidSubscription[] = [];
    let active = 0;
    let fromSummary = 0;
    await this.eachResult('/preapproval/search', { preapproval_plan_id: planId }, async (raw, id) => {
      // O plano é conferido aqui: não dependemos de a API filtrar.
      if (text(raw['preapproval_plan_id']) !== planId) return;
      const status = text(raw['status']);
      const isActive = status === ACTIVE_STATUS;
      if (isActive) active += 1;
      if (status === PENDING_STATUS) return;

      const charged = lastCharge(raw);
      const chargedRecently = charged !== null && charged >= sinceMs;
      if (!isActive && !chargedRecently) {
        // Cancelada ou pausada há mais de um ciclo e sem cobrança recente: o que foi pago já
        // venceu, não há o que conferir. Sem a data da mudança, confere mesmo assim.
        const modified = Date.parse(text(raw['last_modified']));
        if (!Number.isNaN(modified) && modified < sinceMs) return;
      }

      const found = await this.recentPayments(id, sinceMs);
      let payments = found.payments;
      const usedSummary = payments.length === 0 && chargedRecently;
      if (usedSummary) payments = [{ approvedAt: new Date(charged).toISOString(), state: 'paid' }];
      if (payments.length === 0) return;

      const payerEmail = emailOf(raw['payer_email']) || found.email || (await this.detailEmail(id));
      if (usedSummary) fromSummary += 1;
      subscriptions.push({ id, planId, payerEmail, active: isActive, payments });
    });
    return { subscriptions, active, fromSummary };
  }

  /* ---------- Afiliados ---------- */

  async copyPlan(templatePlanId: string, reference: string): Promise<PlanCopy> {
    const template = await this.get(`/preapproval_plan/${encodeURIComponent(templatePlanId)}`);
    const recurring = template['auto_recurring'];
    const reason = text(template['reason']);
    const backUrl = text(template['back_url']);
    if (!isObject(recurring) || reason === '' || backUrl === '') {
      throw new ProviderError('Mercado Pago: o plano modelo não tem os dados esperados.');
    }
    const autoRecurring: Json = {};
    for (const field of RECURRING_FIELDS) {
      if (recurring[field] !== undefined && recurring[field] !== null) autoRecurring[field] = recurring[field];
    }
    // Os meios de pagamento não vêm do modelo: o plano do afiliado nasce só com os dos termos,
    // mesmo que o modelo tenha sido mudado no painel.
    const payload: Json = {
      reason,
      auto_recurring: autoRecurring,
      back_url: backUrl,
      external_reference: reference,
      payment_methods_allowed: allowedPayments(),
    };
    return this.createdPlan(await this.send('POST', '/preapproval_plan', payload));
  }

  /** ID e link de um plano recém-criado; recusa link que não seja de assinatura do Mercado Pago. */
  private createdPlan(created: Json): PlanCopy {
    const planId = text(created['id']);
    const url = text(created['init_point']);
    if (planId === '' || !isMercadoPagoPlanLink(url, planId)) {
      throw new ProviderError(
        `Mercado Pago: o plano criado${planId ? ` (${planId})` : ''} não trouxe um link de assinatura válido.`,
      );
    }
    return { planId, url };
  }

  /* ---------- Planos padrão ---------- */

  async listPlans(): Promise<PlanRecord[]> {
    const plans: PlanRecord[] = [];
    // A situação não vai como filtro (a documentação não deixa claro onde ela entra na busca):
    // todos os planos são lidos e quem chama confere o status.
    await this.eachResult('/preapproval_plan/search', {}, (raw, id) => {
      const recurring = isObject(raw['auto_recurring']) ? raw['auto_recurring'] : {};
      const frequency = Number(recurring['frequency']);
      const amount = Number(recurring['transaction_amount']);
      const link = text(raw['init_point']);
      plans.push({
        planId: id,
        url: isMercadoPagoPlanLink(link, id) ? link : '',
        reference: text(raw['external_reference']),
        status: text(raw['status']),
        months:
          text(recurring['frequency_type']) === 'months' && Number.isInteger(frequency) && frequency > 0
            ? frequency
            : null,
        amountCents:
          text(recurring['currency_id']) === 'BRL' && Number.isFinite(amount) && amount > 0
            ? Math.round(amount * 100)
            : null,
      });
    });
    return plans;
  }

  async createPlan(plan: NewPlan): Promise<PlanCopy> {
    if (!Number.isInteger(plan.months) || plan.months < 1 || !Number.isInteger(plan.amountCents) || plan.amountCents < 1) {
      throw new ProviderError('Plano inválido: ciclo ou valor fora do esperado.');
    }
    // Sem free_trial (o app já dá o período de teste) e sem billing_day: a cobrança cai no dia
    // da assinatura, sem valor proporcional.
    const created = await this.send('POST', '/preapproval_plan', {
      reason: plan.reason,
      auto_recurring: {
        frequency: plan.months,
        frequency_type: 'months',
        transaction_amount: plan.amountCents / 100,
        currency_id: 'BRL',
      },
      payment_methods_allowed: allowedPayments(),
      back_url: plan.backUrl,
      external_reference: plan.reference,
    });
    return this.createdPlan(created);
  }

  /* ---------- Meios de pagamento dos planos ---------- */

  async planPayments(planId: string): Promise<PlanPayments> {
    return paymentsOf(planId, await this.get(`/preapproval_plan/${encodeURIComponent(planId)}`));
  }

  /**
   * Deixa o plano só com cartão de crédito e saldo. O resultado vem de uma consulta nova,
   * depois da mudança, e não da resposta do PUT: é o que o checkout passa a usar.
   */
  async restrictPayments(planId: string): Promise<PlanPayments> {
    const path = `/preapproval_plan/${encodeURIComponent(planId)}`;
    const current = await this.get(path);
    // Em 08/12/2026 a API recusou um PUT só com payment_methods_allowed ("Properties to update
    // are required"). O nome e a página de volta vão junto, com os valores de hoje, sem mudar
    // nada neles. A recorrência (preço e ciclo) nunca vai no PUT.
    const payload: Json = { payment_methods_allowed: allowedPayments() };
    for (const field of ['reason', 'back_url'] as const) {
      const value = text(current[field]);
      if (value !== '') payload[field] = value;
    }
    await this.send('PUT', path, payload);
    return this.planPayments(planId);
  }

  async listSubscriptions(planId: string): Promise<SubscriptionRecord[]> {
    const records: SubscriptionRecord[] = [];
    await this.eachResult('/preapproval/search', { preapproval_plan_id: planId }, (raw, id) => {
      if (text(raw['preapproval_plan_id']) !== planId) return;
      records.push({
        id,
        planId,
        status: text(raw['status']),
        payerId: text(raw['payer_id']),
        createdAt: isoOrEmpty(raw['date_created']),
      });
    });
    return records;
  }

  async firstPayment(subscriptionId: string): Promise<PaymentRecord | null> {
    const invoices: Array<{ paymentId: string; at: number }> = [];
    await this.eachResult('/authorized_payments/search', { preapproval_id: subscriptionId }, (raw) => {
      if (!isObject(raw['payment'])) return;
      const paymentId = text(raw['payment']['id']);
      if (!/^\d+$/.test(paymentId) || !ONCE_APPROVED.has(text(raw['payment']['status']))) return;
      const at = Date.parse(text(raw['date_created']) || text(raw['debit_date']));
      invoices.push({ paymentId, at: Number.isNaN(at) ? Number.POSITIVE_INFINITY : at });
    });
    // Ordem das faturas; sem data, ficam por último.
    invoices.sort((a, b) => a.at - b.at);
    for (const { paymentId } of invoices) {
      const detail = await this.get(`/v1/payments/${paymentId}`);
      const approvedAt = isoOrEmpty(detail['date_approved']);
      if (approvedAt === '') continue;
      const amount = Number(detail['transaction_amount']);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new ProviderError(`Mercado Pago: valor inválido no pagamento ${paymentId}.`);
      }
      return { id: paymentId, status: text(detail['status']), amountCents: Math.round(amount * 100), approvedAt };
    }
    return null;
  }
}
