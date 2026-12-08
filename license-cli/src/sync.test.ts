import { createPrivateKey } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { MercadoPagoProvider } from './mercadopago.js';
import { ProviderError, type ActiveSubscription, type PaymentProvider } from './provider.js';
import { MemoryLicenseStore } from './store.js';
import { expiryFor, runSync, SyncError, type PlanBinding, type SyncDeps } from './sync.js';
import { FakeMercadoPago, TEST_ACCESS_TOKEN } from './testing/fake-mercadopago.js';
import {
  AFFILIATES_VERSION,
  LICENSE_VERSION,
  generateLicenseKeyPair,
  licenseFileHash,
  signLicense,
  verifyAffiliates,
  verifyLicense,
  type LicensePayload,
  type LicensePlan,
} from './vendor/license-format.js';

// Chaves geradas em memória a cada execução: nenhuma chave real entra nos testes.
const keys = generateLicenseKeyPair();
const otherKeys = generateLicenseKeyPair();
const SALT = 'sal-de-teste';
const NOW = new Date('2026-12-07T12:00:00.000Z');

const PRO_MONTHLY = 'plano-pro-mensal';
const PRO_YEARLY = 'plano-pro-anual';
const FARM_MONTHLY = 'plano-farm-mensal';

const BINDINGS: PlanBinding[] = [
  { planId: PRO_MONTHLY, plan: 'pro', cycle: 'monthly' },
  { planId: PRO_YEARLY, plan: 'pro', cycle: 'yearly' },
  { planId: FARM_MONTHLY, plan: 'farm', cycle: 'monthly' },
];

let mp: FakeMercadoPago;
let store: MemoryLicenseStore;
let ids: number;

beforeEach(() => {
  mp = new FakeMercadoPago();
  store = new MemoryLicenseStore();
  ids = 0;
});

function deps(overrides: Partial<SyncDeps> = {}): SyncDeps {
  return {
    provider: new MercadoPagoProvider({
      accessToken: TEST_ACCESS_TOKEN,
      fetch: mp.fetch,
      sleep: () => Promise.resolve(),
    }),
    store,
    privateKey: keys.privateKey,
    publicSalt: SALT,
    bindings: BINDINGS,
    now: () => NOW,
    extraDays: 3,
    newLicenseId: () => `licenca-${++ids}`,
    ...overrides,
  };
}

function published(email: string): LicensePayload | null {
  const file = store.files.get(licenseFileHash(email, SALT));
  if (!file) return null;
  const result = verifyLicense(file.token, keys.publicKey);
  return result.ok ? result.payload : null;
}

function manualLicense(email: string, plan: LicensePlan, expiresAt: string, extra: Partial<LicensePayload> = {}): void {
  const token = signLicense(
    {
      v: LICENSE_VERSION,
      licenseId: `manual-${email}`,
      emailHash: licenseFileHash(email, SALT),
      plan,
      issuedAt: '2026-11-01T00:00:00.000Z',
      expiresAt,
      source: 'cortesia',
      ...extra,
    },
    keys.privateKey,
  );
  store.files.set(licenseFileHash(email, SALT), { v: LICENSE_VERSION, token });
}

function fakeProvider(subscriptions: ActiveSubscription[], incomplete = 0): PaymentProvider {
  return {
    name: 'mercadopago',
    listActiveSubscriptions: (planId) =>
      Promise.resolve({ subscriptions: subscriptions.filter((s) => s.planId === planId), incomplete }),
  };
}

describe('expiryFor', () => {
  it('soma os dias de folga à data da próxima cobrança', () => {
    expect(expiryFor('2027-01-02T11:59:52.581-04:00', 3)).toBe('2027-01-05T15:59:52.581Z');
    expect(expiryFor('2027-01-31T00:00:00.000Z', 0)).toBe('2027-01-31T00:00:00.000Z');
  });

  it('recusa data inválida', () => {
    expect(() => expiryFor('amanhã', 3)).toThrow(SyncError);
  });
});

