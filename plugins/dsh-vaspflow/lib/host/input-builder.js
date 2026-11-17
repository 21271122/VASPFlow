/**
 * dsh-vaspflow host: VASP input-file builder — pure-JS port of the
 * vasp-structure-opt skill scripts (batch_build_dirs.py / check_all_inputs.py).
 *
 * Design decisions (user-confirmed):
 * - Selective-dynamics flags are NEVER inferred from element order. Each task
 *   must give freeAtoms (rest = F F F) or fixedAtoms (rest = T T T); neither
 *   -> task error, no SD rewrite, nothing silent.
 * - The submit script MUST be provided explicitly via submitSrc. There is no
 *   auto-detection: if it is missing, the caller (agent) must ask the user.
 *   Same for template: locating templates is a user decision; the agent may
 *   list candidates but must not pick one silently.
 * - POTCAR element parsing is pseudopotential-family agnostic (PAW_PBE /
 *   PAW_GGA / US / OEPC ...) via the TITEL line; species match requires EQUAL
 *   length and order.
 * - Coordinate type (Direct/Cartesian) of the source POSCAR is preserved;
 *   scale/lattice lines are kept verbatim.
 * - POTCAR reads are cached by (realpath, size, mtime) and stop after the
 *   expected element count (never read a giant POTCAR past its headers).
 *
 * @module dsh-vaspflow/host/input-builder
 */
import fs from 'node:fs';
import { applyIncarOverrides } from '../shared/incar.js';
export { applyIncarOverrides } from '../shared/incar.js';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import { resolve, basename, normalize, join } from 'node:path';
import { planPotcarAssembly, assemblePotcar, summarizePotcarPlan, comparePotcarTarget, writePotcarAtomic } from './potcar-builder.js';
import { resolveCollection } from './potcar-settings.js';

const SCALE_HINT_LINES = 5;

// ── POSCAR header/coordinate parsing ───────────────────────────────────────

export function isElemToken(t) {
  return typeof t === 'string' && t.length <= 2 && /^[A-Z][a-z]?$/.test(t);
}

export function isFlag(t) {
  return t === 'T' || t === 'F';
}

/**
 * Parse POSCAR header. Scanning starts after the 5 header lines (title +
 * scale + 3 lattice vectors) and requires an element-name line before any
 * counts line, so an integer scale factor (line 1) is never mistaken for
 * counts. coordType defaults to 'Direct' when the line is omitted.
 */
export function parsePoscarHeader(lines) {
  let elements = null;
  let counts = null;
  let countsIdx = -1;
  let sdIdx = -1;
  let coordType = 'Direct';
  let coordStart = -1;

  for (let i = SCALE_HINT_LINES; i < Math.min(lines.length, 14); i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const tokens = line.split(/\s+/);
    if (elements === null && tokens.length > 0 && tokens.every(isElemToken)) {
      elements = tokens;
      continue;
    }
    if (elements !== null && counts === null && tokens.length > 0 && tokens.every((t) => /^-?\d+$/.test(t))) {
      const nums = tokens.map(Number);
      if (nums.reduce((a, b) => a + b, 0) > 0) {
        counts = nums;
        countsIdx = i;
        continue;
      }
    }
    if (elements !== null && counts !== null) {
      const lower = line.toLowerCase();
      // VASP enables Selective dynamics from the first character alone.
      // Keep the original spelling for generated files, but accept `S`, `s`,
      // and longer variants such as "Selective Dyn" while reading.
      if (line[0] === 'S' || line[0] === 's') {
        sdIdx = i;
        continue;
      }
      if (lower === 'direct' || lower === 'cartesian') {
        coordType = lower === 'direct' ? 'Direct' : 'Cartesian';
        coordStart = i + 1;
        break;
      }
      coordStart = i;
      break;
    }
  }

  if (elements === null) return { error: 'POSCAR 头部解析失败：未找到元素名行' };
  if (counts === null) return { error: 'POSCAR 头部解析失败：未找到元素计数行' };
  if (coordStart < 0) coordStart = countsIdx + 1;
  return { elements, counts, countsIdx, sdIdx, coordType, coordStart, error: null };
}

