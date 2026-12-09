// ARQUIVO GERADO por scripts/sync-public-repo.mjs no repositório do app. Não edite aqui.
// Origem: packages/shared/src/license-format/index.ts

/**
 * Formato e verificação do token de licença (seção 12.1).
 *
 *   token = base64url(payload JSON) + "." + base64url(assinatura Ed25519)
 *
 * A assinatura cobre exatamente os bytes do primeiro segmento. Este módulo usa o `crypto` do
 * Node: é importado pelo processo principal do app e pelo license-cli, nunca pelo renderer.
 *
 * Os arquivos de licença ficam num repositório público, e o payload é só base64: qualquer um
 * consegue lê-lo. Por isso o token leva o HASH do e-mail (o mesmo que dá nome ao arquivo),
 * nunca o e-mail. A especificação previa o campo `email`; o hash mantém a mesma regra de
 * aceite (seção 12.2) sem publicar a lista de clientes.
 *
 * Como o token é público, ele só vale no app de quem prova ser o dono do e-mail: a conta Google
 * conectada ou um e-mail de pagamento confirmado pelo Google. Por isso também a validade é
 * curta: a licença de um plano pago é reemitida a cada poucos dias enquanto o pagamento estiver
 * em dia (`expiresAt`), e o fim do período pago vai à parte, só para exibir (`paidUntil`).
 * Um estorno deixa de valer em semanas mesmo num app que nunca mais baixe a lista de revogadas.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';

export const LICENSE_VERSION = 1;

export type LicensePlan = 'pro' | 'farm';

export interface LicensePayload {
  v: number;
  licenseId: string;
  /** Hash do e-mail do pagador (`licenseFileHash`): 64 caracteres hexadecimais. */
  emailHash: string;
  plan: LicensePlan;
  /** ISO 8601 (UTC). */
  issuedAt: string;
  /** Até quando ESTE token vale. Nas assinaturas é curto: o sync reemite antes de vencer. */
  expiresAt: string;
  /** Origem: "mercadopago", "cortesia", "manual"... */
  source: string;
  /**
   * Fim do período já pago (ISO 8601), só para mostrar ao cliente. Ausente nas licenças
   * emitidas à mão, em que a validade do token é a própria data final.
   */
  paidUntil?: string;
}

export type VerifyFailure =
  'MALFORMED' | 'BAD_SIGNATURE' | 'UNSUPPORTED_VERSION' | 'INVALID_PAYLOAD' | 'NO_PUBLIC_KEY';

export type VerifyResult =
  { ok: true; payload: LicensePayload } | { ok: false; reason: VerifyFailure };

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

/**
 * Forma do e-mail que entra no hash da licença. No Gmail, os pontos e o que vem depois de "+"
 * não mudam a conta: "joao.silva+loja@gmail.com" e "joaosilva@gmail.com" são a mesma caixa, e
 * "googlemail.com" é o mesmo domínio. Sem esta regra, quem digita o endereço de um jeito no
 * pagamento e tem a conta escrita de outro ficaria sem a licença. Nos outros domínios (inclusive
 * contas de trabalho no Google), só maiúsculas e espaços são ignorados.
 */
export function canonicalEmail(email: string): string {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || !GMAIL_DOMAINS.has(normalized.slice(at + 1))) return normalized;
  const local = (normalized.slice(0, at).split('+')[0] ?? '').replaceAll('.', '');
  return local === '' ? normalized : `${local}@gmail.com`;
}

function toBase64Url(data: Buffer): string {
  return data.toString('base64url');
}

function fromBase64Url(text: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  return Buffer.from(text, 'base64url');
}

/** Gera um par Ed25519. Chaves em base64 (DER): pública em SPKI, privada em PKCS#8. */
export function generateLicenseKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  };
}

export function loadPublicKey(base64Der: string): KeyObject {
  return createPublicKey({
    key: Buffer.from(base64Der.trim(), 'base64'),
    format: 'der',
    type: 'spki',
  });
}

