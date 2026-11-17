/**
 * dsh-vaspflow client: DSH native right-sidebar adapter.
 *
 * The VASP page is a first-class right-sidebar tab type, not a self-built dock:
 *
 *  - stage one registers the type (`id = dsh-vaspflow`, `kind = vaspflow`) and
 *    its guide card, so the guide page offers the native entry;
 *  - stage two registers the page body in the keyed `sidebar.right.pane.tab`
 *    slot under the definition id;
 *  - `ctx.sidebarRight` owns the geometry (resize, collapse, split, narrow
 *    screens), focus, close/reopen, and the per-session scope, so this module
 *    never touches the host DOM or grid.
 *
 * The body receives the session-scoped standard props; the session directory it
 * resolves (workingDirectory projection → cwd) drives the panel, and the tab's
 * own session id keys the panel store.
 */
import React, { useSyncExternalStore } from 'react';
import { ConfigProvider, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { Panel } from './Panel';
import { PanelStoreContext, panelStoreFor } from './store';
import type { PanelStore } from './store';
import { hostActions } from './host-bridge';
import { resolveSessionDirectory } from './session-directory';

/** Implementation identity: unique in the tab system, and the body's slot key. */
export const VASP_TAB_ID = 'dsh-vaspflow';
/** Tab kind: what `openTab` names and what the guide card opens. */
export const VASP_TAB_KIND = 'vaspflow';
const VASP_TAB_TITLE = 'VASP';

/** The guide card's glyph (the same orbital used by the old sidebar entry). */
function VaspGuideIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="3.2" />
      <ellipse cx="8" cy="8" rx="7" ry="2.8" transform="rotate(-30 8 8)" />
      <path d="M8 4.8v6.4" />
    </svg>
  );
}

/** The controller of the host's right column, kept for imperative opens. */
const controllerRef: { current: any } = { current: null };

/** The tab type's static face: what it opens, what its chip says, its guide card. */
export function vaspTabDefinition(): any {
  return {
    id: VASP_TAB_ID,
    kind: VASP_TAB_KIND,
    priority: 'extension',
    title: () => VASP_TAB_TITLE,
    guide: [{
      id: 'vaspflow',
      order: 20,
      title: () => 'VASP 计算面板',
      description: () => '扫描计算目录，查看状态、收敛与结构，构建输入文件',
      icon: VaspGuideIcon,
    }],
  };
}

/**
 * Register the native tab type, its guide entry, and its page body.
 * @param ctx - the client plugin context carrying the sidebar services and slots.
 */
export function registerNativeSidebar(ctx: any): void {
  ctx.effect(
    () => ctx.sidebarRightTabs.register(vaspTabDefinition()),
    'dsh-vaspflow: native tab type',
  );
  ctx.effect(
    () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: VASP_TAB_ID,
    }, VaspTabBody)),
    'dsh-vaspflow: native tab body',
  );
  controllerRef.current = ctx.sidebarRight;
  ctx.effect(() => () => {
    if (controllerRef.current === ctx.sidebarRight) controllerRef.current = null;
  }, 'dsh-vaspflow: native tab controller');
}

/**
 * Open (or reveal) the VASP tab of one session.
 * @param sessionId - the session owning the tab; the on-screen session when omitted.
 * @returns whether the controller accepted the request.
 */
export function openVaspTab(sessionId?: string | null): boolean {
  const controller = controllerRef.current;
  if (controller === null) return false;
  try {
    if (sessionId) controller.openTabIn(sessionId, VASP_TAB_KIND);
    else controller.openTab(VASP_TAB_KIND);
    return true;
  } catch (error) {
    console.warn('[dsh-vaspflow] native tab open failed:', error);
    return false;
  }
}

/** Subscribe to the DSH dark-theme marker (body[data-ds-dark-theme]). */
function subscribeDarkTheme(callback: () => void): () => void {
  const observer = new MutationObserver(callback);
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener('change', callback);
  return () => {
    observer.disconnect();
    media?.removeEventListener('change', callback);
  };
}

function getDarkTheme(): boolean {
  return document.body.dataset.dsDarkTheme !== undefined
    || window.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
}

/**
 * The tab body registered in `sidebar.right.pane.tab`.
 *
 * Session scope is what makes the panel correct: the store is minted per
 * `sessionId`, the directory comes from this session's projection/cwd, and the
 * body only scans while the host says the tab is visible.
 * @param props - composed slot props (standard session props plus the tab hooks).
 */
function VaspTabBody(props: any) {
  const { sessionId, useProjection, useSessions, useTabInfo } = props;
  const store: PanelStore = panelStoreFor(sessionId);
  const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : undefined;
  const visible = tabInfo?.tab?.visible !== false;

  // D1/D2: the session's effective directory, resolved in the documented order.
  const projection = typeof useProjection === 'function' ? useProjection('workingDirectory') : undefined;
  const cwd = typeof useSessions === 'function'
    ? useSessions((sessions: any) => sessions?.byId?.[sessionId]?.cwd)
    : undefined;

  // The automatic part only: a temporary directory must never overwrite the
  // remembered session directory.
  const auto = resolveSessionDirectory({ followSession: true, manualPath: '', projection, cwd });
  React.useEffect(() => {
    store.applySessionDirectory(auto.path);
  }, [auto.path, store]);

  return (
    <PanelStoreContext.Provider value={store}>
      <VaspPanelRoot visible={visible} />
    </PanelStoreContext.Provider>
  );
}

/** Panel wrapped in a theme-aware ConfigProvider (dark/light adaptive). */
function VaspPanelRoot({ visible }: { visible: boolean }) {
  const dark = useSyncExternalStore(subscribeDarkTheme, getDarkTheme, getDarkTheme);
  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: { colorPrimary: dark ? '#99baff' : '#396bd7', borderRadius: 6, fontSize: 13, controlHeightSM: 28 },
      }}
    >
      <Panel
        visible={visible}
        onAnalyzeTask={hostActions.analyzeTask}
        onPickWorkspace={hostActions.pickWorkspace}
      />
    </ConfigProvider>
  );
}
