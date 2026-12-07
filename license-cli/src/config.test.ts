import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPublicConfig, planBindings, repoRoot } from './config.js';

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

describe('loadPublicConfig', () => {
  it('lê o sal, a chave pública e os planos', () => {
    writeFileSync(
      join(dir, 'config', 'app.json'),
      JSON.stringify({ licensePublicSalt: 'sal', licensePublicKey: 'chave-publica' }),
    );
    writeFileSync(join(dir, 'config', 'plans.json'), JSON.stringify(PLANS));

    const config = loadPublicConfig(dir);

    expect(config.publicSalt).toBe('sal');
    expect(config.publicKey).toBe('chave-publica');
    expect(config.licensesDir).toBe(join(dir, 'licenses'));
    expect(config.bindings).toHaveLength(3);
  });

  it('campos ausentes viram texto vazio', () => {
    writeFileSync(join(dir, 'config', 'app.json'), '{}');
    writeFileSync(join(dir, 'config', 'plans.json'), '{}');
    expect(loadPublicConfig(dir)).toMatchObject({ publicSalt: '', publicKey: '', bindings: [] });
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
  });
});
