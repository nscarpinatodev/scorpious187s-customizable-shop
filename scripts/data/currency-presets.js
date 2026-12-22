/**
 * System-specific currency configuration for the shop.
 *
 * The presets and the coin engine live in the shared library
 * (scorpious187s-lib), which keeps one catalog of per-system facts for the
 * whole module family. This file adapts that catalog to the flat preset shape
 * the shop works with — { id, label, denominations, path, getItemValue, ... } —
 * and re-exports the engine operations under their existing names.
 *
 * Prices flow through a single "base unit" (the denomination with value 1 —
 * gp for D&D/PF, caps for Fallout, etc.).
 */
import { SYSTEM_PRESETS, getSystemPreset, getSystemPresetList, detectSystemId, currency } from '../lib.js';

/** A library system preset → the shop's flat currency preset. */
function toCurrencyPreset(preset) {
  return { id: preset.id, label: preset.label, ...preset.currency };
}

/** The currency preset for an id; unknown or currency-less systems get the agnostic one. */
export function getCurrencyPreset(id) {
  const preset = getSystemPreset(id ?? 'custom');
  return toCurrencyPreset(preset.currency ? preset : SYSTEM_PRESETS.custom);
}

/** Every system the library knows a currency for, as { id, label }. */
export function getCurrencyPresetList() {
  return getSystemPresetList(preset => !!preset.currency);
}

/** Auto-detect the active game system; falls back to the agnostic preset. */
export function detectCurrencyPreset() {
  const id = detectSystemId();
  return SYSTEM_PRESETS[id]?.currency ? id : 'custom';
}

// ── Public currency operations (preset-aware) ────────────────────────────────

/** Label of the base denomination (value === 1), e.g. "Gold". */
export const baseLabel = currency.baseLabel;

export const getItemBaseValue = currency.getItemBaseValue;

export const getWealth = currency.getWealth;

/** Adjust wealth by `deltaBase` base units (negative = spend). Returns success. */
export const adjustWealth = currency.adjustWealth;

/** Rounding for bills, and prices written out in real coins ("16 gp 5 sp"). */
export const { roundCoin, lineTotal, wholeCoins, formatPrice } = currency;

/**
 * Whether an actor has somewhere to keep this preset's coins. Writing coins to
 * a field the game system doesn't have is silently dropped, not an error.
 */
export function hasPurse(preset, actor) {
  return !!preset.adjustWealth || preset.denominations.some(d =>
    foundry.utils.getProperty(actor, preset.path(d.key)) !== undefined);
}
