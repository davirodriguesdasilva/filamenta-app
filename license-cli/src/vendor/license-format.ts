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
  expiresAt: string;
  /** Origem: "mercadopago", "cortesia", "manual"... */
  source: string;
}

export type VerifyFailure =
  'MALFORMED' | 'BAD_SIGNATURE' | 'UNSUPPORTED_VERSION' | 'INVALID_PAYLOAD' | 'NO_PUBLIC_KEY';

export type VerifyResult =
  { ok: true; payload: LicensePayload } | { ok: false; reason: VerifyFailure };

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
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
    typeof p['source'] === 'string'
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

/** Confere formato e assinatura. Não avalia validade, e-mail nem revogação. */
export function verifyLicense(token: string, publicKey: KeyObject | string): VerifyResult {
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
    valid = cryptoVerify(null, Buffer.from(parts[0], 'ascii'), key, signature);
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
  if (!isValidPayload(payload)) return { ok: false, reason: 'INVALID_PAYLOAD' };
  if (payload.v !== LICENSE_VERSION) return { ok: false, reason: 'UNSUPPORTED_VERSION' };
  return { ok: true, payload };
}

/**
 * Hash do e-mail: sha256(email + ":" + SALT_PUBLICO), em hexadecimal. É o nome do arquivo
 * publicado e o campo `emailHash` do token.
 */
export function licenseFileHash(email: string, publicSalt: string): string {
  return createHash('sha256')
    .update(`${normalizeEmail(email)}:${publicSalt}`, 'utf8')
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
 * conta Google ou ao "e-mail de pagamento" informado. Como o token só traz o hash do e-mail,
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
