/**
 * Comandos do license-cli. Cada comando recebe as dependências por parâmetro (ambiente,
 * armazenamento, saída), o que permite testá-los sem tocar em disco, rede ou segredos reais.
 */
import { createPublicKey, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  affiliateBindings,
  brazilDay,
  publicAffiliates,
  type AffiliateConfig,
  type AffiliatesStore,
} from './affiliates.js';
import {
  collectCommissions,
  formatCents,
  isMonth,
  monthLabel,
  previousMonth,
  renderCsv,
  renderMarkdown,
  type CommissionReport,
} from './commissions.js';
import type { PlanSpec } from './config.js';
import type { LinksStore } from './links.js';
import { MercadoPagoProvider, PROVIDER_NAME } from './mercadopago.js';
import {
  ProviderError,
  type AffiliateProvider,
  type PaymentProvider,
  type PlanPayments,
  type PlanProvider,
} from './provider.js';
import { ReadOnlyStore, type LicenseStore } from './store.js';
import { runSync, type PlanBinding, type SyncReport } from './sync.js';
import {
  AFFILIATE_CODE,
  LICENSE_VERSION,
  generateLicenseKeyPair,
  licenseFileHash,
  loadPrivateKey,
  loadPublicKey,
  normalizeAffiliateCode,
  normalizeEmail,
  signLicense,
  verifyLicense,
  type LicensePayload,
  type LicensePlan,
} from './vendor/license-format.js';

/** Dias de folga somados ao fim do período pago (seção 12.3 da especificação). */
export const SYNC_EXTRA_DAYS = 3;

export interface CommandContext {
  env: Record<string, string | undefined>;
  store: LicenseStore;
  publicSalt: string;
  /** Chave pública configurada em config/app.json ('' se ainda não houver). */
  publicKey: string;
  bindings: PlanBinding[];
  /** Planos pagos de config/plans.json, com preço e o que já está preenchido. */
  plans: PlanSpec[];
  /** Endereço do site (config/app.json), base da página de volta depois da assinatura. */
  pagesBaseUrl: string;
  /** config/affiliates.json: regra da comissão e afiliados. */
  affiliates: AffiliatesStore;
  /** config/links.json: e-mail de pagamento → conta que usa a licença, só em hash. */
  links: LinksStore;
  now: () => Date;
  out: (line: string) => void;
  /** Provedor de pagamentos; por padrão o Mercado Pago com MP_ACCESS_TOKEN. */
  provider?: PaymentProvider;
  /** Provedor para os comandos de afiliados; por padrão o mesmo Mercado Pago. */
  affiliateProvider?: AffiliateProvider;
  /** Provedor para criar os planos padrão; por padrão o mesmo Mercado Pago. */
  planProvider?: PlanProvider;
  /** Grava um arquivo do relatório (padrão: disco, criando a pasta). */
  writeFile?: (path: string, content: string) => void;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export type Flags = Record<string, string | true>;

/** Separa "--chave valor" e "--chave=valor" dos argumentos posicionais. */
export function parseArgs(argv: ReadonlyArray<string>): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[arg.slice(2)] = next;
      i += 1;
    } else {
      flags[arg.slice(2)] = true;
    }
  }
  return { positional, flags };
}

function need(flags: Flags, name: string): string {
  const value = flags[name];
  if (typeof value !== 'string' || value.trim() === '') throw new UsageError(`Informe --${name}.`);
  return value.trim();
}

function privateKeyFrom(env: CommandContext['env']): string {
  const key = env['LICENSE_PRIVATE_KEY'];
  if (!key || key.trim() === '') {
    throw new UsageError('Defina a variável de ambiente LICENSE_PRIVATE_KEY (a chave nunca é passada por argumento).');
  }
  return key.trim();
}

/** Chave pública (SPKI) que forma par com a chave privada. */
function publicKeyOf(privateKey: string): Buffer {
  try {
    return createPublicKey(loadPrivateKey(privateKey)).export({ format: 'der', type: 'spki' });
  } catch {
    // Não repassa o erro original: ele não deve levar nenhum pedaço da chave para o log.
    throw new UsageError('LICENSE_PRIVATE_KEY inválida: não foi possível carregar a chave.');
  }
}

/** Chave pública embutida no app (config/app.json), ou null enquanto não for configurada. */
function configuredPublicKey(ctx: CommandContext): Buffer | null {
  const configured = ctx.publicKey.trim();
  if (configured === '') return null;
  try {
    return loadPublicKey(configured).export({ format: 'der', type: 'spki' });
  } catch {
    throw new UsageError('A chave pública de config/app.json ("licensePublicKey") é inválida.');
  }
}

/**
 * Chave privada para assinar licenças. Com a chave pública do app configurada, as duas
 * precisam formar um par: uma licença assinada com outra chave seria recusada por todas as
 * instalações, então nada é assinado (nem consultado no provedor) nesse caso.
 */
function signingKey(ctx: CommandContext): string {
  const privateKey = privateKeyFrom(ctx.env);
  const configured = configuredPublicKey(ctx);
  if (configured && !configured.equals(publicKeyOf(privateKey))) {
    throw new UsageError(
      'A LICENSE_PRIVATE_KEY não forma par com a chave pública de config/app.json: o app recusaria as licenças assinadas com ela.',
    );
  }
  return privateKey;
}

function mercadoPago(ctx: CommandContext): MercadoPagoProvider {
  const token = ctx.env['MP_ACCESS_TOKEN'];
  if (!token || token.trim() === '') throw new UsageError('Defina a variável de ambiente MP_ACCESS_TOKEN.');
  return new MercadoPagoProvider({ accessToken: token });
}

/** "cliente@example.com" → "c***@example.com": o suficiente para o dono reconhecer. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

function parsePlan(value: string): LicensePlan {
  if (value === 'pro' || value === 'farm') return value;
  throw new UsageError('O plano deve ser "pro" ou "farm".');
}

function parseDays(value: string): number {
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 3660) {
    throw new UsageError('--days deve ser um número inteiro de dias (1 a 3660).');
  }
  return days;
}

/** Sal público de config/app.json: entra no nome do arquivo e no hash que vai no token. */
function publicSaltOf(ctx: CommandContext): string {
  if (ctx.publicSalt.trim() === '') throw new UsageError('Sal público não configurado em config/app.json.');
  return ctx.publicSalt;
}

