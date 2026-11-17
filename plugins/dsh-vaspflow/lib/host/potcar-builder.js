/**
 * dsh-vaspflow host: assemble one POTCAR from a local library.
 *
 * The assembly follows VASP's rule exactly: the output is the byte-for-byte
 * concatenation of one complete dataset per POSCAR species group, in POSCAR
 * order, including repeated groups. Nothing is reordered, deduplicated,
 * re-encoded or edited — and nothing is written unless every group resolved.
 *
 * Separation of concerns:
 * - {@link planPotcarAssembly} resolves species -> (collection, variant) with no
 *   file reads; it is what a preview and the model see;
 * - {@link assemblePotcar} reads and validates the real datasets and produces
 *   the bytes plus per-segment hashes;
 * - {@link writePotcarAtomic} writes one target POTCAR through a temporary file
 *   and an atomic replace, so a failure never leaves a half-written POTCAR.
 *
 * @module dsh-vaspflow/host/potcar-builder
 */
import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { readPotcarFile } from './potcar-library.js';
import { builtinVariantKey } from '../shared/potcar-defaults.js';

/** The variant key used when the user means "the bare element" (e.g. `Ti`). */
export const DEFAULT_VARIANT = '';

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function variantLabel(variant) {
  return variant === DEFAULT_VARIANT ? '默认' : variant;
}

/** The key a candidate is selected by: its variant, or its folder on a collision. */
function candidateKey(candidate) {
  return candidate?.key ?? candidate?.variant ?? '';
}

/** `O_GW（28Sep2005）` — the label that tells two same-named releases apart. */
function candidateLabel(candidate) {
  const name = candidate?.collides ? (candidate.folder ?? candidate.variant) : variantLabel(candidate?.variant);
  return candidate?.date ? `${name}（${candidate.date}）` : name;
}

/**
 * Report a collection's available variants for the elements a structure needs.
 * @param species - POSCAR species groups, in order.
 * @param collection - an indexed collection (see `indexCollection`).
 * @returns one row per distinct element with its variants and whether a choice is needed.
 */
export function describeCollectionChoice(species, collection) {
  const elements = collection?.elements ?? {};
  const rows = [];
  for (const element of [...new Set(Array.isArray(species) ? species : [])]) {
    const candidates = elements[element] ?? [];
    const fallback = defaultCandidate(candidates);
    rows.push({
      element,
      available: candidates.map((candidate) => ({
        // `key` is what a request selects; `label` is what a human reads.
        key: candidateKey(candidate),
        label: candidateLabel(candidate),
        variant: candidate.variant,
        titel: candidate.titel,
        date: candidate.date ?? '',
        folder: candidate.folder,
        collides: candidate.collides === true,
        zval: candidate.zval,
        enmax: candidate.enmax,
      })),
      /** The dataset a bare request would use, when one is unambiguous. */
      defaultKey: fallback.chosen ? candidateKey(fallback.chosen) : null,
      needsChoice: candidates.length > 0 && fallback.chosen === null,
      missing: candidates.length === 0,
    });
  }
  return rows;
}

/**
 * The potential a request gets when it names no variant.
 *
 * Order matters:
 *  1. the directory named exactly like the element — `H/`, `Ti/`, `Fe/` — is that
 *     element's default potential; `H_AE/`, `B_GW/`, `Ti_pv/` are variants. Without
 *     this rule a special dataset sharing the empty variant blocks the real
 *     default: `H_AE` (all-electron, ENMAX 1000) made every structure containing
 *     hydrogen unassemblable.
 *  2. the plugin's built-in pick, for elements a set ships only as variants
 *     (K, Ca, Rb, Nb → `pv`; Sr, Y, Zr, Cs, Ba → `sv`). See
 *     `shared/potcar-defaults.js` for why.
 *  3. a lone bare candidate, then a lone candidate.
 * Anything else is a genuine choice and is reported.
 * @param candidates - the element's candidates.
 * @returns `{ chosen, ambiguous }`.
 */
function defaultCandidate(candidates) {
  const bare = candidates.filter((candidate) => candidate.variant === DEFAULT_VARIANT);
  const canonical = bare.find((candidate) => candidate.folder === candidate.element);
  if (canonical) return { chosen: canonical, ambiguous: [] };
  const builtin = builtinVariantKey(candidates[0]?.element, candidates);
  if (builtin !== undefined) {
    const chosen = candidates.find((candidate) => candidateKey(candidate) === builtin);
    if (chosen) return { chosen, ambiguous: [] };
  }
  if (bare.length === 1) return { chosen: bare[0], ambiguous: [] };
  if (candidates.length === 1) return { chosen: candidates[0], ambiguous: [] };
  return { chosen: null, ambiguous: bare.length > 1 ? bare : candidates };
}