/** Collect coordinate rows (3 or 6 columns) starting at coordStart. */
export function parseCoords(lines, coordStart, nTotal) {
  const coords = [];
  for (let i = coordStart; i < lines.length && coords.length < nTotal; i += 1) {
    const stripped = lines[i].trim();
    if (!stripped) continue;
    const tokens = stripped.split(/\s+/);
    if (tokens.length < 3) continue;
    if (!Number.isFinite(Number(tokens[0])) || !Number.isFinite(Number(tokens[1])) || !Number.isFinite(Number(tokens[2]))) {
      continue;
    }
    if (tokens.length >= 6 && isFlag(tokens[3]) && isFlag(tokens[4]) && isFlag(tokens[5])) {
      coords.push({ xyz: tokens.slice(0, 3), flags: tokens.slice(3, 6) });
    } else {
      coords.push({ xyz: tokens.slice(0, 3), flags: null });
    }
  }
  if (coords.length < nTotal) {
    return { coords, error: '坐标解析失败：读取 ' + coords.length + '，预期 ' + nTotal };
  }
  return { coords, error: null };
}

/** Decide F/T per atom from EXPLICIT input only. Returns {flags, error}. */
export function planFlags(nTotal, freeAtoms, fixedAtoms) {
  const free = new Set(freeAtoms ?? []);
  const fixed = new Set(fixedAtoms ?? []);
  if (free.size === 0 && fixed.size === 0) {
    return { flags: null, error: '必须显式指定 freeAtoms（其余 F F F）或 fixedAtoms（其余 T T T），不按元素序推断' };
  }
  const conflict = [...free].filter((x) => fixed.has(x));
  if (conflict.length > 0) {
    return { flags: null, error: 'freeAtoms 与 fixedAtoms 重叠：' + conflict.sort((a, b) => a - b).join(',') };
  }
  for (const idx of [...free, ...fixed]) {
    if (!Number.isInteger(idx)) {
      return { flags: null, error: '原子序号必须是整数：' + idx + '（1-indexed）' };
    }
    if (idx < 1 || idx > nTotal) {
      return { flags: null, error: '原子序号越界：' + idx + '（任务共 ' + nTotal + ' 个原子，1-indexed）' };
    }
  }
  const flags = [];
  if (free.size > 0) {
    for (let i = 0; i < nTotal; i += 1) flags.push('F   F   F');
    for (const idx of free) flags[idx - 1] = 'T   T   T';
  } else {
    for (let i = 0; i < nTotal; i += 1) flags.push('T   T   T');
    for (const idx of fixed) flags[idx - 1] = 'F   F   F';
  }
  return { flags, error: null };
}

function readTextSafe(p) {
  try {
    return fs.readFileSync(p, 'utf-8');
  } catch (error) {
    return null;
  }
}

/**
 * In-memory: parse source POSCAR and produce SD-annotated text.
 * Returns { text, meta, error }.
 */