function parseEmail(value: string): string {
  const email = normalizeEmail(value);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UsageError('E-mail inválido.');
  return email;
}

/** Monta o payload. O token é público, então ele leva só o hash do e-mail. */
function buildPayload(ctx: CommandContext, flags: Flags): { payload: LicensePayload; email: string } {
  const email = parseEmail(need(flags, 'email'));
  const salt = publicSaltOf(ctx);
  const now = ctx.now();
  const payload: LicensePayload = {
    v: LICENSE_VERSION,
    licenseId: randomUUID(),
    emailHash: licenseFileHash(email, salt),
    plan: parsePlan(need(flags, 'plan')),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + parseDays(need(flags, 'days')) * 86_400_000).toISOString(),
    source: typeof flags['source'] === 'string' ? flags['source'] : 'manual',
  };
  return { payload, email };
}

/** Início do hash, o bastante para conferir de olho um arquivo em licenses/. */
function shortHash(hash: string): string {
  return `${hash.slice(0, 12)}…`;
}

/* ---------- keygen ---------- */

export interface KeygenDeps {
  /** Envia um segredo para o GitHub sem passá-lo por argumento nem pela tela. */
  setGithubSecret: (repo: string, name: string, value: string) => void;
  writeFile: (path: string, content: string) => void;
}

export const defaultKeygenDeps: KeygenDeps = {
  setGithubSecret(repo, name, value) {
    // O valor vai pela entrada padrão do `gh`: não aparece em argumentos, histórico ou logs.
    const result = spawnSync('gh', ['secret', 'set', name, '--repo', repo], { input: value, encoding: 'utf8' });
    if (result.error || result.status !== 0) {
      throw new Error('Não foi possível gravar o segredo com o "gh". Confira se o GitHub CLI está instalado e autenticado.');
    }
  },
  writeFile(path, content) {
    // "wx": nunca sobrescreve um arquivo existente (uma chave antiga não é perdida por engano).
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  },
};

/**
 * Gera o par de chaves. A chave PÚBLICA é sempre mostrada (vai para config/app.json do app).
 * A chave PRIVADA só sai por um caminho escolhido pelo dono:
 *   --github-secret dono/repositorio   grava direto nos Secrets do GitHub, sem exibir;
 *   --private-out caminho              grava num arquivo fora do repositório (para o cofre de senhas);
 *   --print-private                    mostra na tela (use só num terminal seu, nunca em CI).
 */
export function keygen(ctx: CommandContext, flags: Flags, deps: KeygenDeps = defaultKeygenDeps): void {
  const repo = typeof flags['github-secret'] === 'string' ? flags['github-secret'] : null;
  const outFile = typeof flags['private-out'] === 'string' ? flags['private-out'] : null;
  const print = flags['print-private'] === true;
  if (!repo && !outFile && !print) {
    throw new UsageError(
      'Escolha para onde vai a chave privada: --github-secret dono/repositorio, --private-out <arquivo fora do repositório> ou --print-private.',
    );
  }
  if (print && ctx.env['CI']) throw new UsageError('--print-private não pode ser usado em CI: o log é público.');

  const pair = generateLicenseKeyPair();
  if (outFile) {
    deps.writeFile(outFile, `${pair.privateKey}\n`);
    ctx.out(`Chave privada gravada em: ${outFile}`);
    ctx.out('Guarde o conteúdo no seu cofre de senhas e apague o arquivo.');
  }
  if (repo) {
    deps.setGithubSecret(repo, 'LICENSE_PRIVATE_KEY', pair.privateKey);
    ctx.out(`Segredo LICENSE_PRIVATE_KEY gravado em ${repo}.`);
  }
  if (print) {
    ctx.out('CHAVE PRIVADA (não compartilhe, não grave em repositório):');
    ctx.out(pair.privateKey);
  }
  ctx.out('Chave pública (cole em "licensePublicKey" no config/app.json do app):');
  ctx.out(pair.publicKey);
}

/* ---------- check-key ---------- */

/**
 * Confere se a LICENSE_PRIVATE_KEY forma par com a chave pública do app, sem mostrar nenhuma
 * das duas. O workflow de licenças roda isto a cada execução, mesmo sem o token do Mercado Pago.
 */
export function checkKey(ctx: CommandContext): void {
  if (!configuredPublicKey(ctx)) {
    throw new UsageError('Sem chave pública: preencha "licensePublicKey" em config/app.json.');
  }
  signingKey(ctx);
  ctx.out('A LICENSE_PRIVATE_KEY forma par com a chave pública de config/app.json.');
}

/* ---------- issue / publish / verify / revoke ---------- */

/** Emite um token avulso e o mostra (cortesias e testadores). */
export function issue(ctx: CommandContext, flags: Flags): string {
  const token = signLicense(buildPayload(ctx, flags).payload, signingKey(ctx));
  ctx.out(token);
  return token;
}

/**
 * Grava ou atualiza o arquivo do e-mail em `licenses/`. Com --token publica um token já
 * emitido; sem ele, emite um novo com --email, --plan e --days.
 */
export function publish(ctx: CommandContext, flags: Flags): string {
  publicSaltOf(ctx);
  let token: string;
  let hash: string;
  let who: string;
  if (typeof flags['token'] === 'string') {
    const publicKey = publicKeyFor(ctx);
    const result = verifyLicense(flags['token'], publicKey);
    if (!result.ok) throw new UsageError(`Token inválido (${result.reason}).`);
    token = flags['token'].trim();
    // O arquivo é o do e-mail para o qual o token foi emitido: o hash que ele traz.
    hash = result.payload.emailHash;
    who = `e-mail com hash ${shortHash(hash)}`;
  } else {
    const { payload, email } = buildPayload(ctx, flags);
    token = signLicense(payload, signingKey(ctx));
    hash = payload.emailHash;
    who = maskEmail(email);
  }
  ctx.store.write(hash, { v: LICENSE_VERSION, token });
  ctx.out(`Licença publicada em licenses/${hash}.json (${who}).`);
  ctx.out('Faça commit e push para o GitHub Pages publicar.');
  return hash;
}

