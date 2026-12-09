/**
 * Sincronização de licenças: consulta no provedor os pagamentos das assinaturas e emite,
 * renova ou revoga o token de cada pagador.
 *
 * Regras:
 *  - quem libera a licença é o pagamento aprovado. O período pago vai da aprovação até um
 *    ciclo depois (1 mês ou 12 meses). A situação da assinatura não decide nada: quem cancela
 *    ou pausa continua com o que já pagou, e quem está com a cobrança recusada não ganha
 *    mais prazo;
 *  - o token é curto: vale até o fim do período pago mais a folga, no máximo ROLLING_DAYS a
 *    partir de hoje, e é reemitido antes de vencer enquanto o período pago continuar. Assim
 *    um estorno deixa de valer em poucas semanas até num computador que não consulta a lista
 *    de revogadas;
 *  - pagamento estornado ou contestado revoga a licença na hora (revoked.json). Só essa
 *    prova revoga: assinatura que sumiu da listagem ou dado que faltou nunca tiram licença
 *    de ninguém, o token apenas deixa de ser renovado;
 *  - vínculos (config/links.json): o que um e-mail paga vale para a conta vinculada a ele;
 *  - idempotente: com os mesmos pagamentos, a segunda execução não grava nada;
 *  - falha segura: tudo é consultado ANTES de gravar; se qualquer consulta falhar, nenhum
 *    arquivo é alterado;
 *  - silenciosa: o relatório só tem contagens. E-mails, tokens e chaves nunca são impressos;
 *  - sem e-mails publicados: o arquivo e o token levam só o hash do e-mail do pagador;
 *  - licença revogada pelo dono (`revoke`) não é reemitida automaticamente;
 *  - a lista de afiliados ativos é assinada e publicada em licenses/affiliates.json, também só
 *    quando muda (a assinatura Ed25519 é determinística: mesmo conteúdo, mesmo token).
 */
import { createPublicKey, type KeyObject } from 'node:crypto';
import { ProviderError, type PaymentProvider, type ProviderListing, type SubscriptionPayment } from './provider.js';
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
  /** Dias de folga somados ao fim do período pago. */
  extraDays: number;
  newLicenseId: () => string;
  /** Lista pública de afiliados a assinar e publicar (omitida: o arquivo não é tocado). */
  affiliates?: AffiliatesPayload;
  /** Vínculos: hash do e-mail que paga → hash da conta que usa a licença. */
  links?: Readonly<Record<string, string>>;
}

