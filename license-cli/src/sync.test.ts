import { createPrivateKey } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { MercadoPagoProvider } from './mercadopago.js';
import { ProviderError, type PaidSubscription, type PaymentProvider, type ProviderListing } from './provider.js';
import { MemoryLicenseStore } from './store.js';
import {
  REISSUE_AHEAD_DAYS,
  ROLLING_DAYS,
  addMonths,
  coverageOf,
  runSync,
  SyncError,
  tokenExpiry,
  type PlanBinding,
  type SyncDeps,
} from './sync.js';
import { FakeMercadoPago, TEST_ACCESS_TOKEN, type FakePayment, type FakeSubscription } from './testing/fake-mercadopago.js';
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
const DAY = 86_400_000;

const PRO_MONTHLY = 'plano-pro-mensal';
const PRO_YEARLY = 'plano-pro-anual';
const FARM_MONTHLY = 'plano-farm-mensal';

const BINDINGS: PlanBinding[] = [
  { planId: PRO_MONTHLY, plan: 'pro', cycle: 'monthly' },
  { planId: PRO_YEARLY, plan: 'pro', cycle: 'yearly' },
  { planId: FARM_MONTHLY, plan: 'farm', cycle: 'monthly' },
];

/**
 * Aprovação padrão dos pagamentos "approved" do Mercado Pago de mentira: 10/11/2026, 14h UTC.
 * Num plano mensal o período pago vai até 10/12 e o token, com 3 dias de folga, até 13/12.
 */
const APPROVED = '2026-11-10T14:00:00.000Z';
const PAID_UNTIL = '2026-12-10T14:00:00.000Z';
const EXPIRES = '2026-12-13T14:00:00.000Z';

let mp: FakeMercadoPago;
let store: MemoryLicenseStore;
let ids: number;
let paymentIds: number;

