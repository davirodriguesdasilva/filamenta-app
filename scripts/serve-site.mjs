/**
 * Pré-visualização local do site, do jeito que o GitHub Pages publica:
 *   /            → site/
 *   /licenses/   → licenses/
 *
 * Uso: node scripts/serve-site.mjs [porta]   (padrão 4173). Sem dependências.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2] ?? process.env.PORT ?? 4173);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** Resolve o caminho pedido dentro da pasta base; devolve null se tentar sair dela. */
function resolveInside(base, relative) {
  const full = normalize(join(base, relative));
  return full === base || full.startsWith(base + sep) ? full : null;
}

async function fileFor(pathname) {
  const licenses = pathname.startsWith('/licenses/');
  const base = join(root, licenses ? 'licenses' : 'site');
  const relative = decodeURIComponent(licenses ? pathname.slice('/licenses/'.length) : pathname.slice(1));
  let full = resolveInside(base, relative);
  if (!full) return null;
  try {
    if ((await stat(full)).isDirectory()) full = join(full, 'index.html');
    return { path: full, body: await readFile(full) };
  } catch {
    return null;
  }
}

createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    const file = await fileFor(pathname);
    if (!file) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
      return;
    }
    response
      .writeHead(200, {
        'Content-Type': TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      })
      .end(file.body);
  } catch {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Requisição inválida');
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Site em http://localhost:${port}/`);
});