export function buildPoscarWithSd(srcPath, freeAtoms, fixedAtoms, opts = {}) {
  const raw = readTextSafe(srcPath);
  if (raw === null) return { text: null, meta: null, error: '无法读取 POSCAR：' + srcPath };
  const lines = raw.split(/\r?\n/);
  const parsed = parsePoscarHeader(lines);
  if (parsed.error) return { text: null, meta: null, error: parsed.error };

  const nTotal = parsed.counts.reduce((a, b) => a + b, 0);
  const { coords, error: coordError } = parseCoords(lines, parsed.coordStart, nTotal);
  if (coordError) return { text: null, meta: null, error: coordError };
  const head = lines.slice(0, parsed.countsIdx + 1).join('\n') + '\n';

  // sdPolicy=keep: reuse the source SD flags verbatim, never rewrite.
  const sdKeep = opts.sdKeep === true;
  if (sdKeep) {
    if (parsed.sdIdx < 0) {
      // source has no Selective dynamics at all: copy verbatim, never invent one
      return {
        text: raw,
        meta: {
          elements: parsed.elements, counts: parsed.counts, nAtoms: nTotal,
          coordType: parsed.coordType, tFlags: 0, fFlags: 0,
          changedFlags: [], changedCount: 0, hasSd: false,
        },
        error: null,
      };
    }
    const srcFlags = coords.map((c) => (c.flags ? c.flags.join('   ') : null));
    if (srcFlags.some((f) => f === null)) {
      return { text: null, meta: null, error: 'sdPolicy=keep 但源坐标缺少 SD 旗标（无法保持）；请显式指定 freeAtoms/fixedAtoms，或先给源文件补旗标' };
    }
    const body = ['Selective dynamics', parsed.coordType];
    coords.forEach((c, i) => {
      body.push('  ' + c.xyz.join('  ') + '   ' + srcFlags[i]);
    });
    body.push('');
    const text = head + body.join('\n') + '\n';
    const tFlags = srcFlags.filter((f) => f === 'T   T   T').length;
    const fFlags = srcFlags.filter((f) => f === 'F   F   F').length;
    return {
      text,
      meta: {
        elements: parsed.elements, counts: parsed.counts, nAtoms: nTotal,
        coordType: parsed.coordType, tFlags, fFlags,
        changedFlags: [], changedCount: 0, hasSd: true,
      },
      error: null,
    };
  }

  // default (sdPolicy=override): explicit freeAtoms/fixedAtoms required
  const { flags, error: flagError } = planFlags(nTotal, freeAtoms, fixedAtoms);
  if (flagError) return { text: null, meta: null, error: flagError };

  const body = ['Selective dynamics', parsed.coordType];
  coords.forEach((c, i) => {
    body.push('  ' + c.xyz.join('  ') + '   ' + flags[i]);
  });
  body.push('');
  const text = head + body.join('\n') + '\n';

  // diff vs source flags: report every atom whose F/T was changed by the rule
  // (P3: the operation must be visible, not silent).
  const changedFlags = [];
  coords.forEach((c, i) => {
    if (c.flags) {
      const from = c.flags.join('   ');
      const to = flags[i];
      if (from !== to) changedFlags.push({ index: i + 1, from, to });
    }
  });
  const meta = {
    elements: parsed.elements,
    counts: parsed.counts,
    nAtoms: nTotal,
    coordType: parsed.coordType,
    tFlags: flags.filter((f) => f === 'T   T   T').length,
    fFlags: flags.filter((f) => f === 'F   F   F').length,
    changedFlags,
    changedCount: changedFlags.length,
    hasSd: true,
  };
  return { text, meta, error: null };
}

// ── POTCAR parsing (family-agnostic, cached, header-first) ─────────────────

const potcarCache = new Map();