/** Chave pública para conferir tokens: a configurada no app ou a derivada da chave privada. */
function publicKeyFor(ctx: CommandContext): string {
  const fromEnv = ctx.env['LICENSE_PUBLIC_KEY']?.trim();
  if (fromEnv) return fromEnv;
  if (ctx.publicKey.trim() !== '') return ctx.publicKey.trim();
  const privateKey = ctx.env['LICENSE_PRIVATE_KEY']?.trim();
  if (privateKey) return publicKeyOf(privateKey).toString('base64');
  throw new UsageError('Sem chave pública: preencha "licensePublicKey" em config/app.json ou defina LICENSE_PUBLIC_KEY.');
}

/**
 * Confere assinatura, validade e revogação. O token só traz o hash do e-mail; com --email,
 * confere também se ele foi emitido para esse e-mail.
 */
export function verify(ctx: CommandContext, token: string | undefined, flags: Flags = {}): boolean {
  if (!token) throw new UsageError('Uso: verify <token> [--email <e-mail>]');
  const email = 'email' in flags ? parseEmail(need(flags, 'email')) : null;
  const result = verifyLicense(token, publicKeyFor(ctx));
  if (!result.ok) {
    ctx.out(`INVÁLIDA: ${result.reason}`);
    return false;
  }
  const { payload } = result;
  const revoked = ctx.store.readRevoked().includes(payload.licenseId);
  const expired = Date.parse(payload.expiresAt) < ctx.now().getTime();
  const sameEmail = email === null || licenseFileHash(email, publicSaltOf(ctx)) === payload.emailHash;
  ctx.out(
    revoked
      ? 'REVOGADA'
      : !sameEmail
        ? 'DE OUTRO E-MAIL (assinatura confere)'
        : expired
          ? 'VENCIDA (assinatura confere)'
          : 'VÁLIDA',
  );
  ctx.out(`  licença:  ${payload.licenseId}`);
  ctx.out(`  plano:    ${payload.plan}`);
  ctx.out(
    email === null
      ? `  e-mail:   hash ${shortHash(payload.emailHash)} (use --email para conferir)`
      : `  e-mail:   ${maskEmail(email)} ${sameEmail ? 'confere' : 'NÃO confere'}`,
  );
  ctx.out(`  emitida:  ${payload.issuedAt}`);
  ctx.out(`  validade: ${payload.expiresAt}`);
  ctx.out(`  origem:   ${payload.source}`);
  return !revoked && !expired && sameEmail;
}

/** Licença publicada num hash, já conferida com a chave pública, ou null. */
function publishedAt(ctx: CommandContext, hash: string): LicensePayload | null {
  const file = ctx.store.read(hash);
  if (!file) return null;
  const result = verifyLicense(file.token, publicKeyFor(ctx));
  return result.ok ? result.payload : null;
}

/**
 * Revoga uma licença. Com --license-id, a do identificador; com --email, a que está publicada
 * para o e-mail (ou para a conta vinculada a ele). Revogar é definitivo: o app guarda os
 * identificadores revogados e não volta a aceitar aquela licença. Para devolver o acesso,
 * publique uma licença nova.
 */
export function revoke(ctx: CommandContext, flags: Flags): boolean {
  let id: string;
  if ('email' in flags) {
    const email = parseEmail(need(flags, 'email'));
    const own = licenseFileHash(email, publicSaltOf(ctx));
    const payload = publishedAt(ctx, ctx.links.read()[own] ?? own);
    if (!payload) throw new UsageError(`Não há licença publicada para ${maskEmail(email)}.`);
    id = payload.licenseId;
  } else {
    const value = flags['license-id'];
    if (typeof value !== 'string' || value.trim() === '') throw new UsageError('Informe --license-id ou --email.');
    id = value.trim();
  }
  const added = ctx.store.addRevoked(id);
  ctx.out(added ? `Licença ${id} incluída em licenses/revoked.json.` : `A licença ${id} já estava revogada.`);
  if (added) ctx.out('Faça commit e push para o GitHub Pages publicar.');
  return added;
}

/* ---------- list ---------- */

/**
 * Um arquivo de licenses/ conferido como o app confere. Com a situação "invalid" o app nunca
 * aceitaria o arquivo, e `problem` diz por quê.
 */
export type PublishedLicense =
  | { hash: string; state: 'valid' | 'expired' | 'revoked'; payload: LicensePayload; problem: null }
  | { hash: string; state: 'invalid'; payload: LicensePayload | null; problem: string };

/** Ordem em que a lista mostra as situações: o que vale primeiro. */
const STATE_ORDER: ReadonlyArray<PublishedLicense['state']> = ['valid', 'expired', 'revoked', 'invalid'];
const LIST_HEADER = ['arquivo', 'plano', 'origem', 'emitida', 'vale até', 'pago até', 'situação'];
/**
 * As licenças de assinatura são gravadas pela sincronização, no GitHub. Numa pasta que não foi
 * atualizada, elas faltam ou aparecem vencidas, mesmo com a renovação já publicada.
 */
const LIST_LOCAL_NOTE =
  'A lista vem da pasta licenses/ deste computador. Rode "git pull" antes, para trazer o que a sincronização publicou.';
const DAY_MS = 86_400_000;

/** "2027-12-10T03:00:00.000Z" → "10/12/2027", no horário de Brasília. */
function brazilDate(iso: string): string {
  const [year, month, day] = brazilDay(iso).split('-');
  return `${day}/${month}/${year}`;
}

/** As licenças do provedor de pagamentos aparecem como "assinatura"; as outras, como foram emitidas. */
function originOf(payload: LicensePayload): string {
  return payload.source === PROVIDER_NAME ? 'assinatura' : payload.source;
}

