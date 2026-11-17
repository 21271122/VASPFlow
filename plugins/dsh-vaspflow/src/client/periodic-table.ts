/**
 * dsh-vaspflow client: the periodic table used to choose an element's variant.
 *
 * A flat list of 100+ elements is hard to scan, and the element a user wants is
 * almost always found by position rather than by name. This module owns the
 * layout (a compact 18-column table with the lanthanides and actinides on their
 * own rows) and turns one collection's candidates into the cells to draw, so the
 * component only renders what it is given.
 *
 * Pure data and pure functions: no React, no fetch.
 *
 * @module dsh-vaspflow/client/periodic-table
 */
import type { PotcarVariant } from './api';
import { builtinVariantKey } from '../../lib/shared/potcar-defaults.js';

/** Rows 1–7 are the main table; 8–9 hold the f-block. */
export const MAIN_TABLE_ROWS = 7;

/**
 * Where each element sits: `[row, column]` in an 18-column grid.
 *
 * Compact convention: La and Ac occupy group 3 of periods 6 and 7, and the
 * f-block rows therefore start at Ce and Th, so no element appears twice.
 */
const POSITIONS: Record<string, [number, number]> = {
  H: [1, 1], He: [1, 18],
  Li: [2, 1], Be: [2, 2], B: [2, 13], C: [2, 14], N: [2, 15], O: [2, 16], F: [2, 17], Ne: [2, 18],
  Na: [3, 1], Mg: [3, 2], Al: [3, 13], Si: [3, 14], P: [3, 15], S: [3, 16], Cl: [3, 17], Ar: [3, 18],
  K: [4, 1], Ca: [4, 2], Sc: [4, 3], Ti: [4, 4], V: [4, 5], Cr: [4, 6], Mn: [4, 7], Fe: [4, 8],
  Co: [4, 9], Ni: [4, 10], Cu: [4, 11], Zn: [4, 12], Ga: [4, 13], Ge: [4, 14], As: [4, 15], Se: [4, 16], Br: [4, 17], Kr: [4, 18],
  Rb: [5, 1], Sr: [5, 2], Y: [5, 3], Zr: [5, 4], Nb: [5, 5], Mo: [5, 6], Tc: [5, 7], Ru: [5, 8],
  Rh: [5, 9], Pd: [5, 10], Ag: [5, 11], Cd: [5, 12], In: [5, 13], Sn: [5, 14], Sb: [5, 15], Te: [5, 16], I: [5, 17], Xe: [5, 18],
  Cs: [6, 1], Ba: [6, 2], La: [6, 3], Hf: [6, 4], Ta: [6, 5], W: [6, 6], Re: [6, 7], Os: [6, 8],
  Ir: [6, 9], Pt: [6, 10], Au: [6, 11], Hg: [6, 12], Tl: [6, 13], Pb: [6, 14], Bi: [6, 15], Po: [6, 16], At: [6, 17], Rn: [6, 18],
  Fr: [7, 1], Ra: [7, 2], Ac: [7, 3], Rf: [7, 4], Db: [7, 5], Sg: [7, 6], Bh: [7, 7], Hs: [7, 8],
  Mt: [7, 9], Ds: [7, 10], Rg: [7, 11], Cn: [7, 12], Nh: [7, 13], Fl: [7, 14], Mc: [7, 15], Lv: [7, 16], Ts: [7, 17], Og: [7, 18],
  Ce: [8, 3], Pr: [8, 4], Nd: [8, 5], Pm: [8, 6], Sm: [8, 7], Eu: [8, 8], Gd: [8, 9], Tb: [8, 10],
  Dy: [8, 11], Ho: [8, 12], Er: [8, 13], Tm: [8, 14], Yb: [8, 15], Lu: [8, 16],
  Th: [9, 3], Pa: [9, 4], U: [9, 5], Np: [9, 6], Pu: [9, 7], Am: [9, 8], Cm: [9, 9], Bk: [9, 10],
  Cf: [9, 11], Es: [9, 12], Fm: [9, 13], Md: [9, 14], No: [9, 15], Lr: [9, 16],
};

/** Every element symbol the table draws, in atomic-number order. */
export const TABLE_SYMBOLS: string[] = Object.keys(POSITIONS);

/** Where one element sits, or undefined for a symbol the table does not know. */
export function elementPosition(symbol: string): [number, number] | undefined {
  return POSITIONS[symbol];
}

