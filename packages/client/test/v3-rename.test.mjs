/**
 * v3 命名统一判据（RENAME-* 系列）
 *
 * 钉的是"用户/产品侧看得见的最终结果"，不是实现步骤：
 *   1. 一个域名：notesync.xuyinji.com.cn；官网 /、App 首屏 /write
 *   2. 一个名字：NoteSync
 *   3. 一个包名：cn.com.xuyinji.notesync
 *   4. /write 与 sw 预缓存不能把官网和 App 混在一起
 *
 * 🔴 每条都必须能在"改一半"时转红：例如只改 manifest 的 start_url、
 *   不改 sw 的 SHELL，RENAME-SW 必须红。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const CLIENT = resolve(REPO, 'packages', 'client');
const read = (rel) => readFileSync(resolve(REPO, rel), 'utf8');
const readClient = (rel) => readFileSync(resolve(CLIENT, rel), 'utf8');
// 官网是独立仓库，CI 里不存在；本地存在时必须验，CI 上跳过而不是假红。
const SITE = resolve('D:/Users/zchen/Documents/WorkBuddyProject/NoteSync/_gh_website');
const hasSite = existsSync(resolve(SITE, 'index.html'));
const readSite = (rel) => readFileSync(resolve(SITE, rel), 'utf8');
// android/.../assets/capacitor.config.json 是 `npx cap sync` 产物，不进 git；
// CI 里没有它。存在时验，不存在时跳过（源 capacitor.config.json 恒验）。
const ANDROID_CAP = 'android/app/src/main/assets/capacitor.config.json';
const hasAndroidCap = existsSync(resolve(REPO, ANDROID_CAP));
const STRIP = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const NEW_HOST = 'https://notesync.xuyinji.com.cn';
const NEW_PKG = 'cn.com.xuyinji.notesync';

/* ---------------- 域名 ---------------- */

test('RENAME-DOMAIN-01: Capacitor 源与产物都指向新域的 /write', (t) => {
  const targets = ['capacitor.config.json'];
  if (hasAndroidCap) targets.push(ANDROID_CAP);
  else t.diagnostic && t.diagnostic('cap sync 产物不在本环境，跳过产物断言');
  for (const p of targets) {
    const j = JSON.parse(read(p));
    assert.equal(j.server.url, NEW_HOST + '/write', p + ' server.url');
    assert.equal(j.appName, 'NoteSync', p + ' appName');
  }
});

test('RENAME-DOMAIN-02: Android App Links 的 host 换成新域', () => {
  const m = read('android/app/src/main/AndroidManifest.xml');
  assert.match(m, /android:scheme="https"\s+android:host="notesync\.xuyinji\.com\.cn"/);
  assert.doesNotMatch(m, /android:host="bj\.xuyinji\.com\.cn"/);
});

