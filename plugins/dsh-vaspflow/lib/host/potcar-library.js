/**
 * dsh-vaspflow host: local POTCAR library index.
 *
 * A "library" is a directory the user configured; a "collection" is one
 * pseudopotential set inside it (for example `potpaw_PBE.54`), holding one
 * directory per element/variant with a `POTCAR` or `POTCAR.gz` inside.
 *
 * Rules that matter for correctness:
 * - the element and variant come from the file's own TITEL, never from the
 *   folder name; a folder that disagrees is reported, not silently trusted;
 * - a dataset ends at its `End of Dataset` marker, so a file with a truncated
 *   or duplicated tail is reported instead of being assembled;
 * - every read is cached by (path, size, mtime) and carries the source hash the
 *   build preview shows to the user;
 * - `.gz` sources are decompressed on read, and the compressed bytes' hash is
 *   kept as the source identity.
 *
 * @module dsh-vaspflow/host/potcar-library
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { basename, join, relative, resolve, sep } from 'node:path';

/** Never read a "POTCAR" bigger than this; a real dataset is tens of kilobytes. */
const MAX_POTCAR_BYTES = 8 * 1024 * 1024;
/** A dataset's metadata lives in its header block, well inside these lines. */
const HEADER_LINE_LIMIT = 400;

/** `PAW_PBE`, `PAW_GGA`, `US`, `OEPC`, ... — recorded but never interpreted. */
const FUNCTIONAL_RE = /^[A-Z][A-Z0-9_]*$/;
/**
 * The token shape that marks a TITEL's first word as a functional label.
 *
 * A TITEL is either `PAW_PBE Ti 08Apr2002` or, for the all-electron potentials,
 * just `H`: requiring two words dropped `H_AE` from the library entirely.
 */
const FUNCTIONAL_TOKEN_RE = /^(?:PAW|US|NC|SL|OEPC)(?:_[A-Z0-9]+)*$/;
/** The exchange-correlation actually compiled into the potential. */
const LEXCH_RE = /LEXCH\s*=\s*(\S+)/;
/**
 * An element directory: the symbol followed by an optional variant suffix.
 *
 * The suffix may contain underscores and dots, and need not be separated by one:
 * real `potpaw_PBE.54` ships `Ag_sv_GW`, `C_GW_new`, `Ti_pv`, and the
 * fractional-charge hydrogen potentials `H.25`, `H1.25`. A pattern that required
 * an underscore turned 96 valid folders into "not an element" errors, and one
 * that kept the dot inside the symbol made `H.25` an element no POSCAR can name.
 */
const ELEMENT_DIR_RE = /^([A-Z][a-z]?)_?([A-Za-z0-9_.]+)?$/;
/** The same rule applied to a TITEL: leading symbol, everything else is the variant. */
const SYMBOL_RE = /^([A-Z][a-z]?)_?(.*)$/;
const TERMINATOR_RE = /^End of Dataset$/i;
/** TITEL carries functional, name and release date; the date is the real identity. */
const TITEL_RE = /^\s*TITEL\s*=\s*(\S+)\s+(\S+)(?:\s+(\S+))?/;
/** Legacy `compress(1)` output, still shipped by the old PW91 sets. */
const LEGACY_COMPRESSED = 'POTCAR.Z';
// ZVAL shares its line with POMASS in real POTCAR files, so it is matched
// anywhere in the line rather than only at its start.
const ZVAL_RE = /ZVAL\s*=\s*([-+]?\d+(?:\.\d*)?)/;
const ENMAX_RE = /ENMAX\s*=\s*([-+]?\d+(?:\.\d*)?)/;
/** Fallback when a dataset has no explicit `TITEL =` line. */
const TITLE_LINE_RE = /^\s*([A-Z][A-Z0-9_]*)\s+([A-Z][A-Za-z0-9_]*)\s+(\S+)\s*$/;

/** Split a buffer into lines while keeping every line's bytes (including EOL). */
function splitBufferLines(buffer) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      lines.push(buffer.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < buffer.length) lines.push(buffer.subarray(start));
  return lines;
}

