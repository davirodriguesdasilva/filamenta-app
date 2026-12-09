import { beforeEach, describe, expect, it } from 'vitest';
import { MercadoPagoProvider } from './mercadopago.js';
import { ProviderError, type PlanPayments } from './provider.js';
import { FakeMercadoPago, TEST_ACCESS_TOKEN, type FakeSubscription } from './testing/fake-mercadopago.js';

const PLAN = 'plano-pro-mensal';
const OTHER_PLAN = 'plano-farm-mensal';
/** payment_methods_allowed dos termos de uso: cartão de crédito e saldo, sem meios avulsos. */
const TERMS_PAYMENTS = { payment_types: [{ id: 'account_money' }, { id: 'credit_card' }], payment_methods: [] };

let mp: FakeMercadoPago;
let slept: number[];

beforeEach(() => {
  mp = new FakeMercadoPago();
  slept = [];
});

function provider(overrides: { retries?: number; accessToken?: string } = {}): MercadoPagoProvider {
  return new MercadoPagoProvider({
    accessToken: TEST_ACCESS_TOKEN,
    fetch: mp.fetch,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    ...overrides,
  });
}

function many(count: number, extra: Partial<FakeSubscription> = {}): FakeSubscription[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `sub-${String(index).padStart(3, '0')}`,
    planId: PLAN,
    status: 'authorized',
    searchEmail: `cliente${index}@example.com`,
    ...extra,
  }));
}

describe('busca de assinaturas', () => {
  it('envia o token no cabeçalho e o plano na consulta, sem filtro de status', async () => {
    mp.subscriptions = many(1);

    await provider().listActiveSubscriptions(PLAN);

    expect(mp.authHeaders).toEqual([`Bearer ${TEST_ACCESS_TOKEN}`]);
    expect(mp.calls).toEqual([`/preapproval/search?preapproval_plan_id=${PLAN}&offset=0&limit=50`]);
  });

  it('percorre todas as páginas', async () => {
    mp.subscriptions = many(120);

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions).toHaveLength(120);
    expect(new Set(listing.subscriptions.map((s) => s.id)).size).toBe(120);
    expect(mp.calls.map((c) => new URL(`http://x${c}`).searchParams.get('offset'))).toEqual(['0', '50', '100']);
  });

  it('avança pelo tamanho real da página quando a API devolve menos que o pedido', async () => {
    mp.subscriptions = many(25);
    mp.maxPageSize = 10;

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions).toHaveLength(25);
    expect(mp.calls.map((c) => new URL(`http://x${c}`).searchParams.get('offset'))).toEqual(['0', '10', '20']);
  });

  it('sem o bloco paging, para na primeira página vazia', async () => {
    mp.subscriptions = many(60);
    mp.omitPaging = true;

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions).toHaveLength(60);
    expect(mp.calls).toHaveLength(3);
  });

  it('não entra em laço nem duplica se a API ignorar o offset', async () => {
    mp.subscriptions = many(80);
    mp.ignoreOffset = true;
    mp.omitPaging = true;

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions).toHaveLength(50);
    expect(mp.calls).toHaveLength(2);
  });

  it('considera ativa só a assinatura com status authorized', async () => {
    mp.subscriptions = [
      { id: 'a', planId: PLAN, status: 'authorized', searchEmail: 'a@example.com' },
      { id: 'b', planId: PLAN, status: 'paused', searchEmail: 'b@example.com' },
      { id: 'c', planId: PLAN, status: 'cancelled', searchEmail: 'c@example.com' },
      { id: 'd', planId: PLAN, status: 'pending', searchEmail: 'd@example.com' },
    ];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions.map((s) => s.id)).toEqual(['a']);
    expect(listing.incomplete).toBe(0);
  });

  it('confere o plano de cada item mesmo se a API ignorar o filtro', async () => {
    mp.ignorePlanFilter = true;
    mp.subscriptions = [
      { id: 'a', planId: PLAN, status: 'authorized', searchEmail: 'a@example.com' },
      { id: 'b', planId: OTHER_PLAN, status: 'authorized', searchEmail: 'b@example.com' },
    ];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions.map((s) => s.id)).toEqual(['a']);
  });

  it('normaliza a data da próxima cobrança para UTC', async () => {
    mp.subscriptions = [
      {
        id: 'a',
        planId: PLAN,
        status: 'authorized',
        searchEmail: 'a@example.com',
        nextPaymentDate: '2027-01-02T11:59:52.581-04:00',
      },
    ];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions).toEqual([
      { id: 'a', planId: PLAN, payerEmail: 'a@example.com', nextPaymentAt: '2027-01-02T15:59:52.581Z' },
    ]);
  });

  it('assinatura ativa sem data de cobrança válida fica como incompleta', async () => {
    mp.subscriptions = [
      { id: 'a', planId: PLAN, status: 'authorized', searchEmail: 'a@example.com', nextPaymentDate: null },
      { id: 'b', planId: PLAN, status: 'authorized', searchEmail: 'b@example.com', nextPaymentDate: 'em breve' },
    ];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing).toEqual({ subscriptions: [], incomplete: 2 });
  });

  it('ignora itens malformados da lista', async () => {
    mp.failure = () => ({
      body: {
        paging: { offset: 0, limit: 50, total: 4 },
        results: [null, 'texto', { status: 'authorized' }, { id: 7, status: 'authorized', preapproval_plan_id: PLAN }],
      },
    });

    const listing = await provider().listActiveSubscriptions(PLAN);

    // O item sem id é descartado; o de id numérico é lido, mas não tem data de cobrança.
    expect(listing).toEqual({ subscriptions: [], incomplete: 1 });
  });
});

