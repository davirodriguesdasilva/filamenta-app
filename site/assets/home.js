// Página inicial: botão de download, planos e o exemplo do topo.
import { formatBRL } from './cost-engine.js';
import { EXAMPLE, compute, el, feesFromPreset, loadSiteData, renderBreakdown } from './common.js';

const byId = (id) => document.getElementById(id);

/* ---------- Download ---------- */

function formatSize(bytes) {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** O instalador de uma versão publicada, ou null quando os dados não servem. */
function installerOf(release, repo) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const installer = assets.find(
    (asset) => typeof asset?.name === 'string' && asset.name.toLowerCase().endsWith('.exe'),
  );
  if (!installer || typeof installer.browser_download_url !== 'string') return null;
  // Só aceita endereço do próprio repositório de versões.
  if (!installer.browser_download_url.startsWith(`https://github.com/${repo}/releases/download/`)) return null;
  return {
    url: installer.browser_download_url,
    name: installer.name,
    size: installer.size,
    version: typeof release.tag_name === 'string' ? release.tag_name.replace(/^v/, '') : '',
  };
}

/**
 * Aponta o botão direto para o instalador da versão mais recente, que a página procura em dois
 * lugares ao mesmo tempo:
 *   - data/release.json, gravado junto com o site a cada publicação. Responde sempre.
 *   - a API do GitHub, que diz o que vale neste instante, mas só aceita 60 consultas por hora
 *     de cada endereço IP, e muita rede divide um endereço entre os clientes.
 * Quando a API responde, vale o que ela diz. Sem ela, vale o arquivo. Sem nenhum dos dois, o
 * botão continua levando para a página da versão mais recente no GitHub.
 */
async function setupDownload(site) {
  const repo = `${site.githubOwner}/${site.publicRepo}`;
  const button = byId('baixar');
  const info = byId('baixar-info');
  const fileName = byId('arquivo-nome');
  const genericFileName = fileName.textContent;
  button.href = `https://github.com/${repo}/releases/latest`;
  byId('link-releases').href = `https://github.com/${repo}/releases`;
  byId('link-releases').textContent = `github.com/${repo}`;

  const show = (installer) => {
    button.href = installer.url;
    fileName.textContent = installer.name;
    const parts = ['Windows 10 ou 11, 64 bits'];
    if (installer.version) parts.push(`versão ${installer.version}`);
    if (Number.isFinite(installer.size)) parts.push(formatSize(installer.size));
    info.textContent = `${parts.join(' · ')}. Grátis para começar.`;
  };

  // Depois que a API responde, o arquivo não muda mais nada, mesmo que chegue por último.
  let answeredByApi = false;

  const fromFile = async () => {
    const response = await fetch('data/release.json', { cache: 'no-cache' });
    if (!response.ok) return;
    const installer = installerOf(await response.json(), repo);
    if (installer && !answeredByApi) show(installer);
  };

  const fromApi = async () => {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (response.status === 404) {
      // Nenhuma versão final publicada, nem que o arquivo ainda diga o contrário.
      answeredByApi = true;
      button.setAttribute('aria-disabled', 'true');
      button.removeAttribute('href');
      fileName.textContent = genericFileName;
      info.textContent = 'A primeira versão ainda não foi publicada. Volte em breve.';
      return;
    }
    if (!response.ok) return;
    const installer = installerOf(await response.json(), repo);
    if (!installer) return;
    answeredByApi = true;
    show(installer);
  };

  // Uma consulta que falha não atrapalha a outra.
  await Promise.allSettled([fromFile(), fromApi()]);
}

/* ---------- Planos ---------- */

const LIMIT_ROWS = [
  ['printers', 'impressora', 'impressoras', 'Impressoras ilimitadas'],
  ['products', 'produto', 'produtos', 'Produtos ilimitados'],
  ['activeSpools', 'carretel ativo', 'carretéis ativos', 'Carretéis ativos ilimitados'],
  ['ordersPerMonth', 'pedido por mês', 'pedidos por mês', 'Pedidos ilimitados'],
  ['channels', 'canal de venda', 'canais de venda', 'Custo e preço em todos os canais'],
];

const FEATURE_ROWS = [
  ['sliceImport', 'Importar arquivo fatiado'],
  ['spreadsheetImport', 'Importar planilha de pedidos'],
  ['whatToPrint', '"O que imprimir agora"'],
  ['reports', 'Relatórios e exportação'],
  ['driveBackup', 'Backup automático no Google Drive'],
  ['qrLabelsAndQuotes', 'Etiquetas com QR e orçamentos em PDF (em breve)'],
];

