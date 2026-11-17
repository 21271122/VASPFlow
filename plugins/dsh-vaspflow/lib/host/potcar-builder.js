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

/** The variant key used when the user means "the bare element" (e.g. `Ti`). */
export const DEFAULT_VARIANT = '';

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function variantLabel(variant) {
  return variant === DEFAULT_VARIANT ? '默认' : variant;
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
    rows.push({
      element,
      available: candidates.map((candidate) => ({
        variant: candidate.variant,
        titel: candidate.titel,
        zval: candidate.zval,
        enmax: candidate.enmax,
      })),
      needsChoice: candidates.length > 1 && !candidates.some((candidate) => candidate.variant === DEFAULT_VARIANT),
      missing: candidates.length === 0,
    });
  }
  return rows;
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
    let chosen = null;
    if (requested !== undefined) {
      chosen = candidates.find((candidate) => candidate.variant === requested) ?? null;
      if (chosen === null) {
        const key = `${element}:${requested}`;
        if (!seenMissing.has(key)) {
          seenMissing.add(key);
          missing.push({
            element,
            reason: `集合中没有变体 "${variantLabel(requested)}"（可用：${candidates.map((candidate) => variantLabel(candidate.variant)).join('、')}）`,
          });
        }
      }
    } else {
      const bare = candidates.find((candidate) => candidate.variant === DEFAULT_VARIANT);
      if (bare) chosen = bare;
      else if (candidates.length === 1) chosen = candidates[0];
      else if (!seenAmbiguous.has(element)) {
        seenAmbiguous.add(element);
        ambiguous.push({
          element,
          reason: `需要先选择 ${element} 的变体`,
          variants: candidates.map((candidate) => candidate.variant),
        });
      }
    }
    if (chosen) {
      segments.push({
        element: chosen.element,
        variant: chosen.variant,
        titel: chosen.titel,
        functional: chosen.functional,
        zval: chosen.zval,
        enmax: chosen.enmax,
        source: chosen.path,
        compressed: chosen.compressed,
      });
    }
  }

  if (ambiguous.length > 0) {
    errors.push(`需要确认变体：${ambiguous.map((entry) => `${entry.element}（${entry.variants.map(variantLabel).join('、')}）`).join('；')}`);
  }
  if (missing.length > 0) {
    errors.push(`缺少势文件：${missing.map((entry) => `${entry.element}（${entry.reason}）`).join('；')}`);
  }
  if (segments.length === species.length && species.length > 0) {
    const functional = new Set(segments.map((segment) => segment.functional).filter(Boolean));
    if (functional.size > 1) warnings.push(`同一集合内出现多种泛函写法：${[...functional].join('、')}`);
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
    buffers.push(dataset.bytes);
    segments.push({
      element: dataset.symbol,
      variant: dataset.variant,
      titel: dataset.titel,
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
      variant: segment.variant,
      titel: segment.titel,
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
