/**
 * Configuração pública do repositório: `config/plans.json` (planos, preços e IDs do Mercado
 * Pago) e `config/app.json` (endereço do site, sal público e chave PÚBLICA das licenças),
 * cópias geradas a partir do repositório do app, e `config/affiliates.json` (programa de
 * afiliados) e `config/links.json` (vínculos de e-mail, só em hash), que são deste
 * repositório. Nenhum deles contém segredo.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PlanBinding } from './sync.js';
import type { LicensePlan } from './vendor/license-format.js';

/** Raiz do repositório público (duas pastas acima de `license-cli/src` ou `license-cli/dist`). */
export function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function readJson(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Arquivo de configuração inválido: ${path}`);
  }
  return value as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const PAID_PLANS: LicensePlan[] = ['pro', 'farm'];
const CYCLES = ['monthly', 'yearly'] as const;

/** Liga cada ID de plano do provedor ao plano do app. Planos sem ID preenchido são ignorados. */
export function planBindings(plansConfig: unknown): PlanBinding[] {
  const plans = asRecord(asRecord(plansConfig)['plans']);
  const bindings: PlanBinding[] = [];
  for (const plan of PAID_PLANS) {
    const checkout = asRecord(asRecord(plans[plan])['checkout']);
    for (const cycle of CYCLES) {
      const planId = asRecord(checkout[cycle])['mpPlanId'];
      if (typeof planId === 'string' && planId.trim() !== '') {
        bindings.push({ planId: planId.trim(), plan, cycle });
      }
    }
  }
  return bindings;
}

/** Plano pago do app num ciclo, com preço e o que já está preenchido do provedor. */
export interface PlanSpec {
  plan: LicensePlan;
  cycle: PlanBinding['cycle'];
  /** Nome do plano no app, como "Pro". */
  name: string;
  /** Preço do ciclo em centavos, ou null se faltar em config/plans.json. */
  priceCents: number | null;
  /** ID do plano no provedor ('' enquanto não houver). */
  planId: string;
  /** Link de assinatura ('' enquanto não houver). */
  url: string;
}

/** Os quatro planos pagos (Pro e Farm, mensal e anual), na ordem de config/plans.json. */
export function planSpecs(plansConfig: unknown): PlanSpec[] {
  const plans = asRecord(asRecord(plansConfig)['plans']);
  const specs: PlanSpec[] = [];
  for (const plan of PAID_PLANS) {
    const entry = asRecord(plans[plan]);
    const checkout = asRecord(entry['checkout']);
    const name = typeof entry['name'] === 'string' && entry['name'].trim() !== '' ? entry['name'].trim() : plan;
    for (const cycle of CYCLES) {
      const price = entry[cycle === 'monthly' ? 'priceMonthlyCents' : 'priceYearlyCents'];
      const link = asRecord(checkout[cycle]);
      specs.push({
        plan,
        cycle,
        name,
        priceCents: typeof price === 'number' && Number.isInteger(price) && price > 0 ? price : null,
        planId: typeof link['mpPlanId'] === 'string' ? link['mpPlanId'].trim() : '',
        url: typeof link['url'] === 'string' ? link['url'].trim() : '',
      });
    }
  }
  return specs;
}

export interface PublicConfig {
  licensesDir: string;
  affiliatesPath: string;
  linksPath: string;
  publicSalt: string;
  /** Chave pública embutida no app ('' enquanto o dono não gerar o par de chaves). */
  publicKey: string;
  bindings: PlanBinding[];
  plans: PlanSpec[];
  /** Endereço do site no GitHub Pages ('' se faltar). */
  pagesBaseUrl: string;
}

export function loadPublicConfig(root: string = repoRoot()): PublicConfig {
  const app = readJson(join(root, 'config', 'app.json'));
  const plans = readJson(join(root, 'config', 'plans.json'));
  const salt = app['licensePublicSalt'];
  const key = app['licensePublicKey'];
  const pages = app['pagesBaseUrl'];
  return {
    licensesDir: join(root, 'licenses'),
    affiliatesPath: join(root, 'config', 'affiliates.json'),
    linksPath: join(root, 'config', 'links.json'),
    publicSalt: typeof salt === 'string' ? salt : '',
    publicKey: typeof key === 'string' ? key : '',
    bindings: planBindings(plans),
    plans: planSpecs(plans),
    pagesBaseUrl: typeof pages === 'string' ? pages.trim() : '',
  };
}
