/**
 * Comissões de afiliados: uma porcentagem (config/affiliates.json) do PRIMEIRO pagamento de cada
 * cliente novo que assinou pelo plano de um afiliado. Uma vez só, no mensal ou no anual.
 *
 * Regras:
 *  - cliente novo: quem já tinha assinado antes, em qualquer plano, não gera comissão;
 *  - só contam assinaturas feitas enquanto o afiliado participava (de `since` até `until`);
 *  - a comissão fica "aguardando" até passarem `holdDays` do pagamento (direito de
 *    arrependimento); pagamento devolvido ou contestado antes do relatório não gera comissão;
 *  - pagamentos dos 6 meses anteriores que foram devolvidos ou contestados depois aparecem em
 *    "Estornos para conferir": se a comissão já foi paga, o dono desconta do próximo Pix;
 *  - o relatório não tem dados pessoais: só códigos, IDs do Mercado Pago, valores e datas. Mesmo
 *    assim ele mostra quanto cada afiliado vendeu, então é gerado no repositório privado.
 */
import { brazilDay, isActive, type AffiliatesConfig } from './affiliates.js';
import type { AffiliateProvider, PaymentRecord, SubscriptionRecord } from './provider.js';
import type { PlanBinding } from './sync.js';
import type { AffiliateCycle, LicensePlan } from './vendor/license-format.js';

/** Meses anteriores conferidos em busca de estornos. */
export const REVERSAL_MONTHS = 6;
const DAY_MS = 86_400_000;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const REVERSED = new Set(['refunded', 'charged_back', 'in_mediation']);

export interface CommissionLine {
  affiliate: string;
  subscriptionId: string;
  paymentId: string;
  plan: LicensePlan;
  cycle: AffiliateCycle;
  amountCents: number;
  commissionCents: number;
  approvedAt: string;
  /** Quando a comissão pode ser paga: pagamento + holdDays. */
  releasedAt: string;
  released: boolean;
}

export interface ReversalLine {
  affiliate: string;
  subscriptionId: string;
  paymentId: string;
  /** Mês do pagamento original (AAAA-MM). */
  month: string;
  status: string;
  commissionCents: number;
}

export type SkipReason = 'cliente-antigo' | 'fora-do-periodo' | 'nao-aprovado';

export interface SkippedLine {
  affiliate: string;
  subscriptionId: string;
  paymentId: string;
  reason: SkipReason;
  status: string;
}

export interface AffiliateTotal {
  affiliate: string;
  customers: number;
  releasedCents: number;
  waitingCents: number;
  reversalCents: number;
}

export interface CommissionReport {
  month: string;
  generatedAt: string;
  commissionPercent: number;
  holdDays: number;
  lines: CommissionLine[];
  reversals: ReversalLine[];
  skipped: SkippedLine[];
  totals: AffiliateTotal[];
}

export interface CommissionInput {
  month: string;
  now: Date;
  config: AffiliatesConfig;
  /** Todos os planos (padrão e de afiliados), para saber quem já era cliente. */
  bindings: ReadonlyArray<PlanBinding>;
  subscriptions: ReadonlyArray<SubscriptionRecord>;
  /** Primeiro pagamento de cada assinatura de afiliado consultada. */
  firstPayments: ReadonlyMap<string, PaymentRecord | null>;
}

/* ---------- Meses ---------- */

export function isMonth(value: string): boolean {
  return MONTH.test(value);
}

/** Mês (AAAA-MM) de um instante, no horário de Brasília. */
export function monthOf(iso: string): string {
  return brazilDay(iso).slice(0, 7);
}