/**
 * Split one POTCAR (or an already-decompressed POTCAR) into complete datasets.
 *
 * A dataset starts at the first non-blank line after the previous terminator
 * and includes everything through its `End of Dataset` line, byte for byte.
 * @param buffer - the decompressed POTCAR bytes.
 * @returns `{ datasets, error }`; `error` is set when a dataset is unterminated.
 */
export function splitPotcarDatasets(buffer) {
  const lines = splitBufferLines(buffer);
  const datasets = [];
  let current = null;
  const flush = () => {
    const meta = parseDatasetMetadata(current.lines);
    datasets.push({ ...meta, bytes: Buffer.concat(current.lines) });
    current = null;
  };
  for (const raw of lines) {
    const trimmed = raw.toString('utf8').trim();
    if (current === null) {
      if (trimmed === '') continue;
      current = { lines: [raw] };
    } else {
      current.lines.push(raw);
    }
    if (TERMINATOR_RE.test(trimmed)) flush();
  }
  if (current !== null) {
    const rest = current.lines.map((line) => line.toString('utf8')).join('').trim();
    if (rest !== '') {
      return {
        datasets,
        error: `第 ${datasets.length + 1} 个势数据段缺少 "End of Dataset" 结束标记`,
      };
    }
  }
  if (datasets.length === 0) return { datasets, error: '文件中没有可识别的势数据段' };
  return { datasets, error: null };
}

/**
 * Split a `TITEL = …` line into functional, name and release date.
 *
 * Accepted shapes, all of which appear in shipped sets:
 *   `PAW_PBE Ti 08Apr2002`  — functional, name, date (the common case)
 *   `PAW_PBE Ti_pv`         — functional and name only
 *   `H`                     — all-electron potentials carry no functional prefix
 * @param line - one header line.
 * @returns `{ functional, titel, date }`, or null when the line is not a TITEL.
 */
function parseTitelLine(line) {
  // Shipped sets mix line endings: a CRLF line leaves a `\r` that `.*$` cannot
  // consume, which silently dropped 14 datasets until this was stripped.
  const match = /^\s*TITEL\s*=\s*(.*)$/.exec(line.replace(/\s+$/, ''));
  if (!match) return null;
  const tokens = match[1].trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (FUNCTIONAL_TOKEN_RE.test(tokens[0])) {
    return { functional: tokens[0], titel: tokens[1] ?? '', date: tokens[2] ?? '' };
  }
  // No functional prefix: the first token is the potential's own name.
  return { functional: '', titel: tokens[0], date: tokens[1] ?? '' };
}

/** Read TITEL/LEXCH/ZVAL/ENMAX from one dataset's header lines. */
function parseDatasetMetadata(lines) {
  let titel = null;
  let functional = '';
  let date = '';
  let lexch = '';
  let zval = null;
  let enmax = null;
  const limit = Math.min(lines.length, HEADER_LINE_LIMIT);
  for (let i = 0; i < limit; i += 1) {
    const line = lines[i].toString('utf8');
    if (titel === null) {
      const parsed = parseTitelLine(line);
      if (parsed) {
        functional = parsed.functional;
        titel = parsed.titel;
        date = parsed.date;
      } else if (i === 0) {
        const title = TITLE_LINE_RE.exec(line);
        if (title && FUNCTIONAL_RE.test(title[1])) {
          functional = title[1];
          titel = title[2];
          date = title[3] ?? '';
        }
      }
    }
    if (lexch === '') {
      const match = LEXCH_RE.exec(line);
      if (match) lexch = match[1];
    }
    if (zval === null) {
      const match = ZVAL_RE.exec(line);
      if (match) zval = Number(match[1]);
    }
    if (enmax === null) {
      const match = ENMAX_RE.exec(line);
      if (match) enmax = Number(match[1]);
    }
    if (titel !== null && zval !== null && enmax !== null && lexch !== '') break;
  }
  // Split the TITEL name the way VASP names its files: the element symbol comes
  // first, everything after it (with or without a separating underscore) is the
  // variant. `H.25` is therefore hydrogen variant `.25`, not an element "H.25".
  const split = SYMBOL_RE.exec(titel ?? '');
  const symbol = split ? split[1] : '';
  const variant = split ? (split[2] ?? '') : '';
  return { titel: titel ?? '', functional, lexch, symbol, variant, date, zval, enmax };
}