export function loadPrivateKey(base64Der: string): KeyObject {
  return createPrivateKey({
    key: Buffer.from(base64Der.trim(), 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
}

const EMAIL_HASH = /^[0-9a-f]{64}$/;

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

export function isValidPayload(value: unknown): value is LicensePayload {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p['v'] === 'number' &&
    typeof p['licenseId'] === 'string' &&
    p['licenseId'].length > 0 &&
    typeof p['emailHash'] === 'string' &&
    EMAIL_HASH.test(p['emailHash']) &&
    (p['plan'] === 'pro' || p['plan'] === 'farm') &&
    isIsoDate(p['issuedAt']) &&
    isIsoDate(p['expiresAt']) &&
    typeof p['source'] === 'string' &&
    (p['paidUntil'] === undefined || isIsoDate(p['paidUntil']))
  );
}

/** Assina um payload e devolve o token. */
export function signLicense(payload: LicensePayload, privateKey: KeyObject | string): string {
  // Só os campos conhecidos entram no token: nada além do que está aqui fica público.
  const normalized: LicensePayload = {
    v: payload.v,
    licenseId: payload.licenseId,
    emailHash: payload.emailHash,
    plan: payload.plan,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    source: payload.source,
    ...(payload.paidUntil === undefined ? {} : { paidUntil: payload.paidUntil }),
  };
  if (!isValidPayload(normalized)) throw new Error('Payload de licença inválido');
  const key = typeof privateKey === 'string' ? loadPrivateKey(privateKey) : privateKey;
  const body = toBase64Url(Buffer.from(JSON.stringify(normalized), 'utf8'));
  const signature = cryptoSign(null, Buffer.from(body, 'ascii'), key);
  return `${body}.${toBase64Url(signature)}`;
}

/** Lê o payload sem conferir a assinatura (uso interno e diagnóstico). */
export function decodeLicense(token: string): LicensePayload | null {
  const parts = token.trim().split('.');
  if (parts.length !== 2) return null;
  const body = fromBase64Url(parts[0]);
  if (!body) return null;
  try {
    const payload: unknown = JSON.parse(body.toString('utf8'));
    return isValidPayload(payload) ? payload : null;
  } catch {
    return null;
  }
}

type Signed<T> = { ok: true; payload: T } | { ok: false; reason: VerifyFailure };

/**
 * Conferência comum aos dois documentos assinados (licença e lista de afiliados): formato,
 * assinatura sobre `message(primeiro segmento)`, payload e versão.
 */
function verifySigned<T extends { v: number }>(
  token: string,
  publicKey: KeyObject | string,
  message: (body: string) => Buffer,
  isValid: (value: unknown) => value is T,
  version: number,
): Signed<T> {
  const parts = token.trim().split('.');
  if (parts.length !== 2) return { ok: false, reason: 'MALFORMED' };
  const body = fromBase64Url(parts[0]);
  const signature = fromBase64Url(parts[1]);
  if (!body || !signature) return { ok: false, reason: 'MALFORMED' };

  let key: KeyObject;
  try {
    if (typeof publicKey === 'string') {
      if (publicKey.trim() === '') return { ok: false, reason: 'NO_PUBLIC_KEY' };
      key = loadPublicKey(publicKey);
    } else {
      key = publicKey;
    }
  } catch {
    return { ok: false, reason: 'NO_PUBLIC_KEY' };
  }

  let valid: boolean;
  try {
    valid = cryptoVerify(null, message(parts[0]), key, signature);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'BAD_SIGNATURE' };

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false, reason: 'INVALID_PAYLOAD' };
  }
  if (!isValid(payload)) return { ok: false, reason: 'INVALID_PAYLOAD' };
  if (payload.v !== version) return { ok: false, reason: 'UNSUPPORTED_VERSION' };
  return { ok: true, payload };
}

/** Confere formato e assinatura. Não avalia validade, e-mail nem revogação. */
export function verifyLicense(token: string, publicKey: KeyObject | string): VerifyResult {
  return verifySigned(
    token,
    publicKey,
    (body) => Buffer.from(body, 'ascii'),
    isValidPayload,
    LICENSE_VERSION,
  );
}

/**
 * Hash do e-mail: sha256(email + ":" + SALT_PUBLICO), em hexadecimal, com o e-mail na forma
 * de `canonicalEmail`. É o nome do arquivo publicado e o campo `emailHash` do token.
 */
export function licenseFileHash(email: string, publicSalt: string): string {
  return createHash('sha256')
    .update(`${canonicalEmail(email)}:${publicSalt}`, 'utf8')
    .digest('hex');
}

/** Conteúdo de `licenses/<hash>.json`. */
export interface LicenseFile {
  v: number;
  token: string;
}

/** Conteúdo de `licenses/revoked.json`. */
export interface RevokedFile {
  revoked: string[];
}

