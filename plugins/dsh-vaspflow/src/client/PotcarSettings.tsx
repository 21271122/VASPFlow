/**
 * dsh-vaspflow client: the POTCAR library settings dialog (施工清单 P1).
 *
 * The user configures the library once — root directory, the sets it holds, a
 * default set and the confirmed element -> variant rules — and every later build
 * only references those saved ids. Nothing here guesses a version from a folder
 * name, and nothing reads a potential into the browser: the host sends metadata
 * only (TITEL, ZVAL, ENMAX, element counts).
 *
 * The dialog is also the place to see why a library is unusable: the host's scan
 * errors, folder/TITEL mismatches and per-element variants are all listed here.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Empty, Input, Modal, Radio, Select, Switch, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { fetchPotcarLibrary, savePotcarSettings } from './api';
import type { PotcarCollection, PotcarLibraryView } from './api';
import { variantLabel } from './potcar-view';
import { effectiveDefaultCollection, potcarMappingRows, potcarSettingsPatch } from './potcar-settings-form';

const { Text } = Typography;

export interface PotcarSettingsDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called after a library view was persisted, so the panel can show its state. */
  onSaved?: (view: PotcarLibraryView) => void;
}

type Busy = '' | 'load' | 'scan' | 'save';

/** The Select value standing for the bare element (a real decision stored as ''). */
const BARE_OPTION = '__bare__';

/** The declared version of every registered set, keyed by collection id. */
function versionMap(view: PotcarLibraryView | null): Record<string, string> {
  const map: Record<string, string> = {};
  for (const collection of view?.settings.collections ?? []) map[collection.id] = collection.version ?? '';
  return map;
}

/**
 * The dialog body.
 * @param props - open state, close callback and the saved callback.
 */