function inspectPublished(
  ctx: CommandContext,
  hash: string,
  publicKey: string,
  revoked: ReadonlySet<string>,
): PublishedLicense {
  const file = ctx.store.read(hash);
  if (!file) return { hash, state: 'invalid', payload: null, problem: 'arquivo ilegível' };
  const result = verifyLicense(file.token, publicKey);
  if (!result.ok) return { hash, state: 'invalid', payload: null, problem: result.reason };
  const { payload } = result;
  // O app procura o arquivo pelo hash do e-mail e recusa um token emitido para outro hash.
  if (payload.emailHash !== hash) {
    return { hash, state: 'invalid', payload, problem: 'token de outro e-mail' };
  }
  if (revoked.has(payload.licenseId)) return { hash, state: 'revoked', payload, problem: null };
  if (Date.parse(payload.expiresAt) < ctx.now().getTime()) {
    return { hash, state: 'expired', payload, problem: null };
  }
  return { hash, state: 'valid', payload, problem: null };
}

/**
 * A licença de assinatura é curta e o sync a renova sozinho: o que interessa nela é o "pago
 * até". Na emitida à mão, a validade é a data final, e a lista diz quanto falta.
 */
function validFor(payload: LicensePayload, now: number): string {
  if (payload.source === PROVIDER_NAME) return 'válida';
  const days = Math.ceil((Date.parse(payload.expiresAt) - now) / DAY_MS);
  return days <= 1 ? 'válida, vence em até 1 dia' : `válida, faltam ${days} dias`;
}

function listRow(license: PublishedLicense, now: number): string[] {
  const situation =
    license.state === 'invalid'
      ? `inválida (${license.problem})`
      : license.state === 'revoked'
        ? 'revogada'
        : license.state === 'expired'
          ? 'vencida'
          : validFor(license.payload, now);
  const { payload } = license;
  if (!payload) return [shortHash(license.hash), '-', '-', '-', '-', '-', situation];
  return [
    shortHash(license.hash),
    payload.plan,
    originOf(payload),
    brazilDate(payload.issuedAt),
    brazilDate(payload.expiresAt),
    payload.paidUntil === undefined ? '-' : brazilDate(payload.paidUntil),
    situation,
  ];
}

/** Colunas alinhadas pela célula mais larga de cada uma. */
function alignColumns(rows: ReadonlyArray<ReadonlyArray<string>>): string[] {
  // Toda linha tem as mesmas colunas do cabeçalho.
  const widths = LIST_HEADER.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ')}`.trimEnd());
}

function listSummary(licenses: ReadonlyArray<PublishedLicense>): string[] {
  const count = (state: PublishedLicense['state']): number =>
    licenses.filter((license) => license.state === state).length;
  const origins = new Map<string, number>();
  for (const license of licenses) {
    if (license.state !== 'valid') continue;
    const origin = originOf(license.payload);
    origins.set(origin, (origins.get(origin) ?? 0) + 1);
  }
  const byOrigin = [...origins]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([origin, total]) => `${origin}: ${total}`)
    .join(', ');
  return [
    `válidas:   ${count('valid')}${byOrigin === '' ? '' : ` (${byOrigin})`}`,
    `vencidas:  ${count('expired')}`,
    `revogadas: ${count('revoked')}`,
    `inválidas: ${count('invalid')}`,
  ];
}

/**
 * Mostra as licenças publicadas em licenses/: plano, origem, datas e situação de cada uma. Os
 * arquivos só trazem o hash do e-mail, então a lista não tem como dizer de quem é cada licença;
 * com --email, mostra só a desse e-mail (ou a da conta vinculada a ele). Não usa segredo
 * nenhum e não mostra nada que já não esteja nos arquivos públicos.
 */
export function list(ctx: CommandContext, flags: Flags = {}): PublishedLicense[] {
  const publicKey = publicKeyFor(ctx);
  const revoked = new Set(ctx.store.readRevoked());
  // No GitHub Actions a pasta acabou de ser baixada: o lembrete só serve fora de lá.
  const note = ctx.env['GITHUB_ACTIONS'] ? [] : [LIST_LOCAL_NOTE];
  let hashes = ctx.store.hashes();
  const single = 'email' in flags;
  if (single) {
    const email = parseEmail(need(flags, 'email'));
    const own = licenseFileHash(email, publicSaltOf(ctx));
    const hash = ctx.links.read()[own] ?? own;
    if (!hashes.includes(hash)) {
      ctx.out(`Nenhuma licença publicada para ${maskEmail(email)}.`);
      for (const line of note) ctx.out(line);
      return [];
    }
    hashes = [hash];
    ctx.out(`Licença publicada para ${maskEmail(email)}${hash === own ? '' : ', pela conta vinculada'}:`);
  } else if (hashes.length === 0) {
    ctx.out('Nenhuma licença publicada em licenses/.');
    for (const line of note) ctx.out(line);
    return [];
  } else {
    ctx.out(`Licenças publicadas: ${hashes.length}`);
  }

  const now = ctx.now().getTime();
  const expiry = (license: PublishedLicense): number =>
    license.payload ? Date.parse(license.payload.expiresAt) : 0;
  const licenses = hashes
    .map((hash) => inspectPublished(ctx, hash, publicKey, revoked))
    .sort(
      (a, b) =>
        STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) ||
        expiry(a) - expiry(b) ||
        a.hash.localeCompare(b.hash),
    );
  ctx.out('');
  for (const line of alignColumns([LIST_HEADER, ...licenses.map((license) => listRow(license, now))])) {
    ctx.out(line);
  }
  if (!single) {
    ctx.out('');
    for (const line of listSummary(licenses)) ctx.out(line);
  }
  for (const line of note) {
    ctx.out('');
    ctx.out(line);
  }
  return licenses;
}

/* ---------- link ---------- */

/**
 * Tira de cena a licença de assinatura publicada num hash que deixou de ter direito a ela:
 * revoga o identificador e apaga o arquivo. Licença emitida à mão (cortesia) não é tocada.
 */
function dropSubscriptionLicense(ctx: CommandContext, hash: string): void {
  const payload = publishedAt(ctx, hash);
  if (!payload || payload.source !== PROVIDER_NAME) return;
  ctx.store.addRevoked(payload.licenseId);
  ctx.store.remove(hash);
  ctx.out(`A licença publicada em licenses/${shortHash(hash)} foi revogada e o arquivo, apagado.`);
}