export function parseLicenseFile(value: unknown): LicenseFile | null {
  if (typeof value !== 'object' || value === null) return null;
  const f = value as Record<string, unknown>;
  if (typeof f['token'] !== 'string' || f['token'].length === 0) return null;
  return { v: typeof f['v'] === 'number' ? f['v'] : LICENSE_VERSION, token: f['token'] };
}

export function parseRevokedFile(value: unknown): RevokedFile {
  if (typeof value !== 'object' || value === null) return { revoked: [] };
  const list = (value as Record<string, unknown>)['revoked'];
  if (!Array.isArray(list)) return { revoked: [] };
  return { revoked: list.filter((x): x is string => typeof x === 'string') };
}

export type AcceptFailure = VerifyFailure | 'EMAIL_MISMATCH' | 'REVOKED';

export type AcceptResult =
  { ok: true; payload: LicensePayload } | { ok: false; reason: AcceptFailure };

/** Hashes (`licenseFileHash`) dos e-mails informados, sem vazios nem repetidos. */
export function emailHashes(
  emails: ReadonlyArray<string | null | undefined>,
  publicSalt: string,
): string[] {
  const valid = emails.filter((e): e is string => typeof e === 'string' && e.trim() !== '');
  return [...new Set(valid.map((email) => licenseFileHash(email, publicSalt)))];
}

/**
 * Regra de aceite do app (seção 12.2): assinatura válida, não revogada e e-mail igual ao da
 * conta Google ou ao "e-mail de pagamento" confirmado. Como o token só traz o hash do e-mail,
 * a comparação é entre hashes (veja `emailHashes`). A validade é avaliada à parte, porque
 * uma licença vencida ainda conta para o período de tolerância.
 */
export function acceptLicense(
  token: string,
  publicKey: KeyObject | string,
  allowedEmailHashes: ReadonlyArray<string>,
  revokedIds: ReadonlyArray<string> = [],
): AcceptResult {
  const result = verifyLicense(token, publicKey);
  if (!result.ok) return result;
  if (revokedIds.includes(result.payload.licenseId)) return { ok: false, reason: 'REVOKED' };
  if (!allowedEmailHashes.includes(result.payload.emailHash)) {
    return { ok: false, reason: 'EMAIL_MISMATCH' };
  }
  return result;
}

/* ---------- Lista de afiliados ---------- */

/**
 * Lista pública dos afiliados ativos, com os links de assinatura de cada um. Fica em
 * `licenses/affiliates.json` como `{ v, token }`, assinada com a MESMA chave das licenças. O
 * app só abre o link de pagamento de um afiliado quando a assinatura confere: quem conseguisse
 * editar o arquivo publicado não conseguiria trocar o destino do pagamento.
 *
 *   token = base64url(payload JSON) + "." + base64url(assinatura Ed25519)
 *
 * A assinatura cobre AFFILIATES_CONTEXT seguido do primeiro segmento. O prefixo separa os dois
 * usos da chave: uma assinatura de licença nunca vale como lista de afiliados, e vice-versa.
 */
export const AFFILIATES_VERSION = 1;
const AFFILIATES_CONTEXT = 'filamenta/afiliados/v1:';

export type AffiliateCycle = 'monthly' | 'yearly';

export interface AffiliateLink {
  /** Link de assinatura do plano do afiliado no Mercado Pago. */
  url: string;
  /** ID do plano no Mercado Pago (preapproval_plan_id): o mesmo que está no link. */
  mpPlanId: string;
}

export interface AffiliateEntry {
  /** Código que o cliente digita no app: 3 a 20 letras maiúsculas ou números. */
  code: string;
  links: Partial<Record<LicensePlan, Partial<Record<AffiliateCycle, AffiliateLink>>>>;
}

export interface AffiliatesPayload {
  v: number;
  affiliates: AffiliateEntry[];
}

export const AFFILIATE_CODE = /^[A-Z0-9]{3,20}$/;

/** " joao " → "JOAO". Não valida: confira com AFFILIATE_CODE. */
export function normalizeAffiliateCode(code: string): string {
  return code.trim().toUpperCase();
}

const LICENSE_PLANS: LicensePlan[] = ['pro', 'farm'];
const AFFILIATE_CYCLES: AffiliateCycle[] = ['monthly', 'yearly'];
const MP_CHECKOUT_HOSTS = new Set(['www.mercadopago.com.br', 'mercadopago.com.br']);
const MP_PLAN_ID = /^[A-Za-z0-9]{1,64}$/;