describe('e-mail do pagador (em cascata)', () => {
  it('usa o e-mail do item da busca quando ele vem', async () => {
    mp.subscriptions = [{ id: 'a', planId: PLAN, status: 'authorized', searchEmail: ' Cliente@Example.COM ' }];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions[0]?.payerEmail).toBe('cliente@example.com');
    expect(mp.calls).toHaveLength(1);
  });

  it('busca no detalhe da assinatura quando a busca não traz o e-mail', async () => {
    mp.subscriptions = [{ id: 'a b', planId: PLAN, status: 'authorized', detailEmail: 'detalhe@example.com' }];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions[0]?.payerEmail).toBe('detalhe@example.com');
    expect(mp.calls[1]).toBe('/preapproval/a%20b');
  });

  it('por último, usa o pagador de um pagamento aprovado da assinatura', async () => {
    mp.subscriptions = [
      {
        id: 'a',
        planId: PLAN,
        status: 'authorized',
        payments: [
          { id: 111, status: 'rejected', email: 'recusado@example.com' },
          { id: 222, status: 'approved' },
          { id: 333, status: 'approved', email: 'pagador@example.com' },
        ],
      },
    ];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions[0]?.payerEmail).toBe('pagador@example.com');
    expect(mp.calls.slice(1)).toEqual([
      '/preapproval/a',
      '/authorized_payments/search?preapproval_id=a',
      '/v1/payments/222',
      '/v1/payments/333',
    ]);
  });

  it('sem e-mail em lugar nenhum, a assinatura fica como incompleta', async () => {
    mp.subscriptions = [
      { id: 'a', planId: PLAN, status: 'authorized' },
      { id: 'b', planId: PLAN, status: 'authorized', detailEmail: 'não é e-mail' },
      { id: 'c', planId: PLAN, status: 'authorized', payments: [{ id: 5, status: 'pending', email: 'x@example.com' }] },
    ];

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing).toEqual({ subscriptions: [], incomplete: 3 });
  });

  it('ignora faturas malformadas', async () => {
    mp.subscriptions = [{ id: 'a', planId: PLAN, status: 'authorized' }];
    mp.failure = (path) =>
      path === '/authorized_payments/search'
        ? {
            body: {
              results: [null, { payment: null }, { payment: { id: 'abc', status: 'approved' } }, { payment: { status: 'approved' } }],
            },
          }
        : null;

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.incomplete).toBe(1);
    expect(mp.calls.some((c) => c.startsWith('/v1/payments'))).toBe(false);
  });

  it('resposta de faturas sem a lista results conta como sem e-mail', async () => {
    mp.subscriptions = [{ id: 'a', planId: PLAN, status: 'authorized' }];
    mp.failure = (path) => (path === '/authorized_payments/search' ? { body: { paging: {} } } : null);

    expect((await provider().listActiveSubscriptions(PLAN)).incomplete).toBe(1);
  });
});

