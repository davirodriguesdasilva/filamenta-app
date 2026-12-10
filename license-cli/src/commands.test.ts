import { beforeEach, describe, expect, it } from 'vitest';
import {
  HELP,
  UsageError,
  affiliateAdd,
  affiliateEnd,
  checkKey,
  commissions,
  formatReport,
  issue,
  keygen,
  link,
  list,
  maskEmail,
  parseArgs,
  plansCreate,
  plansPayments,
  publish,
  revoke,
  standardPlanReference,
  sync,
  verify,
  type CommandContext,
  type KeygenDeps,
} from './commands.js';
import { DEFAULT_AFFILIATES, MemoryAffiliatesStore } from './affiliates.js';
import type { PlanSpec } from './config.js';
import { MemoryLinksStore } from './links.js';
import { PROVIDER_NAME } from './mercadopago.js';
import {
  ProviderError,
  type AffiliateProvider,
  type NewPlan,
  type PaidSubscription,
  type PlanPayments,
  type PaymentProvider,
  type PlanProvider,
  type PlanRecord,
} from './provider.js';
import { MemoryLicenseStore } from './store.js';
import type { PlanBinding } from './sync.js';
import {
  LICENSE_VERSION,
  decodeLicense,
  generateLicenseKeyPair,
  licenseFileHash,
  signLicense,
  verifyLicense,
  type LicensePayload,
} from './vendor/license-format.js';

// Chaves geradas em memória a cada execução: nenhuma chave real entra nos testes.
const keys = generateLicenseKeyPair();
const SALT = 'sal-de-teste';
const NOW = new Date('2026-12-07T12:00:00.000Z');
const BINDINGS: PlanBinding[] = [{ planId: 'plano-pro', plan: 'pro', cycle: 'monthly' }];
const PAGES = 'https://davirodriguesdasilva.github.io/filamenta-app';
const SPECS: PlanSpec[] = [
  { plan: 'pro', cycle: 'monthly', name: 'Pro', priceCents: 1990, planId: '', url: '' },
  { plan: 'pro', cycle: 'yearly', name: 'Pro', priceCents: 17900, planId: '', url: '' },
  { plan: 'farm', cycle: 'monthly', name: 'Farm', priceCents: 3990, planId: '', url: '' },
  { plan: 'farm', cycle: 'yearly', name: 'Farm', priceCents: 35900, planId: '', url: '' },
];

let store: MemoryLicenseStore;
let lines: string[];

beforeEach(() => {
  store = new MemoryLicenseStore();
  lines = [];
});

function context(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    env: { LICENSE_PRIVATE_KEY: keys.privateKey },
    store,
    publicSalt: SALT,
    publicKey: keys.publicKey,
    bindings: BINDINGS,
    plans: SPECS,
    pagesBaseUrl: PAGES,
    affiliates: new MemoryAffiliatesStore(),
    links: new MemoryLinksStore(),
    now: () => NOW,
    out: (line) => lines.push(line),
    ...overrides,
  };
}

const output = (): string => lines.join('\n');

describe('parseArgs', () => {
  it('separa opções e argumentos posicionais', () => {
    expect(parseArgs(['token.abc', '--email', 'a@example.com', '--plan=pro', '--dry-run', '--days', '30'])).toEqual({
      positional: ['token.abc'],
      flags: { email: 'a@example.com', plan: 'pro', 'dry-run': true, days: '30' },
    });
    expect(parseArgs(['--a', '--b'])).toEqual({ positional: [], flags: { a: true, b: true } });
    expect(parseArgs([])).toEqual({ positional: [], flags: {} });
  });
});

describe('maskEmail', () => {
  it('mostra só a primeira letra e o domínio', () => {
    expect(maskEmail('cliente@example.com')).toBe('c***@example.com');
    expect(maskEmail('sem-arroba')).toBe('***');
    expect(maskEmail('@example.com')).toBe('***');
  });
});

describe('keygen', () => {
  const noop: KeygenDeps = {
    setGithubSecret: () => {
      throw new Error('não deveria gravar segredo');
    },
    writeFile: () => {
      throw new Error('não deveria gravar arquivo');
    },
  };

  it('exige um destino para a chave privada', () => {
    expect(() => keygen(context(), {}, noop)).toThrow(UsageError);
    expect(lines).toEqual([]);
  });

  it('grava a chave privada nos Secrets do GitHub sem mostrá-la', () => {
    const secrets: Array<{ repo: string; name: string; value: string }> = [];
    keygen(
      context(),
      { 'github-secret': 'dono/filamenta-app' },
      { ...noop, setGithubSecret: (repo, name, value) => secrets.push({ repo, name, value }) },
    );

    expect(secrets).toHaveLength(1);
    expect(secrets[0]).toMatchObject({ repo: 'dono/filamenta-app', name: 'LICENSE_PRIVATE_KEY' });
    const privateKey = secrets[0]!.value;
    expect(output()).not.toContain(privateKey);
    // A chave pública mostrada é o par da privada gravada.
    const publicKey = lines[lines.length - 1]!;
    const token = signLicense(
      {
        v: 1,
        licenseId: 'x',
        emailHash: licenseFileHash('a@example.com', SALT),
        plan: 'pro',
        issuedAt: NOW.toISOString(),
        expiresAt: NOW.toISOString(),
        source: 'teste',
      },
      privateKey,
    );
    expect(verifyLicense(token, publicKey).ok).toBe(true);
  });

  it('grava a chave privada num arquivo escolhido pelo dono', () => {
    const written: Array<{ path: string; content: string }> = [];
    keygen(context(), { 'private-out': 'C:/cofre/chave.txt' }, { ...noop, writeFile: (path, content) => written.push({ path, content }) });

    expect(written).toHaveLength(1);
    expect(written[0]!.path).toBe('C:/cofre/chave.txt');
    expect(output()).not.toContain(written[0]!.content.trim());
    expect(output()).toContain('cofre de senhas');
  });

  it('só mostra a chave privada com --print-private, e nunca em CI', () => {
    keygen(context(), { 'print-private': true }, noop);
    expect(output()).toContain('CHAVE PRIVADA');
    expect(lines).toHaveLength(4);

    lines = [];
    expect(() => keygen(context({ env: { CI: 'true' } }), { 'print-private': true }, noop)).toThrow('CI');
    expect(lines).toEqual([]);
  });
});

describe('issue', () => {
  it('emite um token avulso válido', () => {
    const token = issue(context(), { email: ' Cliente@Example.com ', plan: 'farm', days: '30', source: 'cortesia' });

    expect(lines).toEqual([token]);
    const result = verifyLicense(token, keys.publicKey);
    expect(result.ok && result.payload).toMatchObject({
      emailHash: licenseFileHash('cliente@example.com', SALT),
      plan: 'farm',
      issuedAt: NOW.toISOString(),
      expiresAt: '2027-01-06T12:00:00.000Z',
      source: 'cortesia',
    });
  });

  it('usa "manual" como origem padrão e gera um id por licença', () => {
    const a = decodeLicense(issue(context(), { email: 'a@example.com', plan: 'pro', days: '1' }));
    const b = decodeLicense(issue(context(), { email: 'a@example.com', plan: 'pro', days: '1' }));
    expect(a?.source).toBe('manual');
    expect(a?.licenseId).not.toBe(b?.licenseId);
  });

  it('valida as opções', () => {
    const base = { email: 'a@example.com', plan: 'pro', days: '30' };
    expect(() => issue(context(), { ...base, email: 'sem-arroba' })).toThrow('E-mail inválido');
    expect(() => issue(context(), { ...base, plan: 'free' })).toThrow('"pro" ou "farm"');
    for (const days of ['0', '1.5', 'abc', '99999']) {
      expect(() => issue(context(), { ...base, days })).toThrow('--days');
    }
    expect(() => issue(context(), { plan: 'pro', days: '30' })).toThrow('--email');
    expect(() => issue(context(), { ...base, days: true })).toThrow('--days');
  });

  it('o token não leva o e-mail, só o hash (os arquivos de licença são públicos)', () => {
    const token = issue(context(), { email: 'cliente@example.com', plan: 'pro', days: '30' });
    const body = Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8');
    expect(body).not.toContain('@');
    expect(body).not.toContain('cliente');
  });

  it('exige o sal público, que entra no hash do e-mail', () => {
    expect(() => issue(context({ publicSalt: ' ' }), { email: 'a@example.com', plan: 'pro', days: '1' })).toThrow(
      'Sal público',
    );
  });

  it('exige a chave privada no ambiente', () => {
    expect(() => issue(context({ env: {} }), { email: 'a@example.com', plan: 'pro', days: '30' })).toThrow(
      'LICENSE_PRIVATE_KEY',
    );
    expect(() => issue(context({ env: { LICENSE_PRIVATE_KEY: '  ' } }), { email: 'a@example.com', plan: 'pro', days: '30' })).toThrow(
      UsageError,
    );
  });
});