/** true se o link é https, do Mercado Pago e leva ao plano informado. */
export function isMercadoPagoPlanLink(url: string, mpPlanId: string): boolean {
  if (!MP_PLAN_ID.test(mpPlanId)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.port === '' &&
    MP_CHECKOUT_HOSTS.has(parsed.hostname) &&
    parsed.searchParams.get('preapproval_plan_id') === mpPlanId
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidAffiliateEntry(value: unknown): value is AffiliateEntry {
  if (!isRecord(value)) return false;
  if (typeof value['code'] !== 'string' || !AFFILIATE_CODE.test(value['code'])) return false;
  const links = value['links'];
  if (!isRecord(links)) return false;
  for (const [plan, cycles] of Object.entries(links)) {
    if (!(LICENSE_PLANS as string[]).includes(plan) || !isRecord(cycles)) return false;
    for (const [cycle, link] of Object.entries(cycles)) {
      if (!(AFFILIATE_CYCLES as string[]).includes(cycle) || !isRecord(link)) return false;
      const url = link['url'];
      const mpPlanId = link['mpPlanId'];
      if (typeof url !== 'string' || typeof mpPlanId !== 'string') return false;
      if (!isMercadoPagoPlanLink(url, mpPlanId)) return false;
    }
  }
  return true;
}

export function isValidAffiliatesPayload(value: unknown): value is AffiliatesPayload {
  if (!isRecord(value) || typeof value['v'] !== 'number') return false;
  const list = value['affiliates'];
  if (!Array.isArray(list) || !list.every(isValidAffiliateEntry)) return false;
  const codes = (list as AffiliateEntry[]).map((entry) => entry.code);
  return new Set(codes).size === codes.length;
}

/** Só os campos conhecidos, em ordem estável: o mesmo conteúdo gera sempre o mesmo token. */
function normalizeAffiliates(payload: AffiliatesPayload): AffiliatesPayload {
  const affiliates = payload.affiliates.map((entry) => {
    const links: AffiliateEntry['links'] = {};
    for (const plan of LICENSE_PLANS) {
      const kept: Partial<Record<AffiliateCycle, AffiliateLink>> = {};
      for (const cycle of AFFILIATE_CYCLES) {
        const link = entry.links[plan]?.[cycle];
        if (link) kept[cycle] = { url: link.url, mpPlanId: link.mpPlanId };
      }
      if (Object.keys(kept).length > 0) links[plan] = kept;
    }
    return { code: entry.code, links };
  });
  affiliates.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return { v: payload.v, affiliates };
}

function affiliatesMessage(body: string): Buffer {
  return Buffer.from(`${AFFILIATES_CONTEXT}${body}`, 'ascii');
}

/** Assina a lista de afiliados e devolve o token. */
export function signAffiliates(payload: AffiliatesPayload, privateKey: KeyObject | string): string {
  const normalized = normalizeAffiliates(payload);
  if (!isValidAffiliatesPayload(normalized)) throw new Error('Lista de afiliados inválida');
  const key = typeof privateKey === 'string' ? loadPrivateKey(privateKey) : privateKey;
  const body = toBase64Url(Buffer.from(JSON.stringify(normalized), 'utf8'));
  const signature = cryptoSign(null, affiliatesMessage(body), key);
  return `${body}.${toBase64Url(signature)}`;
}

export type AffiliatesVerifyResult =
  { ok: true; payload: AffiliatesPayload } | { ok: false; reason: VerifyFailure };

/** Confere formato e assinatura da lista de afiliados. */
export function verifyAffiliates(
  token: string,
  publicKey: KeyObject | string,
): AffiliatesVerifyResult {
  return verifySigned(
    token,
    publicKey,
    affiliatesMessage,
    isValidAffiliatesPayload,
    AFFILIATES_VERSION,
  );
}

/** Link do afiliado para o plano e o ciclo, ou null se ele não tiver esse plano. */
export function findAffiliateLink(
  payload: AffiliatesPayload,
  code: string,
  plan: LicensePlan,
  cycle: AffiliateCycle,
): AffiliateLink | null {
  const wanted = normalizeAffiliateCode(code);
  const entry = payload.affiliates.find((affiliate) => affiliate.code === wanted);
  return entry?.links[plan]?.[cycle] ?? null;
}
