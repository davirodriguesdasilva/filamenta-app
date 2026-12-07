/* ARQUIVO GERADO por scripts/sync-public-repo.mjs no repositório do app. Não edite aqui. */

// packages/shared/src/constants.ts
var IMPORT_LIMITS = {
  sliceFileMaxBytes: 300 * 1024 * 1024,
  spreadsheetMaxBytes: 25 * 1024 * 1024,
  zipMaxEntryBytes: 64 * 1024 * 1024,
  zipMaxTotalBytes: 256 * 1024 * 1024,
  zipMaxRatio: 200,
  spreadsheetMaxRows: 2e4
};

// packages/shared/src/money/index.ts
function divRound(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) {
    throw new RangeError("divRound: valores inválidos");
  }
  if (denominator === 0) throw new RangeError("divRound: divisão por zero");
  const negative = numerator < 0 !== denominator < 0;
  const n = Math.abs(numerator);
  const d = Math.abs(denominator);
  const q = Math.floor(n / d);
  const r = n - q * d;
  const rounded = r * 2 >= d ? q + 1 : q;
  return negative ? -rounded : rounded;
}
function applyBp(cents, bp) {
  return divRound(cents * bp, 1e4);
}
function groupThousands(digits) {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}
function formatBRL(cents, options = {}) {
  const symbol = options.symbol ?? true;
  const value = Math.round(cents);
  const negative = value < 0;
  const abs = Math.abs(value);
  const reais = Math.floor(abs / 100);
  const centavos = abs % 100;
  const body = `${groupThousands(String(reais))},${String(centavos).padStart(2, "0")}`;
  return `${negative ? "-" : ""}${symbol ? "R$ " : ""}${body}`;
}
function parseBRL(text) {
  const parsed = parseDecimal(text);
  if (parsed === null) return null;
  return decimalToScaledInt(parsed, 2);
}
function parseDecimal(text) {
  let s = text.trim().replace(/^R\$\s*/i, "").replace(/\s/g, "").replace(/%$/, "");
  if (s === "") return null;
  let negative = false;
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  }
  if (!/^[\d.,]+$/.test(s) || !/\d/.test(s)) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let intPart;
  let fracPart = "";
  if (lastComma >= 0) {
    intPart = s.slice(0, lastComma).replace(/[.,]/g, "");
    fracPart = s.slice(lastComma + 1).replace(/[.,]/g, "");
  } else if (lastDot >= 0) {
    const after = s.slice(lastDot + 1);
    const dots = s.split(".").length - 1;
    if (dots === 1 && after.length !== 3) {
      intPart = s.slice(0, lastDot);
      fracPart = after;
    } else {
      intPart = s.replace(/\./g, "");
    }
  } else {
    intPart = s;
  }
  if (intPart === "") intPart = "0";
  return { negative, intPart, fracPart };
}
function decimalToScaledInt(parsed, scale) {
  const frac = (parsed.fracPart + "0".repeat(scale + 1)).slice(0, scale + 1);
  const kept = frac.slice(0, scale);
  const next = Number(frac.charAt(scale));
  let value = Number(parsed.intPart + kept);
  if (next >= 5) value += 1;
  return parsed.negative ? -value : value;
}
function parseScaled(text, scale) {
  const parsed = parseDecimal(text);
  if (parsed === null) return null;
  return decimalToScaledInt(parsed, scale);
}
function formatScaled(value, scale, options = {}) {
  const maxDecimals = Math.min(options.maxDecimals ?? scale, scale);
  const minDecimals = Math.min(options.minDecimals ?? 0, maxDecimals);
  const thousands = options.thousands ?? true;
  const reduced = divRound(value, 10 ** (scale - maxDecimals));
  const negative = reduced < 0;
  const abs = Math.abs(reduced);
  const factor = 10 ** maxDecimals;
  const intPart = Math.floor(abs / factor);
  let frac = maxDecimals > 0 ? String(abs % factor).padStart(maxDecimals, "0") : "";
  while (frac.length > minDecimals && frac.endsWith("0")) frac = frac.slice(0, -1);
  const intText = thousands ? groupThousands(String(intPart)) : String(intPart);
  return `${negative ? "-" : ""}${intText}${frac ? "," + frac : ""}`;
}
function formatPercentBp(bp, maxDecimals = 2) {
  return `${formatScaled(bp, 2, { maxDecimals })}%`;
}
function parsePercentToBp(text) {
  return parseScaled(text, 2);
}

