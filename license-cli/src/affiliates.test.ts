import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AffiliatesConfigError,
  DEFAULT_AFFILIATES,
  FileAffiliatesStore,
  MemoryAffiliatesStore,
  affiliateBindings,
  brazilDay,
  isActive,
  parseAffiliatesConfig,
  publicAffiliates,
  serializeAffiliatesConfig,
  type AffiliateConfig,
  type AffiliatesConfig,
} from './affiliates.js';
import { FileLicenseStore, MemoryLicenseStore, ReadOnlyStore } from './store.js';

const link = (id: string) => ({
  url: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=${id}`,
  mpPlanId: id,
});

const JOAO: AffiliateConfig = {
  code: 'JOAO',
  since: '2026-12-01',
  until: null,
  links: { pro: { monthly: link('pm1'), yearly: link('py1') }, farm: { monthly: link('fm1') } },
};
const ANA: AffiliateConfig = {
  code: 'ANA3D',
  since: '2026-10-01',
  until: '2026-12-05',
  links: { pro: { monthly: link('pm2') } },
};
const CONFIG: AffiliatesConfig = { commissionPercent: 40, holdDays: 7, affiliates: [JOAO, ANA] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'afiliados-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('config/affiliates.json', () => {
  it('lê, grava e relê o mesmo conteúdo, sempre no mesmo texto', () => {
    const text = serializeAffiliatesConfig(CONFIG);
    expect(parseAffiliatesConfig(JSON.parse(text))).toEqual(CONFIG);
    expect(serializeAffiliatesConfig(parseAffiliatesConfig(JSON.parse(text)))).toBe(text);
    expect(text).toContain('_comentario');
    expect(text).toContain('nunca coloque aqui nome, e-mail, CPF ou chave Pix');
  });

  it('aceita "until" ausente como afiliado ativo', () => {
    const { until: _ignored, ...raw } = JOAO;
    const parsed = parseAffiliatesConfig({ ...CONFIG, affiliates: [raw] });
    expect(parsed.affiliates[0]!.until).toBeNull();
  });

  it('recusa cada tipo de erro com uma mensagem que aponta o arquivo', () => {
    const bad = (value: unknown) => () => parseAffiliatesConfig(value);
    const withAffiliate = (patch: Record<string, unknown>) => ({ ...CONFIG, affiliates: [{ ...JOAO, ...patch }] });
    expect(bad(null)).toThrow(AffiliatesConfigError);
    expect(bad({ ...CONFIG, commissionPercent: 0 })).toThrow('commissionPercent');
    expect(bad({ ...CONFIG, commissionPercent: 101 })).toThrow('commissionPercent');
    expect(bad({ ...CONFIG, holdDays: 1.5 })).toThrow('holdDays');
    expect(bad({ ...CONFIG, holdDays: -1 })).toThrow('holdDays');
    expect(bad({ ...CONFIG, affiliates: {} })).toThrow('lista');
    expect(bad({ ...CONFIG, affiliates: ['JOAO'] })).toThrow('afiliado inválido');
    expect(bad(withAffiliate({ code: 'jo' }))).toThrow('código inválido');
    expect(bad({ ...CONFIG, affiliates: [JOAO, JOAO] })).toThrow('código repetido');
    expect(bad(withAffiliate({ since: '01/12/2026' }))).toThrow('since');
    expect(bad(withAffiliate({ until: '2026-11-30' }))).toThrow('until');
    expect(bad(withAffiliate({ links: null }))).toThrow('links');
    expect(bad(withAffiliate({ links: { basic: {} } }))).toThrow('plano "basic"');
    expect(bad(withAffiliate({ links: { pro: { weekly: link('a') } } }))).toThrow('ciclo "weekly"');
    expect(bad(withAffiliate({ links: { pro: { monthly: { url: 'https://golpe.example/', mpPlanId: 'a' } } } }))).toThrow(
      'não é um link de plano do Mercado Pago',
    );
    expect(
      bad({ ...CONFIG, affiliates: [JOAO, { ...ANA, links: { pro: { monthly: link('pm1') } } }] }),
    ).toThrow('aparece duas vezes');
  });
});

describe('armazenamento da configuração', () => {
  it('sem arquivo, vale a regra padrão sem afiliados', () => {
    expect(new FileAffiliatesStore(join(dir, 'affiliates.json')).read()).toEqual(DEFAULT_AFFILIATES);
    expect(DEFAULT_AFFILIATES).toMatchObject({ commissionPercent: 40, holdDays: 7, affiliates: [] });
  });

  it('grava em disco e relê', () => {
    const store = new FileAffiliatesStore(join(dir, 'affiliates.json'));
    store.write(CONFIG);
    expect(readFileSync(join(dir, 'affiliates.json'), 'utf8')).toBe(serializeAffiliatesConfig(CONFIG));
    expect(store.read()).toEqual(CONFIG);
  });

  it('recusa gravar configuração inválida e acusa JSON quebrado', () => {
    const path = join(dir, 'affiliates.json');
    const store = new FileAffiliatesStore(path);
    expect(() => store.write({ ...CONFIG, holdDays: -5 })).toThrow('holdDays');
    writeFileSync(path, '{ quebrado');
    expect(() => store.read()).toThrow('não é um JSON válido');
  });

  it('a versão em memória também confere o conteúdo', () => {
    const store = new MemoryAffiliatesStore();
    store.write(CONFIG);
    expect(store.read()).toEqual(CONFIG);
    expect(store.writes).toBe(1);
    expect(() => store.write({ ...CONFIG, commissionPercent: 500 })).toThrow('commissionPercent');
  });
});

describe('lista assinada em licenses/', () => {
  it('a pasta de licenças guarda e relê o arquivo da lista', () => {
    const store = new FileLicenseStore(join(dir, 'licenses'));
    expect(store.readAffiliates()).toBeNull();
    store.writeAffiliates({ v: 1, token: 'corpo.assinatura' });
    expect(store.readAffiliates()).toEqual({ v: 1, token: 'corpo.assinatura' });
    expect(JSON.parse(readFileSync(join(dir, 'licenses', 'affiliates.json'), 'utf8'))).toEqual({
      v: 1,
      token: 'corpo.assinatura',
    });
  });

  it('a simulação lê a lista real e não grava', () => {
    const inner = new MemoryLicenseStore();
    inner.writeAffiliates({ v: 1, token: 'a.b' });
    const readOnly = new ReadOnlyStore(inner);
    readOnly.writeAffiliates();
    expect(readOnly.readAffiliates()).toEqual({ v: 1, token: 'a.b' });
    expect(readOnly.wouldWrite).toEqual(['affiliates']);
    expect(inner.readAffiliates()).toEqual({ v: 1, token: 'a.b' });
  });
});

describe('planos e lista pública', () => {
  it('liga cada plano de afiliado ao plano do app e ao código', () => {
    expect(affiliateBindings(CONFIG)).toEqual([
      { planId: 'pm1', plan: 'pro', cycle: 'monthly', affiliate: 'JOAO' },
      { planId: 'py1', plan: 'pro', cycle: 'yearly', affiliate: 'JOAO' },
      { planId: 'fm1', plan: 'farm', cycle: 'monthly', affiliate: 'JOAO' },
      { planId: 'pm2', plan: 'pro', cycle: 'monthly', affiliate: 'ANA3D' },
    ]);
  });

  it('a lista pública só tem quem participa hoje, sem as datas', () => {
    expect(publicAffiliates(CONFIG, '2026-12-04').affiliates.map((a) => a.code)).toEqual(['JOAO', 'ANA3D']);
    const today = publicAffiliates(CONFIG, '2026-12-05');
    expect(today).toEqual({ v: 1, affiliates: [{ code: 'JOAO', links: JOAO.links }] });
    expect(isActive(ANA, '2026-12-04')).toBe(true);
    expect(isActive(ANA, '2026-12-05')).toBe(false);
  });

  it('o dia é o de Brasília', () => {
    expect(brazilDay('2026-12-08T02:59:00.000Z')).toBe('2026-12-07');
    expect(brazilDay(new Date('2026-12-08T03:00:00.000Z'))).toBe('2026-12-08');
  });
});
