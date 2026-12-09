import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPublicConfig, planBindings, planSpecs, repoRoot } from './config.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'license-config-'));
  mkdirSync(join(dir, 'config'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const PLANS = {
  plans: {
    free: { name: 'Grátis' },
    pro: {
      checkout: {
        monthly: { url: 'https://example.com/pro', mpPlanId: ' pro-mensal ' },
        yearly: { url: '', mpPlanId: '' },
      },
    },
    farm: {
      checkout: {
        monthly: { url: '', mpPlanId: 'farm-mensal' },
        yearly: { url: '', mpPlanId: 'farm-anual' },
      },
    },
  },
};

describe('planBindings', () => {
  it('liga cada ID preenchido ao plano e ao ciclo, ignorando os vazios', () => {
    expect(planBindings(PLANS)).toEqual([
      { planId: 'pro-mensal', plan: 'pro', cycle: 'monthly' },
      { planId: 'farm-mensal', plan: 'farm', cycle: 'monthly' },
      { planId: 'farm-anual', plan: 'farm', cycle: 'yearly' },
    ]);
  });

  it('aguenta configuração incompleta ou malformada', () => {
    expect(planBindings(null)).toEqual([]);
    expect(planBindings({})).toEqual([]);
    expect(planBindings({ plans: [] })).toEqual([]);
    expect(planBindings({ plans: { pro: { checkout: { monthly: { mpPlanId: 42 } } } } })).toEqual([]);
    expect(planBindings({ plans: { pro: 'texto', farm: { checkout: null } } })).toEqual([]);
  });
});

describe('planSpecs', () => {
  it('traz nome, preço, ID e link de cada plano pago, nos dois ciclos', () => {
    const plans = {
      plans: {
        free: { name: 'Grátis', priceMonthlyCents: 0 },
        pro: {
          name: ' Pro ',
          priceMonthlyCents: 1990,
          priceYearlyCents: 17900,
          checkout: { monthly: { url: ' https://example.com/pro ', mpPlanId: ' pro-mensal ' } },
        },
        farm: { name: '', priceMonthlyCents: 0, priceYearlyCents: 359.5, checkout: { yearly: { mpPlanId: 7 } } },
      },
    };
    expect(planSpecs(plans)).toEqual([
      { plan: 'pro', cycle: 'monthly', name: 'Pro', priceCents: 1990, planId: 'pro-mensal', url: 'https://example.com/pro' },
      { plan: 'pro', cycle: 'yearly', name: 'Pro', priceCents: 17900, planId: '', url: '' },
      { plan: 'farm', cycle: 'monthly', name: 'farm', priceCents: null, planId: '', url: '' },
      { plan: 'farm', cycle: 'yearly', name: 'farm', priceCents: null, planId: '', url: '' },
    ]);
    expect(planSpecs(null).map((spec) => spec.priceCents)).toEqual([null, null, null, null]);
  });
});

describe('loadPublicConfig', () => {
  it('lê o endereço do site, o sal, a chave pública e os planos', () => {
    writeFileSync(
      join(dir, 'config', 'app.json'),
      JSON.stringify({
        licensePublicSalt: 'sal',
        licensePublicKey: 'chave-publica',
        pagesBaseUrl: ' https://exemplo.github.io/site ',
      }),
    );
    writeFileSync(join(dir, 'config', 'plans.json'), JSON.stringify(PLANS));

    const config = loadPublicConfig(dir);

    expect(config.publicSalt).toBe('sal');
    expect(config.publicKey).toBe('chave-publica');
    expect(config.pagesBaseUrl).toBe('https://exemplo.github.io/site');
    expect(config.licensesDir).toBe(join(dir, 'licenses'));
    expect(config.affiliatesPath).toBe(join(dir, 'config', 'affiliates.json'));
    expect(config.linksPath).toBe(join(dir, 'config', 'links.json'));
    expect(config.bindings).toHaveLength(3);
    expect(config.plans).toHaveLength(4);
  });

  it('campos ausentes viram texto vazio', () => {
    writeFileSync(join(dir, 'config', 'app.json'), '{}');
    writeFileSync(join(dir, 'config', 'plans.json'), '{}');
    expect(loadPublicConfig(dir)).toMatchObject({ publicSalt: '', publicKey: '', pagesBaseUrl: '', bindings: [] });
  });

  it('recusa arquivo que não é um objeto JSON', () => {
    writeFileSync(join(dir, 'config', 'app.json'), '[]');
    writeFileSync(join(dir, 'config', 'plans.json'), '{}');
    expect(() => loadPublicConfig(dir)).toThrow('inválido');
  });

  it('por padrão usa a raiz do repositório público, com a configuração gerada', () => {
    expect(existsSync(join(repoRoot(), 'license-cli', 'package.json'))).toBe(true);
    const config = loadPublicConfig();
    expect(config.publicSalt).not.toBe('');
    expect(config.licensesDir).toBe(join(repoRoot(), 'licenses'));
    // O plans-create depende disto: site em https e preço em todos os planos pagos.
    expect(config.pagesBaseUrl).toMatch(/^https:\/\//);
    expect(config.plans).toHaveLength(4);
    expect(config.plans.every((spec) => spec.priceCents !== null)).toBe(true);
  });
});