export function shiftMonth(month: string, delta: number): string {
  const match = MONTH.exec(month);
  if (!match) throw new Error(`Mês inválido: ${month}`);
  const index = Number(match[1]) * 12 + (Number(match[2]) - 1) + delta;
  const year = Math.floor(index / 12);
  return `${year}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/** Mês anterior ao de `now`, no horário de Brasília. */
export function previousMonth(now: Date): string {
  return shiftMonth(monthOf(now.toISOString()), -1);
}

/** Primeiro instante do mês no horário de Brasília (00:00 de Brasília = 03:00 UTC). */
function monthStart(month: string): number {
  return Date.parse(`${month}-01T03:00:00.000Z`);
}

/* ---------- Cálculo ---------- */

function commissionOf(amountCents: number, percent: number): number {
  return Math.round((amountCents * percent) / 100);
}

/** Primeira assinatura de cada pagador, em qualquer plano (data de criação; empate pelo ID). */
function firstSubscriptionByPayer(subscriptions: ReadonlyArray<SubscriptionRecord>): Map<string, SubscriptionRecord> {
  const first = new Map<string, SubscriptionRecord>();
  for (const subscription of subscriptions) {
    if (subscription.payerId === '' || subscription.createdAt === '') continue;
    const current = first.get(subscription.payerId);
    if (
      !current ||
      subscription.createdAt < current.createdAt ||
      (subscription.createdAt === current.createdAt && subscription.id < current.id)
    ) {
      first.set(subscription.payerId, subscription);
    }
  }
  return first;
}

export function computeCommissions(input: CommissionInput): CommissionReport {
  if (!isMonth(input.month)) throw new Error(`Mês inválido: ${input.month}`);
  const { config } = input;
  const bindingByPlan = new Map(input.bindings.map((binding) => [binding.planId, binding]));
  const affiliateByCode = new Map(config.affiliates.map((affiliate) => [affiliate.code, affiliate]));
  const firstByPayer = firstSubscriptionByPayer(input.subscriptions);
  const lookback = new Set(Array.from({ length: REVERSAL_MONTHS }, (_, i) => shiftMonth(input.month, -(i + 1))));

  const lines: CommissionLine[] = [];
  const reversals: ReversalLine[] = [];
  const skipped: SkippedLine[] = [];

  for (const subscription of input.subscriptions) {
    const binding = bindingByPlan.get(subscription.planId);
    if (!binding?.affiliate) continue;
    const affiliate = affiliateByCode.get(binding.affiliate);
    const payment = input.firstPayments.get(subscription.id);
    if (!affiliate || !payment) continue;

    const paidMonth = monthOf(payment.approvedAt);
    const inMonth = paidMonth === input.month;
    if (!inMonth && !lookback.has(paidMonth)) continue;
    const skip = (reason: SkipReason): void => {
      if (inMonth) {
        skipped.push({
          affiliate: affiliate.code,
          subscriptionId: subscription.id,
          paymentId: payment.id,
          reason,
          status: payment.status,
        });
      }
    };

    // Período do afiliado, pela data da assinatura (ou do pagamento, se o provedor não informou).
    const day = brazilDay(subscription.createdAt || payment.approvedAt);
    if (day < affiliate.since || (affiliate.until !== null && day >= affiliate.until)) {
      skip('fora-do-periodo');
      continue;
    }
    const first = subscription.payerId === '' ? undefined : firstByPayer.get(subscription.payerId);
    if (first && first.id !== subscription.id) {
      skip('cliente-antigo');
      continue;
    }

    const commissionCents = commissionOf(payment.amountCents, config.commissionPercent);
    if (inMonth) {
      if (payment.status !== 'approved') {
        skip('nao-aprovado');
        continue;
      }
      const releasedAt = new Date(Date.parse(payment.approvedAt) + config.holdDays * DAY_MS).toISOString();
      lines.push({
        affiliate: affiliate.code,
        subscriptionId: subscription.id,
        paymentId: payment.id,
        plan: binding.plan,
        cycle: binding.cycle,
        amountCents: payment.amountCents,
        commissionCents,
        approvedAt: payment.approvedAt,
        releasedAt,
        released: input.now.getTime() >= Date.parse(releasedAt),
      });
    } else if (REVERSED.has(payment.status)) {
      reversals.push({
        affiliate: affiliate.code,
        subscriptionId: subscription.id,
        paymentId: payment.id,
        month: paidMonth,
        status: payment.status,
        commissionCents,
      });
    }
  }

  const byTime = (a: { approvedAt: string }, b: { approvedAt: string }) => a.approvedAt.localeCompare(b.approvedAt);
  lines.sort((a, b) => a.affiliate.localeCompare(b.affiliate) || byTime(a, b));
  reversals.sort((a, b) => a.affiliate.localeCompare(b.affiliate) || a.month.localeCompare(b.month));
  skipped.sort((a, b) => a.affiliate.localeCompare(b.affiliate) || a.subscriptionId.localeCompare(b.subscriptionId));

  // Totais: todos os afiliados que participaram em algum dia do mês, mesmo sem vendas.
  const monthFirstDay = `${input.month}-01`;
  const totals = new Map<string, AffiliateTotal>();
  for (const affiliate of config.affiliates) {
    const joinedBeforeEnd = affiliate.since < `${shiftMonth(input.month, 1)}-01`;
    if (joinedBeforeEnd && isActive(affiliate, monthFirstDay)) {
      totals.set(affiliate.code, { affiliate: affiliate.code, customers: 0, releasedCents: 0, waitingCents: 0, reversalCents: 0 });
    }
  }
  const totalFor = (code: string): AffiliateTotal => {
    const existing = totals.get(code);
    if (existing) return existing;
    const fresh = { affiliate: code, customers: 0, releasedCents: 0, waitingCents: 0, reversalCents: 0 };
    totals.set(code, fresh);
    return fresh;
  };
  for (const line of lines) {
    const total = totalFor(line.affiliate);
    total.customers += 1;
    if (line.released) total.releasedCents += line.commissionCents;
    else total.waitingCents += line.commissionCents;
  }
  for (const reversal of reversals) totalFor(reversal.affiliate).reversalCents += reversal.commissionCents;

  return {
    month: input.month,
    generatedAt: input.now.toISOString(),
    commissionPercent: config.commissionPercent,
    holdDays: config.holdDays,
    lines,
    reversals,
    skipped,
    totals: [...totals.values()].sort((a, b) => a.affiliate.localeCompare(b.affiliate)),
  };
}

/* ---------- Coleta ---------- */

export interface CollectDeps {
  provider: AffiliateProvider;
  /** Planos padrão e de afiliados. */
  bindings: ReadonlyArray<PlanBinding>;
  config: AffiliatesConfig;
  month: string;
  now: Date;
}

/**
 * Consulta o provedor e calcula o relatório. Só busca o primeiro pagamento das assinaturas de
 * afiliado criadas na janela que o relatório usa (o mês e os 6 anteriores, com um mês de folga).
 */
export async function collectCommissions(deps: CollectDeps): Promise<CommissionReport> {
  if (!isMonth(deps.month)) throw new Error(`Mês inválido: ${deps.month}`);
  const subscriptions: SubscriptionRecord[] = [];
  for (const binding of deps.bindings) subscriptions.push(...(await deps.provider.listSubscriptions(binding.planId)));

  const affiliatePlans = new Set(deps.bindings.filter((b) => b.affiliate).map((b) => b.planId));
  const from = monthStart(shiftMonth(deps.month, -(REVERSAL_MONTHS + 1)));
  const to = monthStart(shiftMonth(deps.month, 1));
  const firstPayments = new Map<string, PaymentRecord | null>();
  for (const subscription of subscriptions) {
    if (!affiliatePlans.has(subscription.planId)) continue;
    const created = Date.parse(subscription.createdAt);
    if (!Number.isNaN(created) && (created < from || created >= to)) continue;
    firstPayments.set(subscription.id, await deps.provider.firstPayment(subscription.id));
  }
  return computeCommissions({ ...deps, subscriptions, firstPayments });
}

/* ---------- Saída ---------- */

const MONTH_NAMES = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];

export function monthLabel(month: string): string {
  const [year, number] = month.split('-');
  return `${MONTH_NAMES[Number(number) - 1]} de ${year}`;
}

/** 123456 → "R$ 1.234,56". */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents));
  const reais = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}R$ ${reais},${String(abs % 100).padStart(2, '0')}`;
}

