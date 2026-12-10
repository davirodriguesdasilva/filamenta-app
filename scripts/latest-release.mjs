/**
 * Grava, junto com o site, os dados da versão mais recente do app (versão, nome, tamanho e
 * endereço do instalador). O botão de download lê esse arquivo do próprio site e, por isso,
 * funciona mesmo quando a API pública do GitHub recusa a consulta de quem visita: ela aceita 60
 * consultas por hora de cada endereço IP, e muita rede divide um endereço entre os clientes.
 *
 * Uso: node scripts/latest-release.mjs <arquivo de saída>
 *
 * Variáveis de ambiente:
 *   GITHUB_REPOSITORY  dono/repositório das versões. O GitHub Actions preenche.
 *   GITHUB_TOKEN       opcional: token para consultar a API sem o limite das consultas anônimas.
 *   GITHUB_API_URL     opcional: endereço da API (padrão https://api.github.com).
 *   SITE_URL           opcional: endereço do site que já está no ar, de onde sai a cópia anterior.
 *
 * Este script não segura a publicação: o mesmo workflow publica as licenças dos assinantes, e
 * elas não podem esperar por causa deste arquivo. O que acontece em cada caso:
 *   - a API responde: grava o arquivo com a versão mais recente (pré-lançamentos não contam);
 *   - nenhuma versão final publicada (404): o site sai sem o arquivo;
 *   - a API não responde, ou a versão veio sem instalador: repete a cópia que já está no ar;
 *   - sem cópia no ar: o site sai sem o arquivo, e a página consulta a API direto.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const GENERATED = 'ARQUIVO GERADO por scripts/latest-release.mjs a cada publicação do site. Não edite.';
const WAITS_MS = [2_000, 5_000]; // esperas entre as três tentativas
const TIMEOUT_MS = 15_000;

const output = process.argv[2];
const repo = process.env.GITHUB_REPOSITORY ?? '';
const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const siteUrl = (process.env.SITE_URL ?? '').replace(/\/+$/, '');

if (!output || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error('Uso: GITHUB_REPOSITORY=dono/repositorio node scripts/latest-release.mjs <arquivo de saída>');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const megabytes = (bytes) => `${Math.round(bytes / (1024 * 1024))} MB`;

/**
 * Os dados que o botão usa, no mesmo formato da resposta da API, ou null quando a resposta não
 * serve. As regras são as da página (site/assets/home.js): instalador `.exe` com endereço do
 * próprio repositório de versões.
 */
function installerData(release) {
  if (typeof release?.tag_name !== 'string' || !Array.isArray(release.assets)) return null;
  const prefix = `https://github.com/${repo}/releases/download/`;
  const installer = release.assets.find(
    (asset) =>
      typeof asset?.name === 'string' &&
      asset.name.toLowerCase().endsWith('.exe') &&
      typeof asset.browser_download_url === 'string' &&
      asset.browser_download_url.startsWith(prefix) &&
      Number.isSafeInteger(asset.size) &&
      asset.size > 0,
  );
  if (!installer) return null;
  return {
    _gerado: GENERATED,
    tag_name: release.tag_name,
    assets: [{ name: installer.name, size: installer.size, browser_download_url: installer.browser_download_url }],
  };
}

/** Motivo curto de uma falha de rede, sem endereços nem cabeçalhos. */
function failureReason(error) {
  const code = error?.cause?.code;
  if (typeof code === 'string') return code;
  // O fetch do Node chama quase tudo de TypeError ("fetch failed"): o nome não diz nada.
  const name = error instanceof Error ? error.name : '';
  return name && name !== 'TypeError' ? name : 'falha de rede';
}

/** Versão mais recente segundo a API: { release }, { none: true } ou { reason }. */
async function latestFromApi() {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let reason = '';
  for (let attempt = 0; attempt <= WAITS_MS.length; attempt += 1) {
    if (attempt > 0) await sleep(WAITS_MS[attempt - 1]);
    try {
      const response = await fetch(`${api}/repos/${repo}/releases/latest`, {
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 404) return { none: true };
      if (response.ok) return { release: await response.json() };
      reason = `HTTP ${response.status}`;
      // Fora o limite de consultas (403 ou 429) e os erros do servidor, repetir não muda nada.
      if (response.status < 500 && response.status !== 403 && response.status !== 429) break;
    } catch (error) {
      reason = failureReason(error);
    }
  }
  return { reason };
}

/** A cópia que já está publicada no site, conferida de novo, ou null. */
async function previousCopy() {
  if (!siteUrl) return null;
  try {
    const response = await fetch(`${siteUrl}/data/release.json`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return response.ok ? installerData(await response.json()) : null;
  } catch {
    return null;
  }
}

async function write(data) {
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(data, null, 2)}\n`);
}

const describe = (data) => `${data.tag_name} (${data.assets[0].name}, ${megabytes(data.assets[0].size)})`;

const latest = await latestFromApi();
const fresh = latest.release ? installerData(latest.release) : null;

if (fresh) {
  await write(fresh);
  console.log(`Versão no site: ${describe(fresh)}.`);
} else if (latest.none) {
  await rm(output, { force: true });
  console.log('Nenhuma versão final publicada: o site sai sem o arquivo de versão.');
} else {
  const problem = latest.release
    ? 'A versão mais recente veio sem um instalador .exe válido'
    : `A API do GitHub não respondeu (${latest.reason})`;
  const previous = await previousCopy();
  if (previous) {
    await write(previous);
    console.log(`::warning::${problem}. O site repete a versão que já estava no ar: ${describe(previous)}.`);
  } else {
    await rm(output, { force: true });
    console.log(
      `::warning::${problem}, e não há cópia anterior no ar. O site sai sem o arquivo de versão: o botão de download depende da API do GitHub até a próxima publicação.`,
    );
  }
}
