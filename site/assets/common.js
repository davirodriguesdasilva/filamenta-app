// Funções usadas pelas duas páginas do site. As contas vêm de cost-engine.js, que é o
// motor de custo do próprio app, empacotado para o navegador.
import { breakdownBars, formatBRL, formatPercentBp, priceResult, suggestPrice, unitCost } from './cost-engine.js';

export async function loadSiteData() {
  const response = await fetch('data/site.json', { cache: 'no-cache' });
  if (!response.ok) throw new Error('Dados do site indisponíveis.');
  return response.json();
}

/** Cria um elemento. O texto entra sempre por textContent, nunca como HTML. */
export function el(tag, options = {}, children = []) {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

export const BAR_LABELS = {
  material: 'Material',
  machine: 'Máquina',
  failure: 'Falhas',
  extras: 'Extras e embalagem',
  finishing: 'Acabamento',
  fees: 'Taxas do canal',
  profit: 'Lucro',
};

/** Barra de composição do preço e legenda (material, máquina, falhas, extras, taxas, lucro). */
export function renderBreakdown(barEl, legendEl, cost, result) {
  const bars = breakdownBars(cost, result);
  barEl.replaceChildren();
  legendEl.replaceChildren();
  const parts = [];
  for (const bar of bars) {
    const hidden = bar.cents === 0 && bar.key !== 'profit';
    if (hidden) continue;
    if (bar.shareBp > 0) {
      const segment = el('span', { class: `k-${bar.key}` });
      segment.style.flexGrow = String(bar.shareBp);
      barEl.append(segment);
    }
    const label = BAR_LABELS[bar.key];
    const share = formatPercentBp(bar.shareBp, 1);
    parts.push(`${label} ${share}`);
    legendEl.append(
      el('li', {}, [
        el('span', { class: `dot k-${bar.key}` }),
        el('span', { text: label }),
        el('span', { class: 'value', text: formatBRL(bar.cents) }),
        el('span', { class: 'share', text: share }),
      ]),
    );
  }
  barEl.setAttribute('aria-label', `Composição do preço: ${parts.join(', ')}.`);
}

/** Exemplo usado na página inicial e como valores de partida da calculadora. */
export const EXAMPLE = {
  filamentMg: 85_000,
  filamentCentsPerKg: 11_000,
  printSeconds: 3 * 3600 + 20 * 60,
  unitsPerPlate: 1,
  machinePriceCents: 250_000,
  extrasCents: 150,
  finishingMinutes: 2,
};

/** Calcula custo, preço sugerido e resultado a partir de valores já convertidos em inteiros. */
export function compute(input) {
  const cost = unitCost({
    plates: [
      {
        printSeconds: input.printSeconds,
        unitsPerPlate: input.unitsPerPlate,
        filaments: [{ milligrams: input.filamentMg, costPerKgCents: input.filamentCentsPerKg }],
        machine: {
          purchasePriceCents: input.machinePriceCents,
          lifespanHours: input.machineLifespanHours,
          avgPowerWatts: input.machinePowerWatts,
          maintenanceCentsPerHour: input.machineMaintenanceCentsPerHour,
        },
        failureRateBp: input.failureBp,
      },
    ],
    extras: [{ unitCostCents: input.extrasCents, quantity: 1 }],
    finishingMinutes: input.finishingMinutes,
    laborCentsPerHour: input.laborCentsPerHour,
    energyCentsPerKwh: input.energyCentsPerKwh,
  });
  const suggested = suggestPrice(cost.totalCents, input.fees, input.marginBp);
  const priceCents = input.priceCents ?? (suggested.ok ? suggested.priceCents : null);
  const result = priceCents === null ? null : priceResult(cost.totalCents, input.fees, priceCents);
  return { cost, suggested, result };
}

/** Taxas de um modelo de canal no formato que o motor de custo espera. */
export function feesFromPreset(preset) {
  return {
    commissionBp: preset.commissionBp,
    taxBp: preset.taxBp,
    adsBp: preset.adsBp,
    fixedFeeCents: preset.fixedFeeCents,
    avgShippingCents: preset.avgShippingCents,
    tiers: preset.tiers ?? [],
  };
}

export function formatDateBR(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate ?? '');
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
}
