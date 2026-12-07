// Calculadora gratuita. As contas são as do motor de custo do app (cost-engine.js).
import { formatBRL, formatPercentBp, parseBRL, parsePercentToBp, parseScaled } from './cost-engine.js';
import { EXAMPLE, compute, el, formatDateBR, loadSiteData, renderBreakdown } from './common.js';

const byId = (id) => document.getElementById(id);
const CUSTOM = '__personalizado__';

/** Número brasileiro sem símbolo: 11000 centavos → "110,00". */
const money = (cents) => formatBRL(cents, { symbol: false });
const percent = (bp) => formatPercentBp(bp).replace('%', '');

/** Campos numéricos: como ler o texto e os limites aceitos (em inteiros). */
const FIELDS = {
  peso: { parse: (t) => parseScaled(t, 3), min: 1, max: 100_000_000 },
  filamento: { parse: parseBRL, min: 0, max: 100_000_000 },
  horas: { parse: (t) => parseScaled(t, 0), min: 0, max: 10_000, empty: 0 },
  minutos: { parse: (t) => parseScaled(t, 0), min: 0, max: 59, empty: 0 },
  unidades: { parse: (t) => parseScaled(t, 0), min: 1, max: 100_000 },
  'maquina-preco': { parse: parseBRL, min: 0, max: 10_000_000_00 },
  'maquina-vida': { parse: (t) => parseScaled(t, 0), min: 1, max: 1_000_000 },
  'maquina-potencia': { parse: (t) => parseScaled(t, 0), min: 0, max: 100_000 },
  'maquina-manutencao': { parse: parseBRL, min: 0, max: 1_000_000, empty: 0 },
  energia: { parse: parseBRL, min: 0, max: 100_000 },
  falha: { parse: parsePercentToBp, min: 0, max: 9_000, empty: 0 },
  extras: { parse: parseBRL, min: 0, max: 100_000_000, empty: 0 },
  acabamento: { parse: (t) => parseScaled(t, 0), min: 0, max: 100_000, empty: 0 },
  'mao-de-obra': { parse: parseBRL, min: 0, max: 10_000_000, empty: 0 },
  comissao: { parse: parsePercentToBp, min: 0, max: 10_000, empty: 0 },
  'taxa-fixa': { parse: parseBRL, min: 0, max: 100_000_000, empty: 0 },
  frete: { parse: parseBRL, min: 0, max: 100_000_000, empty: 0 },
  anuncios: { parse: parsePercentToBp, min: 0, max: 10_000, empty: 0 },
  imposto: { parse: parsePercentToBp, min: 0, max: 10_000, empty: 0 },
  margem: { parse: parsePercentToBp, min: 0, max: 9_900, empty: 0 },
  preco: { parse: parseBRL, min: 1, max: 10_000_000_00, empty: null },
};

/** Lê um campo. Devolve { ok, value } e marca a entrada quando o valor não serve. */
function read(id) {
  const spec = FIELDS[id];
  const input = byId(id);
  const text = input.value.trim();
  let value = text === '' && 'empty' in spec ? spec.empty : spec.parse(text);
  const valid = value === null ? text === '' && spec.empty === null : value >= spec.min && value <= spec.max;
  if (!valid) value = null;
  input.setAttribute('aria-invalid', String(!valid));
  return { ok: valid, value };
}

function set(id, text) {
  byId(id).value = text;
}

function fillSelect(select, options) {
  select.replaceChildren(...options.map(([value, label]) => el('option', { text: label, attrs: { value } })));
}

function tierRange(tiers, index) {
  const tier = tiers[index];
  const from = index === 0 ? null : tiers[index - 1].maxPriceCents + 1;
  if (tier.maxPriceCents === null) return `a partir de ${formatBRL(from ?? 0)}`;
  return from === null ? `até ${formatBRL(tier.maxPriceCents)}` : `${formatBRL(from)} a ${formatBRL(tier.maxPriceCents)}`;
}