describe('erros e novas tentativas', () => {
  it('tenta de novo em erro temporário (500, 429 ou rede) e segue', async () => {
    mp.subscriptions = many(1);
    const failures = [{ status: 500 }, { status: 429 }] as const;
    mp.failure = (_path, attempt) => failures[attempt] ?? null;

    const listing = await provider().listActiveSubscriptions(PLAN);

    expect(listing.subscriptions).toHaveLength(1);
    expect(mp.calls).toHaveLength(3);
    expect(slept).toEqual([500, 1000]);
  });

  it('recupera de uma falha de rede passageira', async () => {
    mp.subscriptions = many(1);
    mp.failure = (_path, attempt) => (attempt === 0 ? 'network' : null);

    expect((await provider().listActiveSubscriptions(PLAN)).subscriptions).toHaveLength(1);
    expect(slept).toEqual([500]);
  });

  it('desiste depois das tentativas e informa só o caminho e o status', async () => {
    mp.failure = () => ({ status: 503 });

    const error = await provider({ retries: 1 })
      .listActiveSubscriptions(PLAN)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).toBe('Mercado Pago: HTTP 503 em /preapproval/search.');
    expect(mp.calls).toHaveLength(2);
  });

  it('falha de rede persistente vira ProviderError sem a URL', async () => {
    mp.failure = () => 'network';

    const error = await provider({ retries: 0 })
      .listActiveSubscriptions(PLAN)
      .catch((e: unknown) => e);

    expect((error as Error).message).toBe('Mercado Pago: falha de rede em /preapproval/search.');
  });

  it('erro definitivo (400, 401, 404) não é repetido', async () => {
    for (const status of [400, 401, 404]) {
      mp = new FakeMercadoPago();
      mp.failure = () => ({ status });
      await expect(provider().listActiveSubscriptions(PLAN)).rejects.toThrow(`HTTP ${status}`);
      expect(mp.calls).toHaveLength(1);
    }
  });

  it('recusa resposta que não é objeto ou que vem sem a lista results', async () => {
    mp.failure = () => ({ body: ['lista', 'solta'] });
    await expect(provider().listActiveSubscriptions(PLAN)).rejects.toThrow('resposta inesperada');

    mp = new FakeMercadoPago();
    mp.failure = () => ({ body: { paging: { total: 0 } } });
    await expect(provider().listActiveSubscriptions(PLAN)).rejects.toThrow('"results"');
  });

  it('exige o token de acesso', () => {
    expect(() => new MercadoPagoProvider({ accessToken: '  ' })).toThrow(ProviderError);
  });

  it('usa o fetch global e a espera real quando nada é injetado', async () => {
    const original = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = ((url: string) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error('rede'));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ paging: { offset: 0, limit: 50, total: 0 }, results: [], url }),
      });
    }) as unknown as typeof fetch;
    try {
      const real = new MercadoPagoProvider({ accessToken: TEST_ACCESS_TOKEN, timeoutMs: 5_000, retries: 1 });
      // Encurta a espera real entre tentativas para o teste não demorar.
      const timers = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: () => void) => timers(fn, 0)) as unknown as typeof setTimeout;
      try {
        expect(await real.listActiveSubscriptions(PLAN)).toEqual({ subscriptions: [], incomplete: 0 });
      } finally {
        globalThis.setTimeout = timers;
      }
      expect(attempts).toBe(2);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('afiliados: cópia de plano', () => {
  const TEMPLATE = {
    id: 'plano-modelo',
    reason: 'Filamenta Pro mensal',
    status: 'active',
    init_point: 'https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=plano-modelo',
    back_url: 'https://davirodriguesdasilva.github.io/filamenta-app/',
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      transaction_amount: 19.9,
      currency_id: 'BRL',
      billing_day: null,
      free_trial: { frequency: 7, frequency_type: 'days' },
    },
    // Modelo mudado no painel para aceitar boleto: a cópia não herda isso.
    payment_methods_allowed: { payment_types: [{ id: 'credit_card' }, { id: 'ticket' }], payment_methods: [] },
    collector_id: 100200300,
    date_created: '2026-12-01T10:00:00.000-04:00',
  };

  it('copia só os campos de configuração do modelo, com os meios de pagamento dos termos', async () => {
    mp.plans['plano-modelo'] = TEMPLATE;
    const copy = await provider().copyPlan('plano-modelo', 'afiliado:JOAO');

    expect(copy).toEqual({
      planId: '2c9380840000plano1',
      url: 'https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=2c9380840000plano1',
    });
    expect(mp.createdPlans[0]!.body).toEqual({
      reason: 'Filamenta Pro mensal',
      auto_recurring: {
        frequency: 1,
        frequency_type: 'months',
        transaction_amount: 19.9,
        currency_id: 'BRL',
        free_trial: { frequency: 7, frequency_type: 'days' },
      },
      back_url: 'https://davirodriguesdasilva.github.io/filamenta-app/',
      external_reference: 'afiliado:JOAO',
      payment_methods_allowed: TERMS_PAYMENTS,
    });
    expect(mp.authHeaders.every((h) => h === `Bearer ${TEST_ACCESS_TOKEN}`)).toBe(true);
  });

  it('recusa modelo incompleto, link estranho e falhas, sem tentar criar de novo', async () => {
    await expect(provider().copyPlan('nao-existe', 'afiliado:JOAO')).rejects.toThrow('HTTP 404');

    mp.plans['sem-recorrencia'] = { id: 'sem-recorrencia', reason: 'x', back_url: 'https://a.example' };
    await expect(provider().copyPlan('sem-recorrencia', 'afiliado:JOAO')).rejects.toThrow('dados esperados');
    expect(mp.createdPlans).toHaveLength(0);

    mp.plans['plano-modelo'] = TEMPLATE;
    mp.initPointFor = () => 'https://golpe.example.com/checkout';
    await expect(provider().copyPlan('plano-modelo', 'afiliado:JOAO')).rejects.toThrow(
      'plano criado (2c9380840000plano1) não trouxe um link',
    );

    mp.failure = (path) => (path === '/preapproval_plan' ? { status: 500 } : null);
    await expect(provider().copyPlan('plano-modelo', 'afiliado:JOAO')).rejects.toThrow(
      'HTTP 500 em /preapproval_plan',
    );
    mp.failure = (path) => (path === '/preapproval_plan' ? 'network' : null);
    await expect(provider().copyPlan('plano-modelo', 'afiliado:JOAO')).rejects.toThrow('falha de rede');
    mp.failure = (path) => (path === '/preapproval_plan' ? { body: [] } : null);
    await expect(provider().copyPlan('plano-modelo', 'afiliado:JOAO')).rejects.toThrow('resposta inesperada');
    // POST nunca é repetido: um plano em dobro seria pior do que a falha.
    expect(mp.calls.filter((c) => c === '/preapproval_plan')).toHaveLength(4);
    expect(slept).toEqual([]);
  });
});

