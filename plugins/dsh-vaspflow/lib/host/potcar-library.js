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
const ELEMENT_DIR_RE = /^([A-Z][a-z]?)(?:_([A-Za-z0-9]+))?$/;
const TERMINATOR_RE = /^End of Dataset$/i;
const TITEL_RE = /^\s*TITEL\s*=\s*(\S+)\s+(\S+)/;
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

/** Read TITEL/ZVAL/ENMAX from one dataset's header lines. */
function parseDatasetMetadata(lines) {
  let titel = null;
  let functional = '';
  let zval = null;
  let enmax = null;
  const limit = Math.min(lines.length, HEADER_LINE_LIMIT);
  for (let i = 0; i < limit; i += 1) {
    const line = lines[i].toString('utf8');
    if (titel === null) {
      const match = TITEL_RE.exec(line);
      if (match) {
        functional = match[1];
        titel = match[2];
      } else if (i === 0) {
        const title = TITLE_LINE_RE.exec(line);
        if (title && FUNCTIONAL_RE.test(title[1])) {
          functional = title[1];
          titel = title[2];
        }
      }
    }
    if (zval === null) {
      const match = ZVAL_RE.exec(line);
      if (match) zval = Number(match[1]);
    }
    if (enmax === null) {
      const match = ENMAX_RE.exec(line);
      if (match) enmax = Number(match[1]);
    }
    if (titel !== null && zval !== null && enmax !== null) break;
  }
  const symbol = titel ? titel.split('_')[0] : '';
  const variant = titel ? titel.split('_').slice(1).join('_') : '';
  return { titel: titel ?? '', functional, symbol, variant, zval, enmax };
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
  const result = { ...header, compressed, error: header.symbol ? null : '势文件缺少可识别的 TITEL' };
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
 * Index one element collection: folder -> candidates, keyed by the TITEL's
 * element symbol.
 * @param collectionPath - directory whose children are element directories.
 * @returns `{ elements, mismatches, errors }`.
 */
export function indexCollection(collectionPath) {
  const elements = {};
  const mismatches = [];
  const errors = [];
  for (const folder of listDirectories(collectionPath)) {
    const folderMatch = ELEMENT_DIR_RE.exec(folder);
    const file = potcarFileIn(join(collectionPath, folder));
    if (!file) {
      // Not every directory in a set is an element (e.g. `hidden`, `docs`).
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
      mismatches.push({ folder, symbol: header.symbol, variant: header.variant, path: file });
    }
    const candidate = {
      element: header.symbol,
      variant: header.variant,
      titel: header.titel,
      functional: header.functional,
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
  }
  return { elements, mismatches, errors };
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

  const candidates = [];
  if (listDirectories(root).some((name) => potcarFileIn(join(root, name)) !== '')) {
    candidates.push(root);
  } else {
    for (const name of listDirectories(root)) {
      const child = join(root, name);
      if (listDirectories(child).some((entry) => potcarFileIn(join(child, entry)) !== '')) {
        candidates.push(child);
      }
    }
  }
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
      elementCount: Object.keys(index.elements).length,
      functional: commonFunctional(index.elements),
    };
  });
  return { collections, errors };
}

/** The functional shared by every candidate, or '' when the set mixes them. */
function commonFunctional(elements) {
  const seen = new Set();
  for (const candidates of Object.values(elements)) {
    for (const candidate of candidates) if (candidate.functional) seen.add(candidate.functional);
  }
  return seen.size === 1 ? [...seen][0] : (seen.size === 0 ? '' : '混合');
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
      elementCount: collection.elementCount,
      errors: collection.errors,
      mismatches: collection.mismatches,
      elements: Object.fromEntries(Object.entries(collection.elements).map(([symbol, candidates]) => [
        symbol,
        candidates.map((candidate) => ({
          variant: candidate.variant,
          titel: candidate.titel,
          zval: candidate.zval,
          enmax: candidate.enmax,
          compressed: candidate.compressed,
        })),
      ])),
    })),
    errors: scan.errors ?? [],
  };
}
