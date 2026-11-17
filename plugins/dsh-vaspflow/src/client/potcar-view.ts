/**
 * dsh-vaspflow client: read POTCAR assembly metadata as text.
 *
 * The host computes the assembly and sends metadata only (never the potential
 * bytes), so every surface — the build detail, the chat card, the tool result —
 * reads the same facts from the same place. These helpers stay free of React
 * and fetch so they can be tested without a browser.
 *
 * The wording follows 施工清单 P4: each segment shows its name, TITEL, ZVAL and
 * ENMAX, the source file and the content hash; the plan shows the set, the
 * version, the species order, the combined hash and what the target holds.
 */
import type { PotcarPlan } from './store';

/** One segment of an assembled POTCAR, ready to render. */
export interface PotcarSegmentView {
  /** The element POSCAR asked for (`Ti`). */
  element: string;
  /**
   * The name that identifies the chosen dataset: the variant (`Ti_pv`), or the
   * folder key when two releases share one variant name (`O_GW_new`).
   */
  label: string;
  /** The dataset's own TITEL (`Ti_pv`). */
  titel: string;
  /** Release date from TITEL (`08Apr2002`), which tells two same-named releases apart. */
  date: string;
  /** `ZVAL 10 · ENMAX 274.729 eV`, with `—` for a missing value. */
  detail: string;
  /** Abbreviated content hash of this segment. */
  hash: string;
  /** Where the dataset came from. */
  source: string;
}

/** `默认` for the bare element, else the variant spelling. */
export function variantLabel(variant?: string | null): string {
  const value = typeof variant === 'string' ? variant.trim() : '';
  return value === '' ? '默认' : value;
}

/**
 * The name to show for one selected dataset.
 *
 * A variant that identifies exactly one dataset is shown by its variant; a
 * colliding one is shown by the key that selected it (`O_GW_new`), because the
 * variant alone would not say which release was used.
 */
export function segmentLabel(segment?: { variant?: string; key?: string; titel?: string } | null): string {
  const key = typeof segment?.key === 'string' ? segment.key.trim() : '';
  const variant = typeof segment?.variant === 'string' ? segment.variant.trim() : '';
  const titel = typeof segment?.titel === 'string' ? segment.titel.trim() : '';
  if (key !== '' && key !== variant) return key;
  return titel || key || variant;
}

/** A number as the plan shows it, or `—` when the header had none. */
export function formatNumber(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
}

/** First `length` characters of a hash (the full value stays in the title). */
export function shortHash(hash?: string | null, length = 12): string {
  const value = typeof hash === 'string' ? hash : '';
  return value === '' ? '—' : value.slice(0, Math.max(1, length));
}

/** What the target POTCAR holds, in the words the preview should use. */
export function targetStateLabel(state?: string | null): string {
  switch (state) {
    case 'absent': return '目标不存在，确认后新建';
    case 'same': return '目标内容与本次组装一致，确认不会重复写入';
    case 'different': return '目标已存在且内容不同，确认后覆盖';
    case 'unreadable': return '目标存在但无法读取，确认后覆盖';
    default: return '未检查';
  }
}

/** One row per assembled segment, in POSCAR species order. */
export function potcarSegments(plan?: PotcarPlan | null): PotcarSegmentView[] {
  const segments = Array.isArray(plan?.segments) ? plan!.segments! : [];
  return segments.map((segment) => ({
    element: String(segment?.element ?? ''),
    label: segmentLabel(segment) || String(segment?.element ?? ''),
    titel: String(segment?.titel ?? segment?.element ?? ''),
    date: String(segment?.date ?? ''),
    detail: `ZVAL ${formatNumber(segment?.zval)} · ENMAX ${formatNumber(segment?.enmax)} eV`,
    hash: shortHash(segment?.sha256),
    source: String(segment?.source ?? ''),
  }));
}

