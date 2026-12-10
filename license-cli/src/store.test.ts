import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileLicenseStore, MemoryLicenseStore, ReadOnlyStore, serialize } from './store.js';

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'license-store-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('FileLicenseStore', () => {
  it('grava e lê o arquivo do cliente em formato estável', () => {
    const store = new FileLicenseStore(join(dir, 'licenses'));
    expect(store.read(HASH)).toBeNull();

    store.write(HASH, { v: 1, token: 'abc.def' });

    expect(store.read(HASH)).toEqual({ v: 1, token: 'abc.def' });
    const text = readFileSync(join(dir, 'licenses', `${HASH}.json`), 'utf8');
    expect(text).toBe('{\n  "v": 1,\n  "token": "abc.def"\n}\n');

    // Gravar o mesmo conteúdo de novo não muda nenhum byte (commits sem ruído).
    store.write(HASH, { v: 1, token: 'abc.def' });
    expect(readFileSync(join(dir, 'licenses', `${HASH}.json`), 'utf8')).toBe(text);
  });

  it('só aceita nomes no formato do hash (sem sair da pasta)', () => {
    const store = new FileLicenseStore(dir);
    for (const name of ['../fora', 'ABC', `${HASH}/x`, `${'a'.repeat(63)}`, '']) {
      expect(() => store.read(name)).toThrow('inválido');
      expect(() => store.write(name, { v: 1, token: 't' })).toThrow('inválido');
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('arquivo corrompido ou sem token é lido como inexistente', () => {
    const store = new FileLicenseStore(dir);
    writeFileSync(join(dir, `${HASH}.json`), '{ isto não é json');
    writeFileSync(join(dir, `${OTHER}.json`), '{"v":1}');
    expect(store.read(HASH)).toBeNull();
    expect(store.read(OTHER)).toBeNull();
  });

  it('lista os hashes com arquivo, sem o revoked.json, o affiliates.json nem arquivos estranhos', () => {
    expect(new FileLicenseStore(join(dir, 'nao-existe')).hashes()).toEqual([]);

    const store = new FileLicenseStore(dir);
    const corrupted = 'c'.repeat(64);
    store.write(OTHER, { v: 1, token: 'ghi.jkl' });
    store.write(HASH, { v: 1, token: 'abc.def' });
    store.addRevoked('lic-1');
    store.writeAffiliates({ v: 1, token: 'lista.assinada' });
    writeFileSync(join(dir, 'notas.txt'), 'x');
    writeFileSync(join(dir, `${'D'.repeat(64)}.json`), '{}');
    writeFileSync(join(dir, `${'e'.repeat(64)}.json.bak`), '{}');
    // O arquivo corrompido entra: quem lista precisa saber que ele existe, mesmo sem conseguir ler.
    writeFileSync(join(dir, `${corrupted}.json`), '{ isto não é json');

    expect(store.hashes()).toEqual([HASH, OTHER, corrupted]);
    expect(store.read(corrupted)).toBeNull();
  });

  it('mantém a lista de revogadas ordenada e sem repetição', () => {
    const store = new FileLicenseStore(join(dir, 'nova'));
    expect(store.readRevoked()).toEqual([]);

    expect(store.addRevoked(' lic-2 ')).toBe(true);
    expect(store.addRevoked('lic-1')).toBe(true);
    expect(store.addRevoked('lic-2')).toBe(false);

    expect(store.readRevoked()).toEqual(['lic-1', 'lic-2']);
    expect(readFileSync(join(dir, 'nova', 'revoked.json'), 'utf8')).toBe(serialize({ revoked: ['lic-1', 'lic-2'] }));
    expect(() => store.addRevoked('  ')).toThrow('identificador');
  });

  it('apaga o arquivo do cliente e não toca nos outros', () => {
    const store = new FileLicenseStore(dir);
    store.write(HASH, { v: 1, token: 'abc.def' });
    store.write(OTHER, { v: 1, token: 'ghi.jkl' });
    store.addRevoked('lic-1');

    expect(store.remove(HASH)).toBe(true);
    expect(store.remove(HASH)).toBe(false);

    expect(store.read(HASH)).toBeNull();
    expect(readdirSync(dir).sort()).toEqual([`${OTHER}.json`, 'revoked.json']);
    // O nome continua conferido: não dá para apagar nada fora da pasta nem o revoked.json.
    for (const name of ['../fora', 'revoked', `${HASH}/x`, '']) {
      expect(() => store.remove(name)).toThrow('inválido');
    }
  });
});

describe('MemoryLicenseStore', () => {
  it('guarda arquivos e revogações em memória', () => {
    const store = new MemoryLicenseStore({ files: { [HASH]: { v: 1, token: 't1' } }, revoked: ['x'] });
    expect(store.read(HASH)).toEqual({ v: 1, token: 't1' });
    expect(store.read(OTHER)).toBeNull();

    store.write(OTHER, { v: 1, token: 't2' });
    expect(store.writes).toEqual([OTHER]);
    expect(store.read(OTHER)?.token).toBe('t2');
    expect(store.hashes()).toEqual([HASH, OTHER]);

    expect(store.addRevoked('x')).toBe(false);
    expect(store.addRevoked('a')).toBe(true);
    expect(store.readRevoked()).toEqual(['a', 'x']);
    expect(() => store.read('curto')).toThrow('inválido');
    expect(() => store.write('curto', { v: 1, token: 't' })).toThrow('inválido');

    expect(store.remove(OTHER)).toBe(true);
    expect(store.remove(OTHER)).toBe(false);
    expect(store.removals).toEqual([OTHER]);
    expect(store.read(OTHER)).toBeNull();
    expect(() => store.remove('curto')).toThrow('inválido');
  });
});

describe('ReadOnlyStore', () => {
  it('lê do armazenamento real, mas não grava nada', () => {
    const inner = new MemoryLicenseStore({ files: { [HASH]: { v: 1, token: 't1' } }, revoked: ['x'] });
    const store = new ReadOnlyStore(inner);

    store.write(OTHER);
    expect(store.addRevoked('lic-9')).toBe(false);
    expect(store.remove(HASH)).toBe(false);

    expect(store.read(HASH)?.token).toBe('t1');
    expect(store.hashes()).toEqual([HASH]);
    expect(store.readRevoked()).toEqual(['x']);
    expect(store.wouldWrite).toEqual([OTHER]);
    expect(store.wouldRevoke).toEqual(['lic-9']);
    expect(store.wouldRemove).toEqual([HASH]);
    expect(inner.writes).toEqual([]);
    expect(inner.removals).toEqual([]);
    expect(inner.read(OTHER)).toBeNull();
  });
});