function setup(site) {
  const presets = site.channelPresets;
  const printers = site.printerPresets;
  let currentTiers = [];

  /* Valores de partida (exemplo). */
  set('peso', String(EXAMPLE.filamentMg / 1000));
  set('filamento', money(EXAMPLE.filamentCentsPerKg));
  set('horas', String(Math.floor(EXAMPLE.printSeconds / 3600)));
  set('minutos', String(Math.round((EXAMPLE.printSeconds % 3600) / 60)));
  set('unidades', String(EXAMPLE.unitsPerPlate));
  set('maquina-preco', money(EXAMPLE.machinePriceCents));
  set('energia', money(site.defaults.energyCentsPerKwh));
  set('falha', percent(site.defaults.defaultFailureBp));
  set('extras', money(EXAMPLE.extrasCents));
  set('acabamento', String(EXAMPLE.finishingMinutes));
  set('mao-de-obra', money(site.defaults.laborCentsPerHour));
  set('margem', percent(site.defaults.targetMarginBp));

  /* Impressora */
  const printerSelect = byId('impressora');
  fillSelect(printerSelect, [...printers.map((p) => [p.key, `${p.brand} ${p.model}`]), [CUSTOM, 'Outra impressora']]);
  const applyPrinter = () => {
    const printer = printers.find((p) => p.key === printerSelect.value);
    if (!printer) return;
    set('maquina-vida', String(printer.lifespanHours));
    set('maquina-potencia', String(printer.avgPowerWatts));
    set('maquina-manutencao', money(printer.maintenanceCentsPerHour));
  };
  applyPrinter();

  /* Canal de venda */
  const channelSelect = byId('canal');
  fillSelect(channelSelect, [...presets.map((p) => [p.key, p.name]), [CUSTOM, 'Outro canal (preencher as taxas)']]);
  const applyChannel = () => {
    const preset = presets.find((p) => p.key === channelSelect.value);
    const sorted = [...(preset?.tiers ?? [])].sort(
      (a, b) => (a.maxPriceCents ?? Infinity) - (b.maxPriceCents ?? Infinity),
    );
    currentTiers = sorted;
    const tiered = sorted.length > 0;
    for (const field of document.querySelectorAll('[data-campo-taxa]')) field.hidden = tiered;
    byId('faixas').hidden = !tiered;
    byId('faixas-linhas').replaceChildren(
      ...sorted.map((tier, index) =>
        el('tr', {}, [
          el('td', { text: tierRange(sorted, index) }),
          el('td', { text: formatPercentBp(tier.commissionBp) }),
          el('td', { text: formatBRL(tier.fixedFeeCents) }),
        ]),
      ),
    );
    const source = byId('canal-fonte');
    source.replaceChildren();
    if (!preset) {
      set('comissao', '');
      set('taxa-fixa', '');
      return;
    }
    set('comissao', percent(preset.commissionBp));
    set('taxa-fixa', money(preset.fixedFeeCents));
    set('frete', money(preset.avgShippingCents));
    set('anuncios', percent(preset.adsBp));
    set('imposto', percent(preset.taxBp));
    if (preset.notes) source.append(el('span', { text: `${preset.notes} ` }));
    const checked = formatDateBR(preset.verificado_em);
    if (checked) source.append(el('span', { text: `Conferido em ${checked}. ` }));
    if (typeof preset.sourceUrl === 'string' && preset.sourceUrl.startsWith('https://')) {
      source.append(el('a', { text: 'Ver a página oficial', attrs: { href: preset.sourceUrl, rel: 'noopener noreferrer', target: '_blank' } }));
    }
  };
  applyChannel();

  /* Resultado */
  const show = (id, text) => {
    byId(id).textContent = text;
  };
  const clear = (message) => {
    for (const id of ['r-preco', 'r-custo', 'r-taxas', 'r-lucro', 'r-margem']) show(id, '–');
    byId('r-barra').replaceChildren();
    byId('r-legenda').replaceChildren();
    byId('r-sugerido-linha').hidden = true;
    byId('r-aviso').hidden = message === '';
    show('r-aviso', message);
  };

  const update = () => {
    const values = {};
    let allValid = true;
    for (const id of Object.keys(FIELDS)) {
      const hiddenFee = currentTiers.length > 0 && (id === 'comissao' || id === 'taxa-fixa');
      if (hiddenFee) continue;
      const { ok, value } = read(id);
      values[id] = value;
      if (!ok) allValid = false;
    }
    // Um campo pode ter mais de uma entrada (horas e minutos): destaca se qualquer uma falhar.
    for (const field of byId('calc').querySelectorAll('.field')) {
      field.classList.toggle('invalid', field.querySelector('[aria-invalid="true"]') !== null);
    }
    const printSeconds = (values.horas ?? 0) * 3600 + (values.minutos ?? 0) * 60;
    if (!allValid) return clear('Confira os campos destacados: algum valor está vazio ou fora do esperado.');
    if (printSeconds <= 0) return clear('Informe o tempo de impressão.');

    const { cost, suggested, result } = compute({
      filamentMg: values.peso,
      filamentCentsPerKg: values.filamento,
      printSeconds,
      unitsPerPlate: values.unidades,
      machinePriceCents: values['maquina-preco'],
      machineLifespanHours: values['maquina-vida'],
      machinePowerWatts: values['maquina-potencia'],
      machineMaintenanceCentsPerHour: values['maquina-manutencao'],
      failureBp: values.falha,
      extrasCents: values.extras,
      finishingMinutes: values.acabamento,
      laborCentsPerHour: values['mao-de-obra'],
      energyCentsPerKwh: values.energia,
      fees: {
        commissionBp: values.comissao ?? 0,
        fixedFeeCents: values['taxa-fixa'] ?? 0,
        avgShippingCents: values.frete,
        adsBp: values.anuncios,
        taxBp: values.imposto,
        tiers: currentTiers,
      },
      marginBp: values.margem,
      priceCents: values.preco,
    });

    show('r-custo', formatBRL(cost.totalCents));
    const testing = values.preco !== null;
    show('r-titulo', testing ? 'Vendendo por' : 'Preço sugerido');
    byId('r-sugerido-linha').hidden = !(testing && suggested.ok);
    if (suggested.ok) show('r-sugerido', formatBRL(suggested.priceCents));

    let message = '';
    if (!suggested.ok) {
      message = `As taxas do canal (${formatPercentBp(suggested.percentFeesBp)}) somadas à margem desejada (${formatPercentBp(suggested.marginBp)}) chegam a 100% ou mais do preço. Diminua a margem para ver um preço sugerido.`;
    }
    if (!result) {
      clear(message);
      show('r-custo', formatBRL(cost.totalCents));
      return;
    }
    show('r-preco', formatBRL(result.priceCents));
    show('r-taxas', formatBRL(result.feesCents));
    show('r-lucro', formatBRL(result.profitCents));
    show('r-margem', formatPercentBp(result.marginBp, 1));
    byId('r-lucro').className = result.profitCents < 0 ? 'neg' : 'pos';
    renderBreakdown(byId('r-barra'), byId('r-legenda'), cost, result);
    if (result.profitCents < 0) message = 'Com este preço você perde dinheiro a cada venda.';
    byId('r-aviso').hidden = message === '';
    show('r-aviso', message);
  };

  printerSelect.addEventListener('change', () => {
    applyPrinter();
    update();
  });
  channelSelect.addEventListener('change', () => {
    applyChannel();
    update();
  });
  byId('calc').addEventListener('input', update);
  byId('calc').addEventListener('submit', (event) => event.preventDefault());
  update();
}

loadSiteData()
  .then(setup)
  .catch(() => {
    const notice = byId('r-aviso');
    notice.hidden = false;
    notice.textContent = 'Não foi possível carregar os dados da calculadora. Recarregue a página.';
  });