/** `potpaw_PBE.54（版本 5.4）`, or a plain fallback when nothing is configured. */
export function potcarAssemblyTitle(plan?: PotcarPlan | null): string {
  const name = String(plan?.collectionName || plan?.collectionId || '').trim();
  if (name === '') return '未选择势库集合';
  const version = String(plan?.version ?? '').trim();
  return version === '' ? name : `${name}（版本 ${version}）`;
}

/** The metadata lines the build detail lists for one task. */
export function potcarPlanLines(plan?: PotcarPlan | null): string[] {
  if (!plan || typeof plan !== 'object') return [];
  const lines: string[] = [];
  if (plan.error) lines.push(`组装失败：${plan.error}`);
  lines.push(`势库集合：${potcarAssemblyTitle(plan)}`);
  const segments = Array.isArray(plan.segments) ? plan.segments : [];
  if (segments.length > 0) {
    lines.push(`物种顺序：${segments.map((segment) => segmentLabel(segment) || segment?.element || '').join(' + ')}（${segments.length} 段，按 POSCAR 顺序）`);
  }
  if (typeof plan.maxEnmax === 'number' && Number.isFinite(plan.maxEnmax)) {
    lines.push(`最大 ENMAX：${formatNumber(plan.maxEnmax)} eV（仅供参考；ENCUT 仍按你的收敛测试设定）`);
  }
  if (plan.hash) lines.push(`组合哈希：${plan.hash}`);
  if (Array.isArray(plan.missing) && plan.missing.length > 0) {
    lines.push(`缺少元素：${plan.missing.map(String).join('、')}（不会自动混用别的集合）`);
  }
  const needsChoice = Array.isArray(plan.needsChoice) ? plan.needsChoice : [];
  if (needsChoice.length > 0) {
    lines.push(`需要确认变体：${needsChoice.map((entry) => {
      const options = (entry?.options ?? []).map((option) => option?.label).filter(Boolean);
      const names = options.length > 0 ? options : (entry?.variants ?? []).map(variantLabel);
      return `${entry?.element ?? ''}（${names.join('、')}）`;
    }).join('；')}`);
  }
  if (plan.targetState) lines.push(`目标 POTCAR：${targetStateLabel(plan.targetState)}`);
  return lines;
}

/**
 * One muted clause for a chat card header, e.g.
 * `POTCAR 组装 potpaw_PBE.54（版本 5.4）：Ti_pv + O`.
 * @param plan - the plan of one task.
 * @returns the clause, or '' when this task did not assemble a POTCAR.
 */
export function potcarAssemblyClause(plan?: PotcarPlan | null): string {
  if (!plan || typeof plan !== 'object') return '';
  const segments = Array.isArray(plan.segments) ? plan.segments : [];
  if (segments.length === 0 && !plan.error) return '';
  const order = segments.map((segment) => segmentLabel(segment) || segment?.element || '').filter(Boolean).join(' + ');
  const head = `POTCAR 组装 ${potcarAssemblyTitle(plan)}`;
  return order === '' ? head : `${head}：${order}`;
}

/**
 * The clauses of a whole build batch, one per distinct assembly.
 *
 * A batch usually shares one library and one set, so identical clauses collapse;
 * different sets stay visible instead of hiding behind the first task.
 * @param results - the build rows (`{ potcarPlan }` per task).
 * @returns clauses joined by ` · `, or '' when nothing was assembled.
 */
export function potcarAssemblyHint(results?: Array<{ potcarPlan?: PotcarPlan }> | null): string {
  if (!Array.isArray(results)) return '';
  const seen = new Set<string>();
  for (const row of results) {
    const clause = potcarAssemblyClause(row?.potcarPlan);
    if (clause !== '') seen.add(clause);
  }
  return [...seen].join(' · ');
}

/** `12 位哈希`, or `—`; kept for callers that only need the abbreviation. */
export function potcarHashLabel(hash?: string | null): string {
  const value = shortHash(hash);
  return value === '—' ? value : `#${value}`;
}