/** A stable identity for a collection id: the posix relative path within the root. */
export function collectionIdFor(rootPath, collectionPath) {
  const relativePath = relative(resolve(rootPath), resolve(collectionPath));
  if (!relativePath || relativePath === '.') return basename(resolve(collectionPath)) || '.';
  return relativePath.split(sep).join('/');
}

const fileCache = new Map();

function cacheKey(path, stat) {
  return `${resolve(path)}|${stat.size}|${stat.mtimeMs}`;
}

/** Forget every cached POTCAR read (used after the user edits a library). */
export function clearPotcarCache() {
  fileCache.clear();
}

/**
 * Read and parse one POTCAR file completely (decompressing `.gz`).
 *
 * This is the only function that reads a whole file; the index uses the header
 * view below so listing a big library stays cheap.
 * @param path - absolute path to `POTCAR` or `POTCAR.gz`.
 * @returns `{ datasets, compressed, sourceSha256, size, error }`.
 */
export function readPotcarFile(path) {
  const absolute = resolve(path);
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch (error) {
    return { datasets: [], compressed: false, sourceSha256: '', size: 0, error: `无法读取势文件：${absolute}` };
  }
  if (!stat.isFile()) {
    return { datasets: [], compressed: false, sourceSha256: '', size: 0, error: `势文件不是普通文件：${absolute}` };
  }
  if (stat.size > MAX_POTCAR_BYTES) {
    return { datasets: [], compressed: false, sourceSha256: '', size: stat.size, error: `势文件过大（${stat.size} 字节）：${absolute}` };
  }
  const key = cacheKey(absolute, stat);
  const cached = fileCache.get(key);
  if (cached !== undefined) return cached;

  let result;
  try {
    const raw = fs.readFileSync(absolute);
    const compressed = absolute.toLowerCase().endsWith('.gz');
    const buffer = compressed ? gunzipSync(raw) : raw;
    const sourceSha256 = createHash('sha256').update(raw).digest('hex');
    const { datasets, error } = splitPotcarDatasets(buffer);
    result = { datasets, compressed, sourceSha256, size: raw.length, error };
  } catch (caught) {
    result = {
      datasets: [],
      compressed: absolute.toLowerCase().endsWith('.gz'),
      sourceSha256: '',
      size: stat.size,
      error: `势文件解析失败：${caught instanceof Error ? caught.message : String(caught)}`,
    };
  }
  fileCache.set(key, result);
  return result;
}

/**
 * The header view of one POTCAR: enough to identify the element and variant
 * without reading the whole file.
 * @param path - absolute path to `POTCAR` or `POTCAR.gz`.
 * @returns metadata of the file's first dataset, plus its own error string.
 */