// packages/shared/src/cost-engine/index.ts
var MILLI = 1e3;
function depreciationMilli(machine, seconds) {
  if (machine.lifespanHours <= 0) return 0;
  return divRound(machine.purchasePriceCents * MILLI * seconds, machine.lifespanHours * 3600);
}
function energyMilli(machine, seconds, energyCentsPerKwh) {
  return divRound(machine.avgPowerWatts * seconds * energyCentsPerKwh, 3600);
}
function maintenanceMilli(machine, seconds) {
  return divRound(machine.maintenanceCentsPerHour * MILLI * seconds, 3600);
}
function filamentCostMilli(milligrams, costPerKgCents) {
  return divRound(milligrams * costPerKgCents, 1e3);
}
function plateCost(plate, energyCentsPerKwh) {
  let materialMilli = 0;
  for (const f of plate.filaments) {
    materialMilli += filamentCostMilli(f.milligrams, f.costPerKgCents);
  }
  let machineMilli = 0;
  if (plate.machine) {
    machineMilli = depreciationMilli(plate.machine, plate.printSeconds) + energyMilli(plate.machine, plate.printSeconds, energyCentsPerKwh) + maintenanceMilli(plate.machine, plate.printSeconds);
  }
  const failureMilli = divRound((materialMilli + machineMilli) * plate.failureRateBp, 1e4);
  const totalMilli = materialMilli + machineMilli + failureMilli;
  return {
    materialMilli,
    machineMilli,
    failureMilli,
    totalMilli,
    totalCents: divRound(totalMilli, MILLI)
  };
}
function unitCost(input) {
  let materialMilli = 0;
  let machineMilli = 0;
  let failureMilli = 0;
  for (const plate of input.plates) {
    const units = Math.max(1, plate.unitsPerPlate);
    const cost = plateCost(plate, input.energyCentsPerKwh);
    materialMilli += divRound(cost.materialMilli, units);
    machineMilli += divRound(cost.machineMilli, units);
    failureMilli += divRound(cost.failureMilli, units);
  }
  let extrasCents = 0;
  for (const extra of input.extras) extrasCents += extra.unitCostCents * extra.quantity;
  const finishingCents = divRound(input.finishingMinutes * input.laborCentsPerHour, 60);
  const materialCents = divRound(materialMilli, MILLI);
  const machineCents = divRound(machineMilli, MILLI);
  const failureCents = divRound(failureMilli, MILLI);
  return {
    materialCents,
    machineCents,
    failureCents,
    extrasCents,
    finishingCents,
    totalCents: materialCents + machineCents + failureCents + extrasCents + finishingCents
  };
}
function sortedTiers(fees) {
  return [...fees.tiers ?? []].sort(
    (a, b) => (a.maxPriceCents ?? Infinity) - (b.maxPriceCents ?? Infinity)
  );
}
function feesForPrice(fees, priceCents) {
  const tiers = sortedTiers(fees);
  if (tiers.length === 0) return fees;
  const tier = tiers.find((t) => t.maxPriceCents === null || priceCents <= t.maxPriceCents) ?? tiers[tiers.length - 1];
  return { ...fees, commissionBp: tier.commissionBp, fixedFeeCents: tier.fixedFeeCents, tiers: [] };
}
function percentFeesBp(fees) {
  return fees.commissionBp + fees.taxBp + fees.adsBp;
}
function fixedFeesCents(fees) {
  return fees.fixedFeeCents + fees.avgShippingCents;
}
function suggestFlat(unitCostCents, fees, marginBp) {
  const p = percentFeesBp(fees);
  const denominatorBp = 1e4 - p - marginBp;
  if (denominatorBp <= 0) {
    return { ok: false, reason: "FEES_PLUS_MARGIN_TOO_HIGH", percentFeesBp: p, marginBp };
  }
  const numerator = (unitCostCents + fixedFeesCents(fees)) * 1e4;
  return { ok: true, priceCents: Math.ceil(numerator / denominatorBp) };
}
function suggestPrice(unitCostCents, fees, marginBp) {
  const tiers = sortedTiers(fees);
  if (tiers.length === 0) return suggestFlat(unitCostCents, fees, marginBp);
  let floorCents = 0;
  let lastFailure = null;
  for (const tier of tiers) {
    const flat = {
      ...fees,
      commissionBp: tier.commissionBp,
      fixedFeeCents: tier.fixedFeeCents,
      tiers: []
    };
    const result = suggestFlat(unitCostCents, flat, marginBp);
    if (!result.ok) {
      lastFailure = result;
    } else {
      const price = Math.max(result.priceCents, floorCents);
      if (tier.maxPriceCents === null || price <= tier.maxPriceCents) {
        return { ok: true, priceCents: price };
      }
    }
    if (tier.maxPriceCents !== null) floorCents = tier.maxPriceCents + 1;
  }
  return lastFailure ?? {
    ok: false,
    reason: "FEES_PLUS_MARGIN_TOO_HIGH",
    percentFeesBp: percentFeesBp(fees),
    marginBp
  };
}
function priceResult(unitCostCents, channelFees, priceCents) {
  const fees = feesForPrice(channelFees, priceCents);
  const commissionCents = applyBp(priceCents, fees.commissionBp);
  const taxCents = applyBp(priceCents, fees.taxBp);
  const adsCents = applyBp(priceCents, fees.adsBp);
  const feesCents = commissionCents + taxCents + adsCents + fees.fixedFeeCents + fees.avgShippingCents;
  const profitCents = priceCents - unitCostCents - feesCents;
  const marginBp = priceCents > 0 ? divRound(profitCents * 1e4, priceCents) : 0;
  return {
    priceCents,
    unitCostCents,
    commissionCents,
    taxCents,
    adsCents,
    fixedFeeCents: fees.fixedFeeCents,
    shippingCents: fees.avgShippingCents,
    feesCents,
    profitCents,
    marginBp
  };
}
function breakdownBars(cost, result) {
  const entries = [
    ["material", cost.materialCents],
    ["machine", cost.machineCents],
    ["failure", cost.failureCents],
    ["extras", cost.extrasCents],
    ["finishing", cost.finishingCents],
    ["fees", result.feesCents],
    ["profit", result.profitCents]
  ];
  return entries.map(([key, cents]) => ({
    key,
    cents,
    shareBp: result.priceCents > 0 ? divRound(Math.max(0, cents) * 1e4, result.priceCents) : 0
  }));
}
export {
  breakdownBars,
  feesForPrice,
  formatBRL,
  formatPercentBp,
  parseBRL,
  parsePercentToBp,
  parseScaled,
  priceResult,
  suggestPrice,
  unitCost
};