test('RENAME-DOMAIN-03: 原生壳的域白名单/兜底加载都是新域', () => {
  const j = STRIP(read('android/app/src/main/java/cn/xuyinji/bj/MainActivity.java'));
  assert.match(j, /"notesync\.xuyinji\.com\.cn"\.equals\(host\)/);
  assert.match(j, /loadUrl\([^\n]*https:\/\/notesync\.xuyinji\.com\.cn/);
  assert.doesNotMatch(j, /"bj\.xuyinji\.com\.cn"\.equals\(/);
});

test('RENAME-DOMAIN-04: CSP 的 frame-ancestors 只留新域', () => {
  const csp = read('packages/server/src/server.js');
  assert.match(csp, /frame-ancestors 'self' https:\/\/notesync\.xuyinji\.com\.cn/);
  assert.doesNotMatch(csp, /frame-ancestors[^\n]*https:\/\/ns\.xuyinji\.com\.cn/);
});

/* ---------------- 名字 ---------------- */

test('RENAME-NAME-01: 用户可见的四处产品名全是 NoteSync', () => {
  assert.equal(readClient('src/ui/copy.ts').match(/menuAbout:\s*'([^']+)'/)[1], '关于 NoteSync');
  assert.equal(readClient('src/ui/copy.ts').match(/aboutTitle:\s*'([^']+)'/)[1], '关于 NoteSync');
  const mf = JSON.parse(readClient('static/manifest.json'));
  assert.equal(mf.name, 'NoteSync');
  assert.equal(mf.short_name, 'NoteSync');
  assert.match(readClient('src/ui/copy.ts'), /brandName:\s*'NoteSync'/);
});

test('RENAME-NAME-02: 构建出的 apple 主屏名与页面 title 一致', () => {
  const b = read('tools/build.mjs');
  assert.match(b, /apple-mobile-web-app-title" content="NoteSync"/);
  assert.match(b, /<title>NoteSync<\/title>/);
});

test('RENAME-NAME-03: 原生 strings.xml 四个名字字段一致', () => {
  const s = read('android/app/src/main/res/values/strings.xml');
  for (const k of ['app_name', 'title_activity_main']) {
    assert.match(s, new RegExp(`<string name="${k}">NoteSync</string>`), k);
  }
  const n = read('android/app/src/main/java/cn/xuyinji/bj/rem/RemPlugin.kt');
  assert.match(n, /NOTIF_CHANNEL_NAME = "NoteSync 提醒"/);
});

/* ---------------- 包名 ---------------- */

test('RENAME-PKG-01: applicationId / strings / assetlinks 三者一致', () => {
  assert.match(read('android/app/build.gradle'), /applicationId "cn\.com\.xuyinji\.notesync"/);
  const s = read('android/app/src/main/res/values/strings.xml');
  assert.match(s, /<string name="package_name">cn\.com\.xuyinji\.notesync<\/string>/);
  assert.match(s, /<string name="custom_url_scheme">cn\.com\.xuyinji\.notesync<\/string>/);
  const a = JSON.parse(readClient('static/.well-known/assetlinks.json'));
  assert.equal(a[0].target.package_name, NEW_PKG);
});

test('RENAME-PKG-02: port-android 的映射表已翻新（否则下次 port 打回旧包名）', () => {
  const p = STRIP(read('tools/port-android.mjs'));
  assert.match(p, /const PKG_NEW = 'cn\.com\.xuyinji\.notesync'/);
  assert.doesNotMatch(p, /const PKG_NEW = 'cn\.xuyinji\.bj'/);
  assert.doesNotMatch(p, /\.split\('note\.xuyinji\.com\.cn'\)\.join\('bj\.xuyinji\.com\.cn'\)/);
});

/* ---------------- /write 首屏 ---------------- */

test('RENAME-HOME-01: noteNameFromPath 对 /write 返回空串（走首屏而非笔记名）', () => {
  const m = STRIP(readClient('src/main.ts'));
  assert.match(m, /const HOME_PATH = 'write'/);
  // 归一化后命中 HOME_PATH 必须 return ''，且这句话要在 return decodeURIComponent 之前
  const hit = m.indexOf("if (first.toLowerCase() === HOME_PATH) return ''");
  const ret = m.indexOf('return decodeURIComponent(first).toLowerCase()');
  assert.ok(hit > 0 && ret > 0 && hit < ret, 'HOME_PATH 守卫必须在笔记名解析之前');
});

test('RENAME-HOME-02: 所有"回首页"的 history 写入都走 HOME_PATH，不再写死根', () => {
  for (const p of ['packages/client/src/main.ts', 'packages/client/src/egg/layer.ts']) {
    const s = STRIP(read(p));
    assert.doesNotMatch(s, /(?:push|replace)State\(\{\s*\},\s*'',\s*'\/'\)/);
  }
  const sw = STRIP(readClient('static/sw.js'));
  assert.match(sw, /openWindow\('\/write'\)/);
  assert.doesNotMatch(sw, /clients\.openWindow\('\/'\)/);
});

test('RENAME-HOME-03: PWA start_url 是 /write（桌面图标不能打开官网）', () => {
  const mf = JSON.parse(readClient('static/manifest.json'));
  assert.equal(mf.start_url, '/write');
});

test('RENAME-HOME-04: sw 预缓存不含官网 HTML，只缓存 App 首屏', () => {
  // 判"不存在"必须先去注释：注释里解释"以前缓存 './'"是资产，不能让它顶成恒红。
  const sw = STRIP(readClient('static/sw.js'));
  const shell = sw.slice(sw.indexOf('const SHELL = ['), sw.indexOf('];', sw.indexOf('const SHELL = [')));
  assert.match(shell, /\.\/write/);
  assert.doesNotMatch(shell, /'\.\/'/);
  assert.doesNotMatch(shell, /'\.\/index\.html'/);
});

test('RENAME-HOME-05: 保留字双端都含 write', () => {
  const g = STRIP(read('packages/server/src/guards.js'));
  const r = STRIP(readClient('src/egg/registry.ts'));
  assert.match(g, /RESERVED_IDS = new Set\(\[[^\]]*'write'/);
  assert.match(r, /RESERVED_ROUTES[\s\S]{0,300}'write'/);
});

test('RENAME-HOME-06: 通知冷启拼 URL 取 origin，不取带路径的 server.url', () => {
  const j = STRIP(read('android/app/src/main/java/cn/xuyinji/bj/MainActivity.java'));
  assert.doesNotMatch(j, /base \+ "\/" \+ nid/);
  assert.match(j, /getAuthority\(\)[\s\S]{0,120}nid/);
});

/* ---------------- 官网 ---------------- */

test('RENAME-SITE-01: 官网真源与产物都不再指向旧域', (t) => {
  // 官网是另一个仓库，不在 CI checkout 里。本地存在时必须验；CI 里跳过，
  // 跳过条件由"该仓库是否 checkout"这个结构事实决定，不是采样时刻的状态。
  if (!hasSite) {
    t.diagnostic && t.diagnostic('官网仓库不在本环境，跳过；官网发布另有人工 md5 核验');
    return;
  }
  for (const p of ['tools/_mk_v11.py', 'index.html']) {
    const s = readSite(p);
    assert.doesNotMatch(s, /https:\/\/bj\.xuyinji\.com\.cn/);
    assert.match(s, /\/write/);
  }
});

test('RENAME-SITE-02: 官网不再往 App 的桌宠键写值（同源污染）', (t) => {
  if (!hasSite) {
    t.diagnostic && t.diagnostic('官网仓库不在本环境，跳过');
    return;
  }
  for (const p of ['tools/_mk_v11.py', 'index.html']) {
    assert.doesNotMatch(readSite(p), /setItem\('notesync_bj_pet'/);
  }
});
