/**
 * Programa de afiliados: `config/affiliates.json` guarda a regra da comissão e, para cada
 * afiliado, o código, as datas e os planos dele no Mercado Pago (mesmo preço dos planos padrão).
 *
 * O arquivo fica num repositório público: nada de nome, e-mail, CPF ou chave Pix aqui. Esses
 * dados ficam com o dono, fora dos repositórios.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { serialize } from './store.js';
import type { PlanBinding } from './sync.js';
import {
  AFFILIATE_CODE,
  AFFILIATES_VERSION,
  isMercadoPagoPlanLink,
  type AffiliateCycle,
  type AffiliateLink,
  type AffiliatesPayload,
  type LicensePlan,
} from './vendor/license-format.js';

export interface AffiliateConfig {
  code: string;
  /** Dia em que entrou no programa (AAAA-MM-DD, horário de Brasília). */
  since: string;
  /** Dia em que saiu (null = participa). Assinaturas feitas a partir dele não geram comissão. */
  until: string | null;
  links: Partial<Record<LicensePlan, Partial<Record<AffiliateCycle, AffiliateLink>>>>;
}

export interface AffiliatesConfig {
  /** Porcentagem do primeiro pagamento de cada cliente novo paga ao afiliado. */
  commissionPercent: number;
  /** Dias de espera depois do pagamento (direito de arrependimento) antes de liberar. */
  holdDays: number;
  affiliates: AffiliateConfig[];
}

export const DEFAULT_AFFILIATES: AffiliatesConfig = { commissionPercent: 40, holdDays: 7, affiliates: [] };

const COMMENT =
  'Programa de afiliados. Gerenciado pelo license-cli (affiliate-add e affiliate-end, pelo workflow Licenças). Arquivo público: nunca coloque aqui nome, e-mail, CPF ou chave Pix de afiliado.';

const PLANS: LicensePlan[] = ['pro', 'farm'];
const CYCLES: AffiliateCycle[] = ['monthly', 'yearly'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const BRAZIL_OFFSET_MS = 3 * 3600_000;

export class AffiliatesConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AffiliatesConfigError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new AffiliatesConfigError(`config/affiliates.json: ${message}`);
}

function parseLinks(code: string, value: unknown): AffiliateConfig['links'] {
  if (!isRecord(value)) fail(`afiliado ${code} sem "links".`);
  const links: AffiliateConfig['links'] = {};
  for (const [plan, cycles] of Object.entries(value)) {
    if (!(PLANS as string[]).includes(plan) || !isRecord(cycles)) fail(`afiliado ${code}: plano "${plan}" inválido.`);
    const kept: Partial<Record<AffiliateCycle, AffiliateLink>> = {};
    for (const [cycle, link] of Object.entries(cycles)) {
      if (!(CYCLES as string[]).includes(cycle) || !isRecord(link)) fail(`afiliado ${code}: ciclo "${cycle}" inválido.`);
      const url = link['url'];
      const mpPlanId = link['mpPlanId'];
      if (typeof url !== 'string' || typeof mpPlanId !== 'string' || !isMercadoPagoPlanLink(url, mpPlanId)) {
        fail(`afiliado ${code}: link de ${plan}/${cycle} não é um link de plano do Mercado Pago.`);
      }
      kept[cycle as AffiliateCycle] = { url, mpPlanId };
    }
    links[plan as LicensePlan] = kept;
  }
  return links;
}