/** Data no horário de Brasília: "05/12/2026". */
export function formatDay(iso: string): string {
  const [year, month, day] = brazilDay(iso).split('-');
  return `${day}/${month}/${year}`;
}

const PLAN_LABEL: Record<LicensePlan, string> = { pro: 'Pro', farm: 'Farm' };
const CYCLE_LABEL: Record<AffiliateCycle, string> = { monthly: 'mensal', yearly: 'anual' };
const STATUS_LABEL: Record<string, string> = {
  approved: 'aprovado',
  refunded: 'devolvido',
  charged_back: 'contestado (chargeback)',
  in_mediation: 'em disputa',
};
const SKIP_LABEL: Record<SkipReason, string> = {
  'cliente-antigo': 'cliente já tinha assinado antes',
  'fora-do-periodo': 'assinatura fora do período do afiliado',
  'nao-aprovado': 'pagamento devolvido, contestado ou em disputa',
};

const statusLabel = (status: string): string => STATUS_LABEL[status] ?? status;

function table(header: string[], rows: string[][]): string[] {
  return [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.join(' | ')} |`)];
}

export function renderMarkdown(report: CommissionReport): string {
  const out: string[] = [];
  out.push(`# Comissões de afiliados: ${monthLabel(report.month)}`, '');
  out.push(
    `Regra: ${report.commissionPercent}% do primeiro pagamento de cada cliente novo, liberada ${report.holdDays} dias depois do pagamento. Gerado em ${formatDay(report.generatedAt)}.`,
    '',
  );
  if (report.totals.length === 0) {
    out.push('Nenhum afiliado participou neste mês.', '');
  } else {
    const sum = (pick: (t: AffiliateTotal) => number) => report.totals.reduce((acc, t) => acc + pick(t), 0);
    out.push(
      ...table(
        ['Afiliado', 'Clientes novos', 'A pagar', 'Aguardando', 'Estornos para conferir'],
        [
          ...report.totals.map((t) => [
            t.affiliate,
            String(t.customers),
            formatCents(t.releasedCents),
            formatCents(t.waitingCents),
            formatCents(t.reversalCents),
          ]),
          [
            '**Total**',
            String(sum((t) => t.customers)),
            formatCents(sum((t) => t.releasedCents)),
            formatCents(sum((t) => t.waitingCents)),
            formatCents(sum((t) => t.reversalCents)),
          ],
        ],
      ),
      '',
    );
  }
  if (report.lines.length > 0) {
    out.push('## Comissões do mês', '');
    out.push(
      ...table(
        ['Afiliado', 'Plano', 'Pago em', 'Valor pago', 'Comissão', 'Liberada em', 'Assinatura', 'Pagamento'],
        report.lines.map((l) => [
          l.affiliate,
          `${PLAN_LABEL[l.plan]} ${CYCLE_LABEL[l.cycle]}`,
          formatDay(l.approvedAt),
          formatCents(l.amountCents),
          formatCents(l.commissionCents),
          l.released ? formatDay(l.releasedAt) : `${formatDay(l.releasedAt)} (aguardando)`,
          l.subscriptionId,
          l.paymentId,
        ]),
      ),
      '',
    );
  }
  if (report.reversals.length > 0) {
    out.push('## Estornos para conferir', '');
    out.push(
      'Pagamentos de meses anteriores que foram devolvidos ou contestados. Se você já pagou a comissão de algum deles, desconte do próximo pagamento ao afiliado.',
      '',
    );
    out.push(
      ...table(
        ['Afiliado', 'Mês do pagamento', 'Situação', 'Comissão', 'Assinatura', 'Pagamento'],
        report.reversals.map((r) => [
          r.affiliate,
          monthLabel(r.month),
          statusLabel(r.status),
          formatCents(r.commissionCents),
          r.subscriptionId,
          r.paymentId,
        ]),
      ),
      '',
    );
  }
  if (report.skipped.length > 0) {
    out.push('## Não geram comissão', '');
    out.push(
      ...table(
        ['Afiliado', 'Motivo', 'Assinatura', 'Pagamento'],
        report.skipped.map((s) => [s.affiliate, SKIP_LABEL[s.reason], s.subscriptionId, s.paymentId]),
      ),
      '',
    );
  }
  out.push('Os IDs de assinatura e de pagamento abrem o detalhe no painel do Mercado Pago.', '');
  return out.join('\n');
}

/** CSV com ";" (abre direto no Excel em português). Valores em centavos. */
export function renderCsv(report: CommissionReport): string {
  const rows: string[][] = [
    ['tipo', 'afiliado', 'mes', 'plano', 'ciclo', 'assinatura', 'pagamento', 'situacao', 'valor_centavos', 'comissao_centavos', 'pago_em', 'liberada_em'],
  ];
  for (const l of report.lines) {
    rows.push([
      l.released ? 'a-pagar' : 'aguardando',
      l.affiliate,
      report.month,
      l.plan,
      l.cycle,
      l.subscriptionId,
      l.paymentId,
      'approved',
      String(l.amountCents),
      String(l.commissionCents),
      l.approvedAt,
      l.releasedAt,
    ]);
  }
  for (const r of report.reversals) {
    rows.push(['estorno', r.affiliate, r.month, '', '', r.subscriptionId, r.paymentId, r.status, '', String(r.commissionCents), '', '']);
  }
  for (const s of report.skipped) {
    rows.push([`sem-comissao:${s.reason}`, s.affiliate, report.month, '', '', s.subscriptionId, s.paymentId, s.status, '', '0', '', '']);
  }
  return `${rows.map((row) => row.join(';')).join('\n')}\n`;
}