/** One drawn cell: the element, where it goes, and what to write on it. */
export interface PeriodicCell {
  symbol: string;
  row: number;
  column: number;
  /** Candidates of this element in the chosen set; empty when the set lacks it. */
  variants: PotcarVariant[];
  /** False when the set has no potential for this element. */
  available: boolean;
  /** The stored decision (a variant key), undefined when nothing was decided. */
  current?: string;
  /** The line under the symbol: the variant, 默认, 未选, or — when unavailable. */
  caption: string;
  /** True when several variants exist and none may be assumed. */
  needsChoice: boolean;
  /** True when the f-block rows are drawn below the main table. */
  fBlock: boolean;
  /** Tooltip: the full identity of what is currently chosen. */
  title: string;
}

/** `默认` for the bare element, else the variant spelling. */
function labelOf(variant: string): string {
  return variant === '' ? '默认' : variant;
}

/**
 * The candidate a bare request would use, mirroring the host's rule.
 *
 *  1. the directory named exactly like the element is that element's default
 *     potential; `H_AE/`, `B_GW/`, `Ti_pv/` are variants. Without this the tile
 *     for hydrogen said 未选 even though a plain PAW `H` sits right there.
 *  2. the plugin's built-in pick, for elements a set ships only as variants
 *     (K → `pv`, Ba → `sv`, …), so those tiles show a value instead of asking.
 *  3. a lone bare candidate, then a lone candidate.
 * @param variants - the element's candidates.
 * @param symbol - the element symbol.
 * @returns the implied candidate, or undefined when a choice is genuinely needed.
 */
function implicitCandidate(variants: PotcarVariant[], symbol: string): PotcarVariant | undefined {
  const bare = variants.filter((variant) => variant.variant === '');
  const canonical = bare.find((variant) => variant.folder === symbol);
  if (canonical) return canonical;
  const builtin = builtinVariantKey(symbol, variants);
  if (builtin !== undefined) {
    const chosen = variants.find((variant) => (variant.key ?? variant.variant) === builtin);
    if (chosen) return chosen;
  }
  if (bare.length === 1) return bare[0];
  if (variants.length === 1) return variants[0];
  return undefined;
}

/**
 * Build the cells to draw for one collection.
 *
 * Elements the set does not hold are still drawn — the table is a table, and a
 * gap tells the user more than an absent tile — but they are marked unavailable
 * and carry no menu.
 * @param elements - the collection's candidates, keyed by symbol.
 * @param mappings - the stored element -> variant decisions.
 * @returns cells in atomic-number order, each with its grid position.
 */
export function buildPeriodicCells(
  elements: Record<string, PotcarVariant[]>,
  mappings: Record<string, string>,
): PeriodicCell[] {
  const cells: PeriodicCell[] = [];
  for (const symbol of TABLE_SYMBOLS) {
    const [row, column] = POSITIONS[symbol];
    const variants = elements[symbol] ?? [];
    const available = variants.length > 0;
    const hasStored = Object.prototype.hasOwnProperty.call(mappings, symbol);
    const current = hasStored ? mappings[symbol] : undefined;
    const implicit = available && current === undefined ? implicitCandidate(variants, symbol) : undefined;

    let caption: string;
    if (!available) caption = '—';
    else if (current !== undefined) caption = labelOf(current);
    else if (implicit) caption = labelOf(implicit.variant);
    else caption = '未选';

    const needsChoice = available && current === undefined && implicit === undefined && variants.length > 1;

    const chosen = current !== undefined
      ? variants.find((variant) => (variant.key ?? variant.variant) === current) ?? variants.find((variant) => variant.variant === current)
      : implicit;
    const title = available
      ? `${symbol}${chosen ? ` · ${chosen.titel}${chosen.date ? ` ${chosen.date}` : ''} · ENMAX ${chosen.enmax ?? '—'}` : ' · 未选择'}`
      : `${symbol} · 该集合中没有这个元素`;

    cells.push({
      symbol, row, column, variants, available,
      ...(current === undefined ? {} : { current }),
      caption, needsChoice, fBlock: row > MAIN_TABLE_ROWS, title,
    });
  }
  return cells;
}

/** A one-line summary of how many elements still need a decision. */
export function periodicSummary(cells: PeriodicCell[]): { available: number; decided: number; needing: number } {
  return {
    available: cells.filter((cell) => cell.available).length,
    decided: cells.filter((cell) => cell.current !== undefined).length,
    needing: cells.filter((cell) => cell.needsChoice).length,
  };
}
