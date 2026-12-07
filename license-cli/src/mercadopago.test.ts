import { beforeEach, describe, expect, it } from 'vitest';
import { MercadoPagoProvider } from './mercadopago.js';
import { ProviderError } from './provider.js';
import { FakeMercadoPago, TEST_ACCESS_TOKEN, type FakeSubscription } from './testing/fake-mercadopago.js';

const PLAN = 'plano-pro-mensal';
const OTHER_PLAN = 'plano-farm-mensal';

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
