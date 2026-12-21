// tools/e2e-watch.mjs — regression test for the undo/redo + auto-watcher
// interplay with REAL timings:
//   1. a config change auto-snapshots (watcher works)
//   2. undo restores and does NOT trigger its own auto snapshot (suppression)
//   3. redo then succeeds (would have been blocked before the fix)
// Run:  node tools/e2e-watch.mjs
process.env.DSH_ROOT = process.env.DSH_ROOT ?? process.env.USERPROFILE ?? process.env.HOME ?? '';
// 测试固定英文输出（V0.3.9 R7）：host 端随 DSH_UNDO_LANG 本地化，断言基于英文文案。
process.env.DSH_UNDO_LANG = 'en';
import { mkdtemp, writeFile, readFile, mkdir, readdir, rm as rmRaw } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Windows 上 fs.rm 偶发 ENOTEMPTY（杀软/索引器短暂占用目录句柄），统一重试几次
const rm = async (dir, opts) => {
  let last;
  for (let i = 0; i < 4; i++) {
    try { await rmRaw(dir, opts); return; } catch (e) { last = e; await new Promise((r) => setTimeout(r, 150)); }
  }
  throw last;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = await mkdtemp(join(tmpdir(), 'dsh-undo-e2e-'));
const home = join(root, 'home');
const profile = join(root, 'profile');
const snapDir = join(root, 'snapshots');
const pluginDir = join(root, 'plugin-x'); // 模拟插件代码目录（v0.2）
await mkdir(home, { recursive: true });
await mkdir(profile, { recursive: true });
await mkdir(join(pluginDir, 'lib'), { recursive: true });
await writeFile(join(home, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(pluginDir, 'lib', 'index.js'), 'export const a = 1;\n');

// ★ 2026-08-18 隔离修复（与 smoke-test.mjs 相同）：lib/index.js 在模块加载时
//   按 env 求值 SETTINGS_FILE / LEGACY_ROOT，默认落到 $DSH_HOME/undo*（真实
//   home）。必须在 import 之前把这两个 env 指向测试目录，防止测试写脏真实 home。
process.env.DSH_UNDO_SETTINGS = join(root, 'undo', 'settings.json');
process.env.DSH_UNDO_ROOT = join(root, 'undo-snapshots');
const { apply } = await import('../lib/index.js');

const tools = new Map();
const ctx = {
  tools: { register: (t) => { tools.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } },
  get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); },
  logger: { info: () => { }, warn: (...a) => console.warn('[warn]', ...a) },
};
apply(ctx, { manualDir: join(snapDir, 'manual'), autoDir: join(snapDir, 'auto'), homeDir: home, profileDir: profile, watch: true, watchDebounceMs: 300, keepAuto: 10, pluginDirs: [pluginDir] });
await sleep(600); // baseline lands

let pass = 0, fail = 0;
const check = (cond, label) => { if (cond) { pass++; console.log('  ok  -', label); } else { fail++; console.error('  FAIL -', label); } };
const run = async (name, args) => (await tools.get(name).execute(args, {}));
const curSettings = async () => readFile(join(home, 'settings.yaml'), 'utf8');
const autoCount = async () => {
  const out = await run('undo_list', {});
  return (out.match(/(config|settings|plugin|patch)-change/g) || []).length;
};

console.log('== 1. config change auto-snapshots ==');
await writeFile(join(home, 'settings.yaml'), 'model: y\n');
await sleep(1200);
const before = await autoCount();
check(before >= 1, `auto snapshot appeared (${before})`);

console.log('== 2. undo restores and suppresses its own auto snapshot ==');
const out = await run('undo_restore', { mode: 'undo' });
console.log('   ', out.split('\n')[0]);
check((await curSettings()) === 'model: x\n', 'settings.yaml restored to x');
await sleep(1200); // if suppression failed, an auto snapshot would appear here
const after = await autoCount();
check(after === before, `no auto snapshot from the undo itself (${before} -> ${after})`);

console.log('== 3. redo succeeds (was blocked before the fix) ==');
const redo = await run('undo_restore', { mode: 'redo' });
console.log('   ', redo.split('\n')[0]);
check(!redo.includes('blocked') && !redo.includes('failed'), 'redo not blocked');
check((await curSettings()) === 'model: y\n', 'settings.yaml re-applied to y');

console.log('== 4. real new change still blocks redo (correct semantics) ==');
await writeFile(join(home, 'settings.yaml'), 'model: z\n');
await sleep(1200); // auto snapshot of the new change
await run('undo_restore', { mode: 'undo' }); // undo it
await writeFile(join(home, 'settings.yaml'), 'model: w\n');
await sleep(1200); // ANOTHER real change after the undo
const blocked = await run('undo_restore', { mode: 'redo' });
check(blocked.includes('blocked'), 'redo blocked when a real new change exists');