/**
 * Vincula o e-mail usado no pagamento à conta Google que o cliente usa no app: a licença
 * paga por aquele e-mail passa a ser publicada para a conta. É o caminho do atendimento para
 * quem pagou com um e-mail que não é conta Google. Só os hashes vão para config/links.json.
 * Com --remove, desfaz o vínculo do e-mail de pagamento.
 *
 * ANTES de vincular, confirme que o pedido veio de quem pagou: responda para o e-mail do
 * pagamento e espere a confirmação vinda dele (veja o README).
 */
export function link(ctx: CommandContext, flags: Flags): boolean {
  const salt = publicSaltOf(ctx);
  const payerEmail = parseEmail(need(flags, 'payer-email'));
  const payer = licenseFileHash(payerEmail, salt);
  const links = ctx.links.read();
  const previous = links[payer];

  if (flags['remove'] === true) {
    if (previous === undefined) {
      ctx.out(`O e-mail ${maskEmail(payerEmail)} não tem vínculo.`);
      return false;
    }
    delete links[payer];
    ctx.links.write(links);
    dropSubscriptionLicense(ctx, previous);
    ctx.out(`Vínculo de ${maskEmail(payerEmail)} desfeito em config/links.json.`);
    ctx.out('Faça commit e push. A próxima sincronização volta a publicar a licença no e-mail do pagamento.');
    return true;
  }

  const accountEmail = parseEmail(need(flags, 'account-email'));
  const account = licenseFileHash(accountEmail, salt);
  if (account === payer) throw new UsageError('Os dois e-mails são o mesmo: não há o que vincular.');
  if (previous === account) {
    ctx.out('Esse vínculo já existe.');
    return false;
  }
  if (links[account] !== undefined) {
    throw new UsageError('A conta informada é o e-mail de pagamento de outro vínculo. Desfaça aquele vínculo antes.');
  }
  if (Object.values(links).includes(payer)) {
    throw new UsageError('O e-mail de pagamento informado recebe a licença de outro vínculo. Desfaça aquele vínculo antes.');
  }
  links[payer] = account;
  ctx.links.write(links);
  // Vínculo trocado de conta: a conta antiga perde a licença agora.
  if (previous !== undefined) dropSubscriptionLicense(ctx, previous);
  ctx.out(`Vínculo gravado em config/links.json: o que ${maskEmail(payerEmail)} paga vale para ${maskEmail(accountEmail)}.`);
  ctx.out('Faça commit e push. A próxima sincronização publica a licença para a conta e revoga a do e-mail de pagamento.');
  return true;
}

/* ---------- sync ---------- */

export function formatReport(report: SyncReport): string[] {
  return [
    `planos consultados:          ${report.plansChecked}`,
    `assinaturas ativas:          ${report.activeSubscriptions}`,
    `  sem pagamento aprovado:    ${report.unpaidActive}`,
    `licenças novas:              ${report.issued}`,
    `licenças renovadas:          ${report.renewed}`,
    `sem mudança:                 ${report.unchanged}`,
    `revogadas (estorno/vínculo): ${report.revoked}`,
    `pagas sem e-mail:            ${report.incomplete}`,
    `bloqueadas por revogação:    ${report.blockedByRevocation}`,
    `lidas pelo resumo:           ${report.summaryFallbacks}`,
    `afiliados publicados:        ${report.affiliatesListed ?? '-'}${report.affiliatesUpdated ? ' (lista atualizada)' : ''}`,
  ];
}

export async function sync(ctx: CommandContext, flags: Flags): Promise<SyncReport | null> {
  if (ctx.bindings.length === 0) {
    ctx.out('Nenhum ID de plano do Mercado Pago em config/plans.json. Nada a sincronizar.');
    return null;
  }
  const privateKey = signingKey(ctx);
  const affiliates = ctx.affiliates.read();
  const links = ctx.links.read();
  const provider = ctx.provider ?? mercadoPago(ctx);
  const dryRun = flags['dry-run'] === true;
  const store = dryRun ? new ReadOnlyStore(ctx.store) : ctx.store;
  const report = await runSync({
    provider,
    store,
    privateKey,
    publicSalt: ctx.publicSalt,
    // Planos dos afiliados liberam a licença como os padrão, inclusive depois que o afiliado sai.
    bindings: [...ctx.bindings, ...affiliateBindings(affiliates)],
    now: ctx.now,
    extraDays: SYNC_EXTRA_DAYS,
    newLicenseId: randomUUID,
    affiliates: publicAffiliates(affiliates, brazilDay(ctx.now())),
    links,
  });
  if (dryRun) ctx.out('Simulação (--dry-run): nenhum arquivo foi gravado.');
  for (const line of formatReport(report)) ctx.out(line);
  const warn = (warning: string): void => {
    ctx.out(ctx.env['GITHUB_ACTIONS'] ? `::warning::${warning}` : `Aviso: ${warning}`);
  };
  if (report.activeSubscriptions === 0) {
    // Zero pode ser verdade (ninguém assinou ainda) ou sinal de que a API mudou. Como nenhuma
    // licença é renovada nesse caso, o aviso fica visível no resumo da execução.
    warn('Nenhuma assinatura ativa encontrada. Se há assinantes, confira os IDs dos planos e a API.');
  }
  if (report.incomplete > 0) {
    // Alguém pagou e ficou sem licença: não pode passar em silêncio.
    warn(
      `${report.incomplete} assinatura(s) com pagamento aprovado, mas sem o e-mail do pagador: a licença não foi emitida. Veja no painel do Mercado Pago quem pagou e publique a licença com "publish".`,
    );
  }
  if (report.summaryFallbacks > 0) {
    warn(
      `${report.summaryFallbacks} assinatura(s) sem pagamento legível nas faturas: valeu a data da última cobrança da própria assinatura. Um estorno dessas não é percebido sozinho; se devolver o dinheiro, use "revoke".`,
    );
  }
  return report;
}

/* ---------- afiliados ---------- */

function affiliateCode(flags: Flags): string {
  const code = normalizeAffiliateCode(need(flags, 'code'));
  if (!AFFILIATE_CODE.test(code)) {
    throw new UsageError('O código do afiliado deve ter de 3 a 20 letras ou números, sem espaços nem acentos.');
  }
  return code;
}