describe('publish', () => {
  it('emite e grava o arquivo do e-mail, sem mostrar o e-mail inteiro', () => {
    const hash = publish(context(), { email: 'cliente@example.com', plan: 'pro', days: '365' });

    expect(hash).toBe(licenseFileHash('cliente@example.com', SALT));
    const file = store.read(hash);
    expect(file && verifyLicense(file.token, keys.publicKey).ok).toBe(true);
    expect(output()).toContain('c***@example.com');
    expect(output()).not.toContain('cliente@example.com');
  });

  it('publica um token já emitido no arquivo do e-mail dele', () => {
    const token = issue(context(), { email: 'b@example.com', plan: 'farm', days: '10' });
    lines = [];
    const hash = publish(context({ env: {} }), { token: ` ${token} ` });

    expect(hash).toBe(licenseFileHash('b@example.com', SALT));
    expect(store.read(hash)).toEqual({ v: 1, token });
    expect(output()).toContain(`hash ${hash.slice(0, 12)}`);
  });

  it('recusa token inválido ou assinado por outra chave', () => {
    const other = generateLicenseKeyPair();
    const foreign = issue(context({ env: { LICENSE_PRIVATE_KEY: other.privateKey }, publicKey: other.publicKey }), {
      email: 'b@example.com',
      plan: 'farm',
      days: '10',
    });
    expect(() => publish(context(), { token: foreign })).toThrow('BAD_SIGNATURE');
    expect(() => publish(context(), { token: 'lixo' })).toThrow('MALFORMED');
    expect(store.writes).toEqual([]);
  });

  it('exige o sal público', () => {
    expect(() => publish(context({ publicSalt: '' }), { email: 'a@example.com', plan: 'pro', days: '1' })).toThrow(
      'Sal público',
    );
  });
});

describe('verify', () => {
  it('confirma um token válido, mostrando só o início do hash do e-mail', () => {
    const token = issue(context(), { email: 'cliente@example.com', plan: 'pro', days: '30' });
    lines = [];

    expect(verify(context(), token)).toBe(true);

    expect(lines[0]).toBe('VÁLIDA');
    expect(output()).toContain(`hash ${licenseFileHash('cliente@example.com', SALT).slice(0, 12)}`);
    expect(output()).toContain('--email');
    expect(output()).toContain('plano:    pro');
  });

  it('com --email, confere se o token é desse e-mail, sem mostrá-lo inteiro', () => {
    const token = issue(context(), { email: 'cliente@example.com', plan: 'pro', days: '30' });

    lines = [];
    expect(verify(context(), token, { email: ' Cliente@Example.com ' })).toBe(true);
    expect(lines[0]).toBe('VÁLIDA');
    expect(output()).toContain('c***@example.com confere');
    expect(output()).not.toContain('cliente@example.com');

    lines = [];
    expect(verify(context(), token, { email: 'outra@example.com' })).toBe(false);
    expect(lines[0]).toBe('DE OUTRO E-MAIL (assinatura confere)');
    expect(output()).toContain('o***@example.com NÃO confere');

    expect(() => verify(context(), token, { email: true })).toThrow('--email');
    expect(() => verify(context(), token, { email: 'sem-arroba' })).toThrow('E-mail inválido');
  });

  it('aponta token vencido, revogado ou inválido', () => {
    const token = issue(context(), { email: 'a@example.com', plan: 'pro', days: '1' });
    const later = () => new Date('2027-06-01T00:00:00.000Z');

    lines = [];
    expect(verify(context({ now: later }), token)).toBe(false);
    expect(lines[0]).toContain('VENCIDA');

    store.addRevoked(decodeLicense(token)!.licenseId);
    lines = [];
    expect(verify(context(), token)).toBe(false);
    expect(lines[0]).toBe('REVOGADA');

    lines = [];
    expect(verify(context(), 'lixo')).toBe(false);
    expect(lines).toEqual(['INVÁLIDA: MALFORMED']);

    expect(() => verify(context(), undefined)).toThrow('Uso: verify');
  });

  it('escolhe a chave pública: ambiente, configuração ou derivada da privada', () => {
    const token = issue(context(), { email: 'a@example.com', plan: 'pro', days: '30' });
    const other = generateLicenseKeyPair();

    // LICENSE_PUBLIC_KEY tem prioridade sobre a configuração.
    expect(verify(context({ env: { LICENSE_PUBLIC_KEY: other.publicKey } }), token)).toBe(false);
    // Sem chave pública configurada, deriva da privada.
    expect(verify(context({ publicKey: '' }), token)).toBe(true);
    // Sem nenhuma das três, explica o que falta.
    expect(() => verify(context({ publicKey: ' ', env: {} }), token)).toThrow('Sem chave pública');
    // Chave privada ilegível: erro esperado, sem repetir o valor recebido.
    const garbage = 'nao-e-uma-chave-valida';
    expect(() => verify(context({ publicKey: '', env: { LICENSE_PRIVATE_KEY: garbage } }), token)).toThrow(
      'LICENSE_PRIVATE_KEY inválida',
    );
  });
});