console.log('== 5. plugin code change auto-snapshots; undo restores without echo snapshot (v0.2) ==');
await writeFile(join(pluginDir, 'lib', 'index.js'), 'export const a = 2;\n');
await sleep(1500); // plugin watcher + debounce
let out5 = await run('undo_list', {});
const cBefore = (out5.match(/plugin-code-change/g) || []).length;
check(cBefore >= 1, `plugin code change auto-snapshotted as plugin-code-change (${cBefore})`);
check(out5.includes('plugin file(s)'), 'list shows plugin file count');
out5 = await run('undo_restore', { mode: 'undo' });
console.log('   ', out5.split('\n')[0]);
check((await readFile(join(pluginDir, 'lib', 'index.js'), 'utf8')).includes('a = 1'), 'plugin code file restored by undo');
await sleep(1500); // if the restore echo was not suppressed, an extra auto snapshot appears
out5 = await run('undo_list', {});
const cAfter = (out5.match(/plugin-code-change/g) || []).length;
check(cAfter === cBefore, `no auto snapshot from the plugin restore itself (${cBefore} -> ${cAfter})`);

// ── #33：profile 根下被 cordis.patch.yml 引用的代码文件触发自动快照 ──────────
// 场景覆盖：引用落地（首次创建）、再次修改、undo 恢复、恢复写入不触发快照（echo）。
console.log('== 6. profile-root code file referenced by cordis.patch.yml auto-snapshots (#33) ==');
const profileCodeCount = async () => {
  const out = await run('undo_list', {});
  return (out.match(/profile-code-change/g) || []).length;
};
// 引用 + 文件落地（patch.yml 本身是 watched 配置，同一 flush 里 profile 优先级更高）
await writeFile(join(profile, 'cordis.patch.yml'), "# patch\n- insert:\n    - id: profile-local\n      name: './router-global.mjs'\n");
await writeFile(join(profile, 'router-global.mjs'), 'export const routes = 1;\n');
await sleep(1500);
const pcBefore = await profileCodeCount();
check(pcBefore >= 1, `profile code change auto-snapshotted as profile-code-change (${pcBefore})`);
// 再次修改：新内容入快照
await writeFile(join(profile, 'router-global.mjs'), 'export const routes = 2;\n');
await sleep(1500);
const pcMid = await profileCodeCount();
check(pcMid > pcBefore, `second modification snapshotted (${pcBefore} -> ${pcMid})`);
// undo：恢复到上一版内容
const out6 = await run('undo_restore', { mode: 'undo' });
console.log('   ', out6.split('\n')[0]);
check((await readFile(join(profile, 'router-global.mjs'), 'utf8')).includes('routes = 1'), 'profile code file restored by undo');
// 恢复写入（patch.yml 与 router-global.mjs）不触发新快照
await sleep(1500);
const pcAfter = await profileCodeCount();
check(pcAfter === pcMid, `no auto snapshot from the restore itself (${pcMid} -> ${pcAfter})`);