beforeEach(() => {
  mp = new FakeMercadoPago();
  store = new MemoryLicenseStore();
  ids = 0;
  paymentIds = 0;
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

const at = (iso: string): (() => Date) => () => new Date(iso);
const hashOf = (email: string): string => licenseFileHash(email, SALT);

/** Pagamento com ID único; aprovado em 10/11/2026 se nada mais for dito. */
function payment(extra: Partial<FakePayment> = {}): FakePayment {
  return { id: ++paymentIds, status: 'approved', ...extra };
}

/** Assinatura ativa de `email` no plano, com um pagamento aprovado. */
function sub(id: string, planId: string, email: string, extra: Partial<FakeSubscription> = {}): FakeSubscription {
  return { id, planId, status: 'authorized', searchEmail: email, payments: [payment()], ...extra };
}

function published(email: string): LicensePayload | null {
  const file = store.files.get(hashOf(email));
  if (!file) return null;
  const result = verifyLicense(file.token, keys.publicKey);
  return result.ok ? result.payload : null;
}

/** Grava direto no armazenamento uma licença assinada (cortesia, por padrão). */
function existingLicense(email: string, plan: LicensePlan, expiresAt: string, extra: Partial<LicensePayload> = {}): void {
  const token = signLicense(
    {
      v: LICENSE_VERSION,
      licenseId: `manual-${email}`,
      emailHash: hashOf(email),
      plan,
      issuedAt: '2026-11-01T00:00:00.000Z',
      expiresAt,
      source: 'cortesia',
      ...extra,
    },
    keys.privateKey,
  );
  store.files.set(hashOf(email), { v: LICENSE_VERSION, token });
}

function fakeProvider(subscriptions: PaidSubscription[], extra: Partial<ProviderListing> = {}): PaymentProvider {
  return {
    name: 'mercadopago',
    listPaidSubscriptions: (planId) => {
      const own = subscriptions.filter((s) => s.planId === planId);
      return Promise.resolve({ subscriptions: own, active: own.filter((s) => s.active).length, fromSummary: 0, ...extra });
    },
  };
}

const paidSub = (id: string, planId: string, payerEmail: string, approvedAt = APPROVED): PaidSubscription => ({
  id,
  planId,
  payerEmail,
  active: true,
  payments: [{ approvedAt, state: 'paid' }],
});

describe('datas e período pago', () => {
  it('soma meses de calendário, ajustando o dia que não existe', () => {
    const add = (iso: string, months: number): string => new Date(addMonths(Date.parse(iso), months)).toISOString();
    expect(add('2026-11-10T14:00:00.000Z', 1)).toBe('2026-12-10T14:00:00.000Z');
    expect(add('2026-12-10T14:00:00.000Z', 1)).toBe('2027-01-10T14:00:00.000Z');
    expect(add('2027-01-31T08:30:00.000Z', 1)).toBe('2027-02-28T08:30:00.000Z');
    expect(add('2028-01-31T08:30:00.000Z', 1)).toBe('2028-02-29T08:30:00.000Z');
    expect(add('2027-03-31T00:00:00.000Z', 1)).toBe('2027-04-30T00:00:00.000Z');
    expect(add('2026-11-10T14:00:00.000Z', 12)).toBe('2027-11-10T14:00:00.000Z');
    expect(add('2028-02-29T10:00:00.000Z', 12)).toBe('2029-02-28T10:00:00.000Z');
  });

  it('o token vai até o fim do período pago mais a folga, sem passar do limite', () => {
    const now = NOW.getTime();
    // Mensal: o período pago manda.
    expect(tokenExpiry(Date.parse(PAID_UNTIL), now, 3)).toBe(Date.parse(EXPIRES));
    // Anual: o limite de dias manda.
    expect(tokenExpiry(Date.parse('2027-11-10T14:00:00.000Z'), now, 3)).toBe(now + ROLLING_DAYS * DAY);
    expect(ROLLING_DAYS).toBeGreaterThan(REISSUE_AHEAD_DAYS);
  });

  it('só conta o pagamento cujo período ainda está correndo', () => {
    const now = NOW.getTime();
    expect(coverageOf([], 1, now)).toEqual({ paidUntil: null, reversed: false });
    expect(coverageOf([{ approvedAt: APPROVED, state: 'paid' }], 1, now)).toEqual({
      paidUntil: Date.parse(PAID_UNTIL),
      reversed: false,
    });
    // Pago em outubro, plano mensal: venceu em novembro.
    expect(coverageOf([{ approvedAt: '2026-10-01T10:00:00.000Z', state: 'paid' }], 1, now)).toEqual({
      paidUntil: null,
      reversed: false,
    });
    // O mesmo pagamento num plano anual continua valendo.
    expect(coverageOf([{ approvedAt: '2026-10-01T10:00:00.000Z', state: 'paid' }], 12, now).paidUntil).toBe(
      Date.parse('2027-10-01T10:00:00.000Z'),
    );
    // Estorno só é prova enquanto o período dele ainda estaria correndo.
    expect(coverageOf([{ approvedAt: APPROVED, state: 'reversed' }], 1, now)).toEqual({ paidUntil: null, reversed: true });
    expect(coverageOf([{ approvedAt: '2026-10-01T10:00:00.000Z', state: 'reversed' }], 1, now)).toEqual({
      paidUntil: null,
      reversed: false,
    });
    // Vários pagamentos: vale o período que termina por último.
    expect(
      coverageOf(
        [
          { approvedAt: '2026-11-20T10:00:00.000Z', state: 'paid' },
          { approvedAt: '2026-12-01T10:00:00.000Z', state: 'paid' },
          { approvedAt: '2026-12-05T10:00:00.000Z', state: 'reversed' },
        ],
        1,
        now,
      ),
    ).toEqual({ paidUntil: Date.parse('2027-01-01T10:00:00.000Z'), reversed: true });
    expect(() => coverageOf([{ approvedAt: 'ontem', state: 'paid' }], 1, now)).toThrow(SyncError);
  });
});

describe('sync com respostas simuladas do Mercado Pago', () => {
  it('emite a licença de quem tem pagamento aprovado', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'Cliente@Example.com')];

    const report = await runSync(deps());

    expect(report).toEqual({
      plansChecked: 3,
      activeSubscriptions: 1,
      unpaidActive: 0,
      issued: 1,
      renewed: 0,
      unchanged: 0,
      revoked: 0,
      incomplete: 0,
      blockedByRevocation: 0,
      summaryFallbacks: 0,
      affiliatesListed: null,
      affiliatesUpdated: false,
    });
    expect(store.writes).toEqual([hashOf('cliente@example.com')]);
    expect(published('cliente@example.com')).toEqual({
      v: LICENSE_VERSION,
      licenseId: 'licenca-1',
      emailHash: hashOf('cliente@example.com'),
      plan: 'pro',
      issuedAt: NOW.toISOString(),
      expiresAt: EXPIRES,
      source: 'mercadopago',
      paidUntil: PAID_UNTIL,
    });
  });

  it('o arquivo publicado não contém o e-mail do pagador, nem dentro do token', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'cliente@example.com')];

    await runSync(deps());

    const file = store.files.get(hashOf('cliente@example.com'))!;
    const body = Buffer.from(file.token.split('.')[0]!, 'base64url').toString('utf8');
    for (const text of [JSON.stringify(file), body]) {
      expect(text).not.toContain('@');
      expect(text).not.toContain('cliente');
    }
  });

  it('endereços do Gmail com pontos ou marcador caem no mesmo arquivo da conta', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'Jo.Ao+mercadopago@googlemail.com')];

    await runSync(deps());

    expect([...store.files.keys()]).toEqual([hashOf('joao@gmail.com')]);
  });

  it('é idempotente: a segunda execução não grava nada', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', FARM_MONTHLY, 'b@example.com')];
    await runSync(deps());
    const before = new Map(store.files);
    store.writes.length = 0;

    const report = await runSync(deps({ now: at('2026-12-07T14:00:00.000Z') }));

    expect(report.unchanged).toBe(2);
    expect(report.issued + report.renewed + report.revoked).toBe(0);
    expect(store.writes).toEqual([]);
    expect(new Map(store.files)).toEqual(before);
  });

  it('renova quando entra o pagamento do ciclo seguinte', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    await runSync(deps());
    mp.subscriptions[0]!.payments!.push(payment({ approvedAt: '2026-12-07T10:00:00.000Z' }));

    const report = await runSync(deps());

    expect(report.renewed).toBe(1);
    expect(report.issued).toBe(0);
    expect(published('a@example.com')).toMatchObject({
      licenseId: 'licenca-2',
      paidUntil: '2027-01-07T10:00:00.000Z',
      expiresAt: '2027-01-10T10:00:00.000Z',
    });
  });

  it('cobrança recusada não renova: a data da próxima cobrança não conta', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    await runSync(deps());
    const before = published('a@example.com');
    store.writes.length = 0;
    // Um mês depois: a cobrança falhou, mas o Mercado Pago já mostra a próxima data lá na frente.
    mp.subscriptions[0]!.nextPaymentDate = '2027-02-10T10:00:00.000-04:00';
    mp.subscriptions[0]!.payments!.push(payment({ status: 'rejected' }));

    const report = await runSync(deps({ now: at('2026-12-20T12:00:00.000Z') }));

    expect(report).toMatchObject({ activeSubscriptions: 1, unpaidActive: 1, issued: 0, renewed: 0, revoked: 0 });
    expect(store.writes).toEqual([]);
    // A licença antiga fica como estava: vence sozinha, sem ser revogada.
    expect(published('a@example.com')).toEqual(before);
    expect(store.readRevoked()).toEqual([]);
  });

  it('assinatura nova ainda sem pagamento aprovado não ganha licença', async () => {
    mp.subscriptions = [
      sub('sub-1', PRO_MONTHLY, 'a@example.com', { payments: [] }),
      sub('sub-2', PRO_MONTHLY, 'b@example.com', { payments: [payment({ status: 'in_process' })] }),
    ];

    const report = await runSync(deps());

    expect(report).toMatchObject({ activeSubscriptions: 2, unpaidActive: 2, issued: 0 });
    expect(store.files.size).toBe(0);
  });

  it('quem cancela ou pausa continua com o que já pagou', async () => {
    const recent = '2026-12-01T10:00:00.000Z';
    mp.subscriptions = [
      sub('sub-1', PRO_MONTHLY, 'a@example.com', { status: 'cancelled', lastModified: recent }),
      sub('sub-2', PRO_YEARLY, 'b@example.com', { status: 'paused', lastModified: recent }),
    ];

    const report = await runSync(deps());

    expect(report).toMatchObject({ activeSubscriptions: 0, unpaidActive: 0, issued: 2 });
    expect(published('a@example.com')?.paidUntil).toBe(PAID_UNTIL);
    expect(published('b@example.com')?.paidUntil).toBe('2027-11-10T14:00:00.000Z');

    // Plano anual cancelado: o token curto continua sendo renovado até o fim do que foi pago.
    const later = await runSync(deps({ now: at('2027-03-01T12:00:00.000Z') }));
    expect(later.renewed).toBe(1);
    expect(published('b@example.com')).toMatchObject({
      paidUntil: '2027-11-10T14:00:00.000Z',
      expiresAt: '2027-04-05T12:00:00.000Z',
    });
    // A mensal venceu em dezembro e não volta.
    expect(published('a@example.com')?.expiresAt).toBe(EXPIRES);
  });

  it('plano anual: token de poucas semanas, reemitido antes de vencer', async () => {
    mp.subscriptions = [sub('sub-1', PRO_YEARLY, 'a@example.com')];

    await runSync(deps());
    expect(published('a@example.com')).toMatchObject({
      licenseId: 'licenca-1',
      paidUntil: '2027-11-10T14:00:00.000Z',
      expiresAt: '2027-01-11T12:00:00.000Z',
    });

    // Seis dias depois ainda faltam mais de 28 dias: nada muda.
    const soon = await runSync(deps({ now: at('2026-12-13T12:00:00.000Z') }));
    expect(soon.unchanged).toBe(1);
    expect(published('a@example.com')?.licenseId).toBe('licenca-1');

    // Oito dias depois faltam menos de 28: sai um token novo, de novo com 35 dias.
    const later = await runSync(deps({ now: at('2026-12-15T12:00:00.000Z') }));
    expect(later.renewed).toBe(1);
    expect(published('a@example.com')).toMatchObject({ licenseId: 'licenca-2', expiresAt: '2027-01-19T12:00:00.000Z' });

    // Perto do fim do ano pago, o token para no fim do período mais a folga, e não é mais trocado.
    const last = await runSync(deps({ now: at('2027-11-01T12:00:00.000Z') }));
    expect(last.renewed).toBe(1);
    expect(published('a@example.com')?.expiresAt).toBe('2027-11-13T14:00:00.000Z');
    const again = await runSync(deps({ now: at('2027-11-09T12:00:00.000Z') }));
    expect(again.unchanged).toBe(1);

    // Depois do fim, sem pagamento novo, a assinatura não dá mais nada.
    store.writes.length = 0;
    const after = await runSync(deps({ now: at('2027-11-12T12:00:00.000Z') }));
    expect(after).toMatchObject({ unpaidActive: 1, issued: 0, renewed: 0, unchanged: 0 });
    expect(store.writes).toEqual([]);
  });

  it('troca para um plano maior reemite na hora', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    await runSync(deps());
    mp.subscriptions.push(sub('sub-2', FARM_MONTHLY, 'a@example.com'));

    const report = await runSync(deps());

    expect(report.renewed).toBe(1);
    expect(report.revoked).toBe(0);
    expect(published('a@example.com')?.plan).toBe('farm');
  });

  it('plano maior ainda válido não é rebaixado sem prova de estorno; depois de vencer, vale o menor', async () => {
    mp.subscriptions = [sub('sub-1', FARM_MONTHLY, 'a@example.com')];
    await runSync(deps());
    // A assinatura Farm some da listagem (sem estorno à vista) e fica só uma Pro paga.
    mp.subscriptions = [
      sub('sub-2', PRO_MONTHLY, 'a@example.com', { payments: [payment({ approvedAt: '2026-12-05T00:00:00.000Z' })] }),
    ];
    store.writes.length = 0;

    const kept = await runSync(deps());
    expect(kept).toMatchObject({ unchanged: 1, renewed: 0, revoked: 0 });
    expect(store.writes).toEqual([]);
    expect(published('a@example.com')?.plan).toBe('farm');
    expect(store.readRevoked()).toEqual([]);

    const after = await runSync(deps({ now: at('2026-12-14T12:00:00.000Z') }));
    expect(after.renewed).toBe(1);
    expect(published('a@example.com')).toMatchObject({ plan: 'pro', paidUntil: '2027-01-05T00:00:00.000Z' });
  });

  it('falha segura: erro da API em qualquer plano não altera nenhum arquivo', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', FARM_MONTHLY, 'b@example.com')];
    // O primeiro plano responde; a partir da terceira consulta à busca (plano Farm) a API cai.
    mp.failure = (path, attempt) => (path === '/preapproval/search' && attempt >= 2 ? { status: 500 } : null);

    await expect(runSync(deps())).rejects.toBeInstanceOf(ProviderError);

    expect(store.writes).toEqual([]);
    expect(store.files.size).toBe(0);
  });

  it('falha segura: erro ao consultar o pagamento de uma assinatura também aborta tudo', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', PRO_MONTHLY, 'b@example.com')];
    mp.failure = (path) => (path === '/v1/payments/2' ? 'network' : null);

    await expect(runSync(deps())).rejects.toBeInstanceOf(ProviderError);
    expect(store.writes).toEqual([]);
  });

  it('falha segura: uma revogação pendente não é gravada se uma consulta posterior falhar', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', FARM_MONTHLY, 'b@example.com')];
    await runSync(deps());
    mp.subscriptions[0]!.payments![0]!.status = 'refunded';
    mp.subscriptions[0]!.payments![0]!.approvedAt = APPROVED;
    mp.failure = (path) => (path === '/v1/payments/2' ? { status: 500 } : null);
    store.writes.length = 0;

    await expect(runSync(deps())).rejects.toBeInstanceOf(ProviderError);

    expect(store.readRevoked()).toEqual([]);
    expect(store.removals).toEqual([]);
    expect(published('a@example.com')).not.toBeNull();
  });

  it('token de acesso recusado (HTTP 401) falha sem gravar e sem nova tentativa', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    const provider = new MercadoPagoProvider({ accessToken: 'token-errado', fetch: mp.fetch });

    await expect(runSync(deps({ provider }))).rejects.toThrow('HTTP 401');
    expect(mp.calls).toHaveLength(1);
    expect(store.writes).toEqual([]);
  });

  it('não reemite licença revogada pelo dono', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    await runSync(deps());
    store.addRevoked('licenca-1');
    mp.subscriptions[0]!.payments!.push(payment({ approvedAt: '2026-12-07T10:00:00.000Z' }));
    store.writes.length = 0;

    const report = await runSync(deps());

    expect(report.blockedByRevocation).toBe(1);
    expect(report.renewed).toBe(0);
    expect(store.writes).toEqual([]);
    expect(published('a@example.com')?.licenseId).toBe('licenca-1');
  });

  it('pagador com duas assinaturas recebe uma licença só: o plano maior vence', async () => {
    mp.subscriptions = [sub('sub-1', PRO_YEARLY, 'a@example.com'), sub('sub-2', FARM_MONTHLY, 'A@example.com')];

    const report = await runSync(deps());

    expect(report.activeSubscriptions).toBe(2);
    expect(report.issued).toBe(1);
    expect(store.writes).toHaveLength(1);
    expect(published('a@example.com')).toMatchObject({ plan: 'farm', paidUntil: PAID_UNTIL, expiresAt: EXPIRES });
  });

  it('no mesmo plano vale o período pago mais longo, em qualquer ordem', async () => {
    const monthly = paidSub('s1', PRO_MONTHLY, 'a@example.com');
    const yearly = paidSub('s2', PRO_YEARLY, 'a@example.com');

    await runSync(deps({ provider: fakeProvider([monthly, yearly]) }));
    expect(published('a@example.com')?.paidUntil).toBe('2027-11-10T14:00:00.000Z');

    store = new MemoryLicenseStore();
    await runSync(deps({ provider: fakeProvider([yearly, monthly]) }));
    expect(published('a@example.com')?.paidUntil).toBe('2027-11-10T14:00:00.000Z');

    // Com o plano maior chegando primeiro, ele continua vencendo.
    store = new MemoryLicenseStore();
    const farm = paidSub('s3', FARM_MONTHLY, 'a@example.com');
    await runSync(deps({ provider: fakeProvider([farm, yearly]) }));
    expect(published('a@example.com')?.plan).toBe('farm');
  });

  it('mantém a cortesia emitida à mão quando ela cobre mais do que a assinatura', async () => {
    existingLicense('a@example.com', 'farm', '2028-01-01');
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];

    const report = await runSync(deps());

    expect(report.unchanged).toBe(1);
    expect(store.writes).toEqual([]);
    expect(published('a@example.com')?.source).toBe('cortesia');
  });

  it('substitui a cortesia quando a assinatura dá mais (plano maior ou validade maior)', async () => {
    existingLicense('a@example.com', 'pro', '2028-01-01T00:00:00.000Z');
    existingLicense('b@example.com', 'pro', '2026-12-12T00:00:00.000Z');
    mp.subscriptions = [sub('sub-1', FARM_MONTHLY, 'a@example.com'), sub('sub-2', PRO_MONTHLY, 'b@example.com')];

    const report = await runSync(deps());

    expect(report.renewed).toBe(2);
    expect(published('a@example.com')).toMatchObject({ plan: 'farm', source: 'mercadopago' });
    expect(published('b@example.com')).toMatchObject({ plan: 'pro', source: 'mercadopago' });
  });

  it('licença antiga do próprio provedor, sem o período pago de hoje, é reemitida', async () => {
    // Emitida numa versão anterior do sync, com validade longa e sem "paidUntil".
    existingLicense('a@example.com', 'pro', '2027-12-01T00:00:00.000Z', { source: 'mercadopago' });
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];

    const report = await runSync(deps());

    expect(report).toMatchObject({ renewed: 1, revoked: 0 });
    expect(published('a@example.com')).toMatchObject({ paidUntil: PAID_UNTIL, expiresAt: EXPIRES });
  });

  it('trata como inexistente um arquivo ilegível ou assinado por outra chave', async () => {
    store.files.set(hashOf('a@example.com'), { v: LICENSE_VERSION, token: 'isto-nao-e-um-token' });
    store.files.set(hashOf('b@example.com'), {
      v: LICENSE_VERSION,
      token: signLicense(
        {
          v: LICENSE_VERSION,
          licenseId: 'de-outra-chave',
          emailHash: hashOf('b@example.com'),
          plan: 'farm',
          issuedAt: NOW.toISOString(),
          expiresAt: '2030-01-01T00:00:00.000Z',
          source: 'cortesia',
        },
        otherKeys.privateKey,
      ),
    });
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', PRO_MONTHLY, 'b@example.com')];

    const report = await runSync(deps());

    expect(report.issued).toBe(2);
    expect(published('a@example.com')?.plan).toBe('pro');
    expect(published('b@example.com')?.plan).toBe('pro');
  });

  it('reemite quando o arquivo guarda a licença de outro e-mail, sem revogar a alheia', async () => {
    const token = signLicense(
      {
        v: LICENSE_VERSION,
        licenseId: 'trocada',
        emailHash: hashOf('outro@example.com'),
        plan: 'farm',
        issuedAt: NOW.toISOString(),
        expiresAt: '2030-01-01T00:00:00.000Z',
        source: 'mercadopago',
      },
      keys.privateKey,
    );
    store.files.set(hashOf('a@example.com'), { v: LICENSE_VERSION, token });
    mp.subscriptions = [
      sub('sub-1', PRO_MONTHLY, 'a@example.com'),
      // Estorno de outra assinatura do mesmo pagador: nem assim a licença alheia é revogada.
      sub('sub-2', FARM_MONTHLY, 'a@example.com', { payments: [payment({ status: 'refunded', approvedAt: APPROVED })] }),
    ];

    const report = await runSync(deps());

    expect(report).toMatchObject({ renewed: 1, revoked: 0 });
    expect(published('a@example.com')?.emailHash).toBe(hashOf('a@example.com'));
    expect(store.readRevoked()).toEqual([]);
  });

  it('conta quem pagou e ficou sem licença por falta do e-mail do pagador', async () => {
    mp.subscriptions = [
      sub('sub-1', PRO_MONTHLY, 'x', { searchEmail: undefined }),
      // Sem e-mail e com o pagamento estornado: não há licença a emitir nem a contar.
      sub('sub-2', PRO_MONTHLY, 'x', {
        searchEmail: undefined,
        payments: [payment({ status: 'refunded', approvedAt: APPROVED })],
      }),
      sub('sub-3', PRO_MONTHLY, 'c@example.com'),
    ];

    const report = await runSync(deps());

    expect(report).toMatchObject({ incomplete: 1, issued: 1, activeSubscriptions: 3, unpaidActive: 1 });
    expect([...store.files.keys()]).toEqual([hashOf('c@example.com')]);
  });

  it('repassa a contagem de assinaturas lidas pelo resumo', async () => {
    mp.subscriptions = [
      sub('sub-1', PRO_MONTHLY, 'a@example.com', {
        payments: [],
        summarized: { charged_quantity: 1, last_charged_date: '2026-11-20T10:00:00.000Z', semaphore: 'green' },
      }),
    ];

    const report = await runSync(deps());

    expect(report).toMatchObject({ summaryFallbacks: 1, issued: 1 });
    expect(published('a@example.com')?.paidUntil).toBe('2026-12-20T10:00:00.000Z');
  });

  it('grava em ordem estável (pelo nome do arquivo)', async () => {
    mp.subscriptions = ['d', 'a', 'c', 'b'].map((name, index) => sub(`sub-${index}`, PRO_MONTHLY, `${name}@example.com`));

    await runSync(deps());

    expect(store.writes).toEqual([...store.writes].sort());
    expect(store.writes).toHaveLength(4);
  });

  it('aceita a chave privada já carregada', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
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

describe('estorno e contestação', () => {
  const refund = (subscription: FakeSubscription, status = 'refunded'): void => {
    const last = subscription.payments!.at(-1)!;
    last.status = status;
    last.approvedAt = last.approvedAt ?? APPROVED;
  };

  it('pagamento devolvido revoga a licença na hora e apaga o arquivo', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', PRO_MONTHLY, 'b@example.com')];
    await runSync(deps());
    // Os identificadores seguem a ordem dos nomes de arquivo, não a das assinaturas.
    const refunded = published('a@example.com')!.licenseId;
    const untouched = published('b@example.com')!.licenseId;
    refund(mp.subscriptions[0]!);
    store.writes.length = 0;

    const report = await runSync(deps());

    expect(report).toMatchObject({ revoked: 1, unchanged: 1, issued: 0, renewed: 0, unpaidActive: 1 });
    expect(store.readRevoked()).toEqual([refunded]);
    expect(store.removals).toEqual([hashOf('a@example.com')]);
    expect(published('a@example.com')).toBeNull();
    // Quem não teve estorno segue igual.
    expect(published('b@example.com')?.licenseId).toBe(untouched);
    expect(store.writes).toEqual([]);

    // A execução seguinte não tem mais nada a fazer.
    const again = await runSync(deps());
    expect(again).toMatchObject({ revoked: 0, unchanged: 1 });
    expect(store.readRevoked()).toEqual([refunded]);
  });

  it('contestação no cartão também revoga; disputa ainda aberta, não', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', PRO_MONTHLY, 'b@example.com')];
    await runSync(deps());
    const disputed = published('a@example.com')!.licenseId;
    const chargedBack = published('b@example.com')!.licenseId;
    refund(mp.subscriptions[0]!, 'in_mediation');
    refund(mp.subscriptions[1]!, 'charged_back');

    const report = await runSync(deps());

    expect(report).toMatchObject({ revoked: 1, unchanged: 1 });
    expect(published('a@example.com')?.licenseId).toBe(disputed);
    expect(published('b@example.com')).toBeNull();
    expect(store.readRevoked()).toEqual([chargedBack]);
  });

  it('quem assina de novo depois do estorno recebe uma licença nova', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    await runSync(deps());
    refund(mp.subscriptions[0]!);
    await runSync(deps());
    expect(published('a@example.com')).toBeNull();

    mp.subscriptions.push(sub('sub-2', FARM_MONTHLY, 'a@example.com', { payments: [payment({ approvedAt: '2026-12-07T11:00:00.000Z' })] }));
    const report = await runSync(deps());

    expect(report).toMatchObject({ issued: 1, revoked: 0, blockedByRevocation: 0 });
    expect(published('a@example.com')).toMatchObject({ licenseId: 'licenca-2', plan: 'farm' });
  });

  it('estorno do plano maior com outro plano pago: revoga e publica a do plano que continua pago', async () => {
    mp.subscriptions = [sub('sub-1', FARM_MONTHLY, 'a@example.com'), sub('sub-2', PRO_MONTHLY, 'a@example.com')];
    await runSync(deps());
    expect(published('a@example.com')?.plan).toBe('farm');
    refund(mp.subscriptions[0]!);

    const report = await runSync(deps());

    expect(report).toMatchObject({ revoked: 1, renewed: 1, issued: 0 });
    expect(store.readRevoked()).toEqual(['licenca-1']);
    expect(store.removals).toEqual([]);
    expect(published('a@example.com')).toMatchObject({ licenseId: 'licenca-2', plan: 'pro', paidUntil: PAID_UNTIL });
  });

  it('estorno do plano anual com um mensal pago: a licença longa sai e entra uma do tamanho certo', async () => {
    mp.subscriptions = [sub('sub-1', PRO_YEARLY, 'a@example.com'), sub('sub-2', PRO_MONTHLY, 'a@example.com')];
    await runSync(deps());
    expect(published('a@example.com')?.expiresAt).toBe('2027-01-11T12:00:00.000Z');
    refund(mp.subscriptions[0]!);

    const report = await runSync(deps());

    expect(report).toMatchObject({ revoked: 1, renewed: 1 });
    expect(store.readRevoked()).toEqual(['licenca-1']);
    expect(published('a@example.com')).toMatchObject({ licenseId: 'licenca-2', paidUntil: PAID_UNTIL, expiresAt: EXPIRES });
  });

  it('estorno de uma assinatura não mexe na licença que outra, de plano igual ou maior, garante', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com'), sub('sub-2', FARM_MONTHLY, 'a@example.com')];
    await runSync(deps());
    refund(mp.subscriptions[0]!);
    store.writes.length = 0;

    const report = await runSync(deps());

    expect(report).toMatchObject({ revoked: 0, unchanged: 1 });
    expect(store.writes).toEqual([]);
    expect(store.readRevoked()).toEqual([]);
    expect(published('a@example.com')?.plan).toBe('farm');
  });

  it('estorno não derruba cortesia emitida à mão, nem licença já vencida, nem revogada pelo dono', async () => {
    existingLicense('a@example.com', 'farm', '2028-01-01T00:00:00.000Z');
    existingLicense('b@example.com', 'pro', '2026-12-01T00:00:00.000Z', { source: 'mercadopago' });
    existingLicense('c@example.com', 'pro', '2027-01-01T00:00:00.000Z', { source: 'mercadopago' });
    store.addRevoked('manual-c@example.com');
    mp.subscriptions = ['a', 'b', 'c'].map((name) =>
      sub(`sub-${name}`, PRO_MONTHLY, `${name}@example.com`, { payments: [payment({ status: 'refunded', approvedAt: APPROVED })] }),
    );

    const report = await runSync(deps());

    expect(report).toMatchObject({ revoked: 0, issued: 0, renewed: 0, unchanged: 0 });
    expect(store.removals).toEqual([]);
    expect(store.readRevoked()).toEqual(['manual-c@example.com']);
    expect(published('a@example.com')?.source).toBe('cortesia');
  });

  it('estorno de um período que já acabou não é prova contra a licença de hoje', async () => {
    const provider = fakeProvider([
      {
        id: 's1',
        planId: PRO_MONTHLY,
        payerEmail: 'a@example.com',
        active: true,
        payments: [
          { approvedAt: APPROVED, state: 'paid' },
          { approvedAt: '2026-10-01T10:00:00.000Z', state: 'reversed' },
        ],
      },
    ]);
    await runSync(deps({ provider }));

    const report = await runSync(deps({ provider }));

    expect(report).toMatchObject({ revoked: 0, unchanged: 1 });
    expect(store.readRevoked()).toEqual([]);
  });
});