describe('chave de assinatura', () => {
  const other = generateLicenseKeyPair();
  const foreignKey = { env: { LICENSE_PRIVATE_KEY: other.privateKey } };
  const args = { email: 'a@example.com', plan: 'pro', days: '30' };

  it('check-key confirma o par sem mostrar nenhuma das chaves', () => {
    checkKey(context());

    expect(lines).toHaveLength(1);
    expect(output()).toContain('forma par');
    expect(output()).not.toContain(keys.privateKey);
    expect(output()).not.toContain(keys.publicKey);
  });

  it('check-key aponta chave de outro par, ausente ou ilegível', () => {
    expect(() => checkKey(context(foreignKey))).toThrow('não forma par');
    expect(() => checkKey(context({ env: {} }))).toThrow('LICENSE_PRIVATE_KEY');

    const garbage = 'nao-e-uma-chave-valida';
    let message = '';
    try {
      checkKey(context({ env: { LICENSE_PRIVATE_KEY: garbage } }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('LICENSE_PRIVATE_KEY inválida');
    expect(message).not.toContain(garbage);
    expect(lines).toEqual([]);
  });

  it('check-key exige a chave pública do app, e válida', () => {
    expect(() => checkKey(context({ publicKey: ' ' }))).toThrow('Sem chave pública');
    expect(() => checkKey(context({ publicKey: 'nao-e-uma-chave' }))).toThrow('("licensePublicKey") é inválida');
  });

  it('issue, publish e sync não assinam com chave de outro par', async () => {
    let consulted = false;
    const provider: PaymentProvider = {
      name: 'mercadopago',
      listPaidSubscriptions: () => {
        consulted = true;
        return Promise.resolve({ subscriptions: [], active: 0, fromSummary: 0 });
      },
    };

    expect(() => issue(context(foreignKey), args)).toThrow('não forma par');
    expect(() => publish(context(foreignKey), args)).toThrow('não forma par');
    await expect(sync(context({ ...foreignKey, provider }), {})).rejects.toThrow('não forma par');

    // Nada foi consultado, assinado, gravado ou mostrado.
    expect(consulted).toBe(false);
    expect(store.writes).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('sem chave pública configurada, assina com a chave do ambiente', () => {
    const token = issue(context({ ...foreignKey, publicKey: '' }), args);
    expect(verifyLicense(token, other.publicKey).ok).toBe(true);
  });
});

describe('revoke', () => {
  it('inclui a licença na lista e avisa quando já estava', () => {
    expect(revoke(context(), { 'license-id': 'lic-1' })).toBe(true);
    expect(store.readRevoked()).toEqual(['lic-1']);
    expect(output()).toContain('commit e push');

    lines = [];
    expect(revoke(context(), { 'license-id': 'lic-1' })).toBe(false);
    expect(output()).toContain('já estava revogada');
    expect(() => revoke(context(), {})).toThrow('--license-id ou --email');
    expect(() => revoke(context(), { 'license-id': '  ' })).toThrow('--license-id ou --email');
  });

  it('com --email, revoga a licença publicada para o e-mail, sem mostrar o e-mail inteiro', () => {
    const hash = publish(context(), { email: 'Cliente@Example.com', plan: 'pro', days: '30' });
    const id = decodeLicense(store.read(hash)!.token)!.licenseId;
    lines = [];

    expect(revoke(context(), { email: 'cliente@example.com' })).toBe(true);

    expect(store.readRevoked()).toEqual([id]);
    expect(output()).not.toContain('cliente@example.com');
    // O arquivo fica: é ele que impede o sync de emitir de novo para quem foi revogado.
    expect(store.read(hash)).not.toBeNull();
  });

  it('com --email, segue o vínculo: revoga a licença da conta que usa o pagamento', () => {
    const account = publish(context(), { email: 'conta@gmail.com', plan: 'pro', days: '30' });
    const id = decodeLicense(store.read(account)!.token)!.licenseId;
    const links = new MemoryLinksStore({ [licenseFileHash('pagador@outlook.com', SALT)]: account });

    expect(revoke(context({ links }), { email: 'pagador@outlook.com' })).toBe(true);
    expect(store.readRevoked()).toEqual([id]);
  });

  it('com --email, recusa quando não há licença publicada, o arquivo é de outra chave ou o e-mail é inválido', () => {
    expect(() => revoke(context(), { email: 'ninguem@example.com' })).toThrow('Não há licença publicada para n***@example.com');
    const other = generateLicenseKeyPair();
    const hash = publish(context({ env: { LICENSE_PRIVATE_KEY: other.privateKey }, publicKey: '' }), {
      email: 'a@example.com',
      plan: 'pro',
      days: '30',
    });
    expect(store.read(hash)).not.toBeNull();
    expect(() => revoke(context(), { email: 'a@example.com' })).toThrow('Não há licença publicada');
    expect(() => revoke(context(), { email: 'sem-arroba' })).toThrow('E-mail inválido');
    expect(() => revoke(context(), { email: true })).toThrow('--email');
    expect(store.readRevoked()).toEqual([]);
  });
});

describe('list', () => {
  /** Publica uma licença de assinatura como o sync faria: curta, com o fim do período pago. */
  function publishSubscription(email: string, overrides: Partial<LicensePayload> = {}): string {
    const hash = licenseFileHash(email, SALT);
    const payload: LicensePayload = {
      v: LICENSE_VERSION,
      licenseId: `assinatura-${hash.slice(0, 6)}`,
      emailHash: hash,
      plan: 'pro',
      issuedAt: '2026-12-01T12:00:00.000Z',
      // 22h30 do dia 04 em Brasília: a lista mostra a data de lá, não a de Londres.
      expiresAt: '2027-01-05T01:30:00.000Z',
      source: PROVIDER_NAME,
      paidUntil: '2027-01-02T12:00:00.000Z',
      ...overrides,
    };
    store.write(hash, { v: LICENSE_VERSION, token: signLicense(payload, keys.privateKey) });
    return hash;
  }

  const row = (hash: string): string => lines.find((line) => line.includes(hash.slice(0, 12))) ?? '';
  const summary = (): string[] => lines.filter((line) => /^(válidas|vencidas|revogadas|inválidas):/.test(line));

  it('sem nenhum arquivo, diz que não há licença publicada', () => {
    expect(list(context())).toEqual([]);
    expect(lines).toEqual(['Nenhuma licença publicada em licenses/.', expect.stringContaining('git pull')]);
  });

  it('lembra que a pasta local pode estar atrasada, menos no GitHub Actions', () => {
    const actions = { env: { GITHUB_ACTIONS: 'true' } };

    // As licenças de assinatura são gravadas no GitHub: sem "git pull", faltam ou parecem vencidas.
    list(context(actions));
    list(context(actions), { email: 'ninguem@example.com' });
    expect(lines).toEqual(['Nenhuma licença publicada em licenses/.', 'Nenhuma licença publicada para n***@example.com.']);

    publishSubscription('assinante@example.com');
    lines = [];
    list(context(actions));
    expect(output()).not.toContain('git pull');
    expect(lines.at(-1)).toBe('inválidas: 0');

    lines = [];
    list(context());
    expect(lines.slice(-2)).toEqual(['', expect.stringContaining('Rode "git pull" antes')]);
  });

  it('mostra plano, origem, datas e situação de cada licença, sem nenhum e-mail', () => {
    const courtesy = publish(context(), { email: 'parente@gmail.com', plan: 'farm', days: '365', source: 'cortesia' });
    const subscription = publishSubscription('assinante@example.com');
    const expired = publish(context({ now: () => new Date('2026-10-01T12:00:00.000Z') }), {
      email: 'vencida@example.com',
      plan: 'pro',
      days: '30',
    });
    const revoked = publish(context(), { email: 'revogada@example.com', plan: 'pro', days: '30' });
    revoke(context(), { email: 'revogada@example.com' });
    lines = [];

    const result = list(context());

    expect(result.map((license) => [license.hash, license.state])).toEqual([
      // Válidas primeiro, a que vence antes em cima.
      [subscription, 'valid'],
      [courtesy, 'valid'],
      [expired, 'expired'],
      [revoked, 'revoked'],
    ]);
    expect(lines[0]).toBe('Licenças publicadas: 4');
    expect(lines[2]).toMatch(/^ {2}arquivo\s+plano\s+origem\s+emitida\s+vale até\s+pago até\s+situação$/);
    expect(row(subscription)).toMatch(
      /^ {2}[0-9a-f]{12}…\s+pro\s+assinatura\s+01\/12\/2026\s+04\/01\/2027\s+02\/01\/2027\s+válida$/,
    );
    expect(row(courtesy)).toMatch(
      /^ {2}[0-9a-f]{12}…\s+farm\s+cortesia\s+07\/12\/2026\s+07\/12\/2027\s+-\s+válida, faltam 365 dias$/,
    );
    expect(row(expired)).toMatch(/\s+pro\s+manual\s+01\/10\/2026\s+31\/10\/2026\s+-\s+vencida$/);
    expect(row(revoked)).toMatch(/\s+pro\s+manual\s+07\/12\/2026\s+06\/01\/2027\s+-\s+revogada$/);
    expect(summary()).toEqual([
      'válidas:   2 (assinatura: 1, cortesia: 1)',
      'vencidas:  1',
      'revogadas: 1',
      'inválidas: 0',
    ]);
    // Os arquivos são públicos e só trazem o hash: a lista não tem e-mail para mostrar.
    expect(output()).not.toContain('@');
  });

  it('alinha as colunas pela célula mais larga', () => {
    publish(context(), { email: 'a@example.com', plan: 'farm', days: '10', source: 'parceria-de-conteudo' });
    publishSubscription('b@example.com');
    lines = [];

    list(context());

    const table = lines.filter((line) => line.startsWith('  '));
    const column = table[0]!.indexOf('situação');
    expect(table).toHaveLength(3);
    for (const line of table) {
      expect(line.slice(column - 2, column)).toBe('  ');
      expect(line[column]).not.toBe(' ');
      expect(line).toBe(line.trimEnd());
    }
  });

  it('na licença emitida à mão, diz quanto falta para vencer', () => {
    const lastDay = publish(context(), { email: 'um@example.com', plan: 'pro', days: '1' });
    const twoDays = publish(context(), { email: 'dois@example.com', plan: 'pro', days: '2' });
    lines = [];

    list(context());

    expect(row(lastDay)).toMatch(/válida, vence em até 1 dia$/);
    expect(row(twoDays)).toMatch(/válida, faltam 2 dias$/);
    expect(summary()[0]).toBe('válidas:   2 (manual: 2)');
  });

  it('aponta o arquivo que o app nunca aceitaria: ilegível, de outra chave ou de outro e-mail', () => {
    const other = generateLicenseKeyPair();
    const otherKey = publish(context({ env: { LICENSE_PRIVATE_KEY: other.privateKey }, publicKey: '' }), {
      email: 'outra-chave@example.com',
      plan: 'pro',
      days: '30',
    });
    const misplaced = licenseFileHash('arquivo@example.com', SALT);
    store.write(misplaced, {
      v: LICENSE_VERSION,
      token: issue(context(), { email: 'dono-do-token@example.com', plan: 'farm', days: '30' }),
    });
    const unreadable = 'f'.repeat(64);
    const published = store.hashes.bind(store);
    store.hashes = () => [...published(), unreadable].sort();
    lines = [];

    const result = list(context());

    expect(result.map((license) => license.state)).toEqual(['invalid', 'invalid', 'invalid']);
    expect(row(otherKey)).toMatch(/…(\s+-){5}\s+inválida \(BAD_SIGNATURE\)$/);
    expect(row(unreadable)).toMatch(/…(\s+-){5}\s+inválida \(arquivo ilegível\)$/);
    // A assinatura confere, então os dados aparecem; o que não confere é o nome do arquivo.
    expect(row(misplaced)).toMatch(/\s+farm\s+manual\s+07\/12\/2026\s+06\/01\/2027\s+-\s+inválida \(token de outro e-mail\)$/);
    expect(summary()).toEqual(['válidas:   0', 'vencidas:  0', 'revogadas: 0', 'inválidas: 3']);
  });

  it('com --email, mostra só a licença desse e-mail, sem mostrá-lo inteiro', () => {
    const hash = publish(context(), { email: 'parente@gmail.com', plan: 'farm', days: '365', source: 'cortesia' });
    publishSubscription('assinante@example.com');
    lines = [];

    // No Gmail, pontos, maiúsculas e "+etiqueta" não mudam a conta.
    const result = list(context(), { email: 'Par.Ente+loja@gmail.com' });

    expect(result.map((license) => license.hash)).toEqual([hash]);
    expect(lines[0]).toBe('Licença publicada para p***@gmail.com:');
    expect(lines.filter((line) => line.startsWith('  '))).toHaveLength(2);
    expect(row(hash)).toMatch(/válida, faltam 365 dias$/);
    expect(output()).not.toContain('válidas:');
    expect(output()).not.toContain('parente');
  });

  it('com --email, segue o vínculo e avisa quando não há licença', () => {
    const account = publishSubscription('conta@gmail.com');
    const links = new MemoryLinksStore({ [licenseFileHash('pagador@outlook.com', SALT)]: account });

    expect(list(context({ links }), { email: 'pagador@outlook.com' }).map((license) => license.hash)).toEqual([account]);
    expect(lines[0]).toBe('Licença publicada para p***@outlook.com, pela conta vinculada:');

    lines = [];
    expect(list(context(), { email: 'ninguem@example.com' })).toEqual([]);
    expect(lines).toEqual(['Nenhuma licença publicada para n***@example.com.', expect.stringContaining('git pull')]);
  });

  it('valida as opções e não precisa de segredo nenhum', () => {
    publish(context(), { email: 'a@example.com', plan: 'pro', days: '30' });
    lines = [];

    expect(list(context({ env: {} }))).toHaveLength(1);
    expect(() => list(context(), { email: 'sem-arroba' })).toThrow('E-mail inválido');
    expect(() => list(context(), { email: true })).toThrow('--email');
    expect(() => list(context({ publicSalt: ' ' }), { email: 'a@example.com' })).toThrow('Sal público');
    expect(() => list(context({ env: {}, publicKey: '' }))).toThrow('Sem chave pública');
  });
});

describe('link (vínculo de e-mail pelo atendimento)', () => {
  const payer = licenseFileHash('pagador@outlook.com', SALT);
  const account = licenseFileHash('conta@gmail.com', SALT);
  const flags = { 'payer-email': 'Pagador@Outlook.com', 'account-email': 'Con.ta+app@gmail.com' };

  /** Licença de assinatura já publicada num hash, como o sync deixaria. */
  function subscriptionLicense(hash: string, id: string, source = 'mercadopago'): void {
    const token = signLicense(
      {
        v: 1,
        licenseId: id,
        emailHash: hash,
        plan: 'pro',
        issuedAt: NOW.toISOString(),
        expiresAt: '2026-12-13T14:00:00.000Z',
        source,
      },
      keys.privateKey,
    );
    store.files.set(hash, { v: 1, token });
  }

  it('grava só os hashes dos dois e-mails e não mostra nenhum deles inteiro', () => {
    const links = new MemoryLinksStore();

    expect(link(context({ links }), flags)).toBe(true);

    // O Gmail é reduzido à forma da conta: pontos e marcador não mudam o destino.
    expect(links.read()).toEqual({ [payer]: account });
    expect(output()).toContain('p***@outlook.com');
    expect(output()).toContain('c***@gmail.com');
    expect(output()).not.toContain('agador');
    expect(output()).not.toContain('con.ta');
    expect(output()).toContain('commit e push');
    // A licença do e-mail de pagamento fica para o sync mover: nada é revogado aqui.
    expect(store.readRevoked()).toEqual([]);
  });

  it('repetir o mesmo vínculo não grava de novo', () => {
    const links = new MemoryLinksStore({ [payer]: account });
    expect(link(context({ links }), flags)).toBe(false);
    expect(links.writes).toBe(0);
    expect(output()).toContain('já existe');
  });

  it('trocar a conta do vínculo revoga a licença da conta antiga', () => {
    const old = licenseFileHash('antiga@gmail.com', SALT);
    const links = new MemoryLinksStore({ [payer]: old });
    subscriptionLicense(old, 'lic-antiga');

    expect(link(context({ links }), flags)).toBe(true);

    expect(links.read()).toEqual({ [payer]: account });
    expect(store.readRevoked()).toEqual(['lic-antiga']);
    expect(store.read(old)).toBeNull();
    expect(output()).toContain('foi revogada');
  });

  it('--remove desfaz o vínculo e revoga a licença de assinatura da conta', () => {
    const links = new MemoryLinksStore({ [payer]: account });
    subscriptionLicense(account, 'lic-da-conta');

    expect(link(context({ links }), { 'payer-email': 'pagador@outlook.com', remove: true })).toBe(true);

    expect(links.read()).toEqual({});
    expect(store.readRevoked()).toEqual(['lic-da-conta']);
    expect(store.removals).toEqual([account]);
    expect(output()).toContain('desfeito');

    lines = [];
    expect(link(context({ links }), { 'payer-email': 'pagador@outlook.com', remove: true })).toBe(false);
    expect(output()).toContain('não tem vínculo');
  });

  it('ao desfazer, cortesia emitida à mão e arquivo ilegível ficam como estão', () => {
    const links = new MemoryLinksStore({ [payer]: account });
    subscriptionLicense(account, 'cortesia-1', 'cortesia');
    expect(link(context({ links }), { 'payer-email': 'pagador@outlook.com', remove: true })).toBe(true);
    expect(store.readRevoked()).toEqual([]);
    expect(store.read(account)).not.toBeNull();

    const again = new MemoryLinksStore({ [payer]: account });
    store.files.set(account, { v: 1, token: 'isto-nao-e-um-token' });
    expect(link(context({ links: again }), { 'payer-email': 'pagador@outlook.com', remove: true })).toBe(true);
    expect(store.readRevoked()).toEqual([]);
  });

  it('recusa e-mails iguais, vínculo em cadeia e dados que faltam', () => {
    const links = new MemoryLinksStore({ [payer]: account });
    const ctx = context({ links });
    expect(() => link(ctx, { 'payer-email': 'joao@gmail.com', 'account-email': 'j.o.a.o+x@googlemail.com' })).toThrow(
      'são o mesmo',
    );
    // A conta de um vínculo não pode ser o pagador de outro, nem o contrário.
    expect(() => link(ctx, { 'payer-email': 'outro@outlook.com', 'account-email': 'pagador@outlook.com' })).toThrow(
      'é o e-mail de pagamento de outro vínculo',
    );
    expect(() => link(ctx, { 'payer-email': 'conta@gmail.com', 'account-email': 'terceiro@gmail.com' })).toThrow(
      'recebe a licença de outro vínculo',
    );
    expect(() => link(ctx, { 'account-email': 'conta@gmail.com' })).toThrow('--payer-email');
    expect(() => link(ctx, { 'payer-email': 'pagador@outlook.com' })).toThrow('--account-email');
    expect(() => link(ctx, { 'payer-email': 'sem-arroba', 'account-email': 'conta@gmail.com' })).toThrow('E-mail inválido');
    expect(() => link(context({ links, publicSalt: ' ' }), flags)).toThrow('Sal público');
    expect(links.writes).toBe(0);
  });
});

describe('sync', () => {
  /** Provedor de mentira: uma assinatura por plano, com os pagamentos dados. */
  const paying = (
    payerEmail: string,
    payments: PaidSubscription['payments'] = [{ approvedAt: '2026-11-10T14:00:00.000Z', state: 'paid' }],
    extra: { fromSummary?: number } = {},
  ): PaymentProvider => ({
    name: 'mercadopago',
    listPaidSubscriptions: (planId) =>
      Promise.resolve({
        subscriptions: [{ id: 's1', planId, payerEmail, active: true, payments }],
        active: 1,
        fromSummary: extra.fromSummary ?? 0,
      }),
  });
  const provider = paying('cliente@example.com');
  const empty: PaymentProvider = {
    name: 'mercadopago',
    listPaidSubscriptions: () => Promise.resolve({ subscriptions: [], active: 0, fromSummary: 0 }),
  };

  it('emite as licenças e mostra só contagens', async () => {
    const report = await sync(context({ provider }), {});

    expect(report).toMatchObject({ plansChecked: 1, activeSubscriptions: 1, unpaidActive: 0, issued: 1 });
    // A licença e a lista de afiliados (vazia, mas publicada para o app ter o que conferir).
    expect(store.writes).toEqual([licenseFileHash('cliente@example.com', SALT), 'affiliates']);
    expect(lines).toEqual(formatReport(report!));
    expect(output()).not.toContain('@');
    const file = store.read(licenseFileHash('cliente@example.com', SALT))!;
    expect(output()).not.toContain(file.token);
    // Período pago até 10/12 mais os 3 dias de folga.
    expect(decodeLicense(file.token)).toMatchObject({
      paidUntil: '2026-12-10T14:00:00.000Z',
      expiresAt: '2026-12-13T14:00:00.000Z',
    });
    // Sem nada fora do normal, nenhum aviso.
    expect(output()).not.toContain('Aviso');
  });

  it('o relatório tem uma linha por contagem', () => {
    const report = {
      plansChecked: 4,
      activeSubscriptions: 12,
      unpaidActive: 1,
      issued: 2,
      renewed: 3,
      unchanged: 6,
      revoked: 1,
      incomplete: 0,
      blockedByRevocation: 0,
      summaryFallbacks: 0,
      affiliatesListed: null,
      affiliatesUpdated: false,
    };
    expect(formatReport(report)).toEqual([
      'planos consultados:          4',
      'assinaturas ativas:          12',
      '  sem pagamento aprovado:    1',
      'licenças novas:              2',
      'licenças renovadas:          3',
      'sem mudança:                 6',
      'revogadas (estorno/vínculo): 1',
      'pagas sem e-mail:            0',
      'bloqueadas por revogação:    0',
      'lidas pelo resumo:           0',
      'afiliados publicados:        -',
    ]);
  });

  it('--dry-run consulta tudo e não grava nada', async () => {
    const report = await sync(context({ provider }), { 'dry-run': true });

    expect(report?.issued).toBe(1);
    expect(store.writes).toEqual([]);
    expect(lines[0]).toContain('nenhum arquivo foi gravado');
  });

  it('--dry-run conta o estorno, mas não revoga nem apaga nada', async () => {
    await sync(context({ provider }), {});
    const hash = licenseFileHash('cliente@example.com', SALT);
    const refunded = paying('cliente@example.com', [{ approvedAt: '2026-11-10T14:00:00.000Z', state: 'reversed' }]);

    const simulated = await sync(context({ provider: refunded }), { 'dry-run': true });
    expect(simulated?.revoked).toBe(1);
    expect(store.readRevoked()).toEqual([]);
    expect(store.read(hash)).not.toBeNull();

    // De verdade: a licença é revogada e o arquivo sai.
    const real = await sync(context({ provider: refunded }), {});
    expect(real?.revoked).toBe(1);
    expect(store.readRevoked()).toHaveLength(1);
    expect(store.read(hash)).toBeNull();
  });

  it('aplica os vínculos de config/links.json', async () => {
    const account = licenseFileHash('conta@gmail.com', SALT);
    const links = new MemoryLinksStore({ [licenseFileHash('cliente@example.com', SALT)]: account });

    await sync(context({ provider, links }), {});

    expect(store.read(account)).not.toBeNull();
    expect(store.read(licenseFileHash('cliente@example.com', SALT))).toBeNull();
  });

  it('avisa quando alguém pagou e ficou sem licença por falta de e-mail', async () => {
    const report = await sync(context({ provider: paying('') }), {});

    expect(report).toMatchObject({ incomplete: 1, issued: 0 });
    expect(output()).toContain('Aviso: 1 assinatura(s) com pagamento aprovado, mas sem o e-mail do pagador');
    expect(output()).toContain('"publish"');
  });

  it('avisa quando o pagamento veio do resumo da assinatura', async () => {
    const env = { LICENSE_PRIVATE_KEY: keys.privateKey, GITHUB_ACTIONS: 'true' };
    const report = await sync(context({ provider: paying('cliente@example.com', undefined, { fromSummary: 1 }), env }), {});

    expect(report).toMatchObject({ summaryFallbacks: 1, issued: 1 });
    expect(output()).toContain('::warning::1 assinatura(s) sem pagamento legível nas faturas');
    expect(output()).toContain('lidas pelo resumo:           1');
  });

  it('sem IDs de plano configurados, encerra sem exigir segredos', async () => {
    expect(await sync(context({ bindings: [], env: {} }), {})).toBeNull();
    expect(output()).toContain('Nada a sincronizar');
  });

  it('exige os dois segredos no ambiente', async () => {
    await expect(sync(context({ env: {} }), {})).rejects.toThrow('LICENSE_PRIVATE_KEY');
    await expect(sync(context(), {})).rejects.toThrow('MP_ACCESS_TOKEN');
    await expect(sync(context({ env: { LICENSE_PRIVATE_KEY: keys.privateKey, MP_ACCESS_TOKEN: ' ' } }), {})).rejects.toThrow(
      UsageError,
    );
    expect(store.writes).toEqual([]);
  });

  it('avisa quando nenhuma assinatura ativa foi encontrada', async () => {
    await sync(context({ provider: empty }), {});
    expect(lines[lines.length - 1]).toMatch(/^Aviso: Nenhuma assinatura ativa/);

    lines = [];
    await sync(context({ provider: empty, env: { LICENSE_PRIVATE_KEY: keys.privateKey, GITHUB_ACTIONS: 'true' } }), {});
    expect(lines[lines.length - 1]).toMatch(/^::warning::Nenhuma assinatura ativa/);
  });

  it('monta o provedor do Mercado Pago com o token do ambiente', async () => {
    const original = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = ((url: string, init: { headers: Record<string, string> }) => {
      seen.push(`${new URL(url).pathname} ${init.headers['Authorization']}`);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ paging: { offset: 0, limit: 50, total: 0 }, results: [] }),
      });
    }) as unknown as typeof fetch;
    try {
      const env = { LICENSE_PRIVATE_KEY: keys.privateKey, MP_ACCESS_TOKEN: 'TEST-token-do-ambiente' };
      const report = await sync(context({ env }), {});
      expect(report?.plansChecked).toBe(1);
      expect(seen).toEqual(['/preapproval/search Bearer TEST-token-do-ambiente']);
      expect(output()).not.toContain('TEST-token-do-ambiente');
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('ajuda', () => {
  it('lista todos os comandos', () => {
    for (const command of [
      'keygen',
      'issue',
      'verify',
      'publish',
      'revoke',
      'list',
      'link',
      '--payer-email',
      '--account-email',
      'sync',
      'check-key',
      'plans-create',
      'plans-payments',
    ]) {
      expect(HELP).toContain(command);
    }
  });
});

describe('afiliados', () => {
  const link = (id: string) => ({
    url: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=${id}`,
    mpPlanId: id,
  });
  const TWO: PlanBinding[] = [
    { planId: 'plano-pro', plan: 'pro', cycle: 'monthly' },
    { planId: 'plano-pro-anual', plan: 'pro', cycle: 'yearly' },
  ];
  const copier = (failOn?: string): AffiliateProvider => ({
    copyPlan: (templateId, reference) => {
      if (templateId === failOn) return Promise.reject(new ProviderError('Mercado Pago: HTTP 500 em /preapproval_plan.'));
      expect(reference).toMatch(/^afiliado:[A-Z0-9]+$/);
      return Promise.resolve({ planId: `copia${templateId.replace(/-/g, '')}`, url: link(`copia${templateId.replace(/-/g, '')}`).url });
    },
    listSubscriptions: () => Promise.resolve([]),
    firstPayment: () => Promise.resolve(null),
  });

  it('cadastra o afiliado com uma cópia de cada plano padrão', async () => {
    const affiliates = new MemoryAffiliatesStore();
    const added = await affiliateAdd(context({ affiliates, bindings: TWO, affiliateProvider: copier() }), { code: ' joao ' });

    expect(added).toEqual({
      code: 'JOAO',
      since: '2026-12-07',
      until: null,
      links: { pro: { monthly: link('copiaplanopro'), yearly: link('copiaplanoproanual') } },
    });
    expect(affiliates.read().affiliates).toEqual([added]);
    expect(output()).toContain('com 2 planos no Mercado Pago');
  });

  it('recusa código inválido, repetido ou sem planos padrão', async () => {
    const affiliates = new MemoryAffiliatesStore();
    const ctx = context({ affiliates, bindings: TWO, affiliateProvider: copier() });
    await expect(affiliateAdd(ctx, { code: 'jo' })).rejects.toThrow('de 3 a 20 letras ou números');
    await expect(affiliateAdd(ctx, { code: 'joão' })).rejects.toThrow('sem espaços nem acentos');
    await expect(affiliateAdd(ctx, {})).rejects.toThrow('--code');
    await affiliateAdd(ctx, { code: 'JOAO' });
    await expect(affiliateAdd(ctx, { code: 'joao' })).rejects.toThrow('já está cadastrado');
    await expect(affiliateAdd(context({ affiliates, bindings: [] }), { code: 'MARIA' })).rejects.toThrow('Preencha antes');
    await expect(affiliateAdd(context({ affiliates, env: {} }), { code: 'MARIA' })).rejects.toThrow('MP_ACCESS_TOKEN');
  });

  it('falha no meio: nada é gravado e os planos já criados são listados para desativar', async () => {
    const affiliates = new MemoryAffiliatesStore();
    await expect(
      affiliateAdd(context({ affiliates, bindings: TWO, affiliateProvider: copier('plano-pro-anual') }), { code: 'JOAO' }),
    ).rejects.toThrow('HTTP 500');
    expect(affiliates.writes).toBe(0);
    expect(output()).toContain('desative no painel do Mercado Pago): copiaplanopro');
  });

  it('encerra o afiliado a partir de hoje, uma vez só', async () => {
    const affiliates = new MemoryAffiliatesStore();
    await affiliateAdd(context({ affiliates, bindings: TWO, affiliateProvider: copier() }), { code: 'JOAO' });
    const later = context({ affiliates, now: () => new Date('2027-02-01T12:00:00.000Z') });

    expect(affiliateEnd(later, { code: 'joao' })).toBe(true);
    expect(affiliates.read().affiliates[0]!.until).toBe('2027-02-01');
    expect(affiliateEnd(later, { code: 'JOAO' })).toBe(false);
    expect(output()).toContain('já estava encerrado desde 2027-02-01');
    expect(() => affiliateEnd(later, { code: 'NINGUEM' })).toThrow('Nenhum afiliado');
  });

  it('o sync inclui os planos dos afiliados e publica a lista', async () => {
    const affiliates = new MemoryAffiliatesStore();
    await affiliateAdd(context({ affiliates, bindings: TWO, affiliateProvider: copier() }), { code: 'JOAO' });
    const asked: string[] = [];
    const provider: PaymentProvider = {
      name: 'mercadopago',
      listPaidSubscriptions: (planId) => {
        asked.push(planId);
        return Promise.resolve({ subscriptions: [], active: 0, fromSummary: 0 });
      },
    };
    const report = await sync(context({ affiliates, bindings: TWO, provider }), {});

    expect(asked).toEqual(['plano-pro', 'plano-pro-anual', 'copiaplanopro', 'copiaplanoproanual']);
    expect(report).toMatchObject({ affiliatesListed: 1, affiliatesUpdated: true });
    expect(output()).toContain('afiliados publicados:        1 (lista atualizada)');
  });

  it('gera o relatório do mês passado em Markdown e CSV e mostra só os totais', async () => {
    const affiliates = new MemoryAffiliatesStore({
      commissionPercent: 40,
      holdDays: 7,
      affiliates: [{ code: 'JOAO', since: '2026-10-01', until: null, links: { pro: { monthly: link('pm1') } } }],
    });
    const provider: AffiliateProvider = {
      copyPlan: () => Promise.reject(new Error('não usado')),
      listSubscriptions: (planId) =>
        Promise.resolve(
          planId === 'pm1'
            ? [{ id: 's1', planId, status: 'authorized', payerId: 'p1', createdAt: '2026-11-03T13:00:00.000Z' }]
            : [],
        ),
      firstPayment: () =>
        Promise.resolve({ id: '501', status: 'approved', amountCents: 1990, approvedAt: '2026-11-03T13:05:00.000Z' }),
    };
    const files = new Map<string, string>();
    const report = await commissions(
      context({ affiliates, affiliateProvider: provider, writeFile: (path, content) => files.set(path, content) }),
      { out: 'saida' },
    );

    expect(report.month).toBe('2026-11');
    expect([...files.keys()].map((path) => path.replace(/\\/g, '/'))).toEqual([
      'saida/comissoes-2026-11.md',
      'saida/comissoes-2026-11.csv',
    ]);
    expect(output()).toContain('a pagar:                 R$ 7,96');
    expect(output()).not.toContain('501');
    await expect(commissions(context({ affiliates, affiliateProvider: provider }), { month: '11/2026' })).rejects.toThrow(
      'AAAA-MM',
    );
    await expect(commissions(context({ affiliates, env: {} }), { month: '2026-11' })).rejects.toThrow('MP_ACCESS_TOKEN');
  });
});

describe('planos padrão', () => {
  const link = (id: string) => `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=${id}`;
  const record = (planId: string, reference: string, extra: Partial<PlanRecord> = {}): PlanRecord => ({
    planId,
    url: link(planId),
    reference,
    status: 'active',
    months: reference.includes(':yearly:') ? 12 : 1,
    amountCents: Number(reference.split(':').pop()),
    ...extra,
  });

  /** Mercado Pago em memória: devolve os planos dados e numera os criados. */
  function planner(existing: PlanRecord[] = [], failOn?: string) {
    const created: NewPlan[] = [];
    let listed = 0;
    const provider: PlanProvider = {
      listPlans: () => {
        listed += 1;
        return Promise.resolve(existing);
      },
      createPlan: (plan) => {
        if (plan.reference === failOn) {
          return Promise.reject(new ProviderError('Mercado Pago: HTTP 500 em /preapproval_plan.'));
        }
        created.push(plan);
        const planId = `novo${created.length}`;
        return Promise.resolve({ planId, url: link(planId) });
      },
      planPayments: () => Promise.reject(new Error('não usado')),
      restrictPayments: () => Promise.reject(new Error('não usado')),
    };
    return { provider, created, listed: () => listed };
  }

  /** O bloco JSON que o comando imprime no fim. */
  const printedCheckout = (): unknown => JSON.parse(lines.slice(lines.indexOf('{')).join('\n'));

  it('cria os quatro planos com o preço do app e imprime o bloco para config/plans.json', async () => {
    const { provider, created } = planner();
    const result = await plansCreate(context({ planProvider: provider }), {});

    const back = `${PAGES}/obrigado.html`;
    expect(created).toEqual([
      { reason: 'Filamenta Pro mensal', months: 1, amountCents: 1990, backUrl: back, reference: 'filamenta:pro:monthly:1990' },
      { reason: 'Filamenta Pro anual', months: 12, amountCents: 17900, backUrl: back, reference: 'filamenta:pro:yearly:17900' },
      { reason: 'Filamenta Farm mensal', months: 1, amountCents: 3990, backUrl: back, reference: 'filamenta:farm:monthly:3990' },
      { reason: 'Filamenta Farm anual', months: 12, amountCents: 35900, backUrl: back, reference: 'filamenta:farm:yearly:35900' },
    ]);
    expect(result.map((plan) => plan.origin)).toEqual(['created', 'created', 'created', 'created']);
    expect(output()).toContain('Pro mensal (R$ 19,90 por mês): criado (novo1).');
    expect(output()).toContain('Farm anual (R$ 359,00 por ano): criado (novo4).');
    expect(printedCheckout()).toEqual({
      pro: { monthly: { url: link('novo1'), mpPlanId: 'novo1' }, yearly: { url: link('novo2'), mpPlanId: 'novo2' } },
      farm: { monthly: { url: link('novo3'), mpPlanId: 'novo3' }, yearly: { url: link('novo4'), mpPlanId: 'novo4' } },
    });
  });

  it('não duplica: pula os configurados e reaproveita os ativos com a mesma referência e o mesmo preço', async () => {
    const plans = SPECS.map((spec, index) =>
      index === 0 ? { ...spec, planId: 'configurado', url: link('configurado') } : spec,
    );
    const { provider, created } = planner([
      record('antigo', 'filamenta:pro:yearly:17900'),
      record('segundo', 'filamenta:pro:yearly:17900'),
      record('cancelado', 'filamenta:farm:monthly:3990', { status: 'canceled' }),
      record('preco-velho', 'filamenta:farm:yearly:29900'),
      record('afiliado', 'afiliado:JOAO', { months: 12, amountCents: 35900 }),
    ]);
    const result = await plansCreate(context({ plans, planProvider: provider }), {});

    expect(result.map(({ planId, origin }) => [planId, origin])).toEqual([
      ['configurado', 'configured'],
      ['antigo', 'found'],
      ['novo1', 'created'],
      ['novo2', 'created'],
    ]);
    expect(created.map((plan) => plan.reference)).toEqual(['filamenta:farm:monthly:3990', 'filamenta:farm:yearly:35900']);
    expect(output()).toContain('Pro mensal (R$ 19,90 por mês): já está em config/plans.json (configurado).');
    expect(output()).toContain('Pro anual (R$ 179,00 por ano): já existia no Mercado Pago (antigo).');
    expect(output()).toContain('para desativar no painel: segundo');
  });

  it('com --dry-run consulta o Mercado Pago e não cria nada', async () => {
    const { provider, created, listed } = planner([record('antigo', 'filamenta:pro:monthly:1990')]);
    const result = await plansCreate(context({ planProvider: provider }), { 'dry-run': true });

    expect(listed()).toBe(1);
    expect(created).toEqual([]);
    expect(result.map((plan) => plan.origin)).toEqual(['found']);
    expect(output()).toContain('Simulação (--dry-run)');
    expect(output()).toContain('Pro anual (R$ 179,00 por ano): seria criado.');
    expect(printedCheckout()).toEqual({ pro: { monthly: { url: link('antigo'), mpPlanId: 'antigo' } } });

    lines = [];
    await plansCreate(context({ planProvider: planner().provider }), { 'dry-run': true });
    expect(output()).not.toContain('config/plans.json do repositório do app');
  });

  it('com tudo configurado, nem consulta o Mercado Pago', async () => {
    const plans = SPECS.map((spec) => ({ ...spec, planId: `id-${spec.plan}-${spec.cycle}`, url: link(`id-${spec.plan}-${spec.cycle}`) }));
    const result = await plansCreate(context({ plans, env: {} }), {});
    expect(result.every((plan) => plan.origin === 'configured')).toBe(true);
  });

  it('recusa configuração incompleta, token ausente e plano reaproveitável diferente do esperado', async () => {
    const { provider } = planner();
    for (const pagesBaseUrl of ['', 'http://inseguro.example.com', 'não é endereço']) {
      await expect(plansCreate(context({ pagesBaseUrl, planProvider: provider }), {})).rejects.toThrow('pagesBaseUrl');
    }
    await expect(plansCreate(context({ plans: [], planProvider: provider }), {})).rejects.toThrow('Nenhum plano pago');
    const noPrice = SPECS.map((spec, index) => (index === 1 ? { ...spec, priceCents: null } : spec));
    await expect(plansCreate(context({ plans: noPrice, planProvider: provider }), {})).rejects.toThrow(
      'Falta o preço do plano Pro anual',
    );
    await expect(plansCreate(context({ env: {} }), {})).rejects.toThrow('MP_ACCESS_TOKEN');

    const wrongCycle = planner([record('estranho', 'filamenta:pro:monthly:1990', { months: 12 })]);
    await expect(plansCreate(context({ planProvider: wrongCycle.provider }), {})).rejects.toThrow('outro valor ou ciclo');
    expect(wrongCycle.created).toEqual([]);
    const noLink = planner([record('sem-link', 'filamenta:pro:monthly:1990', { url: '' })]);
    await expect(plansCreate(context({ planProvider: noLink.provider }), {})).rejects.toThrow('não informou o link');
  });

  it('se a criação falha no meio, lista os planos já criados e pede para rodar de novo', async () => {
    const { provider, created } = planner([], standardPlanReference('farm', 'monthly', 3990));
    await expect(plansCreate(context({ planProvider: provider }), {})).rejects.toThrow('HTTP 500');
    expect(created).toHaveLength(2);
    expect(output()).toContain('Planos criados antes da falha: novo1, novo2. Rode de novo');
  });
});

describe('meios de pagamento dos planos', () => {
  const TERMS = 'cartão de crédito e saldo do Mercado Pago';
  const TWO: PlanBinding[] = [
    { planId: 'plano-pro', plan: 'pro', cycle: 'monthly' },
    { planId: 'plano-pro-anual', plan: 'pro', cycle: 'yearly' },
  ];
  /** Afiliado encerrado: o link dele continua funcionando, então o plano também é conferido. */
  const withAffiliate = (): MemoryAffiliatesStore =>
    new MemoryAffiliatesStore({
      ...DEFAULT_AFFILIATES,
      affiliates: [
        {
          code: 'JOAO',
          since: '2026-12-01',
          until: '2026-12-05',
          links: {
            pro: {
              monthly: {
                url: 'https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=copia-pro',
                mpPlanId: 'copia-pro',
              },
            },
          },
        },
      ],
    });

  type State = { status?: string; types?: string[]; methods?: string[] };
  const LIMITED: State = { types: ['account_money', 'credit_card'] };

  /** Mercado Pago em memória: guarda os meios de cada plano e o que foi limitado. */
  function payments(states: Record<string, State>, options: { failOn?: string; ignore?: boolean } = {}) {
    const limited: string[] = [];
    const read = (planId: string): PlanPayments => {
      const state = states[planId];
      if (!state) throw new ProviderError(`Mercado Pago: HTTP 404 em /preapproval_plan/${planId}.`);
      const paymentTypes = state.types ?? [];
      const paymentMethods = state.methods ?? [];
      const restricted = paymentMethods.length === 0 && paymentTypes.join() === LIMITED.types!.join();
      return { planId, status: state.status ?? 'active', paymentTypes, paymentMethods, restricted };
    };
    const provider: PlanProvider = {
      listPlans: () => Promise.reject(new Error('não usado')),
      createPlan: () => Promise.reject(new Error('não usado')),
      planPayments: (planId) => Promise.resolve().then(() => read(planId)),
      restrictPayments: (planId) => {
        if (planId === options.failOn) {
          return Promise.reject(new ProviderError(`Mercado Pago: HTTP 400 em /preapproval_plan/${planId}.`));
        }
        limited.push(planId);
        if (!options.ignore) states[planId] = { ...states[planId], ...LIMITED, methods: [] };
        return Promise.resolve().then(() => read(planId));
      },
    };
    return { provider, limited };
  }

  it('limita os planos padrão e os de afiliados que aceitam mais do que os termos', async () => {
    const states: Record<string, State> = {
      'plano-pro': {},
      'plano-pro-anual': LIMITED,
      'copia-pro': { types: ['credit_card', 'ticket'], methods: ['bolbradesco'] },
    };
    const { provider, limited } = payments(states);
    const ctx = context({ bindings: TWO, affiliates: withAffiliate(), planProvider: provider });
    const result = await plansPayments(ctx, {});

    expect(limited).toEqual(['plano-pro', 'copia-pro']);
    expect(result).toEqual([
      { planId: 'plano-pro', outcome: 'limited' },
      { planId: 'plano-pro-anual', outcome: 'ok' },
      { planId: 'copia-pro', outcome: 'limited' },
    ]);
    expect(output()).toContain(`Pro mensal (plano-pro): limitado a ${TERMS} (antes aceitava todos os meios).`);
    expect(output()).toContain(`Pro anual (plano-pro-anual): já aceita só ${TERMS}.`);
    expect(output()).toContain(
      `afiliado JOAO, Pro mensal (copia-pro): limitado a ${TERMS} (antes aceitava tipos credit_card, ticket; meios bolbradesco).`,
    );
    expect(output()).toContain('Planos conferidos: 3; já certos: 1; limitados agora: 2.');

    // Rodar de novo não muda nada.
    lines = [];
    const again = await plansPayments(ctx, {});
    expect(limited).toHaveLength(2);
    expect(again.every((check) => check.outcome === 'ok')).toBe(true);
    expect(output()).toContain('Planos conferidos: 3; já certos: 3; limitados agora: 0.');
  });

  it('na simulação só consulta e mostra o que mudaria', async () => {
    const { provider, limited } = payments({ 'plano-pro': {}, 'plano-pro-anual': LIMITED });
    const result = await plansPayments(context({ bindings: TWO, planProvider: provider }), { 'dry-run': true });

    expect(limited).toEqual([]);
    expect(result.map((check) => check.outcome)).toEqual(['pending', 'ok']);
    expect(output()).toContain('Simulação (--dry-run): nenhum plano será alterado.');
    expect(output()).toContain(`Pro mensal (plano-pro): seria limitado a ${TERMS} (hoje aceita todos os meios).`);
    expect(output()).toContain('Planos conferidos: 2; já certos: 1; seriam limitados: 1.');
  });

  it('deixa como está o plano desativado e para se o Mercado Pago não aplicar a mudança', async () => {
    const inactive = payments({ 'plano-pro': { status: 'canceled' }, 'plano-pro-anual': LIMITED });
    const result = await plansPayments(context({ bindings: TWO, planProvider: inactive.provider }), {});
    expect(inactive.limited).toEqual([]);
    expect(result.map((check) => check.outcome)).toEqual(['inactive', 'ok']);
    expect(output()).toContain('Pro mensal (plano-pro): desativado no Mercado Pago (canceled), fica como está.');
    expect(output()).toContain('Planos conferidos: 2; já certos: 1; limitados agora: 0; desativados: 1.');

    const ignored = payments({ 'plano-pro': {} }, { ignore: true });
    await expect(plansPayments(context({ planProvider: ignored.provider }), {})).rejects.toThrow(
      'O Mercado Pago aceitou a mudança do plano plano-pro, mas ele continua aceitando todos os meios.',
    );
  });

  it('se falha no meio, lista os planos já limitados e pede para rodar de novo', async () => {
    const { provider } = payments({ 'plano-pro': {}, 'plano-pro-anual': {}, 'copia-pro': {} }, { failOn: 'plano-pro-anual' });
    await expect(
      plansPayments(context({ bindings: TWO, affiliates: withAffiliate(), planProvider: provider }), {}),
    ).rejects.toThrow('HTTP 400 em /preapproval_plan/plano-pro-anual');
    expect(output()).toContain('Planos limitados antes da falha: plano-pro. Rode de novo');
  });

  it('recusa quando não há plano configurado ou falta o token', async () => {
    const { provider } = payments({});
    await expect(plansPayments(context({ bindings: [], planProvider: provider }), {})).rejects.toThrow(
      'Nenhum plano com ID',
    );
    await expect(plansPayments(context({ env: {} }), {})).rejects.toThrow('MP_ACCESS_TOKEN');
  });
});