// ── issue #62 / W141：慢快照期间的第二次修改不叠拍 ───────────────────────────
console.log('== 7. W141: slow snapshots are serialized (issue #62) ==');
{
  const { createHash } = await import('node:crypto');
  const rootW141 = await mkdtemp(join(tmpdir(), 'dsh-undo-e2e-w141-'));
  const homeW141 = join(rootW141, 'home'), profileW141 = join(homeW141, 'profiles', 'web');
  const manualW141 = join(rootW141, 'snaps', 'manual'), autoW141 = join(rootW141, 'snaps', 'auto');
  const patchW141 = join(profileW141, 'cordis.patch.yml'), plugW141 = join(rootW141, 'plugins', 'dsh-e2e-w141-bigplug');
  await mkdir(profileW141, { recursive: true }); await mkdir(join(plugW141, 'lib'), { recursive: true });
  await writeFile(join(homeW141, 'settings.yaml'), 'model: w141\n');
  await writeFile(patchW141, '# patch v0\n[]\n');
  await writeFile(join(profileW141, 'package.json'), '{"name":"web","dsh":{"profile":{"bundles":[]}}}\n');
  await writeFile(join(plugW141, 'package.json'), '{"name":"dsh-e2e-w141-bigplug","version":"0.0.1"}\n');
  const padW141 = 'x'.repeat(360);
  for (let d = 0; d < 40; d++) {
    const dd = join(plugW141, 'lib', 'd' + String(d).padStart(2, '0'));
    await mkdir(dd, { recursive: true });
    for (let i = 0; i < 50; i++) await writeFile(join(dd, `f${i}.js`), `export const n = ${d * 1000 + i}; // ${padW141}\n`);
  }
  const ctxW141 = { tools: { register: () => () => { } }, systemPrompt: { section: () => () => { } }, get: () => undefined, effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: (...a) => console.warn('[warn]', ...a) } };
  apply(ctxW141, { manualDir: manualW141, autoDir: autoW141, homeDir: homeW141, profileDir: profileW141, profileName: 'web', pluginDirs: [plugW141], consent: true, createDesktopShortcut: false, keepAuto: 20, keepPre: 10, autoCleanup: true, watchDebounceMs: 200, autoEnabled: true, bootHealthEnabled: false, scheduledSnapshotEnabled: false, upgradeGuardEnabled: false, autoSafeModeAfterFails: 0 });
  const baselineOkW141 = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      try { for (const n of await readdir(autoW141)) { try { await readFile(join(autoW141, n, 'manifest.json'), 'utf8'); return true; } catch { /* manifest not yet */ } } } catch { /* autoDir not yet */ }
      await sleep(50);
    }
    return false;
  })();
  await sleep(1500);
  const baseNamesW141 = new Set(await readdir(autoW141));
  const pollT0W141 = Date.now();
  const seenW141 = new Map();
  let pollingW141 = true;
  const pollW141 = (async () => {
    while (pollingW141) {
      let names = [];
      try { names = await readdir(autoW141); } catch { /* ignore */ }
      for (const name of names) {
        if (baseNamesW141.has(name)) continue;
        if (!seenW141.has(name)) seenW141.set(name, { firstSeen: Date.now() - pollT0W141, manifestSeen: null });
        const rec = seenW141.get(name);
        if (rec.manifestSeen === null) { try { await readFile(join(autoW141, name, 'manifest.json'), 'utf8'); rec.manifestSeen = Date.now() - pollT0W141; } catch { /* not yet */ } }
      }
      await sleep(12);
    }
  })();
  await writeFile(patchW141, '# patch v1\n[]\n');
  let firstDirW141 = false;
  for (let k = 0; k < 500 && !firstDirW141; k++) { await sleep(10); firstDirW141 = seenW141.size >= 1; }
  const firstRecW141 = [...seenW141.values()].sort((a, b) => a.firstSeen - b.firstSeen)[0];
  let wroteSecondW141 = false;
  if (firstDirW141 && firstRecW141 && firstRecW141.manifestSeen === null) { await writeFile(patchW141, '# patch v2\n[]\n'); wroteSecondW141 = true; }
  const twoW141 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 25000) { if ([...seenW141.values()].filter((v) => v.manifestSeen !== null).length >= 2) return true; await sleep(25); } return false; })();
  await sleep(500);
  pollingW141 = false;
  await pollW141;
  const recsW141 = [...seenW141.values()].sort((a, b) => a.firstSeen - b.firstSeen);
  check(baselineOkW141 && firstDirW141 && wroteSecondW141, 'W141: second patch written while the first slow snapshot was still running');
  check(twoW141 && recsW141.length >= 2 && recsW141[1].manifestSeen !== null && recsW141[1].firstSeen >= recsW141[0].manifestSeen,
    `W141: the next slow snapshot starts only after the first manifest is written (dir1 +${recsW141[0]?.firstSeen}ms manifest1 +${recsW141[0]?.manifestSeen}ms, dir2 +${recsW141[1]?.firstSeen}ms manifest2 +${recsW141[1]?.manifestSeen}ms)`);
  const hashV2W141 = createHash('sha1').update(Buffer.from('# patch v2\n[]\n')).digest('hex');
  let capturedW141 = false;
  const tCapW141 = Date.now();
  while (Date.now() - tCapW141 < 4000 && !capturedW141) {
    for (const n of await readdir(autoW141).catch(() => [])) {
      try { const m = JSON.parse(await readFile(join(autoW141, n, 'manifest.json'), 'utf8')); if ((m.files ?? []).some((f) => f.hash === hashV2W141)) { capturedW141 = true; break; } } catch { /* not this one */ }
    }
    if (!capturedW141) await sleep(50);
  }
  check(capturedW141, 'W141: the serialized follow-up flush captures the latest patch content');
  await sleep(300);
  await rm(rootW141, { recursive: true, force: true });
}

await rm(root, { recursive: true, force: true });
console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail > 0 ? 1 : 0);