describe('sync com respostas simuladas do Mercado Pago', () => {
  it('emite a licença de uma assinatura nova', async () => {
    mp.subscriptions = [
      {
        id: 'sub-1',
        planId: PRO_MONTHLY,
        status: 'authorized',
        nextPaymentDate: '2027-01-02T11:59:52.581-04:00',
        detailEmail: 'Cliente@Example.com',
      },
    ];

    const report = await runSync(deps());

    expect(report).toEqual({
      plansChecked: 3,
      activeSubscriptions: 1,
      issued: 1,
      renewed: 0,
      unchanged: 0,
      incomplete: 0,
      blockedByRevocation: 0,
      affiliatesListed: null,
      affiliatesUpdated: false,
    });
    expect(store.writes).toEqual([licenseFileHash('cliente@example.com', SALT)]);
    expect(published('cliente@example.com')).toEqual({
      v: LICENSE_VERSION,
      licenseId: 'licenca-1',
      emailHash: licenseFileHash('cliente@example.com', SALT),
      plan: 'pro',
      issuedAt: NOW.toISOString(),
      expiresAt: '2027-01-05T15:59:52.581Z',
      source: 'mercadopago',
    });
  });

  it('o arquivo publicado não contém o e-mail do pagador, nem dentro do token', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'cliente@example.com' }];

    await runSync(deps());

    const file = store.files.get(licenseFileHash('cliente@example.com', SALT))!;
    const body = Buffer.from(file.token.split('.')[0]!, 'base64url').toString('utf8');
    for (const text of [JSON.stringify(file), body]) {
      expect(text).not.toContain('@');
      expect(text).not.toContain('cliente');
    }
  });

  it('é idempotente: a segunda execução não grava nada', async () => {
    mp.subscriptions = [
      { id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' },
      { id: 'sub-2', planId: FARM_MONTHLY, status: 'authorized', detailEmail: 'b@example.com' },
    ];
    await runSync(deps());
    const before = new Map(store.files);
    store.writes.length = 0;

    const report = await runSync(deps({ now: () => new Date('2026-12-07T14:00:00.000Z') }));

    expect(report.unchanged).toBe(2);
    expect(report.issued + report.renewed).toBe(0);
    expect(store.writes).toEqual([]);
    expect(new Map(store.files)).toEqual(before);
  });

  it('renova quando a data da próxima cobrança avança', async () => {
    mp.subscriptions = [
      {
        id: 'sub-1',
        planId: PRO_MONTHLY,
        status: 'authorized',
        nextPaymentDate: '2027-01-02T12:00:00.000Z',
        detailEmail: 'a@example.com',
      },
    ];
    await runSync(deps());
    mp.subscriptions[0]!.nextPaymentDate = '2027-02-02T12:00:00.000Z';

    const report = await runSync(deps());

    expect(report.renewed).toBe(1);
    expect(report.issued).toBe(0);
    expect(published('a@example.com')).toMatchObject({
      licenseId: 'licenca-2',
      expiresAt: '2027-02-05T12:00:00.000Z',
    });
  });

  it('troca de plano reemite a licença com o plano novo', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];
    await runSync(deps());
    mp.subscriptions = [{ id: 'sub-2', planId: FARM_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];

    const report = await runSync(deps());

    expect(report.renewed).toBe(1);
    expect(published('a@example.com')?.plan).toBe('farm');
  });

  it('assinatura cancelada ou pausada deixa de ser renovada e o arquivo fica como está', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];
    await runSync(deps());
    const before = published('a@example.com');
    store.writes.length = 0;

    for (const status of ['cancelled', 'paused', 'pending']) {
      mp.subscriptions[0]!.status = status;
      mp.subscriptions[0]!.nextPaymentDate = '2028-01-01T00:00:00.000Z';
      const report = await runSync(deps());
      expect(report.activeSubscriptions).toBe(0);
      expect(store.writes).toEqual([]);
    }
    expect(published('a@example.com')).toEqual(before);
  });

  it('falha segura: erro da API em qualquer plano não altera nenhum arquivo', async () => {
    mp.subscriptions = [
      { id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' },
      { id: 'sub-2', planId: FARM_MONTHLY, status: 'authorized', detailEmail: 'b@example.com' },
    ];
    // O primeiro plano responde; a partir da terceira consulta à busca (plano Farm) a API cai.
    mp.failure = (path, attempt) => (path === '/preapproval/search' && attempt >= 2 ? { status: 500 } : null);

    await expect(runSync(deps())).rejects.toBeInstanceOf(ProviderError);

    expect(store.writes).toEqual([]);
    expect(store.files.size).toBe(0);
  });

  it('falha segura: erro ao buscar o e-mail de uma assinatura também aborta tudo', async () => {
    mp.subscriptions = [
      { id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', searchEmail: 'a@example.com' },
      { id: 'sub-2', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'b@example.com' },
    ];
    mp.failure = (path) => (path === '/preapproval/sub-2' ? 'network' : null);

    await expect(runSync(deps())).rejects.toBeInstanceOf(ProviderError);
    expect(store.writes).toEqual([]);
  });

  it('token de acesso recusado (HTTP 401) falha sem gravar e sem nova tentativa', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];
    const provider = new MercadoPagoProvider({ accessToken: 'token-errado', fetch: mp.fetch });

    await expect(runSync(deps({ provider }))).rejects.toThrow('HTTP 401');
    expect(mp.calls).toHaveLength(1);
    expect(store.writes).toEqual([]);
  });

  it('não reemite licença revogada pelo dono', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];
    await runSync(deps());
    store.addRevoked('licenca-1');
    mp.subscriptions[0]!.nextPaymentDate = '2027-06-01T00:00:00.000Z';
    store.writes.length = 0;

    const report = await runSync(deps());

    expect(report.blockedByRevocation).toBe(1);
    expect(report.renewed).toBe(0);
    expect(store.writes).toEqual([]);
    expect(published('a@example.com')?.licenseId).toBe('licenca-1');
  });

  it('pagador com duas assinaturas recebe uma licença só: o plano maior vence', async () => {
    mp.subscriptions = [
      {
        id: 'sub-1',
        planId: PRO_YEARLY,
        status: 'authorized',
        nextPaymentDate: '2027-11-01T00:00:00.000Z',
        detailEmail: 'a@example.com',
      },
      {
        id: 'sub-2',
        planId: FARM_MONTHLY,
        status: 'authorized',
        nextPaymentDate: '2027-01-01T00:00:00.000Z',
        detailEmail: 'A@example.com',
      },
    ];

    const report = await runSync(deps());

    expect(report.activeSubscriptions).toBe(2);
    expect(report.issued).toBe(1);
    expect(store.writes).toHaveLength(1);
    expect(published('a@example.com')).toMatchObject({ plan: 'farm', expiresAt: '2027-01-04T00:00:00.000Z' });
  });

  it('no mesmo plano vale a assinatura com a validade mais longa, em qualquer ordem', async () => {
    const early = { id: 's1', planId: PRO_MONTHLY, payerEmail: 'a@example.com', nextPaymentAt: '2027-01-01T00:00:00.000Z' };
    const late = { id: 's2', planId: PRO_YEARLY, payerEmail: 'a@example.com', nextPaymentAt: '2027-09-01T00:00:00.000Z' };

    await runSync(deps({ provider: fakeProvider([early, late]) }));
    expect(published('a@example.com')?.expiresAt).toBe('2027-09-04T00:00:00.000Z');

    store = new MemoryLicenseStore();
    await runSync(deps({ provider: fakeProvider([late, early]) }));
    expect(published('a@example.com')?.expiresAt).toBe('2027-09-04T00:00:00.000Z');

    // Com o plano maior chegando primeiro, ele continua vencendo.
    store = new MemoryLicenseStore();
    const farm = { id: 's3', planId: FARM_MONTHLY, payerEmail: 'a@example.com', nextPaymentAt: '2027-01-01T00:00:00.000Z' };
    await runSync(deps({ provider: fakeProvider([farm, late]) }));
    expect(published('a@example.com')?.plan).toBe('farm');
  });

  it('mantém a cortesia emitida à mão quando ela cobre mais do que a assinatura', async () => {
    manualLicense('a@example.com', 'farm', '2028-01-01');
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];

    const report = await runSync(deps());

    expect(report.unchanged).toBe(1);
    expect(store.writes).toEqual([]);
    expect(published('a@example.com')?.source).toBe('cortesia');
  });

  it('substitui a cortesia quando a assinatura dá mais (plano maior ou validade maior)', async () => {
    manualLicense('a@example.com', 'pro', '2028-01-01T00:00:00.000Z');
    manualLicense('b@example.com', 'pro', '2026-12-20T00:00:00.000Z');
    mp.subscriptions = [
      { id: 'sub-1', planId: FARM_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' },
      { id: 'sub-2', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'b@example.com' },
    ];

    const report = await runSync(deps());

    expect(report.renewed).toBe(2);
    expect(published('a@example.com')).toMatchObject({ plan: 'farm', source: 'mercadopago' });
    expect(published('b@example.com')).toMatchObject({ plan: 'pro', source: 'mercadopago' });
  });

  it('licença antiga do próprio provedor com validade maior não segura a renovação', async () => {
    // Emitida pelo sync numa assinatura anual que depois virou mensal: vale a assinatura atual.
    manualLicense('a@example.com', 'pro', '2027-12-01T00:00:00.000Z', { source: 'mercadopago' });
    mp.subscriptions = [
      {
        id: 'sub-1',
        planId: PRO_MONTHLY,
        status: 'authorized',
        nextPaymentDate: '2027-01-01T00:00:00.000Z',
        detailEmail: 'a@example.com',
      },
    ];

    const report = await runSync(deps());

    expect(report.renewed).toBe(1);
    expect(published('a@example.com')?.expiresAt).toBe('2027-01-04T00:00:00.000Z');
  });

  it('trata como inexistente um arquivo ilegível ou assinado por outra chave', async () => {
    const hashA = licenseFileHash('a@example.com', SALT);
    const hashB = licenseFileHash('b@example.com', SALT);
    store.files.set(hashA, { v: LICENSE_VERSION, token: 'isto-nao-e-um-token' });
    store.files.set(hashB, {
      v: LICENSE_VERSION,
      token: signLicense(
        {
          v: LICENSE_VERSION,
          licenseId: 'de-outra-chave',
          emailHash: licenseFileHash('b@example.com', SALT),
          plan: 'farm',
          issuedAt: NOW.toISOString(),
          expiresAt: '2030-01-01T00:00:00.000Z',
          source: 'cortesia',
        },
        otherKeys.privateKey,
      ),
    });
    mp.subscriptions = [
      { id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' },
      { id: 'sub-2', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'b@example.com' },
    ];

    const report = await runSync(deps());

    expect(report.issued).toBe(2);
    expect(published('a@example.com')?.plan).toBe('pro');
    expect(published('b@example.com')?.plan).toBe('pro');
  });

  it('reemite quando o arquivo guarda a licença de outro e-mail', async () => {
    const token = signLicense(
      {
        v: LICENSE_VERSION,
        licenseId: 'trocada',
        emailHash: licenseFileHash('outro@example.com', SALT),
        plan: 'farm',
        issuedAt: NOW.toISOString(),
        expiresAt: '2030-01-01T00:00:00.000Z',
        source: 'cortesia',
      },
      keys.privateKey,
    );
    store.files.set(licenseFileHash('a@example.com', SALT), { v: LICENSE_VERSION, token });
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];

    const report = await runSync(deps());

    expect(report.renewed).toBe(1);
    expect(published('a@example.com')?.emailHash).toBe(licenseFileHash('a@example.com', SALT));
  });

  it('conta as assinaturas ativas sem e-mail ou sem data, sem emitir licença para elas', async () => {
    mp.subscriptions = [
      { id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized' },
      { id: 'sub-2', planId: PRO_MONTHLY, status: 'authorized', nextPaymentDate: null, detailEmail: 'b@example.com' },
      { id: 'sub-3', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'c@example.com' },
    ];

    const report = await runSync(deps());

    expect(report.incomplete).toBe(2);
    expect(report.issued).toBe(1);
    expect([...store.files.keys()]).toEqual([licenseFileHash('c@example.com', SALT)]);
  });

  it('grava em ordem estável (pelo nome do arquivo)', async () => {
    mp.subscriptions = ['d', 'a', 'c', 'b'].map((name, index) => ({
      id: `sub-${index}`,
      planId: PRO_MONTHLY,
      status: 'authorized',
      detailEmail: `${name}@example.com`,
    }));

    await runSync(deps());

    expect(store.writes).toEqual([...store.writes].sort());
    expect(store.writes).toHaveLength(4);
  });

  it('aceita a chave privada já carregada', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];
    const privateKey = createPrivateKey({ key: Buffer.from(keys.privateKey, 'base64'), format: 'der', type: 'pkcs8' });

    const report = await runSync(deps({ privateKey }));

    expect(report.issued).toBe(1);
    expect(published('a@example.com')).not.toBeNull();
  });

  it('sem planos configurados não consulta nada', async () => {
    const report = await runSync(deps({ bindings: [] }));
    expect(report.plansChecked).toBe(0);
    expect(mp.calls).toEqual([]);
  });
});