describe('afiliados: assinaturas e primeiro pagamento', () => {
  it('lista assinaturas de qualquer situação, sem e-mail', async () => {
    mp.subscriptions = [
      { id: 'a', planId: PLAN, status: 'authorized', createdAt: '2026-12-02T10:00:00.000-04:00', searchEmail: 'x@example.com' },
      { id: 'b', planId: PLAN, status: 'cancelled', payerId: null },
      { id: 'c', planId: OTHER_PLAN, status: 'authorized' },
    ];
    mp.ignorePlanFilter = true;
    const records = await provider().listSubscriptions(PLAN);

    expect(records).toEqual([
      { id: 'a', planId: PLAN, status: 'authorized', payerId: '123123123', createdAt: '2026-12-02T14:00:00.000Z' },
      { id: 'b', planId: PLAN, status: 'cancelled', payerId: '', createdAt: '2026-01-02T15:59:52.581Z' },
    ]);
    expect(JSON.stringify(records)).not.toContain('@');
  });

  it('o primeiro pagamento é o mais antigo que foi aprovado, mesmo se estornado depois', async () => {
    mp.subscriptions = [
      {
        id: 'a',
        planId: PLAN,
        status: 'authorized',
        payments: [
          { id: 30, status: 'approved', invoiceDate: '2027-01-02T10:00:00.000-04:00', approvedAt: '2027-01-02T10:05:00.000-04:00' },
          { id: 10, status: 'rejected', invoiceDate: '2026-12-01T10:00:00.000-04:00' },
          {
            id: 20,
            status: 'refunded',
            invoiceDate: '2026-12-02T10:00:00.000-04:00',
            approvedAt: '2026-12-02T10:01:00.000-04:00',
            amount: 179,
          },
        ],
      },
    ];
    expect(await provider().firstPayment('a')).toEqual({
      id: '20',
      status: 'refunded',
      amountCents: 17900,
      approvedAt: '2026-12-02T14:01:00.000Z',
    });
    // A fatura recusada nem é consultada.
    expect(mp.calls).not.toContain('/v1/payments/10');
  });

  it('pula pagamentos sem data de aprovação; sem nenhum, devolve null', async () => {
    mp.subscriptions = [
      {
        id: 'a',
        planId: PLAN,
        status: 'authorized',
        payments: [
          { id: 1, status: 'approved', approvedAt: null },
          { id: 2, status: 'approved', approvedAt: '2026-12-03T09:00:00.000-03:00', amount: 39.9 },
        ],
      },
      { id: 'b', planId: PLAN, status: 'authorized', payments: [{ id: 3, status: 'pending' }] },
    ];
    expect(await provider().firstPayment('a')).toMatchObject({ id: '2', amountCents: 3990 });
    expect(await provider().firstPayment('b')).toBeNull();
    expect(await provider().firstPayment('nao-existe')).toBeNull();
  });

  it('valor inválido no pagamento é erro, não comissão zerada', async () => {
    mp.subscriptions = [{ id: 'a', planId: PLAN, status: 'authorized', payments: [{ id: 1, status: 'approved', amount: -1 }] }];
    await expect(provider().firstPayment('a')).rejects.toThrow('valor inválido no pagamento 1');
  });

  it('percorre todas as páginas de faturas', async () => {
    mp.maxPageSize = 2;
    mp.subscriptions = [
      {
        id: 'a',
        planId: PLAN,
        status: 'authorized',
        payments: [
          { id: 1, status: 'rejected' },
          { id: 2, status: 'rejected' },
          { id: 3, status: 'approved', approvedAt: '2026-12-10T10:00:00.000-03:00' },
        ],
      },
    ];
    expect(await provider().firstPayment('a')).toMatchObject({ id: '3' });
    expect(mp.calls.filter((c) => c.startsWith('/authorized_payments/search'))).toHaveLength(2);
  });
});