export function PotcarSettingsDialog({ open, onClose, onSaved }: PotcarSettingsDialogProps) {
  const [view, setView] = useState<PotcarLibraryView | null>(null);
  const [root, setRoot] = useState('');
  const [versions, setVersions] = useState<Record<string, string>>({});
  const [defaultId, setDefaultId] = useState('');
  const [mappings, setMappings] = useState<Record<string, string>>({});
  const [autoAssemble, setAutoAssemble] = useState(false);
  const [busy, setBusy] = useState<Busy>('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  /** Take one server view as the new local truth. */
  const adopt = useCallback((next: PotcarLibraryView | null) => {
    setView(next);
    setRoot(next?.settings.root ?? '');
    setVersions(versionMap(next));
    setDefaultId(next?.settings.defaultCollectionId ?? '');
    setMappings({ ...(next?.settings.variants ?? {}) });
    setAutoAssemble(next?.settings.autoAssemble === true);
  }, []);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setBusy('load');
    setError('');
    setNotice('');
    fetchPotcarLibrary(false)
      .then((next) => { if (active) adopt(next); })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : String(caught)); })
      .finally(() => { if (active) setBusy(''); });
    return () => { active = false; };
  }, [open, adopt]);

  const collections = useMemo<PotcarCollection[]>(() => view?.library.collections ?? [], [view]);  const scanErrors = view?.scanErrors ?? [];
  const libraryErrors = view?.library.errors ?? [];
  /** A single scanned set is the obvious default; never override a saved choice. */
  const effectiveDefault = effectiveDefaultCollection(collections, defaultId);
  const defaultCollection = collections.find((collection) => collection.id === effectiveDefault) ?? null;

  /** Elements whose variant still needs (or already has) a decision. */
  const mappingRows = useMemo(
    () => potcarMappingRows(collections, effectiveDefault, mappings),
    [collections, effectiveDefault, mappings],
  );

  /**
   * Colliding variants, one row per element+variant.
   *
   * The host reports one row per colliding dataset, so a pair produced two rows
   * saying the same thing; grouping them shows the actual choice.
   */
  const collisionGroups = useMemo(() => {
    const groups = new Map<string, { key: string; element: string; variant: string; options: Array<{ key: string; date: string }> }>();
    for (const collision of defaultCollection?.collisions ?? []) {
      const groupKey = `${collision.element}:${collision.variant}`;
      const group = groups.get(groupKey) ?? { key: groupKey, element: collision.element, variant: collision.variant, options: [] };
      group.options.push({ key: collision.key, date: collision.date });
      groups.set(groupKey, group);
    }
    return [...groups.values()].sort((left, right) => left.element.localeCompare(right.element));
  }, [defaultCollection]);

  /** Save the root only; the response is the fresh index of that directory. */
  const scanRoot = async () => {
    const next = root.trim();
    if (next === '') {
      setError('请先填写势库根目录');
      return;
    }
    setBusy('scan');
    setError('');
    setNotice('');
    try {
      const response = await savePotcarSettings({ root: next });
      adopt(response);
      const found = response.library.collections.length;
      const failed = response.scanErrors.length + response.library.errors.length;
      setNotice(found > 0 ? `已索引 ${found} 个集合${failed ? `，另有 ${failed} 条问题` : ''}` : '没有索引到集合，请检查目录结构');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy('');
    }
  };

  const persist = async () => {
    setBusy('save');
    setError('');
    setNotice('');
    try {
      // Only the sets the index actually found are registered; a stale
      // registration for a set that vanished must not survive as a dangling id.
      const response = await savePotcarSettings(potcarSettingsPatch({
        root,
        collections,
        versions,
        defaultCollectionId: effectiveDefault,
        mappings,
        autoAssemble,
        storedVariants: view?.settings.variants ?? {},
      }));
      adopt(response);
      onSaved?.(response);
      setNotice('设置已保存，后续批量构建直接复用');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy('');
    }
  };

  /**
   * Record (or withdraw) one element's variant decision.
   *
   * `undefined` withdraws it; the bare element is a real decision stored as ''.
   * The Select uses {@link BARE_OPTION} because an empty string is not a value
   * a Select can hold.
   */
  const chooseVariant = (element: string, variant: string | undefined) => {
    setMappings((current) => {
      const next = { ...current };
      if (variant === undefined) delete next[element];
      else next[element] = variant;
      return next;
    });
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title="POTCAR 势库设置"
      width={760}
      destroyOnHidden
      footer={[
        <Button key="rescan" size="small" icon={<ReloadOutlined />} loading={busy === 'scan'} onClick={() => { void scanRoot(); }}>重新索引</Button>,
        <Button key="close" size="small" onClick={onClose}>关闭</Button>,
        <Button key="save" size="small" type="primary" loading={busy === 'save'} disabled={root.trim() === ''} onClick={() => { void persist(); }}>保存设置</Button>,
      ]}
    >
      <div className="vfp-potcar-settings">
        <section className="vfp-potcar-block">
          <label className="vfp-potcar-label" htmlFor="vfp-potcar-root">势库根目录</label>
          <div className="vfp-potcar-row">
            <Input
              id="vfp-potcar-root"
              size="small"
              value={root}
              placeholder="例如 D:\\pot\\potpaw_PBE.54"
              onChange={(event) => setRoot(event.target.value)}
              onPressEnter={() => { void scanRoot(); }}
            />
            <Button size="small" loading={busy === 'scan'} disabled={root.trim() === ''} onClick={() => { void scanRoot(); }}>保存并索引</Button>
          </div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            支持解包后的势库：根目录下是集合（如 potpaw_PBE.54），集合下每个元素目录内有 POTCAR 或 POTCAR.gz。版本按你填写的标签登记，不从目录名推断。
          </Text>
        </section>

        {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 10 }} />}
        {notice && !error && <Alert type="success" showIcon message={notice} style={{ marginBottom: 10 }} />}

        {busy === 'load' && <div className="vfp-potcar-empty">正在读取设置…</div>}
        {busy !== 'load' && collections.length === 0 && (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={root.trim() === '' ? '还没有配置势库' : '这个目录下没有索引到集合'}
          >
            {(scanErrors.length > 0 || libraryErrors.length > 0) && (
              <ul className="vfp-potcar-errors">
                {[...scanErrors, ...libraryErrors].map((line, index) => <li key={`scan-${index}`}>{line}</li>)}
              </ul>
            )}
          </Empty>
        )}

        {collections.length > 0 && (
          <section className="vfp-potcar-block">
            <div className="vfp-potcar-block-head">
              <b>集合与版本</b>
              <Text type="secondary" style={{ fontSize: 12 }}>共 {collections.length} 个集合 · 默认集合用于未指定 collectionId 的组装</Text>
            </div>
            <ul className="vfp-potcar-collections">
              {collections.map((collection) => {
                const elementCount = Object.keys(collection.elements).length;
                return (
                  <li key={collection.id} data-default={effectiveDefault === collection.id ? '' : undefined}>
                    <div className="vfp-potcar-collection-head">
                      <Radio
                        checked={effectiveDefault === collection.id}
                        onChange={() => { setDefaultId(collection.id); }}
                      >{collection.name}</Radio>
                      {collection.functional && <Tag bordered={false}>{collection.functional}</Tag>}
                      <span className="vfp-potcar-muted">{elementCount} 个元素</span>
                    </div>
                    <div className="vfp-potcar-collection-path" title={collection.path}>{collection.path}</div>
                    <div className="vfp-potcar-row">
                      <span className="vfp-potcar-muted">版本</span>
                      <Input
                        size="small"
                        value={versions[collection.id] ?? ''}
                        placeholder="例如 5.4（可选）"
                        aria-label={`${collection.name} 的版本标签`}
                        onChange={(event) => {
                          const value = event.target.value;
                          setVersions((current) => ({ ...current, [collection.id]: value }));
                        }}
                        style={{ maxWidth: 220 }}
                      />
                    </div>
                    {collection.mismatches?.length > 0 && (
                      <details className="vfp-potcar-note" open>
                        <summary>目录名与 TITEL 不一致（{collection.mismatches.length}）</summary>
                        <ul>
                          {collection.mismatches.map((mismatch) => (
                            <li key={`${collection.id}-${mismatch.folder}`}>
                              目录 {mismatch.folder} 的实际势是 {variantLabel(mismatch.variant) === '默认' ? mismatch.symbol : `${mismatch.symbol}_${mismatch.variant}`}（按文件内的 TITEL 处理）
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {collection.errors?.length > 0 && (
                      <details className="vfp-potcar-note" open>
                        <summary>读取问题（{collection.errors.length}）</summary>
                        <ul>{collection.errors.map((line, index) => <li key={`${collection.id}-err-${index}`}>{line}</li>)}</ul>
                      </details>
                    )}
                    {collisionGroups.length > 0 && (
                      <details className="vfp-potcar-note" open>
                        <summary>同名变体需要按目录选择（{collisionGroups.length} 组）</summary>
                        <ul>
                          {collisionGroups.map((group) => (
                            <li key={`${collection.id}-col-${group.key}`}>
                              {group.element} 的「{variantLabel(group.variant)}」有 {group.options.length} 个发布版本：
                              {group.options.map((option) => `${option.key}${option.date ? `（${option.date}）` : ''}`).join('、')}
                            </li>
                          ))}
                        </ul>
                        <div className="vfp-potcar-muted">这些势的数据段不同（部分还共用同一个 TITEL），只能按目录名区分；不选时会报错而不是任取一个。</div>
                      </details>
                    )}
                    {collection.functionalOutliers?.length > 0 && (
                      <details className="vfp-potcar-note" open>
                        <summary>集合内泛函确实不同（{collection.functionalOutliers.length}）</summary>
                        <ul>
                          {collection.functionalOutliers.map((outlier) => (
                            <li key={`${collection.id}-fn-${outlier.folder}`}>
                              {outlier.folder} 的 LEXCH 是 {outlier.lexch || outlier.functional}，与集合多数（{outlier.majority}）不同；混用会降低结果可比性
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {collection.labelOutliers?.length > 0 && (
                      <details className="vfp-potcar-note">
                        <summary>仅 TITEL 标签不同（{collection.labelOutliers.length}）</summary>
                        <ul>
                          {collection.labelOutliers.map((outlier) => (
                            <li key={`${collection.id}-lbl-${outlier.folder}`}>
                              {outlier.folder} 的 TITEL 写作 {outlier.label}，但 LEXCH = {outlier.lexch || '未标注'}，与其余势相同；只是历史命名，可以直接混用
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {collection.legacy?.length > 0 && (
                      <details className="vfp-potcar-note">
                        <summary>旧式 POTCAR.Z 未索引（{collection.legacy.length}）</summary>
                        <ul>
                          <li>这些目录只有 POTCAR.Z（Unix compress 压缩），需要先解压成 POTCAR 才能使用。</li>
                          <li>{collection.legacy.slice(0, 12).join('、')}{collection.legacy.length > 12 ? ` …另有 ${collection.legacy.length - 12} 个` : ''}</li>
                        </ul>
                      </details>
                    )}
                    <details className="vfp-potcar-note">
                      <summary>可用变体</summary>
                      <ul className="vfp-potcar-variants">
                        {Object.keys(collection.elements).sort().map((element) => (
                          <li key={`${collection.id}-${element}`}>
                            <b>{element}</b>
                            <span>{collection.elements[element].map((variant) => (variant.collides ? `${variant.key}（${variant.date || '同名'}）` : variantLabel(variant.variant))).join('、')}</span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {defaultCollection && (
          <section className="vfp-potcar-block">
            <div className="vfp-potcar-block-head">
              <b>元素变体映射</b>
              <Text type="secondary" style={{ fontSize: 12 }}>{defaultCollection.name} 中同一元素有多个势时，需要一次确认</Text>
            </div>
            {mappingRows.length === 0
              ? <div className="vfp-potcar-empty">这个集合里每个元素都只有一个势，无需选择。</div>
              : <ul className="vfp-potcar-mappings">
                {mappingRows.map((row) => {
                  const current = Object.prototype.hasOwnProperty.call(mappings, row.element) ? mappings[row.element] : undefined;
                  return (
                    <li key={`map-${row.element}`}>
                      <b>{row.element}</b>
                      <Select
                        size="small"
                        allowClear={current !== undefined}
                        placeholder="请选择"
                        value={current === undefined ? undefined : (current === '' ? BARE_OPTION : current)}
                        aria-label={`${row.element} 使用的势变体`}
                        style={{ minWidth: 200 }}
                        onChange={(value) => {
                          if (value === undefined) { chooseVariant(row.element, undefined); return; }
                          chooseVariant(row.element, String(value) === BARE_OPTION ? '' : String(value));
                        }}
                        options={row.variants.map((variant) => ({
                          // The key is what a build selects: the variant name, or
                          // the folder when two releases share one variant name.
                          value: variant.variant === '' && !variant.collides ? BARE_OPTION : (variant.key ?? variant.variant),
                          label: `${variant.collides ? (variant.folder ?? variant.key) : (variant.variant === '' ? '默认（裸元素）' : variant.variant)}${variant.date ? ` · ${variant.date}` : ''} · ENMAX ${variant.enmax ?? '—'}`,
                        }))}
                      />
                      {current === undefined && <span className="vfp-potcar-muted">未选择</span>}
                    </li>
                  );
                })}
              </ul>}
          </section>
        )}

        <section className="vfp-potcar-block">
          <div className="vfp-potcar-row">
            <Switch size="small" checked={autoAssemble} onChange={setAutoAssemble} />
            <span>缺少 POTCAR 来源时自动用默认集合组装</span>
          </div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            只补完全没有 POTCAR 来源的任务；显式 POTCAR 与模板 POTCAR 仍优先，且不会被默默替换。组装结果总是按 POSCAR 物种组顺序。
          </Text>
        </section>

        {view?.settingsFile && (
          <div className="vfp-potcar-file" title={view.settingsFile}>设置保存在 {view.settingsFile}</div>
        )}
      </div>
    </Modal>
  );
}