/**
 * Resolve one element's candidates against a requested selection key.
 *
 * A request may name the variant (`pv`) or the folder (`O_GW_new`, `Ti_pv`): the
 * folder is what the user reads in their library, and it is unique per element,
 * so accepting it removes a pointless translation step.
 *
 * The result distinguishes three failures, because the user acts differently on
 * each: `missing` (nothing matches), `ambiguous` (a name matches several
 * datasets), and `undecided` (several variants and no choice was made).
 * @param candidates - the element's candidates.
 * @param requested - the requested key, or undefined to fall back to the default.
 * @returns `{ chosen, kind, reason, options }`.
 */
function chooseCandidate(candidates, requested) {
  const options = () => candidates.map((candidate) => ({ key: candidateKey(candidate), label: candidateLabel(candidate) }));
  if (requested !== undefined) {
    const exact = candidates.find((candidate) => candidateKey(candidate) === requested)
      ?? candidates.find((candidate) => candidate.folder === requested);
    if (exact) return { chosen: exact, kind: null, reason: null, options: [] };
    const byVariant = candidates.filter((candidate) => candidate.variant === requested);
    if (byVariant.length === 1) return { chosen: byVariant[0], kind: null, reason: null, options: [] };
    if (byVariant.length > 1) {
      return {
        chosen: null,
        kind: 'ambiguous',
        reason: `变体 "${variantLabel(requested)}" 在该集合里有 ${byVariant.length} 个同名数据集，需要用完整键选择：${byVariant.map(candidateLabel).join('、')}`,
        options: byVariant.map((candidate) => ({ key: candidateKey(candidate), label: candidateLabel(candidate) })),
      };
    }
    return {
      chosen: null,
      kind: 'missing',
      reason: `集合中没有变体 "${variantLabel(requested)}"（可用：${candidates.map(candidateLabel).join('、')}）`,
      options: options(),
    };
  }
  const fallback = defaultCandidate(candidates);
  if (fallback.chosen) return { chosen: fallback.chosen, kind: null, reason: null, options: [] };
  return {
    chosen: null,
    kind: 'undecided',
    reason: null,
    options: fallback.ambiguous.map((candidate) => ({ key: candidateKey(candidate), label: candidateLabel(candidate) })),
  };
}

/**
 * Resolve the species order into concrete datasets without reading files.
 *
 * Duplicate species groups stay duplicated: VASP expects one POTCAR dataset per
 * POSCAR group, so a structure written `Ti O Ti` gets three datasets.
 * @param input - species order, the target collection, and the confirmed variants.
 * @param input.species - POSCAR species groups, in POSCAR order.
 * @param input.collection - the indexed collection to assemble from (one set only).
 * @param input.variants - confirmed `element -> variant` mapping; unknown keys are ignored.
 * @returns `{ segments, missing, ambiguous, errors, warnings, ok }`.
 */