/** Extract element symbols from POTCAR TITEL lines. Returns null on unreadable. */
export async function potcarElements(p, expected = null) {
  let st;
  try {
    st = fs.statSync(p);
  } catch (error) {
    return null;
  }
  const key = resolve(p) + '|' + st.size + '|' + st.mtimeNs;
  if (potcarCache.has(key)) return potcarCache.get(key);

  const elems = [];
  const titel = /^\s*TITEL\s*=\s*(\S+)\s+(\S+)/;
  try {
    const rl = readline.createInterface({
      input: createReadStream(p, { encoding: 'utf-8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      const m = titel.exec(line);
      if (m) {
        elems.push(m[2].split('_')[0]);
        if (expected !== null && elems.length >= expected) break;
      }
    }
  } catch (error) {
    return null;
  }
  potcarCache.set(key, elems);
  return elems;
}

/** VASP requires POTCAR species order == POSCAR species order, EQUAL length. */
export function checkPoscarPotcar(posElems, potElems) {
  if (!posElems || posElems.length === 0 || !potElems || potElems.length === 0) {
    return 'PARSE_ERROR';
  }
  if (posElems.length !== potElems.length) {
    return 'MISMATCH(长度): POSCAR=' + JSON.stringify(posElems) + ' 共' + posElems.length + '种 vs POTCAR=' + JSON.stringify(potElems) + ' 共' + potElems.length + '种';
  }
  if (JSON.stringify(posElems) === JSON.stringify(potElems)) return 'OK';
  return 'MISMATCH(顺序): POSCAR=' + JSON.stringify(posElems) + ' vs POTCAR=' + JSON.stringify(potElems);
}

// ── INCAR overrides ─────────────────────────────────────────────────────────

// ── per-task build ──────────────────────────────────────────────────────────

function lowerCamel(fname) {
  return fname[0].toLowerCase() + fname.slice(1).toLowerCase();
}

function poscarElementsFromFileText(p) {
  const raw = readTextSafe(p);
  if (raw === null) return null;
  const parsed = parsePoscarHeader(raw.split(/\r?\n/));
  if (parsed.error) return null;
  return parsed.elements;
}

// ── POTCAR assembly (local library) ─────────────────────────────────────────

/**
 * Merge the batch-level recipe with one task's own recipe.
 *
 * The batch recipe is the common decision (same library, same variants for the
 * whole batch); a task may override the collection or one element's variant.
 * @param task - one build task.
 * @param batchRecipe - `potcarRecipe` from the tool call, if any.
 * @returns the effective recipe, or null when neither level requested assembly.
 */
export function taskPotcarRecipe(task, batchRecipe) {
  const own = task?.potcarRecipe && typeof task.potcarRecipe === 'object' ? task.potcarRecipe : null;
  if (!own && !batchRecipe) return null;
  const base = batchRecipe && typeof batchRecipe === 'object' ? batchRecipe : {};
  const merged = { ...base, ...(own ?? {}) };
  merged.variants = { ...(base.variants ?? {}), ...(own?.variants ?? {}) };
  if (own?.species) merged.species = own.species;
  return merged;
}

/**
 * Resolve one task's POTCAR from the configured library.
 *
 * Returns metadata the preview shows and keeps the assembled bytes internal, so
 * a tool result never carries a whole potential.
 * @param options - recipe, species order, library sourcing context and target path.
 * @param options.recipe - the effective `potcarRecipe`.
 * @param options.species - POSCAR species groups, in order.
 * @param options.sourcing - `{ settings, collections }` prepared by the host.
 * @param options.targetPath - the destination POTCAR (used only for target state).
 * @returns `{ ok, errors, warnings, assembly, metadata }`.
 */
export function resolveTaskPotcar({ recipe, species, sourcing, targetPath }) {
  const settings = sourcing?.settings ?? {};
  const collections = Array.isArray(sourcing?.collections) ? sourcing.collections : [];
  const errors = [];
  const warnings = [];
  const requestedLibrary = typeof recipe?.libraryId === 'string' ? recipe.libraryId : '';
  if (requestedLibrary !== '' && settings.libraryId !== undefined && requestedLibrary !== settings.libraryId) {
    return {
      ok: false,
      errors: [`势库 id 不一致：recipe.libraryId=${requestedLibrary}，本机配置的是 ${settings.libraryId || '（未配置）'}`],
      warnings,
      assembly: null,
      metadata: { libraryId: requestedLibrary, segments: [], error: '势库 id 不一致' },
    };
  }
  if (collections.length === 0) {
    return {
      ok: false,
      errors: ['没有可用的本地势库集合：请先在插件设置中选择势库根目录和集合'],
      warnings,
      assembly: null,
      metadata: { segments: [] },
    };
  }
  const resolved = resolveCollection(settings, collections, recipe);
  if (resolved.error) {
    return { ok: false, errors: [resolved.error], warnings, assembly: null, metadata: { segments: [] } };
  }
  const declared = settings.collections?.find((entry) => entry.id === resolved.collection.id);
  const collection = {
    ...resolved.collection,
    libraryId: settings.libraryId ?? '',
    version: declared?.version ?? '',
  };
  const variants = { ...(settings.variants ?? {}), ...(recipe?.variants ?? {}) };
  const plan = planPotcarAssembly({
    species,
    collection,
    variants,
    otherCollections: collections.filter((entry) => entry.id !== collection.id),
  });
  const assembly = assemblePotcar(plan);
  errors.push(...plan.errors, ...assembly.errors);
  warnings.push(...(plan.warnings ?? []));
  if (!assembly.ok) {
    return {
      ok: false,
      errors: [...new Set(errors)],
      warnings,
      assembly: null,
      metadata: { ...summarizePotcarPlan(plan, assembly), error: errors[0] ?? '组装失败' },
    };
  }
  const targetState = targetPath ? comparePotcarTarget(targetPath, assembly.buffer) : undefined;
  if (targetState === 'different') warnings.push('目标 POTCAR 已存在且内容不同，确认后将被覆盖');
  if (targetState === 'unreadable') warnings.push('目标 POTCAR 存在但无法读取，确认后将被覆盖');
  return {
    ok: true,
    errors: [],
    warnings,
    assembly,
    metadata: summarizePotcarPlan(plan, assembly, { targetState }),
  };
}

/**
 * Build one task. Returns { sources, sd, potcar, errors, warnings, wrote }.
 */
export async function buildOneTask(task, projectRoot, opts) {
  const t = { ...task }; // operate on a copy: never mutate the caller's object (host args may be a frozen snapshot)

  // sources mapping { poscar, incar, kpoints, potcar, submit }: per-file source
  // choice, fully independent of any template directory. Priority:
  // explicit *_Src > sources > template default.
  const SRC_ALIAS = { poscar: 'poscarSrc', incar: 'incarSrc', kpoints: 'kpointsSrc', potcar: 'potcarSrc', submit: 'submitSrc' };
  const mapping = task.sources ?? {};
  for (const [short, full] of Object.entries(SRC_ALIAS)) {
    if (!t[full] && mapping[short]) t[full] = mapping[short];
  }

  const errors = [];
  const warnings = [];
  const sources = {};
  const dirPath = resolve(projectRoot, t.dir ?? '');

  if (!t.dir) errors.push('缺少必需字段: dir');

  // template: user-provided; auto-fills INCAR/KPOINTS/POTCAR only.
  const template = t.template ? resolve(projectRoot, t.template) : null;
  if (template && !fs.existsSync(template)) {
    errors.push('模板目录不存在: ' + template);
  }

  const copies = new Map(); // dest name -> source path

  // POTCAR sourcing: an explicit file and an assembly recipe are mutually
  // exclusive, and a requested assembly must not be shadowed by a template
  // POTCAR. Auto-assembly only fills a task that has no POTCAR source at all.
  const potcarExplicit = Boolean(t.potcarSrc);
  const recipe = taskPotcarRecipe(t, opts.potcar?.recipe ?? null);
  const templatePotcar = Boolean(template && fs.existsSync(template) && fs.existsSync(resolve(template, 'POTCAR')));
  const autoAssemble = opts.potcar?.autoAssemble === true && !recipe && !potcarExplicit && !templatePotcar;
  // An explicit file and an assembly request are mutually exclusive: asking for
  // both is a conflict to report, never a silent pick of one of them.
  const potcarConflict = Boolean(recipe) && potcarExplicit;
  if (potcarConflict) {
    errors.push('POTCAR 来源冲突：同时提供了显式 POTCAR 与 potcarRecipe，请二选一；本次既不组装也不覆盖显式来源');
  }
  const assembleRequested = !potcarConflict && (Boolean(recipe) || autoAssemble);
  if (assembleRequested && opts.linkPotcar) {
    warnings.push('POTCAR 由多个势文件组装，不使用硬链接（组装结果写入新文件）');
  }

  const poscarSrc = t.poscarSrc ? resolve(projectRoot, t.poscarSrc) : null;
  if (!poscarSrc) {
    // staged build: POSCAR not prepared yet — copy the rest, skip SD/POTCAR checks
    warnings.push('未提供 poscarSrc - 跳过 POSCAR/SD/POTCAR 校验（分段构建，可后续补充）');
  } else if (!fs.existsSync(poscarSrc)) {
    errors.push('POSCAR 源文件不存在: ' + poscarSrc);
  } else {
    copies.set('POSCAR', poscarSrc);
  }

  // INCAR / KPOINTS / POTCAR: explicit *Src > template auto-fill. A requested
  // POTCAR assembly skips the template entirely (the request wins).
  if (template && fs.existsSync(template)) {
    for (const fname of ['INCAR', 'KPOINTS', 'POTCAR']) {
      if (fname === 'POTCAR' && assembleRequested) continue;
      const key = lowerCamel(fname) + 'Src';
      if (!t[key]) {
        const cand = resolve(template, fname);
        if (fs.existsSync(cand)) t[key] = cand;
      }
    }
  }
  for (const fname of ['INCAR', 'KPOINTS', 'POTCAR']) {
    if (fname === 'POTCAR' && assembleRequested) continue;
    const key = lowerCamel(fname) + 'Src';
    const src = t[key] ? resolve(projectRoot, t[key]) : null;
    if (src && fs.existsSync(src)) {
      copies.set(fname, src);
    } else if (t[key]) {
      errors.push(fname + ' 源不存在: ' + src);
    } else {
      // staged build: this file not prepared yet
      warnings.push('未提供 ' + fname + ' - 分段构建，可后续补充');
    }
  }

  // submit script: explicit only, no auto-detection (the caller/agent asks the
  // user when it is missing). Missing is allowed for staged builds.
  const submitSrc = t.submitSrc ? resolve(projectRoot, t.submitSrc) : null;
  if (submitSrc) {
    if (fs.existsSync(submitSrc)) {
      copies.set(basename(submitSrc), submitSrc);
    } else {
      errors.push('提交脚本源不存在: ' + submitSrc);
    }
  } else {
    warnings.push('未提供 submitSrc - 提交脚本稍后补充（不自动探测；用户提供或由 agent 主动询问）');
  }

  // extraFiles: arbitrary named inputs (WAVECAR, CHGCAR, DOSCAR, custom
  // pseudopotentials, ...). Each item: { src } explicit path (missing -> error),
  // { fromTemplate } file inside the template dir (missing -> warning), optional
  // { dest } output name (defaults to the source basename / fromTemplate name).
  for (const ex of task.extraFiles ?? []) {
    const dest = ex.dest || (ex.src ? basename(normalize(ex.src)) : (ex.fromTemplate || null));
    if (!dest) {
      warnings.push('extraFiles 项缺少目标名（需 src/dest 或 fromTemplate）');
      continue;
    }
    if (ex.src) {
      const srcPath = resolve(projectRoot, ex.src);
      if (fs.existsSync(srcPath)) {
        copies.set(dest, srcPath);
      } else {
        errors.push('额外输入文件源不存在: ' + ex.src + '（-> ' + dest + '）');
      }
    } else if (ex.fromTemplate) {
      if (template && fs.existsSync(template)) {
        const cand = resolve(template, ex.fromTemplate);
        if (fs.existsSync(cand)) {
          copies.set(dest, cand);
        } else {
          warnings.push('模板目录中未找到额外输入文件: ' + ex.fromTemplate + '（跳过）');
        }
      } else {
        warnings.push('未提供 template，无法取额外输入文件: ' + ex.fromTemplate + '（跳过）');
      }
    }
  }

  // nothing at all to build?
  if (copies.size === 0) {
    errors.push('任务未提供任何输入文件来源（poscarSrc/incarSrc/kpointsSrc/potcarSrc/submitSrc/sources/extraFiles 均缺）');
  }

  // in-memory SD plan (works for dry-run AND real run)
  let sdMeta = null;
  let sdError = null;
  let newText = null;
  const poscarPath = copies.get('POSCAR');
  if (poscarPath) {
    // sdPolicy defaults to 'keep' (reuse source SD as-is); explicit freeAtoms/
    // fixedAtoms always force the explicit rule; 'override' without explicit
    // rules is an error (never guess from element order).
    const hasExplicitSd = (t.freeAtoms && t.freeAtoms.length > 0) || (t.fixedAtoms && t.fixedAtoms.length > 0);
    const sdKeep = !hasExplicitSd && t.sdPolicy !== 'override';
    const built = buildPoscarWithSd(poscarPath, t.freeAtoms, t.fixedAtoms, { sdKeep });
    newText = built.text;
    sdMeta = built.meta;
    sdError = built.error;
    if (sdError) errors.push('Selective dynamics: ' + sdError);
    if (!sdError && sdKeep && sdMeta && !sdMeta.hasSd) {
      warnings.push('sdPolicy=keep：源文件无 SD 旗标，产物未加 Selective dynamics（VASP 将全部放开）');
    }
  }

  // POTCAR assembly from the configured library: the species order always comes
  // from the POSCAR. An explicit `recipe.species` is only for an old-format
  // POSCAR without an element line, and may never disagree with a POSCAR that
  // does name its groups.
  let assembledPotcar = null;
  let potcarPlanMeta = null;
  if (assembleRequested) {
    const poscarSpecies = sdMeta?.elements ?? (poscarPath ? poscarElementsFromFileText(poscarPath) : null);
    const declaredSpecies = Array.isArray(recipe?.species) && recipe.species.length > 0 ? recipe.species.map(String) : null;
    let species = poscarSpecies;
    let speciesConflict = false;
    if (declaredSpecies !== null) {
      if (Array.isArray(poscarSpecies) && poscarSpecies.length > 0) {
        const identical = declaredSpecies.length === poscarSpecies.length
          && declaredSpecies.every((element, index) => element === poscarSpecies[index]);
        if (!identical) {
          speciesConflict = true;
          errors.push(`potcarRecipe.species（${declaredSpecies.join(' ')}）与 POSCAR 的物种组（${poscarSpecies.join(' ')}）不一致；POTCAR 必须按 POSCAR 的顺序组装，请去掉 potcarRecipe.species 或改正它`);
        } else {
          species = poscarSpecies;
        }
      } else {
        species = declaredSpecies;
      }
    }
    if (!poscarPath) {
      errors.push('POTCAR 自动组装需要 POSCAR 来确定物种组顺序，本次未提供 poscarSrc');
    } else if (speciesConflict) {
      // the mismatch above is the actionable error; nothing is assembled
    } else if (!species || species.length === 0) {
      errors.push('POSCAR 中没有元素名行，无法确定 POTCAR 物种组顺序；请在 potcarRecipe.species 中显式给出');
    } else {
      const resolved = resolveTaskPotcar({
        recipe,
        species,
        sourcing: opts.potcar,
        targetPath: resolve(dirPath, 'POTCAR'),
      });
      potcarPlanMeta = resolved.metadata;
      errors.push(...resolved.errors);
      warnings.push(...resolved.warnings);
      if (resolved.ok) assembledPotcar = resolved.assembly;
    }
  }

  // POTCAR-POSCAR match
  let potcarResult = 'N/A';
  const potcarPath = copies.get('POTCAR');
  if (assembledPotcar) {
    // The assembled order IS the POSCAR species order by construction; the
    // assembler already validated every dataset's element and variant.
    potcarResult = 'OK (组装)';
  } else if (poscarPath && potcarPath) {
    const posElems = sdMeta ? sdMeta.elements : poscarElementsFromFileText(poscarPath);
    const potElems = await potcarElements(potcarPath, posElems ? posElems.length : null);
    if (potElems === null) {
      errors.push('无法读取 POTCAR: ' + potcarPath);
    } else {
      const result = checkPoscarPotcar(posElems, potElems);
      potcarResult = result;
      if (result !== 'OK') errors.push('POTCAR 不匹配: ' + result);
    }
  }

  let wrote = false;
  if (!opts.dryRun && errors.length === 0) {
    fs.mkdirSync(dirPath, { recursive: true });
    for (const [dest, src] of copies) {
      if (dest === 'POSCAR') {
        fs.writeFileSync(resolve(dirPath, 'POSCAR'), newText, 'utf-8');
      } else if (dest === 'POTCAR' && opts.linkPotcar) {
        const link = resolve(dirPath, 'POTCAR');
        if (fs.existsSync(link)) fs.unlinkSync(link);
        fs.linkSync(src, link);
      } else {
        fs.copyFileSync(src, resolve(dirPath, dest));
      }
    }
    // An assembled POTCAR is always written through a temporary file and an
    // atomic replace: a failure cannot leave a partial potential behind.
    if (assembledPotcar) {
      writePotcarAtomic(resolve(dirPath, 'POTCAR'), assembledPotcar.buffer);
    }
    const incarPath = resolve(dirPath, 'INCAR');
    if (copies.has('INCAR') && t.incarOverrides) {
      const incar = fs.readFileSync(incarPath, 'utf-8');
      fs.writeFileSync(incarPath, applyIncarOverrides(incar, t.incarOverrides), 'utf-8');
    }
    wrote = true;
  }

  const sourcesObj = {};
  for (const [dest, src] of copies) sourcesObj[dest] = src;

  // P3: surface every flag rewrite against the source file.
  const sdNotes = [];
  if (sdMeta && sdMeta.changedCount > 0) {
    const sample = sdMeta.changedFlags.slice(0, 5)
      .map((c) => '原子' + c.index + ' ' + c.from + '→' + c.to).join('、');
    sdNotes.push('NOTE: ' + sdMeta.changedCount + ' 个原子旗标被改写（' + sample
      + (sdMeta.changedCount > 5 ? ' 等' : '') + '；源文件为 ' + sdMeta.coordType + '）');
  }
  // Optional: hand back the bytes that will be written, so the UI can diff the
  // source against the real result (POSCAR flags, INCAR overrides) instead of
  // re-implementing those transforms.
  const previewFiles = {};
  if (opts.previewText) {
    for (const [dest, src] of copies) {
      let sourceText = null;
      try {
        if (fs.statSync(src).size <= 512 * 1024) sourceText = fs.readFileSync(src, 'utf-8');
      } catch { /* binary or unreadable: skip */ }
      if (typeof sourceText !== 'string') continue;
      let written = sourceText;
      if (dest === 'POSCAR') {
        // If the rewrite failed there is no result to show; never pass the
        // source off as one.
        if (typeof newText !== 'string') continue;
        written = newText;
      } else if (dest === 'INCAR' && t.incarOverrides) {
        written = applyIncarOverrides(sourceText, t.incarOverrides);
      }
      previewFiles[dest] = { source: sourceText, written };
    }
  }

  return {
    sources: sourcesObj,
    sd: sdMeta ? (sdMeta.fFlags + 'F, ' + sdMeta.tFlags + 'T (' + sdMeta.coordType + ', ' + sdMeta.nAtoms + ' atoms)') : (sdError || 'n/a'),
    sdNotes,
    potcar: potcarResult,
    ...(potcarPlanMeta ? { potcarPlan: potcarPlanMeta } : {}),
    errors,
    warnings,
    wrote,
    ...(opts.previewText ? { previewFiles } : {}),
  };
}

/**
 * Build VASP input files for a batch of tasks.
 * Returns { results, okCount, warnCount, errorCount, dryRun, count,
 * wroteCount, written }.
 */
export async function buildInputs(projectRoot, tasks, opts = {}) {
  const results = [];
  // Preview bytes travel with the results only while they stay small; past that
  // the UI fetches them per file from /build-inputs/file instead.
  let previewBudget = opts.previewText ? 512 * 1024 : 0;
  for (const task of tasks) {
    let r;
    try {
      r = await buildOneTask(task, projectRoot, opts);
    } catch (error) {
      r = { sources: {}, sd: 'n/a', potcar: 'N/A', errors: ['工具执行异常: ' + String(error)], warnings: [], wrote: false };
    }
    const status = r.errors.length > 0 ? 'error' : (r.warnings.length > 0 ? 'warn' : 'ok');
    // Ship the bytes the build produced alongside the result when the caller
    // asks for them, so the UI can show exactly what will be / was written.
    const files = {};
    if (previewBudget > 0 && r.previewFiles) {
      for (const [name, value] of Object.entries(r.previewFiles)) {
        const size = (value.source?.length ?? 0) + (value.written?.length ?? 0);
        if (size > 64 * 1024 || size > previewBudget) continue;
        previewBudget -= size;
        files[name] = value;
      }
    }
    results.push({
      dir: task.dir,
      status,
      sources: r.sources,
      sd: r.sd,
      sdNotes: r.sdNotes ?? [],
      potcar: r.potcar,
      ...(r.potcarPlan ? { potcarPlan: r.potcarPlan } : {}),
      errors: r.errors,
      warnings: r.warnings,
      wrote: r.wrote,
      ...(Object.keys(files).length ? { files } : {}),
    });
  }
  const okCount = results.filter((r) => r.status === 'ok').length;
  const warnCount = results.filter((r) => r.status === 'warn').length;
  const errorCount = results.filter((r) => r.status === 'error').length;
  const dryRun = !!opts.dryRun;
  const wroteCount = results.filter((r) => r.wrote).length;
  return {
    results,
    okCount,
    warnCount,
    errorCount,
    dryRun,
    count: results.length,
    wroteCount,
    written: !dryRun && wroteCount > 0,
  };
}
