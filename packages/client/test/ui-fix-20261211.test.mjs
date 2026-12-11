/**
 * 2026-12-11 用户真机报障两条 UI 修复判据（UILOW- 系列）
 *
 * 1. 落地页矮视口下「扫码胶囊」与「信任行」重叠：
 *    .landing 是 fixed+flex 居中，.trust 是 absolute 钉容器底 ——
 *    视口 CSS 高 <~500px（手机横屏/分屏/高 DPI 小窗）时两者必然相交。
 *    修法：矮视口媒体查询里 .trust 回文档流（同一 flex 流内结构上不可能相交）。
 *
 * 2. /pet 养成档案面板在宽屏下透出底下编辑器正文：
 *    dom 型外壳 .ns-game.ns-dom 刻意透明（桌宠挂件需要浮在编辑器上），
 *    但 /pet 的档案面板（ns-pet-stage-panel）是全屏交互页，内容限宽 420 居中，
 *    宽屏下左侧 editor 目录树全部透出。修法：只给 -panel 修饰类加实底。
 *    🔴 挂件用途的透明底必须保持 —— 判据同时钉住它不许回归。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(resolve(HERE, '..', 'src', 'ui', 'styles.css'), 'utf8');

test('UILOW-01: 矮视口下信任行回文档流（不再钉底，与扫码胶囊结构上不可能相交）', () => {
  // 媒体查询必须存在且内部写的是 position: static
  const mq = CSS.match(/@media\s*\(max-height:\s*600px\)\s*\{[\s\S]*?\n\}/);
  assert.ok(mq, '缺少 max-height:600px 媒体查询');
  assert.match(mq[0], /#landing \.trust\s*\{[^}]*position:\s*static/);
  // 兜底间距必须在：static 后不能紧贴上一行
  assert.match(mq[0], /margin:\s*26px 0 0/);
});

test('UILOW-02: 正常视口的钉底设计保持不变（1:1 复刻老项目的视觉不许丢）', () => {
  const base = CSS.match(/\.trust\s*\{[^}]*\}/);
  assert.ok(base, '基础 .trust 规则缺失');
  assert.match(base[0], /position:\s*absolute/);
  assert.match(base[0], /bottom:\s*calc\(44px \+ env\(safe-area-inset-bottom\)\)/);
});

test('UILOW-03: /pet 档案面板实底（宽屏不再透出编辑器正文）', () => {
  const panel = CSS.match(/\.ns-pet-stage-panel\s*\{[^}]*\}/);
  assert.ok(panel, '.ns-pet-stage-panel 规则缺失');
  assert.match(panel[0], /background:\s*var\(--bg\)/);
});

test('UILOW-04: 桌宠挂件的透明底保持（不透明会"只剩一条黑边"，历史实测）', () => {
  const dom = CSS.match(/\.ns-game\.ns-dom\s*\{[^}]*\}/);
  assert.ok(dom, '.ns-game.ns-dom 规则缺失');
  assert.match(dom[0], /background:\s*transparent/);
  // 基类 stage 也必须保持透明（panel 的实底来自修饰类，不是基类）
  const stage = CSS.match(/\.ns-pet-stage,\s*\.ns-mirror-stage\s*\{[^}]*\}/);
  assert.ok(stage, '.ns-pet-stage 基类规则缺失');
  assert.match(stage[0], /background:\s*transparent/);
});