/**
 * Cadastra um afiliado: cria no Mercado Pago uma cópia de cada plano padrão (mesmo preço e
 * ciclo) e grava os planos dele em config/affiliates.json. O sync seguinte publica a lista
 * assinada que o app usa.
 */
export async function affiliateAdd(ctx: CommandContext, flags: Flags): Promise<AffiliateConfig> {
  const code = affiliateCode(flags);
  const config = ctx.affiliates.read();
  if (config.affiliates.some((affiliate) => affiliate.code === code)) {
    throw new UsageError(`O código ${code} já está cadastrado.`);
  }
  if (ctx.bindings.length === 0) {
    throw new UsageError('Preencha antes os IDs dos planos padrão (mpPlanId) em config/plans.json.');
  }
  const provider = ctx.affiliateProvider ?? mercadoPago(ctx);
  const links: AffiliateConfig['links'] = {};
  const created: string[] = [];
  try {
    for (const binding of ctx.bindings) {
      const copy = await provider.copyPlan(binding.planId, `afiliado:${code}`);
      created.push(copy.planId);
      links[binding.plan] = { ...links[binding.plan], [binding.cycle]: { url: copy.url, mpPlanId: copy.planId } };
    }
  } catch (error) {
    if (created.length > 0) {
      ctx.out(`Planos criados antes da falha (desative no painel do Mercado Pago): ${created.join(', ')}`);
    }
    throw error;
  }
  const affiliate: AffiliateConfig = { code, since: brazilDay(ctx.now()), until: null, links };
  ctx.affiliates.write({ ...config, affiliates: [...config.affiliates, affiliate] });
  ctx.out(
    `Afiliado ${code} cadastrado, com ${created.length} ${created.length === 1 ? 'plano' : 'planos'} no Mercado Pago.`,
  );
  ctx.out('O próximo sync publica a lista assinada; o app passa a aceitar o código depois disso.');
  return affiliate;
}

/**
 * Encerra a participação: o código sai da lista publicada (o app deixa de oferecer os planos
 * dele) e assinaturas novas deixam de gerar comissão. Quem já assinou continua com a licença.
 */
export function affiliateEnd(ctx: CommandContext, flags: Flags): boolean {
  const code = affiliateCode(flags);
  const config = ctx.affiliates.read();
  const affiliate = config.affiliates.find((candidate) => candidate.code === code);
  if (!affiliate) throw new UsageError(`Nenhum afiliado com o código ${code}.`);
  if (affiliate.until !== null) {
    ctx.out(`O afiliado ${code} já estava encerrado desde ${affiliate.until}.`);
    return false;
  }
  const today = brazilDay(ctx.now());
  ctx.affiliates.write({
    ...config,
    affiliates: config.affiliates.map((candidate) =>
      candidate.code === code ? { ...candidate, until: today < candidate.since ? candidate.since : today } : candidate,
    ),
  });
  ctx.out(`Afiliado ${code} encerrado a partir de hoje. As assinaturas já feitas continuam valendo.`);
  return true;
}

/* ---------- planos padrão ---------- */

/** Página do site para onde o cliente volta depois de assinar. */
export const THANKS_PAGE = 'obrigado.html';

const CYCLE_NAME = { monthly: 'mensal', yearly: 'anual' } as const;
const CYCLE_UNIT = { monthly: 'mês', yearly: 'ano' } as const;
const CYCLE_MONTHS = { monthly: 1, yearly: 12 } as const;

/**
 * Referência externa de um plano padrão: plano, ciclo e preço. Rodar de novo acha o plano já
 * criado por ela; com outro preço, a referência muda e o plano antigo não é reaproveitado.
 */
export function standardPlanReference(plan: LicensePlan, cycle: PlanSpec['cycle'], priceCents: number): string {
  return `filamenta:${plan}:${cycle}:${priceCents}`;
}

export interface StandardPlan {
  plan: LicensePlan;
  cycle: PlanSpec['cycle'];
  planId: string;
  url: string;
  /** configured: já estava em config/plans.json; found: já existia no Mercado Pago; created: criado agora. */
  origin: 'configured' | 'found' | 'created';
}

/** Endereço https do site, sem barra no fim. */
function siteBase(value: string): string {
  const base = value.trim().replace(/\/+$/, '');
  let parsed: URL | null;
  try {
    parsed = new URL(base);
  } catch {
    parsed = null;
  }
  if (parsed === null || parsed.protocol !== 'https:') {
    throw new UsageError('Preencha "pagesBaseUrl" em config/app.json com o endereço https do site.');
  }
  return base;
}

/**
 * Cria no Mercado Pago os planos padrão (Pro e Farm, mensal e anual) que ainda não têm ID em
 * config/plans.json: preço do app, cobrança no dia da assinatura e sem período grátis (o teste
 * é dado pelo app). Não grava nenhum arquivo: mostra os IDs e os links para copiar em
 * config/plans.json do repositório do app. Rodar de novo não duplica: um plano ativo com a
 * mesma referência externa é reaproveitado.
 */
