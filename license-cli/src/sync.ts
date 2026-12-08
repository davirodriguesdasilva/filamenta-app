/**
 * Sincronização de licenças: consulta as assinaturas ativas no provedor de pagamentos e
 * emite ou renova o token de cada pagador.
 *
 * Regras:
 *  - idempotente: com as mesmas assinaturas, a segunda execução não grava nada;
 *  - falha segura: tudo é consultado ANTES de gravar; se qualquer consulta falhar, nenhum
 *    arquivo é alterado;
 *  - silenciosa: o relatório só tem contagens. E-mails, tokens e chaves nunca são impressos;
 *  - sem e-mails publicados: o arquivo e o token levam só o hash do e-mail do pagador;
 *  - assinatura cancelada ou pausada simplesmente deixa de ser renovada: a licença vence
 *    sozinha no fim do período pago;
 *  - licença revogada pelo dono (`revoke`) não é reemitida automaticamente;
 *  - a lista de afiliados ativos é assinada e publicada em licenses/affiliates.json, também só
 *    quando muda (a assinatura Ed25519 é determinística: mesmo conteúdo, mesmo token).
 */
import { createPublicKey, type KeyObject } from 'node:crypto';
import { ProviderError, type ActiveSubscription, type PaymentProvider } from './provider.js';
import type { LicenseStore } from './store.js';
import {
  AFFILIATES_VERSION,
  LICENSE_VERSION,
  licenseFileHash,
  loadPrivateKey,
  signAffiliates,
  signLicense,
  verifyLicense,
  type AffiliatesPayload,
  type LicensePayload,
  type LicensePlan,
} from './vendor/license-format.js';

export interface PlanBinding {
  /** Id do plano de assinatura no provedor de pagamentos. */
  planId: string;
  plan: LicensePlan;
  cycle: 'monthly' | 'yearly';
  /** Código do afiliado dono do plano (planos padrão não têm). */
  affiliate?: string;
}

export interface SyncDeps {
  provider: PaymentProvider;
  store: LicenseStore;
  /** Chave privada Ed25519 (base64 DER PKCS#8) ou já carregada. */
  privateKey: KeyObject | string;
  /** Sal público usado no nome dos arquivos (o mesmo embutido no app). */
  publicSalt: string;
  bindings: ReadonlyArray<PlanBinding>;
  now: () => Date;
  /** Dias de folga somados à data da próxima cobrança. */
  extraDays: number;
  newLicenseId: () => string;
  /** Lista pública de afiliados a assinar e publicar (omitida: o arquivo não é tocado). */
  affiliates?: AffiliatesPayload;
}

export interface SyncReport {
  plansChecked: number;
  activeSubscriptions: number;
  /** Licenças novas (pagador sem arquivo válido). */
  issued: number;
  /** Licenças reemitidas com nova validade ou novo plano. */
  renewed: number;
  /** Pagadores cuja licença já estava em dia. */
  unchanged: number;
  /** Assinaturas ativas ignoradas por falta de e-mail ou de data de cobrança. */
  incomplete: number;
  /** Pagadores com licença revogada: não reemitidas. */
  blockedByRevocation: number;
  /** Afiliados na lista publicada (null quando a lista não foi tratada). */
  affiliatesListed: number | null;
  /** A lista de afiliados mudou e foi gravada. */
  affiliatesUpdated: boolean;
}

export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncError';
  }
}

const DAY_MS = 86_400_000;
const PLAN_RANK: Record<LicensePlan, number> = { pro: 1, farm: 2 };

interface Wanted {
  /** Hash do e-mail do pagador: nome do arquivo e campo `emailHash` do token. */
  hash: string;
  plan: LicensePlan;
  expiresAt: string;
}

/** Validade da licença: data da próxima cobrança + dias de folga. */
export function expiryFor(nextPaymentAt: string, extraDays: number): string {
  const next = Date.parse(nextPaymentAt);
  if (Number.isNaN(next)) throw new SyncError('Data de próxima cobrança inválida.');
  return new Date(next + extraDays * DAY_MS).toISOString();
}

/** Entre duas assinaturas do mesmo pagador vale o plano maior; no empate, a validade maior. */
function better(a: Wanted, b: Wanted): Wanted {
  if (PLAN_RANK[a.plan] !== PLAN_RANK[b.plan]) return PLAN_RANK[a.plan] > PLAN_RANK[b.plan] ? a : b;
  return Date.parse(a.expiresAt) >= Date.parse(b.expiresAt) ? a : b;
}

/**
 * A licença publicada já atende? Sim quando é do mesmo plano e tem a mesma validade; ou
 * quando foi emitida à mão (cortesia) e cobre pelo menos o que a assinatura daria.
 */