export function readPotcarHeader(path) {
  const absolute = resolve(path);
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch {
    return { symbol: '', variant: '', titel: '', functional: '', zval: null, enmax: null, compressed: false, error: `无法读取势文件：${absolute}` };
  }
  const compressed = absolute.toLowerCase().endsWith('.gz');
  const key = `header|${cacheKey(absolute, stat)}`;
  const cached = fileCache.get(key);
  if (cached !== undefined) return cached;

  let head;
  try {
    if (compressed) {
      // A gz member cannot be read partially: decompress, then look at the head.
      head = gunzipSync(fs.readFileSync(absolute)).subarray(0, 64 * 1024);
    } else {
      const length = Math.min(stat.size, 64 * 1024);
      const fd = fs.openSync(absolute, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const read = fs.readSync(fd, buffer, 0, length, 0);
        head = buffer.subarray(0, read);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (caught) {
    const failed = {
      symbol: '', variant: '', titel: '', functional: '', zval: null, enmax: null, compressed,
      error: `势文件读取失败：${caught instanceof Error ? caught.message : String(caught)}`,
    };
    fileCache.set(key, failed);
    return failed;
  }
  const header = parseDatasetMetadata(splitBufferLines(head));
  // Some shipped potentials carry no `TITEL` at all (the all-electron `H_AE` has
  // a bare "H  1/r potential" line), so the first line is quoted back: the user
  // can then tell what the file is instead of reading a bare "unparseable".
  const firstLine = head.toString('utf8').split('\n')[0]?.trim().slice(0, 60) ?? '';
  const result = {
    ...header,
    compressed,
    error: header.symbol ? null : `势文件缺少可识别的 TITEL${firstLine ? `（首行：${firstLine}）` : ''}`,
  };
  fileCache.set(key, result);
  return result;
}

/** The POTCAR file of one element directory, compressed or not. */
export function potcarFileIn(directory) {
  for (const name of ['POTCAR', 'POTCAR.gz']) {
    const candidate = join(directory, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try the next spelling
    }
  }
  return '';
}

function listDirectories(path) {
  try {
    return fs.readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/**
 * Give every candidate of one element a selection key that identifies it alone.
 *
 * The variant name from TITEL is the natural key (`Ti` + `pv`), and it is kept
 * whenever it names exactly one dataset. Real sets do break that: `O_GW` ships
 * two releases whose TITEL is literally `O_GW` (28Sep2005 and 19Mar2012), and
 * `He_AE` carries a TITEL of plain `He`, colliding with the PAW `He`. A
 * collision falls back to the folder name, which is unique by construction, so
 * the user is always asked to choose instead of silently getting one of them.
 * @param candidates - every candidate of one element, in display order.
 */
function assignSelectionKeys(candidates) {
  const counts = new Map();
  for (const candidate of candidates) {
    counts.set(candidate.variant, (counts.get(candidate.variant) ?? 0) + 1);
  }
  for (const candidate of candidates) {
    candidate.collides = (counts.get(candidate.variant) ?? 0) > 1;
    candidate.key = candidate.collides ? candidate.folder : candidate.variant;
  }
}

/**
 * Index one element collection: folder -> candidates, keyed by the TITEL's
 * element symbol.
 * @param collectionPath - directory whose children are element directories.
 * @returns `{ elements, mismatches, errors, legacy, collisions }`.
 */
export function indexCollection(collectionPath) {
  const elements = {};
  const mismatches = [];
  const errors = [];
  /** Folders holding only a legacy `POTCAR.Z`, which needs decompressing first. */
  const legacy = [];
  for (const folder of listDirectories(collectionPath)) {
    const folderMatch = ELEMENT_DIR_RE.exec(folder);
    const file = potcarFileIn(join(collectionPath, folder));
    if (!file) {
      // Not every directory in a set is an element (e.g. `hidden`, `docs`).
      if (fs.existsSync(join(collectionPath, folder, LEGACY_COMPRESSED))) legacy.push(folder);
      continue;
    }
    if (!folderMatch) {
      errors.push(`${folder}：目录名不是元素名（已按文件内的 TITEL 处理）`);
    }
    const header = readPotcarHeader(file);
    if (header.error) {
      errors.push(`${folder}：${header.error}`);
      continue;
    }
    if (folderMatch && (folderMatch[1] !== header.symbol || (folderMatch[2] ?? '') !== header.variant)) {
      mismatches.push({ folder, symbol: header.symbol, variant: header.variant, date: header.date, path: file });
    }
    const candidate = {
      element: header.symbol,
      variant: header.variant,
      titel: header.titel,
      functional: header.functional,
      lexch: header.lexch ?? '',
      date: header.date,
      zval: header.zval,
      enmax: header.enmax,
      compressed: header.compressed,
      folder,
      path: file,
    };
    (elements[header.symbol] ??= []).push(candidate);
  }
  for (const symbol of Object.keys(elements)) {
    elements[symbol].sort((left, right) => {
      if (left.variant === right.variant) return left.folder.localeCompare(right.folder);
      if (left.variant === '') return -1;
      if (right.variant === '') return 1;
      return left.variant.localeCompare(right.variant);
    });
    assignSelectionKeys(elements[symbol]);
  }
  const collisions = Object.values(elements)
    .flat()
    .filter((candidate) => candidate.collides)
    .map((candidate) => ({ element: candidate.element, variant: candidate.variant, key: candidate.key, date: candidate.date }));
  return { elements, mismatches, errors, legacy, collisions };
}

/**
 * Whether a directory is a pseudopotential collection: its children are element
 * directories holding a POTCAR.
 * @param dir - candidate collection directory.
 * @returns true when at least one child directory holds a POTCAR.
 */
function looksLikeCollection(dir) {
  return listDirectories(dir).some((name) => potcarFileIn(join(dir, name)) !== '');
}

/**
 * Follow a chain of single-child directories down to the set itself.
 *
 * The shipped `potpaw_PBE.54.tar.gz` unpacks as `POTCAR/PBE/potpaw_PBE.54/…` or,
 * as here, `POTCAR/GGA/PAW_GGA_PW91/…`: the middle directory holds nothing but
 * the set. Without unwrapping, `GGA` would look like a one-element collection
 * named after the set it contains.
 * @param dir - starting directory.
 * @returns the innermost directory when each level has exactly one child.
 */
function unwrapSingleChild(dir) {
  let current = dir;
  for (let guard = 0; guard < 8; guard += 1) {
    const children = listDirectories(current);
    if (children.length !== 1) return current;
    const only = join(current, children[0]);
    if (!looksLikeCollection(only)) return current;
    current = only;
  }
  return current;
}

/**
 * Find every collection under a library root.
 *
 * The root may be one collection (`<root>/<element>/POTCAR`), or a tree of sets
 * (`POTCAR/{GGA,LDA,PBE}/…`). Discovery stops at the first directory that looks
 * like a collection, so an element directory is never mistaken for a set.
 * @param root - library root.
 * @param depth - recursion depth, bounded to keep a bad path cheap.
 * @returns the collection directories, in a stable order.
 */
function discoverCollections(root, depth = 0) {
  const unwrapped = unwrapSingleChild(root);
  if (looksLikeCollection(unwrapped)) return [unwrapped];
  if (depth >= 2) return [];
  const found = [];
  for (const name of listDirectories(root)) {
    found.push(...discoverCollections(join(root, name), depth + 1));
  }
  return found;
}

/**
 * Scan a configured library root for collections.
 *
 * The root may itself be a collection (`<root>/<element>/POTCAR`) or hold
 * several (`<root>/<set>/<element>/POTCAR`, the usual unpacked-tarball layout).
 * @param rootPath - absolute library root.
 * @returns `{ collections, errors }`; `collections` carry element candidates.
 */
export function scanPotcarLibrary(rootPath) {
  const root = resolve(rootPath);
  const errors = [];
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    return { collections: [], errors: [`势库根目录不存在：${root}`] };
  }
  if (!stat.isDirectory()) return { collections: [], errors: [`势库根目录不是目录：${root}`] };

  const candidates = discoverCollections(root);
  if (candidates.length === 0) {
    errors.push(`在 ${root} 下没有找到包含 POTCAR 的元素目录（支持 POTCAR 和 POTCAR.gz）`);
    return { collections: [], errors };
  }

  const collections = candidates.map((collectionPath) => {
    const index = indexCollection(collectionPath);
    const forErrors = index.errors.slice(0, 20);
    if (index.errors.length > forErrors.length) forErrors.push(`…另有 ${index.errors.length - forErrors.length} 条`);
    return {
      id: collectionIdFor(root, collectionPath),
      name: basename(collectionPath),
      path: collectionPath,
      elements: index.elements,
      mismatches: index.mismatches,
      errors: forErrors,
      legacy: index.legacy,
      collisions: index.collisions,
      elementCount: Object.keys(index.elements).length,
      functional: commonFunctional(index.elements),
      functionalOutliers: functionalOutliers(index.elements),
      labelOutliers: labelOutliers(index.elements),
    };
  });
  return { collections, errors };
}

/**
 * The set's functional, judged by the exchange-correlation actually compiled in.
 *
 * Labels disagree without the physics disagreeing (`Ru_sv` is labelled `PAW_GGA`
 * but is `PE` like the rest), so the answer is the majority *label* while `LEXCH`
 * is uniform, and `混合` only when the real functional differs.
 * @param elements - indexed candidates per element.
 * @returns the majority label, `混合`, or '' when nothing states one.
 */
function commonFunctional(elements) {
  const real = new Set();
  const labels = new Map();
  for (const candidates of Object.values(elements)) {
    for (const candidate of candidates) {
      const key = (candidate.lexch || candidate.functional || '').toUpperCase();
      if (key) real.add(key);
      if (candidate.functional) labels.set(candidate.functional, (labels.get(candidate.functional) ?? 0) + 1);
    }
  }
  if (real.size === 0) return '';
  if (real.size > 1) return '混合';
  if (labels.size === 0) return [...real][0];
  return [...labels.entries()].sort((left, right) => right[1] - left[1])[0][0];
}

/**
 * Candidates whose *real* functional differs from the set's majority.
 *
 * The TITEL label is not the functional: `potpaw_PBE.54` ships `Ru_sv` labelled
 * `PAW_GGA` while its `LEXCH` is `PE`, i.e. it really is a PBE potential carried
 * over under an old name. Comparing labels would warn about a mixture that does
 * not exist, so the comparison uses `LEXCH` and falls back to the label only when
 * a file does not state one.
 * @param elements - indexed candidates per element.
 * @returns one row per genuinely deviating candidate, or an empty array.
 */
function functionalOutliers(elements) {
  const keyOf = (candidate) => (candidate.lexch || candidate.functional || '').toUpperCase();
  const tally = new Map();
  for (const candidates of Object.values(elements)) {
    for (const candidate of candidates) {
      const key = keyOf(candidate);
      if (key) tally.set(key, (tally.get(key) ?? 0) + 1);
    }
  }
  if (tally.size <= 1) return [];
  const majority = [...tally.entries()].sort((left, right) => right[1] - left[1])[0][0];
  const rows = [];
  for (const candidates of Object.values(elements)) {
    for (const candidate of candidates) {
      const key = keyOf(candidate);
      if (key && key !== majority) {
        rows.push({
          element: candidate.element,
          folder: candidate.folder,
          functional: candidate.functional,
          lexch: candidate.lexch ?? '',
          majority,
        });
      }
    }
  }
  return rows;
}

/**
 * Candidates whose TITEL *label* differs from the set's majority, while the real
 * functional does not.
 *
 * Reported separately and without a comparability warning: the label is
 * historical naming, and telling the user "mixed functionals" here would be
 * false.
 * @param elements - indexed candidates per element.
 * @returns one row per label-only difference, or an empty array.
 */
function labelOutliers(elements) {
  const tally = new Map();
  for (const candidates of Object.values(elements)) {
    for (const candidate of candidates) {
      if (candidate.functional) tally.set(candidate.functional, (tally.get(candidate.functional) ?? 0) + 1);
    }
  }
  if (tally.size <= 1) return [];
  const majority = [...tally.entries()].sort((left, right) => right[1] - left[1])[0][0];
  const rows = [];
  for (const candidates of Object.values(elements)) {
    for (const candidate of candidates) {
      if (candidate.functional && candidate.functional !== majority) {
        rows.push({
          element: candidate.element,
          folder: candidate.folder,
          label: candidate.functional,
          lexch: candidate.lexch ?? '',
          majority,
        });
      }
    }
  }
  return rows;
}

/**
 * Compact, JSON-safe library view for the UI and tool results.
 * @param scan - the result of {@link scanPotcarLibrary}.
 * @returns collections with per-element variant lists (no file contents).
 */
export function summarizeLibrary(scan) {
  return {
    collections: (scan.collections ?? []).map((collection) => ({
      id: collection.id,
      name: collection.name,
      path: collection.path,
      functional: collection.functional,
      functionalOutliers: collection.functionalOutliers ?? [],
      labelOutliers: collection.labelOutliers ?? [],
      elementCount: collection.elementCount,
      errors: collection.errors,
      mismatches: collection.mismatches,
      legacy: collection.legacy ?? [],
      collisions: collection.collisions ?? [],
      elements: Object.fromEntries(Object.entries(collection.elements).map(([symbol, candidates]) => [
        symbol,
        candidates.map((candidate) => ({
          // `key` is what a build request selects: the variant name, or the
          // folder when two datasets share one variant name.
          key: candidate.key ?? candidate.variant,
          variant: candidate.variant,
          titel: candidate.titel,
          date: candidate.date ?? '',
          functional: candidate.functional,
          folder: candidate.folder,
          collides: candidate.collides === true,
          zval: candidate.zval,
          enmax: candidate.enmax,
          compressed: candidate.compressed,
        })),
      ])),
    })),
    errors: scan.errors ?? [],
  };
}