export function planPotcarAssembly(input) {
  const species = Array.isArray(input?.species) ? input.species.filter((element) => typeof element === 'string' && element !== '') : [];
  const collection = input?.collection ?? null;
  const variants = input?.variants && typeof input.variants === 'object' ? input.variants : {};
  const otherCollections = Array.isArray(input?.otherCollections) ? input.otherCollections : [];
  const errors = [];
  const warnings = [];
  const missing = [];
  const ambiguous = [];
  const segments = [];

  if (species.length === 0) {
    errors.push('没有物种组可以组装：POSCAR 未给出元素名，需要在 potcarRecipe.species 中显式给出物种组顺序');
  }
  if (!collection) {
    errors.push('没有可用的势库集合：请先在插件设置中选择势库和集合');
  }

  const seenMissing = new Set();
  const seenAmbiguous = new Set();
  for (const element of species) {
    if (!collection) {
      if (!seenMissing.has(element)) {
        seenMissing.add(element);
        missing.push({ element, reason: '未选择势库集合' });
      }
      continue;
    }
    const candidates = collection.elements?.[element] ?? [];
    if (candidates.length === 0) {
      if (!seenMissing.has(element)) {
        seenMissing.add(element);
        missing.push({ element, reason: `集合 ${collection.name || collection.id} 中没有 ${element}` });
        // First period policy: a gap is reported and never filled from another
        // set. Say where the element does exist so the user can switch sets
        // deliberately, and state the rule even when it exists nowhere.
        const selected = collection.name || collection.id;
        const elsewhere = otherCollections.find((candidate) => (candidate.elements?.[element] ?? []).length > 0);
        warnings.push(elsewhere
          ? `元素 ${element} 在集合 ${elsewhere.name || elsewhere.id} 中存在，但不在所选集合 ${selected} 中；不会自动混用不同的集合`
          : `元素 ${element} 不在所选集合 ${selected} 中；不会自动混用不同的集合，也不会改用别的势库补齐`);
      }
      continue;
    }
    const requested = Object.prototype.hasOwnProperty.call(variants, element) ? variants[element] : undefined;
    const choice = chooseCandidate(candidates, requested);
    if (choice.chosen) {
      segments.push({
        element: choice.chosen.element,
        key: candidateKey(choice.chosen),
        variant: choice.chosen.variant,
        titel: choice.chosen.titel,
        date: choice.chosen.date ?? '',
        functional: choice.chosen.functional,
        zval: choice.chosen.zval,
        enmax: choice.chosen.enmax,
        source: choice.chosen.path,
        compressed: choice.chosen.compressed,
      });
    } else if (choice.kind === 'missing') {
      // A named selection that matches nothing is a gap, never a silent fallback.
      const key = `${element}:${requested ?? ''}`;
      if (!seenMissing.has(key)) {
        seenMissing.add(key);
        missing.push({ element, reason: choice.reason, options: choice.options });
      }
    } else if (!seenAmbiguous.has(element)) {
      // The datasets exist; the build just cannot pick one on the user's behalf.
      seenAmbiguous.add(element);
      ambiguous.push({
        element,
        reason: choice.reason ?? `需要先选择 ${element} 的变体`,
        variants: candidates.map((candidate) => candidate.variant),
        options: choice.options,
      });
    }
  }

  if (ambiguous.length > 0) {
    errors.push(`需要确认变体：${ambiguous.map((entry) => {
      const labels = (entry.options ?? []).map((option) => option.label).join('、');
      return labels === '' ? entry.element : `${entry.element} 可选 ${labels}`;
    }).join('；')}`);
  }
  if (missing.length > 0) {
    errors.push(`缺少势文件：${missing.map((entry) => `${entry.element}（${entry.reason}）`).join('；')}`);
  }
  if (segments.length === species.length && species.length > 0) {
    const functional = new Set(segments.map((segment) => segment.functional).filter(Boolean));
    if (functional.size > 1) warnings.push(`同一集合内出现多种泛函写法：${[...functional].join('、')}；同一个 POTCAR 混用泛函会影响结果可比性`);
  }

  return {
    ok: errors.length === 0 && segments.length === species.length,
    segments,
    missing,
    ambiguous,
    errors,
    warnings,
    libraryId: collection?.libraryId ?? '',
    collectionId: collection?.id ?? '',
    collectionName: collection?.name ?? '',
    version: collection?.version ?? '',
    species,
  };
}

/** Pick the dataset of one source file that the plan resolved. */
function selectDataset(file, segment) {
  const wantedTitel = segment.titel;
  const matches = file.datasets.filter((dataset) => dataset.titel === wantedTitel);
  if (matches.length === 1) return { dataset: matches[0], error: null };
  if (matches.length === 0) {
    return { dataset: null, error: `${segment.source} 中没有 TITEL=${wantedTitel} 的完整数据段` };
  }
  return { dataset: null, error: `${segment.source} 中存在 ${matches.length} 个 TITEL=${wantedTitel} 的数据段，无法确定用哪一个` };
}

/**
 * Read, validate and concatenate the planned datasets.
 *
 * Every dataset must come from the same collection (the plan guarantees it),
 * carry the element/variant the plan resolved, and be terminated by its own
 * `End of Dataset` marker.
 * @param plan - the result of {@link planPotcarAssembly}.
 * @returns `{ ok, buffer, hash, maxEnmax, segments, errors }`.
 */