describe('validações e segredos', () => {
  it('recusa chave privada inválida sem repetir o valor na mensagem', async () => {
    const bad = 'chave-secreta-invalida-0123456789';
    const error = await runSync(deps({ privateKey: bad })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncError);
    expect((error as Error).message).not.toContain(bad);
    expect(mp.calls).toEqual([]);
  });

  it('recusa sal vazio e planos repetidos ou sem identificador', async () => {
    await expect(runSync(deps({ publicSalt: '  ' }))).rejects.toThrow('Sal público');
    await expect(
      runSync(deps({ bindings: [BINDINGS[0]!, { planId: PRO_MONTHLY, plan: 'farm', cycle: 'yearly' }] })),
    ).rejects.toThrow('duas vezes');
    await expect(runSync(deps({ bindings: [{ planId: ' ', plan: 'pro', cycle: 'monthly' }] }))).rejects.toThrow(
      'sem identificador',
    );
    expect(mp.calls).toEqual([]);
  });

  it('erro inesperado do provedor vira ProviderError sem a mensagem original', async () => {
    const provider: PaymentProvider = {
      name: 'mercadopago',
      listActiveSubscriptions: () => Promise.reject(new Error('falhou com token APP_USR-segredo e cliente@example.com')),
    };

    const error = await runSync(deps({ provider })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).not.toContain('APP_USR');
    expect((error as Error).message).not.toContain('@');
    expect(store.writes).toEqual([]);
  });

  it('data de cobrança inválida vinda do provedor aborta antes de gravar', async () => {
    const provider = fakeProvider([
      { id: 's1', planId: PRO_MONTHLY, payerEmail: 'a@example.com', nextPaymentAt: '2027-01-01T00:00:00.000Z' },
      { id: 's2', planId: PRO_MONTHLY, payerEmail: 'b@example.com', nextPaymentAt: 'sem data' },
    ]);
    await expect(runSync(deps({ provider }))).rejects.toBeInstanceOf(SyncError);
    expect(store.writes).toEqual([]);
  });

  it('as mensagens de erro da API não levam o token de acesso nem e-mails', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', searchEmail: 'a@example.com' }];
    mp.failure = () => 'network';

    const error = await runSync(deps()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    const message = (error as Error).message;
    expect(message).not.toContain(TEST_ACCESS_TOKEN);
    expect(message).not.toContain('@');
    expect(message).not.toContain('api.mercadopago.com');
  });

  it('o relatório só tem contagens', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];
    const report = await runSync(deps());
    const { affiliatesListed, affiliatesUpdated, ...counts } = report;
    for (const value of Object.values(counts)) expect(typeof value).toBe('number');
    expect(affiliatesListed).toBeNull();
    expect(affiliatesUpdated).toBe(false);
    expect(JSON.stringify(report)).not.toContain('@');
  });
});