function satisfies(current: LicensePayload, wanted: Wanted, providerName: string): boolean {
  if (current.emailHash !== wanted.hash) return false;
  // Datas comparadas como instantes: "2027-01-05" e "2027-01-05T00:00:00.000Z" são a mesma.
  const currentExpiry = Date.parse(current.expiresAt);
  const wantedExpiry = Date.parse(wanted.expiresAt);
  if (current.plan === wanted.plan && currentExpiry === wantedExpiry) return true;
  return (
    current.source !== providerName &&
    PLAN_RANK[current.plan] >= PLAN_RANK[wanted.plan] &&
    currentExpiry >= wantedExpiry
  );
}

export async function runSync(deps: SyncDeps): Promise<SyncReport> {
  const report: SyncReport = {
    plansChecked: 0,
    activeSubscriptions: 0,
    issued: 0,
    renewed: 0,
    unchanged: 0,
    incomplete: 0,
    blockedByRevocation: 0,
    affiliatesListed: null,
    affiliatesUpdated: false,
  };

  let privateKey: KeyObject;
  let publicKey: KeyObject;
  try {
    privateKey = typeof deps.privateKey === 'string' ? loadPrivateKey(deps.privateKey) : deps.privateKey;
    publicKey = createPublicKey(privateKey);
  } catch {
    // Não repassa o erro original: ele não deve levar nenhum pedaço da chave para o log.
    throw new SyncError('LICENSE_PRIVATE_KEY inválida: não foi possível carregar a chave.');
  }
  if (deps.publicSalt.trim() === '') throw new SyncError('Sal público das licenças não configurado.');

  const planIds = new Set<string>();
  for (const binding of deps.bindings) {
    if (binding.planId.trim() === '') throw new SyncError('Plano sem identificador no provedor.');
    if (planIds.has(binding.planId)) throw new SyncError('O mesmo plano do provedor aparece duas vezes.');
    planIds.add(binding.planId);
  }

  // 1. Consulta tudo antes de tocar em qualquer arquivo (falha segura).
  const active: Array<{ subscription: ActiveSubscription; plan: LicensePlan }> = [];
  for (const binding of deps.bindings) {
    let listing;
    try {
      listing = await deps.provider.listActiveSubscriptions(binding.planId);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(`${deps.provider.name}: falha inesperada ao listar assinaturas.`);
    }
    report.plansChecked += 1;
    report.incomplete += listing.incomplete;
    for (const subscription of listing.subscriptions) active.push({ subscription, plan: binding.plan });
  }
  report.activeSubscriptions = active.length;

  // 2. Um resultado por pagador. Daqui em diante o e-mail só existe como hash.
  const wantedByHash = new Map<string, Wanted>();
  for (const { subscription, plan } of active) {
    const hash = licenseFileHash(subscription.payerEmail, deps.publicSalt);
    const candidate: Wanted = { hash, plan, expiresAt: expiryFor(subscription.nextPaymentAt, deps.extraDays) };
    const previous = wantedByHash.get(hash);
    wantedByHash.set(hash, previous ? better(previous, candidate) : candidate);
  }

  // 3. Decide o que gravar. Ordem estável (pelo nome do arquivo) para commits previsíveis.
  const revoked = new Set(deps.store.readRevoked());
  const issuedAt = deps.now().toISOString();
  const pending: Array<{ hash: string; token: string }> = [];
  const entries = [...wantedByHash.values()].sort((a, b) => a.hash.localeCompare(b.hash));

  for (const wanted of entries) {
    const { hash } = wanted;
    const file = deps.store.read(hash);
    const verified = file ? verifyLicense(file.token, publicKey) : null;
    const current = verified?.ok ? verified.payload : null;

    if (current && revoked.has(current.licenseId)) {
      report.blockedByRevocation += 1;
      continue;
    }
    if (current && satisfies(current, wanted, deps.provider.name)) {
      report.unchanged += 1;
      continue;
    }
    const payload: LicensePayload = {
      v: LICENSE_VERSION,
      licenseId: deps.newLicenseId(),
      emailHash: hash,
      plan: wanted.plan,
      issuedAt,
      expiresAt: wanted.expiresAt,
      source: deps.provider.name,
    };
    pending.push({ hash, token: signLicense(payload, privateKey) });
    if (current) report.renewed += 1;
    else report.issued += 1;
  }

  // Lista de afiliados: assinada agora, gravada junto com as licenças.
  let affiliatesToken: string | null = null;
  if (deps.affiliates) {
    let token: string;
    try {
      token = signAffiliates(deps.affiliates, privateKey);
    } catch {
      throw new SyncError('Lista de afiliados inválida: confira config/affiliates.json.');
    }
    report.affiliatesListed = deps.affiliates.affiliates.length;
    if (deps.store.readAffiliates()?.token !== token) affiliatesToken = token;
  }

  // 4. Só agora grava.
  for (const { hash, token } of pending) deps.store.write(hash, { v: LICENSE_VERSION, token });
  if (affiliatesToken !== null) {
    deps.store.writeAffiliates({ v: AFFILIATES_VERSION, token: affiliatesToken });
    report.affiliatesUpdated = true;
  }
  return report;
}