describe('vínculos de e-mail', () => {
  const payer = hashOf('pagador@outlook.com');
  const account = hashOf('conta@gmail.com');

  it('o que o e-mail de pagamento paga é publicado para a conta vinculada', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'pagador@outlook.com')];

    const report = await runSync(deps({ links: { [payer]: account } }));

    expect(report).toMatchObject({ issued: 1, revoked: 0 });
    expect([...store.files.keys()]).toEqual([account]);
    expect(published('conta@gmail.com')).toMatchObject({ emailHash: account, plan: 'pro', paidUntil: PAID_UNTIL });
  });

  it('vínculo novo: a licença passa para a conta e a do e-mail de pagamento é revogada', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'pagador@outlook.com')];
    await runSync(deps());
    expect(published('pagador@outlook.com')?.licenseId).toBe('licenca-1');

    const report = await runSync(deps({ links: { [payer]: account } }));

    expect(report).toMatchObject({ issued: 1, revoked: 1 });
    expect(store.readRevoked()).toEqual(['licenca-1']);
    expect(store.removals).toEqual([payer]);
    expect(published('pagador@outlook.com')).toBeNull();
    expect(published('conta@gmail.com')?.licenseId).toBe('licenca-2');

    // Daí em diante, nada mais muda.
    store.writes.length = 0;
    const again = await runSync(deps({ links: { [payer]: account } }));
    expect(again).toMatchObject({ unchanged: 1, revoked: 0 });
    expect(store.writes).toEqual([]);
  });

  it('a conta vinculada fica com o melhor entre o que ela paga e o que pagam por ela', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'conta@gmail.com'), sub('sub-2', FARM_MONTHLY, 'pagador@outlook.com')];

    await runSync(deps({ links: { [payer]: account } }));

    expect([...store.files.keys()]).toEqual([account]);
    expect(published('conta@gmail.com')?.plan).toBe('farm');
  });

  it('estorno do pagamento vinculado revoga a licença da conta', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'pagador@outlook.com')];
    await runSync(deps({ links: { [payer]: account } }));
    mp.subscriptions[0]!.payments![0]!.status = 'refunded';
    mp.subscriptions[0]!.payments![0]!.approvedAt = APPROVED;

    const report = await runSync(deps({ links: { [payer]: account } }));

    expect(report.revoked).toBe(1);
    expect(published('conta@gmail.com')).toBeNull();
    expect(store.readRevoked()).toEqual(['licenca-1']);
  });

  it('cortesia ou licença vencida no e-mail de pagamento não é tocada', async () => {
    existingLicense('pagador@outlook.com', 'farm', '2028-01-01T00:00:00.000Z');
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'pagador@outlook.com')];

    const report = await runSync(deps({ links: { [payer]: account } }));

    expect(report).toMatchObject({ issued: 1, revoked: 0 });
    expect(published('pagador@outlook.com')?.source).toBe('cortesia');
  });

  it('vínculo inválido ou em cadeia aborta antes de consultar o provedor', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'pagador@outlook.com')];
    const other = hashOf('terceiro@gmail.com');

    await expect(runSync(deps({ links: { [payer]: 'nao-e-hash' } }))).rejects.toThrow('Vínculo inválido');
    await expect(runSync(deps({ links: { 'nao-e-hash': account } }))).rejects.toThrow('Vínculo inválido');
    await expect(runSync(deps({ links: { [payer]: payer } }))).rejects.toThrow('Vínculo inválido');
    await expect(runSync(deps({ links: { [payer]: account, [account]: other } }))).rejects.toThrow('cadeia');
    expect(mp.calls).toEqual([]);
    expect(store.writes).toEqual([]);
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
      listPaidSubscriptions: () => Promise.reject(new Error('falhou com token APP_USR-segredo e cliente@example.com')),
    };

    const error = await runSync(deps({ provider })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).not.toContain('APP_USR');
    expect((error as Error).message).not.toContain('@');
    expect(store.writes).toEqual([]);
  });

  it('data de pagamento inválida vinda do provedor aborta antes de gravar', async () => {
    const provider = fakeProvider([paidSub('s1', PRO_MONTHLY, 'a@example.com'), paidSub('s2', PRO_MONTHLY, 'b@example.com', 'sem data')]);
    await expect(runSync(deps({ provider }))).rejects.toBeInstanceOf(SyncError);
    expect(store.writes).toEqual([]);
  });

  it('consulta cada plano a partir de pouco mais de um ciclo atrás', async () => {
    const asked: Array<[string, string]> = [];
    const provider: PaymentProvider = {
      name: 'mercadopago',
      listPaidSubscriptions: (planId, since) => {
        asked.push([planId, since.toISOString()]);
        return Promise.resolve({ subscriptions: [], active: 0, fromSummary: 0 });
      },
    };

    await runSync(deps({ provider }));

    expect(asked).toEqual([
      [PRO_MONTHLY, '2026-11-04T12:00:00.000Z'],
      [PRO_YEARLY, '2025-11-28T12:00:00.000Z'],
      [FARM_MONTHLY, '2026-11-04T12:00:00.000Z'],
    ]);
  });

  it('as mensagens de erro da API não levam o token de acesso nem e-mails', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    mp.failure = () => 'network';

    const error = await runSync(deps()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    const message = (error as Error).message;
    expect(message).not.toContain(TEST_ACCESS_TOKEN);
    expect(message).not.toContain('@');
    expect(message).not.toContain('api.mercadopago.com');
  });

  it('o relatório só tem contagens', async () => {
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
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
    mp.subscriptions = [sub('sub-1', PRO_MONTHLY, 'a@example.com')];
    const broken = {
      v: AFFILIATES_VERSION,
      affiliates: [{ code: 'JOAO', links: { pro: { monthly: { url: 'https://golpe.example/', mpPlanId: 'x' } } } }],
    };
    await expect(runSync(deps({ affiliates: broken }))).rejects.toThrow(SyncError);
    expect(store.writes).toEqual([]);
  });

  it('os planos de afiliado liberam a licença do plano certo', async () => {
    mp.subscriptions = [sub('sub-1', 'pm1', 'indicado@example.com')];
    await runSync(deps({ bindings: [...BINDINGS, { planId: 'pm1', plan: 'farm', cycle: 'monthly', affiliate: 'JOAO' }] }));
    expect(published('indicado@example.com')?.plan).toBe('farm');
  });
});