export async function plansCreate(ctx: CommandContext, flags: Flags): Promise<StandardPlan[]> {
  const dryRun = flags['dry-run'] === true;
  const backUrl = `${siteBase(ctx.pagesBaseUrl)}/${THANKS_PAGE}`;
  if (ctx.plans.length === 0) throw new UsageError('Nenhum plano pago em config/plans.json.');
  const label = (spec: PlanSpec): string => `${spec.name} ${CYCLE_NAME[spec.cycle]}`;
  const specs = ctx.plans.map((spec) => {
    if (spec.priceCents === null) throw new UsageError(`Falta o preço do plano ${label(spec)} em config/plans.json.`);
    return { ...spec, priceCents: spec.priceCents };
  });

  const missing = specs.some((spec) => spec.planId === '');
  const provider = missing ? (ctx.planProvider ?? mercadoPago(ctx)) : null;
  const existing = provider ? await provider.listPlans() : [];
  if (dryRun) ctx.out('Simulação (--dry-run): nenhum plano será criado.');
  ctx.out(`Planos padrão no Mercado Pago (depois de assinar, o cliente volta para ${backUrl}):`);

  const result: StandardPlan[] = [];
  const created: string[] = [];
  try {
    for (const spec of specs) {
      const title = `${label(spec)} (${formatCents(spec.priceCents)} por ${CYCLE_UNIT[spec.cycle]})`;
      const entry = { plan: spec.plan, cycle: spec.cycle };
      if (spec.planId !== '') {
        result.push({ ...entry, planId: spec.planId, url: spec.url, origin: 'configured' });
        ctx.out(`  ${title}: já está em config/plans.json (${spec.planId}).`);
        continue;
      }
      const reference = standardPlanReference(spec.plan, spec.cycle, spec.priceCents);
      const matches = existing.filter((plan) => plan.reference === reference && plan.status === 'active');
      const [found, ...extra] = matches;
      if (found) {
        if (found.months !== CYCLE_MONTHS[spec.cycle] || found.amountCents !== spec.priceCents) {
          throw new UsageError(
            `O plano ${found.planId} tem a referência ${reference}, mas outro valor ou ciclo. Desative-o no painel do Mercado Pago e rode de novo.`,
          );
        }
        if (found.url === '') {
          throw new UsageError(
            `O plano ${found.planId} (${label(spec)}) já existe, mas o Mercado Pago não informou o link de assinatura dele.`,
          );
        }
        result.push({ ...entry, planId: found.planId, url: found.url, origin: 'found' });
        ctx.out(`  ${title}: já existia no Mercado Pago (${found.planId}).`);
        if (extra.length > 0) {
          ctx.out(`    Outros planos ativos iguais a este, para desativar no painel: ${extra.map((plan) => plan.planId).join(', ')}`);
        }
        continue;
      }
      if (dryRun || provider === null) {
        ctx.out(`  ${title}: seria criado.`);
        continue;
      }
      const plan = await provider.createPlan({
        reason: `Filamenta ${label(spec)}`,
        months: CYCLE_MONTHS[spec.cycle],
        amountCents: spec.priceCents,
        backUrl,
        reference,
      });
      created.push(plan.planId);
      result.push({ ...entry, planId: plan.planId, url: plan.url, origin: 'created' });
      ctx.out(`  ${title}: criado (${plan.planId}).`);
    }
  } catch (error) {
    if (created.length > 0) {
      ctx.out(`Planos criados antes da falha: ${created.join(', ')}. Rode de novo: eles são reaproveitados.`);
    }
    throw error;
  }

  if (result.length > 0) {
    const checkout: Record<string, Record<string, { url: string; mpPlanId: string }>> = {};
    for (const plan of result) {
      checkout[plan.plan] = { ...checkout[plan.plan], [plan.cycle]: { url: plan.url, mpPlanId: plan.planId } };
    }
    ctx.out('');
    ctx.out(
      'Copie cada bloco para o "checkout" do plano em config/plans.json do repositório do app e rode npm run sync:public:',
    );
    for (const line of JSON.stringify(checkout, null, 2).split('\n')) ctx.out(line);
  }
  return result;
}

/* ---------- meios de pagamento dos planos ---------- */

/** Os meios de pagamento dos termos de uso, os únicos que os planos devem aceitar. */
const TERMS_PAYMENTS = 'cartão de crédito e saldo do Mercado Pago';

export interface PlanPaymentsCheck {
  planId: string;
  /**
   * ok: já aceitava só os meios dos termos; limited: foi limitado agora; pending: seria
   * limitado (simulação); inactive: desativado no provedor, fica como está.
   */
  outcome: 'ok' | 'limited' | 'pending' | 'inactive';
}

/** "todos os meios" ou o que o provedor informa, para o dono comparar com o painel. */
function describePayments(payments: PlanPayments): string {
  const parts: string[] = [];
  if (payments.paymentTypes.length > 0) parts.push(`tipos ${payments.paymentTypes.join(', ')}`);
  if (payments.paymentMethods.length > 0) parts.push(`meios ${payments.paymentMethods.join(', ')}`);
  return parts.length > 0 ? parts.join('; ') : 'todos os meios';
}

/**
 * Confere os meios de pagamento de cada plano, os padrão de config/plans.json e os dos
 * afiliados (também os encerrados, porque o link deles continua funcionando), e deixa só com
 * cartão de crédito e saldo os que aceitam mais do que isso, como dizem os termos de uso.
 * Os planos criados pelo license-cli já nascem assim; este comando acerta os anteriores e os
 * mudados no painel. Rodar de novo não muda o que já está certo.
 */
export async function plansPayments(ctx: CommandContext, flags: Flags): Promise<PlanPaymentsCheck[]> {
  const dryRun = flags['dry-run'] === true;
  const targets = [...ctx.bindings, ...affiliateBindings(ctx.affiliates.read())].filter(
    (binding, index, all) => all.findIndex((other) => other.planId === binding.planId) === index,
  );
  if (targets.length === 0) {
    throw new UsageError('Nenhum plano com ID em config/plans.json nem em config/affiliates.json.');
  }
  const provider = ctx.planProvider ?? mercadoPago(ctx);
  const nameOf = (plan: LicensePlan): string => ctx.plans.find((spec) => spec.plan === plan)?.name ?? plan;
  if (dryRun) ctx.out('Simulação (--dry-run): nenhum plano será alterado.');
  ctx.out(`Meios de pagamento dos planos (os termos de uso aceitam ${TERMS_PAYMENTS}):`);

  const result: PlanPaymentsCheck[] = [];
  const limited: string[] = [];
  try {
    for (const target of targets) {
      const owner = target.affiliate ? `afiliado ${target.affiliate}, ` : '';
      const title = `${owner}${nameOf(target.plan)} ${CYCLE_NAME[target.cycle]} (${target.planId})`;
      const current = await provider.planPayments(target.planId);
      if (current.status !== '' && current.status !== 'active') {
        result.push({ planId: target.planId, outcome: 'inactive' });
        ctx.out(`  ${title}: desativado no Mercado Pago (${current.status}), fica como está.`);
        continue;
      }
      if (current.restricted) {
        result.push({ planId: target.planId, outcome: 'ok' });
        ctx.out(`  ${title}: já aceita só ${TERMS_PAYMENTS}.`);
        continue;
      }
      const before = describePayments(current);
      if (dryRun) {
        result.push({ planId: target.planId, outcome: 'pending' });
        ctx.out(`  ${title}: seria limitado a ${TERMS_PAYMENTS} (hoje aceita ${before}).`);
        continue;
      }
      const after = await provider.restrictPayments(target.planId);
      if (!after.restricted) {
        throw new ProviderError(
          `O Mercado Pago aceitou a mudança do plano ${target.planId}, mas ele continua aceitando ${describePayments(after)}. Confira o link de assinatura dele.`,
        );
      }
      limited.push(target.planId);
      result.push({ planId: target.planId, outcome: 'limited' });
      ctx.out(`  ${title}: limitado a ${TERMS_PAYMENTS} (antes aceitava ${before}).`);
    }
  } catch (error) {
    if (limited.length > 0) {
      ctx.out(`Planos limitados antes da falha: ${limited.join(', ')}. Rode de novo: os que já estão certos não mudam.`);
    }
    throw error;
  }

  const count = (outcome: PlanPaymentsCheck['outcome']): number =>
    result.filter((check) => check.outcome === outcome).length;
  const parts = [`Planos conferidos: ${result.length}`, `já certos: ${count('ok')}`];
  parts.push(dryRun ? `seriam limitados: ${count('pending')}` : `limitados agora: ${count('limited')}`);
  if (count('inactive') > 0) parts.push(`desativados: ${count('inactive')}`);
  ctx.out(`${parts.join('; ')}.`);
  return result;
}

