#!/usr/bin/env node
/**
 * Ponto de entrada do license-cli. Erros esperados saem com uma linha curta; nada aqui
 * imprime e-mails, tokens de terceiros ou segredos (o log do GitHub Actions é público).
 */
import { AffiliatesConfigError, FileAffiliatesStore } from './affiliates.js';
import {
  HELP,
  UsageError,
  affiliateAdd,
  affiliateEnd,
  checkKey,
  commissions,
  issue,
  keygen,
  link,
  list,
  parseArgs,
  plansCreate,
  plansPayments,
  publish,
  revoke,
  sync,
  verify,
  type CommandContext,
} from './commands.js';
import { loadPublicConfig } from './config.js';
import { FileLinksStore, LinksConfigError } from './links.js';
import { ProviderError } from './provider.js';
import { FileLicenseStore } from './store.js';
import { SyncError } from './sync.js';

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return command ? 0 : 1;
  }
  const { positional, flags } = parseArgs(rest);
  const config = loadPublicConfig();
  const ctx: CommandContext = {
    env: process.env,
    store: new FileLicenseStore(config.licensesDir),
    publicSalt: config.publicSalt,
    publicKey: config.publicKey,
    bindings: config.bindings,
    plans: config.plans,
    pagesBaseUrl: config.pagesBaseUrl,
    affiliates: new FileAffiliatesStore(config.affiliatesPath),
    links: new FileLinksStore(config.linksPath),
    now: () => new Date(),
    out: (line) => process.stdout.write(`${line}\n`),
  };

  switch (command) {
    case 'keygen':
      keygen(ctx, flags);
      return 0;
    case 'issue':
      issue(ctx, flags);
      return 0;
    case 'verify':
      return verify(ctx, positional[0], flags) ? 0 : 2;
    case 'publish':
      publish(ctx, flags);
      return 0;
    case 'revoke':
      revoke(ctx, flags);
      return 0;
    case 'list':
      list(ctx, flags);
      return 0;
    case 'link':
      link(ctx, flags);
      return 0;
    case 'sync':
      await sync(ctx, flags);
      return 0;
    case 'check-key':
      checkKey(ctx);
      return 0;
    case 'affiliate-add':
      await affiliateAdd(ctx, flags);
      return 0;
    case 'affiliate-end':
      affiliateEnd(ctx, flags);
      return 0;
    case 'commissions':
      await commissions(ctx, flags);
      return 0;
    case 'plans-create':
      await plansCreate(ctx, flags);
      return 0;
    case 'plans-payments':
      await plansPayments(ctx, flags);
      return 0;
    default:
      throw new UsageError(`Comando desconhecido: ${command}. Use "help" para ver a lista.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const expected =
      error instanceof UsageError ||
      error instanceof ProviderError ||
      error instanceof SyncError ||
      error instanceof AffiliatesConfigError ||
      error instanceof LinksConfigError;
    // Erros inesperados mostram só o tipo: a mensagem original pode conter dados sensíveis.
    const message = expected ? (error as Error).message : `Erro inesperado (${error instanceof Error ? error.name : 'desconhecido'}).`;
    process.stderr.write(`Erro: ${message}\n`);
    if (process.env['GITHUB_ACTIONS']) process.stdout.write(`::error::${message}\n`);
    process.exitCode = 1;
  },
);