export interface SyncReport {
  plansChecked: number;
  /** Assinaturas com a cobrança recorrente autorizada, com ou sem pagamento. */
  activeSubscriptions: number;
  /**
   * Assinaturas ativas sem período pago em aberto: a primeira cobrança ainda não entrou, a
   * cobrança foi recusada ou o pagamento foi estornado.
   */
  unpaidActive: number;
  /** Licenças novas (pagador sem arquivo válido). */
  issued: number;
  /** Licenças reemitidas com nova validade ou novo plano. */
  renewed: number;
  /** Pagadores cuja licença já estava em dia. */
  unchanged: number;
  /** Licenças revogadas nesta execução: pagamento estornado ou contestado, ou vínculo movido. */
  revoked: number;
  /** Assinaturas com período pago em aberto, mas sem o e-mail do pagador: ficaram sem licença. */
  incomplete: number;
  /** Pagadores com licença revogada pelo dono: não reemitidas. */
  blockedByRevocation: number;
  /** Assinaturas cujo pagamento veio do resumo da assinatura, por falta de fatura legível. */
  summaryFallbacks: number;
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
const HASH = /^[0-9a-f]{64}$/;

/**
 * Validade máxima de um token de assinatura, em dias. É o tempo que uma licença estornada
 * ainda funciona num computador sem internet (mais a tolerância do app).
 */
export const ROLLING_DAYS = 35;
/** O token é reemitido quando faltam menos dias que isto e o período pago vai além dele. */
export const REISSUE_AHEAD_DAYS = 28;

const CYCLE_MONTHS: Record<PlanBinding['cycle'], number> = { monthly: 1, yearly: 12 };

/** Soma meses de calendário, em UTC. Dia que não existe no mês de destino vira o último dia. */
export function addMonths(time: number, months: number): number {
  const date = new Date(time);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.getTime();
}

/** Validade do token: fim do período pago + folga, sem passar de ROLLING_DAYS a partir de agora. */
export function tokenExpiry(paidUntil: number, now: number, extraDays: number): number {
  return Math.min(paidUntil + extraDays * DAY_MS, now + ROLLING_DAYS * DAY_MS);
}

interface Coverage {
  /** Fim do período pago em aberto, ou null se nenhum pagamento vale hoje. */
  paidUntil: number | null;
  /** Há pagamento estornado ou contestado cujo período ainda estaria correndo. */
  reversed: boolean;
}

/** O que os pagamentos de uma assinatura garantem hoje. */
export function coverageOf(payments: ReadonlyArray<SubscriptionPayment>, months: number, now: number): Coverage {
  let paidUntil: number | null = null;
  let reversed = false;
  for (const payment of payments) {
    const approved = Date.parse(payment.approvedAt);
    if (Number.isNaN(approved)) throw new SyncError('Data de pagamento inválida.');
    const end = addMonths(approved, months);
    if (end <= now) continue; // esse pagamento já não cobre nada, valendo ou não
    if (payment.state === 'paid') paidUntil = Math.max(paidUntil ?? end, end);
    else reversed = true;
  }
  return { paidUntil, reversed };
}

interface Wanted {
  plan: LicensePlan;
  /** Fim do período pago. */
  paidUntil: number;
}

interface Payer {
  /** Melhor período pago entre as assinaturas do pagador, ou null. */
  wanted: Wanted | null;
  /** Alguma assinatura dele teve pagamento estornado ou contestado. */
  reversed: boolean;
}

/** Entre duas assinaturas do mesmo pagador vale o plano maior; no empate, o período mais longo. */
function better(a: Wanted, b: Wanted): Wanted {
  if (PLAN_RANK[a.plan] !== PLAN_RANK[b.plan]) return PLAN_RANK[a.plan] > PLAN_RANK[b.plan] ? a : b;
  return a.paidUntil >= b.paidUntil ? a : b;
}

interface Rules {
  now: number;
  extraDays: number;
  providerName: string;
}

/** A licença publicada já atende ao que o pagador tem direito hoje? */
function satisfies(current: LicensePayload, hash: string, wanted: Wanted, rules: Rules): boolean {
  if (current.emailHash !== hash) return false;
  // Datas comparadas como instantes: "2027-01-05" e "2027-01-05T00:00:00.000Z" são a mesma.
  const currentExpiry = Date.parse(current.expiresAt);
  const ceiling = wanted.paidUntil + rules.extraDays * DAY_MS;
  if (current.source !== rules.providerName) {
    // Emitida à mão (cortesia): fica enquanto cobrir pelo menos o que a assinatura daria agora.
    return (
      PLAN_RANK[current.plan] >= PLAN_RANK[wanted.plan] &&
      currentExpiry >= tokenExpiry(wanted.paidUntil, rules.now, rules.extraDays)
    );
  }
  if (currentExpiry <= rules.now) return false;
  // Plano maior ainda válido e sem prova de estorno: não é rebaixado antes de vencer.
  if (PLAN_RANK[current.plan] > PLAN_RANK[wanted.plan]) return true;
  if (current.plan !== wanted.plan) return false;
  return (
    Date.parse(current.paidUntil ?? '') === wanted.paidUntil &&
    currentExpiry >= Math.min(ceiling, rules.now + REISSUE_AHEAD_DAYS * DAY_MS)
  );
}

/** Confere o formato dos vínculos: hashes válidos, sem laço e sem cadeia. */
function checkLinks(links: Readonly<Record<string, string>>): void {
  for (const [payer, account] of Object.entries(links)) {
    if (!HASH.test(payer) || typeof account !== 'string' || !HASH.test(account) || payer === account) {
      throw new SyncError('Vínculo inválido em config/links.json.');
    }
    if (links[account] !== undefined) {
      throw new SyncError('Vínculo em cadeia em config/links.json: a conta de um vínculo não pode ser o pagador de outro.');
    }
  }
}

export async function runSync(deps: SyncDeps): Promise<SyncReport> {
  const report: SyncReport = {
    plansChecked: 0,
    activeSubscriptions: 0,
    unpaidActive: 0,
    issued: 0,
    renewed: 0,
    unchanged: 0,
    revoked: 0,
    incomplete: 0,
    blockedByRevocation: 0,
    summaryFallbacks: 0,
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
  const links = deps.links ?? {};
  checkLinks(links);

  const now = deps.now().getTime();
  const rules: Rules = { now, extraDays: deps.extraDays, providerName: deps.provider.name };

  // 1. Consulta tudo antes de tocar em qualquer arquivo (falha segura). Um resultado por
  //    pagador: daqui em diante o e-mail só existe como hash.
  const payers = new Map<string, Payer>();
  let paidActive = 0;
  for (const binding of deps.bindings) {
    const months = CYCLE_MONTHS[binding.cycle];
    // Pagamento aprovado antes disto não cobre mais nada (a folga cobre os meses de 31 dias).
    const since = new Date(now - (months * 31 + 2) * DAY_MS);
    let listing: ProviderListing;
    try {
      listing = await deps.provider.listPaidSubscriptions(binding.planId, since);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(`${deps.provider.name}: falha inesperada ao listar assinaturas.`);
    }
    report.plansChecked += 1;
    report.activeSubscriptions += listing.active;
    report.summaryFallbacks += listing.fromSummary;

    for (const subscription of listing.subscriptions) {
      const coverage = coverageOf(subscription.payments, months, now);
      if (subscription.active && coverage.paidUntil !== null) paidActive += 1;
      if (coverage.paidUntil === null && !coverage.reversed) continue;
      if (subscription.payerEmail === '') {
        // Sem e-mail não há como achar a licença; quem pagou e ficou sem ela entra na contagem.
        if (coverage.paidUntil !== null) report.incomplete += 1;
        continue;
      }
      const own = licenseFileHash(subscription.payerEmail, deps.publicSalt);
      const hash = links[own] ?? own;
      const payer = payers.get(hash) ?? { wanted: null, reversed: false };
      if (coverage.paidUntil !== null) {
        const candidate: Wanted = { plan: binding.plan, paidUntil: coverage.paidUntil };
        payer.wanted = payer.wanted ? better(payer.wanted, candidate) : candidate;
      }
      if (coverage.reversed) payer.reversed = true;
      payers.set(hash, payer);
    }
  }
  report.unpaidActive = Math.max(0, report.activeSubscriptions - paidActive);

  // 2. Decide o que gravar. Ordem estável (pelo nome do arquivo) para commits previsíveis.
  const revokedIds = new Set(deps.store.readRevoked());
  const issuedAt = new Date(now).toISOString();
  const toWrite: Array<{ hash: string; token: string }> = [];
  const toRevoke: string[] = [];
  const toRemove: string[] = [];

  const published = (hash: string): LicensePayload | null => {
    const file = deps.store.read(hash);
    const verified = file ? verifyLicense(file.token, publicKey) : null;
    return verified?.ok ? verified.payload : null;
  };
  /** Token do próprio provedor, deste hash, ainda válido e não revogado: o único que cai sozinho. */
  const isLive = (current: LicensePayload | null, hash: string): current is LicensePayload =>
    current !== null &&
    current.emailHash === hash &&
    current.source === deps.provider.name &&
    !revokedIds.has(current.licenseId) &&
    Date.parse(current.expiresAt) > now;

  for (const hash of [...payers.keys()].sort()) {
    const payer = payers.get(hash) as Payer;
    const current = published(hash);

    if (payer.wanted === null) {
      // Pagamento estornado e nenhum outro valendo: a licença sai.
      if (isLive(current, hash)) {
        toRevoke.push(current.licenseId);
        toRemove.push(hash);
        report.revoked += 1;
      }
      continue;
    }
    if (current && revokedIds.has(current.licenseId)) {
      report.blockedByRevocation += 1;
      continue;
    }
    const ceiling = payer.wanted.paidUntil + deps.extraDays * DAY_MS;
    const grantsTooMuch =
      isLive(current, hash) &&
      (PLAN_RANK[current.plan] > PLAN_RANK[payer.wanted.plan] || Date.parse(current.expiresAt) > ceiling);
    if (payer.reversed && grantsTooMuch) {
      // Houve estorno e a licença publicada dá mais do que o que continua pago: ela é
      // revogada e uma nova, do tamanho certo, entra no lugar.
      toRevoke.push((current as LicensePayload).licenseId);
      report.revoked += 1;
    } else if (current && satisfies(current, hash, payer.wanted, rules)) {
      report.unchanged += 1;
      continue;
    }
    const payload: LicensePayload = {
      v: LICENSE_VERSION,
      licenseId: deps.newLicenseId(),
      emailHash: hash,
      plan: payer.wanted.plan,
      issuedAt,
      expiresAt: new Date(tokenExpiry(payer.wanted.paidUntil, now, deps.extraDays)).toISOString(),
      source: deps.provider.name,
      paidUntil: new Date(payer.wanted.paidUntil).toISOString(),
    };
    toWrite.push({ hash, token: signLicense(payload, privateKey) });
    if (current) report.renewed += 1;
    else report.issued += 1;
  }

  // Vínculos: o que o e-mail de pagamento paga vale só para a conta vinculada. Uma licença do
  // provedor que ainda esteja publicada no hash de quem paga deixa de valer.
  for (const payerHash of Object.keys(links).sort()) {
    const current = published(payerHash);
    if (isLive(current, payerHash)) {
      toRevoke.push(current.licenseId);
      toRemove.push(payerHash);
      report.revoked += 1;
    }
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

  // 3. Só agora grava: primeiro as revogações, depois os arquivos.
  for (const licenseId of toRevoke) deps.store.addRevoked(licenseId);
  for (const hash of toRemove) deps.store.remove(hash);
  for (const { hash, token } of toWrite) deps.store.write(hash, { v: LICENSE_VERSION, token });
  if (affiliatesToken !== null) {
    deps.store.writeAffiliates({ v: AFFILIATES_VERSION, token: affiliatesToken });
    report.affiliatesUpdated = true;
  }
  return report;
}