describe('lista de afiliados', () => {
  const link = (id: string) => ({
    url: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=${id}`,
    mpPlanId: id,
  });
  const affiliates = {
    v: AFFILIATES_VERSION,
    affiliates: [{ code: 'JOAO', links: { pro: { monthly: link('pm1') } } }],
  };

  it('assina e publica a lista junto com as licenças, só quando muda', async () => {
    const first = await runSync(deps({ affiliates }));
    expect(first).toMatchObject({ affiliatesListed: 1, affiliatesUpdated: true });
    const file = store.readAffiliates()!;
    const verified = verifyAffiliates(file.token, keys.publicKey);
    expect(verified.ok && verified.payload.affiliates[0]!.code).toBe('JOAO');

    store.writes.length = 0;
    const second = await runSync(deps({ affiliates }));
    expect(second).toMatchObject({ affiliatesListed: 1, affiliatesUpdated: false });
    expect(store.writes).toEqual([]);

    const third = await runSync(deps({ affiliates: { v: AFFILIATES_VERSION, affiliates: [] } }));
    expect(third).toMatchObject({ affiliatesListed: 0, affiliatesUpdated: true });
  });

  it('lista inválida aborta antes de gravar qualquer arquivo', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: PRO_MONTHLY, status: 'authorized', detailEmail: 'a@example.com' }];
    const broken = {
      v: AFFILIATES_VERSION,
      affiliates: [{ code: 'JOAO', links: { pro: { monthly: { url: 'https://golpe.example/', mpPlanId: 'x' } } } }],
    };
    await expect(runSync(deps({ affiliates: broken }))).rejects.toThrow(SyncError);
    expect(store.writes).toEqual([]);
  });

  it('os planos de afiliado liberam a licença do plano certo', async () => {
    mp.subscriptions = [{ id: 'sub-1', planId: 'pm1', status: 'authorized', detailEmail: 'indicado@example.com' }];
    await runSync(deps({ bindings: [...BINDINGS, { planId: 'pm1', plan: 'farm', cycle: 'monthly', affiliate: 'JOAO' }] }));
    expect(published('indicado@example.com')?.plan).toBe('farm');
  });
});
