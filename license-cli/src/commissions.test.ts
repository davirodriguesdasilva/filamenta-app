import { describe, expect, it } from 'vitest';
import type { AffiliatesConfig } from './affiliates.js';
import {
  REVERSAL_MONTHS,
  collectCommissions,
  computeCommissions,
  formatCents,
  formatDay,
  isMonth,
  monthLabel,
  monthOf,
  previousMonth,
  renderCsv,
  renderMarkdown,
  shiftMonth,
} from './commissions.js';
import type { AffiliateProvider, PaymentRecord, SubscriptionRecord } from './provider.js';
import type { PlanBinding } from './sync.js';

const link = (id: string) => ({
  url: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=${id}`,
  mpPlanId: id,
});

const CONFIG: AffiliatesConfig = {
  commissionPercent: 40,
  holdDays: 7,
  affiliates: [
    { code: 'JOAO', since: '2026-11-01', until: null, links: { pro: { monthly: link('pm1'), yearly: link('py1') } } },
    { code: 'ANA3D', since: '2026-10-01', until: '2026-12-10', links: { pro: { monthly: link('pm2') } } },
    { code: 'NOVO', since: '2027-01-03', until: null, links: { farm: { monthly: link('fm3') } } },
  ],
};

const BINDINGS: PlanBinding[] = [
  { planId: 'd1', plan: 'pro', cycle: 'monthly' },
  { planId: 'd2', plan: 'farm', cycle: 'monthly' },
  { planId: 'pm1', plan: 'pro', cycle: 'monthly', affiliate: 'JOAO' },
  { planId: 'py1', plan: 'pro', cycle: 'yearly', affiliate: 'JOAO' },
  { planId: 'pm2', plan: 'pro', cycle: 'monthly', affiliate: 'ANA3D' },
  { planId: 'fm3', plan: 'farm', cycle: 'monthly', affiliate: 'NOVO' },
];

const sub = (id: string, planId: string, payerId: string, createdAt: string): SubscriptionRecord => ({
  id,
  planId,
  status: 'authorized',
  payerId,
  createdAt: new Date(createdAt).toISOString(),
});
const pay = (id: string, approvedAt: string, amountCents = 1990, status = 'approved'): PaymentRecord => ({
  id,
  status,
  amountCents,
  approvedAt: new Date(approvedAt).toISOString(),
});

const SUBSCRIPTIONS: SubscriptionRecord[] = [
  sub('s0', 'd1', 'p4', '2026-06-01T10:00:00-03:00'),
  sub('s1', 'pm1', 'p1', '2026-12-02T10:00:00-03:00'),
  sub('s2', 'py1', 'p2', '2026-12-28T20:00:00-03:00'),
  sub('s3', 'pm1', 'p3', '2026-12-31T23:00:00-03:00'),
  sub('s4', 'pm1', 'p4', '2026-12-03T10:00:00-03:00'),
  sub('s5', 'pm2', 'p5', '2026-12-12T10:00:00-03:00'),
  sub('s6', 'pm1', 'p6', '2026-12-05T10:00:00-03:00'),
  sub('s7', 'pm2', 'p7', '2026-11-15T10:00:00-03:00'),
  sub('s8', 'pm1', 'p8', '2026-10-01T10:00:00-03:00'),
  sub('s9', 'pm1', 'p9', '2026-12-20T10:00:00-03:00'),
  sub('s10', 'py1', 'p10', '2026-04-01T10:00:00-03:00'),
  // O mesmo pagador de s1 assinou depois também o plano padrão: não muda nada para s1.
  sub('s11', 'd1', 'p1', '2027-01-02T10:00:00-03:00'),
];

const PAYMENTS = new Map<string, PaymentRecord | null>([
  ['s1', pay('101', '2026-12-02T10:05:00-03:00')],
  ['s2', pay('102', '2026-12-28T20:00:00-03:00', 17900)],
  ['s3', pay('103', '2026-12-31T23:00:00-03:00')],
  ['s4', pay('104', '2026-12-03T10:05:00-03:00')],
  ['s5', pay('105', '2026-12-12T10:05:00-03:00')],
  ['s6', pay('106', '2026-12-05T10:05:00-03:00', 1990, 'refunded')],
  ['s7', pay('107', '2026-11-15T10:05:00-03:00', 1990, 'charged_back')],
  ['s8', pay('108', '2026-10-01T10:05:00-03:00', 1990, 'refunded')],
  ['s9', null],
  ['s10', pay('110', '2026-04-01T10:05:00-03:00', 17900, 'refunded')],
]);

const NOW = new Date('2027-01-05T12:00:00.000Z');

const report = () =>
  computeCommissions({
    month: '2026-12',
    now: NOW,
    config: CONFIG,
    bindings: BINDINGS,
    subscriptions: SUBSCRIPTIONS,
    firstPayments: PAYMENTS,
  });

describe('meses e valores', () => {
  it('conta o mês no horário de Brasília', () => {
    expect(monthOf('2027-01-01T02:00:00.000Z')).toBe('2026-12');
    expect(monthOf('2027-01-01T03:00:00.000Z')).toBe('2027-01');
    expect(previousMonth(new Date('2027-01-01T02:00:00.000Z'))).toBe('2026-11');
    expect(previousMonth(new Date('2027-01-08T12:00:00.000Z'))).toBe('2026-12');
  });

  it('anda pelos meses atravessando o ano', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftMonth('2027-01', -13)).toBe('2025-12');
    expect(() => shiftMonth('2027-13', 1)).toThrow('Mês inválido');
    expect(isMonth('2027-01')).toBe(true);
    expect(isMonth('2027-1')).toBe(false);
  });

  it('formata dinheiro, datas e meses em português', () => {
    expect(formatCents(0)).toBe('R$ 0,00');
    expect(formatCents(7956)).toBe('R$ 79,56');
    expect(formatCents(123456789)).toBe('R$ 1.234.567,89');
    expect(formatCents(-500)).toBe('-R$ 5,00');
    expect(formatDay('2027-01-01T02:00:00.000Z')).toBe('31/12/2026');
    expect(monthLabel('2026-03')).toBe('março de 2026');
  });
});

describe('cálculo das comissões', () => {
  it('40% do primeiro pagamento de cada cliente novo, liberada 7 dias depois', () => {
    const { lines } = report();
    expect(lines.map((l) => [l.affiliate, l.subscriptionId, l.commissionCents, l.released])).toEqual([
      ['JOAO', 's1', 796, true],
      ['JOAO', 's2', 7160, true],
      // Pago às 23h de 31/12 em Brasília (já 01/01 em UTC): entra em dezembro e ainda espera.
      ['JOAO', 's3', 796, false],
    ]);
    expect(lines[1]).toMatchObject({ plan: 'pro', cycle: 'yearly', amountCents: 17900 });
    expect(lines[2]!.releasedAt).toBe('2027-01-08T02:00:00.000Z');
  });

  it('cliente antigo, fora do período do afiliado e pagamento devolvido não geram comissão', () => {
    expect(report().skipped.map((s) => [s.affiliate, s.subscriptionId, s.reason])).toEqual([
      ['ANA3D', 's5', 'fora-do-periodo'],
      ['JOAO', 's4', 'cliente-antigo'],
      ['JOAO', 's6', 'nao-aprovado'],
    ]);
  });

  it('estorno de mês anterior aparece para conferir; fora da janela ou do período, não', () => {
    expect(report().reversals).toEqual([
      {
        affiliate: 'ANA3D',
        subscriptionId: 's7',
        paymentId: '107',
        month: '2026-11',
        status: 'charged_back',
        commissionCents: 796,
      },
    ]);
    expect(REVERSAL_MONTHS).toBe(6);
  });

  it('totais por afiliado, incluindo quem participou sem vender e sem quem entrou depois', () => {
    expect(report().totals).toEqual([
      { affiliate: 'ANA3D', customers: 0, releasedCents: 0, waitingCents: 0, reversalCents: 796 },
      { affiliate: 'JOAO', customers: 3, releasedCents: 7956, waitingCents: 796, reversalCents: 0 },
    ]);
  });

  it('sem pagador identificado, a assinatura conta como cliente novo', () => {
    const result = computeCommissions({
      month: '2026-12',
      now: NOW,
      config: CONFIG,
      bindings: BINDINGS,
      subscriptions: [{ ...sub('x', 'pm1', '', '2026-12-02T10:00:00-03:00'), createdAt: '' }],
      firstPayments: new Map([['x', pay('900', '2026-12-02T10:05:00-03:00')]]),
    });
    expect(result.lines.map((l) => l.subscriptionId)).toEqual(['x']);
  });

  it('recusa mês inválido', () => {
    expect(() => computeCommissions({ month: '12/2026', now: NOW, config: CONFIG, bindings: [], subscriptions: [], firstPayments: new Map() })).toThrow(
      'Mês inválido',
    );
  });
});

describe('relatório', () => {
  it('Markdown com totais, detalhes, estornos e motivos, sem dados pessoais', () => {
    const md = renderMarkdown(report());
    expect(md).toContain('# Comissões de afiliados: dezembro de 2026');
    expect(md).toContain('40% do primeiro pagamento');
    expect(md).toContain('| JOAO | 3 | R$ 79,56 | R$ 7,96 | R$ 0,00 |');
    expect(md).toContain('| **Total** | 3 | R$ 79,56 | R$ 7,96 | R$ 7,96 |');
    expect(md).toContain('Pro anual');
    // Liberada às 23h de 07/01 em Brasília.
    expect(md).toContain('07/01/2027 (aguardando)');
    expect(md).toContain('## Estornos para conferir');
    expect(md).toContain('contestado (chargeback)');
    expect(md).toContain('cliente já tinha assinado antes');
    expect(md).not.toContain('@');
  });

  it('mês sem afiliados', () => {
    const empty = computeCommissions({
      month: '2026-12',
      now: NOW,
      config: { ...CONFIG, affiliates: [] },
      bindings: [],
      subscriptions: [],
      firstPayments: new Map(),
    });
    const md = renderMarkdown(empty);
    expect(md).toContain('Nenhum afiliado participou neste mês.');
    expect(md).not.toContain('## Comissões do mês');
    expect(renderCsv(empty).trim().split('\n')).toHaveLength(1);
  });

  it('CSV com ";" e uma linha por comissão, estorno e caso sem comissão', () => {
    const rows = renderCsv(report()).trim().split('\n');
    expect(rows[0]).toBe(
      'tipo;afiliado;mes;plano;ciclo;assinatura;pagamento;situacao;valor_centavos;comissao_centavos;pago_em;liberada_em',
    );
    expect(rows).toHaveLength(1 + 3 + 1 + 3);
    expect(rows[1]).toMatch(/^a-pagar;JOAO;2026-12;pro;monthly;s1;101;approved;1990;796;/);
    expect(rows[3]).toMatch(/^aguardando;JOAO;/);
    expect(rows[4]).toBe('estorno;ANA3D;2026-11;;;s7;107;charged_back;;796;;');
    expect(rows[5]).toBe('sem-comissao:fora-do-periodo;ANA3D;2026-12;;;s5;105;approved;;0;;');
  });
});

describe('coleta no provedor', () => {
  it('só busca pagamentos das assinaturas de afiliado criadas na janela do relatório', async () => {
    const asked: string[] = [];
    const provider: AffiliateProvider = {
      copyPlan: () => Promise.reject(new Error('não usado')),
      listSubscriptions: (planId) => Promise.resolve(SUBSCRIPTIONS.filter((s) => s.planId === planId)),
      firstPayment: (id) => {
        asked.push(id);
        return Promise.resolve(PAYMENTS.get(id) ?? null);
      },
    };
    const result = await collectCommissions({ provider, bindings: BINDINGS, config: CONFIG, month: '2026-12', now: NOW });

    expect(result.lines).toHaveLength(3);
    // s0 e s11 são de planos padrão; s10 foi criada antes da janela (o mês e os 7 anteriores).
    expect(asked.sort()).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9']);
    await expect(collectCommissions({ provider, bindings: BINDINGS, config: CONFIG, month: '2026', now: NOW })).rejects.toThrow(
      'Mês inválido',
    );
  });
});