/** Lê e confere o arquivo inteiro. Qualquer erro impede o sync e o relatório. */
export function parseAffiliatesConfig(value: unknown): AffiliatesConfig {
  if (!isRecord(value)) fail('o conteúdo não é um objeto.');
  const percent = value['commissionPercent'];
  const holdDays = value['holdDays'];
  if (typeof percent !== 'number' || !(percent > 0 && percent <= 100)) fail('"commissionPercent" deve ir de 1 a 100.');
  if (typeof holdDays !== 'number' || !Number.isInteger(holdDays) || holdDays < 0 || holdDays > 60) {
    fail('"holdDays" deve ser um número inteiro de 0 a 60.');
  }
  const list = value['affiliates'];
  if (!Array.isArray(list)) fail('"affiliates" deve ser uma lista.');

  const affiliates: AffiliateConfig[] = [];
  const codes = new Set<string>();
  const planIds = new Set<string>();
  for (const raw of list) {
    if (!isRecord(raw)) fail('afiliado inválido.');
    const code = raw['code'];
    if (typeof code !== 'string' || !AFFILIATE_CODE.test(code)) fail(`código inválido: ${String(code)}.`);
    if (codes.has(code)) fail(`código repetido: ${code}.`);
    codes.add(code);
    const since = raw['since'];
    const until = raw['until'] ?? null;
    if (typeof since !== 'string' || !DAY.test(since)) fail(`afiliado ${code}: "since" deve ser AAAA-MM-DD.`);
    if (until !== null && (typeof until !== 'string' || !DAY.test(until) || until < since)) {
      fail(`afiliado ${code}: "until" deve ser null ou uma data AAAA-MM-DD a partir de "since".`);
    }
    const links = parseLinks(code, raw['links']);
    for (const cycles of Object.values(links)) {
      for (const link of Object.values(cycles)) {
        if (planIds.has(link.mpPlanId)) fail(`o plano ${link.mpPlanId} aparece duas vezes.`);
        planIds.add(link.mpPlanId);
      }
    }
    affiliates.push({ code, since, until, links });
  }
  return { commissionPercent: percent, holdDays, affiliates };
}

/** Texto estável do arquivo: afiliados em ordem de entrada, campos sempre na mesma ordem. */
export function serializeAffiliatesConfig(config: AffiliatesConfig): string {
  return serialize({
    _comentario: COMMENT,
    commissionPercent: config.commissionPercent,
    holdDays: config.holdDays,
    affiliates: config.affiliates.map((a) => ({ code: a.code, since: a.since, until: a.until, links: a.links })),
  });
}

export interface AffiliatesStore {
  read(): AffiliatesConfig;
  write(config: AffiliatesConfig): void;
}

export class FileAffiliatesStore implements AffiliatesStore {
  constructor(private readonly path: string) {}

  read(): AffiliatesConfig {
    if (!existsSync(this.path)) return DEFAULT_AFFILIATES;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      fail('não é um JSON válido.');
    }
    return parseAffiliatesConfig(value);
  }

  write(config: AffiliatesConfig): void {
    const text = serializeAffiliatesConfig(config);
    parseAffiliatesConfig(JSON.parse(text));
    writeFileSync(this.path, text);
  }
}

/** Em memória, para os testes. */
export class MemoryAffiliatesStore implements AffiliatesStore {
  config: AffiliatesConfig;
  writes = 0;
  constructor(initial: AffiliatesConfig = DEFAULT_AFFILIATES) {
    this.config = initial;
  }
  read(): AffiliatesConfig {
    return this.config;
  }
  write(config: AffiliatesConfig): void {
    this.config = parseAffiliatesConfig(JSON.parse(serializeAffiliatesConfig(config)));
    this.writes += 1;
  }
}

/** Liga cada plano de afiliado ao plano do app e ao código do afiliado. */
export function affiliateBindings(config: AffiliatesConfig): PlanBinding[] {
  const bindings: PlanBinding[] = [];
  for (const affiliate of config.affiliates) {
    for (const plan of PLANS) {
      for (const cycle of CYCLES) {
        const link = affiliate.links[plan]?.[cycle];
        if (link) bindings.push({ planId: link.mpPlanId, plan, cycle, affiliate: affiliate.code });
      }
    }
  }
  return bindings;
}

/** Dia de hoje no horário de Brasília (AAAA-MM-DD). */
export function brazilDay(at: Date | string): string {
  const time = typeof at === 'string' ? Date.parse(at) : at.getTime();
  return new Date(time - BRAZIL_OFFSET_MS).toISOString().slice(0, 10);
}

export function isActive(affiliate: AffiliateConfig, today: string): boolean {
  return affiliate.until === null || affiliate.until > today;
}

/** Lista pública (assinada pelo sync): só os afiliados que participam hoje. */
export function publicAffiliates(config: AffiliatesConfig, today: string): AffiliatesPayload {
  return {
    v: AFFILIATES_VERSION,
    affiliates: config.affiliates
      .filter((affiliate) => isActive(affiliate, today))
      .map((affiliate) => ({ code: affiliate.code, links: affiliate.links })),
  };
}