export function assemblePotcar(plan) {
  const errors = [...(plan?.errors ?? [])];
  const segments = [];
  const buffers = [];
  let maxEnmax = null;

  if (!plan?.ok) {
    return { ok: false, buffer: null, hash: '', maxEnmax: null, segments: [], errors };
  }

  for (const segment of plan.segments) {
    const file = readPotcarFile(segment.source);
    if (file.error) {
      errors.push(`${segment.element}：${file.error}`);
      continue;
    }
    const { dataset, error } = selectDataset(file, segment);
    if (error) {
      errors.push(error);
      continue;
    }
    if (dataset.symbol !== segment.element) {
      errors.push(`${segment.source} 的实际元素是 ${dataset.symbol}，与计划的 ${segment.element} 不一致`);
      continue;
    }
    if (dataset.variant !== segment.variant) {
      errors.push(`${segment.source} 的实际变体是 ${variantLabel(dataset.variant)}，与计划的 ${variantLabel(segment.variant)} 不一致`);
      continue;
    }
    // Two releases can share one TITEL (`O_GW` 28Sep2005 and 19Mar2012); the date
    // is what tells them apart, so a swapped file is caught instead of used.
    if (segment.date && dataset.date && segment.date !== dataset.date) {
      errors.push(`${segment.source} 的实际发布版本是 ${dataset.date}，与计划的 ${segment.date} 不一致`);
      continue;
    }
    buffers.push(dataset.bytes);
    segments.push({
      element: dataset.symbol,
      key: segment.key ?? segment.variant,
      variant: dataset.variant,
      titel: dataset.titel,
      date: dataset.date ?? '',
      functional: dataset.functional,
      zval: dataset.zval,
      enmax: dataset.enmax,
      bytes: dataset.bytes.length,
      sha256: sha256(dataset.bytes),
      source: segment.source,
      sourceSha256: file.sourceSha256,
      compressed: file.compressed,
    });
    if (typeof dataset.enmax === 'number' && Number.isFinite(dataset.enmax)) {
      maxEnmax = maxEnmax === null ? dataset.enmax : Math.max(maxEnmax, dataset.enmax);
    }
  }

  if (errors.length > 0 || segments.length !== plan.segments.length) {
    return { ok: false, buffer: null, hash: '', maxEnmax, segments, errors };
  }
  const buffer = Buffer.concat(buffers);
  return { ok: true, buffer, hash: sha256(buffer), maxEnmax, segments, errors: [] };
}

/** Metadata-only view of an assembled POTCAR (safe to put in tool results). */
export function summarizePotcarPlan(plan, assembly, extra = {}) {
  return {
    libraryId: plan?.libraryId ?? '',
    collectionId: plan?.collectionId ?? '',
    collectionName: plan?.collectionName ?? '',
    version: plan?.version ?? '',
    segments: (assembly?.segments ?? []).map((segment) => ({
      element: segment.element,
      key: segment.key ?? segment.variant,
      variant: segment.variant,
      titel: segment.titel,
      date: segment.date ?? '',
      functional: segment.functional,
      zval: segment.zval,
      enmax: segment.enmax,
      source: segment.source,
      sha256: segment.sha256,
      bytes: segment.bytes,
    })),
    hash: assembly?.hash ?? '',
    maxEnmax: assembly?.maxEnmax ?? null,
    ...(plan?.missing?.length ? { missing: plan.missing.map((entry) => entry.element) } : {}),
    ...(plan?.ambiguous?.length ? { needsChoice: plan.ambiguous } : {}),
    ...extra,
  };
}

/**
 * Whether the target POTCAR already holds exactly these bytes.
 * @param targetPath - the destination POTCAR.
 * @param buffer - the bytes the build would write.
 * @returns `'absent' | 'same' | 'different' | 'unreadable'`.
 */
export function comparePotcarTarget(targetPath, buffer) {
  try {
    const stat = fs.statSync(targetPath);
    if (!stat.isFile()) return 'different';
    const existing = fs.readFileSync(targetPath);
    return existing.length === buffer.length && existing.equals(buffer) ? 'same' : 'different';
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return 'absent';
    return 'unreadable';
  }
}

/**
 * Write one target POTCAR through a temporary file and an atomic replace.
 *
 * A failure removes the temporary file and leaves any existing target intact;
 * this is the only writer used for assembled POTCARs, so a partial dataset can
 * never be left behind.
 * @param targetPath - destination POTCAR path.
 * @param buffer - complete assembled bytes.
 * @returns `{ wrote: true, bytes }`.
 */
export function writePotcarAtomic(targetPath, buffer) {
  const target = resolve(targetPath);
  const directory = dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = join(directory, `.POTCAR.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'w');
    fs.writeFileSync(descriptor, buffer);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, target);
    return { wrote: true, bytes: buffer.length };
  } catch (error) {
    try { if (descriptor !== undefined) fs.closeSync(descriptor); } catch { /* already closed */ }
    try { fs.unlinkSync(temporary); } catch { /* the temp file never existed */ }
    throw error;
  }
}