describe('planos padrão', () => {
  const link = (id: string) => `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=${id}`;
  const recurring = (frequency: number, type: string, amount: number, currency = 'BRL') => ({
    frequency,
    frequency_type: type,
    transaction_amount: amount,
    currency_id: currency,
  });
  const NEW_PLAN = {
    reason: 'Filamenta Pro anual',
    months: 12,
    amountCents: 17900,
    backUrl: 'https://davirodriguesdasilva.github.io/filamenta-app/obrigado.html',
    reference: 'filamenta:pro:yearly:17900',
  };

  it('lista os planos de todas as páginas, sem filtrar a situação na busca', async () => {
    mp.maxPageSize = 2;
    mp.plans = {
      p1: {
        id: 'p1',
        status: 'active',
        external_reference: 'filamenta:pro:monthly:1990',
        init_point: link('p1'),
        auto_recurring: recurring(1, 'months', 19.9),
      },
      p2: {
        id: 'p2',
        status: 'canceled',
        init_point: 'https://golpe.example.com/checkout?preapproval_plan_id=p2',
        auto_recurring: recurring(7, 'days', 10),
      },
      p3: { id: 'p3', status: 'active', external_reference: 'x', auto_recurring: recurring(12, 'months', 179, 'USD') },
    };

    expect(await provider().listPlans()).toEqual([
      { planId: 'p1', url: link('p1'), reference: 'filamenta:pro:monthly:1990', status: 'active', months: 1, amountCents: 1990 },
      { planId: 'p2', url: '', reference: '', status: 'canceled', months: null, amountCents: 1000 },
      { planId: 'p3', url: '', reference: 'x', status: 'active', months: 12, amountCents: null },
    ]);
    const searches = mp.calls.filter((c) => c.startsWith('/preapproval_plan/search'));
    expect(searches.length).toBeGreaterThanOrEqual(2);
    expect(searches.every((c) => !c.includes('status'))).toBe(true);
  });

  it('cria o plano em reais, só com cartão de crédito e saldo, sem período grátis nem dia fixo', async () => {
    const plan = await provider().createPlan(NEW_PLAN);

    expect(plan).toEqual({ planId: '2c9380840000plano1', url: link('2c9380840000plano1') });
    expect(mp.createdPlans[0]!.body).toEqual({
      reason: 'Filamenta Pro anual',
      auto_recurring: recurring(12, 'months', 179),
      payment_methods_allowed: TERMS_PAYMENTS,
      back_url: 'https://davirodriguesdasilva.github.io/filamenta-app/obrigado.html',
      external_reference: 'filamenta:pro:yearly:17900',
    });
    await provider().createPlan({ ...NEW_PLAN, months: 1, amountCents: 1990 });
    expect(mp.createdPlans[1]!.body['auto_recurring']).toEqual(recurring(1, 'months', 19.9));
    // Os planos criados aparecem na busca, com a referência externa.
    expect((await provider().listPlans()).map((p) => p.reference)).toEqual([
      'filamenta:pro:yearly:17900',
      'filamenta:pro:yearly:17900',
    ]);
  });

  it('recusa plano inválido sem chamar a API, e link estranho ou falha sem repetir o POST', async () => {
    await expect(provider().createPlan({ ...NEW_PLAN, months: 0 })).rejects.toThrow('Plano inválido');
    await expect(provider().createPlan({ ...NEW_PLAN, amountCents: 19.9 })).rejects.toThrow('Plano inválido');
    expect(mp.calls).toEqual([]);

    mp.initPointFor = () => 'https://golpe.example.com/checkout';
    await expect(provider().createPlan(NEW_PLAN)).rejects.toThrow('não trouxe um link');
    mp.failure = (path) => (path === '/preapproval_plan' ? { status: 500 } : null);
    await expect(provider().createPlan(NEW_PLAN)).rejects.toThrow('HTTP 500 em /preapproval_plan');
    expect(mp.calls.filter((c) => c === '/preapproval_plan')).toHaveLength(2);
    expect(slept).toEqual([]);
  });
});