function planCard(key, plan, cycle) {
  const yearly = cycle === 'yearly' && plan.priceYearlyCents !== null;
  const cents = yearly ? plan.priceYearlyCents : plan.priceMonthlyCents;
  const price = el('div', { class: 'plan-price', text: cents === 0 ? 'R$ 0' : formatBRL(cents) });
  if (cents !== 0) price.append(el('small', { text: yearly ? ' /ano' : ' /mês' }));

  const items = [];
  for (const [limit, one, many, unlimited] of LIMIT_ROWS) {
    const value = plan.limits[limit];
    items.push(el('li', { text: value === null ? unlimited : `Até ${value} ${value === 1 ? one : many}` }));
  }
  for (const [feature, label] of FEATURE_ROWS) {
    if (plan.features[feature]) items.push(el('li', { text: label }));
    else if (key === 'free') items.push(el('li', { class: 'off', text: label }));
  }

  const children = [el('h3', { text: plan.name }), price];
  if (yearly) {
    children.push(el('p', { class: 'small dim', text: `Equivale a ${formatBRL(Math.round(cents / 12))} por mês.` }));
  }
  children.push(el('ul', {}, items));
  return el('div', { class: `card plan${key === 'pro' ? ' highlight' : ''}` }, children);
}

function setupPlans(site) {
  const config = site.plans;
  const list = byId('planos-lista');
  const toggle = byId('ciclo');
  let cycle = 'monthly';

  const render = () => {
    list.replaceChildren(...['free', 'pro', 'farm'].map((key) => planCard(key, config.plans[key], cycle)));
    for (const button of toggle.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.ciclo === cycle));
    }
  };
  for (const button of toggle.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      cycle = button.dataset.ciclo;
      render();
    });
  }
  const yearlyButton = toggle.querySelector('[data-ciclo="yearly"]');
  if (config.yearlyHighlight) yearlyButton.textContent = `Anual (${config.yearlyHighlight})`;
  toggle.hidden = false;
  byId('planos-resumo').textContent =
    `Comece grátis. Ao entrar com sua conta Google, você ganha ${config.trialDays} dias com tudo do plano Pro liberado, sem informar pagamento.`;
  render();
}

/* ---------- Código de indicação (link de afiliado) ---------- */

const AFFILIATE_CODE = /^[A-Z0-9]{3,20}$/;

/** Corpo de um token "corpo.assinatura" (base64url com JSON), ou null. */
function tokenBody(token) {
  const body = typeof token === 'string' ? token.split('.')[0] : '';
  try {
    const base64 = body.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/**
 * Quem chega por um link com ?codigo=XXX vê o código, se ele estiver na lista de afiliados
 * publicada. A assinatura da lista é conferida pelo app: aqui o código só é exibido.
 */
async function setupReferral(site) {
  const code = (new URLSearchParams(window.location.search).get('codigo') ?? '').trim().toUpperCase();
  if (!AFFILIATE_CODE.test(code)) return;
  let response;
  try {
    response = await fetch('licenses/affiliates.json', { cache: 'no-cache' });
  } catch {
    return;
  }
  if (!response.ok) return;
  const file = await response.json().catch(() => null);
  const payload = tokenBody(file?.token);
  const affiliates = Array.isArray(payload?.affiliates) ? payload.affiliates : [];
  if (!affiliates.some((affiliate) => affiliate?.code === code)) return;

  const days = site.plans.referralTrialDays;
  byId('indicacao-codigo').textContent = code;
  byId('indicacao-texto').textContent =
    `Depois de instalar, abra Planos → Tenho um código de indicação e digite ${code}. Você ganha ${days} dias de teste com tudo do plano Pro e, se assinar, paga o mesmo preço.`;
  const copy = byId('indicacao-copiar');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code);
      copy.textContent = 'Código copiado';
    } catch {
      copy.textContent = code;
    }
  });
  byId('indicacao').hidden = false;
}

/* ---------- Exemplo do topo ---------- */

function setupExample(site) {
  const preset = site.channelPresets.find((p) => p.key === 'shopee') ?? site.channelPresets[0];
  const printer = site.printerPresets[0];
  if (!preset || !printer) return;
  const { cost, suggested, result } = compute({
    ...EXAMPLE,
    machineLifespanHours: printer.lifespanHours,
    machinePowerWatts: printer.avgPowerWatts,
    machineMaintenanceCentsPerHour: printer.maintenanceCentsPerHour,
    failureBp: site.defaults.defaultFailureBp,
    laborCentsPerHour: site.defaults.laborCentsPerHour,
    energyCentsPerKwh: site.defaults.energyCentsPerKwh,
    fees: feesFromPreset(preset),
    marginBp: site.defaults.targetMarginBp,
    priceCents: null,
  });
  if (!suggested.ok || !result) return;
  byId('exemplo-canal').textContent = preset.name;
  byId('exemplo-descricao').textContent =
    `Peça de ${EXAMPLE.filamentMg / 1000} g, 3 h 20 min de impressão, margem de ${site.defaults.targetMarginBp / 100}%.`;
  byId('exemplo-preco').textContent = formatBRL(result.priceCents);
  renderBreakdown(byId('exemplo-barra'), byId('exemplo-legenda'), cost, result);
  byId('exemplo').hidden = false;
}

async function main() {
  const site = await loadSiteData();
  setupPlans(site);
  setupExample(site);
  await Promise.all([setupReferral(site), setupDownload(site)]);
}

main().catch(() => {
  // Sem os dados, a página continua útil: o botão de download leva às versões publicadas.
});
