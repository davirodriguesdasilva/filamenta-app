/**
 * Vínculos de e-mail: `config/links.json` diz que o que um e-mail paga vale para outra conta
 * Google. É o caminho do atendimento para quem pagou com um e-mail que não é conta Google e,
 * por isso, não consegue confirmar a posse dele dentro do app.
 *
 * O arquivo fica num repositório público e guarda só hashes (os mesmos dos nomes dos arquivos
 * de licença): nenhum e-mail entra aqui.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { serialize } from './store.js';

/** Hash do e-mail que paga → hash da conta que usa a licença. */
export type Links = Record<string, string>;

export const LINKS_VERSION = 1;

const HASH = /^[0-9a-f]{64}$/;
const COMMENT =
  'Vínculos de e-mail: hash do e-mail usado no pagamento → hash da conta Google que usa a licença. Gerenciado pelo license-cli (comando link). Arquivo público: só hashes, nunca e-mails.';

export class LinksConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinksConfigError';
  }
}

function fail(message: string): never {
  throw new LinksConfigError(`config/links.json: ${message}`);
}

/** Lê e confere o arquivo inteiro. Qualquer erro impede o sync: um vínculo ignorado tiraria a licença de alguém. */
export function parseLinks(value: unknown): Links {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('o conteúdo não é um objeto.');
  const raw = (value as Record<string, unknown>)['links'];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('"links" deve ser um objeto.');
  const links: Links = {};
  for (const [payer, account] of Object.entries(raw)) {
    if (!HASH.test(payer) || typeof account !== 'string' || !HASH.test(account)) fail('vínculo fora do formato de hash.');
    if (payer === account) fail('vínculo de um e-mail com ele mesmo.');
    links[payer] = account;
  }
  for (const account of Object.values(links)) {
    if (links[account] !== undefined) fail('vínculo em cadeia: a conta de um vínculo não pode ser o pagador de outro.');
  }
  return links;
}

/** Texto estável do arquivo: vínculos em ordem alfabética do hash de quem paga. */
export function serializeLinks(links: Links): string {
  const sorted: Links = {};
  for (const payer of Object.keys(links).sort()) sorted[payer] = links[payer] as string;
  return serialize({ _comentario: COMMENT, v: LINKS_VERSION, links: sorted });
}

export interface LinksStore {
  read(): Links;
  write(links: Links): void;
}

export class FileLinksStore implements LinksStore {
  constructor(private readonly path: string) {}

  read(): Links {
    if (!existsSync(this.path)) return {};
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      fail('não é um JSON válido.');
    }
    return parseLinks(value);
  }

  write(links: Links): void {
    const text = serializeLinks(links);
    parseLinks(JSON.parse(text));
    writeFileSync(this.path, text);
  }
}

/** Em memória, para os testes. */
export class MemoryLinksStore implements LinksStore {
  links: Links;
  writes = 0;
  constructor(initial: Links = {}) {
    this.links = { ...initial };
  }
  read(): Links {
    return { ...this.links };
  }
  write(links: Links): void {
    this.links = parseLinks(JSON.parse(serializeLinks(links)));
    this.writes += 1;
  }
}