describe('meios de pagamento dos planos', () => {
  const plan = (allowed?: unknown, status = 'active') => ({
    id: 'p1',
    status,
    ...(allowed === undefined ? {} : { payment_methods_allowed: allowed }),
  });
  const ids = (...list: unknown[]) => list.map((id) => (typeof id === 'string' ? { id } : id));

  it('lê os meios do plano e só considera limitado quem aceita cartão de crédito e saldo', async () => {
    const cases: Array<[unknown, Partial<PlanPayments>]> = [
      [undefined, { paymentTypes: [], paymentMethods: [], restricted: false }],
      // Formato do exemplo da documentação para plano sem limite.
      [{ payment_types: [{}], payment_methods: [{}] }, { paymentTypes: [], paymentMethods: [], restricted: false }],
      [{ payment_types: ids('credit_card', 'account_money') }, { paymentTypes: ['account_money', 'credit_card'], restricted: true }],
      [{ payment_types: ids('credit_card') }, { paymentTypes: ['credit_card'], restricted: false }],
      [{ payment_types: ids('credit_card', 'account_money', 'ticket') }, { restricted: false }],
      [
        { payment_types: ids('credit_card', 'account_money'), payment_methods: ids('bolbradesco') },
        { paymentMethods: ['bolbradesco'], restricted: false },
      ],
      // Vazios, repetidos e itens estranhos não contam.
      [
        { payment_types: ids('credit_card', 'credit_card', '', {}, 'account_money', 7), payment_methods: 'pix' },
        { paymentTypes: ['account_money', 'credit_card'], paymentMethods: [], restricted: true },
      ],
    ];
    for (const [allowed, expected] of cases) {
      mp.plans['p1'] = plan(allowed);
      expect(await provider().planPayments('p1')).toMatchObject({ planId: 'p1', status: 'active', ...expected });
    }
    mp.plans['p1'] = plan(undefined, 'canceled');
    expect((await provider().planPayments('p1')).status).toBe('canceled');
    await expect(provider().planPayments('nao-existe')).rejects.toThrow('HTTP 404 em /preapproval_plan/nao-existe');
  });

  it('limita com PUT, com o nome e a página de volta de hoje, e confere numa consulta nova', async () => {
    mp.plans['p1'] = {
      ...plan({ payment_types: [{}], payment_methods: [{}] }),
      reason: 'Filamenta Pro mensal',
      back_url: 'https://davirodriguesdasilva.github.io/filamenta-app/obrigado.html',
      auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: 19.9, currency_id: 'BRL' },
    };
    const after = await provider().restrictPayments('p1');

    // A recorrência (preço e ciclo) nunca vai no PUT.
    expect(mp.updatedPlans).toEqual([
      {
        id: 'p1',
        body: {
          payment_methods_allowed: TERMS_PAYMENTS,
          reason: 'Filamenta Pro mensal',
          back_url: 'https://davirodriguesdasilva.github.io/filamenta-app/obrigado.html',
        },
      },
    ]);
    // Consulta, PUT e a consulta que confere.
    expect(mp.calls).toEqual(['/preapproval_plan/p1', '/preapproval_plan/p1', '/preapproval_plan/p1']);
    expect(after).toEqual({
      planId: 'p1',
      status: 'active',
      paymentTypes: ['account_money', 'credit_card'],
      paymentMethods: [],
      restricted: true,
    });

    // Plano sem nome nem página de volta: vai só o que existe. Resposta 200 sem mudar nada:
    // quem chama descobre pela consulta.
    mp.plans['p2'] = { ...plan(), id: 'p2' };
    mp.ignorePlanUpdates = true;
    expect((await provider().restrictPayments('p2')).restricted).toBe(false);
    expect(mp.updatedPlans[1]).toEqual({ id: 'p2', body: { payment_methods_allowed: TERMS_PAYMENTS } });
  });

  it('na recusa, mostra o motivo do Mercado Pago sem e-mail nem token e não repete o PUT', async () => {
    mp.plans['p1'] = plan();
    const refuse = (failure: { status: number; message: unknown }): void => {
      mp.failure = (path, _attempt, method) => (method === 'PUT' && path === '/preapproval_plan/p1' ? failure : null);
    };
    refuse({ status: 400, message: 'payment_types inválido\n(dono@example.com, APP_USR-123-abc)' });
    await expect(provider().restrictPayments('p1')).rejects.toThrow(
      'Mercado Pago: HTTP 400 em /preapproval_plan/p1. Motivo: payment_types inválido ([e-mail], [token])',
    );
    refuse({ status: 400, message: 'conta josé.ção@exemplo.com.br recusada' });
    await expect(provider().restrictPayments('p1')).rejects.toThrow('Motivo: conta [e-mail] recusada');

    // Erro temporário no PUT também não é repetido.
    refuse({ status: 503, message: '' });
    await expect(provider().restrictPayments('p1')).rejects.toThrow(/^Mercado Pago: HTTP 503 em \/preapproval_plan\/p1\.$/);
    // Três tentativas, cada uma com a consulta e o PUT recusado, sem a consulta que confere.
    expect(mp.calls.filter((c) => c === '/preapproval_plan/p1')).toHaveLength(6);
    expect(slept).toEqual([]);
    expect(mp.updatedPlans).toEqual([]);

    // Corpo de erro que nem é JSON: fica só o status.
    const broken = new MercadoPagoProvider({
      accessToken: TEST_ACCESS_TOKEN,
      fetch: (_url, init) =>
        Promise.resolve(
          init.method === 'PUT'
            ? { ok: false, status: 400, json: () => Promise.reject(new SyntaxError('x')) }
            : { ok: true, status: 200, json: () => Promise.resolve(plan()) },
        ),
    });
    await expect(broken.restrictPayments('p1')).rejects.toThrow(/^Mercado Pago: HTTP 400 em \/preapproval_plan\/p1\.$/);
  });
});