/**
 * Relatório mensal de comissões (Markdown e CSV). Mostra quanto cada afiliado vendeu: rode só
 * no repositório privado, nunca num workflow do repositório público.
 */
export async function commissions(ctx: CommandContext, flags: Flags): Promise<CommissionReport> {
  const month = typeof flags['month'] === 'string' ? flags['month'].trim() : previousMonth(ctx.now());
  if (!isMonth(month)) throw new UsageError('Informe o mês como AAAA-MM, por exemplo 2027-01.');
  const outDir = typeof flags['out'] === 'string' ? flags['out'] : '.';
  const config = ctx.affiliates.read();
  const provider = ctx.affiliateProvider ?? mercadoPago(ctx);
  const report = await collectCommissions({
    provider,
    bindings: [...ctx.bindings, ...affiliateBindings(config)],
    config,
    month,
    now: ctx.now(),
  });
  const write =
    ctx.writeFile ??
    ((path: string, content: string) => {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(path, content);
    });
  const base = join(outDir, `comissoes-${month}`);
  write(`${base}.md`, renderMarkdown(report));
  write(`${base}.csv`, renderCsv(report));

  const released = report.totals.reduce((sum, total) => sum + total.releasedCents, 0);
  const waiting = report.totals.reduce((sum, total) => sum + total.waitingCents, 0);
  ctx.out(`Comissões de ${monthLabel(month)}:`);
  ctx.out(`  clientes novos:          ${report.lines.length}`);
  ctx.out(`  a pagar:                 ${formatCents(released)}`);
  ctx.out(`  aguardando os 7 dias:    ${formatCents(waiting)}`);
  ctx.out(`  estornos para conferir:  ${report.reversals.length}`);
  ctx.out(`Relatório em ${base}.md e ${base}.csv`);
  return report;
}

export const HELP = `license-cli — licenças do Filamenta

Comandos:
  keygen  --github-secret dono/repo | --private-out <arquivo> | --print-private
          Gera o par de chaves Ed25519. A chave privada nunca é gravada no repositório.
  issue   --email <e-mail> --plan pro|farm --days <n> [--source cortesia]
          Emite um token avulso e mostra na tela.
  verify  <token> [--email <e-mail>]
          Confere assinatura, validade e revogação de um token. O token só traz o hash do
          e-mail; com --email, confere também se ele é desse e-mail.
  publish --email <e-mail> --plan pro|farm --days <n>   (ou --token <token>)
          Grava ou atualiza o arquivo do e-mail em licenses/.
  revoke  --license-id <id>   (ou --email <e-mail>)
          Inclui a licença em licenses/revoked.json. Com --email, revoga a que está publicada
          para o e-mail. É definitivo: para devolver o acesso, publique uma licença nova.
  list    [--email <e-mail>]
          Mostra as licenças publicadas em licenses/: plano, origem, datas e situação de cada
          uma. Os arquivos só trazem o hash do e-mail; com --email, mostra só a desse e-mail.
  link    --payer-email <e-mail do pagamento> --account-email <conta Google do app>
          Atendimento: faz a licença paga por um e-mail valer para outra conta Google. Só os
          hashes vão para config/links.json. Com --remove no lugar de --account-email, desfaz.
  sync    [--dry-run]
          Consulta os pagamentos no Mercado Pago e emite, renova ou revoga as licenças em lote.
  check-key
          Confere se a LICENSE_PRIVATE_KEY forma par com a chave pública do app.
  affiliate-add --code <CODIGO>
          Cadastra um afiliado: copia cada plano padrão no Mercado Pago (mesmo preço) e grava
          os planos dele em config/affiliates.json. O sync seguinte publica a lista assinada.
  affiliate-end --code <CODIGO>
          Encerra o afiliado: o código sai da lista e assinaturas novas não geram comissão.
  commissions [--month AAAA-MM] [--out <pasta>]
          Relatório de comissões do mês (padrão: o mês passado), em Markdown e CSV. Mostra as
          vendas de cada afiliado: rode só no repositório privado.
  plans-create [--dry-run]
          Cria no Mercado Pago os planos padrão (Pro e Farm, mensal e anual) que ainda não têm
          ID em config/plans.json e mostra os IDs e os links. Rodar de novo não duplica.
  plans-payments [--dry-run]
          Deixa os planos (padrão e de afiliados) só com cartão de crédito e saldo do Mercado
          Pago, como dizem os termos de uso. Os que já estão assim não mudam.

Variáveis de ambiente: LICENSE_PRIVATE_KEY (issue, publish, sync, check-key) e MP_ACCESS_TOKEN
(sync, affiliate-add, commissions, plans-create, plans-payments). O list, o link e o revoke não
usam segredo nenhum.
Os comandos que assinam recusam uma chave privada que não forme par com a chave pública do app.
`;
