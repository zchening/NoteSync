/**
 * 折叠组内插图判据（IMG-FOLD 系列）—— 用户实测报障（2026-12-12）
 *
 * 用户操作路径：建折叠组 → 展开 → 把光标点进组内 → 上传图片 → 图片落在组外。
 *
 * 根因（headless 探针 2026-12-12 实测）：`insertImageAtCaret` 用
 * `$insertNodes([node])`，Lexical 对块级 DecoratorNode 的插入位置是
 * "选区所在块的兄弟层级"（root 直属），**完全不看光标是否在 FoldNode 内**。
 * 真源层 `fold.children:[img]` 本来就支持，缺的只是插入这个入口。
 *
 * 判据纪律：import 生产 insertImageAtCaret（与 handleImageUpload 同一入口，
 * file input / 粘贴 / 拖拽三条用户路径都收敛到它），不造替身钩子。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEditor,
  $getRoot,
  $createParagraphNode,
  $createTextNode,
  $createRangeSelection,
  $setSelection,
  $createPoint,
} from 'lexical';

import { insertImageAtCaret } from '../src/image/upload.ts';
import { ALL_NODES } from '../src/node-registry.ts';
import { $isFoldNode, $createFoldNode } from '../src/nodes.ts';

globalThis.window = globalThis;

function buildFoldEditor() {
  const editor = createEditor({ nodes: ALL_NODES, namespace: 'img-fold-test' });
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const fold = $createFoldNode(JSON.stringify([{ t: '我的折叠' }]), true);
      const head = $createParagraphNode();
      head.append($createTextNode('我的折叠'));
      const body = $createParagraphNode();
      body.append($createTextNode(''));
      fold.append(head, body);
      root.append(fold, $createParagraphNode());
    },
    { discrete: true },
  );
  return editor;
}

/** 把光标落到 fold 内第 idx 个子段落（0=标题，1=正文）或组外段落（'out'）。 */
function caretIn(editor, where) {
  editor.update(
    () => {
      const fold = $getRoot().getFirstChild();
      const target =
        where === 'out'
          ? $getRoot().getChildAtIndex(1)
          : fold.getChildAtIndex(where === 'head' ? 0 : 1);
      const p = $createPoint(target.getKey(), 0, 'element');
      const sel = $createRangeSelection();
      sel.anchor = p;
      sel.focus = p;
      $setSelection(sel);
    },
    { discrete: true },
  );
}

function readShape(editor) {
  let out = null;
  editor.getEditorState().read(() => {
    const fold = $getRoot()
      .getChildren()
      .find((n) => $isFoldNode(n));
    out = fold
      ? {
          foldTypes: fold.getChildren().map((c) => c.getType()),
          rootTypes: $getRoot().getChildren().map((c) => c.getType()),
        }
      : null;
  });
  return out;
}

test('IMG-FOLD-01 🔴 光标在折叠组正文段内插图：图片必须进组（当前实现必红：$insertNodes 恒插 root）', () => {
  const editor = buildFoldEditor();
  caretIn(editor, 'body');
  insertImageAtCaret(editor, '/api/img/' + 'a'.repeat(32) + '.jpg');

  const s = readShape(editor);
  assert.ok(s, 'fold 应存在');
  assert.ok(
    s.foldTypes.includes('image-block'),
    '图片必须挂进 FoldNode children，实际 foldTypes=' + JSON.stringify(s.foldTypes),
  );
  assert.equal(
    s.rootTypes.filter((t) => t === 'image-block').length,
    0,
    '图片不许作为游离块留在 root，实际 rootTypes=' + JSON.stringify(s.rootTypes),
  );
});

test('IMG-FOLD-02 🔴 反向闸：光标在组外插图，图片留在 root、不许被塞进组', () => {
  const editor = buildFoldEditor();
  caretIn(editor, 'out');
  insertImageAtCaret(editor, '/api/img/' + 'b'.repeat(32) + '.jpg');

  const s = readShape(editor);
  assert.ok(s, 'fold 应存在');
  assert.ok(
    s.rootTypes.includes('image-block'),
    '组外插图应留在 root（现状行为不许被改坏），rootTypes=' + JSON.stringify(s.rootTypes),
  );
  assert.ok(
    !s.foldTypes.includes('image-block'),
    '组外插图绝不能进组（会吞进用户没指定的组），foldTypes=' + JSON.stringify(s.foldTypes),
  );
});

test('IMG-FOLD-03 🔴 光标在折叠组标题行插图：图片同样进组（标题段也是组内）', () => {
  const editor = buildFoldEditor();
  caretIn(editor, 'head');
  insertImageAtCaret(editor, '/api/img/' + 'c'.repeat(32) + '.jpg');

  const s = readShape(editor);
  assert.ok(s, 'fold 应存在');
  assert.ok(
    s.foldTypes.includes('image-block'),
    '标题行插图应进组（插在标题段之后），实际 foldTypes=' + JSON.stringify(s.foldTypes),
  );
  assert.equal(
    s.rootTypes.filter((t) => t === 'image-block').length,
    0,
    '图片不许留在 root，实际 rootTypes=' + JSON.stringify(s.rootTypes),
  );
});
