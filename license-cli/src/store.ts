/**
 * Pasta `licenses/`: um arquivo `<hash>.json` por cliente, o `revoked.json` e o
 * `affiliates.json` (lista assinada dos afiliados).
 * O nome do arquivo é o sha256 de "e-mail:sal", então a pasta publicada não expõe e-mails.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LICENSE_VERSION,
  parseLicenseFile,
  parseRevokedFile,
  type LicenseFile,
} from './vendor/license-format.js';

export interface LicenseStore {
  /** Hashes com arquivo na pasta, em ordem. O revoked.json e o affiliates.json ficam de fora. */
  hashes(): string[];
  read(hash: string): LicenseFile | null;
  write(hash: string, file: LicenseFile): void;
  /** Apaga o arquivo do hash. Devolve false se ele não existia. */
  remove(hash: string): boolean;
  readRevoked(): string[];
  /** Devolve false se a licença já estava revogada. */
  addRevoked(licenseId: string): boolean;
  /** Lista assinada dos afiliados (`{ v, token }`), ou null se ainda não existe. */
  readAffiliates(): LicenseFile | null;
  writeAffiliates(file: LicenseFile): void;
}

const HASH = /^[0-9a-f]{64}$/;
const LICENSE_FILE = /^[0-9a-f]{64}\.json$/;

function assertHash(hash: string): void {
  if (!HASH.test(hash)) throw new Error('Nome de arquivo de licença inválido.');
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Texto estável: gravar o mesmo conteúdo duas vezes não muda nenhum byte. */
export function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export class FileLicenseStore implements LicenseStore {
  constructor(private readonly dir: string) {}

  private path(hash: string): string {
    assertHash(hash);
    return join(this.dir, `${hash}.json`);
  }

  hashes(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => LICENSE_FILE.test(name))
      .map((name) => name.slice(0, -'.json'.length))
      .sort();
  }

  read(hash: string): LicenseFile | null {
    const path = this.path(hash);
    return existsSync(path) ? parseLicenseFile(readJson(path)) : null;
  }

  write(hash: string, file: LicenseFile): void {
    const path = this.path(hash);
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(path, serialize({ v: file.v ?? LICENSE_VERSION, token: file.token }));
  }

  remove(hash: string): boolean {
    const path = this.path(hash);
    if (!existsSync(path)) return false;
    rmSync(path);
    return true;
  }

  readRevoked(): string[] {
    return parseRevokedFile(readJson(join(this.dir, 'revoked.json'))).revoked;
  }

  addRevoked(licenseId: string): boolean {
    const id = licenseId.trim();
    if (id === '') throw new Error('Informe o identificador da licença.');
    const current = this.readRevoked();
    if (current.includes(id)) return false;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, 'revoked.json'), serialize({ revoked: [...current, id].sort() }));
    return true;
  }

  readAffiliates(): LicenseFile | null {
    const path = join(this.dir, 'affiliates.json');
    return existsSync(path) ? parseLicenseFile(readJson(path)) : null;
  }

  writeAffiliates(file: LicenseFile): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, 'affiliates.json'), serialize({ v: file.v, token: file.token }));
  }
}

/** Armazenamento em memória, para os testes e para o `--dry-run`. */
export class MemoryLicenseStore implements LicenseStore {
  readonly files = new Map<string, LicenseFile>();
  readonly writes: string[] = [];
  /** Hashes apagados, na ordem. */
  readonly removals: string[] = [];
  affiliates: LicenseFile | null = null;
  private revoked: string[];

  constructor(initial: { files?: Record<string, LicenseFile>; revoked?: string[] } = {}) {
    for (const [hash, file] of Object.entries(initial.files ?? {})) this.files.set(hash, file);
    this.revoked = [...(initial.revoked ?? [])];
  }

  hashes(): string[] {
    return [...this.files.keys()].sort();
  }

  read(hash: string): LicenseFile | null {
    assertHash(hash);
    return this.files.get(hash) ?? null;
  }

  write(hash: string, file: LicenseFile): void {
    assertHash(hash);
    this.files.set(hash, file);
    this.writes.push(hash);
  }

  remove(hash: string): boolean {
    assertHash(hash);
    if (!this.files.delete(hash)) return false;
    this.removals.push(hash);
    return true;
  }

  readRevoked(): string[] {
    return [...this.revoked];
  }

  addRevoked(licenseId: string): boolean {
    if (this.revoked.includes(licenseId)) return false;
    this.revoked = [...this.revoked, licenseId].sort();
    return true;
  }

  readAffiliates(): LicenseFile | null {
    return this.affiliates;
  }

  writeAffiliates(file: LicenseFile): void {
    this.affiliates = file;
    this.writes.push('affiliates');
  }
}

/** Lê os arquivos reais, mas não grava nada: usado pelo `sync --dry-run`. */
export class ReadOnlyStore implements LicenseStore {
  readonly wouldWrite: string[] = [];
  readonly wouldRemove: string[] = [];
  readonly wouldRevoke: string[] = [];
  constructor(private readonly inner: LicenseStore) {}
  hashes(): string[] {
    return this.inner.hashes();
  }
  read(hash: string): LicenseFile | null {
    return this.inner.read(hash);
  }
  write(hash: string): void {
    this.wouldWrite.push(hash);
  }
  remove(hash: string): boolean {
    this.wouldRemove.push(hash);
    return false;
  }
  readRevoked(): string[] {
    return this.inner.readRevoked();
  }
  addRevoked(licenseId: string): boolean {
    this.wouldRevoke.push(licenseId);
    return false;
  }
  readAffiliates(): LicenseFile | null {
    return this.inner.readAffiliates();
  }
  writeAffiliates(): void {
    this.wouldWrite.push('affiliates');
  }
}
