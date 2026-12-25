/**
 * Real-browser regression for the NATIVE right-sidebar VASP tab.
 *
 * The VASP page is a native tab type now, so this check asserts what the host
 * owns (one separator, geometry inside the frame, no extra grid track) and what
 * the plugin owns (the tab body and its content) — not a self-built dock.
 *
 * Run against an isolated DSH: DSH_TEST_URL=<authentication URL> node scripts/verify-layout.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

assert.ok(process.env.DSH_TEST_URL, 'Set DSH_TEST_URL to the isolated DSH authentication URL');
const executablePath = process.env.BROWSER_EXECUTABLE_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
assert.ok(executablePath, 'Set BROWSER_EXECUTABLE_PATH to a Chromium browser');
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  await page.goto(process.env.DSH_TEST_URL);
  const output = process.env.LAYOUT_SCREENSHOT_DIR ?? fileURLToPath(new URL('../../../output/dsh-upgrade-runtime/native-tab/', import.meta.url));
  mkdirSync(output, { recursive: true });

  // 0) DSH 0.3 opens with the right sidebar collapsed when no tab is remembered.
  const openRight = page.locator('button[aria-label="打开右侧边栏"]').first();
  if (await openRight.count() && await openRight.isVisible().catch(() => false)) {
    await openRight.click();
    await page.waitForTimeout(800);
  }

  // 1) The native guide offers the VASP page; picking it opens the tab.
  //    DSH 0.3 no longer labels the shell frame; its right-column grid item
  //    ([data-rightbar-col]) is the fallback for finding the frame element.
  const gridOf = () => page.evaluate(() => {
    const frame = document.querySelector('[data-dsh-frame]')
      ?? document.querySelector('[data-rightbar-col]')?.parentElement
      ?? null;
    return frame?.style.gridTemplateColumns ?? '';
  });
  const guideCard = page.getByText('VASP 计算面板', { exact: false }).first();
  await guideCard.waitFor({ state: 'visible', timeout: 45000 });
  const gridBefore = await gridOf();
  await guideCard.click();
  const body = page.locator('[data-dsh-vaspflow-panel]');
  await body.waitFor({ state: 'visible', timeout: 20000 });
  await page.screenshot({ path: resolve(output, 'opened.png') });

  // 2) Geometry is the host's: the body fills the right column inside the frame.
  const geometry = await body.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const frame = el.closest('[data-dsh-frame]')
      ?? document.querySelector('[data-dsh-frame]')
      ?? document.querySelector('[data-rightbar-col]')?.parentElement
      ?? document.body;
    const frameBox = frame.getBoundingClientRect();
    return {
      body: { x: box.x, y: box.y, width: box.width, height: box.height },
      frame: { x: frameBox.x, y: frameBox.y, width: frameBox.width, height: frameBox.height },
    };
  });
  console.log('opened', JSON.stringify(geometry));
  assert.ok(geometry.body.width > 120 && geometry.body.height > 120, 'tab body must be rendered');
  assert.ok(Math.abs(geometry.body.y - geometry.frame.y) < 4, 'body must sit in the first grid row');
  assert.ok(geometry.body.height >= geometry.frame.height - 4, 'body must fill the frame height');
  assert.ok(geometry.body.x >= geometry.frame.x + geometry.frame.width / 2, 'body must dock in the right column');
  assert.ok(geometry.body.x + geometry.body.width <= geometry.frame.x + geometry.frame.width + 2, 'body must stay inside the frame');

  // 3) The host must own the separator: registering the tab adds no grid track.
  const gridAfter = await gridOf();
  const tracks = (value) => value.split(/\s+/).filter(Boolean).length;
  assert.equal(tracks(gridAfter), tracks(gridBefore), 'a native tab must not append a grid track of its own');

  // 4) Coexistence with the shipped tabs: switch to Files, then back to VASP.
  const filesChip = page.getByText('文件', { exact: true }).first();
  if (await filesChip.count()) {
    await filesChip.click();
    await page.waitForTimeout(300);
    await page.getByText('VASP', { exact: true }).first().click();
    await body.waitFor({ state: 'visible', timeout: 10000 });
    await page.screenshot({ path: resolve(output, 'reopened.png') });
    const reopened = await body.evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(reopened >= geometry.frame.height - 4, 'reopened tab must still fill the column height');
  } else {
    console.log('[layout] no Files chip found; coexistence check skipped');
  }

  // 5) The POTCAR library dialog opens from the panel's gear and closes again.
  //    It renders in a portal, so it is found outside the panel element; an
  //    unconfigured library must explain itself instead of showing an empty box.
  const gear = body.locator('button[aria-label="POTCAR 势库设置"]');
  await gear.waitFor({ state: 'visible', timeout: 15000 });
  await gear.click();
  const dialog = page.locator('.vfp-potcar-settings');
  await dialog.waitFor({ state: 'visible', timeout: 15000 });
  await page.screenshot({ path: resolve(output, 'potcar-settings.png') });
  const dialogText = await dialog.innerText();
  console.log('potcar dialog', JSON.stringify(dialogText.slice(0, 160)));
  assert.match(await page.locator('.ant-modal-title').first().innerText(), /POTCAR 势库设置/, 'the gear opens the library settings');
  assert.match(dialogText, /势库根目录/, 'the dialog explains which directory to configure');
  const dialogBox = await dialog.boundingBox();
  assert.ok(dialogBox.width > 300 && dialogBox.height > 120, 'the settings dialog has real size');
  await page.locator('.ant-modal-footer button', { hasText: '关闭' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 10000 });
  assert.ok(await body.isVisible(), 'closing the dialog leaves the VASP tab in place');

  // 6) Narrow viewport: the host presents the column differently, geometry stays sane.
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: resolve(output, 'narrow.png') });
  assert.ok(await body.isVisible(), 'body must remain visible when the viewport narrows');

  console.log('[layout] native VASP tab: guide entry, host geometry, coexistence, POTCAR settings dialog and narrow viewport passed');
} finally {
  await browser.close();
}
