import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FileLinksStore,
  LINKS_VERSION,
  LinksConfigError,
  MemoryLinksStore,
  parseLinks,
  serializeLinks,
} from './links.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'license-links-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('parseLinks', () => {
  it('aceita vínculos de hash para hash, inclusive vários pagadores para a mesma conta', () => {
    expect(parseLinks({ links: {} })).toEqual({});
    expect(parseLinks({ v: LINKS_VERSION, links: { [A]: C, [B]: C } })).toEqual({ [A]: C, [B]: C });
  });

  it('recusa o que não é hash: nenhum e-mail entra no arquivo', () => {
    for (const value of [null, [], 'texto', {}, { links: [] }, { links: null }]) {
      expect(() => parseLinks(value)).toThrow(LinksConfigError);
    }
    expect(() => parseLinks({ links: { 'cliente@example.com': A } })).toThrow('formato de hash');
    expect(() => parseLinks({ links: { [A]: 'conta@gmail.com' } })).toThrow('formato de hash');
    expect(() => parseLinks({ links: { [A]: 7 } })).toThrow('formato de hash');
    expect(() => parseLinks({ links: { [A.toUpperCase()]: B } })).toThrow('formato de hash');
  });

  it('recusa vínculo consigo mesmo e vínculo em cadeia', () => {
    expect(() => parseLinks({ links: { [A]: A } })).toThrow('ele mesmo');
    expect(() => parseLinks({ links: { [A]: B, [B]: C } })).toThrow('cadeia');
    expect(() => parseLinks({ links: { [A]: B, [B]: A } })).toThrow('cadeia');
  });

  it('a mensagem de erro cita o arquivo e não repete o conteúdo', () => {
    const error = (() => {
      try {
        parseLinks({ links: { 'cliente@example.com': A } });
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toContain('config/links.json');
    expect(error?.message).not.toContain('cliente');
  });
});

describe('serializeLinks', () => {
  it('grava em ordem estável, com a versão e o aviso de que só entram hashes', () => {
    const text = serializeLinks({ [B]: D, [A]: C });
    const parsed = JSON.parse(text) as { v: number; _comentario: string; links: Record<string, string> };
    expect(parsed.v).toBe(LINKS_VERSION);
    expect(parsed._comentario).toContain('nunca e-mails');
    expect(Object.keys(parsed.links)).toEqual([A, B]);
    expect(text.endsWith('\n')).toBe(true);
    expect(serializeLinks({ [A]: C, [B]: D })).toBe(text);
    expect(parseLinks(parsed)).toEqual({ [A]: C, [B]: D });
  });
});

describe('FileLinksStore', () => {
  it('sem arquivo, não há vínculos', () => {
    expect(new FileLinksStore(join(dir, 'links.json')).read()).toEqual({});
  });

  it('grava e lê de volta', () => {
    const path = join(dir, 'links.json');
    const store = new FileLinksStore(path);

    store.write({ [B]: C, [A]: C });

    expect(store.read()).toEqual({ [A]: C, [B]: C });
    expect(readFileSync(path, 'utf8')).toBe(serializeLinks({ [A]: C, [B]: C }));
  });

  it('não grava um arquivo que ele mesmo recusaria ler', () => {
    const path = join(dir, 'links.json');
    const store = new FileLinksStore(path);
    store.write({ [A]: C });

    expect(() => store.write({ [A]: B, [B]: C })).toThrow('cadeia');
    expect(() => store.write({ [A]: 'conta@gmail.com' })).toThrow('formato de hash');
    expect(store.read()).toEqual({ [A]: C });
  });

  it('arquivo corrompido é erro, não lista vazia', () => {
    const path = join(dir, 'links.json');
    writeFileSync(path, '{ isto não é json');
    expect(() => new FileLinksStore(path).read()).toThrow('não é um JSON válido');
    writeFileSync(path, '{"links": {"x": "y"}}');
    expect(() => new FileLinksStore(path).read()).toThrow(LinksConfigError);
  });
});

describe('MemoryLinksStore', () => {
  it('guarda cópias: mexer no que foi lido não muda o que está guardado', () => {
    const store = new MemoryLinksStore({ [A]: C });
    const read = store.read();
    read[B] = D;
    expect(store.read()).toEqual({ [A]: C });

    store.write({ [A]: C, [B]: D });
    expect(store.writes).toBe(1);
    expect(store.read()).toEqual({ [A]: C, [B]: D });
    expect(() => store.write({ [A]: A })).toThrow(LinksConfigError);
  });
});
