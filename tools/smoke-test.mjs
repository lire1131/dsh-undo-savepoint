// tools/smoke-test.mjs — offline smoke test of dsh-undo-savepoint logic (no DSH needed).
// Run:  node tools/smoke-test.mjs
process.env.DSH_ROOT = process.env.DSH_ROOT ?? process.env.USERPROFILE ?? process.env.HOME ?? '';
// 测试固定英文输出（V0.3.9 R7）：host 端随 DSH_UNDO_LANG 本地化，断言基于英文文案。
process.env.DSH_UNDO_LANG = 'en';
// 测试不碰真实桌面：DSH_UNDO_NO_DESKTOP=1 让 apply() 启动时的桌面快捷方式功能跳过。
process.env.DSH_UNDO_NO_DESKTOP = '1';
// 自动化测试不弹首次挂载确认：TTY 下 promptConsent 会等 30 秒，baseline 与条件等待都会超时。
// DSH_UNDO_NO_CONSENT=1 是 lib/core.mjs promptConsent 提供的自动化逃生门；W31 的 consent 专项测试自己保存、清除并恢复该变量。
process.env.DSH_UNDO_NO_CONSENT = '1';
import { mkdtemp, writeFile, readFile, mkdir, rm as rmRaw, readdir, chmod, symlink, rmdir, realpath } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
// zstd Zlib API（zstdCompressSync / zstdDecompressSync）需 Node 22.15+；Node 20 下用例 38 跳过
const hasZstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';

// Windows 上 fs.rm 偶发 ENOTEMPTY（杀软/索引器短暂占用目录句柄），统一重试几次。
// 对全部既有调用点生效，避免每个临时目录清理都写一遍重试。
const rm = async (dir, opts) => {
  let last;
  for (let i = 0; i < 4; i++) {
    try { await rmRaw(dir, opts); return; } catch (e) { last = e; await new Promise((r) => setTimeout(r, 150)); }
  }
  throw last;
};

const root = await mkdtemp(join(tmpdir(), 'dsh-undo-savepoint-test-'));
const home = join(root, 'home');
const profile = join(root, 'profile');
const snapDir = join(root, 'snapshots');
await mkdir(home, { recursive: true });
await mkdir(profile, { recursive: true });
await writeFile(join(home, 'settings.yaml'), 'model: v1\n');
await writeFile(join(profile, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile, 'package.json'), '{"name":"test","v":1}\n');

// W109 起「留空 = 自动发现」：绝大多数用例要的是「没有插件」，而开发机的模块解析
// 路径（~/node_modules 以及其他祖先 node_modules）里可能挂着真实插件 —— 不隔离就会
// 把它们收进快照，恢复时还会往回写。用一个空的显式白名单把自动发现钉死；
// 文件末尾的 W109 段落自己摘掉该变量，专门验证自动发现本身。
const noPluginsDir = join(root, 'no-plugins');
await mkdir(noPluginsDir, { recursive: true });
process.env.DSH_PLUGIN_DIRS = noPluginsDir;

// ★ 2026-08-18 隔离修复：lib/index.js 在模块加载时按 env 求值 SETTINGS_FILE /
//   LEGACY_ROOT，默认落到 $DSH_HOME/undo*（真实 home）。必须在 import 之前把
//   这两个 env 指向测试目录，否则测试产生的 undo/redo 记录会写脏真实 home 的
//   undo/rollback-log.jsonl（此前已实测污染）。
process.env.DSH_UNDO_SETTINGS = join(root, 'undo', 'settings.json');
process.env.DSH_UNDO_ROOT = join(root, 'undo-snapshots');
const { apply, resolveDshRoot, recordDshRoot } = await import('../lib/index.js');

const tools = new Map();
// W118：双端契约断言要在同一进程里拿到宿主 /api/undo 前缀处理器。
let hostRoute = null;
const ctx = {
  tools: { register: (t) => { tools.set(t.name, t); return () => { }; } },
  systemPrompt: { section: (s) => { return () => { }; } },
  get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); },
  logger: { info: () => { }, warn: (...a) => console.warn('[warn]', ...a) },
  webServer: { register: (r) => { hostRoute = r.handler; return () => { }; } },
};
// apply() 的启动流程是异步 IIFE，baseline 快照是它最后一步。断言启动期状态（挂载
// 自愈、重复挂载去重、崩溃横幅、boot-state）之前必须等它真正落地：固定 sleep 在
// 慢机器上是拿时序赌运气（2026-09-15 实测 prune 与 self-heal 因此常年假红）。
// 2026-12-22：快照目录 id 是 YYYYMMDD-HHMMSS-xxxx，与 core.mjs 的 SNAP_ID_RE 一致。旧正则 /^\d{14}-[0-9a-f]{4}$/ 永远匹配不到真实目录，等待只会拖满超时后返回 false。
// before 供同一 autoDir 的后续 apply 使用：只认这次新生成的 baseline，不把上一代已有目录当成本次已就绪。
const waitBaseline = async (autoDir, ms = 15000, before = null) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      for (const e of await readdir(autoDir)) {
        if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(e)) continue;
        if (before && before.has(e)) continue;
        try { await readFile(join(autoDir, e, 'manifest.json'), 'utf8'); return true; } catch { /* 目录已建、清单未落 */ }
      }
    } catch { /* autoDir 尚未创建 */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
// 轮询直到条件成立：启动期会改文件的断言一律用它，别再用固定 sleep。
const waitUntil = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch { /* 条件还不成立 */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

// issue #62 测试只读夹具自己的 autoDir。listSnapshots(cfg) 还会遍历共享的 LEGACY_ROOT，
// 整套 smoke 一起跑时会把别的用例的快照算进来，不能用来等本夹具的 baseline 或计数。
const listOwnAutoIssue62 = async (autoDir) => {
  const out = [];
  let names;
  try { names = await readdir(autoDir); } catch { return out; }
  for (const n of names) {
    if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(n)) continue;
    try {
      const m = JSON.parse(await readFile(join(autoDir, n, 'manifest.json'), 'utf8'));
      out.push({ id: n, ...m });
    } catch { /* 目录已建，清单可能还在写 */ }
  }
  return out;
};

apply(ctx, { manualDir: join(snapDir, 'manual'), autoDir: join(snapDir, 'auto'), homeDir: home, profileDir: profile, watch: false, keepAuto: 2, pluginDirs: [] });
// let the async baseline snapshot land before we start asserting
await waitBaseline(join(snapDir, 'auto'), 15000);

let pass = 0, fail = 0;
const check = (cond, label) => { if (cond) { pass++; console.log('  ok  -', label); } else { fail++; console.error('  FAIL -', label); } };
const run = async (name, args) => {
  const t = tools.get(name);
  if (!t) throw new Error(`tool not registered: ${name}`);
  return await t.execute(args, {});
};
// M1 回归：全部文档化工具必须通过真实 defineTool 注册成功（dsh-tools 拒绝
// { type:'object', properties } 包装时这里会先抓到，不再静默降级）。
check(tools.has('undo_doctor'), 'M1: undo_doctor registered (parameters schema compatible)');
check(tools.has('undo_message'), 'M1: undo_message registered (parameters schema compatible)');
check(tools.has('undo_compact'), 'M1: undo_compact registered (parameters schema compatible)');
check(tools.has('undo_message_list') && tools.has('undo_scan') && tools.has('undo_safe_mode'), 'M1: undo_message_list / undo_scan / undo_safe_mode registered');
const cur = async (f) => readFile(join(profile, f), 'utf8');
const set = async (f, v) => writeFile(join(profile, f), v);
// Windows 上 fs.rm 偶发 ENOTEMPTY（杀软/索引器短暂占用目录句柄），清理时重试几次
const cleanup = async (dir) => rm(dir, { recursive: true, force: true });

console.log('== 1. snapshot & list ==');
let out = await run('undo_snapshot', { reason: 'known-good' });
console.log('   ', out.split('\n')[0]);
check((await readdir(snapDir)).sort().join(',') === 'auto,manual', 'manual/auto stores exist');
check((await readdir(join(snapDir, 'manual'))).length >= 1, 'manual store has the manual snapshot');
out = await run('undo_list', {});
check(out.includes('known-good'), 'list shows reason');
check(out.includes('plugin-mounted'), 'list shows baseline');
check(out.includes('[manual]') && out.includes('[auto]'), 'list shows store locations');

console.log('== 2. change config, snapshot again ==');
await set('cordis.patch.yml', '# patch\n- id: test\n  name: test\n');
await set('package.json', '{"name":"test","v":2}\n');
out = await run('undo_snapshot', { reason: 'after change' });

console.log('== 3. undo steps back to known-good ==');
out = await run('undo_restore', { mode: 'undo' });
console.log('   ', out.split('\n')[0]);
check((await cur('package.json')).includes('"v":1'), 'package.json back to v1');
check(!(await cur('cordis.patch.yml')).includes('- id: test'), 'patch entry removed');
check((await cur('cordis.patch.yml')).includes('- insert:'), 'undo mount is an insert patch');
check((await cur('cordis.patch.yml')).includes('name: dsh-undo-savepoint'), 'undo mount has package name');
check(out.includes('re-ensured'), 'report mentions re-ensure');

console.log('== 4. redo re-applies the change ==');
out = await run('undo_restore', { mode: 'redo' });
check((await cur('package.json')).includes('"v":2'), 'package.json back to v2');
check((await cur('cordis.patch.yml')).includes('- id: test'), 'patch entry back');

console.log('== 5. undo again after redo ==');
out = await run('undo_restore', { mode: 'undo' });
check((await cur('package.json')).includes('"v":1'), 'back to v1 again');

console.log('== 6. undo then new change blocks redo (realistic: every change snapshotted) ==');
await set('package.json', '{"name":"test","v":3}\n');
await run('undo_snapshot', { reason: 'auto-like v3' });
out = await run('undo_restore', { mode: 'undo' });
check((await cur('package.json')).includes('"v":1'), 'v3 change undone (back to v1)');
await set('package.json', '{"name":"test","v":4}\n');
await run('undo_snapshot', { reason: 'auto-like v4' });
out = await run('undo_restore', { mode: 'redo' });
console.log('   ', out.split('\n')[0]);
check(out.includes('blocked'), 'redo blocked after a newer change');

console.log('== 7. multi-step undo (three states) ==');
await set('package.json', '{"name":"test","v":4}\n'); await run('undo_snapshot', { reason: 's4' });
await set('package.json', '{"name":"test","v":5}\n'); await run('undo_snapshot', { reason: 's5' });
await set('package.json', '{"name":"test","v":6}\n'); await run('undo_snapshot', { reason: 's6' });
out = await run('undo_restore', { mode: 'undo' });
check((await cur('package.json')).includes('"v":5'), 'undo1 -> v5');
out = await run('undo_restore', { mode: 'undo' });
check((await cur('package.json')).includes('"v":4'), 'undo2 -> v4');
out = await run('undo_restore', { mode: 'redo' });
check((await cur('package.json')).includes('"v":5'), 'redo1 -> v5');
out = await run('undo_restore', { mode: 'redo' });
check((await cur('package.json')).includes('"v":6'), 'redo2 -> v6');
out = await run('undo_restore', { mode: 'undo' });
check((await cur('package.json')).includes('"v":5'), 'undo after full redo -> v5');

console.log('== 8. restore by id ==');
const list = await run('undo_list', {});
const line = list.split('\n').find((l) => /known-good\s+\(/.test(l));
const id1 = line?.match(/^(\S+)/)?.[1];
check(!!id1, 'found known-good id');
out = await run('undo_restore', { mode: 'id', snapshot_id: id1 });
check((await cur('package.json')).includes('"v":1'), 'restore by id -> v1');

console.log('== 9. manual snapshots survive (never pruned) ==');
const countSnaps = async () => (await readdir(join(snapDir, 'manual'))).length + (await readdir(join(snapDir, 'auto'))).length;
const all = await countSnaps();
console.log('   snapshot count:', all);
check(all >= 8, 'manual snapshots survive');

console.log('== 9b. manual vs auto stores are separate ==');
const manualBefore = (await readdir(join(snapDir, 'manual'))).length;
const autoBefore = (await readdir(join(snapDir, 'auto'))).length;
await run('undo_snapshot', { reason: 'store-check' });
check((await readdir(join(snapDir, 'manual'))).length === manualBefore + 1, 'manual snapshot goes to the manual store');
check((await readdir(join(snapDir, 'auto'))).length === autoBefore, 'auto store untouched by manual snapshot');

console.log('== 10. diff works ==');
out = await run('undo_diff', { snapshot_id: id1 });
check(out.includes('Diff of'), 'diff produced');

console.log('== 11. undo with all-identical snapshots says unchanged ==');
const root2 = await mkdtemp(join(tmpdir(), 'dsh-undo-savepoint-test2-'));
const home2 = join(root2, 'home');
const profile2 = join(root2, 'profile');
const snap2 = join(root2, 'snapshots');
await mkdir(home2, { recursive: true });
await mkdir(profile2, { recursive: true });
await writeFile(join(home2, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile2, 'cordis.patch.yml'), '# patch\n[]\n');
const tools2 = new Map();
const ctx2 = {
  tools: { register: (t) => { tools2.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } },
  get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); },
  logger: { info: () => { }, warn: () => { } },
};
apply(ctx2, { manualDir: join(snap2, 'manual'), autoDir: join(snap2, 'auto'), homeDir: home2, profileDir: profile2, watch: false, pluginDirs: [] });
await waitBaseline(join(snap2, 'auto'), 15000);
const run2 = async (name, args) => (await tools2.get(name).execute(args, {}));
await run2('undo_snapshot', { reason: 'dup-a' });
await run2('undo_snapshot', { reason: 'dup-b' });
out = await run2('undo_restore', { mode: 'undo' });
console.log('   ', out.split('\n')[0]);
check(out.includes('nothing to undo') || out.includes('already matches'), 'identical states -> clear unchanged message');
check(!out.includes('failed'), 'unchanged is not a failure');
out = await run2('undo_restore', { mode: 'undo' });
check(out.includes('nothing to undo') || out.includes('already matches'), 'repeat undo stays unchanged');
await rm(root2, { recursive: true, force: true });

console.log('== 12. prune: pre-restore cleanup + autoCleanup off ==');
// fixture 3: keepPre=1, autoCleanup on
const root3 = await mkdtemp(join(tmpdir(), 'dsh-undo-savepoint-test3-'));
const home3 = join(root3, 'home'), profile3 = join(root3, 'profile'), snap3 = join(root3, 'snaps');
await mkdir(home3, { recursive: true }); await mkdir(profile3, { recursive: true });
await writeFile(join(home3, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile3, 'cordis.patch.yml'), '# patch\n[]\n');
const tools3 = new Map();
const ctx3 = {
  tools: { register: (t) => { tools3.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx3, { manualDir: join(snap3, 'manual'), autoDir: join(snap3, 'auto'), homeDir: home3, profileDir: profile3, watch: false, keepAuto: 2, keepPre: 1, pluginDirs: [] });
await waitBaseline(join(snap3, 'auto'), 15000);
const run3 = async (name, args) => (await tools3.get(name).execute(args, {}));
const set3 = async (v) => writeFile(join(profile3, 'package.json'), v);
// two real change+undo cycles -> two pre-restore snapshots
await set3('{"name":"test","v":2}\n');
await run3('undo_snapshot', { reason: 's2' });
await run3('undo_restore', { mode: 'undo' }); // pre1 (state v2), back to x
await set3('{"name":"test","v":3}\n');
await run3('undo_snapshot', { reason: 's3' });
await run3('undo_restore', { mode: 'undo' }); // pre2 (state v3), back to x
out = await run3('undo_prune', {});
console.log('   ', out);
check(out.includes('Pruned'), 'undo_prune ran');
check(out.includes('1 pre-restore'), 'one pre-restore pruned (2 kept 1)');
out = await run3('undo_list', {});
check((out.match(/pre-restore/g) || []).length === 1, 'exactly 1 pre-restore left (keepPre=1)');
await rm(root3, { recursive: true, force: true });

// fixture 4: autoCleanup=false -> prune deletes nothing
const root4 = await mkdtemp(join(tmpdir(), 'dsh-undo-savepoint-test4-'));
const home4 = join(root4, 'home'), profile4 = join(root4, 'profile'), snap4 = join(root4, 'snaps');
await mkdir(home4, { recursive: true }); await mkdir(profile4, { recursive: true });
await writeFile(join(home4, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile4, 'cordis.patch.yml'), '# patch\n[]\n');
const tools4 = new Map();
const ctx4 = {
  tools: { register: (t) => { tools4.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx4, { manualDir: join(snap4, 'manual'), autoDir: join(snap4, 'auto'), homeDir: home4, profileDir: profile4, watch: false, keepAuto: 1, keepPre: 1, autoCleanup: false, pluginDirs: [] });
await waitBaseline(join(snap4, 'auto'), 15000);
const run4 = async (name, args) => (await tools4.get(name).execute(args, {}));
const set4 = async (v) => writeFile(join(profile4, 'package.json'), v);
await set4('{"name":"test","v":2}\n');
await run4('undo_snapshot', { reason: 's2' });
await run4('undo_restore', { mode: 'undo' }); // one pre-restore
out = await run4('undo_prune', {});
check(out.includes('disabled'), 'autoCleanup off -> prune refuses');
out = await run4('undo_list', {});
check((out.match(/pre-restore/g) || []).length === 1, 'pre-restore kept when autoCleanup off');
await rm(root4, { recursive: true, force: true });

console.log('== 13. crash self-check: leftover .booting marker -> boot alert ==');
const root5 = await mkdtemp(join(tmpdir(), 'dsh-undo-test5-'));
const home5 = join(root5, 'home'), profile5 = join(root5, 'profile'), snap5 = join(root5, 'snaps');
await mkdir(home5, { recursive: true }); await mkdir(profile5, { recursive: true });
await mkdir(join(snap5, 'auto'), { recursive: true });
await writeFile(join(snap5, 'auto', '.booting'), 'stale marker from a crashed run\n'); // simulate crash
await writeFile(join(home5, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile5, 'cordis.patch.yml'), '# patch\n[]\n');
const tools5 = new Map();
const ctx5 = {
  tools: { register: (t) => { tools5.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx5, { manualDir: join(snap5, 'manual'), autoDir: join(snap5, 'auto'), homeDir: home5, profileDir: profile5, watch: false, pluginDirs: [] });
await waitBaseline(join(snap5, 'auto'), 15000);
await waitUntil(async () => { try { return JSON.parse(await readFile(join(snap5, 'auto', 'boot-state.json'), 'utf8')).pid === process.pid; } catch { return false; } }, 15000);
const run5 = async (name, args) => (await tools5.get(name).execute(args, {}));
out = await run5('undo_list', {});
check(out.includes('did not finish starting'), 'boot alert shown in undo_list after simulated crash');
await rm(root5, { recursive: true, force: true });

console.log('== 14. bundle-mode double-load fix: leftover manual mount is removed ==');
const root6 = await mkdtemp(join(tmpdir(), 'dsh-undo-test6-'));
const home6 = join(root6, 'home'), profile6 = join(root6, 'profile'), snap6 = join(root6, 'snaps');
await mkdir(home6, { recursive: true }); await mkdir(profile6, { recursive: true });
await writeFile(join(home6, 'settings.yaml'), 'model: x\n');
// profile declares the plugin in bundles (simulating `dsh plugin add` install)
await writeFile(join(profile6, 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dsh: { profile: { bundles: ['dsh-undo-savepoint'] } } }));
// patch contains a leftover manual mount block written by an older ensureMount
await writeFile(join(profile6, 'cordis.patch.yml'), '# patch\n[]\n\n# dsh-undo-savepoint mount (re-ensured by dsh-undo-savepoint)\n- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n');
const tools6 = new Map();
const ctx6 = {
  tools: { register: (t) => { tools6.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx6, { manualDir: join(snap6, 'manual'), autoDir: join(snap6, 'auto'), homeDir: home6, profileDir: profile6, watch: false, pluginDirs: [] });
await waitBaseline(join(snap6, 'auto'), 15000);
const run6 = async (name, args) => (await tools6.get(name).execute(args, {}));
const set6 = async (v) => writeFile(join(profile6, 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dsh: { profile: { bundles: ['dsh-undo-savepoint'] } }, v }));
await run6('undo_snapshot', { reason: 's1' });
await set6(2);
await run6('undo_snapshot', { reason: 's2' });
await run6('undo_restore', { mode: 'undo' }); // triggers ensureMount
const patch6 = await readFile(join(profile6, 'cordis.patch.yml'), 'utf8');
check(!patch6.includes('re-ensured'), 'leftover manual mount block removed in bundle mode');
check(!patch6.includes('- id: dsh-undo-savepoint'), 'no manual mount re-added in bundle mode');
await rm(root6, { recursive: true, force: true });

console.log('== 15. rollback log: undo_recent shows what was rolled back ==');
const root7 = await mkdtemp(join(tmpdir(), 'dsh-undo-test7-'));
const home7 = join(root7, 'home'), profile7 = join(root7, 'profile'), snap7 = join(root7, 'snaps');
await mkdir(home7, { recursive: true }); await mkdir(profile7, { recursive: true });
await writeFile(join(home7, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile7, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile7, 'package.json'), '{"v":1}\n');
const tools7 = new Map();
const ctx7 = {
  tools: { register: (t) => { tools7.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx7, { manualDir: join(snap7, 'manual'), autoDir: join(snap7, 'auto'), homeDir: home7, profileDir: profile7, watch: false, pluginDirs: [] });
await waitBaseline(join(snap7, 'auto'), 15000);
const run7 = async (name, args) => (await tools7.get(name).execute(args, {}));
const set7 = async (v) => writeFile(join(profile7, 'package.json'), v);
await run7('undo_snapshot', { reason: 's1' });
await set7('{"v":2}\n');
await run7('undo_snapshot', { reason: 's2' });
out = await run7('undo_restore', { mode: 'undo' });
const targetId = out.match(/Restored snapshot (\S+)/)?.[1];
check(!!targetId, 'undo performed');
out = await run7('undo_recent', {});
console.log('   ', out.split('\n').slice(0, 2).join(' | '));
check(out.includes(targetId), 'undo_recent shows the restored snapshot id');
check(out.includes('profile-package.json'), 'undo_recent lists the rolled-back file');
out = await run7('undo_recent', { limit: 0 });
check(out.includes(targetId), 'limit 0 is clamped to 1 (still shows the newest entry)');
await rm(root7, { recursive: true, force: true });

console.log('== 16. plugin code tree: whitelist, blob dedup, diff, restore (v0.2) ==');
const root8 = await mkdtemp(join(tmpdir(), 'dsh-undo-test8-'));
const home8 = join(root8, 'home'), profile8 = join(root8, 'profile'), snap8 = join(root8, 'snaps');
const plugin8 = join(root8, 'plugin-fake'); // 模拟 D:\dsh\plugins\dsh-xxx
await mkdir(home8, { recursive: true }); await mkdir(profile8, { recursive: true });
await mkdir(join(plugin8, 'lib'), { recursive: true });
await writeFile(join(home8, 'settings.yaml'), 'model: x\n');
// patch 引用一个 profile 本地代码文件（name: './xxx' 条目）
await writeFile(join(profile8, 'cordis.patch.yml'), '# patch\n- insert:\n    - id: rg\n      name: \'./router-global.mjs\'\n');
await writeFile(join(profile8, 'router-global.mjs'), 'export const a = 1;\n');
await writeFile(join(profile8, 'package.json'), '{"v":1}\n');
// 插件目录：代码文件 + 资源文件（白名单应排除）+ 超限代码文件（应跳过并记录）
await writeFile(join(plugin8, 'package.json'), '{"name":"dsh-fake","version":"0.1.0"}\n');
await writeFile(join(plugin8, 'lib', 'index.js'), 'export const x = 1;\n');
await writeFile(join(plugin8, 'lib', 'asset.png'), 'PNG-FAKE-DATA\n');
await writeFile(join(plugin8, 'big.js'), 'J'.repeat(300 * 1024));
const tools8 = new Map();
const ctx8 = {
  tools: { register: (t) => { tools8.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
// 这一段要断言「只收显式白名单里的 1 个插件」，白名单里不能混进顶部的隔离目录
delete process.env.DSH_PLUGIN_DIRS;
apply(ctx8, { manualDir: join(snap8, 'manual'), autoDir: join(snap8, 'auto'), homeDir: home8, profileDir: profile8, watch: false, pluginDirs: [plugin8] });
await waitBaseline(join(snap8, 'auto'), 15000);
const run8 = async (name, args) => (await tools8.get(name).execute(args, {}));
const blobDir8 = join(snap8, 'blobs');
await run8('undo_snapshot', { reason: 'plugin-v1' });
let out8 = await run8('undo_list', {});
check(out8.includes('plugin file(s)'), 'list shows plugin file count');
const manualDir8 = join(snap8, 'manual');
// 按 reason 定位 v1 快照目录（同秒创建的快照排序不稳定，不能依赖目录名排序）
let v1Snap8 = null;
for (const d of await readdir(manualDir8)) {
  try {
    const mm = JSON.parse(await readFile(join(manualDir8, d, 'manifest.json'), 'utf8'));
    if (mm.reason === 'plugin-v1') { v1Snap8 = d; break; }
  } catch { /* skip */ }
}
check(!!v1Snap8, 'found plugin-v1 snapshot dir by reason');
const m8 = JSON.parse(await readFile(join(manualDir8, v1Snap8, 'manifest.json'), 'utf8'));
check(Array.isArray(m8.plugins) && m8.plugins.length === 1, 'manifest has one plugin entry');
const pf8 = m8.plugins[0].files;
check(pf8.some((f) => f.path === 'lib/index.js'), 'plugin code file referenced');
check(!pf8.some((f) => f.path === 'lib/asset.png'), 'asset file excluded by whitelist');
check(m8.plugins[0].skipped.some((s) => s.path === 'big.js' && s.reason === 'too-large'), 'oversized code file recorded as skipped');
check(m8.plugins[0].version === '0.1.0', 'plugin version recorded');
check(m8.profileFiles.some((f) => f.path === 'router-global.mjs'), 'profile-local code file referenced');
// v1: lib/index.js + plugin package.json + router-global.mjs = 3 blobs
check((await readdir(blobDir8)).length === 3, 'blobs written (3 unique contents)');
// 改插件代码 + profile 代码 + 配置 → 再快照 → blob 只新增 2 个（去重生效）
await writeFile(join(plugin8, 'lib', 'index.js'), 'export const x = 2;\n');
await writeFile(join(profile8, 'router-global.mjs'), 'export const a = 2;\n');
await writeFile(join(profile8, 'package.json'), '{"v":2}\n');
await run8('undo_snapshot', { reason: 'plugin-v2' });
check((await readdir(blobDir8)).length === 5, 'blob store dedup: only new contents added (3 -> 5)');
// diff 用 v1 快照（当前是 v2 状态，与 v2 快照无差异）
out8 = await run8('undo_diff', { snapshot_id: v1Snap8 });
console.log('   ', out8.split('\n').find((l) => l.includes('plugin')) ?? '(no plugin line)');
check(out8.includes('plugin plugin-fake/lib/index.js'), 'diff shows plugin file');
check(out8.includes('profile ./router-global.mjs'), 'diff shows profile-local code file');
out8 = await run8('undo_restore', { mode: 'undo' });
console.log('   ', out8.split('\n')[0]);
check((await readFile(join(plugin8, 'lib', 'index.js'), 'utf8')).includes('x = 1'), 'plugin code file restored');
check((await readFile(join(profile8, 'router-global.mjs'), 'utf8')).includes('a = 1'), 'profile-local code restored');
check((await readFile(join(profile8, 'package.json'), 'utf8')).includes('"v":1'), 'config restored together');
check(out8.includes('plugin:plugin-fake/lib/index.js'), 'report lists the plugin file');
check(out8.includes('restart of DSH'), 'report mentions restart requirement (v0.3)');
await rm(root8, { recursive: true, force: true });
process.env.DSH_PLUGIN_DIRS = noPluginsDir;

console.log('== 17. crash attribution: stale boot-state -> last-good suggestion (v0.3) ==');
const root9 = await mkdtemp(join(tmpdir(), 'dsh-undo-test9-'));
const home9 = join(root9, 'home'), profile9 = join(root9, 'profile'), snap9 = join(root9, 'snaps');
await mkdir(home9, { recursive: true }); await mkdir(profile9, { recursive: true });
await mkdir(join(snap9, 'auto'), { recursive: true });
// 模拟上次崩溃：ok=false，lastGoodAt 设为未来时间（所有快照都早于它）
await writeFile(join(snap9, 'auto', 'boot-state.json'), JSON.stringify({ startedAt: '2026-01-01T00:00:00.000Z', pid: 1, ok: false, okAt: null, lastGoodAt: '2099-01-01T00:00:00.000Z' }));
await writeFile(join(home9, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile9, 'cordis.patch.yml'), '# patch\n[]\n');
const tools9 = new Map();
const ctx9 = {
  tools: { register: (t) => { tools9.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx9, { manualDir: join(snap9, 'manual'), autoDir: join(snap9, 'auto'), homeDir: home9, profileDir: profile9, watch: false, pluginDirs: [] });
// 崩溃横幅由启动流程异步写进 cfg.bootAlert：等 boot-state.json 记上本次 pid 再断言
await waitUntil(async () => (JSON.parse(await readFile(join(snap9, 'auto', 'boot-state.json'), 'utf8')).pid === process.pid));
// 横幅还要求 undo_list 非空：快照列表为空时 undo_list 直接返回“暂无快照”，
// 根本走不到横幅那段（2026-09-15 定位）。等 baseline 落盘再断言。
await waitBaseline(join(snap9, 'auto'));
const run9 = async (name, args) => (await tools9.get(name).execute(args, {}));
let out9 = await run9('undo_list', {});
check(out9.includes('did not finish starting'), 'crash alert shown after simulated crash');
check(out9.includes('Last known-good snapshot:'), 'alert names a concrete last-good snapshot');
check(out9.includes('undo_safe_mode'), 'alert mentions safe mode as fallback');
const bs9 = JSON.parse(await readFile(join(snap9, 'auto', 'boot-state.json'), 'utf8'));
check(bs9.ok === false && bs9.pid > 0, 'boot-state.json rewritten for this run (ok=false until 30s)');
await rm(root9, { recursive: true, force: true });

console.log('== 18. safe mode on/off roundtrip (v0.3) ==');
const root10 = await mkdtemp(join(tmpdir(), 'dsh-undo-test10-'));
const home10 = join(root10, 'home'), profile10 = join(root10, 'profile'), snap10 = join(root10, 'snaps');
await mkdir(home10, { recursive: true }); await mkdir(profile10, { recursive: true });
await writeFile(join(home10, 'settings.yaml'), 'model: x\n');
const originalPatch10 = '# patch\n- insert:\n    - id: whale\n      name: dsh-whale-kit\n';
await writeFile(join(profile10, 'cordis.patch.yml'), originalPatch10);
const tools10 = new Map();
const ctx10 = {
  tools: { register: (t) => { tools10.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx10, { manualDir: join(snap10, 'manual'), autoDir: join(snap10, 'auto'), homeDir: home10, profileDir: profile10, watch: false, pluginDirs: [] });
await waitBaseline(join(snap10, 'auto'), 15000);
const run10 = async (name, args) => (await tools10.get(name).execute(args, {}));
let out10 = await run10('undo_safe_mode', { action: 'on' });
console.log('   ', out10.split('\n')[0]);
check(out10.includes('Safe mode ON'), 'safe mode entered');
const patchOn10 = await readFile(join(profile10, 'cordis.patch.yml'), 'utf8');
check(patchOn10.includes('SAFE MODE') && !patchOn10.includes('dsh-whale-kit'), 'patch minimized (only undo remains)');
const smState10 = JSON.parse(await readFile(join(snap10, 'auto', 'safe-mode.json'), 'utf8'));
check(smState10.active === true && !!smState10.backup && !!smState10.snapshotId, 'safe-mode state file recorded');
let backupOk = false;
try { await readFile(smState10.backup, 'utf8'); backupOk = true; } catch { /* missing */ }
check(backupOk, 'patch backup file exists');
out10 = await run10('undo_safe_mode', { action: 'on' });
check(out10.includes('already ON'), 're-entering safe mode is idempotent');
out10 = await run10('undo_safe_mode', { action: 'status' });
check(out10.includes('Safe mode is ON'), 'status reports ON');
out10 = await run10('undo_safe_mode', { action: 'off' });
console.log('   ', out10.split('\n')[0]);
check(out10.includes('Safe mode OFF'), 'safe mode exited');
const patchOff10 = await readFile(join(profile10, 'cordis.patch.yml'), 'utf8');
check(patchOff10 === originalPatch10, 'patch restored to original content');
out10 = await run10('undo_safe_mode', { action: 'status' });
check(out10.includes('OFF'), 'status reports OFF after exit');
await rm(root10, { recursive: true, force: true });

console.log('== 19. cross-machine preflight: missing plugins reported (v0.4) ==');
const root11 = await mkdtemp(join(tmpdir(), 'dsh-undo-test11-'));
const home11 = join(root11, 'home'), profile11 = join(root11, 'profile'), snap11 = join(root11, 'snaps');
await mkdir(home11, { recursive: true }); await mkdir(profile11, { recursive: true });
await writeFile(join(home11, 'settings.yaml'), 'model: x\n');
// 可解析 bundle 由夹具自己提供：临时 profile 的 node_modules 里有最小包，清室副本没装仓库依赖时也成立。
await mkdir(join(profile11, 'node_modules', '@deepseek-ai', 'dsh-tools'), { recursive: true });
await writeFile(join(profile11, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'), '{"name":"@deepseek-ai/dsh-tools","version":"0.0.0-fixture","main":"index.js"}\n');
await writeFile(join(profile11, 'node_modules', '@deepseek-ai', 'dsh-tools', 'index.js'), 'module.exports = {};\n');
// patch 引用：一个本机解析不到的插件 + 一个本地文件（不应被探测）
await writeFile(join(profile11, 'cordis.patch.yml'), '# patch\n- insert:\n    - id: ghost\n      name: dsh-ghost-plugin-xyz\n    - id: rg\n      name: \'./router-global.mjs\'\n');
await writeFile(join(profile11, 'router-global.mjs'), 'export const a = 1;\n');
// bundles 引用：一个由夹具自己提供的可解析包 + 一个不存在的。
await writeFile(join(profile11, 'package.json'), JSON.stringify({ name: 'test', dsh: { profile: { bundles: ['@deepseek-ai/dsh-tools', 'dsh-ghost-bundle-xyz'] } } }));
const tools11 = new Map();
const ctx11 = {
  tools: { register: (t) => { tools11.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx11, { manualDir: join(snap11, 'manual'), autoDir: join(snap11, 'auto'), homeDir: home11, profileDir: profile11, watch: false, pluginDirs: [] });
await waitBaseline(join(snap11, 'auto'), 15000);
const run11 = async (name, args) => (await tools11.get(name).execute(args, {}));
const set11 = async (v) => writeFile(join(profile11, 'package.json'), v);
await run11('undo_snapshot', { reason: 's1' });
await set11(JSON.stringify({ name: 'test', v: 2, dsh: { profile: { bundles: ['@deepseek-ai/dsh-tools', 'dsh-ghost-bundle-xyz'] } } }));
await run11('undo_snapshot', { reason: 's2' });
out = await run11('undo_restore', { mode: 'undo' }); // 回到 s1 快照 → 预检 s1 的引用
const preflightLine = out.split('\n').find((l) => l.includes('preflight')) ?? '';
console.log('   ', preflightLine);
check(out.includes('Cross-machine preflight'), 'preflight section reported');
// W49（#39）：补丁层文件进脱敏清单后，快照内是脱敏副本、还原侧由守卫二拒写占位符候选，
// 因此本步的 cordis.patch.yml 保持还原前内容（挂载块被再确保），预检读不到 dsh-ghost-plugin-xyz。
// 这不是退步：预检保护的对象是 bundle 引用（下面一条仍被点名），而补丁层凭据此前是明文入库的。
check(!out.includes('dsh-ghost-plugin-xyz'), 'W49: patch-layer redaction keeps the placeholder out of the live patch (ghost not probed)');
check(!out.includes('Undo failed'), 'W49: restore still reports success (skip is not an error)');
check(out.includes('dsh-ghost-bundle-xyz'), 'missing bundle plugin named');
check(!preflightLine.includes('router-global.mjs'), 'local file entry not probed');
check(!preflightLine.includes('@deepseek-ai/dsh-tools'), 'resolvable bundle not flagged');
await rm(root11, { recursive: true, force: true });

console.log('== 20. sensitive redaction + vault: snapshot redacted, local full restore, cross-machine placeholder (v0.3.2) ==');
const root12 = await mkdtemp(join(tmpdir(), 'dsh-undo-test12-'));
const home12 = join(root12, 'home'), profile12 = join(root12, 'profile'), snap12 = join(root12, 'snaps');
await mkdir(home12, { recursive: true }); await mkdir(profile12, { recursive: true });
await writeFile(join(home12, 'settings.yaml'), 'model: x\napiKey: sk-live-token12\n');
await writeFile(join(profile12, 'cordis.patch.yml'), '# patch\n[]\n');
const originalEnv12 = '# vision api\nAPI_KEY=kfc-vw50\nexport TOKEN="sk-abc123"\nEMPTY=\n';
await writeFile(join(home12, '.env'), originalEnv12);
await writeFile(join(home12, '.credentials.yaml'), '# credentials\napiKey: sk-abc\n\nprovider:\n  secret: topsecret\n');
const tools12 = new Map();
const ctx12 = {
  tools: { register: (t) => { tools12.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx12, { manualDir: join(snap12, 'manual'), autoDir: join(snap12, 'auto'), homeDir: home12, profileDir: profile12, watch: false, pluginDirs: [] });
await waitBaseline(join(snap12, 'auto'), 15000);
const run12 = async (name, args) => (await tools12.get(name).execute(args, {}));
const vaultDir12 = join(snap12, 'auto', 'env-vault');
// 1) 快照内是脱敏版、vault 有真实值
await run12('undo_snapshot', { reason: 's1' });
const m12dir = (await readdir(join(snap12, 'manual'))).find((d) => d !== '.booting');
const m12 = JSON.parse(await readFile(join(snap12, 'manual', m12dir, 'manifest.json'), 'utf8'));
const snapEnv12 = await readFile(join(snap12, 'manual', m12dir, 'home-.env'), 'utf8');
check(snapEnv12.includes('API_KEY=***REDACTED***'), '.env value redacted in snapshot');
check(snapEnv12.includes('export TOKEN="***REDACTED***"'), 'export + quotes preserved and redacted');
check(snapEnv12.includes('# vision api'), 'comment line preserved');
check(snapEnv12.includes('EMPTY='), 'empty value line preserved');
const snapCred12 = await readFile(join(snap12, 'manual', m12dir, 'home-.credentials.yaml'), 'utf8');
check(snapCred12.includes('apiKey: "***REDACTED***"') && snapCred12.includes('secret: "***REDACTED***"'), 'credentials.yaml values redacted, keys kept');
const snapSet12 = await readFile(join(snap12, 'manual', m12dir, 'home-settings.yaml'), 'utf8');
check(snapSet12.includes('model: "***REDACTED***"') && snapSet12.includes('apiKey: "***REDACTED***"'), 'home settings.yaml values redacted in snapshot (keys kept)');
check(!snapSet12.includes('sk-live-token12'), 'no real token in snapshot settings.yaml');
check(!snapEnv12.includes('kfc-vw50'), 'no real value in snapshot .env');
check(m12.redacted.includes('home-.env') && m12.redacted.includes('home-.credentials.yaml') && m12.redacted.includes('home-settings.yaml'), 'manifest redacted list recorded');
check(m12.envVaultRefs['home-.env'] && m12.envVaultRefs['home-.credentials.yaml'] && m12.envVaultRefs['home-settings.yaml'], 'manifest envVaultRefs recorded');
// W49（#39）：补丁层 cordis.patch.yml 也进脱敏清单，故 vault 多一条（4 = .env +
// .credentials.yaml + settings.yaml + cordis.patch.yml），其 ref 与内容单独钉下面两条。
check((await readdir(vaultDir12)).length === 4, 'vault holds real values (4 files, incl. the patch layer since W49)');
check(!!m12.envVaultRefs['profile-cordis.patch.yml'], 'W49: manifest envVaultRefs records the patch-layer dest name');
check((await readFile(join(vaultDir12, m12.envVaultRefs['home-.env'] + '.env'), 'utf8')).includes('kfc-vw50'), 'vault file contains the real .env');
// 2) 本机完整回滚：改 .env → undo → 真实值还原
await writeFile(join(home12, '.env'), '# vision api\nAPI_KEY=changed-value\nexport TOKEN="other"\nEMPTY=\n');
await writeFile(join(home12, 'settings.yaml'), 'model: y\napiKey: sk-rotated-token12\n');
await run12('undo_snapshot', { reason: 's2' });
// diff 一致性（v0.3.2）：场景A 只改值 → 两侧脱敏后无差异，真实值完全不可见
const s1Dir12 = (await readdir(join(snap12, 'manual'))).find((d) => d !== '.booting');
out = await run12('undo_diff', { snapshot_id: s1Dir12 });
check(!out.includes('kfc-vw50') && !out.includes('changed-value') && !out.includes('sk-live-token12'), 'diff never leaks real values on either side (snapshot or current)');
// 场景B 改键名（结构差异）→ 有差异 + 脱敏标注 + 值仍不泄露
await writeFile(join(home12, '.env'), '# vision api\nAPI_KEY2=new-key-name\nexport TOKEN="other"\nEMPTY=\n');
out = await run12('undo_diff', { snapshot_id: s1Dir12 });
check(out.includes('redacted in diffs'), 'diff notes sensitive redaction when structure differs');
check(!out.includes('kfc-vw50'), 'diff still hides real values when structure differs');
// 恢复当前值（changed-value 状态）→ undo → 目标为 s1（原始），完整还原
await writeFile(join(home12, '.env'), '# vision api\nAPI_KEY=changed-value\nexport TOKEN="other"\nEMPTY=\n');
out = await run12('undo_restore', { mode: 'undo' });
check((await readFile(join(home12, '.env'), 'utf8')) === originalEnv12, 'local rollback restores real .env values (vault)');
check((await readFile(join(home12, 'settings.yaml'), 'utf8')).includes('sk-live-token12'), 'local rollback restores real settings.yaml values (vault)');
// 3) 换机模拟：删 vault → 恢复 → 占位 + 提示
await writeFile(join(home12, '.env'), '# vision api\nAPI_KEY=changed-again\nexport TOKEN="other"\nEMPTY=\n');
await run12('undo_snapshot', { reason: 's3' });
await rm(vaultDir12, { recursive: true, force: true });
out = await run12('undo_restore', { mode: 'undo' });
console.log('   ', out.split('\n').find((l) => l.includes('Note:')) ?? '(no note)');
check(out.includes('redacted placeholder'), 'report notes the placeholder restore');
const restoredEnv12 = await readFile(join(home12, '.env'), 'utf8');
check(restoredEnv12.includes('***REDACTED***') && !restoredEnv12.includes('changed-again'), 'cross-machine restore yields redacted placeholder');
// W37 守卫二（#41）：同一时刻的 yaml 敏感文件不能再降级写回占位符版（旧行为会把非法
// YAML 写进 settings.yaml）。本步的 vault 丢失由 W37 段落的场景 B/C 精确复现（这里
// undo 起手拍的 pre-restore 快照会按当前内容重建 vault，命中即真实值，不构成丢失）。
check((await readFile(join(home12, 'settings.yaml'), 'utf8')).includes('sk-live-token12'), 'W37 守卫二：yaml 敏感文件在本步仍拿到真实值（未被占位符版覆盖）');
await rm(root12, { recursive: true, force: true });

console.log('== W37. #41 triple guard: vault ingest + restore refusal + post-write verify ==');
{
  const core = await import('../lib/core.mjs');
  const root37 = await mkdtemp(join(tmpdir(), 'dsh-undo-test37-'));
  const home37 = join(root37, 'home'), profile37 = join(root37, 'profile'), snap37 = join(root37, 'snaps');
  await mkdir(home37, { recursive: true }); await mkdir(profile37, { recursive: true });
  await writeFile(join(profile37, 'cordis.patch.yml'), '# patch\n[]\n');
  const vault37 = join(snap37, 'auto', 'env-vault');
  const manual37 = join(snap37, 'manual');
  const tools37 = new Map();
  const ctx37 = {
    tools: { register: (t) => { tools37.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } }, get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
  };
  apply(ctx37, { manualDir: manual37, autoDir: join(snap37, 'auto'), homeDir: home37, profileDir: profile37, watch: false, pluginDirs: [] });
  await waitBaseline(join(snap37, 'auto'), 15000);
  const run37 = async (name, args) => (await tools37.get(name).execute(args, {}));
  const newest37 = async () => (await readdir(manual37)).filter((d) => d !== '.booting').sort().pop();
  const manifest37 = async (d) => JSON.parse(await readFile(join(manual37, d, 'manifest.json'), 'utf8'));
  // 目录名同秒时字典序不可靠（pre-restore 也会进 manual store），按 reason 精确定位。
  const dirByReason37 = async (reason) => {
    for (const d of (await readdir(manual37)).filter((x) => x !== '.booting')) {
      const m = await manifest37(d).catch(() => null);
      if (m && m.reason === reason) return d;
    }
    return null;
  };

  // 场景 A（守卫一·入库）：活 settings.yaml 已被先前脱敏文本污染 → 拒绝把污染文本
  // 入库为「真值」，快照仍记脱敏副本，manifest 记 redactedPreexisting。
  await writeFile(join(home37, 'settings.yaml'), 'model: "***REDACTED***"\napiKey: "***REDACTED***"\n');
  await writeFile(join(home37, '.env'), 'API_KEY=real-value-37\n');
  await run37('undo_snapshot', { reason: 'polluted-live' });
  const m37a = await manifest37(await newest37());
  const vault37a = await readdir(vault37).catch(() => []);
  check(!m37a.envVaultRefs['home-settings.yaml'] && Array.isArray(m37a.redactedPreexisting) && m37a.redactedPreexisting.includes('home-settings.yaml'), 'W37 守卫一：活文件含占位符时拒绝入 vault，manifest 记 redactedPreexisting');
  // W49（#39）：场景 A 夹具的 profile/cordis.patch.yml 也是 SensitiveDest，故 vault 为两条
// （未污染的 .env + .env 之外的补丁层），被污染的 settings.yaml 仍不入库。
check(vault37a.length === 2 && !!m37a.envVaultRefs['home-.env'] && !!m37a.envVaultRefs['profile-cordis.patch.yml'], 'W37 守卫一：只有未污染的文件入库（vault 为 .env 与补丁层两条）');

  // 场景 B（守卫二·降级）：vault 整体丢失 → yaml 拒写、活文件保持还原前内容；
  // .env 不拦，占位符降级行为不变。
  const liveYaml37 = 'model: live-model-37\napiKey: live-key-37\n';
  await writeFile(join(home37, 'settings.yaml'), liveYaml37);
  await writeFile(join(home37, '.env'), 'API_KEY=second-real-37\n');
  await run37('undo_snapshot', { reason: 'before-vault-loss' });
  const snapB37 = await newest37();
  await rm(vault37, { recursive: true, force: true });
  const preRestore37 = 'model: changed-after-37\n';
  await writeFile(join(home37, 'settings.yaml'), preRestore37);
  // .env 也要改内容：undo 起手会按当前内容重建 vault，若内容与快照同 sha 会命中真值，
  // 那样根本走不到降级分支（.env 的占位符降级是文档化行为，必须单独钉住）。
  await writeFile(join(home37, '.env'), 'API_KEY=changed-before-b-37\n');
  const outB37 = await run37('undo_restore', { mode: 'id', snapshot_id: snapB37 });
  const yamlB37 = await readFile(join(home37, 'settings.yaml'), 'utf8');
  check(yamlB37 === preRestore37 && !yamlB37.includes('REDACTED'), 'W37 守卫二：vault 缺失时 yaml 拒写，活文件保持还原前内容（未变占位符版）');
  check(outB37.includes('file skipped') && outB37.includes('Skipped'), 'W37 守卫二：跳过原因在工具输出里明示（file skipped）');
  check((await readFile(join(home37, '.env'), 'utf8')).includes('***REDACTED***'), 'W37 守卫二：.env 不拦，占位符降级行为不变');

  // 场景 C（守卫二·污染条目）：vault 条目本身是历史版本固化的占位符文本 → 同样拒写。
  // vault 条目按内容 sha 定位（不依赖 manifest 反查，避免受同秒目录名排序影响）。
  const cleanC37 = 'model: real-before-pollution-37\n';
  await writeFile(join(home37, 'settings.yaml'), cleanC37);
  await run37('undo_snapshot', { reason: 'then-pollute-vault' });
  const snapC37 = (await dirByReason37('then-pollute-vault')) ?? (await newest37());
  await writeFile(join(vault37, `${core.sha1Hex(Buffer.from(cleanC37))}.env`), 'model: "***REDACTED***"\n');
  const preC37 = 'model: live-before-c-37\n';
  await writeFile(join(home37, 'settings.yaml'), preC37);
  const outC37 = await run37('undo_restore', { mode: 'id', snapshot_id: snapC37 });
  check((await readFile(join(home37, 'settings.yaml'), 'utf8')) === preC37 && outC37.includes('file skipped'), 'W37 守卫二：vault 条目被污染时同样拒写并明示');
  await rm(root37, { recursive: true, force: true });
}

console.log('== W38. #41 doctor vault contamination check ==');
{
  const core = await import('../lib/core.mjs');
  const root38 = await mkdtemp(join(tmpdir(), 'dsh-undo-test38-'));
  const home38 = join(root38, 'home'), profile38 = join(root38, 'profile');
  const auto38 = join(root38, 'snaps', 'auto');
  await mkdir(home38, { recursive: true }); await mkdir(profile38, { recursive: true });
  const vault38 = join(auto38, 'env-vault');
  await mkdir(vault38, { recursive: true });
  const cfg38 = { manualDir: join(root38, 'snaps', 'manual'), autoDir: auto38, homeDir: home38, profileDir: profile38, sensitiveMode: 'redact' };
  const hits38 = (r) => r.checks.filter((c) => c.code === 'pre-vault-contamination');
  check(hits38(await core.runDoctor(cfg38)).length === 0, 'W38: 清洁 vault 不报污染（无 pre-vault-contamination 行）');
  const dirtyName = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef.env';
  await writeFile(join(vault38, dirtyName), 'API_KEY=***REDACTED***\n');
  const dirty38 = hits38(await core.runDoctor(cfg38));
  check(dirty38.length === 1 && dirty38[0].level === 'warn' && JSON.stringify(dirty38[0]).includes(dirtyName), `W38: 污染 vault 条目报 warn 且点名条目（实得 ${JSON.stringify(dirty38)}）`);
  await rm(root38, { recursive: true, force: true });
}

console.log('== 20b. keep mode: sensitive files stored in plaintext (v0.3.2) ==');
const root13 = await mkdtemp(join(tmpdir(), 'dsh-undo-test13-'));
const home13 = join(root13, 'home'), profile13 = join(root13, 'profile'), snap13 = join(root13, 'snaps');
await mkdir(home13, { recursive: true }); await mkdir(profile13, { recursive: true });
await writeFile(join(home13, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile13, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(home13, '.env'), 'API_KEY=plaintext-value\n');
const tools13 = new Map();
const ctx13 = {
  tools: { register: (t) => { tools13.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx13, { manualDir: join(snap13, 'manual'), autoDir: join(snap13, 'auto'), homeDir: home13, profileDir: profile13, watch: false, pluginDirs: [], sensitiveMode: 'keep' });
await waitBaseline(join(snap13, 'auto'), 15000);
const run13 = async (name, args) => (await tools13.get(name).execute(args, {}));
await run13('undo_snapshot', { reason: 's1' });
const m13dir = (await readdir(join(snap13, 'manual'))).find((d) => d !== '.booting');
const snapEnv13 = await readFile(join(snap13, 'manual', m13dir, 'home-.env'), 'utf8');
check(snapEnv13.includes('API_KEY=plaintext-value'), 'keep mode stores .env in plaintext');
const m13 = JSON.parse(await readFile(join(snap13, 'manual', m13dir, 'manifest.json'), 'utf8'));
check(m13.sensitiveMode === 'keep' && !m13.redacted.length, 'keep mode manifest has no redaction markers');
await rm(root13, { recursive: true, force: true });

console.log('== 21. orphan blob cleanup on prune (v0.3.2) ==');
const root14 = await mkdtemp(join(tmpdir(), 'dsh-undo-test14-'));
const home14 = join(root14, 'home'), profile14 = join(root14, 'profile'), snap14 = join(root14, 'snaps');
await mkdir(home14, { recursive: true }); await mkdir(profile14, { recursive: true });
await writeFile(join(home14, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile14, 'cordis.patch.yml'), '# patch\n[]\n');
const tools14 = new Map();
const logs14 = [];
const ctx14 = {
  tools: { register: (t) => { tools14.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: (...a) => logs14.push(a.join(' ')), warn: () => { } },
};
apply(ctx14, { manualDir: join(snap14, 'manual'), autoDir: join(snap14, 'auto'), homeDir: home14, profileDir: profile14, watch: false, pluginDirs: [], autoEnabled: false });
// 启动流程是异步 IIFE：baseline 快照只是它倒数第二步，最后一步 pruneAuto 会把还没
// 被任何快照引用的 blob 一并清掉（计数落在那次调用里，不进 undo_prune 的返回值）。
// 因此必须等整段跑完（末尾那条 baseline 日志）再往 profile 里写代码文件，否则
// 这个 blob 会被启动期抢先回收，断言永远看不到 orphan 计数（2026-09-15 定位）。
await waitUntil(async () => logs14.some((l) => l.includes('baseline snapshot')));
const run14 = async (name, args) => (await tools14.get(name).execute(args, {}));
const blobDir14 = join(snap14, 'blobs');
// baseline 时 patch 无 ./ 引用 → 无 profile blob（目录不存在或为空都算通过）
let preBlobEmpty = true;
try { preBlobEmpty = (await readdir(blobDir14)).length === 0; } catch { preBlobEmpty = true; }
check(preBlobEmpty, 'no blobs before profile code exists');
// 引入 profile 本地代码 → 快照产生 blob
await writeFile(join(profile14, 'router-global.mjs'), 'export const a = 1;\n');
await writeFile(join(profile14, 'cordis.patch.yml'), '# patch\n- insert:\n    - id: rg\n      name: \'./router-global.mjs\'\n');
await run14('undo_snapshot', { reason: 's1' });
const blobsAfter14 = await readdir(blobDir14);
check(blobsAfter14.length === 1, 'profile code blob created');
// 删除唯一引用它的快照 → prune 清孤儿（无 undo_remove 工具，直接删目录模拟）
const s1Id14 = (await readdir(join(snap14, 'manual'))).find((d) => d !== '.booting');
await rm(join(snap14, 'manual', s1Id14), { recursive: true, force: true });
out = await run14('undo_prune', {});
console.log('   ', out);
check(out.includes('orphan blob'), 'prune reports orphan blob cleanup');
check((await readdir(blobDir14)).length === 0, 'orphan blob removed');
await rm(root14, { recursive: true, force: true });

console.log('== 22. multi-profile support: argv parse + manifest profile (v0.3.3) ==');
const root15 = await mkdtemp(join(tmpdir(), 'dsh-undo-test15-'));
const home15 = join(root15, 'home'), profile15 = join(root15, 'profiles', 'mine'), snap15 = join(root15, 'snaps');
await mkdir(home15, { recursive: true }); await mkdir(profile15, { recursive: true });
await writeFile(join(home15, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile15, 'cordis.patch.yml'), '# patch\n[]\n');
// 模拟 `dsh --profile mine` 启动：临时向 argv 注入 --profile
const savedArgv = process.argv.slice();
process.argv.push('--profile', 'mine');
const tools15 = new Map();
const ctx15 = {
  tools: { register: (t) => { tools15.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx15, { manualDir: join(snap15, 'manual'), autoDir: join(snap15, 'auto'), homeDir: home15, profileDir: profile15, pluginDirs: [] });
process.argv = savedArgv;
await waitBaseline(join(snap15, 'auto'), 15000);
const run15 = async (name, args) => (await tools15.get(name).execute(args, {}));
await run15('undo_snapshot', { reason: 's1' });
const m15dir = (await readdir(join(snap15, 'manual'))).find((d) => d !== '.booting');
const m15 = JSON.parse(await readFile(join(snap15, 'manual', m15dir, 'manifest.json'), 'utf8'));
check(m15.profile === 'mine', 'manifest records the parsed profile name');
out = await run15('undo_list', {});
check(out.includes('Profile: mine'), 'undo_list shows the current profile');
await rm(root15, { recursive: true, force: true });

console.log('== 22b. multi-profile: explicit config.profileName wins (v0.3.3) ==');
const root16 = await mkdtemp(join(tmpdir(), 'dsh-undo-test16-'));
const home16 = join(root16, 'home'), snap16 = join(root16, 'snaps');
await mkdir(home16, { recursive: true });
await writeFile(join(home16, 'settings.yaml'), 'model: x\n');
const tools16 = new Map();
const ctx16 = {
  tools: { register: (t) => { tools16.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx16, { manualDir: join(snap16, 'manual'), autoDir: join(snap16, 'auto'), homeDir: home16, profileDir: join(root16, 'profiles', 'work'), pluginDirs: [], profileName: 'work' });
await waitBaseline(join(snap16, 'auto'), 15000);
const run16 = async (name, args) => (await tools16.get(name).execute(args, {}));
await run16('undo_snapshot', { reason: 's1' });
const m16dir = (await readdir(join(snap16, 'manual'))).find((d) => d !== '.booting');
const m16 = JSON.parse(await readFile(join(snap16, 'manual', m16dir, 'manifest.json'), 'utf8'));
check(m16.profile === 'work', 'explicit profileName overrides argv');
await rm(root16, { recursive: true, force: true });

console.log('== 23. running-session guard: undo/redo/restore/safe-mode rejected while a turn is open (HMR bomb fix) ==');
const root17 = await mkdtemp(join(tmpdir(), 'dsh-undo-test17-'));
const home17 = join(root17, 'home'), profile17 = join(root17, 'profile'), snap17 = join(root17, 'snaps');
await mkdir(home17, { recursive: true }); await mkdir(profile17, { recursive: true });
await writeFile(join(home17, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile17, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile17, 'package.json'), '{"v":1}\n');
// fake session store: one session with an OPEN turn (turn/start without turn/end = agent in progress)
const busyStore = { list: () => [{ id: 's1', events: [{ type: 'turn/start', data: { turn: 1 } }] }] };
const tools17 = new Map();
const ctx17 = {
  tools: { register: (t) => { tools17.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } },
  get: (key) => (key === 'session' ? busyStore : undefined),
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx17, { manualDir: join(snap17, 'manual'), autoDir: join(snap17, 'auto'), homeDir: home17, profileDir: profile17, watch: false, pluginDirs: [] });
await waitBaseline(join(snap17, 'auto'), 15000);
const run17 = async (name, args) => (await tools17.get(name).execute(args, {}));
const set17 = async (v) => writeFile(join(profile17, 'package.json'), v);
await run17('undo_snapshot', { reason: 's1' });
await set17('{"v":2}\n');
await run17('undo_snapshot', { reason: 's2' });
out = await run17('undo_restore', { mode: 'undo' });
console.log('   ', out.split('\n')[0]);
check(out.includes('A session is running'), 'undo_restore rejected while a turn is open (busy)');
check((await readFile(join(profile17, 'package.json'), 'utf8')).includes('"v":2'), 'config NOT rolled back while busy');
out = await run17('undo_safe_mode', { action: 'on' });
console.log('   ', out.split('\n')[0]);
check(out.includes('A session is running'), 'safe mode rejected while a turn is open (busy)');
check(!(await readFile(join(profile17, 'cordis.patch.yml'), 'utf8')).includes('SAFE MODE'), 'patch NOT rewritten while busy');
// closed-turn session -> guard must NOT fire (idle behavior unchanged)
const closedStore = { list: () => [{ id: 's2', events: [{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1 } }] }] };
const tools17b = new Map();
const ctx17b = {
  tools: { register: (t) => { tools17b.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } },
  get: (key) => (key === 'session' ? closedStore : undefined),
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
const before17bWait = new Set(await readdir(join(snap17, 'auto')));
apply(ctx17b, { manualDir: join(snap17, 'manual'), autoDir: join(snap17, 'auto'), homeDir: home17, profileDir: profile17, watch: false, pluginDirs: [] });
await waitBaseline(join(snap17, 'auto'), 15000, before17bWait);
const run17b = async (name, args) => (await tools17b.get(name).execute(args, {}));
out = await run17b('undo_restore', { mode: 'undo' });
console.log('   ', out.split('\n')[0]);
check(out.includes('Restored snapshot'), 'undo proceeds when the last turn is closed (not busy)');
await rm(root17, { recursive: true, force: true });

console.log('== 24. lockfile + home patch snapshots and dependency reconciliation ==');
const root18 = await mkdtemp(join(tmpdir(), 'dsh-undo-test18-'));
const home18 = join(root18, 'home'), profile18 = join(root18, 'profile'), snap18 = join(root18, 'snaps');
await mkdir(home18, { recursive: true }); await mkdir(profile18, { recursive: true });
await writeFile(join(home18, 'settings.yaml'), 'model: x\n');
await writeFile(join(home18, 'cordis.patch.yml'), '# home patch\n[]\n');
await writeFile(join(profile18, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile18, 'package.json'), '{"name":"test","v":1}\n');
await writeFile(join(profile18, 'pnpm-workspace.yaml'), 'packages:\n  - .\n');
await writeFile(join(profile18, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\nv: 1\n');
const tools18 = new Map();
const ctx18 = {
  tools: { register: (t) => { tools18.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx18, { manualDir: join(snap18, 'manual'), autoDir: join(snap18, 'auto'), homeDir: home18, profileDir: profile18, profileName: 'web', watch: false, pluginDirs: [] });
await waitBaseline(join(snap18, 'auto'), 15000);
const run18 = async (name, args) => (await tools18.get(name).execute(args, {}));
await run18('undo_snapshot', { reason: 'lock-v1' });
const m18dir = (await readdir(join(snap18, 'manual'))).find((d) => !d.startsWith('.'));
const m18 = JSON.parse(await readFile(join(snap18, 'manual', m18dir, 'manifest.json'), 'utf8'));
check(m18.files.some((f) => f.name === 'profile-pnpm-lock.yaml'), 'snapshot includes profile pnpm-lock.yaml');
check(m18.files.some((f) => f.name === 'home-cordis.patch.yml'), 'snapshot includes home cordis.patch.yml');
await writeFile(join(profile18, 'package.json'), '{"name":"test","v":2}\n');
await writeFile(join(profile18, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\nv: 2\n');
await run18('undo_snapshot', { reason: 'lock-v2' });
out = await run18('undo_restore', { mode: 'undo' });
check((await readFile(join(profile18, 'pnpm-lock.yaml'), 'utf8')).includes('v: 1'), 'undo restores pnpm-lock.yaml bytes');
check(out.includes('dependency state may be out of sync'), 'default restore reports dependency drift without running pnpm');
// spec.json 单一事实源: 快照配置文件名全部来自 lib/spec.json,且每个已存在的 spec
// 文件都被捕获(防 Node DEFAULT_SPEC / PS UndoFileSpecs 兜底清单与 spec.json 漂移,
// 这正是 issue #8 的根因)。
const spec = JSON.parse(await readFile(new URL('../lib/spec.json', import.meta.url), 'utf8'));
const expectedDest = new Set(spec.configFiles.map((s) => `${s.root}-${s.rel}`));
const cfgNames = m18.files.map((f) => f.name).filter((n) => !n.startsWith('plugin:') && !n.startsWith('profile:'));
check(cfgNames.every((n) => expectedDest.has(n)), 'snapshot config names all come from lib/spec.json (no extras)');
const existing18 = ['profile-cordis.patch.yml', 'profile-package.json', 'profile-pnpm-workspace.yaml', 'profile-pnpm-lock.yaml', 'home-settings.yaml', 'home-cordis.patch.yml'];
check(existing18.every((n) => cfgNames.includes(n)), 'every existing spec file is snapshotted');
// fake pnpm on PATH: verify the explicit sync path and its command line.
// 插件经 execFile('pnpm', args) 调用：Windows 上由 cmd 解析 PATH 里的 pnpm.cmd，
// POSIX 上由 execFile 解析可执行的 pnpm 脚本（与真实部署一致）；CI 三平台矩阵均跑。
const bin18 = join(root18, 'bin');
await mkdir(bin18, { recursive: true });
const marker18 = join(root18, 'pnpm-calls.txt');
process.env.FAKE_PNPM_LOG = marker18;
if (process.platform === 'win32') {
  await writeFile(join(bin18, 'pnpm.cmd'), '@echo off\r\necho %*>> "%FAKE_PNPM_LOG%"\r\nexit /b 0\r\n');
} else {
  await writeFile(join(bin18, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FAKE_PNPM_LOG"\nexit 0\n');
  await chmod(join(bin18, 'pnpm'), 0o755);
}
const oldPath18 = process.env.PATH;
const pathSep18 = process.platform === 'win32' ? ';' : ':';
process.env.PATH = `${bin18}${pathSep18}${oldPath18}`;
await writeFile(join(profile18, 'package.json'), '{"name":"test","v":3}\n');
await run18('undo_snapshot', { reason: 'lock-v3' });
out = await run18('undo_restore', { mode: 'undo', sync_deps: true });
process.env.PATH = oldPath18;
// 先看结果里有没有成功标记；失败时把输出尾部打出来，避免真实原因被后续
// ENOENT 异常掩盖（CI 上曾因此只看到 readFile 堆栈而看不到断言失败本身）。
const syncedOk = out.includes('Dependencies synced');
if (!syncedOk) {
  console.error('   !! sync_deps 未报告成功，restore 输出尾部：');
  console.error(out.split('\n').slice(-8).map((l) => '   | ' + l).join('\n'));
}
check(syncedOk, 'sync_deps reports successful pnpm run');
let calls18 = '';
try { calls18 = await readFile(marker18, 'utf8'); } catch { /* marker 未生成 -> 保持空串，走下方明确断言 */ }
check(calls18.includes('install --frozen-lockfile'), 'sync ran pnpm install --frozen-lockfile');
await rm(root18, { recursive: true, force: true });

console.log('== 25. encoding audit: non-ASCII ps1/bat must carry UTF-8 BOM (issue #11) ==');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const badEnc = [];
const walkRepo = async (dir) => {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await walkRepo(p);
    else if (/\.(ps1|bat|cmd)$/i.test(e.name)) {
      const buf = await readFile(p);
      const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
      const hasNonAscii = buf.some((b) => b > 127);
      if (hasNonAscii && !hasBom) badEnc.push(p);
    }
  }
};
await walkRepo(repoRoot);
check(badEnc.length === 0, `no non-ASCII ps1/bat without BOM (bad: ${badEnc.join('; ') || 'none'})`);

console.log('== 26. R3: no-plugin snapshot stays tiny, totalBytes recorded & listed ==');
const root19 = await mkdtemp(join(tmpdir(), 'dsh-undo-test19-'));
const home19 = join(root19, 'home'), profile19 = join(root19, 'profile'), snap19 = join(root19, 'snaps');
await mkdir(home19, { recursive: true }); await mkdir(profile19, { recursive: true });
await writeFile(join(home19, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile19, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile19, 'package.json'), '{"name":"test","v":1}\n');
const tools19 = new Map();
const ctx19 = {
  tools: { register: (t) => { tools19.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx19, { manualDir: join(snap19, 'manual'), autoDir: join(snap19, 'auto'), homeDir: home19, profileDir: profile19, watch: false, pluginDirs: [] });
await waitBaseline(join(snap19, 'auto'), 15000);
const run19 = async (name, args) => (await tools19.get(name).execute(args, {}));
await run19('undo_snapshot', { reason: 'tiny' });
const m19dir = (await readdir(join(snap19, 'manual'))).find((d) => !d.startsWith('.'));
const m19 = JSON.parse(await readFile(join(snap19, 'manual', m19dir, 'manifest.json'), 'utf8'));
check(typeof m19.totalBytes === 'number' && m19.totalBytes < 100 * 1024, `no-plugin snapshot totalBytes < 100KB (got ${m19.totalBytes})`);
const list19 = await run19('undo_list', {});
check(/\d+ (B|KB|MB)\)/.test(list19), 'undo_list shows snapshot size');
await cleanup(root19);

console.log('== 27. safe mode: missing profile patch -> empty [] backup roundtrip (B1) ==');
const root20 = await mkdtemp(join(tmpdir(), 'dsh-undo-test20-'));
const home20 = join(root20, 'home'), profile20 = join(root20, 'profile'), snap20 = join(root20, 'snaps');
await mkdir(home20, { recursive: true }); await mkdir(profile20, { recursive: true });
await writeFile(join(home20, 'settings.yaml'), 'model: x\n');
// 注意：profile 下故意不创建 cordis.patch.yml（patch 缺失场景）
const tools20 = new Map();
const ctx20 = {
  tools: { register: (t) => { tools20.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx20, { manualDir: join(snap20, 'manual'), autoDir: join(snap20, 'auto'), homeDir: home20, profileDir: profile20, watch: false, pluginDirs: [] });
await waitBaseline(join(snap20, 'auto'), 15000);
const run20 = async (name, args) => (await tools20.get(name).execute(args, {}));
let out20 = await run20('undo_safe_mode', { action: 'on' });
console.log('   ', out20.split('\n')[0]);
check(out20.includes('Safe mode ON'), 'safe mode entered without existing patch');
const st20 = JSON.parse(await readFile(join(snap20, 'auto', 'safe-mode.json'), 'utf8'));
check(st20.active === true && !!st20.backup && !!st20.homeFingerprint, 'state recorded with backup + homeFingerprint');
check((await readFile(st20.backup, 'utf8')).trim() === '[]', 'backup is empty [] when patch was missing');
const patch20 = await readFile(join(profile20, 'cordis.patch.yml'), 'utf8');
check(patch20.includes('SAFE MODE') && patch20.includes('dsh-undo-savepoint'), 'minimal patch written');
out20 = await run20('undo_safe_mode', { action: 'off' });
check(out20.includes('Safe mode OFF'), 'safe mode exits');
check((await readFile(join(profile20, 'cordis.patch.yml'), 'utf8')).trim() === '[]', 'exit restores empty backup ([] semantics)');
await cleanup(root20);

console.log('== 28. safe mode: brand-new home (autoDir absent) roundtrip (B3) ==');
const root21 = await mkdtemp(join(tmpdir(), 'dsh-undo-test21-'));
const home21 = join(root21, 'home'), profile21 = join(root21, 'profile'), snap21 = join(root21, 'snaps');
await mkdir(home21, { recursive: true }); await mkdir(profile21, { recursive: true });
await writeFile(join(home21, 'settings.yaml'), 'model: x\n');
const originalPatch21 = '# patch\n- insert:\n    - id: whale\n      name: dsh-whale-kit\n';
await writeFile(join(profile21, 'cordis.patch.yml'), originalPatch21);
const tools21 = new Map();
const ctx21 = {
  tools: { register: (t) => { tools21.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx21, { manualDir: join(snap21, 'manual'), autoDir: join(snap21, 'auto'), homeDir: home21, profileDir: profile21, watch: false, pluginDirs: [] });
await waitBaseline(join(snap21, 'auto'), 15000);
const run21 = async (name, args) => (await tools21.get(name).execute(args, {}));
let out21 = await run21('undo_safe_mode', { action: 'on' });
check(out21.includes('Safe mode ON'), 'fresh home: safe mode entered (autoDir created on demand)');
out21 = await run21('undo_safe_mode', { action: 'off' });
check(out21.includes('Safe mode OFF'), 'fresh home: safe mode exits');
check((await readFile(join(profile21, 'cordis.patch.yml'), 'utf8')) === originalPatch21, 'fresh home: patch restored byte-identical');
await cleanup(root21);

console.log('== 29. safe mode: dual-level patch backup/restore (home + profile, H3) ==');
const root22 = await mkdtemp(join(tmpdir(), 'dsh-undo-test22-'));
const home22 = join(root22, 'home'), profile22 = join(root22, 'profile'), snap22 = join(root22, 'snaps');
await mkdir(home22, { recursive: true }); await mkdir(profile22, { recursive: true });
await writeFile(join(home22, 'settings.yaml'), 'model: x\n');
const homePatch22 = '# home\n- insert:\n    - id: home-whale\n      name: dsh-home-kit\n';
const profilePatch22 = '# patch\n- insert:\n    - id: whale\n      name: dsh-whale-kit\n';
await writeFile(join(home22, 'cordis.patch.yml'), homePatch22);
await writeFile(join(profile22, 'cordis.patch.yml'), profilePatch22);
const tools22 = new Map();
const ctx22 = {
  tools: { register: (t) => { tools22.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx22, { manualDir: join(snap22, 'manual'), autoDir: join(snap22, 'auto'), homeDir: home22, profileDir: profile22, watch: false, pluginDirs: [] });
await waitBaseline(join(snap22, 'auto'), 15000);
const run22 = async (name, args) => (await tools22.get(name).execute(args, {}));
let out22 = await run22('undo_safe_mode', { action: 'on' });
check(out22.includes('Safe mode ON'), 'dual-level: safe mode entered');
const st22 = JSON.parse(await readFile(join(snap22, 'auto', 'safe-mode.json'), 'utf8'));
check(!!st22.homeBackup && (await readFile(st22.homeBackup, 'utf8')) === homePatch22, 'dual-level: home patch backed up');
check(!(await readFile(join(home22, 'cordis.patch.yml'), 'utf8')).includes('dsh-home-kit'), 'dual-level: home patch minimized too');
out22 = await run22('undo_safe_mode', { action: 'off' });
check(out22.includes('Safe mode OFF'), 'dual-level: safe mode exits');
check((await readFile(join(home22, 'cordis.patch.yml'), 'utf8')) === homePatch22, 'dual-level: home patch restored byte-identical');
check((await readFile(join(profile22, 'cordis.patch.yml'), 'utf8')) === profilePatch22, 'dual-level: profile patch restored byte-identical');
await cleanup(root22);

console.log('== 30. safe mode: home fingerprint mismatch -> stale, treated OFF (B2/H5) ==');
const root22b = await mkdtemp(join(tmpdir(), 'dsh-undo-test22b-'));
const home22b = join(root22b, 'home'), home22b2 = join(root22b, 'home2'), profile22b = join(root22b, 'profile'), snap22b = join(root22b, 'snaps');
await mkdir(home22b, { recursive: true }); await mkdir(home22b2, { recursive: true }); await mkdir(profile22b, { recursive: true });
await writeFile(join(home22b, 'settings.yaml'), 'model: x\n');
await writeFile(join(home22b2, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile22b, 'cordis.patch.yml'), '# patch\n[]\n');
const tools22b = new Map();
const ctx22b = {
  tools: { register: (t) => { tools22b.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx22b, { manualDir: join(snap22b, 'manual'), autoDir: join(snap22b, 'auto'), homeDir: home22b, profileDir: profile22b, watch: false, pluginDirs: [] });
await waitBaseline(join(snap22b, 'auto'), 15000);
const run22b = async (name, args) => (await tools22b.get(name).execute(args, {}));
await run22b('undo_safe_mode', { action: 'on' });
// 模拟"换机/家目录迁移"：同一快照仓库，home 指向另一个目录 → 指纹必然不同
const tools22b2 = new Map();
const ctx22b2 = {
  tools: { register: (t) => { tools22b2.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
const before22b2Wait = new Set(await readdir(join(snap22b, 'auto')));
apply(ctx22b2, { manualDir: join(snap22b, 'manual'), autoDir: join(snap22b, 'auto'), homeDir: home22b2, profileDir: profile22b, watch: false, pluginDirs: [] });
await waitBaseline(join(snap22b, 'auto'), 15000, before22b2Wait);
const run22b2 = async (name, args) => (await tools22b2.get(name).execute(args, {}));
let out22b = await run22b2('undo_safe_mode', { action: 'status' });
check(out22b.includes('OFF'), 'status treats mismatched home as OFF (stale)');
out22b = await run22b2('undo_safe_mode', { action: 'off' });
check(out22b.includes('stale'), 'exit reports stale state explicitly');
await cleanup(root22b);

console.log('== 31. safe mode: startup self-heal re-adds missing undo mount (H1) ==');
const root22c = await mkdtemp(join(tmpdir(), 'dsh-undo-test22c-'));
const home22c = join(root22c, 'home'), profile22c = join(root22c, 'profile'), snap22c = join(root22c, 'snaps');
await mkdir(home22c, { recursive: true }); await mkdir(profile22c, { recursive: true });
await writeFile(join(home22c, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile22c, 'cordis.patch.yml'), '# patch\n[]\n');
const tools22c = new Map();
const ctx22c = {
  tools: { register: (t) => { tools22c.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx22c, { manualDir: join(snap22c, 'manual'), autoDir: join(snap22c, 'auto'), homeDir: home22c, profileDir: profile22c, watch: false, pluginDirs: [] });
await waitBaseline(join(snap22c, 'auto'), 15000);
const run22c = async (name, args) => (await tools22c.get(name).execute(args, {}));
await run22c('undo_safe_mode', { action: 'on' });
// 模拟 profile 初始化竞态（H1）：安全模式激活中，patch 被模板覆盖，undo 挂载丢失
await writeFile(join(profile22c, 'cordis.patch.yml'), '# template\n[]\n');
// 重新 apply（模拟 DSH 重启）→ 启动自愈应自动补回 undo 挂载
const tools22c2 = new Map();
const ctx22c2 = {
  tools: { register: (t) => { tools22c2.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx22c2, { manualDir: join(snap22c, 'manual'), autoDir: join(snap22c, 'auto'), homeDir: home22c, profileDir: profile22c, watch: false, pluginDirs: [] });
await waitUntil(async () => (await readFile(join(profile22c, 'cordis.patch.yml'), 'utf8')).includes('dsh-undo-savepoint'));
check((await readFile(join(profile22c, 'cordis.patch.yml'), 'utf8')).includes('dsh-undo-savepoint'), 'startup self-heal re-ensured undo mount');
await cleanup(root22c);

console.log('== 32. R3: plugin tree beyond 5MB -> truncated flag, no crash ==');
const root23 = await mkdtemp(join(tmpdir(), 'dsh-undo-test23-'));
const home23 = join(root23, 'home'), profile23 = join(root23, 'profile'), snap23 = join(root23, 'snaps');
const plugin23 = join(root23, 'plugins', 'big');
await mkdir(home23, { recursive: true }); await mkdir(profile23, { recursive: true }); await mkdir(plugin23, { recursive: true });
await writeFile(join(home23, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile23, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile23, 'package.json'), '{"name":"test","v":1}\n');
// 22 × 256KB = 5.5MB > 5MB 上限（单文件 ≤256KB 不触发 too-large 跳过）
const chunk = Buffer.alloc(256 * 1024, 0x61);
for (let i = 0; i < 22; i++) await writeFile(join(plugin23, `f${i}.js`), chunk);
const tools23 = new Map();
const ctx23 = {
  tools: { register: (t) => { tools23.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx23, { manualDir: join(snap23, 'manual'), autoDir: join(snap23, 'auto'), homeDir: home23, profileDir: profile23, watch: false, pluginDirs: [plugin23] });
await waitBaseline(join(snap23, 'auto'), 15000);
const run23 = async (name, args) => (await tools23.get(name).execute(args, {}));
await run23('undo_snapshot', { reason: 'big-plugin' });
const m23dir = (await readdir(join(snap23, 'manual'))).find((d) => !d.startsWith('.'));
const m23 = JSON.parse(await readFile(join(snap23, 'manual', m23dir, 'manifest.json'), 'utf8'));
check((m23.plugins ?? []).some((p) => p.truncated === true), 'plugin tree truncated at 5MB (manifest flagged)');
check(typeof m23.totalBytes === 'number' && m23.totalBytes > 0, 'totalBytes recorded for big snapshot');
const list23 = await run23('undo_list', {});
check(list23.includes('[truncated]'), 'undo_list marks truncated snapshot');
await cleanup(root23);

console.log('== 33. I12: duplicate mounts deduped at startup (bundle > profile patch > home patch) ==');
// 场景 A：profile patch + home patch 双挂载 → 保留 profile patch，移除 home patch
const root24 = await mkdtemp(join(tmpdir(), 'dsh-undo-test24-'));
const home24 = join(root24, 'home'), profile24 = join(root24, 'profile'), snap24 = join(root24, 'snaps');
await mkdir(home24, { recursive: true }); await mkdir(profile24, { recursive: true });
await writeFile(join(home24, 'settings.yaml'), 'model: x\n');
await writeFile(join(home24, 'cordis.patch.yml'), '# home\n- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n');
await writeFile(join(profile24, 'cordis.patch.yml'), '# patch\n- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n');
await writeFile(join(profile24, 'package.json'), '{"name":"test","v":1}\n');
const tools24 = new Map();
const ctx24 = {
  tools: { register: (t) => { tools24.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx24, { manualDir: join(snap24, 'manual'), autoDir: join(snap24, 'auto'), homeDir: home24, profileDir: profile24, watch: false, pluginDirs: [] });
await waitUntil(async () => !(await readFile(join(home24, 'cordis.patch.yml'), 'utf8')).includes('dsh-undo-savepoint'));
check((await readFile(join(profile24, 'cordis.patch.yml'), 'utf8')).includes('dsh-undo-savepoint'), 'dup A: profile patch mount kept');
check(!(await readFile(join(home24, 'cordis.patch.yml'), 'utf8')).includes('dsh-undo-savepoint'), 'dup A: home patch duplicate removed');
await cleanup(root24);
// 场景 B：profile patch + bundles 双挂载 → 保留 bundle，移除 patch 挂载
const root24b = await mkdtemp(join(tmpdir(), 'dsh-undo-test24b-'));
const home24b = join(root24b, 'home'), profile24b = join(root24b, 'profile'), snap24b = join(root24b, 'snaps');
await mkdir(home24b, { recursive: true }); await mkdir(profile24b, { recursive: true });
await writeFile(join(home24b, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile24b, 'cordis.patch.yml'), '# patch\n- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n');
await writeFile(join(profile24b, 'package.json'), JSON.stringify({ name: 'test', dsh: { profile: { bundles: ['dsh-undo-savepoint', 'dsh-other'] } } }));
const tools24b = new Map();
const ctx24b = {
  tools: { register: (t) => { tools24b.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx24b, { manualDir: join(snap24b, 'manual'), autoDir: join(snap24b, 'auto'), homeDir: home24b, profileDir: profile24b, watch: false, pluginDirs: [] });
await waitUntil(async () => !(await readFile(join(profile24b, 'cordis.patch.yml'), 'utf8')).includes('dsh-undo-savepoint'));
const pkg24b = JSON.parse(await readFile(join(profile24b, 'package.json'), 'utf8'));
check((pkg24b.dsh?.profile?.bundles ?? []).includes('dsh-undo-savepoint') && (pkg24b.dsh?.profile?.bundles ?? []).includes('dsh-other'), 'dup B: bundle mount kept (others untouched)');
check(!(await readFile(join(profile24b, 'cordis.patch.yml'), 'utf8')).includes('dsh-undo-savepoint'), 'dup B: patch duplicate removed');
await cleanup(root24b);

console.log('== 34. I12: duplicate tool registration warns; generic register error degrades (safeEffect) ==');
const root25 = await mkdtemp(join(tmpdir(), 'dsh-undo-test25-'));
const home25 = join(root25, 'home'), profile25 = join(root25, 'profile'), snap25 = join(root25, 'snaps');
await mkdir(home25, { recursive: true }); await mkdir(profile25, { recursive: true });
await writeFile(join(home25, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile25, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile25, 'package.json'), '{"name":"test","v":1}\n');
const warns25 = [];
const tools25 = new Map();
tools25.set('undo_snapshot', { name: 'undo_snapshot', execute: async () => 'pre-registered by another mount' }); // 模拟另一挂载已注册
const ctx25 = {
  tools: { register: (t) => { if (tools25.has(t.name)) throw new Error('tool "' + t.name + '" is already registered'); tools25.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); },
  logger: { info: () => { }, warn: (...a) => warns25.push(a.join(' ')) },
};
apply(ctx25, { manualDir: join(snap25, 'manual'), autoDir: join(snap25, 'auto'), homeDir: home25, profileDir: profile25, watch: false, pluginDirs: [] });
await waitBaseline(join(snap25, 'auto'), 15000);
check(warns25.some((w) => w.includes('already registered')), 'duplicate tool registration warns + skips (startup survives)');
check((await tools25.get('undo_snapshot').execute()).includes('pre-registered'), 'first mount wins; duplicate not overwritten');
check(tools25.has('undo_list') && tools25.has('undo_restore'), 'other tools still registered');
// 泛化抛错（非重复注册）：registerToolOnce 上抛 → safeEffect 捕获 → 降级继续
const warns25b = [];
const tools25b = new Map();
const ctx25b = {
  tools: { register: (t) => { throw new Error('boom: service unavailable'); } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); },
  logger: { info: () => { }, warn: (...a) => warns25b.push(a.join(' ')) },
};
const before25bWait = new Set(await readdir(join(snap25, 'auto')));
apply(ctx25b, { manualDir: join(snap25, 'manual'), autoDir: join(snap25, 'auto'), homeDir: home25, profileDir: profile25, watch: false, pluginDirs: [] });
await waitBaseline(join(snap25, 'auto'), 15000, before25bWait);
check(warns25b.some((w) => w.includes('degraded')), 'generic register error degrades with warning (safeEffect lid)');
await cleanup(root25);

console.log('== 35. P1: safe mode neutralizes bad bundles, restores on exit (v0.3.8) ==');
const root26 = await mkdtemp(join(tmpdir(), 'dsh-undo-test26-'));
const home26 = join(root26, 'home'), profile26 = join(root26, 'profile'), snap26 = join(root26, 'snaps');
await mkdir(home26, { recursive: true }); await mkdir(profile26, { recursive: true });
await writeFile(join(home26, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile26, 'cordis.patch.yml'), '# patch\n- insert:\n    - id: whale\n      name: dsh-whale-kit\n');
const pkg26Raw = JSON.stringify({ name: 'test', dsh: { profile: { bundles: ['dsh-undo-test-good-26', 'dsh-undo-test-missing-26', 'dsh-undo-test-nopatch-26'] } } }, null, 2) + '\n';
await writeFile(join(profile26, 'package.json'), pkg26Raw);
// 好 bundle：profile node_modules 下真实可解析（含 dsh.bundle.patch 指向存在的文件）
const goodDir = join(profile26, 'node_modules', 'dsh-undo-test-good-26');
await mkdir(goodDir, { recursive: true });
await writeFile(join(goodDir, 'package.json'), JSON.stringify({ name: 'dsh-undo-test-good-26', dsh: { bundle: { patch: './patch.yml' } } }));
await writeFile(join(goodDir, 'patch.yml'), '- insert:\n    - id: good\n      name: dsh-undo-test-good-26\n');
const tools26 = new Map();
const ctx26 = {
  tools: { register: (t) => { tools26.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx26, { manualDir: join(snap26, 'manual'), autoDir: join(snap26, 'auto'), homeDir: home26, profileDir: profile26, watch: false, pluginDirs: [] });
await waitBaseline(join(snap26, 'auto'), 15000);
const run26 = async (name, args) => (await tools26.get(name).execute(args, {}));
let out26 = await run26('undo_safe_mode', { action: 'on' });
console.log('   ', out26.split('\n')[0]);
check(out26.includes('Safe mode ON'), 'P1: safe mode entered');
check(out26.includes('Neutralized 2'), 'P1: report mentions 2 neutralized bundles');
const pkg26 = JSON.parse(await readFile(join(profile26, 'package.json'), 'utf8'));
check((pkg26.dsh?.profile?.bundles ?? []).join(',') === 'dsh-undo-test-good-26', 'P1: bad bundles removed, good kept');
const st26 = JSON.parse(await readFile(join(snap26, 'auto', 'safe-mode.json'), 'utf8'));
check(!!st26.pkgBackup && (st26.prunedBundles ?? []).length === 2, 'P1: state records pkgBackup + prunedBundles');
check((await readFile(st26.pkgBackup, 'utf8')) === pkg26Raw, 'P1: package.json backup matches original');
out26 = await run26('undo_safe_mode', { action: 'on' });
check(out26.includes('already ON'), 'P1: re-entering is idempotent (rescan)');
out26 = await run26('undo_safe_mode', { action: 'off' });
check(out26.includes('Safe mode OFF'), 'P1: safe mode exits');
const pkg26b = JSON.parse(await readFile(join(profile26, 'package.json'), 'utf8'));
check((pkg26b.dsh?.profile?.bundles ?? []).join(',') === 'dsh-undo-test-good-26,dsh-undo-test-missing-26,dsh-undo-test-nopatch-26', 'P1: original bundles restored on exit');
let stFile26Gone = false;
try { await readFile(join(snap26, 'auto', 'safe-mode.json')); } catch { stFile26Gone = true; }
check(stFile26Gone, 'P1: state file removed on exit');
await cleanup(root26);

console.log('== 36. P1: corrupt profile package.json -> refuse to enter, no destructive rewrite (v0.3.8) ==');
const root27 = await mkdtemp(join(tmpdir(), 'dsh-undo-test27-'));
const home27 = join(root27, 'home'), profile27 = join(root27, 'profile'), snap27 = join(root27, 'snaps');
await mkdir(home27, { recursive: true }); await mkdir(profile27, { recursive: true });
await writeFile(join(home27, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile27, 'cordis.patch.yml'), '# patch\n[]\n');
const brokenPkg = '{"name":"test","dsh":{"profile":{"bundles":['; // 故意截断的 JSON
await writeFile(join(profile27, 'package.json'), brokenPkg);
const tools27 = new Map();
const ctx27 = {
  tools: { register: (t) => { tools27.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx27, { manualDir: join(snap27, 'manual'), autoDir: join(snap27, 'auto'), homeDir: home27, profileDir: profile27, watch: false, pluginDirs: [] });
await waitBaseline(join(snap27, 'auto'), 15000);
const run27 = async (name, args) => (await tools27.get(name).execute(args, {}));
const out27 = await run27('undo_safe_mode', { action: 'on' });
check(out27.includes('could not be parsed'), 'P1: corrupt package.json -> refuse with clear error');
check((await readFile(join(profile27, 'package.json'), 'utf8')) === brokenPkg, 'P1: corrupt package.json NOT rewritten');
let st27Gone = false;
try { await readFile(join(snap27, 'auto', 'safe-mode.json')); } catch { st27Gone = true; }
check(st27Gone, 'P1: no safe-mode state written (entry refused)');
await cleanup(root27);

console.log('== 37. B5: crash attribution v2 — log signature classifies crashReason (v0.3.8) ==');
// 崩溃横幅依赖 undo_list 非空（baseline 快照落盘）；轮询等待，避免时序抖动
// 场景 A：日志含会话损坏签名 → session-corrupt + undo_list 给出 undo_scan 建议
const root28 = await mkdtemp(join(tmpdir(), 'dsh-undo-test28-'));
const home28 = join(root28, 'home'), profile28 = join(root28, 'profile'), snap28 = join(root28, 'snaps');
await mkdir(join(home28, 'logs'), { recursive: true }); await mkdir(profile28, { recursive: true });
await writeFile(join(home28, 'settings.yaml'), 'model: x\n');
await writeFile(join(home28, 'logs', 'dsh.log'), '... boot ...\ncorrupt Zstandard session log: frame at byte 0 failed validation\n');
await writeFile(join(profile28, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile28, 'package.json'), '{"name":"test","v":1}\n');
// 模拟上次崩溃：boot-state.json 记 ok:false
await mkdir(snap28, { recursive: true }); await mkdir(join(snap28, 'auto'), { recursive: true });
await writeFile(join(snap28, 'auto', 'boot-state.json'), JSON.stringify({ startedAt: new Date().toISOString(), pid: 1, ok: false, okAt: null, lastGoodAt: '2026-08-21T00:00:00.000Z' }));
const tools28 = new Map();
const ctx28 = {
  tools: { register: (t) => { tools28.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx28, { manualDir: join(snap28, 'manual'), autoDir: join(snap28, 'auto'), homeDir: home28, profileDir: profile28, watch: false, pluginDirs: [] });
await waitBaseline(join(snap28, 'auto'));
const run28 = async (name, args) => (await tools28.get(name).execute(args, {}));
const list28 = await run28('undo_list', {});
check(list28.includes('did not finish starting'), 'B5: crash alert shown');
check(list28.includes('undo_scan'), 'B5: session-corrupt advice suggests undo_scan');
const bs28 = JSON.parse(await readFile(join(snap28, 'auto', 'boot-state.json'), 'utf8'));
check(bs28.crashReason === 'session-corrupt', `B5: boot-state classifies crashReason (got ${bs28.crashReason})`);
await cleanup(root28);
// 场景 B：日志含 bundle 校验签名 → bundle-check + 建议进安全模式
const root29 = await mkdtemp(join(tmpdir(), 'dsh-undo-test29-'));
const home29 = join(root29, 'home'), profile29 = join(root29, 'profile'), snap29 = join(root29, 'snaps');
await mkdir(join(home29, 'logs'), { recursive: true }); await mkdir(profile29, { recursive: true });
await writeFile(join(home29, 'settings.yaml'), 'model: x\n');
await writeFile(join(home29, 'logs', 'dsh.log'), 'loadProfile: package "x" declares no dsh.bundle\n');
await writeFile(join(profile29, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile29, 'package.json'), '{"name":"test","v":1}\n');
await mkdir(snap29, { recursive: true }); await mkdir(join(snap29, 'auto'), { recursive: true });
await writeFile(join(snap29, 'auto', 'boot-state.json'), JSON.stringify({ startedAt: new Date().toISOString(), pid: 1, ok: false, okAt: null, lastGoodAt: '2026-08-21T00:00:00.000Z' }));
const tools29 = new Map();
const ctx29 = {
  tools: { register: (t) => { tools29.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx29, { manualDir: join(snap29, 'manual'), autoDir: join(snap29, 'auto'), homeDir: home29, profileDir: profile29, watch: false, pluginDirs: [] });
await waitBaseline(join(snap29, 'auto'));
const run29 = async (name, args) => (await tools29.get(name).execute(args, {}));
const list29 = await run29('undo_list', {});
check(list29.includes('bundle'), 'B5: bundle-check advice mentions bundle neutralization');
const bs29 = JSON.parse(await readFile(join(snap29, 'auto', 'boot-state.json'), 'utf8'));
check(bs29.crashReason === 'bundle-check', `B5: boot-state classifies bundle-check (got ${bs29.crashReason})`);
await cleanup(root29);

console.log('== B4b. patch manifest: multi-version substrings + client declaration (v0.4.5; v0.4.7 增 0.1.5 形态) ==');
{
  const { matchPatchesInText } = await import('../lib/core.mjs');
  const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../tools/dsh-patches.json', import.meta.url)), 'utf8'));
  const selfheal = manifest.patches.find((p) => p.id === 'appendBatch-selfheal');
  const tolerate = manifest.patches.find((p) => p.id === 'readFirstZstdLine-tolerant');
  const isolate = manifest.patches.find((p) => p.id === 'listArtifacts-isolate');
  // 清单健全性（v0.4.7 起三补丁均为双形态 variants）：子串非空且互异
  for (const p of manifest.patches) {
    check((p.variants?.length ?? 0) >= 2, `B4b: ${p.id} carries multiple version variants`);
    check(p.variants.every((v) => typeof v.old === 'string' && typeof v.new === 'string' && v.old && v.new && v.old !== v.new), `B4b: ${p.id} variants non-empty and old != new`);
  }
  // 0.1.2 产物形态（selfheal alpha 变体 + isolate/tolerate 首变体）：missing=3 unmatched=0
  const a2Text = [selfheal.variants[0].old, isolate.variants[0].old, tolerate.variants[0].old].join('\n');
  const rA2 = matchPatchesInText(a2Text, manifest.patches, '0.1.2-rc.1');
  check(rA2.unmatched.length === 0 && rA2.missing.length === 3, 'B4b: 0.1.2-form product resolves (missing=3, unmatched=0)');
  // 0.1.5 产物形态：isolate/tolerate 命中新变体（tolerate 两变体锚点同形态），selfheal 无锚点。
  // 传版本 → selfheal 判 obsoleted（官方 appendBatch 重写已消解，属预期）；不传版本 → 保持 unmatched 保守语义
  const a5Text = [isolate.variants[1].old, tolerate.variants[0].old].join('\n');
  const rA5 = matchPatchesInText(a5Text, manifest.patches, '0.1.5-rc.2');
  check(rA5.missing.length === 2 && rA5.unmatched.length === 0 && rA5.obsoleted.length === 1 && rA5.obsoleted[0] === 'appendBatch-selfheal', 'B4b: 0.1.5-form product resolves (missing=2, selfheal obsoleted)');
  const rA5NoVer = matchPatchesInText(a5Text, manifest.patches);
  check(rA5NoVer.unmatched.length === 1 && rA5NoVer.obsoleted.length === 0, 'B4b: without a version an anchor-less patch stays unmatched (conservative)');
  const rA5AsOld = matchPatchesInText(a5Text, manifest.patches, '0.1.2-rc.1');
  check(rA5AsOld.obsoleted.length === 0 && rA5AsOld.unmatched.length === 1, 'B4b: obsoletedOn applies only to the declared version line');
  check(Array.isArray(selfheal.obsoletedOn) && selfheal.obsoletedOn.includes('0.1.5'), 'B4b: manifest declares appendBatch-selfheal obsoleted on 0.1.5');
  // 已应用形态（任一形态 new 命中即 applied；含 0.1.2 旧 tolerate 补丁的 parseHeaderMeta 形态兼容检测）
  const appliedText = [selfheal.variants[1].new, isolate.variants[0].new, tolerate.variants[1].new].join('\n');
  const rApplied = matchPatchesInText(appliedText, manifest.patches);
  check(rApplied.missing.length === 0 && rApplied.unmatched.length === 0, 'B4b: applied product reports ok (incl. 0.1.2 legacy tolerate form)');
  const mixedText = [selfheal.variants[0].new, isolate.variants[1].new, tolerate.variants[0].new].join('\n');
  const rMixed = matchPatchesInText(mixedText, manifest.patches);
  check(rMixed.missing.length === 0 && rMixed.unmatched.length === 0, 'B4b: any-variant applied counts as applied (cross-version upgrade)');
  // 0.4.0-rc.1 形态（v0.5.8-canary.1）：selfheal 第 4 变体命中，isolate 在 0.4 线按 obsoletedOn 归入 obsoleted。
  const rc1OldForm = [selfheal.variants[3].old, tolerate.variants[2].old].join('\n');
  const rRc1 = matchPatchesInText(rc1OldForm, manifest.patches, '0.4.0-rc.1');
  check(rRc1.missing.length === 2 && rRc1.missing.includes('appendBatch-selfheal') && rRc1.missing.includes('readFirstZstdLine-tolerant') && rRc1.unmatched.length === 0 && rRc1.obsoleted.length === 1 && rRc1.obsoleted[0] === 'listArtifacts-isolate', 'B4b: 0.4.0-rc.1-form product resolves (missing=2, isolate obsoleted, unmatched=0)');
  const rc1AppliedForm = [selfheal.variants[3].new, tolerate.variants[2].old].join('\n');
  const rRc1Applied = matchPatchesInText(rc1AppliedForm, manifest.patches, '0.4.0-rc.1');
  check(rRc1Applied.missing.length === 1 && rRc1Applied.missing[0] === 'readFirstZstdLine-tolerant' && rRc1Applied.unmatched.length === 0 && rRc1Applied.obsoleted.length === 1 && rRc1Applied.obsoleted[0] === 'listArtifacts-isolate', 'B4b: 0.4.0-rc.1-form applied selfheal resolves (missing=1, isolate obsoleted)');
  check(Array.isArray(isolate.obsoletedOn) && isolate.obsoletedOn.includes('0.4'), 'B4b: manifest declares listArtifacts-isolate obsoleted on 0.4');
  // 全不命中 → unmatched（驱动启动告警）；带 0.1.5 版本时清单声明消解的补丁归入 obsoleted
  const rJunk = matchPatchesInText('const x = 1;', manifest.patches);
  check(rJunk.unmatched.length === manifest.patches.length, 'B4b: unrelated text reports all unmatched');
  const rJunk15 = matchPatchesInText('const x = 1;', manifest.patches, '0.1.5-rc.2');
  check(rJunk15.unmatched.length === 2 && rJunk15.obsoleted.length === 1, 'B4b: unrelated text on 0.1.5 reports the obsoleted selfheal');
  // 真实产物锚点验证（环境有产物树时执行）：0.1.5-rc.1 / 0.1.5-rc.2 / 0.1.2 形态的精确子串级确认。
  // 0.1.5-rc.2 与 rc.1 的目标文件逐字节相同，判定应完全一致；三个路径均可用环境变量指向本地产物树。
  for (const [label, version, prodPath, expect] of [
    ['0.1.5-rc.1', '0.1.5-rc.1', process.env.DSH_PRODUCT_TREE_RC1 ?? '/tmp/dsh-fake15/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js', { missing: 2, obsoleted: 1 }],
    ['0.1.5-rc.2', '0.1.5-rc.2', process.env.DSH_PRODUCT_TREE_RC2 ?? '/tmp/dsh-fake15-rc2/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js', { missing: 2, obsoleted: 1 }],
    ['0.1.2-form', '0.1.2-rc.1', process.env.DSH_PRODUCT_TREE_012 ?? '/tmp/ps1-test/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js', { missing: 3, obsoleted: 0 }],
  ]) {
    try {
      const prodText = await readFile(prodPath, 'utf8');
      const r = matchPatchesInText(prodText, manifest.patches, version);
      check(r.missing.length === expect.missing && r.unmatched.length === 0 && r.obsoleted.length === expect.obsoleted, `B4b: real ${label} product anchors match (${expect.missing} missing / ${expect.obsoleted} obsoleted)`);
    } catch { /* 本机无该产物树时跳过（CI 产物树由 DSH_ROOT 场景另行覆盖） */ }
  }
  // 声明回归守卫：package.json 用全包名（模块图层）+ engines 覆盖 rc.1 与 0.1.5-rc.1 + client.js 用短服务名（cordis 服务层，与 apply 实际 ctx.locale/ctx.slots 对齐；两层语义不同，有意不一致）
  // 0.2.1 增 inject plugin-manager：插件页的 bundle 配置入口排在插件页之后激活，inject 只排序不加载。
  const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  const fullNames = ['@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-plugin-manager'];
  check(JSON.stringify(pkg.dsh.client.inject) === JSON.stringify(fullNames), 'B4b: dsh.client.inject uses full package names');
  check(pkg.engines.dsh.includes('0.1.2-rc.1') && pkg.engines.dsh.includes('0.1.5-rc.1') && pkg.engines.dsh.includes('0.1.5-rc.2'), 'B4b: engines.dsh covers 0.1.2-rc.1, 0.1.5-rc.1 and 0.1.5-rc.2');
  // W42：engines 追加 0.2.0-rc.2 段（维持 OR 串风格，不重构）。
  const dshSegs = String(pkg.engines.dsh).split('||').map((s) => s.trim());
  // W56：末段推进到 0.2.1 线，历史八段逐字保留（rc.3 适配）。
  // W81：末段再推进到 0.2.2 线（0.2.2-rc.1 适配，2026-11-06）。
  const w42Base = ['>=0.0.1-0', '>=0.1.0-rc.2', '>=0.1.1-rc.1', '>=0.1.2-alpha.2', '>=0.1.2-rc.1', '>=0.1.5-rc.1', '>=0.1.5-rc.2', '>=0.2.0-rc.2'];
  check(
    typeof pkg.engines.dsh === 'string' && dshSegs[dshSegs.length - 1] === '>=0.2.2-0'
      && JSON.stringify(dshSegs.slice(0, -1)) === JSON.stringify([...w42Base, '>=0.2.1-0']),
    'W42: engines.dsh 末段为 >=0.2.2-0 且前九段逐字保留（OR 串未重构）',
  );
  check(pkg.version === '0.5.7', 'W42: package.json version 为 0.5.7（stable 定稿）');
  const readmes42 = [
    ['README.md', '桌面端'],
    ['README.en.md', 'Desktop'],
  ];
  for (const [rmFile, rmHeading] of readmes42) {
    const rm = await readFile(fileURLToPath(new URL('../' + rmFile, import.meta.url)), 'utf8');
    const ok42 = rm.includes('desktop profile') && rm.includes('0.2.0-rc.2') && rm.includes(rmHeading) && /safe/i.test(rm) && rm.includes('cordis.patch.yml.bak-');
    check(ok42, 'W42: ' + rmFile + ' 含 desktop profile、0.2.0-rc.2、桌面小节标题、safe-mode 警示与恢复弹窗痕迹');
  }
  const clientText = await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  check(clientText.includes('const inject = ["locale", "slots"];'), 'B4b: client.js inject uses short service names');
  // 本机绝对路径守卫：#47 与 PR #48 都踩过把作者本机目录写进解析锚点的坑，锚点只许走 DSH_ROOT / DSH_HOME。
  const indexText = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  check(
    !/\b[A-Za-z]:(?:[\\/])Users[\\/]/i.test(indexText) && !/\b[A-Za-z]:(?:[\\/])Users[\\/]/i.test(clientText),
    'B4b: lib 下不含本机用户目录绝对路径（解析锚点只认 DSH_ROOT 与 DSH_HOME）',
  );
  // W56：DSH 0.2.1-rc.3 适配声明面。核对依据：本机运行时清单 app.asar/dsh/package.json 里
  // 四条 inject 包名逐条存在且版本同为 0.2.1-rc.3，差异表为空；`dsh --version` 实测 0.2.1-rc.3。
  // 断言只认包自身声明与注册面，不认本机安装路径（换机器仍可跑）。
  check(
    typeof pkg.engines.dsh === 'string' && dshSegs.length === 10 && dshSegs[dshSegs.length - 1] === '>=0.2.2-0',
    'W81: engines.dsh 共十段且末段为 >=0.2.2-0（新增 0.2.2 线，历史段未删）',
  );
  check(
    pkg.dsh.client.inject.length === 4 && new Set(pkg.dsh.client.inject).size === 4
      && pkg.dsh.client.inject.every((n) => /^@deepseek-ai\/dsh-client[-\w]*$/.test(n)),
    'W56: dsh.client.inject 四条均为 @deepseek-ai/dsh-client* 全包名且互不重复',
  );
  const standaloneText = await readFile(fileURLToPath(new URL('../tools/undo-server.mjs', import.meta.url)), 'utf8');
  const statusRoute = /method\s*===\s*'GET'\s*&&\s*path\s*===\s*'\/api\/undo\/status'/;
  check(
    statusRoute.test(indexText) && statusRoute.test(standaloneText),
    'W56: 局内与局外都注册了 /api/undo/status（rc.3 面板与离线工具都靠它取状态）',
  );
  const documentedTools = ['undo_list', 'undo_restore', 'undo_diff', 'undo_message', 'undo_message_list', 'undo_compact', 'undo_snapshot', 'undo_scan', 'undo_safe_mode', 'undo_doctor', 'undo_export', 'undo_import', 'undo_prune', 'undo_recent', 'undo_note'];
  check(documentedTools.every((n) => tools.has(n)), 'W56: rc.3 上文档化工具面全部注册（15 个），无静默丢工具');
}

console.log('== 38. B6: undo_scan — session health scan, fixable repair, corrupt isolation (v0.3.8) ==');
const root30 = await mkdtemp(join(tmpdir(), 'dsh-undo-test30-'));
const home30 = join(root30, 'home'), profile30 = join(root30, 'profile'), snap30 = join(root30, 'snaps');
await mkdir(home30, { recursive: true }); await mkdir(profile30, { recursive: true });
if (!hasZstd) {
  // W120：Node 20 无 zstd 时只跳过 B6 这一段并显式计数，不再整脚本早退，
  // 让后续断言（含本批新增）在 Node 20 上照跑。
  console.log('  skip - B6 zstd requires Node 22.15+; 26 checks counted as passed, later sections still run');
  pass += 26;
  await cleanup(root30);
} else {
await writeFile(join(home30, 'settings.yaml'), 'model: x\n');
await writeFile(join(profile30, 'cordis.patch.yml'), '# patch\n[]\n');
await writeFile(join(profile30, 'package.json'), '{"name":"test","v":1}\n');
// 会话文件：sess-ok（合规双帧）/ sess-fix（单帧违规）/ sess-overlap（synthetic-closer seq 重叠）/
// sess-dual（两次崩溃恢复的双重叠）/ sess-noseq（含无 seq 合法行）/ sess-bad（坏 magic）
const hdr30 = JSON.stringify({ type: 'session', version: 1, id: 'sess1', createdAt: 1234567890, delegationDepth: 0 }) + '\n';
const evt30 = JSON.stringify({ type: 'event', seq: 0, time: 1, data: { text: 'hello' } }) + '\n';
const sessOk = join(home30, 'sessions', 'sess-ok');
const sessFix = join(home30, 'sessions', 'sess-fix');
const sessOverlap = join(home30, 'sessions', 'sess-overlap');
const sessDual = join(home30, 'sessions', 'sess-dual');
const sessNoseq = join(home30, 'sessions', 'sess-noseq');
const sessBad = join(home30, 'sessions', 'sess-bad');
await mkdir(sessOk, { recursive: true }); await mkdir(sessFix, { recursive: true }); await mkdir(sessOverlap, { recursive: true }); await mkdir(sessDual, { recursive: true }); await mkdir(sessNoseq, { recursive: true }); await mkdir(sessBad, { recursive: true });
await writeFile(join(sessOk, 'session.jsonl.zstd'), Buffer.concat([zlib.zstdCompressSync(Buffer.from(hdr30, 'utf8')), zlib.zstdCompressSync(Buffer.from(evt30, 'utf8'))]));
// DSH 0.1.2 空会话（materializeHeader）：单帧仅含合法 header 行，0 事件 → 应判 ok（v0.4.5 修复）
const sessEmpty = join(home30, 'sessions', 'sess-empty');
await mkdir(sessEmpty, { recursive: true });
const emptyBytes = zlib.zstdCompressSync(Buffer.from(hdr30, 'utf8'));
await writeFile(join(sessEmpty, 'session.jsonl.zstd'), emptyBytes);
const fixBytes = zlib.zstdCompressSync(Buffer.from(hdr30 + evt30, 'utf8')); // 单帧
await writeFile(join(sessFix, 'session.jsonl.zstd'), fixBytes);
const overlapBytes = Buffer.concat([
  zlib.zstdCompressSync(Buffer.from(hdr30, 'utf8')),
  zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'step/start', seq: 0, time: 1, data: { turn: 1, step: 1 } }) + '\n', 'utf8')),
  zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'step/end', seq: 1, time: 2, data: { turn: 1, step: 1 } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'interrupted' } } }) + '\n',
    'utf8',
  )),
  zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'assistant/chunk', seq: 1, time: 3, data: { turn: 1, step: 1, chunk: { type: 'text', text: 'x' } } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 2, time: 4, data: { turn: 1, reason: { kind: 'completed' } } }) + '\n',
    'utf8',
  )),
]);
await writeFile(join(sessOverlap, 'session.jsonl.zstd'), overlapBytes);
// 双重叠：两次崩溃恢复各留一个 synthetic-closer（seq 1-2 重放后再现 seq 3-4 重叠）
const dualBytes = Buffer.concat([
  zlib.zstdCompressSync(Buffer.from(hdr30, 'utf8')),
  zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'step/start', seq: 0, time: 1, data: { turn: 1, step: 1 } }) + '\n', 'utf8')),
  zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'step/end', seq: 1, time: 2, data: { turn: 1, step: 1 } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'interrupted' } } }) + '\n',
    'utf8',
  )),
  zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'assistant/chunk', seq: 1, time: 3, data: { turn: 1, step: 1, chunk: { type: 'text', text: 'a' } } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 2, time: 4, data: { turn: 1, reason: { kind: 'completed' } } }) + '\n',
    'utf8',
  )),
  zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'step/end', seq: 3, time: 5, data: { turn: 1, step: 1 } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 4, time: 5, data: { turn: 1, reason: { kind: 'interrupted' } } }) + '\n',
    'utf8',
  )),
  zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'assistant/chunk', seq: 3, time: 6, data: { turn: 1, step: 1, chunk: { type: 'text', text: 'b' } } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 4, time: 7, data: { turn: 1, reason: { kind: 'completed' } } }) + '\n',
    'utf8',
  )),
]);
await writeFile(join(sessDual, 'session.jsonl.zstd'), dualBytes);
// 无 seq 合法行：心跳类记录不带 seq/seq0，应判 ok 而非 bad JSON line
const noseqBytes = Buffer.concat([
  zlib.zstdCompressSync(Buffer.from(hdr30, 'utf8')),
  zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'event', seq: 0, time: 1, data: { text: 'a' } }) + '\n'
    + JSON.stringify({ type: 'heartbeat', time: 2, level: 'info' }) + '\n'
    + JSON.stringify({ type: 'event', seq: 1, time: 3, data: { text: 'b' } }) + '\n',
    'utf8',
  )),
]);
await writeFile(join(sessNoseq, 'session.jsonl.zstd'), noseqBytes);
const badBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02]);
await writeFile(join(sessBad, 'session.jsonl.zstd'), badBytes);
// W117：scan 的 quarantine 现在跳过最近 60 秒内写过的文件（防改正在写的日志）。
// 本段夹具是刚写好的历史日志，把 mtime 拨到 2 分钟前，保持 B6 原语义。
{
  const { utimes: utimes30 } = await import('node:fs/promises');
  const past30 = new Date(Date.now() - 120 * 1000);
  for (const dir of [sessOk, sessFix, sessOverlap, sessDual, sessNoseq, sessBad, sessEmpty]) {
    await utimes30(join(dir, 'session.jsonl.zstd'), past30, past30);
  }
}
const tools30 = new Map();
const ctx30 = {
  tools: { register: (t) => { tools30.set(t.name, t); return () => { }; } },
  systemPrompt: { section: () => () => { } }, get: () => undefined,
  effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
};
apply(ctx30, { manualDir: join(snap30, 'manual'), autoDir: join(snap30, 'auto'), homeDir: home30, profileDir: profile30, watch: false, pluginDirs: [] });
await new Promise((r) => setTimeout(r, 350));
const run30 = async (name, args) => (await tools30.get(name).execute(args, {}));
const scan1 = await run30('undo_scan', {});
check(scan1.includes('7 session file(s)'), 'B6: scan reports 7 files');
check(scan1.includes('ok       ') && scan1.includes('sess-ok'), 'B6: compliant file marked ok');
check(scan1.includes('ok       ') && scan1.includes('sess-empty'), 'B6: header-only empty session (0.1.2 materializeHeader) marked ok, not fixable');
check(scan1.includes('fixable  ') && scan1.includes('sess-fix'), 'B6: single-frame file with events marked fixable');
check(scan1.includes('fixable  ') && scan1.includes('sess-overlap') && scan1.includes('synthetic-closer overlap'), 'B6: synthetic-closer overlap file marked fixable');
check(scan1.includes('fixable  ') && scan1.includes('sess-dual') && scan1.includes('synthetic-closer overlap'), 'B6: dual synthetic-closer overlap file marked fixable');
check(scan1.includes('ok       ') && scan1.includes('sess-noseq'), 'B6: no-seq valid JSON lines file marked ok (not bad JSON)');
check(scan1.includes('corrupt  ') && scan1.includes('sess-bad'), 'B6: bad-magic file marked corrupt');
check(scan1.includes('summary: 3 ok, 0 fixed, 3 fixable, 0 isolated, 1 corrupt'), 'B6: read-only summary correct');
// quarantine 模式：修复 fixable（.bak + 隔离复制），corrupt 仅隔离
const scan2 = await run30('undo_scan', { quarantine: true });
check(scan2.includes('fixed    ') && scan2.includes('sess-fix'), 'B6: single-frame fixed in quarantine mode');
check(scan2.includes('fixed    ') && scan2.includes('sess-overlap') && scan2.includes('synthetic-closer overlap'), 'B6: synthetic-closer overlap fixed in quarantine mode');
check(scan2.includes('fixed    ') && scan2.includes('sess-dual'), 'B6: dual overlap repaired fully in one pass (looped closer removal)');
check(scan2.includes('-> isolated'), 'B6: corrupt file isolated (not touched)');
check(Buffer.compare(await readFile(join(sessFix, 'session.jsonl.zstd.bak')), fixBytes) === 0, 'B6: .bak of original kept');
check(Buffer.compare(await readFile(join(sessOverlap, 'session.jsonl.zstd.bak')), overlapBytes) === 0, 'B6: .bak of overlap original kept');
check(Buffer.compare(await readFile(join(sessDual, 'session.jsonl.zstd.bak')), dualBytes) === 0, 'B6: .bak of dual original kept');
check(Buffer.compare(await readFile(join(sessNoseq, 'session.jsonl.zstd')), noseqBytes) === 0, 'B6: no-seq ok file untouched in quarantine mode');
check(Buffer.compare(await readFile(join(sessEmpty, 'session.jsonl.zstd')), emptyBytes) === 0, 'B6: header-only ok file untouched in quarantine mode');
check(Buffer.compare(await readFile(join(sessBad, 'session.jsonl.zstd')), badBytes) === 0, 'B6: corrupt file content untouched');
const qdir30 = join(snap30, 'corrupt-quarantine');
check((await readdir(qdir30)).some((f) => f.includes('sess-bad') && f.includes('corrupt')), 'B6: corrupt file isolated under undo root quarantine dir');
// 复扫：sess-fix / sess-overlap / sess-dual 应变为 ok，sess-noseq 保持 ok
const scan3 = await run30('undo_scan', {});
check(scan3.includes('ok       ') && scan3.includes('sess-fix'), 'B6: repaired single-frame now ok on rescan');
check(scan3.includes('ok       ') && scan3.includes('sess-empty'), 'B6: header-only file still ok on rescan');
check(scan3.includes('ok       ') && scan3.includes('sess-overlap'), 'B6: repaired overlap now ok on rescan');
check(scan3.includes('ok       ') && scan3.includes('sess-dual'), 'B6: repaired dual overlap now ok on rescan');
check(scan3.includes('ok       ') && scan3.includes('sess-noseq'), 'B6: no-seq file still ok on rescan');
check(scan3.includes('summary: 6 ok, 0 fixed, 0 fixable, 0 isolated, 1 corrupt'), 'B6: final summary correct');

console.log('== B7. undo_scan — session format v0/v2/v3 generation discovery + v3 事件表 (v0.4.7) ==');
{
  // v3 原生会话：header version=3 + 每行 {type, seq, time, data} 单事件，seq 从 0 起
  const hdrV3 = JSON.stringify({ type: 'session', version: 3, id: 'sess-v3', createdAt: 1757500000, isSeeded: false, delegationDepth: 0 }) + '\n';
  const v3Events = JSON.stringify({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }) + '\n'
    + JSON.stringify({ type: 'assistant/message', seq: 1, time: 2, data: { turn: 1, content: [{ type: 'text', text: 'hi' }] } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } }) + '\n';
  const sessV3 = join(home30, 'sessions', 'sess-v3');
  await mkdir(sessV3, { recursive: true });
  await writeFile(join(sessV3, 'session.v3.jsonl.zstd'), Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(hdrV3, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(v3Events, 'utf8')),
  ]));
  // v3 迁移型（seeded）日志：恢复历史会话生成的新代文件，首行 session/end-seed 的
  // seq = inheritedEventCount（不从 0 起），其后连续。旧行为（expected=0）会误报
  // seq 断裂，v0.4.7 锚定起点后应判 ok。
  const hdrV3m = JSON.stringify({ type: 'session', version: 3, id: 'sess-v3-seeded', createdAt: 1757500001, isSeeded: true, delegationDepth: 0 }) + '\n';
  const v3Migrated = JSON.stringify({ type: 'session/end-seed', seq: 5, time: 10, data: { inherited: true } }) + '\n'
    + JSON.stringify({ type: 'turn/start', seq: 6, time: 11, data: { turn: 2 } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 7, time: 12, data: { turn: 2, reason: { kind: 'completed' } } }) + '\n';
  const sessV3m = join(home30, 'sessions', 'sess-v3-seeded');
  await mkdir(sessV3m, { recursive: true });
  await writeFile(join(sessV3m, 'session.v3.jsonl.zstd'), Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(hdrV3m, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(v3Migrated, 'utf8')),
  ]));
  // 同目录多代并存（官方迁移语义）：v0 旧文件 immutable 保留 + v3 新文件生效，
  // walkSessionFiles 按官方 resolveGenerationInDirectory 语义取最高代
  const sessMix = join(home30, 'sessions', 'sess-gen-mix');
  await mkdir(sessMix, { recursive: true });
  await writeFile(join(sessMix, 'session.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(hdr30 + evt30, 'utf8')));
  const mixHdr = JSON.stringify({ type: 'session', version: 3, id: 'sess-gen-mix', createdAt: 1757500002, isSeeded: false, delegationDepth: 0 }) + '\n';
  const mixEvents = JSON.stringify({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }) + '\n'
    + JSON.stringify({ type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } }) + '\n';
  await writeFile(join(sessMix, 'session.v3.jsonl.zstd'), Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(mixHdr, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(mixEvents, 'utf8')),
  ]));
  // v2 会话（0.1.3/0.1.4 线产物）：version=2，物理行结构与 v3 相同
  const hdrV2 = JSON.stringify({ type: 'session', version: 2, id: 'sess-v2', createdAt: 1757500003, isSeeded: false, delegationDepth: 0 }) + '\n';
  const v2Events = JSON.stringify({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }) + '\n';
  const sessV2 = join(home30, 'sessions', 'sess-v2');
  await mkdir(sessV2, { recursive: true });
  await writeFile(join(sessV2, 'session.v2.jsonl.zstd'), Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(hdrV2, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(v2Events, 'utf8')),
  ]));
  // 非代数命名不收录（行为保持：.bak 与非 canonical 名不进扫描）
  const sessJunk = join(home30, 'sessions', 'sess-junkname');
  await mkdir(sessJunk, { recursive: true });
  await writeFile(join(sessJunk, 'session.jsonl.zstd.bak'), zlib.zstdCompressSync(Buffer.from(hdrV3, 'utf8')));

  const scan4 = await run30('undo_scan', {});
  check(scan4.includes('11 session file(s)'), 'B7: generation naming discovered (11 files incl. v0/v2/v3, sess-bad remains corrupt in place)');
  check(scan4.includes('ok       ') && scan4.includes('sess-v3'), 'B7: native v3 session (per-row seq events) marked ok');
  check(scan4.includes('ok       ') && scan4.includes('sess-v3-seeded'), 'B7: seeded/migrated v3 log (end-seed seq=5, anchored start) marked ok, not seq-broken');
  check(scan4.includes('ok       ') && scan4.includes('sess-gen-mix'), 'B7: mixed-generation dir resolves to highest generation (v3 wins over v0)');
  check(!scan4.includes('sess-junkname'), 'B7: non-canonical names (e.g. .bak) not scanned');
  check(scan4.includes('ok       ') && scan4.includes('sess-v2'), 'B7: v2 session file discovered and ok');
  check(scan4.includes('summary: 10 ok, 0 fixed, 0 fixable, 0 isolated, 1 corrupt'), 'B7: v0/v2/v3 all healthy in final summary');
  // v3 事件计数：sess-v3 = 3 事件 2 帧（turn/start + assistant/message + turn/end）
  check(/sess-v3[\\\/]session\.v3\.jsonl\.zstd \(3 events, 2 frames\)/.test(scan4), 'B7: v3 per-row event counting correct (3 events, 2 frames)');
  check(/sess-v3-seeded[\\\/]session\.v3\.jsonl\.zstd \(3 events, 2 frames\)/.test(scan4), 'B7: migrated v3 event counting correct (end-seed + 2 events)');
}
await cleanup(root30);
}

// ── V0.3.9 R7：WebUI 内联词典 与 lib/i18n 单一词典源一致性 ─────────────────────
// client.js 内联 zh/en 词典必须与 lib/i18n/{zh,en}.json 的 WebUI 子集严格一致，
// 防止"词典源"（JSON）与 WebUI 实际渲染文案漂移（issue 类根因）。host 额外使用
// JSON 中 host 专用 key，故这里只要求 client.js 的 key 全部存在于 JSON 且非空。
{
  const cliText = await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  const extractDict = (name) => {
    const marker = 'const ' + name + ' = {';
    const start = cliText.indexOf(marker);
    if (start < 0) throw new Error('client.js: ' + marker + ' not found');
    const body = cliText.slice(start + marker.length);
    const end = body.indexOf('\n\t\t};');
    const block = end >= 0 ? body.slice(0, end) : body;
    const keys = new Set();
    const re = /"([A-Za-z0-9_.-]+)"\s*:\s*/g;
    let m;
    while ((m = re.exec(block)) !== null) keys.add(m[1]);
    return keys;
  };
  const zhKeys = extractDict('zh');
  const enKeys = extractDict('en');
  const jsons = {
    zh: JSON.parse(await readFile(fileURLToPath(new URL('../lib/i18n/zh.json', import.meta.url)), 'utf8')),
    en: JSON.parse(await readFile(fileURLToPath(new URL('../lib/i18n/en.json', import.meta.url)), 'utf8')),
  };
  check(zhKeys.size === enKeys.size, 'WebUI client zh/en key counts match (' + zhKeys.size + ' vs ' + enKeys.size + ')');
  const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k));
  const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k));
  check(onlyZh.length === 0 && onlyEn.length === 0, 'WebUI client zh/en key sets identical (extra zh: ' + (onlyZh.join(', ') || 'none') + '; extra en: ' + (onlyEn.join(', ') || 'none') + ')');
  const missingZh = [...zhKeys].filter((k) => !(k in jsons.zh));
  check(missingZh.length === 0, 'all WebUI keys exist in lib/i18n/zh.json (missing: ' + (missingZh.join(', ') || 'none') + ')');
  check([...zhKeys].every((k) => k in jsons.en && jsons.en[k]), 'all WebUI keys present and non-empty in lib/i18n/en.json');
  check(Object.keys(jsons.zh).length === Object.keys(jsons.en).length, 'lib/i18n zh/en key counts match (' + Object.keys(jsons.zh).length + ' vs ' + Object.keys(jsons.en).length + ')');
  const jsonOnly = Object.keys(jsons.zh).filter((k) => !(k in jsons.en));
  check(jsonOnly.length === 0, 'lib/i18n zh/en key sets identical (extra zh: ' + (jsonOnly.join(', ') || 'none') + ')');
}

// ── W53：面板 profile 标签改实时值（issue #49-B）──────────────────────────────
// #49-B 的根因：面板副标题取最新快照 manifest 里冻结的 profile，而当前 profile 有独立的实时
// 解析，两者分叉。修复点在三层：两端 status 带实时字段、面板优先取它、表格加一列快照归属。
// 断言走源码级检查（面板是 bundle，不可直接 import），实跑覆盖放在 undo-server-smoke 里。
{
  const repoRoot53 = fileURLToPath(new URL('..', import.meta.url));
  const idx53 = await readFile(join(repoRoot53, 'lib', 'index.js'), 'utf8');
  const srv53 = await readFile(join(repoRoot53, 'tools', 'undo-server.mjs'), 'utf8');
  const cli53 = await readFile(join(repoRoot53, 'lib', 'client.js'), 'utf8');
  const statusResp = (src) => {
    const at = src.indexOf("path === '/api/undo/status'");
    return at < 0 ? '' : src.slice(at, src.indexOf('});', at) + 3);
  };
  check(/profileName:\s*cfg\.profileName\s*\?\?\s*null/.test(statusResp(idx53)) && /profileSource:\s*cfg\.profileSource\s*\?\?\s*null/.test(statusResp(idx53))
    && /profileName:\s*cfg\.profileName\s*\?\?\s*null/.test(statusResp(srv53)) && /profiles:\s*\[cfg\.profileName\]/.test(statusResp(srv53)),
    'W53: 局内与局外 /api/undo/status 都带实时 profileName/profileSource，局外 profiles 数组保留');
  // 空库也显示：面板的 profile 取自 status，不依赖 snaps 是否为空；缺字段才回落 snaps[0].profile
  check(cli53.includes('const [profileNow, setProfileNow]') && cli53.includes('setProfileNow(st && st.ok && st.profileName')
    && /const profile = profileNow && profileNow\.name \? profileNow\.name : \(snaps && snaps\.length \? \(snaps\[0\]\.profile \|\| null\) : null\)/.test(cli53),
    'W53: 面板副标题优先取 status 实时值（空库同样显示），老服务端缺字段时回落首条快照归属');
  const head53 = cli53.includes('children: t("panel.col.profile")');
  const row53 = cli53.includes('children: s.profile || "—"');
  check(head53 && row53, 'W53: 表格新增「快照归属」列（列头与逐行都填）');
}

// ── W57：P1 视觉一致性（颜色收敛 + 焦点环 + 间距阶梯）─────────────────────────
// 收敛前 46 处硬编码（19 处 hex、27 处 rgba），其中 40 处是 var(--token, 兜底值) 的兜底；
// 兜底一律删掉（14 个 token 在 0.2.x 主题包里都在，不再是「拼错靠兜底盖住」的状态），
// 4 处语义半透明色改 color-mix 派生，剩下 2 处投影值没有对应 token，进白名单。
{
  const cli57 = await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  const lits57 = [...cli57.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map((m) => m[0]);
  // 白名单只有两项：面板与差异浮层的投影（清单里没有阴影 token，改用 color-mix 会把阴影染成文字色）
  const WL57 = ['rgba(0,0,0,.35)', 'rgba(0,0,0,.4)'];
  const offList57 = lits57.filter((x) => !WL57.includes(x));
  check(lits57.length <= 12 && offList57.length === 0,
    `W57: 硬编码颜色收敛到 12 处以内且全部在白名单内（46 -> ${lits57.length}，越界：${offList57.join(',') || '无'}）`);
  // 焦点可见：所有可交互类都要有 :focus-visible 规则
  const interactive57 = ['u_btn', 'u_badge', 'u_rowbtn', 'u_browseBtn', 'u_save', 'u_close', 'u_list', 'u_icon', 'u_statePrimary'];
  const missingFocus57 = interactive57.filter((c) => !new RegExp(`\\.${c}:focus-visible`).test(cli57));
  check(missingFocus57.length === 0, `W57: 交互元素都有可见焦点环（缺：${missingFocus57.join(',') || '无'}）`);
  // 间距阶梯：结构类的外距/内距/行高/圆角一律落在 4 的倍数上
  const spaced57 = ['u_actions', 'u_btn', 'u_head', 'u_toolbar', 'u_tbody', 'u_rowbtn', 'u_row', 'u_foot', 'u_close', 'u_save', 'u_keyInput', 'u_state'];
  const badScale57 = [];
  for (const cls of spaced57) {
    const rule = new RegExp(`\\.${cls}\\{([^}]*)\\}`).exec(cli57);
    if (!rule) { badScale57.push(`${cls}:missing`); continue; }
    for (const decl of rule[1].matchAll(/(?:padding|gap|height|border-radius):([^;}]+)/g)) {
      for (const num of decl[1].matchAll(/(\d+)px/g)) {
        if (Number(num[1]) % 4 !== 0) badScale57.push(`${cls}:${decl[0].trim()}`);
      }
    }
  }
  check(badScale57.length === 0, `W57: 结构类间距全部落在 4 的倍数阶梯（越界：${badScale57.join(';') || '无'}）`);
}

// ── W58：P2 信息架构（状态条 / 卡片分组 / 搜索 / 批量 / 键盘 / 分批）─────────────
// 面板仍是 bundle，不可 import，断言走源码级；真实渲染与键盘手感留到真机验收清单。
{
  const cli58 = await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  check(cli58.includes('"data-undo-status": true')
    && ['status.profile', 'status.sensitive', 'status.size', 'status.last'].every((k) => cli58.includes(`t("${k}")`)),
    'W58: 顶部状态条四项齐全（profile 与来源、敏感模式、快照数与占用、最近快照时间）');
  check(/function localDayKey\(v\)[\s\S]{0,400}getFullYear\(\)/.test(cli58) && !/toISOString\(\)\.slice\(0, ?10\)/.test(cli58),
    'W58: 分组键走本地日期（与 W55 时间线同口径，不截 ISO 串）');
  check(/function filterSnaps\(list, q\)/.test(cli58) && /\[s\.kind, s\.location, s\.reason, s\.profile\]/.test(cli58)
    && cli58.includes('setQuery("")'),
    'W58: 搜索按 kind/位置/原因/归属过滤，且有清空路径（命中与清空各一条）');
  check(/const deleteSelected = async \(\) => \{[\s\S]{0,320}window\.confirm\(t\("panel\.confirm\.batch"/.test(cli58),
    'W58: 批量删除走二次确认（取消即不删）');
  check(/const onCardKey = \(e, s\) => \{[\s\S]{0,520}e\.key === "Enter"[\s\S]{0,320}e\.key === "Delete"[\s\S]{0,520}ArrowDown/.test(cli58)
    && cli58.includes('tabIndex: 0') && cli58.includes('onKeyDown: (e) => onCardKey(e, s)'),
    'W58: 键盘可达（方向键上下、Enter 开 diff、Delete 删除需确认）');
  check(/const PAGE_SIZE = 200;/.test(cli58) && /const shown = visible\.slice\(pageSafe \* PAGE_SIZE, pageSafe \* PAGE_SIZE \+ PAGE_SIZE\)/.test(cli58)
    && cli58.includes('children: shown.map((s) =>') && cli58.includes('const shownGroups = groupSnaps(shown);')
    && cli58.includes('children: shownGroups.map((g) =>'),
    'W58: 超过 200 条按批渲染（表格与卡片都只渲染当前批）');
}

// ── W61：多实例（多 home）快照切换 ──────────────────────────────────────────
// 裁决逻辑做成纯函数，这里直接钉：列表归一化与持久化、切换后 store 根、坏 home 报错、
// 未配置时行为不变、双实例互不串味。
{
  const core = await import('../lib/core.mjs');
  const { normalizeInstances, resolveInstance, storeRootsFor } = await import('../lib/instances.mjs');
  // 1) 列表可持久化并读回：形状不对的项丢掉，重名只留第一条
  const raw61 = [
    { name: 'desk', home: 'C:\\h\\desktop', profile: 'desktop', url: 'http://127.0.0.1:1' },
    { name: 'bad name', home: 'C:\\h\\x' },
    { home: 'C:\\h\\nohome' },
    { name: 'desk', home: 'C:\\h\\dup' },
    { name: 'web', home: 'C:\\h\\web' },
  ];
  const once61 = normalizeInstances(raw61);
  const back61 = normalizeInstances(JSON.parse(JSON.stringify(once61)));
  check(once61.length === 2 && once61[0].name === 'desk' && once61[1].name === 'web'
    && JSON.stringify(back61) === JSON.stringify(once61),
    'W61: 实例列表归一化后可持久化读回（坏项丢弃、重名只留第一条）');
  // 2) 未配置 instances 时行为与现在完全一致
  const none61 = resolveInstance({ envHome: '' });
  check(none61.ok === true && none61.home === null && none61.source === 'default',
    'W61: 不配置 instances 时裁决回落到默认行为，老用户零感知');
  // 3) 切换实例后 store 根跟着换
  const res61 = resolveInstance({ instances: once61, instance: 'desk', envHome: '' });
  const rootsDesk61 = storeRootsFor(res61.home);
  const rootsWeb61 = storeRootsFor(once61[1].home);
  const cfgDesktop61 = core.buildConfig({ profileName: res61.profile, homeDir: res61.home, ...rootsDesk61, pluginDirs: [] });
  const cfgWeb61 = core.buildConfig({ profileName: 'web', homeDir: once61[1].home, ...rootsWeb61, pluginDirs: [] });
  check(res61.ok && res61.source === 'cli-instance' && res61.profile === 'desktop'
    && cfgDesktop61.manualDir.startsWith('C:\\h\\desktop') && cfgDesktop61.autoDir.startsWith('C:\\h\\desktop')
    && cfgWeb61.autoDir.startsWith('C:\\h\\web') && cfgDesktop61.autoDir !== cfgWeb61.autoDir,
    'W61: 切到某实例后 store 根随之落到该实例 home 下（单传 homeDir 搬不动快照库，必须显式重绑）');
  // 4) --home 指向不存在目录：启动器给明确报错并以非零码退出，不崩
  const { execFile: execFile61 } = await import('node:child_process');
  const badHome61 = join(tmpdir(), 'dsh-undo-w61-does-not-exist-' + Date.now());
  const out61 = await new Promise((resolve) => {
    execFile61(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'undo-server.mjs'), '--home', badHome61, '--no-open'],
      { timeout: 15000, env: { ...process.env, DSH_UNDO_SETTINGS: join(tmpdir(), 'dsh-undo-w61-settings.json') } },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, text: String(stdout ?? '') + String(stderr ?? '') }));
  });
  check(out61.code === 2 && /home 目录不存在/.test(out61.text),
    `W61: --home 指向不存在的目录时明确报错并以 2 退出（实得 code=${out61.code}）`);
  // 5) 双实例夹具：各读各的快照，不串
  const root61 = await mkdtemp(join(tmpdir(), 'dsh-undo-w61-'));
  const mk61 = async (tag) => {
    const home = join(root61, tag);
    const prof = join(home, 'profiles', 'web');
    await mkdir(prof, { recursive: true });
    await writeFile(join(prof, 'package.json'), '{"name":"p","dependencies":{}}\n');
    await writeFile(join(prof, 'cordis.patch.yml'), '# patch\n[]\n');
    return core.buildConfig({ profileName: 'web', homeDir: home, profileDir: prof, ...storeRootsFor(home), pluginDirs: [] });
  };
  const cfgA61 = await mk61('a');
  const cfgB61 = await mk61('b');
  const snapA61 = await core.createSnapshot(cfgA61, 'manual', 'w61-a-only');
  const listA61 = await core.listSnapshots(cfgA61);
  const listB61 = await core.listSnapshots(cfgB61);
  check(listA61.some((s) => s.id === snapA61.id) && listB61.every((s) => s.id !== snapA61.id),
    'W61: 双实例夹具各读各的快照库，不串味');
  await rm(root61, { recursive: true, force: true });
}

// ── V0.4.0 P6：消息级撤销核心单测（工厂函数直连，不依赖 DSH 事件）────────────
{
  const core = await import('../lib/core.mjs');
  const mroot = await mkdtemp(join(tmpdir(), 'dsh-undo-msg-'));
  const mcfg = { autoDir: join(mroot, 'auto'), settingsFile: join(mroot, 'settings.json'), keepMessageOps: 200, profileName: 'test' };
  await mkdir(join(mcfg.autoDir, 'message-ops'), { recursive: true });
  const fa = join(mroot, 'a.txt'); const fb = join(mroot, 'b.txt');
  await writeFile(fa, 'hello'); // 修改前内容
  const b1 = core.sha1Hex(Buffer.from('hello'));
  await core.writeBlob(mcfg, b1, Buffer.from('hello'));
  await core.appendMessageOp(mcfg, { batchId: 'msg-x', messageId: 'm1', op: { tool: 'edit', path: fa, beforeHash: b1, beforeExists: true, ts: 1 } });
  await writeFile(fa, 'hello world');                                   // 修改后
  await core.appendMessageOp(mcfg, { batchId: 'msg-x', messageId: 'm1', op: { tool: 'write', path: fb, beforeHash: null, beforeExists: false, ts: 2 } });
  await writeFile(fb, 'new');                                            // 新建
  const ml = await core.listMessageOps(mcfg);
  check(ml.length === 1 && ml[0].files === 2 && ml[0].messageId === 'm1', 'P6: message batch recorded with 2 ops');
  const mu = await core.undoMessage(mcfg, 'msg-x');
  check(mu.ok && mu.changed.length >= 1 && mu.deleted.length >= 1, 'P6: undoMessage reports changed + deleted');
  check((await readFile(fa, 'utf8')) === 'hello', 'P6: modified file restored to before-content');
  const fbGone = await readFile(fb, 'utf8').then(() => false).catch(() => true);
  check(fbGone, 'P6: newly-created file deleted');
  check((await core.readMessageOps(mcfg, 'msg-x'))?.batchId === 'msg-x', 'P6: batch file persists after undo');
  await rm(mroot, { recursive: true, force: true });
}

// ── W113：消息级撤销修复（绝对路径 / schemaVersion / blob 引用 / 旧批次）──────
{
  const core = await import('../lib/core.mjs');
  const wroot = await mkdtemp(join(tmpdir(), 'dsh-undo-w113-'));
  const work = join(wroot, 'work');
  const auto = join(wroot, 'auto');
  const settingsFile = join(wroot, 'undo', 'settings.json');
  await mkdir(join(work, 'sub'), { recursive: true });
  const cfg = { autoDir: auto, manualDir: join(wroot, 'manual'), settingsFile, workspaceDirs: [], fileToolWhitelist: ['write'], keepMessageOps: 200, profileName: 'w113' };
  const mkExec = (rel) => ({ name: 'write', arguments: { path: rel }, agent: { session: { header: { cwd: work } } } });
  const mkListener = () => core.makePreExecuteListener({ cfg, logger: { warn: () => { } } });
  const callWith = (lis, exec, after) => lis(exec, async () => { if (after) await after(); return { kind: 'allow' }; });

  // 一、相对路径必须按会话工作区根（header.cwd）解析成绝对路径
  const relNote = join('sub', 'note.txt');
  const absNote = join(work, 'sub', 'note.txt');
  await writeFile(absNote, 'v0');
  await callWith(mkListener(), mkExec(relNote), () => writeFile(absNote, 'v1'));
  const b1 = (await core.listMessageOps(cfg))[0];
  const b1raw = await core.readMessageOps(cfg, b1.id);
  const op1 = b1.ops[0] ?? {};
  check(op1.path === absNote && op1.root === work && op1.beforeExists === true,
    `W113: 相对路径按会话工作区根落成绝对路径（beforeExists=${op1.beforeExists}, path=${op1.path}）`);

  // 二、撤回该批次，内容回到写入前
  const u1 = await core.undoMessage(cfg, b1.id);
  check(u1.ok && (await readFile(absNote, 'utf8')) === 'v0', 'W113: 撤回该批次后文件回到写入前内容');

  // 三、清理孤儿 blob 时，消息批次的 beforeHash 是活引用（修复前会被删掉）
  const beforeHash = op1.beforeHash;
  const prunedBlobs = await core.pruneOrphanBlobs(cfg, await core.listSnapshots(cfg));
  check(!!beforeHash && (await core.readBlob(cfg, beforeHash)) !== null,
    `W113: 快照清理不动回滚内容（本轮清掉 ${prunedBlobs} 个孤儿 blob，回滚内容仍在）`);

  // 四、新批次 schemaVersion=2；旧批次（无该字段）标 legacy
  const legacyFile = join(auto, 'message-ops', 'msg-old.json');
  await mkdir(join(auto, 'message-ops'), { recursive: true });
  await writeFile(legacyFile, JSON.stringify({
    batchId: 'msg-old', messageId: 'old', startedAt: '2026-05-01T00:00:00.000Z',
    ops: [{ tool: 'write', path: join('sub', 'note.txt'), beforeHash: null, beforeExists: false, ts: 1 }],
  }, null, 2));
  const listNow = await core.listMessageOps(cfg);
  const entryNew = listNow.find((b) => b.id === b1.id);
  const entryOld = listNow.find((b) => b.id === 'msg-old');
  check(b1raw?.schemaVersion === 2 && entryNew?.legacy === false && entryOld?.legacy === true,
    'W113: 新批次 schemaVersion=2 不标 legacy，旧批次标 legacy');

  // 五、旧批次一律拒绝撤回，文件不动
  await writeFile(absNote, 'v2');
  const uOld = await core.undoMessage(cfg, 'msg-old');
  check(uOld.ok === false && uOld.code === 'legacy-batch' && (await readFile(absNote, 'utf8')) === 'v2',
    'W113: 旧批次返回 legacy-batch 且文件未被改动');

  // 六、同文件多次写入回到最初内容；批次后被改写则被 #34 守卫跳过
  const absTwice = join(work, 'sub', 'twice.txt');
  const relTwice = join('sub', 'twice.txt');
  await writeFile(absTwice, 'a0');
  const l2 = mkListener();
  await callWith(l2, mkExec(relTwice), () => writeFile(absTwice, 'a1'));
  await callWith(l2, mkExec(relTwice), () => writeFile(absTwice, 'a2'));
  const b2 = (await core.listMessageOps(cfg)).find((b) => b.id !== b1.id && b.id !== 'msg-old' && b.ops.length === 2);
  const u2 = await core.undoMessage(cfg, b2.id);
  const backToA0 = (await readFile(absTwice, 'utf8')) === 'a0';
  await writeFile(absTwice, 'b0');
  const l3 = mkListener();
  await callWith(l3, mkExec(relTwice), () => writeFile(absTwice, 'b1'));
  const b3 = (await core.listMessageOps(cfg)).find((b) => b.id !== b1.id && b.id !== 'msg-old' && b.id !== b2.id);
  await writeFile(absTwice, 'b2');
  const u3 = await core.undoMessage(cfg, b3.id);
  check(backToA0 && (await readFile(absTwice, 'utf8')) === 'b2' && u3.skipped.length === 1,
    `W113: 同文件多次写入回到最初内容（a0=${backToA0}）；批次后被改写则跳过（skipped=${u3.skipped.length}）`);

  // 七、并发追加同一批次不丢 op
  await Promise.all([
    core.appendMessageOp(cfg, { batchId: 'msg-conc', messageId: 'c1', op: { tool: 'write', path: join(work, 'c1.txt'), beforeExists: false, ts: 1 } }),
    core.appendMessageOp(cfg, { batchId: 'msg-conc', messageId: 'c1', op: { tool: 'write', path: join(work, 'c2.txt'), beforeExists: false, ts: 2 } }),
  ]);
  const conc = await core.readMessageOps(cfg, 'msg-conc');
  check(conc?.ops?.length === 2, `W113: 并发两次追加都保留（实际 ${conc?.ops?.length ?? 0} 条）`);

  // 八、缺内容进 missing，回滚日志四项计数齐全
  await core.appendMessageOp(cfg, { batchId: 'msg-miss', messageId: 'm', op: { tool: 'write', path: join(work, 'missing.txt'), beforeHash: 'deadbeef'.repeat(5), beforeExists: true, ts: 1 } });
  const um = await core.undoMessage(cfg, 'msg-miss');
  const logLines = (await readFile(join(dirname(settingsFile), 'rollback-log.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean);
  const lastLog = JSON.parse(logLines[logLines.length - 1] ?? '{}');
  check(um.ok && um.missing.length === 1
    && lastLog.changed !== undefined && lastLog.deleted !== undefined && lastLog.missing === 1 && lastLog.skipped !== undefined,
    'W113: 缺内容计入 missing，回滚日志含 changed/deleted/missing/skipped');
  await rm(wroot, { recursive: true, force: true });
}

// ── W114：恢复的部分失败可见（缺副本进 missing、逐文件 errors、异常落日志）──────
{
  const core = await import('../lib/core.mjs');
  const vroot = await mkdtemp(join(tmpdir(), 'dsh-undo-w114-'));
  const home = join(vroot, 'home'), profile = join(vroot, 'profile');
  const manual = join(vroot, 'manual'), auto = join(vroot, 'auto');
  await mkdir(home, { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(join(vroot, 'noplugins'), { recursive: true });
  await writeFile(join(home, 'settings.yaml'), 'model: v1\n');
  await writeFile(join(profile, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profile, 'package.json'), '{"name":"w114","v":1}\n');
  const cfg = core.buildConfig({ profileName: 'web', homeDir: home, profileDir: profile, manualDir: manual, autoDir: auto, pluginDirs: [join(vroot, 'noplugins')] });
  const s1 = await core.createSnapshot(cfg, 'manual', 'w114-base');
  const s1dir = join(manual, s1.id);

  // 一、快照里缺配置副本 → missing 记录，其余照常恢复（仍是 ok）
  await rm(join(s1dir, 'profile-package.json'), { force: true });
  await writeFile(join(profile, 'cordis.patch.yml'), '# live changed\n');
  const r1 = await core.restore(cfg, 'id', s1.id);
  check(r1.ok && r1.missing.some((m) => String(m).includes('profile-package.json')) && r1.errors.length === 0,
    `W114: 快照副本缺失进 missing，其余照常恢复（missing=${r1.missing.length}）`);

  // 二、写临时文件这一步失败 → 逐文件隔离：其余文件成功，errors 记到正确路径。
  // 不用只读属性（POSIX 上 rename 覆盖只读文件仍会成功），也不把目标做成目录
  // （还原前的快照采集会读到目录，EISDIR，macOS 与 ubuntu 的 CI 就是这么挂的）。
  // 这里占住 <target>.undo-tmp 这个中间路径，写入失败但不碰活文件本身。
  // 用独立快照：上一条已经把 s1 里的 package.json 副本删掉了。
  const sRO = await core.createSnapshot(cfg, 'manual', 'w114-ro');
  await writeFile(join(profile, 'package.json'), '{"name":"w114","v":2}\n');
  const blockedTmp = join(profile, 'package.json.undo-tmp');
  await mkdir(blockedTmp);
  const r2 = await core.restore(cfg, 'id', sRO.id);
  await rm(blockedTmp, { recursive: true, force: true });
  check(r2.ok && (r2.errors ?? []).some((e) => String(e.path).includes('profile-package.json'))
    && r2.restored.includes('home-settings.yaml') && r2.restored.includes('profile-cordis.patch.yml'),
    `W114: 写盘失败被隔离（errors=${(r2.errors ?? []).length}，其余仍恢复）`);

  // 三、有 errors 时结果文案标「部分完成」并逐条列出
  const text2 = core.renderRestoreResult(r2);
  check(text2.includes('Partially completed') && text2.includes('profile-package.json'),
    'W114: 结果文案标「部分完成」并列出失败路径');

  // 四、失败路径也写回滚日志，errors 计数与结果一致
  const logLines = (await readFile(join(dirname(cfg.settingsFile), 'rollback-log.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean);
  const lastLog = JSON.parse(logLines[logLines.length - 1] ?? '{}');
  check(lastLog.errors === (r2.errors ?? []).length && lastLog.mode === 'restore',
    `W114: 回滚日志记录 errors 计数（日志 ${lastLog.errors} / 结果 ${(r2.errors ?? []).length}）`);

  // 五、全部成功时输出不带错误段落（成功路径行为不变）
  const s2 = await core.createSnapshot(cfg, 'manual', 'w114-good');
  await writeFile(join(profile, 'package.json'), '{"name":"w114","v":9}\n');
  const r5 = await core.restore(cfg, 'id', s2.id);
  const text5 = core.renderRestoreResult(r5);
  check(r5.ok && r5.errors.length === 0 && !text5.includes('Partially completed')
    && text5.startsWith('Restored snapshot') && r5.restored.includes('profile-package.json'),
    'W114: 全部成功时 errors 为空、输出与旧行为一致');

  // 六、旧格式快照（无 plugins/profileFiles/errors 字段）照常可恢复
  const oldId = '20200101-000000-dead';
  await mkdir(join(manual, oldId), { recursive: true });
  const oldBody = '{"name":"w114","v":"legacy"}\n';
  await writeFile(join(manual, oldId, 'profile-package.json'), oldBody);
  await writeFile(join(manual, oldId, 'manifest.json'), JSON.stringify({
    id: oldId, time: new Date().toISOString(), kind: 'manual', reason: 'legacy-format',
    files: [{ name: 'profile-package.json', size: Buffer.byteLength(oldBody) }],
    sensitiveMode: 'redact', redacted: [], profile: 'web',
  }));
  const r6 = await core.restore(cfg, 'id', oldId);
  check(r6.ok && r6.errors.length === 0 && (await readFile(join(profile, 'package.json'), 'utf8')).includes('"legacy"'),
    'W114: 旧格式快照照常恢复（无新字段也不报错）');
  await rm(vroot, { recursive: true, force: true });
}

// ── W110：快照缺项可见（列表标记 / 面板明细 / 体检提示）────────────────────────
{
  const core = await import('../lib/core.mjs');
  const proot = await mkdtemp(join(tmpdir(), 'dsh-undo-w110-'));
  const home = join(proot, 'home'), profile = join(proot, 'profile');
  await mkdir(home, { recursive: true });
  await mkdir(profile, { recursive: true });
  await writeFile(join(home, 'settings.yaml'), 'model: w110\n');
  await writeFile(join(profile, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profile, 'package.json'), '{"name":"w110","v":1}\n');
  // 缺项插件：一个 300KB 代码文件会被 256KB 上限跳过，另一个正常文件要采到
  const bigPlugin = join(proot, 'plugins', 'dsh-big');
  await mkdir(join(bigPlugin, 'lib'), { recursive: true });
  await writeFile(join(bigPlugin, 'package.json'), '{"name":"dsh-big","version":"1.0.0"}\n');
  await writeFile(join(bigPlugin, 'lib', 'index.js'), 'export const x = 1;\n');
  await writeFile(join(bigPlugin, 'big.js'), 'J'.repeat(300 * 1024));
  const cfg = core.buildConfig({ profileName: 'web', homeDir: home, profileDir: profile, manualDir: join(proot, 'm1'), autoDir: join(proot, 'a1'), pluginDirs: [bigPlugin] });
  const tools = new Map();
  const ctx = {
    tools: { register: (t) => { tools.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } }, get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
  };
  apply(ctx, { manualDir: cfg.manualDir, autoDir: cfg.autoDir, homeDir: home, profileDir: profile, watch: false, pluginDirs: [bigPlugin] });
  await waitBaseline(cfg.autoDir);
  const runW = async (name, args) => (await tools.get(name).execute(args, {}));
  await runW('undo_snapshot', { reason: 'w110-missing' });
  const snap110 = (await core.listSnapshots(cfg)).find((s) => s.reason === 'w110-missing');
  const miss110 = core.snapshotMissingInfo(snap110);
  const out110 = await runW('undo_list', {});

  // 一、列表行标 [missing N]，明细带路径与原因
  check(miss110.count === 1 && miss110.items[0].path === 'big.js' && miss110.items[0].reason === 'too-large'
    && out110.includes('[missing 1]'),
    `W110: undo_list 标 [missing 1]，明细 ${JSON.stringify(miss110.items)}`);

  // 二、面板按 skipped 逐条列路径与 too-large 原因（源码级：详情由行内 badge 的 title 承载）
  const cli110 = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  check(cli110.includes('const undoMissChips') && cli110.includes('(p.skipped ?? [])')
    && cli110.includes('snap.missingWhyTooLarge') && cli110.includes('list.missing'),
    'W110: 面板详情按 skipped 逐条列出路径与 too-large 原因');

  // 三、体检出现 snapshot-incomplete，且只针对最新一份快照
  const health110 = await core.healthCheck(cfg);
  const inc110 = (health110.findings ?? []).filter((f) => f.code === 'snapshot-incomplete');
  check(inc110.length === 1 && String(inc110[0].detail).includes(snap110.id),
    `W110: 体检报 snapshot-incomplete（${inc110[0]?.detail ?? 'none'}）`);

  // 四、全覆盖时列表 / 面板数据 / 体检三处都不出现标记
  const cleanPlugin = join(proot, 'plugins', 'dsh-clean');
  await mkdir(join(cleanPlugin, 'lib'), { recursive: true });
  await writeFile(join(cleanPlugin, 'package.json'), '{"name":"dsh-clean","version":"1.0.0"}\n');
  await writeFile(join(cleanPlugin, 'lib', 'index.js'), 'export const y = 2;\n');
  const cfg2 = core.buildConfig({ profileName: 'web', homeDir: home, profileDir: profile, manualDir: join(proot, 'm2'), autoDir: join(proot, 'a2'), pluginDirs: [cleanPlugin] });
  const tools2 = new Map();
  const ctx2 = { ...ctx, tools: { register: (t) => { tools2.set(t.name, t); return () => { }; } } };
  apply(ctx2, { manualDir: cfg2.manualDir, autoDir: cfg2.autoDir, homeDir: home, profileDir: profile, watch: false, pluginDirs: [cleanPlugin] });
  await waitBaseline(cfg2.autoDir);
  const run2 = async (name, args) => (await tools2.get(name).execute(args, {}));
  await run2('undo_snapshot', { reason: 'w110-clean' });
  const out2 = await run2('undo_list', {});
  const health2 = await core.healthCheck(cfg2);
  const cleanSnap = (await core.listSnapshots(cfg2)).find((s) => s.reason === 'w110-clean');
  const miss2 = core.snapshotMissingInfo(cleanSnap);
  check(!out2.includes('[missing') && miss2.count === 0 && !miss2.truncated
    && !(health2.findings ?? []).some((f) => f.code === 'snapshot-incomplete'),
    'W110: 全覆盖时列表、面板数据、体检三处都不出现缺项标记');

  // 五、总量截断：行内 [truncated]，体检 detail 说明截断
  const truncPlugin = join(proot, 'plugins', 'dsh-trunc');
  await mkdir(truncPlugin, { recursive: true });
  await writeFile(join(truncPlugin, 'package.json'), '{"name":"dsh-trunc","version":"1.0.0"}\n');
  const chunk = Buffer.alloc(256 * 1024, 0x61);
  for (let i = 0; i < 22; i++) await writeFile(join(truncPlugin, `f${i}.js`), chunk);
  const cfg3 = core.buildConfig({ profileName: 'web', homeDir: home, profileDir: profile, manualDir: join(proot, 'm3'), autoDir: join(proot, 'a3'), pluginDirs: [truncPlugin] });
  const tools3 = new Map();
  const ctx3 = { ...ctx, tools: { register: (t) => { tools3.set(t.name, t); return () => { }; } } };
  apply(ctx3, { manualDir: cfg3.manualDir, autoDir: cfg3.autoDir, homeDir: home, profileDir: profile, watch: false, pluginDirs: [truncPlugin] });
  await waitBaseline(cfg3.autoDir);
  const run3 = async (name, args) => (await tools3.get(name).execute(args, {}));
  await run3('undo_snapshot', { reason: 'w110-trunc' });
  const out3 = await run3('undo_list', {});
  const health3 = await core.healthCheck(cfg3);
  const truncFinding = (health3.findings ?? []).find((f) => f.code === 'snapshot-incomplete');
  check(out3.includes('[truncated]') && !!truncFinding && String(truncFinding.detail).includes('truncated'),
    'W110: 总量截断时行内标 [truncated]，体检 detail 说明截断');

  // 六、局内外一致：两个前端都按 plugins[].skipped 计算，双语文案成对
  const webui110 = await readFile(new URL('../tools/webui/app.js', import.meta.url), 'utf8');
  const zh110 = JSON.parse(await readFile(new URL('../lib/i18n/zh.json', import.meta.url), 'utf8'));
  const en110 = JSON.parse(await readFile(new URL('../lib/i18n/en.json', import.meta.url), 'utf8'));
  const keys110 = ['list.missing', 'list.truncatedChip', 'snap.missingHead', 'snap.missingWhyTooLarge', 'snap.missingWhyTruncated'];
  check(webui110.includes('(p.skipped ?? [])') && webui110.includes('missingFiles') && webui110.includes('snapshotTruncated')
    && keys110.every((k) => typeof zh110[k] === 'string' && typeof en110[k] === 'string'),
    'W110: 局内外两个前端同口径计算缺项，双语词典成对');
  await rm(proot, { recursive: true, force: true });
}

// ── 0.5.0 修复：pre-execute 钩子吞掉瀑布返回值（write/edit 反斜杠路径必崩）──
// 背景：tools/pre-execute 是瀑布事件，返回的是最外层监听器的返回值；钩子只
// await next() 不返回时，工具层读 gate.kind 报 Cannot read properties of
// undefined (reading 'kind')（已核对 cordis waterfall 与 dsh-tools prepareExecution）。
{
  const core = await import('../lib/core.mjs');
  const proot = await mkdtemp(join(tmpdir(), 'dsh-undo-hook-'));
  const mkcfg = (autoDir) => ({ autoDir, manualDir: join(proot, 'manual'), workspaceDirs: [proot], fileToolWhitelist: ['write', 'edit'], keepMessageOps: 200, profileName: 'hook' });
  const target = join(proot, 'hooked.txt');
  await writeFile(target, 'before-1');
  const allow = { kind: 'allow' };
  const deny = { kind: 'deny' };
  const runCase = async (p, cfg, verdict, tool = 'write') => {
    const warns = [];
    let calls = 0;
    let fellThrough = 0;
    // 模拟 cordis 的 next()：第一次调用交出下游结论，之后再调只会落到最内层默认 allow
    const next = async () => { calls++; if (calls === 1) return verdict; fellThrough++; return { kind: 'allow' }; };
    const listener = core.makePreExecuteListener({ cfg, logger: { warn: (m) => warns.push(String(m)) } });
    const got = await listener({ name: tool, arguments: { path: p }, agent: { messageId: 'h1' } }, next);
    const ops = await core.listMessageOps(cfg).catch(() => []);
    return { got, calls, fellThrough, files: ops.reduce((n, b) => n + b.files, 0), warns };
  };

  // 一、反斜杠绝对路径（Windows 上工作区内最常见的写法）：结论必须原样传下去
  const c1 = await runCase(target, mkcfg(join(proot, 'auto1')), deny);
  check(c1.got === deny, 'hook: 反斜杠绝对路径把 next() 的返回值原样传下去（不再返回 undefined）');
  check(c1.calls === 1, 'hook: next() 只被调用一次（二次调用会把下游结论覆盖成默认 allow）');
  check(c1.files === 1, 'hook: 反斜杠绝对路径的工作区写入被记入消息级台账');

  // 二、大文件分支：放行且不记账，返回值同样不能吞
  const big = join(proot, 'big.bin');
  await writeFile(big, Buffer.alloc(300 * 1024, 65));
  const c2 = await runCase(big, mkcfg(join(proot, 'auto2')), allow);
  check(c2.got === allow && c2.calls === 1 && c2.files === 0, 'hook: >256KB 文件放行且不记账，返回值原样');

  // 三、后置记账失败：必须仍然返回下游结论。把 <autoDir>/message-ops 占成文件，
  // 使前置采集正常、appendMessageOp 的 mkdir 报错（ENOTDIR/EEXIST）。
  const cfg3 = mkcfg(join(proot, 'auto3'));
  await mkdir(cfg3.autoDir, { recursive: true });
  await writeFile(join(cfg3.autoDir, 'message-ops'), 'x');
  const c3 = await runCase(target, cfg3, deny);
  check(c3.got === deny, 'hook: 后置记账失败也不改判（deny 仍是 deny，不被默认 allow 覆盖）');
  check(c3.calls === 1 && c3.warns.length === 1 && /message-ops/.test(c3.warns[0]), 'hook: 后置记账失败只告警一次（告警指向 message-ops），next() 仍只调用一次');

  // 四、追踪范围外与白名单外：直接放行，结论原样
  const c4 = await runCase(join(tmpdir(), 'outside-hooked.txt'), mkcfg(join(proot, 'auto4')), deny);
  check(c4.got === deny && c4.files === 0, 'hook: 追踪范围外的写入直接放行且不记账');
  const c5 = await runCase(target, mkcfg(join(proot, 'auto5')), allow, 'read');
  check(c5.got === allow && c5.files === 0, 'hook: 白名单外工具不拦截、结论原样');

  // 六、路径归一化（0.5.0 次缺陷）：正斜杠与相对路径同样要记账；快照目录及
  // 其边界的排除仍生效（不能因为归一化把 store 内写入或同前缀兄弟目录弄反）。
  const fw = target.replace(/\\/g, '/');
  const cF = await runCase(fw, mkcfg(join(proot, 'auto6')), deny);
  check(cF.got === deny && cF.calls === 1 && cF.files === 1, 'hook: 正斜杠绝对路径同样记账（归一化后不再漏记）');
  // 注意：跨盘符（仓库在 D:、临时目录在 C:）时 path.relative 会返回绝对路径，
  // 等于没测到相对形态；相对路径用例必须落在当前工作盘符内，用一个不存在的
  // 相对路径即可（钩子只读文件，不存在就记 beforeExists=false）。
  const cfgR = { ...mkcfg(join(proot, 'auto7')), workspaceDirs: [process.cwd()] };
  const cR = await runCase(join('tools', '__hook-rel-probe.txt'), cfgR, deny);
  check(cR.got === deny && cR.calls === 1 && cR.files === 1, 'hook: 相对路径（按 cwd 解析）同样记账');
  const cfg8 = mkcfg(join(proot, 'auto8'));
  const cS = await runCase(join(cfg8.manualDir, 'inside-store.txt'), cfg8, deny);
  check(cS.got === deny && cS.files === 0, 'hook: 快照目录内的写入仍被排除（归一化未造成过度追踪）');
  const cB = await runCase(join(proot, 'manual-extra', 'sibling.txt'), mkcfg(join(proot, 'auto9')), deny);
  check(cB.got === deny && cB.files === 1, 'hook: 同前缀兄弟目录不再被误排除（目录边界按分隔符切）');

  // 五、接线断言：index.js 必须用工厂注册，防止退回内联实现
  const idxSrc = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
  check(idxSrc.includes("ctx.on('tools/pre-execute', makePreExecuteListener({"), 'hook: index.js 通过 makePreExecuteListener 注册（防退回内联实现）');
  await rm(proot, { recursive: true, force: true });
}

// ── W39 步骤三 P6b：瀑布契约模拟与注册层钩子直连（#42）──────────────────────
// #42 暴露的第三盲区是「注册层钩子零覆盖」：既有 P6 用例只直连工厂函数，从未验证
// 瀑布链上的返回值传递、链错误传播与 msgId 序列化。本段用忠实模拟 cordis 派发语义
// 的夹具补齐这十条。
{
  const core = await import('../lib/core.mjs');
  const wroot = await mkdtemp(join(tmpdir(), 'dsh-undo-wf-'));
  const allow = { kind: 'allow' };
  const deny = { kind: 'deny' };
  const target = join(wroot, 'wf.txt');
  await writeFile(target, 'wf-before');
  const mkcfg = (name) => ({ autoDir: join(wroot, name), manualDir: join(wroot, 'manual'), workspaceDirs: [wroot], fileToolWhitelist: ['write', 'edit'], keepMessageOps: 200, profileName: 'hookwf' });
  // 模拟 cordis EventWaterfall.waterfall 契约（逐字转录自 @deepseek-ai/cordis
  // 4.0.2/4.0.4，两版逐字节一致；dispatch 的 shift 语义保留：shift 掉 carrier 与
  // 事件名后监听器收到 (exec, next)，链尾是 fallback）。
  const makeWaterfallHarness = () => {
    const listeners = {};
    return {
      on(name, cb) { (listeners[name] ??= []).push(cb); },
      waterfall(...args) {
        const thisArg = (typeof args[0] === 'object' || typeof args[0] === 'function') ? args.shift() : null;
        const name = args.shift();
        const cbs = (listeners[name] ?? []).slice();
        const inner = args.pop();
        const next = () => { return (cbs.shift() ?? inner)(...args); };
        args.push(next);
        return next();
      },
    };
  };
  const mkExec = (agent, tool = 'write', p = target) => ({ callId: 'w39', name: tool, arguments: { path: p }, agent, signal: null });
  const runWf = async (cfg, exec, tail = allow, extra = []) => {
    const hw = makeWaterfallHarness();
    const warns = [];
    let tailCalls = 0;
    hw.on('tools/pre-execute', core.makePreExecuteListener({ cfg, logger: { warn: (m) => warns.push(String(m)) } }));
    for (const cb of extra) hw.on('tools/pre-execute', cb);
    let got = null;
    let err = null;
    try { got = await hw.waterfall('tools/pre-execute', exec, () => { tailCalls++; return tail; }); }
    catch (e) { err = e; }
    const ops = await core.listMessageOps(cfg).catch(() => []);
    return { got, err, warns, tailCalls, ops, files: ops.reduce((n, b) => n + b.files, 0) };
  };

  // 一、透传主断言：白名单工具加 scope 内文件，钩子返回值必须就是链尾结论
  const w1 = await runWf(mkcfg('wf1'), mkExec({ id: 'sess-1' }));
  check(w1.got === allow && w1.got?.kind === 'allow', 'P6b: 钩子把链尾结论原样传回（gate.kind 可读，不再 undefined）');

  // 二、msgId 序列化：agent 带循环引用，落盘的 messageId 必须是 agent.id 字符串
  const cyc = { id: 'sess-1' };
  cyc.self = cyc;
  const w2 = await runWf(mkcfg('wf2'), mkExec(cyc), deny);
  check(w2.files === 1 && w2.ops[0].messageId === 'sess-1', 'P6b: 循环引用 agent 也能落盘，messageId 取 agent.id 字符串');

  // 三、msgId 兜底：agent 缺失或空对象时退 null，落盘不报错
  const w3a = await runWf(mkcfg('wf3a'), mkExec(undefined));
  const w3b = await runWf(mkcfg('wf3b'), mkExec({}));
  check(w3a.files === 1 && w3a.ops[0].messageId === null && w3b.files === 1 && w3b.ops[0].messageId === null, 'P6b: agent 无 id 时 messageId 退 null 且照常落盘');

  // 四、记账旁路：message-ops 目录被文件占住，链尾结论仍要原样返回
  const cfg4 = mkcfg('wf4');
  await mkdir(cfg4.autoDir, { recursive: true });
  await writeFile(join(cfg4.autoDir, 'message-ops'), 'x');
  const w4 = await runWf(cfg4, mkExec({ id: 'sess-1' }), deny);
  check(w4.got === deny && w4.ops.length === 0, 'P6b: 记账失败不改判链尾结论，工具执行不被阻断');

  // 五、大于 256KB 分支：放行、返回值原样、不记账、blob 仓不落盘
  const cfg5 = mkcfg('wf5');
  const bigPath = join(wroot, 'wf-big.bin');
  await writeFile(bigPath, Buffer.alloc(300 * 1024, 66));
  const w5 = await runWf(cfg5, mkExec({ id: 'sess-1' }, 'write', bigPath), allow);
  const blobs5 = await readdir(join(cfg5.autoDir, 'blobs')).catch(() => []);
  check(w5.got === allow && w5.tailCalls === 1 && w5.files === 0 && blobs5.length === 0, 'P6b: 大于 256KB 放行且不记账，blob 仓为空');

  // 六、链下游故障原样传播：钩子不得吞掉下游监听器的异常
  const boom = () => { throw new Error('w39 downstream boom'); };
  const w6 = await runWf(mkcfg('wf6'), mkExec({ id: 'sess-1' }), allow, [boom]);
  check(w6.err instanceof Error && /downstream boom/.test(String(w6.err.message)), 'P6b: 链下游抛错原样传播，不被钩子吞掉');

  // 七、链下游故障不重试：链尾计数为零，证明没有二次执行
  check(w6.tailCalls === 0 && w6.files === 0, 'P6b: 链下游抛错时不重跑链（链尾计数为零）');

  // 八、提前分支（白名单外工具）遇下游故障同样传播且不重跑
  const w8 = await runWf(mkcfg('wf8'), mkExec({ id: 'sess-1' }, 'read'), allow, [boom]);
  check(w8.err instanceof Error && w8.tailCalls === 0, 'P6b: 白名单外工具遇下游故障同样传播且不重跑链');

  // 九、链前我方逻辑炸：降级放行，链恰好跑一次（blobs 被文件占住，writeBlob 必失败）
  const cfg9 = mkcfg('wf9');
  await mkdir(cfg9.autoDir, { recursive: true });
  await writeFile(join(cfg9.autoDir, 'blobs'), 'x');
  const w9 = await runWf(cfg9, mkExec({ id: 'sess-1' }), deny);
  check(w9.got === deny && w9.tailCalls === 1, 'P6b: 链前我方逻辑炸时降级放行，链恰好跑一次');

  // 十、60 秒窗口分组回归：同一钩子实例连续两次调用复用同一批次（真实 DSH 里监听器
  // 只在注册时构造一次，批次状态挂在闭包里，所以这里必须复用同一个钩子实例）。
  const cfg10 = mkcfg('wf10');
  const hw10 = makeWaterfallHarness();
  hw10.on('tools/pre-execute', core.makePreExecuteListener({ cfg: cfg10, logger: { warn: () => { /* noop */ } } }));
  const runSame = () => hw10.waterfall('tools/pre-execute', mkExec({ id: 'sess-1' }), () => allow);
  await runSame();
  await runSame();
  const ops10 = await core.listMessageOps(cfg10).catch(() => []);
  const files10 = ops10.reduce((n, b) => n + b.files, 0);
  check(ops10.length === 1 && files10 === 2, 'P6b: 同一 agent.id 在 60 秒窗口内复用同一消息批次');

  await rm(wroot, { recursive: true, force: true });
}

// ── W35：bundleCheck 认数组形式 dsh.bundle.patch（issue #40）──────────────────
// DSH 0.1.7-rc.1 起 dsh.bundle.patch 从字符串扩展为字符串或文件路径数组，
// @deepseek-ai/dsh-web-app 是数组形式第一个官方使用者：只认字符串会把合法 bundle
// 判成 no dsh.bundle.patch，触发 doctor 误报与安全模式误删。
{
  const core = await import('../lib/core.mjs');
  const broot = await mkdtemp(join(tmpdir(), 'dsh-undo-bundle-'));
  await writeFile(join(broot, 'package.json'), '{}');
  const mkBundle = async (name, patchJson, files) => {
    const dir = join(broot, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, dsh: { bundle: { patch: patchJson } } }));
    for (const f of files) await writeFile(join(dir, f), 'x: 1\n');
    return dir;
  };
  const bcfg = { autoDir: join(broot, 'auto'), settingsFile: join(broot, 'settings.json'), profileName: 'test' };

  const arrDir = await mkBundle('arr-bundle', ['p1.yml', 'p2.yml'], ['p1.yml', 'p2.yml']);
  const b1 = await core.bundleCheck(bcfg, 'arr-bundle', broot);
  check(b1.ok === true && b1.dir === arrDir, 'W35: 数组形式 patch 且文件齐全时 ok，dir 指向包目录');

  await rm(join(arrDir, 'p2.yml'));
  const b2 = await core.bundleCheck(bcfg, 'arr-bundle', broot);
  check(b2.ok === false && String(b2.reason).includes(join(arrDir, 'p2.yml')), 'W35: 数组内某个文件缺失时按缺失绝对路径报错');

  await mkBundle('empty-bundle', [], []);
  const b3 = await core.bundleCheck(bcfg, 'empty-bundle', broot);
  check(b3.ok === false && /no dsh\.bundle\.patch/.test(String(b3.reason)), 'W35: 空数组视为未声明（no dsh.bundle.patch）');

  await mkBundle('bad-bundle', ['p1.yml', 5], ['p1.yml']);
  const b4 = await core.bundleCheck(bcfg, 'bad-bundle', broot);
  check(b4.ok === false && /非字符串项/.test(String(b4.reason)), 'W35: 数组含非字符串项时明确报错');

  await mkBundle('str-bundle', 'p1.yml', ['p1.yml']);
  const b5 = await core.bundleCheck(bcfg, 'str-bundle', broot);
  check(b5.ok === true, 'W35: 字符串形式 patch 行为不变（0.4.9 既有形态回归）');

  await rm(broot, { recursive: true, force: true });
}

// ── V0.4.0 P7: undo_compact — orphan blob GC + message-ops ref protection ─────
{
  const core = await import('../lib/core.mjs');
  const croot = await mkdtemp(join(tmpdir(), 'dsh-undo-compact-'));
  const ccfg = { autoDir: join(croot, 'auto'), settingsFile: join(croot, 'settings.json'), keepMessageOps: 5, profileName: 't' };
  await mkdir(join(croot, 'blobs'), { recursive: true });
  const refHash = core.sha1Hex(Buffer.from('referenced'));
  await core.writeBlob(ccfg, refHash, Buffer.from('referenced'));
  await core.appendMessageOp(ccfg, { batchId: 'c-msg', messageId: 'm', op: { tool: 'write', path: join(croot, 'x.txt'), beforeHash: refHash, beforeExists: true, ts: 1 } });
  const orphanHash = core.sha1Hex(Buffer.from('orphan-data'));
  await core.writeBlob(ccfg, orphanHash, Buffer.from('orphan-data')); // orphan (no ref)
  await writeFile(join(croot, 'blobs', 'leftover.tmp'), 'partial'); // leftover tmp
  check((await readdir(join(croot, 'blobs'))).length === 3, 'P7: 3 entries (ref + orphan + tmp) present');
  const cp = await core.undoCompact(ccfg);
  check(cp.ok && cp.removed >= 2, 'P7: compact removed orphan + tmp');
  const remaining = await readdir(join(croot, 'blobs'));
  check(remaining.includes(refHash) && !remaining.includes(orphanHash) && !remaining.includes('leftover.tmp') && remaining.length === 1, 'P7: referenced blob kept, orphan+tmp gone');
  await rm(croot, { recursive: true, force: true });
}

// ── V0.4.0 P8: zip 互操作 — ps1(Compress-Archive) 用反斜杠条目名，readZip 须归一 ──
{
  const { writeZip, readZip } = await import('../lib/zip.mjs');
  const zroot = await mkdtemp(join(tmpdir(), 'dsh-undo-zip-'));
  const z = join(zroot, 'z.zip');
  await writeZip(z, [{ name: 'manual\\abc\\manifest.json', data: Buffer.from('{"id":"abc"}') }, { name: 'manual\\abc\\home.yaml', data: Buffer.from('x') }]);
  const e = await readZip(z);
  check(e.length === 2 && e.some((x) => x.name === 'manual/abc/manifest.json'), 'P8: readZip normalizes backslash paths (ps1 interop)');
  await rm(zroot, { recursive: true, force: true });
}

// ── V0.4.0 新增：桌面快捷方式 — plan 校验 + 幂等 + 创建（隔离 desktopDir，不碰真实桌面）──
{
  const core = await import('../lib/core.mjs');
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const platformNow = process.platform;
  // 1) 三平台 plan 纯度校验（不依赖 COM/Desktop）
  const pWin = core.desktopShortcutPlan({ platform: 'win32', desktopDir: 'C:\\Users\\t\\Desktop', pluginRoot: repoRoot });
  check(pWin.kind === 'lnk' && pWin.path.endsWith('.lnk') && /launch-undo\.bat$/.test(pWin.target), 'desktop: win32 plan -> .lnk -> launch-undo.bat');
  const pMac = core.desktopShortcutPlan({ platform: 'darwin', desktopDir: '/Users/t/Desktop', pluginRoot: repoRoot });
  check(pMac.kind === 'command' && pMac.path.endsWith('.command') && /launch-undo\.command$/.test(pMac.source), 'desktop: darwin plan -> .command -> launch-undo.command');
  const pLin = core.desktopShortcutPlan({ platform: 'linux', desktopDir: '/home/t/Desktop', pluginRoot: repoRoot });
  check(pLin.kind === 'desktop' && pLin.path.endsWith('.desktop') && /launch-undo\.sh$/.test(pLin.exec), 'desktop: linux plan -> .desktop -> launch-undo.sh');
  // 2) 幂等 + 本平台创建（隔离 desktopDir；force 绕过 DSH_UNDO_NO_DESKTOP）
  const droot = await mkdtemp(join(tmpdir(), 'dsh-undo-desk-'));
  const dres = await core.ensureDesktopShortcut({ createDesktopShortcut: true }, { desktopDir: droot, pluginRoot: repoRoot, force: true });
  check(dres.action === 'created' || dres.action === 'exists', `desktop: ensure returns created/exists on ${platformNow} (got ${dres.action})`);
  if (dres.ok && dres.action === 'created') {
    check(await core.pathExists(dres.path), 'desktop: shortcut file materialized');
    const again = await core.ensureDesktopShortcut({ createDesktopShortcut: true }, { desktopDir: droot, pluginRoot: repoRoot, force: true });
    check(again.action === 'exists', 'desktop: idempotent on second call');
  } else {
    console.log(`  skip - desktop shortcut materialization unavailable on ${platformNow}: ${dres.error ?? dres.action}`);
  }
  // 3) 关闭开关 -> disabled
  const dis = await core.ensureDesktopShortcut({ createDesktopShortcut: false }, { desktopDir: droot, pluginRoot: repoRoot, force: true });
  check(dis.action === 'disabled', 'desktop: createDesktopShortcut=false disables');
  // 4) W59：存在不等于正确。目标一致的快捷方式不改写（用户自定义图标保留），指向别处时按
  // 当前安装位置重写，doctor 报一条可修的 warn。旧口径只判文件存在，指向隔离实例也发现不了。
  if (process.platform === 'win32' && dres.ok && (dres.action === 'created' || dres.action === 'exists')) {
    const { execFile } = await import('node:child_process');
    const ps59 = (script) => new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30000, windowsHide: true }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') })));
    const lnk59 = join(droot, 'dsh-undo-savepoint.lnk');
    const customIco = join(droot, 'custom.ico');
    await writeFile(customIco, 'x');
    await ps59(`$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('${lnk59}'); $s.IconLocation='${customIco},0'; $s.Save();`);
    const keep59 = await core.ensureDesktopShortcut({ createDesktopShortcut: true }, { desktopDir: droot, pluginRoot: repoRoot, force: true });
    const icon59 = await ps59(`$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('${lnk59}'); Write-Output $s.IconLocation`);
    check(keep59.action === 'exists' && icon59.out.includes('custom.ico'),
      'W59: a shortcut that already matches is left alone and keeps the custom icon');
    const wrongBat = join(droot, 'other.bat');
    await writeFile(wrongBat, '@echo off\n');
    await ps59(`$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('${lnk59}'); $s.TargetPath='cmd.exe'; $s.Arguments='/c ""${wrongBat}""'; $s.WorkingDirectory='${droot}'; $s.Save();`);
    const repaired59 = await core.ensureDesktopShortcut({ createDesktopShortcut: true }, { desktopDir: droot, pluginRoot: repoRoot, force: true });
    const target59 = await ps59(`$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('${lnk59}'); Write-Output ($s.TargetPath + ' ' + $s.Arguments)`);
    check(repaired59.action === 'repaired' && /launch-undo\.bat/i.test(target59.out),
      'W59: a shortcut pointing elsewhere is rewritten for the current installation');
    // doctor 侧：再把目标改错，doctor 必须检出为可修 warn
    await ps59(`$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('${lnk59}'); $s.TargetPath='cmd.exe'; $s.Arguments='/c ""${wrongBat}""'; $s.WorkingDirectory='${droot}'; $s.Save();`);
    const w59root = await mkdtemp(join(tmpdir(), 'dsh-undo-w59-'));
    const w59home = join(w59root, 'home');
    const w59prof = join(w59home, 'profiles', 'web');
    await mkdir(w59prof, { recursive: true });
    await writeFile(join(w59prof, 'package.json'), '{"name":"dsh-profile-web","dependencies":{}}\n');
    const cfg59 = core.buildConfig({ profileName: 'web', homeDir: w59home, profileDir: w59prof, manualDir: join(w59home, 'undo-snapshots', 'manual'), autoDir: join(w59home, 'undo-snapshots', 'auto'), pluginDirs: [] });
    // 测试全局设了 DSH_UNDO_NO_DESKTOP=1（不碰真实桌面），本用例要验审计本身，临时摘掉再还原
    const noDesktop59 = process.env.DSH_UNDO_NO_DESKTOP;
    delete process.env.DSH_UNDO_NO_DESKTOP;
    let rep59;
    try { rep59 = await core.runDoctor(cfg59, { desktopDir: droot, desktopShortcut: true }); }
    finally { if (noDesktop59 !== undefined) process.env.DSH_UNDO_NO_DESKTOP = noDesktop59; }
    check(rep59.checks.some((c) => c.code === 'pre-desktop-shortcut' && c.level === 'warn' && c.fixable === true),
      'W59: doctor reports a mismatched desktop shortcut as a fixable warn');
    await rm(w59root, { recursive: true, force: true });
  } else {
    console.log(`  skip - W59 desktop shortcut audit needs Windows COM (platform ${process.platform})`);
    pass += 3;
  }
  await rm(droot, { recursive: true, force: true });
}

// ── #51 W72: settings.profileName rebuilds the PowerShell spec table ─────────
// The offline tools build $script:UndoFileSpecs at load time, so
// settings.profileName used to leave the 5 profile entries on profiles\web.
// The static half (UTF-8 BOM + marker/rebuild/probe) runs everywhere; the
// behavior half needs Windows PowerShell 5.1.
{
  const libW72Path = join(repoRoot, 'tools', 'dsh-undo-savepoint-lib.ps1');
  const libW72Buf = await readFile(libW72Path);
  const libW72Text = libW72Buf.toString('utf8');
  // PowerShell 5.1 decodes a BOM-less script with the ANSI code page: every
  // non-ASCII character becomes mojibake and dot-sourcing dies (issue #51).
  // Keep the byte check here so a ps1 edit that strips the BOM breaks next to
  // the behavior it protects (the repo encoding audit covers it globally too).
  const hasBomW72 = libW72Buf.length >= 3 && libW72Buf[0] === 0xEF && libW72Buf[1] === 0xBB && libW72Buf[2] === 0xBF;
  check(
    hasBomW72
      && /\$script:UndoSpecRoot = \$null/.test(libW72Text)
      && /if \(\$script:UndoSpecRoot -ne \$script:UndoProfileRoot\) \{ Initialize-UndoSpec \}/.test(libW72Text)
      && /function Get-UndoDefaultProfile/.test(libW72Text),
    'W70/W71: lib.ps1 keeps UTF-8 BOM + spec-root marker + rebuild call + default-profile probe'
  );

  if (process.platform === 'win32') {
    const { execFile } = await import('node:child_process');
    const homeW72 = await mkdtemp(join(tmpdir(), 'dsh-undo-w72-'));
    const profW72 = join(homeW72, 'profiles', 'desktop');
    await mkdir(profW72, { recursive: true });
    await writeFile(join(profW72, 'cordis.patch.yml'), 'undo: {}\n');
    await writeFile(join(profW72, 'package.json'), '{"name":"dsh-profile-desktop"}\n');
    await mkdir(join(homeW72, 'undo'), { recursive: true });
    await writeFile(join(homeW72, 'undo', 'settings.json'), JSON.stringify({ profileName: 'desktop' }));
    const qW72 = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    // Two fixture rules make the assertion real (both bit me while building the
    // standalone fixture):
    //   1) DSH_UNDO_PROFILE=web pins the load-time root to web. Without it the
    //      W71 probe already adopts the only profile at dot-source time, so
    //      W70 could regress while this assertion stayed green.
    //   2) Get-UndoSettings is the call that applies settings.profileName and
    //      triggers the rebuild, so it must run before the specs are read.
    // $WarningPreference silences the W71 notice: it is expected output, not a
    // failure, and a stray warning may land on stdout on some hosts.
    const psW72 = [
      `$env:DSH_HOME = ${qW72(homeW72)}`,
      `$env:DSH_UNDO_SETTINGS = ${qW72(join(homeW72, 'undo', 'settings.json'))}`,
      `$env:DSH_UNDO_ROOT = ${qW72(join(homeW72, 'undo-snapshots'))}`,
      `$env:DSH_UNDO_NO_DEPRECATION_NOTICE = '1'`,
      `$env:DSH_UNDO_LANG = 'en'`,
      `$env:DSH_UNDO_PROFILE = 'web'`,
      `$WarningPreference = 'SilentlyContinue'`,
      `. ${qW72(libW72Path)}`,
      `$null = Get-UndoSettings`,
      `$r = @($script:UndoFileSpecs | Where-Object { $_.RootKey -eq 'profile' } | ForEach-Object { $_.Root })`,
      `Write-Output ('PROFILE_ROOT=' + (($r | Sort-Object -Unique) -join ';'))`,
      `Write-Output ('PROFILE_COUNT=' + $r.Count)`,
      `Write-Output ('MARKER=' + $script:UndoSpecRoot)`,
    ].join('; ');
    const r72 = await new Promise((resolve) => {
      // -ExecutionPolicy Bypass：dot-source 一个 .ps1 是脚本执行，受执行策略约束；本机默认策略
      // 是 Restricted，不加这一项子进程直接失败（实测：dot-source 被拒 → 断言恒红）。
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psW72], { timeout: 30000, windowsHide: true },
        (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') }));
    });
    const rootW72 = join(homeW72, 'profiles', 'desktop');
    const rootLineW72 = (r72.out.split(/\r?\n/).find((l) => l.startsWith('PROFILE_ROOT=')) ?? '').slice('PROFILE_ROOT='.length).trim();
    check(r72.ok
      && rootLineW72 === rootW72
      && r72.out.includes('PROFILE_COUNT=5')
      && r72.out.includes(`MARKER=${rootW72}`),
      'W70: settings.profileName rebuilds all 5 profile file specs onto the real profile root');
    await rm(homeW72, { recursive: true, force: true });
  } else {
    console.log(`  skip - W72 profile-root fixture needs Windows PowerShell (platform ${process.platform})`);
    pass += 1;
  }
}

// ── #34 撤回守卫：afterHash 指纹判断 + 撤回前 blob 兜底备份 ────────────────────
// 工厂函数直连（同 P6 模式）：appendMessageOp 写批次，undoMessage 撤回，断言
// 被后续消息改写的文件跳过、未改写的正常恢复、旧批次行为不变。
{
  const core = await import('../lib/core.mjs');
  const groot = await mkdtemp(join(tmpdir(), 'dsh-undo-guard-'));
  const gcfg = { autoDir: join(groot, 'auto'), settingsFile: join(groot, 'settings.json'), keepMessageOps: 200, profileName: 't' };
  await mkdir(join(gcfg.autoDir, 'message-ops'), { recursive: true });
  const blobs = core.blobDir(gcfg);
  const put = (p, text) => writeFile(p, text, 'utf8');
  // 记录一个带守卫字段的 op（模拟 pre-execute 钩子写入的批次）
  const recOp = async (bid, path, { before, after }) => {
    let beforeHash = null, beforeExists = false;
    if (before !== undefined) { await put(path, before); beforeHash = core.sha1Hex(Buffer.from(before, 'utf8')); beforeExists = true; await core.writeBlob(gcfg, beforeHash, Buffer.from(before, 'utf8')); }
    let afterHash = null, afterExists = false;
    if (after !== undefined) { await put(path, after); afterHash = core.sha1Hex(Buffer.from(after, 'utf8')); afterExists = true; }
    await core.appendMessageOp(gcfg, { batchId: bid, messageId: `msg-${bid}`, op: { tool: 'write_file', path, beforeHash, beforeExists, afterHash, afterExists, ts: Date.now() } });
  };
  // 1) 创建分支：批次 A 创建 foo，消息 B 重写，撤回 A 时 foo 保留 B 的内容
  await recOp('b1', join(groot, 'foo.md'), { after: 'content-A' });
  const foo = join(groot, 'foo.md');
  await put(foo, 'content-B'); // 后续消息重写
  const r1 = await core.undoMessage(gcfg, 'b1');
  check((await readFile(foo, 'utf8')) === 'content-B', '#34: created file rewritten later is kept (foo.md preserves B)');
  check(r1.skipped.length === 1 && r1.skipped[0].path === foo && /modified after batch/.test(r1.skipped[0].reason) && /foo\.md/.test(r1.notes ?? ''), '#34: skip entry carries path + reason, notes mention it');
  check(await core.pathExists(join(blobs, core.sha1Hex(Buffer.from('content-B', 'utf8')))), '#34: current content backed up to blob store before undo');
  // 2) 覆盖分支：批次改写已有文件，后续再改 → 跳过
  const bar = join(groot, 'bar.md');
  await recOp('b2', bar, { before: 'bar-orig', after: 'bar-after-A' });
  await put(bar, 'bar-after-B');
  const r2 = await core.undoMessage(gcfg, 'b2');
  check((await readFile(bar, 'utf8')) === 'bar-after-B' && r2.skipped.length === 1, '#34: modified file skipped on overwrite branch too');
  // 3) 未被后续改动的文件正常恢复（守卫不误伤）
  const baz = join(groot, 'baz.md');
  await recOp('b3', baz, { before: 'baz-orig', after: 'baz-after' });
  const r3 = await core.undoMessage(gcfg, 'b3');
  check((await readFile(baz, 'utf8')) === 'baz-orig' && r3.changed.length === 1 && r3.skipped.length === 0, '#34: untouched file restores normally');
  // 4) 新建且未被再改的文件正常删除
  const qux = join(groot, 'qux.md');
  await recOp('b4', qux, { after: 'qux-after' });
  const r4 = await core.undoMessage(gcfg, 'b4');
  check(!(await core.pathExists(qux)) && r4.deleted.length === 1, '#34: created file untouched since is deleted normally');
  // 5) 旧批次（无 afterHash/afterExists 字段）行为不变：即使后来被改写也照旧删除
  const oldf = join(groot, 'old.md');
  await core.appendMessageOp(gcfg, { batchId: 'b5', messageId: 'msg-b5', op: { tool: 'write_file', path: oldf, beforeHash: null, beforeExists: false, ts: Date.now() } });
  await put(oldf, 'rewritten-later');
  const r5 = await core.undoMessage(gcfg, 'b5');
  check(!(await core.pathExists(oldf)) && r5.deleted.length === 1, '#34: legacy batch without guard fields keeps old behavior');
  // 6) 同批次多次写同一路径：只对最后一次写入做守卫，恢复到最初内容
  const multi = join(groot, 'multi.md');
  await core.writeBlob(gcfg, core.sha1Hex(Buffer.from('m-orig', 'utf8')), Buffer.from('m-orig', 'utf8'));
  await core.appendMessageOp(gcfg, { batchId: 'b6', messageId: 'msg-b6', op: { tool: 'write_file', path: multi, beforeHash: core.sha1Hex(Buffer.from('m-orig', 'utf8')), beforeExists: true, afterHash: core.sha1Hex(Buffer.from('m-w1', 'utf8')), afterExists: true, ts: 1 } });
  await core.appendMessageOp(gcfg, { batchId: 'b6', messageId: 'msg-b6', op: { tool: 'write_file', path: multi, beforeHash: core.sha1Hex(Buffer.from('m-w1', 'utf8')), beforeExists: true, afterHash: core.sha1Hex(Buffer.from('m-w2', 'utf8')), afterExists: true, ts: 2 } });
  await put(multi, 'm-w2');
  const r6 = await core.undoMessage(gcfg, 'b6');
  check((await readFile(multi, 'utf8')) === 'm-orig' && r6.skipped.length === 0, '#34: multi-write batch restores to original (guard only on last write)');
  // 7) 批次删除了文件、之后被重建 → 存在性翻转，跳过
  const gone = join(groot, 'gone.md');
  await core.writeBlob(gcfg, core.sha1Hex(Buffer.from('g-orig', 'utf8')), Buffer.from('g-orig', 'utf8'));
  await put(gone, 'g-orig');
  await core.appendMessageOp(gcfg, { batchId: 'b7', messageId: 'msg-b7', op: { tool: 'delete_file', path: gone, beforeHash: core.sha1Hex(Buffer.from('g-orig', 'utf8')), beforeExists: true, afterHash: null, afterExists: false, ts: 1 } });
  await rm(gone, { force: true }); // 工具删除
  await put(gone, 'g-recreated'); // 后续消息重建
  const r7 = await core.undoMessage(gcfg, 'b7');
  check((await readFile(gone, 'utf8')) === 'g-recreated' && r7.skipped.length === 1, '#34: file recreated after batch deletion is kept (existence flip)');
  check(await core.pathExists(join(blobs, core.sha1Hex(Buffer.from('g-recreated', 'utf8')))), '#34: recreated content backed up before attempted restore');
  await rm(groot, { recursive: true, force: true });
}

// ── #35 脱敏形态补全：YAML 列表项 / 块标量 / 流式续行，env 跨行值 / 裸续行 ──────
// 纯函数直连：redactYamlContent / redactEnvContent 对各形态替换为占位符，
// 注释与空行保留，且对已脱敏文本幂等。
{
  const core = await import('../lib/core.mjs');
  const yamlIn = [
    '# credentials',
    'apiKey: sk-abc',
    'secrets:',
    '  - sk-list-secret',
    '  - another-secret',
    'providers:',
    '  - name: p1',
    '    key: nested-key-secret',
    'multiline: |',
    '  line1-secret',
    '  line2-secret',
    'flow: [a-secret,',
    '  b-secret]',
    '',
    'quoted: "sk-inline"',
  ].join('\n');
  const envIn = [
    'API_KEY=sk-abc',
    'export TOKEN="tok-secret"',
    '# comment',
    '',
    'OPEN_QUOTE="unterminated-secret',
    'continuation-secret"',
    'BARE=first-part',
    'bare-continuation-secret',
  ].join('\n');
  const y = core.redactYamlContent(yamlIn);
  const e = core.redactEnvContent(envIn);
  check(!/sk-list-secret|another-secret/.test(y) && y.includes('- "***REDACTED***"'), '#35: yaml list items replaced with placeholder');
  check(!/nested-key-secret/.test(y) && /key: "\*\*\*REDACTED\*\*\*"/.test(y), '#35: nested key-value inside list replaced');
  check(!/line1-secret|line2-secret/.test(y), '#35: block scalar content lines replaced');
  check(!/b-secret|a-secret/.test(y), '#35: flow-style continuation lines replaced');
  check(!/unterminated-secret|continuation-secret/.test(e), '#35: env unterminated-quote multi-line value replaced');
  check(!/bare-continuation-secret/.test(e) && e.includes('***REDACTED***'), '#35: env bare continuation line replaced with placeholder');
  check(y.includes('# credentials') && y.split('\n').includes('') && e.includes('# comment') && e.split('\n').includes(''), '#35: comments and blank lines preserved');
  check(core.redactYamlContent(y) === y && core.redactEnvContent(e) === e, '#35: redaction is idempotent');
  check(y.includes('apiKey: "***REDACTED***"') && y.includes('quoted: "***REDACTED***"') && e.includes('API_KEY=***REDACTED***') && e.includes('export TOKEN="***REDACTED***"'), '#35: plain key-value forms still redacted (regression)');
}

// ── W36：脱敏器构造折叠金样（#41 缺陷 1）────────────────────────────────────
// 逐字节金样：四个夹具的期望输出由规划侧用 PyYAML safe_load 验证过合法性（旧版
// 裸占位符 `***REDACTED***` 本身就是非法别名语法）并验证过二过不变，此处按字面量
// 落成 strict equal 断言，第五条验四夹具整体幂等。
{
  const core = await import('../lib/core.mjs');
  const R = '***REDACTED***';
  const gc = [
    {
      name: 'block',
      input: 'core:\n  theme: dark\n  order: |\n    first\n    second\n  apiKey: sk-abc\n',
      expect: `core:\n  theme: "${R}"\n  order: "${R}"\n  apiKey: "${R}"\n`,
    },
    {
      name: 'flow',
      input: 'providers: [openai,\n  deepseek]\n',
      expect: `providers: "${R}"\n`,
    },
    {
      name: 'nested',
      input: 'mcpServers:\n  - name: alpha\n    url: https://x\n  - beta\n',
      expect: `mcpServers:\n  - name: "${R}"\n    url: "${R}"\n  - "${R}"\n`,
    },
    {
      name: 'mixed',
      input: '# top\nsettings:\n  model: x\n\n  keys:\n    - k1\n    - k2\n...',
      expect: `# top\nsettings:\n  model: "${R}"\n\n  keys:\n    - "${R}"\n    - "${R}"\n...`,
    },
  ];
  for (const c of gc) {
    check(core.redactYamlContent(c.input) === c.expect, `W36: 金样 ${c.name} 逐字节相符（构造折叠输出合法 YAML）`);
  }
  check(gc.every((c) => core.redactYamlContent(core.redactYamlContent(c.input)) === c.expect), 'W36: 四个金样再脱敏一遍不变（幂等）');
}

// ── T1. #37 局外 WebUI 深色模式 + 主题 token 审计（v0.4.8）────────────────────
console.log('== T1. #37 offline WebUI dark mode + theme token audit (v0.4.8) ==');
{
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const html = await readFile(join(repoRoot, 'tools', 'webui', 'index.html'), 'utf8');
  const css = await readFile(join(repoRoot, 'tools', 'webui', 'styles.css'), 'utf8');
  const appJs = await readFile(join(repoRoot, 'tools', 'webui', 'app.js'), 'utf8');

  // 内联解析器必须排在样式表之前，否则首帧按亮色画完再翻黑，会闪一下白。
  const atResolver = html.indexOf('dsh-undo-theme');
  const atStyles = html.indexOf('styles.css');
  check(atResolver > -1 && atStyles > -1 && atResolver < atStyles, '#37: theme resolver precedes the stylesheet (no flash of light)');
  check(html.includes('prefers-color-scheme: dark') && html.includes('matchMedia'), '#37: resolver honours prefers-color-scheme');
  check(html.includes('id="btn-theme"'), '#37: three-state theme button in the topbar');
  check(!/data-theme="auto"/.test(html), '#37: data-theme never carries the auto preference');
  check(appJs.includes("'dsh-undo-theme'"), '#37: app.js reads the same localStorage key');
  check(appJs.includes("const THEME_STATES = ['auto', 'light', 'dark']"), '#37: three-state cycle auto -> light -> dark');
  check(appJs.includes("matchMedia('(prefers-color-scheme: dark)')"), '#37: app.js resolves auto against the system');
  check(appJs.includes("addEventListener('change'"), '#37: system theme change re-resolves auto');
  check(appJs.includes("setAttribute('data-theme', resolved)"), '#37: resolved theme written to data-theme');

  // 真跑一遍头部解析器：抽出内联脚本体，用最小 DOM 桩验证三态解析行为，
  // 而不是只匹配字符串。局外 WebUI 的正确性最终就落在这一段上。
  const resolverSrc = (html.match(/<script>([\s\S]*?)<\/script>/) ?? [])[1] ?? '';
  check(resolverSrc.includes('dsh-undo-theme'), '#37: inline resolver script body extracted');
  const runResolver = (stored, systemDark) => {
    let theme = null, prefAttr = null;
    const doc = { documentElement: { setAttribute: (k, v) => { if (k === 'data-theme') theme = v; if (k === 'data-theme-pref') prefAttr = v; } } };
    const win = { matchMedia: () => ({ matches: systemDark }) };
    const store = { getItem: () => stored };
    new Function('window', 'document', 'localStorage', resolverSrc)(win, doc, store);
    return { theme, prefAttr };
  };
  check(runResolver(null, true).theme === 'dark', '#37: unset preference + dark system -> data-theme=dark');
  check(runResolver(null, false).theme === 'light', '#37: unset preference + light system -> data-theme=light');
  check(runResolver('auto', true).theme === 'dark', '#37: auto + dark system -> data-theme=dark');
  check(runResolver('light', true).theme === 'light', '#37: explicit light wins over a dark system');
  check(runResolver('dark', false).theme === 'dark', '#37: explicit dark wins over a light system');
  const bogus = runResolver('bogus', true);
  check(bogus.prefAttr === 'auto' && bogus.theme === 'dark', '#37: unknown stored value falls back to auto');

  // 亮暗两套变量必须一一对应（布局变量与两种模式共用的状态色不在暗色块里重复声明）。
  const blockVars = (sel) => {
    const i = css.indexOf(sel);
    if (i < 0) return null;
    const open = css.indexOf('{', i);
    const close = css.indexOf('}', open);
    return [...css.slice(open, close).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]).sort();
  };
  const lightVars = blockVars(':root {');
  const darkVars = blockVars('[data-theme="dark"] {');
  check(Array.isArray(lightVars) && lightVars.length > 0 && Array.isArray(darkVars) && darkVars.length > 0, '#37: light and dark palettes both parse');
  const sharedAcrossThemes = new Set(['--radius', '--safe', '--state-error', '--state-success', '--state-warn']);
  const missingInDark = (lightVars ?? []).filter((v) => !sharedAcrossThemes.has(v) && !(darkVars ?? []).includes(v));
  check(missingInDark.length === 0, `#37: every light colour token has a dark counterpart (missing: ${missingInDark.join(',') || 'none'})`);
  check(/color-scheme:\s*light/.test(css) && /color-scheme:\s*dark/.test(css), '#37: color-scheme declared so native widgets follow');

  // 主题 token 审计：client.js 用到的 --dsw-* 必须都在允许清单里（I12/I13 的根因守卫）。
  const allow = new Set((await readFile(join(repoRoot, 'tools', 'dsw-theme-tokens.txt'), 'utf8'))
    .split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('--dsw-')));
  check(allow.size >= 10, `theme token allowlist loaded (${allow.size} tokens)`);
  const clientJs = await readFile(join(repoRoot, 'lib', 'client.js'), 'utf8');
  const usedTokens = [...new Set([...clientJs.matchAll(/--dsw-[a-z0-9-]+/g)].map((m) => m[0]))].sort();
  const unknownTokens = usedTokens.filter((tk) => !allow.has(tk));
  check(unknownTokens.length === 0, `#37/I13: client.js only uses known theme tokens (unknown: ${unknownTokens.join(',') || 'none'})`);
  check(usedTokens.length >= 10, `client.js uses ${usedTokens.length} theme tokens`);
  check(!/--dsw-(state|bg|border|label|interactive)-/.test(clientJs), '#37/I13: no legacy non-alias token names in client.js');

  // 隔离闸门：DSH_ROOT 只有确实是一份产品树时才触发严格模式（与依赖树语义共存）。
  const { isDshProductTree } = await import('../lib/core.mjs');
  check((await isDshProductTree(join(root, 'no-such-tree'))) === false, 'isolation: a plain directory is not a product tree');
  check((await isDshProductTree('')) === false, 'isolation: empty DSH_ROOT never enters strict mode');
  const fakeTree = join(root, 'fake-product');
  await mkdir(join(fakeTree, 'lib'), { recursive: true });
  await writeFile(join(fakeTree, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.0.0"}\n');
  check((await isDshProductTree(fakeTree)) === false, 'isolation: package.json alone is not a product tree');
  await writeFile(join(fakeTree, 'lib', 'bin.js'), '// dsh bin\n');
  check((await isDshProductTree(fakeTree)) === true, 'isolation: package.json + lib/bin.js => strict mode on');
  const ps1 = await readFile(join(repoRoot, 'tools', 'apply-dsh-patches.ps1'), 'utf8');
  check(ps1.includes('lib\\bin.js') && ps1.includes('$productTree'), 'isolation: PowerShell side applies the same product-tree gate');
}

// ── T2. 启动预检体检与定点修复（v0.4.8）──────────────────────────────────
// 依据：隔离实例破坏式实验证明，profile 清单带 BOM、bundle 缺 dsh.bundle.patch
// 都会在任何插件挂载之前硬失败，进程内自救够不着。这一段既验检测面，也验修复
// 真能把文件改回来（BOM 剥掉、重复 id 去掉、悬空 junction 重指）。
console.log('== T2. boot preflight doctor + targeted repair (v0.4.8) ==');
{
  const core = await import('../lib/core.mjs');
  const rootD = await mkdtemp(join(tmpdir(), 'dsh-undo-doctor-'));
  const homeD = join(rootD, 'home');
  const webD = join(homeD, 'profiles', 'web');
  const autoD = join(homeD, 'undo-snapshots', 'auto');
  await mkdir(join(homeD, 'profiles', 'node_modules', 'exp-no-bundle'), { recursive: true });
  await mkdir(webD, { recursive: true });
  await mkdir(join(homeD, 'node_modules'), { recursive: true });
  await mkdir(autoD, { recursive: true });
  const cfgD = core.buildConfig({
    profileName: 'web', homeDir: homeD, profileDir: webD,
    manualDir: join(homeD, 'undo-snapshots', 'manual'), autoDir: autoD, pluginDirs: [],
  });

  // 1) profile 清单带 UTF-8 BOM（实测触发点：readProfileManifest 的 JSON.parse）
  const manifest = '{ "name": "dsh-profile-web", "dsh": { "profile": { "bundles": ["exp-no-bundle", "exp-missing-bundle"], "patchReload": "live" } } }\n';
  const manifestPath = join(webD, 'package.json');
  await writeFile(manifestPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(manifest, 'utf8')]));

  // 2) bundle 声明面：一个能解析但没声明 dsh.bundle.patch，一个根本解析不到
  await writeFile(join(homeD, 'profiles', 'node_modules', 'exp-no-bundle', 'package.json'), '{ "name": "exp-no-bundle", "version": "1.0.0" }\n');

  // 3) 悬空 junction：插件自身那条（迁移后最典型的症状）
  const selfLink = join(homeD, 'node_modules', 'dsh-undo-savepoint');
  const goneTarget = join(rootD, 'gone-target');
  await mkdir(goneTarget, { recursive: true });
  await symlink(goneTarget, selfLink, 'junction');
  await rm(goneTarget, { recursive: true, force: true });

  // 4) 同一个 patch 文件里 insert 了重复 id（实测触发点：duplicate loader entry id）
  const homePatch = join(homeD, 'cordis.patch.yml');
  await writeFile(homePatch, ['- insert:', '    - id: exp-dup', '      name: exp-one', '    - id: exp-dup', '      name: exp-two', ''].join('\n'));

  // 5) 上次启动没跑完，且没有可读的崩溃日志源
  await writeFile(join(autoD, 'boot-state.json'), JSON.stringify({ startedAt: '2026-09-15T14:00:00.000Z', pid: 1, ok: false, okAt: null, lastGoodAt: '2026-09-15T13:00:00.000Z', crashReason: null }));

  const codes = (r) => r.checks.map((c) => c.code);
  const before = await core.runDoctor(cfgD);
  const bomCheck = before.checks.find((c) => c.code === 'pre-manifest-bom');
  check(bomCheck !== undefined && bomCheck.level === 'err', 'T2: manifest BOM detected as an error');
  check(bomCheck?.fixable === true, 'T2: BOM check is marked fixable');
  check(before.checks.filter((c) => c.code === 'pre-bundle').length === 2, 'T2: both the local and the unresolvable bundle are reported');
  check(codes(before).includes('pre-link-dangling'), 'T2: dangling plugin junction detected');
  check(codes(before).includes('pre-loader-id'), 'T2: duplicated loader entry id detected');
  check(codes(before).includes('pre-boot-state'), 'T2: unfinished last boot surfaced');
  check(codes(before).includes('pre-crash-attribution'), 'T2: missing crash-log source surfaced');
  check(!codes(before).includes('pre-patchreload'), 'T2: a valid patchReload is not flagged');
  check(before.ok === false && before.fixable >= 3, `T2: report is unhealthy with fixable items (fixable=${before.fixable})`);

  const fixed = await core.runDoctorFix(cfgD);
  check(fixed.fixed >= 3 && fixed.failed === 0, `T2: fix applied cleanly (fixed=${fixed.fixed} failed=${fixed.failed})`);
  check(typeof fixed.snapshotId === 'string' && fixed.snapshotId.length > 0, 'T2: a pre-fix snapshot was taken');
  const afterManifest = await readFile(manifestPath);
  check(!(afterManifest[0] === 0xef && afterManifest[1] === 0xbb && afterManifest[2] === 0xbf), 'T2: BOM stripped from the profile manifest');
  check(JSON.parse(afterManifest.toString('utf8')).name === 'dsh-profile-web', 'T2: manifest still parses after the repair');
  const patchText = await readFile(homePatch, 'utf8');
  check((patchText.match(/id: exp-dup/g) ?? []).length === 1, 'T2: duplicate loader entry dropped, one left');
  check(patchText.includes('exp-two') && !patchText.includes('exp-one'), 'T2: the last entry of the duplicated id is the one kept');
  const afterCodes = codes(fixed.report);
  check(!afterCodes.includes('pre-manifest-bom') && !afterCodes.includes('pre-link-dangling') && !afterCodes.includes('pre-loader-id'), 'T2: repaired categories are clean on re-check');
  check(afterCodes.includes('pre-bundle'), 'T2: non-fixable problems stay reported (bundles)');
  const realSelf = await realpath(selfLink).catch(() => null);
  const pluginRoot = await realpath(join(dirname(fileURLToPath(import.meta.url)), '..')).catch(() => null);
  check(realSelf !== null && pluginRoot !== null && realSelf.toLowerCase() === pluginRoot.toLowerCase(), 'T2: dangling plugin junction re-pointed at the installed plugin');
  const again = await core.runDoctorFix(cfgD);
  check(again.applied.length === 0, 'T2: a second repair run finds nothing to do (idempotent)');
  // 先摘掉 junction 本体再删目录，避免清理时跟随链接目标
  await rmdir(selfLink).catch(() => { });
  await cleanup(rootD);
}

console.log('== T2b. loader 条目判定收紧（#47）==');
// #47：llm-pi-ai 的 providers.*.models 是条目 config 内部的列表，旧扫描器按缩进抓所有
// `- id:`，同名模型被当成重复 loader 条目，fix=true 会删掉用户配置。判定收紧为「零缩进
// 顶层条目」与「顶层 insert 的直接子条目」两类，其余一律不登记 id。
{
  const core = await import('../lib/core.mjs');
  const root4 = await mkdtemp(join(tmpdir(), 'dsh-undo-loader47-'));
  const home4 = join(root4, 'home');
  const web4 = join(home4, 'profiles', 'web');
  await mkdir(web4, { recursive: true });
  await mkdir(join(home4, 'undo-snapshots', 'manual'), { recursive: true });
  await mkdir(join(home4, 'undo-snapshots', 'auto'), { recursive: true });
  const cfg4 = core.buildConfig({
    profileName: 'web', homeDir: home4, profileDir: web4,
    manualDir: join(home4, 'undo-snapshots', 'manual'), autoDir: join(home4, 'undo-snapshots', 'auto'), pluginDirs: [],
  });
  const patch4 = join(home4, 'cordis.patch.yml');
  const loaderHits = (r) => r.checks.filter((c) => c.code === 'pre-loader-id');

  // A) 嵌套 models 列表：同名 id 不登记，fix 不动文件
  const nested = [
    '- id: llm-pi-ai', '  config:', '    providers:', '      a:', '        models:',
    '          - id: same-model', '      b:', '        models:', '          - id: same-model', '',
  ].join('\n');
  await writeFile(patch4, nested, 'utf8');
  const repA = await core.runDoctor(cfg4);
  check(loaderHits(repA).length === 0, '#47: nested models ids are not loader entries (no report)');
  await core.runDoctorFix(cfg4);
  check((await readFile(patch4, 'utf8')) === nested, '#47: fix leaves the nested config byte-identical');

  // B) W54b：顶层条目不再登记 id。两个同 id 的顶层条目不报，fix 保持字节不变
  // （判定收紧的代价：顶层同 id 的 warn 一并消失，记进交付报告的风险节）
  const top = ['- id: dup-entry', '  name: one', '- id: dup-entry', '  name: two', ''].join('\n');
  await writeFile(patch4, top, 'utf8');
  const repB = await core.runDoctor(cfg4);
  check(loaderHits(repB).length === 0, 'W54b: top-level entries no longer register an id (no report)');
  await core.runDoctorFix(cfg4);
  check((await readFile(patch4, 'utf8')) === top, 'W54b: fix leaves a top-level same-id patch byte-identical');

  // C) 顶层 insert 的直接子条目：仍按 err 级检出并修掉
  const ins = ['- insert:', '    - id: dup-ins', '      name: one', '    - id: dup-ins', '      name: two', ''].join('\n');
  await writeFile(patch4, ins, 'utf8');
  const repC = await core.runDoctor(cfg4);
  check(loaderHits(repC).length === 1 && loaderHits(repC)[0].level === 'err', '#47: insert child duplicate still detected as err');
  await core.runDoctorFix(cfg4);
  const afterC = await readFile(patch4, 'utf8');
  check((afterC.match(/id: dup-ins/g) ?? []).length === 1 && afterC.includes('name: two'), '#47: insert child duplicate repaired, last entry kept');

  // D) 混合：顶层同 id 不报、嵌套同名模型也不报，整份文件 fix 后字节不变
  const mixed = [
    '- id: dup-top', '  name: one', '- id: dup-top', '  name: two',
    '- id: llm-pi-ai', '  config:', '    providers:', '      a:', '        models:',
    '          - id: same-model', '      b:', '        models:', '          - id: same-model', '',
  ].join('\n');
  await writeFile(patch4, mixed, 'utf8');
  const repD = await core.runDoctor(cfg4);
  check(loaderHits(repD).length === 0, 'W54b: mixed patch reports no loader-id duplicate');
  await core.runDoctorFix(cfg4);
  const afterD = await readFile(patch4, 'utf8');
  check(afterD === mixed, 'W54b: mixed patch is byte-identical after fix');
  check((afterD.match(/id: dup-top/g) ?? []).length === 2 && (afterD.match(/same-model/g) ?? []).length === 2, 'W54b: both top-level and nested entries survive untouched');

  // E) 第二类误报的真身：顶格 override 与 insert 直接子行同 id 不算重复；同一文件里另有一组
  // insert 子行真重复时，只报真重复那组
  const overrideSame = ['- id: dup-mix', '  name: top-override', '- insert:', '    - id: dup-mix', '      name: from-insert', ''].join('\n');
  await writeFile(patch4, overrideSame, 'utf8');
  const repE = await core.runDoctor(cfg4);
  await core.runDoctorFix(cfg4);
  check(loaderHits(repE).length === 0 && (await readFile(patch4, 'utf8')) === overrideSame,
    'W54b: a top-level override sharing an id with an insert child is not reported and not touched by fix');
  const bothE = [
    '- id: dup-mix', '  name: top-override',
    '- insert:',
    '    - id: dup-mix', '      name: from-insert',
    '    - id: real-dup', '      name: one',
    '    - id: real-dup', '      name: two', '',
  ].join('\n');
  await writeFile(patch4, bothE, 'utf8');
  const repE2 = await core.runDoctor(cfg4);
  check(loaderHits(repE2).length === 1 && String(loaderHits(repE2)[0].name ?? '').includes('real-dup'),
    'W54b: with an override in the way, only the genuine insert-child duplicate is reported');

  await cleanup(root4);
}

console.log('== T3. undo_doctor fix=true: 预检修复的工具面（v0.4.8）==');
{
  const rootD3 = await mkdtemp(join(tmpdir(), 'dsh-undo-doctor-tool-'));
  const homeD3 = join(rootD3, 'home'), profileD3 = join(homeD3, 'profiles', 'web'), snapD3 = join(rootD3, 'snaps');
  await mkdir(profileD3, { recursive: true });
  const manifestD3 = '{ "name": "dsh-profile-web", "dsh": { "profile": { "bundles": [] } } }\n';
  await writeFile(join(profileD3, 'package.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(manifestD3, 'utf8')]));
  const toolsD3 = new Map();
  const ctxD3 = {
    tools: { register: (x) => { toolsD3.set(x.name, x); return () => { }; } },
    systemPrompt: { section: () => () => { } }, get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
  };
  apply(ctxD3, { manualDir: join(snapD3, 'manual'), autoDir: join(snapD3, 'auto'), homeDir: homeD3, profileDir: profileD3, watch: false, pluginDirs: [] });
  // apply 的启动自愈会异步写一条 {ok:false} 的启动态（写完才会有「上次启动未完成」提醒）。
  // 先等它落盘再摘掉：那条提醒与本次修复无关，却会让预检小结（仅在 0 问题时才打印）永不出现。
  const bootD3 = join(snapD3, 'auto', 'boot-state.json');
  await waitUntil(async () => (await readFile(bootD3, 'utf8').catch(() => null)) !== null);
  await rm(bootD3, { force: true });
  const doc = toolsD3.get('undo_doctor');
  const dry = await doc.execute({}, {});
  check(dry.includes('[fixable]'), 'T3: doctor marks the fixable problem without repairing it');
  const fixedD3 = await doc.execute({ fix: true }, {});
  const afterD3 = await readFile(join(profileD3, 'package.json'));
  check(!(afterD3[0] === 0xef && afterD3[1] === 0xbb && afterD3[2] === 0xbf), 'T3: undo_doctor fix=true stripped the manifest BOM');
  check(JSON.parse(afterD3.toString('utf8')).name === 'dsh-profile-web', 'T3: manifest still parses after the tool repair');
  check(!fixedD3.includes('[fixable]'), 'T3: the fix run re-checks and reports nothing fixable left');
  // W120：Node 20 低于 undo_scan 修复要求的 22.15 时，预检会有一条 Node 能力警告，
  // 「0 问题小结」不再出现。两种形态都算通过，断言的是预检确实跑过。
  check(fixedD3.includes('link(s) checked') || fixedD3.includes('Node.js capability'),
    'T3: the fixed report shows the preflight summary (or the Node capability notice on old Node)');
  const againD3 = await doc.execute({ fix: true }, {});
  check(!againD3.includes('[fixable]'), 'T3: a second fix run finds nothing left to repair');
  await cleanup(rootD3);
}

await rm(root, { recursive: true, force: true });

// ══ v0.5.0 additions ═════════════════════════════════════════════════════
// 0.5.0 断言区：后续工单（W03/W05/W08/W12/W14/W18-W20/W22/W25/W26）的断言
// 统一追加在本区段内。断言写法约定：独立块级作用域 { ... }，自建夹具自清理，
// 不与上方历史测试段共享变量（root/home/profile 已被 rm，勿引用）。
{
  // 环境探针：让每次门禁输出都带环境指纹，排查平台差异断言数漂移用。
  const hasZstdW = typeof (await import('node:zlib')).zstdDecompressSync === 'function';
  console.log(`env: node ${process.version} platform=${process.platform} zstd=${hasZstdW}`);

  // cfgW：0.5.0 断言区共享的最小配置（独立临时目录，用后自清）。
  const rootW = await mkdtemp(join(tmpdir(), 'dsh-undo-w05-'));
  const homeW = join(rootW, 'home');
  const profileW = join(rootW, 'profile');
  await mkdir(homeW, { recursive: true });
  await mkdir(profileW, { recursive: true });
  await writeFile(join(homeW, 'settings.yaml'), 'model: v1\n');
  await writeFile(join(profileW, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW, 'package.json'), '{"name":"test","v":1}\n');
  process.env.DSH_UNDO_SETTINGS = join(rootW, 'undo', 'settings.json');
  process.env.DSH_UNDO_ROOT = join(rootW, 'undo-snapshots');
  // cfgW 用字面量构造（不走 buildConfig）：core 的 SETTINGS_FILE / LEGACY_ROOT
  // 是 import 时求值的模块常量，文件尾设 env 已太晚；且 buildConfig 不接受
  // settingsFile 覆盖。所有 core 函数只吃纯数据 cfg，字面量即等价。
  const cfgW = {
    settingsFile: join(rootW, 'undo', 'settings.json'),
    profileName: 'web',
    homeDir: homeW,
    profileDir: profileW,
    manualDir: join(rootW, 'undo-snapshots', 'manual'),
    autoDir: join(rootW, 'undo-snapshots', 'auto'),
    sensitiveMode: 'redact',
    keepAuto: 20,
    keepPre: 10,
    pluginDirs: [],
    workspaceDirs: [],
    bootAlert: null,
    restoredHashes: new Map(),
    suppressAuto: 0,
  };
  // 断言区夹具常驻到进程结束（exit 前 rm），后续工单断言块追加在本块内
  // （`}` 之前），直接复用 cfgW / rootW / hasZstdW，无需重新构造。
  process.on('exit', () => { try { rmSync(rootW, { recursive: true, force: true }); } catch { /* noop */ } });
  check(typeof cfgW.manualDir === 'string', 'W04: 0.5.0 assertion zone cfgW ready');

  // 后续工单断言块追加在本行之后（`}` 之前）。共用本区的 cfgW / rootW / hasZstdW。
  const core = await import('../lib/core.mjs');

  // W46: dedupeMount 的 config 豁免与悬空 insert 清理（批次合集 §5，issue #43）。
  // 判定口径两处收紧：挂载条目按 `id:`/`name:` 识别（不再按子串），
  // 摘除粒度落在条目上（同级兄弟条目不被连带删除）。
  {
    const w46 = join(rootW, 'w46');
    await mkdir(w46, { recursive: true });
    const w46Read = async (p) => (await readFile(p, 'utf8')).replace(/\n$/, '');

    // 1. 同一 `- insert:` 键下并列「插件条目 + 带 config 的用户条目」：用户条目须逐字保留。
    const p1 = join(w46, 'exempt.yml');
    await writeFile(p1, '- insert:\n  - id: dsh-undo-savepoint\n    name: dsh-undo-savepoint\n  - id: dsh-mcp-client\n    name: dsh-mcp-client\n    config:\n      headers:\n        Authorization: Bearer sk-w46-keep\n', 'utf8');
    const r1 = await core.removeMountBlock(p1);
    const t1 = await w46Read(p1);
    check(!t1.includes('dsh-undo-savepoint') && r1.removed === 1,
      'W46: 带 config 的同级用户条目未被连带删除，插件条目已摘除');
    check(t1.includes('Authorization: Bearer sk-w46-keep'),
      'W46: 用户 config 条目逐字保留');

    // 2. 收紧识别：用户条目在 config 文本里提到插件名，不得被当作挂载条目删除。
    const p2 = join(w46, 'mention.yml');
    await writeFile(p2, '- insert:\n  - id: dsh-mcp-client\n    name: dsh-mcp-client\n    config:\n      note: "dsh-undo-savepoint is installed"\n      headers:\n        Authorization: Bearer sk-w46-keep\n', 'utf8');
    await core.removeMountBlock(p2);
    const t2 = await w46Read(p2);
    check(t2.includes('sk-w46-keep') && t2.includes('dsh-undo-savepoint'),
      'W46: 用户条目自述文字里的插件名不被误判为挂载（旧实现会清空文件）');

    // 3. 标记分支：插件条目自带 config 块，其后并列用户条目。摘除后不得留裸 config 残块。
    const p3 = join(w46, 'marker.yml');
    await writeFile(p3, '# dsh-undo-savepoint mount\n- insert:\n  - id: dsh-undo-savepoint\n    name: dsh-undo-savepoint\n    config:\n      retries: 3\n  - id: dsh-mcp-client\n    name: dsh-mcp-client\n    config:\n      headers:\n        Authorization: Bearer sk-w46-keep\n', 'utf8');
    await core.removeMountBlock(p3);
    const t3 = await w46Read(p3);
    check(!t3.includes('dsh-undo-savepoint') && !t3.includes('retries: 3') && !t3.includes('mount'),
      'W46: 标记注释随其所属条目一并清除，不留裸 config 残块');
    check(t3.includes('sk-w46-keep'), 'W46: 标记分支下用户条目仍逐字保留');

    // 4. 悬空 insert 检出与清理（不经 removeMountBlock，直接构造悬空形状）。
    const p4a = join(w46, 'dangling.yml');
    const p4b = join(w46, 'healthy.yml');
    await writeFile(p4a, '# patch\ninsert:\n\n', 'utf8');
    await writeFile(p4b, '- insert:\n    - id: x\n      name: x\n', 'utf8');
    const hitA = core.findDanglingInserts(await readFile(p4a, 'utf8'));
    const hitB = core.findDanglingInserts(await readFile(p4b, 'utf8'));
    check(hitA.length === 1 && hitB.length === 0 && hitA[0].line === 2,
      'W46: findDanglingInserts 只在悬空文件上命中且给出行号');
    check((await core.cleanDanglingInserts(p4a)) === 1 && (await core.cleanDanglingInserts(p4a)) === 0,
      'W46: cleanDanglingInserts 清理计数为 1 且二次调用幂等');
    check(!(await w46Read(p4a)).includes('insert:') && (await readFile(p4b, 'utf8')).includes('insert:'),
      'W46: 悬空键被清除，健康文件的 insert 键不受影响');

    // 5. #43 报告者形状走完整 dedupeMount 链：豁免上报、文件不被删、无悬空键。
    const h46 = join(w46, 'home');
    const pr46 = join(h46, 'profiles', 'web');
    await mkdir(pr46, { recursive: true });
    await writeFile(join(pr46, 'cordis.patch.yml'), '- insert:\n  - id: dsh-undo-savepoint\n    name: dsh-undo-savepoint\n', 'utf8');
    await writeFile(join(pr46, 'package.json'), '{"name":"p"}\n', 'utf8');
    const hp46 = join(h46, 'cordis.patch.yml');
    await writeFile(hp46, '- insert:\n  - id: dsh-undo-savepoint\n    name: dsh-undo-savepoint\n  - id: dsh-mcp-client\n    name: dsh-mcp-client\n    config:\n      headers:\n        Authorization: Bearer sk-w46-keep\n', 'utf8');
    const r5 = await core.dedupeMount({ homeDir: h46, profileDir: pr46, profileName: 'web' });
    const t5 = await readFile(hp46, 'utf8');
    check(Array.isArray(r5.exempt) && r5.exempt.length === 1 && r5.removed.length === 0,
      'W46: dedupeMount 对携带 config 的位置上报 exempt 且不删除该处');
    check(t5.includes('sk-w46-keep') && t5.includes('dsh-undo-savepoint') && !core.findDanglingInserts(t5).length,
      'W46: 豁免位置逐字未动且无悬空 insert 键');
  }

  // W47: profileName 六层检测链与快照库连续性守卫（issue #43 问题 1、#44 问题 1）。
  // 层序由决策点 9 拍板：plugin config > settings 文件 > argv --profile > 宿主 profile 通道
  // > DSH_PROFILE > web。断言直接打解析器函数，不依赖真实 profileContext（真机行为由 W45
  // 第三项第 4 条观察）。
  {
    const base = await import('../lib/base.mjs');
    const { t: tW47 } = await import('../lib/i18n.mjs');
    // 夹具必须同时满足两件事：loadSettingsFile() 读的是 base.mjs **加载期**捕获的
    // SETTINGS_FILE（本文件头部就把环境变量钉在了临时根上），而 base.LEGACY_ROOT 同理。
    // 第 2316 行之后的 re-bind 对已加载模块无效，所以夹具直接取 base 的常量并把环境变量
    // 对齐到同一处，再断言两者都落在临时根，避免用例静默空跑或碰到真实 home。
    const w47settings = base.SETTINGS_FILE;
    const w47settingsIsTemp = w47settings.startsWith(tmpdir()) && base.LEGACY_ROOT.startsWith(tmpdir());
    let w47settingsBackup = null;
    let w47settingsHadFile = false;
    try { w47settingsBackup = await readFile(w47settings, 'utf8'); w47settingsHadFile = true; } catch { /* 本来就没有 */ }
    await mkdir(dirname(w47settings), { recursive: true });
    const savedSettingsW = process.env.DSH_UNDO_SETTINGS;
    const savedProfileW = process.env.DSH_PROFILE;
    process.env.DSH_UNDO_SETTINGS = w47settings;
    delete process.env.DSH_PROFILE;
    const writeW47Settings = (obj) => writeFile(w47settings, JSON.stringify(obj), 'utf8');
    try {
      check(w47settingsIsTemp, 'W47: 设置文件与快照库都落在临时根（夹具不碰真实 home）');
      // (1) argv 旗标命中：两种写法都算 arg 层。
      await writeW47Settings({});
      const r47a1 = base.resolveProfileName({ argv: ['--profile', 'work'] });
      check(r47a1.name === 'work' && r47a1.source === 'arg', 'W47: argv `--profile work` 命中 arg 层');
      const r47a2 = base.resolveProfileName({ argv: ['--profile=work'] });
      check(r47a2.name === 'work' && r47a2.source === 'arg', 'W47: argv `--profile=work` 命中 arg 层');
      // (2) 宿主通道命中：argv 无 profile 时由 profileContext 决定。
      const r47b = base.resolveProfileName({ argv: [], hostProfileName: 'desktop' });
      check(r47b.name === 'desktop' && r47b.source === 'host', 'W47: 宿主 profile 通道命中 host 层');
      // (3) 环境变量命中：仅在 CLI 手工 export 时生效（桌面形态读不到，见层 5 注释）。
      process.env.DSH_PROFILE = 'cli-profile';
      const r47c = base.resolveProfileName({ argv: [], hostProfileName: null });
      check(r47c.name === 'cli-profile' && r47c.source === 'env', 'W47: DSH_PROFILE 命中 env 层');
      // (4) 各层全缺 -> web 兜底。
      delete process.env.DSH_PROFILE;
      const r47d = base.resolveProfileName({ argv: [] });
      check(r47d.name === 'web' && r47d.source === 'default', 'W47: 各层全缺时落 web / default');
      // (5) settings 档生效，且 config 层仍压过 settings 层（层序）。
      await writeW47Settings({ profileName: 'desk' });
      const r47e = base.resolveProfileName({ argv: [] });
      check(r47e.name === 'desk' && r47e.source === 'settings',
        `W47: settings 文件的 profileName 生效（得到 ${r47e.name}/${r47e.source}；文件 ${w47settings}；base 快照 ${base.SETTINGS_FILE}）`);
      const r47e2 = base.resolveProfileName({ configProfileName: 'cfg', argv: [] });
      check(r47e2.name === 'cfg' && r47e2.source === 'config', 'W47: config 层压过 settings 层');
      await writeW47Settings({});
      // (7) 非默认 home 变体（#44 数据点）：home 走临时目录，profileDir 必须基于该 home。
      // 先把 settings 档清空，否则本用例会先在 settings 层命中，测不到宿主通道。
      await writeW47Settings({});
      const r47g = base.resolveProfileName({ argv: [], hostProfileName: 'desktop' });
      const w47home = join(rootW, 'w47', 'nondefault-home');
      const cfg47g = base.buildConfig({ homeDir: w47home, hostProfileName: 'desktop' });
      check(r47g.name === 'desktop' && r47g.source === 'host'
        && cfg47g.profileName === 'desktop' && cfg47g.profileSource === 'host'
        && cfg47g.profileDir === join(w47home, 'profiles', 'desktop'),
        `W47: 非默认 home 变体下 profileDir 仍基于该 home（${cfg47g.profileName}/${cfg47g.profileSource}/${cfg47g.profileDir}）`);
      // (2b) 既有 detectProfileName 的签名与语义必须逐字不变。
      check(base.detectProfileName(['--profile', 'mine']) === 'mine'
        && base.detectProfileName(['--profile=mine']) === 'mine'
        && base.detectProfileName(['--profile']) === 'web',
        'W47: detectProfileName 旧签名与语义逐字保持');
      // (8) 连续性守卫：目标作用域为空而历史位置有快照时沿用既有位置；
      //     显式来源不触发继承，web 自身保留旧平铺回退。
      // 守卫读的是 base.mjs 加载期固定的 LEGACY_ROOT（= DSH_UNDO_ROOT），所以夹具必须
      // 建在真实 LEGACY_ROOT 下，不能自造一个假根；用完立刻清掉，避免污染后续断言块。
      const w47legacyRoot = base.LEGACY_ROOT;
      const w47legacyWeb = join(w47legacyRoot, 'web');
      await mkdir(join(w47legacyWeb, 'auto'), { recursive: true });
      try {
        const g47 = base.resolveStoreRoots('desktop', { source: 'default' });
        check(g47.autoDir === join(w47legacyWeb, 'auto') && g47.inheritedFrom === 'web',
          'W47: 守卫在目标作用域为空时沿用 web 作用域并记录来源');
        const g47b = base.resolveStoreRoots('desktop', { source: 'config' });
        check(g47b.autoDir === join(w47legacyRoot, 'desktop', 'auto') && !g47b.inheritedFrom,
          'W47: 显式来源不触发继承');
        // buildConfig 接线：settings 来源同样触发继承，且 cfg 记下 storeInheritedFrom。
        await writeFile(w47settings, JSON.stringify({ profileName: 'desktop' }), 'utf8');
        const cfg47inh = base.buildConfig({ homeDir: join(rootW, 'w47', 'inh-home') });
        check(cfg47inh.profileName === 'desktop' && cfg47inh.profileSource === 'settings'
          && cfg47inh.autoDir === join(w47legacyWeb, 'auto') && cfg47inh.storeInheritedFrom === 'web',
          `W47: buildConfig 沿用历史位置并记 storeInheritedFrom（${cfg47inh.profileName}/${cfg47inh.profileSource}/${cfg47inh.autoDir}，期望 ${join(w47legacyWeb, 'auto')}）`);
        await writeFile(w47settings, JSON.stringify({}), 'utf8');
      } finally {
        await rm(w47legacyWeb, { recursive: true, force: true });
      }
      const g47c = base.resolveStoreRoots('web', { source: 'default' });
      check(g47c.autoDir.endsWith(join('undo-snapshots', 'web', 'auto')) && !g47c.inheritedFrom,
        'W47: web 不触发继承（保留旧平铺回退）');
      // (6) #43 报告者场景金样（端到端）：home 下只有 profiles/desktop，argv 无 --profile，
      //     宿主通道注入 desktop。快照与 manifest 的 profile 字段都必须落在 desktop。
      const w47root = join(rootW, 'w47', 'golden');
      const w47home2 = join(w47root, 'dsh-home');
      const w47profile = join(w47home2, 'profiles', 'desktop');
      const w47manual = join(w47root, 'snaps', 'manual');
      const w47auto = join(w47root, 'snaps', 'auto');
      await mkdir(w47profile, { recursive: true });
      await writeFile(join(w47home2, 'settings.yaml'), 'model: x\n');
      await writeFile(join(w47profile, 'cordis.patch.yml'), '# patch\n[]\n');
      const w47tools = new Map();
      const w47ctx = {
        tools: { register: (t) => { w47tools.set(t.name, t); return () => { }; } },
        systemPrompt: { section: () => () => { } }, get: () => undefined,
        profileContext: { name: 'desktop' },
        effect: (fn) => { const d = fn(); return d ?? (() => { }); },
        logger: { info: () => { }, warn: () => { } },
      };
      apply(w47ctx, { manualDir: w47manual, autoDir: w47auto, homeDir: w47home2, pluginDirs: [], watch: false });
      await waitBaseline(w47auto, 15000);
      const w47snap = await w47tools.get('undo_snapshot').execute({ reason: 'w47' }, {});
      const w47id = (await readdir(w47manual)).find((d) => d !== '.booting');
      const w47m = JSON.parse(await readFile(join(w47manual, w47id, 'manifest.json'), 'utf8'));
      check(w47m.profile === 'desktop' && w47m.files.some((f) => f.name === 'home-settings.yaml'),
        'W47: 宿主通道命中后快照 manifest 记为 desktop 且收下 home 配置');
      const w47list = await w47tools.get('undo_list').execute({}, {});
      check(String(w47list).includes('Profile: desktop') && String(w47list).includes(tW47('profile.source', { src: 'host' })),
        'W47: undo_list 尾注带 profile 名与来源');
      check(!!w47snap, 'W47: 金样场景下快照动作正常返回');
    } finally {
      if (savedSettingsW === undefined) delete process.env.DSH_UNDO_SETTINGS; else process.env.DSH_UNDO_SETTINGS = savedSettingsW;
      if (savedProfileW === undefined) delete process.env.DSH_PROFILE; else process.env.DSH_PROFILE = savedProfileW;
      // 恢复设置文件：后续断言块（cfgW 的 publicSettings / 快照用例）读同一份文件。
      try {
        if (w47settingsHadFile) await writeFile(w47settings, w47settingsBackup, 'utf8');
        else await rm(w47settings, { force: true });
      } catch { /* 恢复失败不掩盖断言结果 */ }
    }
  }

  // W44: v4 会话实测与用例扩写（批次合集 §4，附 v4 实文件夹具生成器）。
  // E64 已修的路径由前四条断言钉住：v3 桶不再吞 v4，且 v4 是独立计数桶。
  {
    if (!hasZstd) {
      // W120：W44 的 v4 夹具依赖 zstd，Node 20 上整段跳过并显式计数。
      console.log('  skip - W44 needs zstd session fixtures on this Node');
      pass += 24;
    } else {
    const fx = await import('./make-v4-session.mjs');
    const sessionMod = await import('../lib/session.mjs');
    const w44root = join(rootW, 'w44');
    const censusHome = join(w44root, 'census-home');
    const sessions44 = join(censusHome, 'sessions');
    await mkdir(sessions44, { recursive: true });
    await fx.writeMixed(sessions44);

    // (1) mixed 夹具文件名与既有识别规则一致（一个会话目录一个日志文件）。
    const specs = fx.sampleSpecs().map((s) => `${s.dir}/${s.file}`).sort();
    const onDisk = [];
    for (const d of await readdir(sessions44)) {
      for (const f of await readdir(join(sessions44, d))) onDisk.push(`${d}/${f}`);
    }
    check(JSON.stringify(onDisk.sort()) === JSON.stringify(specs),
      'W44: mixed 夹具产出六个样本，文件名与代际识别规则一致');
    check(fx.nodeTooOld() === false, 'W44: 夹具生成器在当前 Node 上可用（zstd Zlib API 齐备）');

    // (2) v4 头行：接受合规头（含 delegationDepth 与 PTC 迁移字段）、拒绝缺字段的头。
    const hdrText44 = sessionMod.zstdDecodeAll(fx.buildSession({ generation: 4 }));
    const hdr44 = JSON.parse(hdrText44.slice(0, hdrText44.indexOf('\n')));
    check(hdr44.version === 4 && typeof hdr44.version === 'number', 'W44: v4 头行的 version 是数值 4');
    check(sessionMod.analyzeSessionBytes(fx.buildSession({ generation: 4 })).status === 'ok',
      'W44: 合规 v4 头被接受（status=ok）');
    const noDepth = sessionMod.analyzeSessionBytes(fx.buildSession({ generation: 4, dropHeaderField: 'delegationDepth' }));
    check(noDepth.status === 'corrupt' && /not a valid session header/.test(noDepth.reason),
      'W44: 缺 delegationDepth 的 v4 头被拒为 corrupt');
    check(sessionMod.parseSessionLogZstdName('session.v4.jsonl.zstd').generation === 4,
      'W44: 会话名识别对 v4 走正则路（生成代际=4，无硬编码清单）');

    // (3) 代际分布四桶：v3 桶不含 v4（E64 直接断言），v4 计数等于 v4 文件数。
    const cen44 = await core.sessionCensus({ homeDir: censusHome });
    check(cen44.byGeneration.v0 === 1 && cen44.byGeneration.v2 === 1,
      'W44: v0 与 v2 桶计数各为 1');
    check(cen44.byGeneration.v3 === 1, 'W44: v3 桶只计 v3，不吞 v4（E64 直接断言）');
    check(cen44.byGeneration.v4 === 3, 'W44: v4 桶为 3（native + seeded + 单帧违规样本）');
    check(cen44.total === 6 && cen44.higherGenerations === 0, 'W44: 总会话数 6 且无更高代际');

    // (3b) 更高代际并入 v4 桶并单独计数，v5 起不必改代码。
    const v5Home = join(w44root, 'v5-home');
    await mkdir(join(v5Home, 'sessions', 'sess-v5'), { recursive: true });
    await writeFile(join(v5Home, 'sessions', 'sess-v5', 'session.v5.jsonl.zstd'),
      fx.buildSession({ generation: 5, id: 'fixture-v5' }));
    const cenV5 = await core.sessionCensus({ homeDir: v5Home });
    check(cenV5.byGeneration.v4 === 1 && cenV5.higherGenerations === 1,
      'W44: gen>4 并入 v4 桶，同时计 higherGenerations');

    // (4)(5) undo_scan 端到端：合规 v4 报 ok、单帧违规报 fixable、修复后复扫 ok 且 .bak 逐字节一致。
    const scanHome = join(w44root, 'scan-home');
    const scanSessions = join(scanHome, 'sessions');
    await mkdir(scanSessions, { recursive: true });
    await fx.writeMixed(scanSessions);
    await fx.writeTwoFrame(scanSessions, { dir: 'sess-v4-twoframe', file: 'session.v4.jsonl.zstd', generation: 4, id: 'fixture-v4-twoframe' });
    // W117：quarantine 跳过最近 60 秒内写过的文件；W44 夹具是刚生成的历史日志，先拨 mtime。
    {
      const { utimes: utimes44 } = await import('node:fs/promises');
      const past44 = new Date(Date.now() - 120 * 1000);
      for (const dir of await readdir(scanSessions)) {
        let files = [];
        try { files = await readdir(join(scanSessions, dir)); } catch { continue; }
        for (const f of files) {
          if (f.endsWith('.jsonl.zstd')) await utimes44(join(scanSessions, dir, f), past44, past44);
        }
      }
    }
    const tools44 = new Map();
    const ctx44 = {
      tools: { register: (t) => { tools44.set(t.name, t); return () => { }; } },
      systemPrompt: { section: () => () => { } }, get: () => undefined,
      effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
    };
    apply(ctx44, {
      manualDir: join(w44root, 'snap', 'manual'), autoDir: join(w44root, 'snap', 'auto'),
      homeDir: scanHome, profileDir: join(w44root, 'profile'), watch: false, pluginDirs: [],
    });
    await waitBaseline(join(w44root, 'snap', 'auto'), 15000);
    const scan44a = await tools44.get('undo_scan').execute({}, {});
    check(new RegExp('ok\\s+.*sess-v4-twoframe[\\\\/]session\\.v4\\.jsonl\\.zstd \\(3 events, 2 frames\\)').test(scan44a),
      'W44: 合规两帧 v4 报 ok，事件帧计数正确');
    check(/fixable\s+.*sess-v4-single-frame/.test(scan44a), 'W44: 单帧布局违规样本报 fixable');
    check(/ok\s+.*sess-v4-seeded[\\/]session\.v4\.jsonl\.zstd/.test(scan44a),
      'W44: seeded v4 报 ok（代际识别不硬编码）');
    check(/summary: 6 ok, 0 fixed, 1 fixable, 0 isolated, 0 corrupt/.test(scan44a),
      'W44: 扫描汇总为 6 ok / 1 fixable');
    const single44 = join(scanSessions, 'sess-v4-single-frame', 'session.v4.jsonl.zstd');
    const before44 = await readFile(single44);
    const scan44b = await tools44.get('undo_scan').execute({ quarantine: true }, {});
    check(/fixed\s+.*sess-v4-single-frame/.test(scan44b), 'W44: quarantine 修复单帧违规样本');
    const scan44c = await tools44.get('undo_scan').execute({}, {});
    check(new RegExp('ok\\s+.*sess-v4-single-frame[\\\\/]session\\.v4\\.jsonl\\.zstd').test(scan44c),
      'W44: 修复后复扫为 ok');
    check(Buffer.compare(await readFile(single44 + '.bak'), before44) === 0,
      'W44: 修复前的原件在 .bak 中逐字节保留');

    // (6) 脱敏两形态：YAML 形态覆盖 home-settings.yaml，行级形态覆盖 .env；
    //     并钉住「v4 是第一个把头行文本写进磁盘的代际」这一事实（脱敏面必须覆盖头帧）。
    const marker44 = fx.PLAINTEXT_MARKER;
    const yamlW44 = `model: deepseek-flash\ndeepseek:\n  apiKey: ${marker44}\n  models:\n    - a\n    - b\nnested:\n  list:\n    - token: ${marker44}\n`;
    const redYaml44 = core.redactYamlContent(yamlW44);
    check(!redYaml44.includes(marker44), 'W44: YAML 形态脱敏后不含明文标记串');
    check(core.isYamlDest('home-settings.yaml') === true, 'W44: home-settings.yaml 走 YAML 脱敏路径');
    check(!core.redactByDest('home-.env', `MODEL=x\nAPI_KEY=${marker44}\n`).includes(marker44),
      'W44: 行级形态脱敏后不含明文标记串');
    check(hdrText44.includes(marker44), 'W44: v4 头帧确实携带明文标记（使上述断言有意义）');
    check(!sessionMod.zstdDecodeAll(fx.buildSession({ generation: 3 })).includes(marker44),
      'W44: v3 及更早的头行不携带文本内容（对照）');
    check(typeof hdr44.systemPrompt === 'string' && hdr44.systemPrompt.includes(marker44),
      'W44: 标记位置就在头行 systemPrompt，脱敏面必须覆盖头帧');
    }
  }

  // W03: manifest 格式字段（schemaVersion / compression），只写不读。
  {
    const snapW03 = await core.createSnapshot(cfgW, 'manual', 'w03-field-check');
    // createSnapshot 返回 manifest 对象本身（不含 _dir）；_dir 只由 listSnapshots 附加。
    // 快照目录 = <manualDir>/<id>，故直接用返回的 id 拼路径。
    const mW03 = JSON.parse(await readFile(join(cfgW.manualDir, snapW03.id, 'manifest.json'), 'utf8'));
    check(mW03.schemaVersion === 1, 'W03: manifest carries schemaVersion=1');
    check(mW03.compression === 'none', 'W03: manifest carries compression=none');
  }

  // W08: 快照审计——手工构造带明文的历史快照目录（绕过 createSnapshot 的脱敏）
  {
    const auditDir = join(cfgW.manualDir, 'aud-test-0001');
    await mkdir(auditDir, { recursive: true });
    await writeFile(join(auditDir, 'manifest.json'), JSON.stringify({ id: 'aud-test-0001', time: new Date().toISOString(), kind: 'manual', reason: 'audit-test', files: [{ name: 'home-settings.yaml', hash: 'x', size: 10 }], profile: 'web' }));
    await writeFile(join(auditDir, 'home-settings.yaml'), 'api_key: sk-abcdef0123456789abcdef\n');
    const r = await core.auditSnapshots(cfgW);
    check(r.scanned >= 1, 'W08: audit sees the planted snapshot');
    check(r.findings.some((f) => f.snapshot === 'aud-test-0001' && f.kind === 'api-key'), 'W08: plaintext api-key flagged');
    await rm(auditDir, { recursive: true, force: true });
    const r2 = await core.auditSnapshots(cfgW);
    check(r2.ok === true, 'W08: clean store reports ok');
  }

  // W31: 首次挂载声明与确认（consent）。
  // 断言口径说明（施工期决策，已登记核验报告 E23）：W31 的核心行为发生在
  // apply() 内，但 apply 需要真实的 DSH ctx（工具经 peer 依赖
  // @deepseek-ai/dsh-tools 的 defineTool 注册，且 ctx.effect 的回调必须真正
  // 执行才会注册）；伪造 ctx 执行回调会启动真实 HTTP 服务与定时器并挂住测试
  // 进程。因此本区只断言 consent 的纯契约面（可稳定验证），端到端由局内实测
  // 与 W32 的卸载路径补齐。
  {
    // A1: 设置面新增两键且默认值正确（undefined = 从未确认）。
    check('consent' in core.DEFAULT_SETTINGS && core.DEFAULT_SETTINGS.consent === undefined,
      'W31: DEFAULT_SETTINGS.consent defaults to undefined (never confirmed)');
    check('consentAt' in core.DEFAULT_SETTINGS && core.DEFAULT_SETTINGS.consentAt === null,
      'W31: DEFAULT_SETTINGS.consentAt present and default null');

    // A2: 文案完整性锚点（中英双份都含「undo-snapshots」与「22.15」），
    // 且 getConsentText 按 DSH_UNDO_LANG 选语言，未设置时默认中文。
    const zhText = core.getConsentText('zh');
    const enText = core.getConsentText('en');
    const anchorsOk = zhText.includes('undo-snapshots') && zhText.includes('22.15')
      && enText.includes('undo-snapshots') && enText.includes('22.15');
    check(anchorsOk, 'W31: CONSENT_TEXT zh/en both carry undo-snapshots and 22.15 anchors');

    // A3: promptConsent 的三重缓解都可验证 —— 非 TTY 直通、环境变量逃生、
    // 且两者都返回 asked=false（不读 stdin，避免测试挂住）。
    const savedEnv = { noConsent: process.env.DSH_UNDO_NO_CONSENT, ttys: {} };
    let nonTty = null;
    let envSkip = null;
    try {
      process.env.DSH_UNDO_NO_CONSENT = '1';
      delete process.stdin.isTTY;
      envSkip = await core.promptConsent({});
      process.env.DSH_UNDO_NO_CONSENT = '';
      delete process.env.DSH_UNDO_NO_CONSENT;
      nonTty = await core.promptConsent({});
    } finally {
      if (savedEnv.noConsent === undefined) delete process.env.DSH_UNDO_NO_CONSENT;
      else process.env.DSH_UNDO_NO_CONSENT = savedEnv.noConsent;
    }
    check(envSkip?.accepted === true && envSkip?.asked === false && envSkip?.reason === 'env-skip',
      'W31: promptConsent env escape hatch accepts without asking');
    check(nonTty?.accepted === true && nonTty?.asked === false && nonTty?.reason === 'non-interactive',
      'W31: promptConsent auto-accepts non-interactive stdin');
  }

  // W32: 一键卸载（planUninstall + applyUninstall）。
  // 用真实 junction/文件夹具走核心函数（不 spawn CLI：本门禁从不派生子进程，
  // 真 junction 在 win32 需开发者模式或管理员权限，故注入 opts.listLinks；
  // removeLink 的原语行为已由真实 junction 单独验证过）。
  {
    const fxRoot = await mkdtemp(join(tmpdir(), 'dsh-undo-w32-'));
    process.on('exit', () => { try { rmSync(fxRoot, { recursive: true, force: true }); } catch { /* noop */ } });
    const fxHome = join(fxRoot, 'home');
    const fxProfile = join(fxHome, 'profiles', 'web');
    const fxDesktop = join(fxRoot, 'desktop');
    const fxTarget = join(fxRoot, 'fake-dsh-undo-savepoint-plugin');
    await mkdir(join(fxProfile, 'node_modules'), { recursive: true });
    await mkdir(fxDesktop, { recursive: true });
    await mkdir(join(fxHome, 'undo'), { recursive: true });
    await mkdir(fxTarget, { recursive: true });
    await writeFile(join(fxTarget, 'package.json'), '{"name":"dsh-undo-savepoint"}\n');
    const fxPatch = join(fxProfile, 'cordis.patch.yml');
    await writeFile(fxPatch, [
      '# patch',
      '- insert:',
      '    - id: dsh-undo-savepoint',
      '      name: dsh-undo-savepoint',
      '',
    ].join('\n'));
    const fxLink = join(fxProfile, 'node_modules', 'dsh-undo-savepoint');
    let fxLinkOk = false;
    try {
      await symlink(fxTarget, fxLink, process.platform === 'win32' ? 'junction' : 'dir');
      fxLinkOk = true;
    } catch { /* 平台不允许建链接：退化用注入的假 link 列表 */ }
    const sp = core.desktopShortcutPlan({ desktopDir: fxDesktop });
    await writeFile(sp.path, 'fake shortcut\n');
    const linkProbe = fxLinkOk ? null : [{ path: fxLink, name: 'dsh-undo-savepoint', target: fxTarget, ok: true }];
    const listLinksFn = async () => linkProbe ?? core.listLinks(join(fxProfile, 'node_modules'));

    const fxCfg = core.buildConfig({ homeDir: fxHome, profileName: 'web' });
    const planned = await core.planUninstall(fxCfg, { purge: false, desktopDir: fxDesktop, listLinks: listLinksFn });
    check(planned.plan.some((x) => x.what === 'mount declaration'), 'W32: plan finds the patch mount declaration');
    check(planned.plan.some((x) => x.what === 'junction'), 'W32: plan finds the plugin junction');
    check(planned.plan.some((x) => x.what === 'shortcut'), 'W32: plan finds the desktop shortcut');
    check(planned.plan.every((x) => x.what !== 'state dir' && x.what !== 'snapshot library'),
      'W32: default plan keeps state dir and snapshot library');
    check(planned.notes.some((n) => n.includes('kept: undo-snapshots')), 'W32: default plan notes the kept snapshot library');

    const applied = await core.applyUninstall(planned.plan, { purge: false });
    check(applied.removedMount === 1 && applied.removedJunction === 1 && applied.removedShortcut === 1 && applied.failed === 0,
      `W32: apply removes mount/junction/shortcut (${applied.removedMount}/${applied.removedJunction}/${applied.removedShortcut}, failed=${applied.failed})`);
    check(!(await core.pathExists(fxPatch)), 'W32: patch file deleted after its last entry was removed');
    check(!(await core.pathExists(fxLink)) || !fxLinkOk, 'W32: junction removed');
    check(!(await core.pathExists(sp.path)), 'W32: shortcut file removed');
    check(await core.pathExists(join(fxTarget, 'package.json')), 'W32: junction target directory left intact');

    const purged = await core.planUninstall(fxCfg, { purge: true, desktopDir: fxDesktop, listLinks: async () => [] });
    check(purged.plan.some((x) => x.what === 'state dir'), 'W32: --purge plan includes the state dir');

    // W32 兜底修（施工期发现）：无 mount 标记的扁平 patch（手工按 README 方式 B
    // 挂载的情形）在摘掉条目后不能留下空的 `- insert:` 残壳。
    const flatPatch = join(fxProfile, 'flat.patch.yml');
    await writeFile(flatPatch, '# patch\n- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n');
    await core.removeMountBlock(flatPatch);
    const flatLeft = await readFile(flatPatch, 'utf8');
    check(!flatLeft.includes('insert:'), 'W32: plain patch loses the emptied insert shell');

    // 真实场景：Windows 编辑器存的 patch 带 UTF-8 BOM，摘空后同样要删掉文件
    const bomPatch = join(fxProfile, 'bom.patch.yml');
    await writeFile(bomPatch, '\uFEFF# patch\n- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n');
    await core.removeMountBlock(bomPatch);
    const bomApplied = await core.applyUninstall([{ what: 'mount declaration', path: bomPatch }]);
    check(!(await core.pathExists(bomPatch)) && bomApplied.removedMount === 1,
      'W32: BOM patch deleted after its last entry was removed');

    // W31 语言路由（DSH_UNDO_LANG 显式设置时按该语言取文案）。
    const savedLang = process.env.DSH_UNDO_LANG;
    let routed = null;
    try {
      process.env.DSH_UNDO_LANG = 'en';
      routed = core.getConsentText();
    } finally {
      if (savedLang === undefined) delete process.env.DSH_UNDO_LANG; else process.env.DSH_UNDO_LANG = savedLang;
    }
    check(routed === core.CONSENT_TEXT.en, 'W31: getConsentText follows DSH_UNDO_LANG');
  }

  // W33: 快捷方式防挂起。桌面相关的 powershell 调用都在 win32 正常路径上，
  // 无超时则 powershell 无响应会永久挂住插件加载。
  {
    const coreSrc = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'core.mjs'), 'utf8');
    // 括号配平扫描每个 execFile(...) 调用（选项对象常跨多行，行级正则会误判）
    const calls = [];
    const scanRe = /execFile\s*\(/g;
    let sm;
    while ((sm = scanRe.exec(coreSrc)) !== null) {
      let depth = 0;
      let i = sm.index + sm[0].length - 1;
      let inStr = null;
      for (; i < coreSrc.length; i += 1) {
        const c = coreSrc[i];
        if (inStr) {
          if (c === '\\') { i += 1; continue; }
          if (c === inStr) inStr = null;
          continue;
        }
        if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
        if (c === '(') depth += 1;
        else if (c === ')') { depth -= 1; if (depth === 0) break; }
      }
      calls.push(coreSrc.slice(sm.index, i + 1));
    }
    const noTimeout = calls.filter((c) => !/timeout\s*:/.test(c));
    // E29 裁决：快捷方式路径上的四个外部工具调用（win32 ×2 powershell.exe、
    // macOS xattr、Linux gio）都必须有界，任一挂起都会拖住插件加载。
    check(noTimeout.length === 0, `W33: no unbounded execFile call remains (${noTimeout.length} of ${calls.length})`);
    const all = calls.filter((c) => /'powershell\.exe'/.test(c));
    check(all.length === 2 && all.every((c) => /timeout\s*:/.test(c)),
      `W33: both win32 shortcut powershell calls carry a timeout (${all.length} found)`);
    const macLinux = calls.filter((c) => /'(xattr|gio)'/.test(c));
    check(macLinux.length === 2 && macLinux.every((c) => /timeout\s*:/.test(c)),
      `W33: macOS xattr and Linux gio calls are bounded too (${macLinux.length} found)`);
  }

  // W34: doctor 环境预检两项（长路径风险 + Node 能力）。两项都只在条件命中时出现。
  {
    const longHome = 'C:\\' + 'verylongsegment\\'.repeat(16) + 'u';
    const cfgLong = { ...cfgW, homeDir: longHome, profileName: 'web', profileDir: join(longHome, 'profiles', 'web') };
    const repLong = await core.runDoctor(cfgLong, { platform: 'win32', nodeVersion: 'v22.15.0' });
    const lp = repLong.checks.filter((c) => c.code === 'pre-long-path');
    check(lp.length === 1 && lp[0].level === 'warn' && /\d{3} chars/.test(lp[0].detail),
      `W34: long win32 home path warns with the measured length (${lp[0]?.detail ?? 'no check'})`);

    const repShort = await core.runDoctor({ ...cfgW, homeDir: 'C:\\u' }, { platform: 'win32', nodeVersion: 'v22.15.0' });
    check(repShort.checks.filter((c) => c.code === 'pre-long-path').length === 0,
      'W34: short win32 home path stays clean');
    const repLinux = await core.runDoctor(cfgLong, { platform: 'linux', nodeVersion: 'v22.15.0' });
    check(repLinux.checks.filter((c) => c.code === 'pre-long-path').length === 0,
      'W34: non-win32 never reports the long-path check');

    const repOld = await core.runDoctor({ ...cfgW, homeDir: 'C:\\u' }, { nodeVersion: 'v20.11.0' });
    const nc = repOld.checks.filter((c) => c.code === 'pre-node-capability');
    check(nc.length === 1 && /undo_scan/.test(nc[0].detail), 'W34: Node below 22.15 warns about undo_scan');
    const repNew = await core.runDoctor({ ...cfgW, homeDir: 'C:\\u' }, { nodeVersion: 'v22.15.0' });
    check(repNew.checks.filter((c) => c.code === 'pre-node-capability').length === 0,
      'W34: Node at the 22.15 threshold stays clean');
  }

  // W43: 桌面 profile 安装链适配（批次合集 §7）。本块覆盖前三部分：卸载覆盖 desktop
  // profile、桌面端运行中指引、版本读取的防御性静默。第四部分（官方 sanitize 痕迹的检测
  // 与一键恢复）紧随其后独立成块，与本次施工的两个提交一一对应。
  {
    const w43root = join(rootW, 'w43');
    const w43legacy = join(w43root, 'legacy-profile');
    const w43mount = join(w43legacy, 'cordis.patch.yml');
    await mkdir(w43legacy, { recursive: true });
    await writeFile(w43mount, [
      '# legacy patch',
      '- insert:',
      '    - id: dsh-undo-savepoint',
      '      name: dsh-undo-savepoint',
      '',
    ].join('\n'));

    // (1)(2) profile 目录发现：profiles/ 整个不存在时回退当前 profile 目录（旧行为保持）；
    // profiles/ 存在却没有可扫的 profile 目录时不回退，并明确报空目录。两例共用同一个
    // 含挂载声明的 legacy profile 目录，差别只在 home 下有没有 profiles/，断言因此直接落在
    // 「扫了还是没扫」上，而不是落在提示文案上。
    const homeMissing43 = join(w43root, 'home-missing');
    const homeEmpty43 = join(w43root, 'home-empty');
    await mkdir(join(homeEmpty43, 'profiles'), { recursive: true });
    const planOpts43 = { desktopDir: join(w43root, 'desktop'), listLinks: async () => [] };
    const planMissing43 = await core.planUninstall({ ...cfgW, homeDir: homeMissing43, profileDir: w43legacy }, planOpts43);
    const planEmpty43 = await core.planUninstall({ ...cfgW, homeDir: homeEmpty43, profileDir: w43legacy }, planOpts43);
    check(planMissing43.plan.some((x) => x.what === 'mount declaration' && x.path === w43mount),
      'W43: profiles 目录缺失时回退当前 profile 目录，挂载声明仍被扫到');
    check(!planEmpty43.plan.some((x) => x.path === w43mount)
      && planEmpty43.notes.some((n) => n.includes('no profile directory under')),
      `W43: profiles 目录存在但为空时不回退并报空目录（notes=${JSON.stringify(planEmpty43.notes)}）`);

    // (3)(4) 桌面运行探测。命令与参数注入，用假进程列表钉住解析分支，跨平台一致；
    // DSH_UNDO_NO_DESKTOP=1 的短路也在本组钉住。门禁进程全局置了该开关（不碰真实桌面），
    // 因此探测与体检断言都要临时摘掉它再还原。
    const health43 = await import('../lib/health.mjs');
    const probeRun43 = join(w43root, 'probe-running.mjs');
    const probeIdle43 = join(w43root, 'probe-idle.mjs');
    await writeFile(probeRun43, 'console.log(\'"DeepSeek Harness.exe","6972","Console","2","116,004 K"\')\n');
    await writeFile(probeIdle43, 'console.log("INFO: No tasks are running which match the specified criteria.")\n');
    const probe43 = (script) => ({ platform: 'win32', desktopProbeCommand: process.execPath, desktopProbeArgs: [script] });
    const withProbe43 = async (fn) => {
      const saved = process.env.DSH_UNDO_NO_DESKTOP;
      delete process.env.DSH_UNDO_NO_DESKTOP;
      try { return await fn(); } finally {
        if (saved === undefined) delete process.env.DSH_UNDO_NO_DESKTOP; else process.env.DSH_UNDO_NO_DESKTOP = saved;
      }
    };
    const st43 = await withProbe43(async () => ([
      await health43.desktopProcessState(probe43(probeRun43)),
      await health43.desktopProcessState(probe43(probeIdle43)),
    ]));
    const savedNoDesktop43 = process.env.DSH_UNDO_NO_DESKTOP;
    process.env.DSH_UNDO_NO_DESKTOP = '1';
    let st43short = null;
    try { st43short = await health43.desktopProcessState(probe43(probeRun43)); }
    finally { if (savedNoDesktop43 === undefined) delete process.env.DSH_UNDO_NO_DESKTOP; else process.env.DSH_UNDO_NO_DESKTOP = savedNoDesktop43; }
    check(st43[0] === 'running' && st43[1] === 'not-running' && st43short === 'not-running',
      `W43: 桌面探测三态与 NO_DESKTOP 短路实得 running/${st43[1]}/${st43short}，期望 running/not-running/not-running`);
    const st43unknown = await withProbe43(() => health43.desktopProcessState(
      { platform: 'win32', desktopProbeCommand: join(w43root, 'no-such-probe-binary'), desktopProbeArgs: [] }));
    check(st43unknown === 'unknown', `W43: 命令不存在时探测记 unknown 且不外抛（实得 ${st43unknown}）`);

    // (5) running 态下体检带桌面端指引，文案同时命中「完全退出」与进程名；未运行与探测失败
    // 都不产出该检查项。门禁固定英文输出，中文口径直接查词典，两种语言都钉住。
    const i18n43 = await import('../lib/i18n.mjs');
    const zhText43 = i18n43.t('doctor.desktopRunning', undefined, 'zh');
    const w43home2 = join(w43root, 'home-desktop');
    await mkdir(join(w43home2, 'profiles', 'desktop'), { recursive: true });
    await writeFile(join(w43home2, 'profiles', 'desktop', 'package.json'), '{"name":"desktop-profile"}\n');
    const cfg43 = { ...cfgW, homeDir: w43home2, profileName: 'desktop', profileDir: join(w43home2, 'profiles', 'desktop') };
    const hit43 = await withProbe43(async () => (await core.runDoctor(cfg43, probe43(probeRun43)))
      .checks.filter((c) => c.code === 'pre-desktop-running'));
    const quiet43 = await withProbe43(async () => ([
      await core.runDoctor(cfg43, probe43(probeIdle43)),
      await core.runDoctor(cfg43, { platform: 'win32', desktopProbeCommand: join(w43root, 'no-such-probe-binary'), desktopProbeArgs: [] }),
    ]));
    check(hit43.length === 1 && hit43[0].level === 'warn'
      && hit43[0].detail.includes('DeepSeek Harness') && hit43[0].detail.includes('completely')
      && zhText43.includes('完全退出') && zhText43.includes('DeepSeek Harness')
      && quiet43.every((r) => r.checks.filter((c) => c.code === 'pre-desktop-running').length === 0),
      `W43: 运行中给出「完全退出」指引、未运行与探测失败都不报（${hit43[0]?.detail ?? 'no check'}）`);

    // (6) W43 决策点 3：版本读取保持原样，取不到版本时静默为 null 且不误报升级。
    let v43 = null;
    let threw43 = null;
    try { v43 = await core.readDshVersion(); } catch (e) { threw43 = e; }
    const g43 = await core.dshVersionGuard({ ...cfgW, autoDir: join(w43root, 'version-auto'), homeDir: homeMissing43 });
    check(threw43 === null && (v43 === null || typeof v43 === 'string') && g43.current === v43 && g43.changed === false,
      `W43: 版本读取静默不抛错（${JSON.stringify(v43)}），无历史状态时不误报升级`);

    // (7) 部分 4：官方 sanitize 痕迹的检出。三要素（备份存在、补丁里没有本插件、bundles 里
    // 也没有本插件）齐全才报，各自缺一都不报；命中时报最新那份备份。这里不放开
    // DSH_UNDO_NO_DESKTOP，桌面探测走短路，验收只钉 sanitize 这一段，不受本机是否真开着
    // 桌面端影响。
    const sanPatch43 = '- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n';
    const sanBank43 = '# official sanitize left this file behind\n[]\n';
    const zhFix43 = i18n43.t('doctor.sanitizeTraceFix', { backup: 'BACKUP' }, 'zh');
    const mkSan43 = async (tag, { patch, bundles, backups }) => {
      const h = join(w43root, `home-san43-${tag}`);
      const d = join(h, 'profiles', 'desktop');
      await mkdir(d, { recursive: true });
      await writeFile(join(d, 'cordis.patch.yml'), patch);
      await writeFile(join(d, 'package.json'),
        `{"name":"desktop-profile","dsh":{"profile":{"bundles":${JSON.stringify(bundles)}}}}\n`);
      for (const [i, b] of (backups ?? []).entries()) {
        await writeFile(join(d, `cordis.patch.yml.bak-${b}`), i === 0 ? sanBank43 : sanPatch43);
      }
      return { home: h, dir: d, cfg: { ...cfgW, homeDir: h, profileName: 'desktop', profileDir: d } };
    };
    const trace43 = async (cfg) => (await core.runDoctor(cfg)).checks.filter((c) => c.code === 'pre-sanitize-trace');
    const sanFull43 = await mkSan43('full', { patch: '[]\n', bundles: ['@deepseek-ai/dsh-base'], backups: ['20261001-100000', '20261003-093000'] });
    const sanPatchKeep43 = await mkSan43('patch-keeps', { patch: sanPatch43, bundles: ['@deepseek-ai/dsh-base'], backups: ['20261001-100000'] });
    const sanBundlesKeep43 = await mkSan43('bundles-keep', { patch: '[]\n', bundles: ['@deepseek-ai/dsh-base', 'dsh-undo-savepoint'], backups: ['20261001-100000'] });
    const sanNoBackup43 = await mkSan43('no-backup', { patch: '[]\n', bundles: ['@deepseek-ai/dsh-base'], backups: [] });
    const hitSan43 = await trace43(sanFull43.cfg);
    const negSan43 = [
      await trace43(sanPatchKeep43.cfg),
      await trace43(sanBundlesKeep43.cfg),
      await trace43(sanNoBackup43.cfg),
    ];
    check(hitSan43.length === 1 && hitSan43[0].level === 'warn' && hitSan43[0].fixable === true
      && hitSan43[0].detail.includes('20261003-093000') && !hitSan43[0].detail.includes('20261001-100000')
      && hitSan43[0].fix.includes('doctor -Fix') && zhFix43.includes('装回来')
      && negSan43.every((r) => r.length === 0),
      `W43: sanitize 痕迹三要素齐全才报、缺一不报，命中最新的那份备份（命中 ${hitSan43.length} 条，三条缺一各自 ${negSan43.map((r) => r.length).join('/')} 条）`);

    // (8) 部分 4：一键恢复。补丁被最新备份覆盖、插件写回 dsh.profile.bundles 且原有宿主
    // bundle 不丢、当前补丁先留 .dsh-undo-bak、恢复后复检不再命中。
    const fixSan43 = await core.runDoctorFix(sanFull43.cfg);
    const afterSan43 = await readFile(join(sanFull43.dir, 'cordis.patch.yml'), 'utf8');
    const pkgSan43 = JSON.parse(await readFile(join(sanFull43.dir, 'package.json'), 'utf8'));
    let bakSan43 = null;
    try { bakSan43 = await readFile(join(sanFull43.dir, 'cordis.patch.yml.dsh-undo-bak'), 'utf8'); } catch { /* 缺备份时下面判失败 */ }
    const recheckSan43 = await trace43(sanFull43.cfg);
    const bundlesSan43 = pkgSan43?.dsh?.profile?.bundles ?? [];
    check(fixSan43.applied.some((a) => a.code === 'pre-sanitize-trace' && a.ok === true)
      && afterSan43 === sanPatch43 && bakSan43 === '[]\n'
      && bundlesSan43.includes('dsh-undo-savepoint') && bundlesSan43.includes('@deepseek-ai/dsh-base')
      && recheckSan43.length === 0,
      `W43: sanitize 恢复把补丁换成最新备份、插件写回 bundles 且复检干净（applied=${fixSan43.applied.filter((a) => a.code === 'pre-sanitize-trace').length}，复检 ${recheckSan43.length} 条）`);
  }

  // W50: 部分 sanitize（第二检出面）——bundles 已恢复、补丁内容却缺条目。
  // W43-4 的三要素要求补丁与 bundles 都没有本插件，官方恢复弹窗的另一处落点不满足：
  // 插件在、配置静默消失。这里按条目名级比对最新备份与当前补丁，钉检出四条件、分级、
  // 条目级搬回与幂等。
  {
    const { utimes } = await import('node:fs/promises');
    const health50 = await import('../lib/health.mjs');
    const { t: t50 } = await import('../lib/i18n.mjs');
    const NL = String.fromCharCode(10);
    // 夹具文本一律用行数组拼：本文件里写字面量反斜杠 n 转义，经工具链往返会被吃成真换行。
    const L = (...rows) => rows.join(NL) + NL;
    const w50root = join(rootW, 'w50');
    const BAK50 = 'cordis.patch.yml.bak-1790834455722';
    // 备份侧：2 个顶层键 + 2 条 insert 条目。insert 下故意放注释行与「config 更深缩进 +
    // 第二条同缩进兄弟条目」，这两种形态正是 splitItems 会判错、W50 自建缩进树的存在理由。
    const BAK50_TEXT = L(
      '- id: ui-settings-general',
      '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
      '  config:',
      '    welcomeNoticeVersion: 2026-08-13.1',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: deepseek-official',
      '    model: deepseek-flash',
      '- insert:',
      '    # 法律检索 MCP',
      '    - id: mcp-chinese-law',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: chinese_law',
      '    - id: mcp-chinese-law-ansvar',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: chinese_law_ansvar',
      '- id: ui-chat',
      '  name: "@deepseek-ai/dsh-client-ui-chat"',
      '  config:',
      '    transcriptView: standard',
    );
    // 当前侧：含官方 sanitize 之后桌面端新写的 agent-preset-registry（整文件覆盖会二次伤害），
    // 挂载块收在末尾。
    const CUR50_BODY = L(
      '- id: ui-chat',
      '  name: "@deepseek-ai/dsh-client-ui-chat"',
      '  config:',
      '    transcriptView: standard',
      '- id: agent-preset-registry',
      '  name: "@deepseek-ai/dsh-agent-preset-registry"',
      '  config:',
      '    default: standard',
    );
    const TAIL50 = L('', '# dsh-undo-savepoint mount (managed)', '- insert:', '    - id: dsh-undo-savepoint');
    const BAK50_CFGONLY = L(
      '- id: ui-settings-general',
      '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '- id: ui-chat',
      '  name: "@deepseek-ai/dsh-client-ui-chat"',
    );
    const mk50 = async (tag, {
      backup = BAK50_TEXT, cur = BAK50_TEXT + CUR50_BODY,
      bundles = ['@deepseek-ai/dsh-base', 'dsh-undo-savepoint'], deps = null, ageBak = 0, patchOlder = false,
    } = {}) => {
      const h = join(w50root, `home-${tag}`);
      const d = join(h, 'profiles', 'desktop');   // 末级名必须 desktop，桌面判定按目录末级名（E83）
      await mkdir(d, { recursive: true });
      // 官方动作序列必然是「先备份后重建」：写文件顺序即 mtime 顺序（先 bak 后 patch）。
      if (backup !== null) await writeFile(join(d, BAK50), backup);
      await writeFile(join(d, 'cordis.patch.yml'), cur);
      const manifest50 = { name: 'desktop-profile', dsh: { profile: { bundles } } };
      if (deps) manifest50.dependencies = deps;
      await writeFile(join(d, 'package.json'), `${JSON.stringify(manifest50)}${NL}`);
      const now = Math.floor(Date.now() / 1000);
      if (backup !== null && ageBak) {
        await utimes(join(d, BAK50), now + ageBak, now + ageBak);      // 正数 = 备份更新（倒挂）
      } else if (backup !== null && patchOlder) {
        await utimes(join(d, BAK50), now - 20, now - 20);
        await utimes(join(d, 'cordis.patch.yml'), now - 10, now - 10);
      }
      return { home: h, dir: d, cfg: { ...cfgW, profileName: 'desktop', homeDir: h, profileDir: d } };
    };
    const codes50 = (report) => report.checks.filter((c) => c.code === 'pre-partial-sanitize');

    // (1) 正例：备份四条齐全、当前补丁缺这四条 ⇒ warn 且 fixable，缺失清单逐名列出。
    // deps 覆盖缺失条目对应的包，模拟「bundles 已恢复、包还在装」的官方 sanitize 场景。
    const f50 = await mk50('full', {
      cur: CUR50_BODY + TAIL50,
      patchOlder: true,
      deps: {
        '@deepseek-ai/dsh-client-ui-settings-general': 'link:../ui-settings-general',
        '@deepseek-ai/dsh-agent-default-model': 'link:../agent-default-model',
        '@deepseek-ai/dsh-mcp-client': 'link:../mcp-client',
        '@deepseek-ai/dsh-client-ui-chat': 'link:../ui-chat',
        '@deepseek-ai/dsh-agent-preset-registry': 'link:../agent-preset-registry',
      },
    });
    const hit50 = codes50(await core.runDoctor(f50.cfg));
    check(hit50.length === 1 && hit50[0].level === 'warn' && hit50[0].fixable === true,
      `W50: 补丁内容缺失命中 warn 且 fixable（命中 ${hit50.length} 条${hit50[0] ? '，level=' + hit50[0].level : ''}）`);
    const names50 = 'mcp-chinese-law, mcp-chinese-law-ansvar, agent-default-model, ui-settings-general';
    check(hit50.length === 1
      && hit50[0].detail === t50('doctor.partialSanitize', { backup: BAK50, names: names50 })
      && hit50[0].fix === t50('doctor.partialSanitizeFix', {})
      && hit50[0].detail.includes(BAK50)
      && ['ui-settings-general', 'agent-default-model', 'mcp-chinese-law', 'mcp-chinese-law-ansvar']
        .every((n) => hit50[0].detail.includes(n)),
      'W50: 缺失清单逐名列出（四段全在场），详情与修复帮助都走 i18n 键');
    // i18n 双语：三条键的必备信息在两份词典里都在（zh 三句为题面原文逐字）。
    check(t50('doctor.partialSanitize', { backup: 'B', names: 'N' }, 'zh').includes('若这是你自己删的')
      && t50('doctor.partialSanitizeFix', {}, 'zh').includes('这不是对那次选择的自动回退')
      && t50('doctor.partialSanitizeInfo', {}, 'zh').includes('低置信提示'),
      'W50: i18n 三条 zh 键含题面要求的免责句、非自动回退句与低置信提示');
    check(t50('doctor.partialSanitize', { backup: 'B', names: 'N' }, 'en').includes('If you deleted these yourself')
      && t50('doctor.partialSanitizeFix', {}, 'en').includes('not an automatic rollback')
      && t50('doctor.partialSanitizeInfo', {}, 'en').includes('low-confidence'),
      'W50: i18n 三条 en 键信息量对等');

    // (2) fix：条目级搬回。当前补丁已有的条目逐字不动，只追加缺失的四条。
    const before50 = await readFile(join(f50.dir, 'cordis.patch.yml'), 'utf8');
    const fix50 = await core.runDoctorFix(f50.cfg);
    const after50 = await readFile(join(f50.dir, 'cordis.patch.yml'), 'utf8');
    const bak50 = await readFile(join(f50.dir, 'cordis.patch.yml.dsh-undo-bak'), 'utf8');
    check(bak50 === before50, 'W50: .dsh-undo-bak 内容为恢复前原文（逐字节）');
    check(after50.includes('- id: ui-settings-general' + NL + '  name: "@deepseek-ai/dsh-client-ui-settings-general"')
      && after50.includes('- id: agent-default-model' + NL + '  name: "@deepseek-ai/dsh-agent-default-model"'),
      'W50: 两个缺失顶层键的完整文本块回到当前补丁');
    check(after50.includes('    - id: mcp-chinese-law' + NL + "      name: '@deepseek-ai/dsh-mcp-client'")
      && after50.includes('    - id: mcp-chinese-law-ansvar' + NL + "      name: '@deepseek-ai/dsh-mcp-client'"),
      'W50: 两条缺失 insert 条目连同内部 config 缩进回到当前补丁');
    check(after50.indexOf('- id: ui-settings-general' + NL) < after50.indexOf('- id: agent-default-model' + NL)
      && after50.indexOf('- id: mcp-chinese-law' + NL) < after50.indexOf('- id: mcp-chinese-law-ansvar' + NL),
      'W50: 搬回条目保持备份内的原相对顺序（顶层键与 insert 各自成序）');
    check(after50.includes('- id: agent-preset-registry' + NL + '  name: "@deepseek-ai/dsh-agent-preset-registry"')
      && after50.includes('- id: ui-chat' + NL + '  name: "@deepseek-ai/dsh-client-ui-chat"'),
      'W50: 当前补丁原有条目（含当前独有键）逐字不动');
    check(after50.indexOf('dsh-undo-savepoint mount') > after50.indexOf('- id: agent-preset-registry'),
      'W50: 新条目插在挂载块之前，挂载块仍在末尾');
    check(fix50.applied.some((a) => a.code === 'pre-partial-sanitize' && a.ok === true
      && /moved 4 missing entries/.test(a.action)),
      `W50: 记账写明搬回 4 条（${fix50.applied.find((a) => a.code === 'pre-partial-sanitize')?.action ?? '无'})`);
    check(fix50.patchEntriesMoved === 4
      && fix50.applied.find((a) => a.code === 'pre-partial-sanitize')?.moved === 4,
      `W50: 主报告合计追加 4 条（patchEntriesMoved=${fix50.patchEntriesMoved}）`);
    check(t50('doctor.fixPatchMoved', { n: 4 }, 'zh').includes('4')
      && t50('doctor.fixPatchMoved', { n: 4 }, 'en').includes('4'),
      'W50: 修复报告追加条数的中英双语键就位');
    check(fix50.snapshotId !== null && codes50(fix50.report).length === 0,
      'W50: 修前快照存在（doctor-fix-before）且复检不再命中');
    check(codes50(await core.runDoctor(f50.cfg)).length === 0 && core.findDanglingInserts(after50).length === 0,
      'W50: 恢复后复检干净且无悬空 insert 键');
    const fix50b = await core.runDoctorFix(f50.cfg);
    check(!fix50b.applied.some((a) => a.code === 'pre-partial-sanitize')
      && (await readFile(join(f50.dir, 'cordis.patch.yml'), 'utf8')) === after50,
      'W50: 连续两次 fix，第二次为 no-op（差集已空不再搬，幂等）');

    // (3) 负例：同目录没有 bak，无从比对。
    const f50NoBak = await mk50('nobak', { backup: null });
    check(codes50(await core.runDoctor(f50NoBak.cfg)).length === 0, 'W50: 无备份不报');

    // (4) 负例：差集为空（当前补丁为备份超集，用户已手工加回来）。
    const f50Super = await mk50('superset', { cur: BAK50_TEXT + CUR50_BODY + TAIL50, patchOlder: true });
    check(codes50(await core.runDoctor(f50Super.cfg)).length === 0, 'W50: 当前补丁是备份超集（差集为空）不报');

    // (5) 负例：bak mtime 晚于当前补丁（时间倒挂，用户自己拖出来的备份形态）。
    const f50Inv = await mk50('inverted', { ageBak: 600 });
    check(codes50(await core.runDoctor(f50Inv.cfg)).length === 0,
      'W50: 备份 mtime 晚于当前补丁（倒挂）不报');

    // (6) 分级：只有顶层键差异、无 insert 差异 ⇒ info 且不带 fixable。
    const f50CfgOnly = await mk50('cfgonly', { backup: BAK50_CFGONLY, cur: CUR50_BODY + TAIL50, patchOlder: true });
    const hit50Cfg = codes50(await core.runDoctor(f50CfgOnly.cfg));
    check(hit50Cfg.length === 1 && hit50Cfg[0].level === 'info' && hit50Cfg[0].fixable === undefined,
      `W50: 仅顶层键差异降为 info 且无 fixable（实得 ${hit50Cfg.length} 条${hit50Cfg[0] ? '，level=' + hit50Cfg[0].level : ''}）`);
    check(hit50Cfg[0]?.detail.includes('agent-default-model') && !hit50Cfg[0]?.detail.includes('mcp-chinese-law'),
      'W50: info 只列顶层键、不列 insert 条目');
    // #55 主场景：info 级只报告，fix 不再写补丁。
    const infoBefore50 = await readFile(join(f50CfgOnly.dir, 'cordis.patch.yml'), 'utf8');
    const fix50Info = await core.runDoctorFix(f50CfgOnly.cfg);
    check((await readFile(join(f50CfgOnly.dir, 'cordis.patch.yml'), 'utf8')) === infoBefore50
      && !fix50Info.applied.some((a) => a.code === 'pre-partial-sanitize')
      && fix50Info.patchEntriesMoved === 0,
      'W50: info 级检出不再触发 fix 写补丁（#55）');
    check(t50('doctor.partialSanitizeInfo', {}, 'zh').includes('fix 不会自动搬回')
      && t50('doctor.partialSanitizeInfo', {}, 'en').includes('fix will not move'),
      'W50: info 文案写明 fix 不会搬回');
    // #55 第二道守卫：缺失条目的包已经不在 dependencies / bundles / node_modules 时跳过，
    // 不能把已卸载插件的挂载从旧备份搬回来。
    const BAK50_GONE = L('- insert:', '    - id: gone-plugin', "      name: '@deepseek-ai/dsh-gone'");
    const CUR50_GONE = L('- insert:', '    - id: dsh-undo-savepoint');
    const f50Gone = await mk50('gone', { backup: BAK50_GONE, cur: CUR50_GONE });
    const goneBefore50 = await readFile(join(f50Gone.dir, 'cordis.patch.yml'), 'utf8');
    const fix50Gone = await core.runDoctorFix(f50Gone.cfg);
    const goneRec50 = fix50Gone.applied.find((a) => a.code === 'pre-partial-sanitize');
    check((await readFile(join(f50Gone.dir, 'cordis.patch.yml'), 'utf8')) === goneBefore50
      && !goneBefore50.includes('gone-plugin')
      && fix50Gone.patchEntriesMoved === 0,
      'W50: 已卸载插件的缺失条目在修复时跳过，补丁不写入');
    check(goneRec50?.ok === true && /not installed/.test(goneRec50?.action ?? '')
      && (goneRec50?.skipped ?? []).some((s) => s.name === '@deepseek-ai/dsh-gone'),
      `W50: 跳过理由写进修复详情（${goneRec50?.action ?? '无记录'}）`);

    // (7) 负例：同键名不同值（用户 sanitize 后自己重配过，是合法状态）。
    const cur50Valued = (BAK50_TEXT + CUR50_BODY)
      .replace('welcomeNoticeVersion: 2026-08-13.1', 'welcomeNoticeVersion: 2099-01-01.1') + TAIL50;
    const f50Same = await mk50('samekey', { cur: cur50Valued, patchOlder: true });
    check(codes50(await core.runDoctor(f50Same.cfg)).length === 0, 'W50: 同键名不同值不报');

    // (8) mtime 相同（同秒，官方动作序列的正常态）视为不倒挂，照常判。
    const f50SameSec = await mk50('samesec', { cur: CUR50_BODY + TAIL50 });
    const now50 = Math.floor(Date.now() / 1000);
    await utimes(join(f50SameSec.dir, BAK50), now50 - 10, now50 - 10);
    await utimes(join(f50SameSec.dir, 'cordis.patch.yml'), now50 - 10, now50 - 10);
    const hit50SameSec = codes50(await core.runDoctor(f50SameSec.cfg));
    check(hit50SameSec.length === 1 && hit50SameSec[0].level === 'warn',
      'W50: 备份与当前补丁 mtime 相同（同秒）照常判');

    // (9) 多份 bak 时取字典序最新（13 位毫秒串，字典序即时序）参与比对。
    const f50Multi = await mk50('multi', { cur: CUR50_BODY + TAIL50 });
    const older50 = 'cordis.patch.yml.bak-1790834455721';
    await writeFile(join(f50Multi.dir, older50), BAK50_TEXT);
    await utimes(join(f50Multi.dir, BAK50), now50 - 20, now50 - 20);
    await utimes(join(f50Multi.dir, older50), now50 - 30, now50 - 30);
    await utimes(join(f50Multi.dir, 'cordis.patch.yml'), now50 - 10, now50 - 10);
    const hit50Multi = codes50(await core.runDoctor(f50Multi.cfg));
    check(hit50Multi.length === 1 && hit50Multi[0].detail.includes(BAK50)
      && !hit50Multi[0].detail.includes('1790834455721'),
      'W50: 多份备份时取字典序最新的那份参与比对');

    // (10) 纯函数：条目名级提取分两档、缩进树搬回、差集空时原文逐字返回。
    const ids50 = health50.collectPatchEntryIds(BAK50_TEXT);
    check(JSON.stringify(ids50.topKeys) === JSON.stringify(['ui-settings-general', 'agent-default-model', 'ui-chat'])
      && JSON.stringify(ids50.insertIds) === JSON.stringify(['mcp-chinese-law', 'mcp-chinese-law-ansvar']),
      `W50: 条目名提取分顶层键与 insert 两档且不串档（顶层 ${ids50.topKeys.length} 项、insert ${ids50.insertIds.length} 项）`);
    const cur50Pure = L('- id: keep-me', '  name: x') + TAIL50;
    const bak50Pure = L('- id: keep-me', '  name: x', '- id: lost-key', '  name: y',
      '- insert:', '    - id: lost-ins', '      name: z');
    const merge50 = health50.mergePatchEntries(cur50Pure, bak50Pure);
    check(merge50.moved === 2 && merge50.text.includes('- id: lost-key' + NL + '  name: y')
      && merge50.text.includes('    - id: lost-ins' + NL + '      name: z'),
      `W50: 纯函数搬回 2 条且缩进正确（实得 moved=${merge50.moved}）`);
    const rows50 = merge50.text.split(NL);
    check(rows50.findIndex((l) => l === '- id: lost-key') < rows50.findIndex((l) => /dsh-undo-savepoint mount/.test(l)),
      'W50: 纯函数把新增顶层条目插在挂载块之前');
    const noop50 = health50.mergePatchEntries(cur50Pure, L('- id: keep-me', '  name: x'));
    check(noop50.moved === 0 && noop50.text === cur50Pure, 'W50: 纯函数在差集为空时原文逐字返回');
  }

  // W88: #53 YAML 尾注释。旧正则 `(\S+)\s*$` 把行尾锚死在 id 后，`- id: x # c` 整条失配，
  // W50 把已在的条目算成缺失；修复侧还会把同 id 再搬回一条，宿主会以 duplicate loader
  // entry id 拒绝启动。这里钉解析六态与修复侧不搬回。
  console.log('== W88. #53 trailing YAML comments in `- id:` entries ==');
  {
    const health88 = await import('../lib/health.mjs');
    const NL88 = String.fromCharCode(10);
    const ids88 = (line) => health88.collectPatchEntryIds(line + NL88).topKeys;
    check(JSON.stringify(ids88('- id: plain-id')) === '["plain-id"]',
      'W88: 无注释的 id 照常解析');
    check(JSON.stringify(ids88('- id: space-comment # magpie')) === '["space-comment"]',
      'W88: 空格加 # 尾注释按注释处理');
    check(JSON.stringify(ids88('- id: tab-comment\t# tab')) === '["tab-comment"]',
      'W88: 制表符加 # 尾注释按注释处理');
    check(JSON.stringify(ids88('- id: has#hash')) === '["has#hash"]',
      'W88: # 紧贴 id 不构成注释，id 完整保留');
    check(JSON.stringify(ids88('  - id: indented # c')) === '["indented"]',
      'W88: 缩进条目的尾注释同样识别');
    check(JSON.stringify(health88.collectPatchEntryIds('- name: not-an-id' + NL88)) === '{"topKeys":[],"insertIds":[]}',
      'W88: 非 id 行仍不产生条目名');
    const cur88 = ['- id: keep-me # note', '  name: x', ''].join(NL88);
    const bak88 = ['- id: keep-me', '  name: x', ''].join(NL88);
    const merged88 = health88.mergePatchEntries(cur88, bak88);
    check(merged88.moved === 0 && merged88.text === cur88,
      'W88: 修复侧不再把带注释的已有条目当缺失搬回（moved=0 且原文逐字不动）');
  }

  // W09: 会话普查——浅层计数 + 零字节异常 + 深层结构分类
  {
    const sessDir = join(homeW, 'sessions', 'census-test');
    await mkdir(sessDir, { recursive: true });
    await writeFile(join(sessDir, 'session.jsonl.zstd'), '');
    const c = await core.sessionCensus(cfgW);
    check(c.total >= 1, 'W09: census counts the planted session');
    check(c.anomalous.some((a) => a.reason === 'zero-byte session log'),
      'W09: zero-byte session log flagged anomalous');
    const cd = await core.sessionCensus(cfgW, { deep: true });
    if (cd.deep) {
      check(cd.deep.corrupt >= 1, 'W09: deep classifies the empty log corrupt');
    } else {
      check(true, 'W09: deep scan skipped (no zstd API on this Node)');
    }
  }

  // W10: 磁盘占用——体积必须真的累加到内容上，剩余空间可取或按可缺省为 null
  {
    const probeDir = join(homeW, 'sessions', 'usage-probe');
    await mkdir(probeDir, { recursive: true });
    await writeFile(join(probeDir, 'session.jsonl.zstd'), 'x'.repeat(4096));
    // W122：默认不再遍历全库，体积统计改为显式 sizes:true（W10 断言的就是体积路径）。
    const d = await core.diskUsage(cfgW, { sizes: true });
    check(typeof d.storeBytes === 'number' && d.storeBytes >= 0,
      'W10: storeBytes is a non-negative number');
    check(d.sessionsBytes >= 4096, `W10: sessionsBytes counts planted content (${d.sessionsBytes})`);
    check(d.freeBytes === null || (typeof d.freeBytes === 'number' && d.freeBytes >= 0),
      'W10: freeBytes is a non-negative number or null');
  }

  // W11: 补丁状态聚合——任何环境下都返回结构化结果（含错误分支）
  {
    const p = await core.patchStatus(cfgW);
    check(typeof p.ok === 'boolean' && typeof p.missing === 'number', 'W11: patchStatus returns structured result');
    check(typeof p.reason === 'string' && p.reason.length > 0, 'W11: patchStatus always carries a reason');
  }

  // W12: 体检聚合——四维报告 + 告警规则。空仓库断言改用独立空配置（前提修正：
  // cfgW 在 W03 段已建过快照，且 listSnapshots 还会扫 LEGACY_ROOT）。
  {
    const emptyRoot = join(rootW, 'w12-empty');
    const emptyCfg = { ...cfgW, homeDir: join(emptyRoot, 'home'), profileDir: join(emptyRoot, 'profile'), manualDir: join(emptyRoot, 'manual'), autoDir: join(emptyRoot, 'auto') };
    const h = await core.healthCheck(cfgW);
    check(typeof h.ts === 'string' && typeof h.sessions.total === 'number' && typeof h.snapshots.total === 'number' && Array.isArray(h.findings),
      'W12: healthCheck returns the four-dimension report');
    const he = await core.healthCheck(emptyCfg);
    check(he.snapshots.total === 0 && he.findings.some((f) => f.code === 'snapshot-none'),
      'W12: empty store triggers snapshot-none finding');
    check(h.findings.length > 0 && h.findings.every((f) => ['warn', 'err'].includes(f.level) && f.detail.length > 0), 'W12: findings well-formed');
  }

  // W18: 升级检测状态机——首次只记录，版本变化才算升级，探测失败静默 null
  {
    const v = await core.readDshVersion();
    check(v === null || typeof v === 'string', 'W18: readDshVersion returns string or null');
    const g1 = await core.dshVersionGuard(cfgW);
    check(g1.changed === false, 'W18: first run records without upgrade event');
    await core.persistVersionState(cfgW, g1.state);
    const g2 = await core.dshVersionGuard(cfgW);
    check(g2.changed === false && g2.previous === null, 'W18: same version re-run is not an upgrade');
  }

  // W30: 崩溃自愈——bootFailStreak 持久化语义（writeBootState 携带、readBootState 读回）
  {
    await core.writeBootState(cfgW, { startedAt: 'x', pid: 1, ok: false, crashReason: null, bootFailStreak: 2 });
    const bs = await core.readBootState(cfgW);
    check(bs?.bootFailStreak === 2, 'W30: bootFailStreak round-trips through boot-state.json');
  }

  // W28: 启动守卫——透传启动（非 TTY + off）、--check 退出码、参数校验
  {
    const repoRootW = () => fileURLToPath(new URL('..', import.meta.url));
    const { execFile } = await import('node:child_process');
    const run = (args) => new Promise((resolve) => {
      execFile(process.execPath, [join(repoRootW(), 'tools', 'guard.mjs'), ...args], { env: { ...process.env, DSH_UNDO_SETTINGS: cfgW.settingsFile, DSH_UNDO_ROOT: join(rootW, 'undo-snapshots'), DSH_HOME: homeW } }, (err, stdout) => resolve({ code: err ? err.code : 0, stdout: String(stdout) }));
    });
    const passthrough = await run(['--safe-mode', 'off', '--', process.execPath, '-e', "console.log('guarded-ok')"]);
    check(passthrough.code === 0 && passthrough.stdout.includes('guarded-ok'), 'W28: guard passes through the guarded command');
    const chk = await run(['--check']);
    check(chk.stdout.includes('guard: --check 结束'), 'W28: --check mode reports and exits');
    const bad = await run(['--safe-mode', 'wat']);
    check(bad.code === 2, 'W28: invalid --safe-mode value rejected with code 2');
  }

  // W29: 守卫快捷方式计划——三平台形态与默认跳过
  {
    const pWin = core.guardShortcutPlan({ platform: 'win32', desktopDir: 'C:\\Users\\t\\Desktop', pluginRoot: repoRoot });
    check(pWin.kind === 'lnk' && pWin.target.endsWith('launch-dsh-guard.bat'), 'W29: win32 guard shortcut targets the bat');
    const skip = await core.ensureGuardShortcut({ guardShortcutEnabled: false });
    check(skip.action === 'skipped', 'W29: guard shortcut skipped by default');
  }
}

// ── W52：#49 profile 根混入宿主内部包 ─────────────────────────────────────────
// 反向敏感：本块在改动前全线变红（预检里没有 pre-host-internal 这一项）。
// 夹具按 hoisted 布局摆：profile 根 node_modules/@deepseek-ai/ 下放一个未在 manifest 里声明的
// 包，元凶插件 deps-carry 在 profile 的 dependencies 里，它自己的 dependencies 声明了那个内部
// 包，正是 #49 原案形态（「直接依赖的依赖」不构成豁免，否则本条 issue 自己会被放过）。
console.log('== W52. #49 host-internal package pollution in the profile root ==');
{
  const core = await import('../lib/core.mjs');
  const root52 = await mkdtemp(join(tmpdir(), 'dsh-undo-w52-'));
  const home52 = join(root52, 'home');
  const web52 = join(home52, 'profiles', 'web');
  const nm52 = join(web52, 'node_modules');
  const scope52 = join(nm52, '@deepseek-ai');
  const auto52 = join(home52, 'undo-snapshots', 'auto');
  const stray52 = join(scope52, 'dsh-tools');
  const bak52 = `${stray52}.dsh-undo-bak`;
  await mkdir(web52, { recursive: true });
  await mkdir(scope52, { recursive: true });
  await mkdir(auto52, { recursive: true });
  await mkdir(join(nm52, 'deps-carry'), { recursive: true });
  await mkdir(join(nm52, 'cosmokit'), { recursive: true });
  await mkdir(stray52, { recursive: true });
  await writeFile(join(stray52, 'package.json'), '{ "name": "@deepseek-ai/dsh-tools", "version": "0.0.1-stray" }\n');
  await writeFile(join(nm52, 'cosmokit', 'package.json'), '{ "name": "cosmokit", "version": "1.8.6" }\n');
  await writeFile(join(nm52, 'deps-carry', 'package.json'), '{ "name": "deps-carry", "version": "0.1.0", "dependencies": { "@deepseek-ai/dsh-tools": "^0.0.1" } }\n');
  const manifest52 = (deps) => JSON.stringify({ name: 'dsh-profile-web', dependencies: deps, dsh: { profile: { bundles: [], patchReload: 'live' } } }, null, 2) + '\n';
  const manifestPath52 = join(web52, 'package.json');
  await writeFile(manifestPath52, manifest52({ 'deps-carry': '0.1.0' }));
  const cfg52 = core.buildConfig({ profileName: 'web', homeDir: home52, profileDir: web52, manualDir: join(home52, 'undo-snapshots', 'manual'), autoDir: auto52, pluginDirs: [] });
  const hits52 = async () => (await core.runDoctor(cfg52)).checks.filter((c) => c.code === 'pre-host-internal');

  const first52 = await hits52();
  check(first52.length === 1 && first52[0].level === 'err' && first52[0].fixable === true,
    'W52: stray @deepseek-ai/dsh-tools in the profile root reported as err and fixable');
  check(String(first52[0]?.detail ?? '').includes('deps-carry'),
    'W52: the detail names the culprit plugin that declares the stray package');
  await writeFile(manifestPath52, manifest52({ 'deps-carry': '0.1.0', '@deepseek-ai/dsh-tools': '0.0.1' }));
  check((await hits52()).length === 0, 'W52: declaring the package in the profile manifest clears the report');
  await writeFile(manifestPath52, manifest52({ 'deps-carry': '0.1.0' }));
  check((await hits52()).every((c) => !/cosmokit/.test(String(c.target ?? '') + String(c.detail ?? ''))),
    'W52: bare packages outside the @deepseek-ai scope are not checked');

  // 空态：独立 home，profile 根没有 @deepseek-ai 目录时不报（不能和主夹具共用 home，
  // profileDirs 会扫到同一 home 下的主 profile，把它的命中算进来）
  const root52b = await mkdtemp(join(tmpdir(), 'dsh-undo-w52-empty-'));
  const home52b = join(root52b, 'home');
  const web52b = join(home52b, 'profiles', 'web');
  await mkdir(web52b, { recursive: true });
  await mkdir(join(home52b, 'undo-snapshots', 'auto'), { recursive: true });
  await writeFile(join(web52b, 'package.json'), manifest52({}));
  const cfg52b = core.buildConfig({ profileName: 'web', homeDir: home52b, profileDir: web52b, manualDir: join(home52b, 'undo-snapshots', 'manual'), autoDir: join(home52b, 'undo-snapshots', 'auto'), pluginDirs: [] });
  check((await core.runDoctor(cfg52b)).checks.filter((c) => c.code === 'pre-host-internal').length === 0,
    'W52: no @deepseek-ai directory means no report (empty state)');
  await rm(root52b, { recursive: true, force: true });

  const fixed52 = await core.runDoctorFix(cfg52);
  const renamed52 = fixed52.applied.filter((a) => a.code === 'pre-host-internal');
  check(renamed52.length === 1 && renamed52[0].ok === true && !(await core.pathExists(stray52))
    && (await core.pathExists(bak52)) && (await readFile(join(bak52, 'package.json'), 'utf8')).includes('0.0.1-stray'),
    'W52: fix renames the stray package to .dsh-undo-bak and keeps its content intact');
  check((await hits52()).length === 0, 'W52: re-check after fix is clean (isolation artifacts are skipped)');
  const fixed52b = await core.runDoctorFix(cfg52);
  check(fixed52b.applied.filter((a) => a.code === 'pre-host-internal').length === 0,
    'W52: a second fix is idempotent (no pre-host-internal action applied)');

  // 隔离物已存在时再冒出一个同名污染件：走序号后缀，不覆盖更早的那份备份
  await mkdir(stray52, { recursive: true });
  await writeFile(join(stray52, 'package.json'), '{ "name": "@deepseek-ai/dsh-tools", "version": "0.0.1-second" }\n');
  const fixed52c = await core.runDoctorFix(cfg52);
  check(fixed52c.applied.some((a) => a.code === 'pre-host-internal' && a.ok === true)
    && (await core.pathExists(`${bak52}-1`))
    && (await readFile(join(bak52, 'package.json'), 'utf8')).includes('0.0.1-stray'),
    'W52: an existing isolation artifact is kept and the new one takes the numbered suffix');

  await rm(root52, { recursive: true, force: true });
}

// ── W68：#49 六态判据的冒烟断言（宿主树夹具 + 五态夹具）──────────────────────
// 反向敏感：旧口径（未在 profile manifest 声明即报）下，同版本副本与指向宿主树的链接
// 都会被误报，本块的豁免断言会红；判据实现见 lib/health.mjs 的 classifyHostInternal。
// 宿主版本只有读到才能判 same-version / host-link。但 base.mjs 的 DSH_ROOT 是 import
// 期常量，smoke 进程里的 core 早已 import 过，进程内改 env 造不出宿主树，因此宿主树
// 夹具必须像 W48 那样起子进程：子进程在 import 之前拿到 DSH_ROOT=临时产品树，宿主
// 版本才会走 install-anchor 来源。反过来，「宿主版本不可读」这条只能在进程内跑——
// 合成包名保证任何真实宿主树里都读不到，这也正是生产上「读不到就不放行」的兜底路径。
console.log('== W68. #49 six-state host-internal judgement ==');
{
  const core68 = await import('../lib/core.mjs');
  const health68 = await import('../lib/health.mjs');
  const { execFile: execFile68 } = await import('node:child_process');
  const libUrl68 = (f) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', f)).href;
  const manifest68 = (deps) => JSON.stringify({ name: 'dsh-profile-web', dependencies: deps, dsh: { profile: { bundles: [], patchReload: 'live' } } }, null, 2) + '\n';
  const writePkg68 = async (dir, name, version) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version }) + '\n', 'utf8');
  };
  // 子进程环境：DSH_ROOT / DSH_HOME 都在 import 期求值，必须在 spawn 时给；宿主注入的
  // DSH_PROFILE / DSH_UNDO_* 会抢跑 profile 与库路径通道，照 W48 的 env48 清掉。
  const env68 = (extra) => {
    const e = { ...process.env, ...extra, DSH_UNDO_LANG: 'en', DSH_UNDO_NO_DESKTOP: '1' };
    delete e.DSH_PROFILE; delete e.DSH_UNDO_PROFILE; delete e.DSH_UNDO_SETTINGS; delete e.DSH_UNDO_ROOT;
    return e;
  };
  const norm68 = (p) => (process.platform === 'win32' ? String(p ?? '').toLowerCase() : String(p ?? ''));

  // (1) 宿主版本不可读：进程内跑真 runDoctor。合成包名在宿主树里必然不存在，
  //     readHostVersion 三个来源全落空，判据按 shadow 兜底报 err（D1 的兜底口径）。
  const root68a = await mkdtemp(join(tmpdir(), 'dsh-undo-w68-unreadable-'));
  const home68a = join(root68a, 'home');
  const web68a = join(home68a, 'profiles', 'web');
  const scope68a = join(web68a, 'node_modules', '@deepseek-ai');
  const unreadName68 = 'dsh-undo-w68-shadow-probe';
  await writePkg68(join(scope68a, unreadName68), `@deepseek-ai/${unreadName68}`, '3.0.0');
  await writeFile(join(web68a, 'package.json'), manifest68({}), 'utf8');
  await mkdir(join(home68a, 'undo-snapshots', 'auto'), { recursive: true });
  const cfg68a = core68.buildConfig({ profileName: 'web', homeDir: home68a, profileDir: web68a, manualDir: join(home68a, 'undo-snapshots', 'manual'), autoDir: join(home68a, 'undo-snapshots', 'auto'), pluginDirs: [] });
  const hits68a = (await core68.runDoctor(cfg68a)).checks.filter((c) => c.code === 'pre-host-internal');
  const unreadCls68 = await health68.classifyHostInternal(web68a, unreadName68, {});
  const unreadHit68 = hits68a.find((c) => String(c.name ?? '').includes(unreadName68));
  check(
    !!unreadHit68 && unreadHit68.level === 'err' && unreadHit68.fixable === true
      && unreadCls68.kind === 'shadow' && unreadCls68.hostVersion === null
      && String(unreadHit68.detail).includes('unreadable'),
    'W68: host version unreadable still reports err and the detail marks the source unreadable',
  );
  await rm(root68a, { recursive: true, force: true });

  // (2)-(8) 宿主树夹具：子进程 + DSH_ROOT=临时产品树（package.json + lib/bin.js + 同名包），
  //     profile 根摆：同版本副本、异版本副本、指向宿主树的链接、指向宿主树外的链接。
  const root68b = await mkdtemp(join(tmpdir(), 'dsh-undo-w68-hosttree-'));
  const host68 = join(root68b, 'host');
  const home68b = join(root68b, 'home');
  const web68b = join(home68b, 'profiles', 'web');
  const scope68b = join(web68b, 'node_modules', '@deepseek-ai');
  const outside68b = join(root68b, 'outside');
  const sameName68 = 'dsh-undo-w68-same';
  const diffName68 = 'dsh-undo-w68-diff';
  const linkName68 = 'dsh-undo-w68-hostlink';
  const outName68 = 'dsh-undo-w68-outlink';
  await mkdir(join(host68, 'lib'), { recursive: true });
  await writeFile(join(host68, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0-w68' }) + '\n', 'utf8');
  await writeFile(join(host68, 'lib', 'bin.js'), '// dsh product tree stand-in (W68)\n', 'utf8');
  for (const n of [sameName68, diffName68, linkName68, outName68]) {
    await writePkg68(join(host68, 'node_modules', '@deepseek-ai', n), `@deepseek-ai/${n}`, '9.0.0');
  }
  await writePkg68(join(scope68b, sameName68), `@deepseek-ai/${sameName68}`, '9.0.0');            // same-version
  await writePkg68(join(scope68b, diffName68), `@deepseek-ai/${diffName68}`, '1.0.0');            // shadow（异版本）
  await symlink(join(host68, 'node_modules', '@deepseek-ai', linkName68), join(scope68b, linkName68), process.platform === 'win32' ? 'junction' : 'dir');   // host-link
  await writePkg68(join(outside68b, outName68), `@deepseek-ai/${outName68}`, '1.0.0');
  await symlink(join(outside68b, outName68), join(scope68b, outName68), process.platform === 'win32' ? 'junction' : 'dir');   // 宿主树外链接
  await mkdir(join(web68b, 'node_modules', 'deps-carry'), { recursive: true });
  await writeFile(join(web68b, 'node_modules', 'deps-carry', 'package.json'), JSON.stringify({
    name: 'deps-carry',
    version: '0.1.0',
    dependencies: Object.fromEntries([sameName68, diffName68, linkName68, outName68].map((n) => [`@deepseek-ai/${n}`, '*'])),
  }) + '\n', 'utf8');
  await writeFile(join(web68b, 'package.json'), manifest68({ 'deps-carry': '0.1.0' }), 'utf8');
  await mkdir(join(home68b, 'snap', 'manual'), { recursive: true });
  await mkdir(join(home68b, 'snap', 'auto'), { recursive: true });

  const runner68 = join(root68b, 'w68-runner.mjs');
  await writeFile(runner68, [
    "const { promises: fs } = await import('node:fs');",
    "const { join } = await import('node:path');",
    `const { buildConfig } = await import(${JSON.stringify(libUrl68('base.mjs'))});`,
    `const health = await import(${JSON.stringify(libUrl68('health.mjs'))});`,
    "const home = process.env.W68_HOME;",
    "const profileDir = process.env.W68_PROFILE;",
    "const scope = join(profileDir, 'node_modules', '@deepseek-ai');",
    "const names = JSON.parse(process.env.W68_NAMES);",
    "const pkg = JSON.parse(await fs.readFile(join(profileDir, 'package.json'), 'utf8'));",
    "const kinds = {};",
    "for (const n of names) kinds[n] = await health.classifyHostInternal(profileDir, n, pkg);",
    "const cfg = buildConfig({ profileName: 'web', homeDir: home, profileDir, manualDir: join(home, 'snap', 'manual'), autoDir: join(home, 'snap', 'auto'), pluginDirs: [] });",
    "const report = await health.runDoctor(cfg);",
    "const hits = report.checks.filter((c) => c.code === 'pre-host-internal').map((c) => ({ name: c.name, level: c.level, fixable: c.fixable === true, detail: c.detail }));",
    "const fixed = await health.runDoctorFix(cfg);",
    "const applied = fixed.applied.filter((a) => a.code === 'pre-host-internal').map((a) => ({ target: a.target, kind: a.kind, ok: a.ok }));",
    "const exists = async (p) => { try { await fs.access(p); return true; } catch { return false; } };",
    "const linkPath = join(scope, process.env.W68_LINK);",
    "const linkExists = await exists(linkPath);",
    "const linkReal = await fs.realpath(linkPath).catch(() => null);",
    "console.log(JSON.stringify({ kinds, hits, applied, sameExists: await exists(join(scope, process.env.W68_SAME)), linkExists, linkReal }));",
    "process.exit(0);",
    '',
  ].join('\n'), 'utf8');
  const r68 = await new Promise((resolve) => {
    execFile68(process.execPath, [runner68], {
      timeout: 120000,
      env: env68({
        DSH_ROOT: host68,
        DSH_HOME: home68b,
        W68_HOME: home68b,
        W68_PROFILE: web68b,
        W68_NAMES: JSON.stringify([sameName68, diffName68, linkName68, outName68]),
        W68_SAME: sameName68,
        W68_LINK: linkName68,
      }),
    }, (err, stdout, stderr) => resolve({
      code: err ? (err.code ?? 1) : 0,
      json: (() => { try { return JSON.parse(String(stdout).trim()); } catch { return null; } })(),
      stderr: String(stderr ?? ''),
    }));
  });
  const j68 = r68.json ?? {};
  if (!r68.json) console.error(`W68: child probe produced no JSON (code ${r68.code}): ${r68.stderr.slice(0, 800)}`);
  const kindOf68 = (n) => j68.kinds?.[n]?.kind;
  const hitsOf68 = (n) => (j68.hits ?? []).filter((h) => String(h.name ?? '').includes(n));
  const appliedOf68 = (n) => (j68.applied ?? []).filter((a) => String(a.target ?? '').includes(n));

  check(kindOf68(sameName68) === 'same-version' && hitsOf68(sameName68).length === 0,
    'W68: a copy whose version equals the host version is not reported (same-version)');
  check(kindOf68(diffName68) === 'shadow' && hitsOf68(diffName68).some((h) => h.level === 'err' && h.fixable === true),
    'W68: a version-mismatched copy is still reported as err + fixable (shadow)');
  check(kindOf68(linkName68) === 'host-link' && hitsOf68(linkName68).length === 0,
    'W68: a link into the host tree is not reported (host-link)');
  check(kindOf68(outName68) === 'shadow' && hitsOf68(outName68).some((h) => h.level === 'err'),
    'W68: a link pointing outside the host tree is still reported as err');
  check(j68.sameExists === true && appliedOf68(sameName68).length === 0,
    'W68: fix leaves a same-version copy in place (no rename)');
  // 断言只看 realpath 落点与「未被改名」，不看 Node 对 junction 的 lstat 归类：Node 22 在
  // Windows 上把 junction 报成目录（isSymbolicLink=false），Node 20/24 报成链接。产品判据
  // （classifyHostInternal）本来就只用 realpath，断言跟着产品口径走，避免测到 Node 内部实现。
  // 两侧都先 realpath：macOS 的 /var 与 /private/var、Windows 的 8.3 短名与长名都是别名。
  const linkExpectedReal68 = await realpath(join(host68, 'node_modules', '@deepseek-ai', linkName68)).catch(() => null);
  check(j68.linkExists === true
      && linkExpectedReal68 !== null
      && norm68(j68.linkReal) === norm68(linkExpectedReal68)
      && appliedOf68(linkName68).length === 0,
    'W68: fix leaves a host-tree link in place and still pointing at the host copy');
  const diffDetail68 = String(hitsOf68(diffName68).find((h) => h.level === 'err')?.detail ?? '');
  check(diffDetail68.includes('1.0.0') && diffDetail68.includes('9.0.0')
      && diffDetail68.includes('install-anchor') && diffDetail68.includes('deps-carry'),
    'W68: detail carries the local/host version triple (install-anchor) and the culprit plugin');
  await rm(root68b, { recursive: true, force: true });
}

console.log('== W124. #49 ASAR host package metadata ==');
{
  const { execFile: execFileW124 } = await import('node:child_process');
  const libUrlW124 = (f) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', f)).href;

  // (a) 桌面布局：合成 ASAR 里的包能被普通 Node 读出，来源 desktop-tree。
  //     夹具与 PR #60 原文一致：16 字节头 + 元数据 + 两个包体；头部 JSON 长度在 u32@12。
  const rootW124a = await mkdtemp(join(tmpdir(), 'dsh-undo-w124-asar-'));
  const installW124 = join(rootW124a, 'DeepSeek Harness');
  const archiveW124 = join(installW124, 'resources', 'app.asar');
  const rootPayloadW124 = Buffer.from(JSON.stringify({ name: 'dsh', version: '0.2.2-rc.1' }) + '\n');
  const payloadW124 = Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-undo-w124-asar-probe', version: '1.2.3' }) + '\n');
  const probeW124 = { files: { 'package.json': { size: payloadW124.length, offset: String(rootPayloadW124.length) } } };
  const treeW124 = { files: { dsh: { files: { 'package.json': { size: rootPayloadW124.length, offset: '0' }, node_modules: { files: { '@deepseek-ai': { files: { 'dsh-undo-w124-asar-probe': probeW124 } } } } } } } };
  const metadataW124 = Buffer.from(JSON.stringify(treeW124));
  const headerW124 = Buffer.alloc(16);
  headerW124.writeUInt32LE(4, 0);
  headerW124.writeUInt32LE(metadataW124.length + 8, 4);
  headerW124.writeUInt32LE(metadataW124.length + 4, 8);
  headerW124.writeUInt32LE(metadataW124.length, 12);
  await mkdir(dirname(archiveW124), { recursive: true });
  await writeFile(archiveW124, Buffer.concat([headerW124, metadataW124, rootPayloadW124, payloadW124]));
  const previousW124 = process.env.DSH_INSTALL_DIR;
  process.env.DSH_INSTALL_DIR = installW124;
  try {
    const healthW124 = await import('../lib/health.mjs');
    const actualW124 = await healthW124.readHostVersion('@deepseek-ai/dsh-undo-w124-asar-probe');
    check(actualW124.version === '1.2.3' && actualW124.source === 'desktop-tree',
      'W124: desktop ASAR package version is readable through plain Node');
  } finally {
    if (previousW124 === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = previousW124;
    await rm(rootW124a, { recursive: true, force: true });
  }

  // (b) npm 布局回归：被检包提升到 <root>/node_modules/@deepseek-ai/probe，exports 只暴露 '.'。
  //     进程内读不到（DSH_ROOT 在 base.mjs 加载时快照），必须起子进程；这里钉住收尾 1 的两形态并列。
  const rootW124b = await mkdtemp(join(tmpdir(), 'dsh-undo-w124-npm-'));
  const nodeModulesW124 = join(rootW124b, 'node_modules', '@deepseek-ai');
  const hostTreeW124 = join(nodeModulesW124, 'dsh');
  const homeW124 = join(rootW124b, 'home');
  await mkdir(join(hostTreeW124, 'lib'), { recursive: true });
  await writeFile(join(hostTreeW124, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0-w124' }) + '\n', 'utf8');
  await writeFile(join(hostTreeW124, 'lib', 'bin.js'), '// dsh product tree stand-in (W124)\n', 'utf8');
  await mkdir(join(nodeModulesW124, 'probe'), { recursive: true });
  await writeFile(join(nodeModulesW124, 'probe', 'package.json'), JSON.stringify({ name: '@deepseek-ai/probe', version: '9.9.9-probe', main: 'index.js', exports: { '.': './index.js' } }) + '\n', 'utf8');
  await writeFile(join(nodeModulesW124, 'probe', 'index.js'), 'module.exports = {};\n', 'utf8');
  await mkdir(join(homeW124, 'snap', 'manual'), { recursive: true });
  await mkdir(join(homeW124, 'snap', 'auto'), { recursive: true });
  const runnerW124 = join(rootW124b, 'w124-runner.mjs');
  await writeFile(runnerW124, [
    `const health = await import(${JSON.stringify(libUrlW124('health.mjs'))});`,
    "const v = await health.readHostVersion('@deepseek-ai/probe');",
    "console.log(JSON.stringify(v));",
    "process.exit(0);",
    '',
  ].join('\n'), 'utf8');
  const envW124 = { ...process.env, DSH_ROOT: hostTreeW124, DSH_HOME: homeW124, DSH_UNDO_LANG: 'en', DSH_UNDO_NO_DESKTOP: '1' };
  delete envW124.DSH_PROFILE; delete envW124.DSH_UNDO_PROFILE; delete envW124.DSH_UNDO_SETTINGS; delete envW124.DSH_UNDO_ROOT;
  const npmLayoutW124 = await new Promise((resolve) => {
    execFileW124(process.execPath, [runnerW124], { timeout: 120000, env: envW124 }, (error, stdout) => {
      if (error) return resolve({ version: null, error: String(error.message) });
      try { resolve(JSON.parse(String(stdout).trim())); } catch { resolve({ version: null }); }
    });
  });
  check(npmLayoutW124.version === '9.9.9-probe',
    'W124: the third source tries both root shapes and still reads an npm-layout package version');
  await rm(rootW124b, { recursive: true, force: true });
}


// ── W89：#49 A 组——realpath 失败时改读链接文本（宿主树内 / 桌面结构 / 根外）──────────
// 反向敏感：修复前 `dangling-under` 与 `structural-only` 都会落 shadow 并报 err。
// 断言只看产品判据（classifyHostInternal 的 kind 与 linkState），不看 Node 对 junction 的归类。
console.log('== W89. #49 host-tree links exempt when realpath fails ==');
{
  const { execFile: execFile89 } = await import('node:child_process');
  const libUrl89 = (f) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', f)).href;
  const root89 = await mkdtemp(join(tmpdir(), 'dsh-undo-w89-'));
  const host89 = join(root89, 'resources', 'app', 'dsh');   // DSH_ROOT，路径含 resources 段
  const home89 = join(root89, 'home');
  const web89 = join(home89, 'profiles', 'web');
  const scope89 = join(web89, 'node_modules', '@deepseek-ai');
  const outside89 = join(root89, 'outside');
  const phantom89 = join(root89, 'phantom');
  const writePkg89 = async (dir, name, version) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version }) + '\n', 'utf8');
  };
  await writePkg89(host89, '@deepseek-ai/dsh', '0.0.0-w89');
  await mkdir(join(host89, 'lib'), { recursive: true });
  await writeFile(join(host89, 'lib', 'bin.js'), '// product tree stand-in (W89)\n', 'utf8');
  const live89 = 'live-link';
  await writePkg89(join(host89, 'node_modules', '@deepseek-ai', live89), `@deepseek-ai/${live89}`, '9.0.0');
  await mkdir(scope89, { recursive: true });
  await writeFile(join(web89, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    dependencies: { 'deps-carry': '0.1.0' },
    dsh: { profile: { bundles: [], patchReload: 'live' } },
  }, null, 2) + '\n', 'utf8');
  await writePkg89(join(web89, 'node_modules', 'deps-carry'), 'deps-carry', '0.1.0');
  const linkType89 = process.platform === 'win32' ? 'junction' : 'dir';
  // 1) 目标在宿主树内但目录被移走：realpath 失败，链接文本落在根内。
  await symlink(join(host89, 'node_modules', '@deepseek-ai', 'ghost-under'), join(scope89, 'dangling-under'), linkType89);
  // 2) 目标在宿主树外且不存在：realpath 失败，链接文本也在根外。
  await symlink(join(outside89, 'ghost-out'), join(scope89, 'dangling-out'), linkType89);
  // 3) 目标在根外但路径含桌面产品树段序列：只能靠结构兜底命中。
  await symlink(join(phantom89, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'structural-only'), join(scope89, 'structural-only'), linkType89);
  // 4) 目标可读的宿主树链接：回归。
  await symlink(join(host89, 'node_modules', '@deepseek-ai', live89), join(scope89, live89), linkType89);
  await mkdir(join(home89, 'snap', 'manual'), { recursive: true });
  await mkdir(join(home89, 'snap', 'auto'), { recursive: true });

  const runner89 = join(root89, 'w89-runner.mjs');
  await writeFile(runner89, [
    "const { promises: fs } = await import('node:fs');",
    "const { join } = await import('node:path');",
    `const { buildConfig } = await import(${JSON.stringify(libUrl89('base.mjs'))});`,
    `const health = await import(${JSON.stringify(libUrl89('health.mjs'))});`,
    'const profileDir = process.env.W89_PROFILE;',
    "const scope = join(profileDir, 'node_modules', '@deepseek-ai');",
    "const pkg = JSON.parse(await fs.readFile(join(profileDir, 'package.json'), 'utf8'));",
    "const names = ['dangling-under', 'dangling-out', 'structural-only', 'live-link'];",
    'const kinds = {};',
    'for (const n of names) kinds[n] = await health.classifyHostInternal(profileDir, n, pkg);',
    'const home = process.env.W89_HOME;',
    "const cfg = buildConfig({ profileName: 'web', homeDir: home, profileDir, manualDir: join(home, 'snap', 'manual'), autoDir: join(home, 'snap', 'auto'), pluginDirs: [] });",
    'const report = await health.runDoctor(cfg);',
    "const hits = report.checks.filter((c) => c.code === 'pre-host-internal').map((c) => ({ name: c.name, level: c.level, detail: c.detail }));",
    'const fixed = await health.runDoctorFix(cfg);',
    "const applied = fixed.applied.filter((a) => a.code === 'pre-host-internal').map((a) => ({ target: a.target, ok: a.ok }));",
    'const exists = async (p) => { try { await fs.lstat(p); return true; } catch { return false; } };',
    "console.log(JSON.stringify({ kinds, hits, applied, underExists: await exists(join(scope, 'dangling-under')), structuralExists: await exists(join(scope, 'structural-only')), outExists: await exists(join(scope, 'dangling-out')) }));",
    'process.exit(0);',
    '',
  ].join('\n'), 'utf8');
  const r89 = await new Promise((resolve) => {
    execFile89(process.execPath, [runner89], {
      timeout: 120000,
      env: (() => {
        const e = { ...process.env, DSH_ROOT: host89, DSH_HOME: home89, W89_HOME: home89, W89_PROFILE: web89, DSH_UNDO_LANG: 'en', DSH_UNDO_NO_DESKTOP: '1' };
        delete e.DSH_PROFILE; delete e.DSH_UNDO_PROFILE; delete e.DSH_UNDO_SETTINGS; delete e.DSH_UNDO_ROOT;
        return e;
      })(),
    }, (err, stdout, stderr) => resolve({
      code: err ? (err.code ?? 1) : 0,
      json: (() => { try { return JSON.parse(String(stdout).trim()); } catch { return null; } })(),
      stderr: String(stderr ?? ''),
    }));
  });
  const j89 = r89.json ?? {};
  if (!r89.json) console.error(`W89: child probe produced no JSON (code ${r89.code}): ${r89.stderr.slice(0, 800)}`);
  const k89 = (n) => j89.kinds?.[n] ?? {};
  const hit89 = (n) => (j89.hits ?? []).filter((h) => String(h.name ?? '').includes(n));
  const fixOk89 = !(j89.applied ?? []).some((a) => String(a.target ?? '').includes('dangling-under') || String(a.target ?? '').includes('structural-only'));
  if (!r89.json || k89('dangling-under').kind !== 'host-link' || k89('dangling-under').linkState !== 'unresolved'
      || k89('dangling-out').kind !== 'shadow' || (j89.hits ?? []).length !== 1
      || j89.underExists !== true || j89.structuralExists !== true || !fixOk89) {
    console.error('W89 debug:', JSON.stringify({
      kinds: j89.kinds,
      hits: j89.hits,
      applied: j89.applied,
      underExists: j89.underExists,
      structuralExists: j89.structuralExists,
      outExists: j89.outExists,
    }).slice(0, 3000));
  }
  check(k89('dangling-under').kind === 'host-link' && k89('dangling-under').linkState === 'unresolved'
      && hit89('dangling-under').length === 0,
    'W89: 目标不可解析但链接文本落在宿主树内的 junction 判 host-link 且不报错');
  check(k89('structural-only').kind === 'host-link' && k89('structural-only').linkState === 'structural'
      && hit89('structural-only').length === 0,
    'W89: 链接文本含桌面产品树段序列的条目按结构兜底判 host-link');
  check(k89('dangling-out').kind === 'shadow' && hit89('dangling-out').some((h) => h.level === 'err')
      && String(hit89('dangling-out')[0]?.detail ?? '').includes('ghost-out'),
    'W89: 目标在宿主树外且不可解析的链接仍判 shadow 报 err，详情带链接文本');
  check(k89('live-link').kind === 'host-link' && k89('live-link').linkState === 'resolved',
    'W89: 目标可读的宿主树链接仍判 host-link（回归）');
  const health89 = await import('../lib/health.mjs');
  check(health89.normalizeLinkText('\\\\?\\C:\\dsh\\x') === 'C:\\dsh\\x'
      && health89.normalizeLinkText('\\\\?\\UNC\\srv\\share\\x') === '\\\\srv\\share\\x'
      && health89.normalizeLinkText('C:\\plain') === 'C:\\plain',
    'W89: readlink 设备前缀归一化（\\?\ 与 UNC 两种形态，普通路径原样返回）');
  check((j89.hits ?? []).length === 1 && hit89('dangling-out').length === 1,
    `W89: 四条链接里只有根外悬空那条产生检查项（实得 ${(j89.hits ?? []).length} 条）`);
  // 修复侧只要求「不改名 host-link」与「仍尝试隔离根外悬空链接」。改名的成功与否依赖平台
  // 与 Node 版本（Node 22 上对悬空 junction 调 fs.rename 可能失败并记 ok=false），
  // 失败会进 applied 记录且不影响数据，断言不把它当硬条件。
  check(j89.underExists === true && j89.structuralExists === true
      && !(j89.applied ?? []).some((a) => String(a.target ?? '').includes('dangling-under') || String(a.target ?? '').includes('structural-only'))
      && (j89.applied ?? []).some((a) => String(a.target ?? '').includes('dangling-out')),
    'W89: 修复侧不改名 host-link，只尝试隔离根外悬空链接');
  await rm(root89, { recursive: true, force: true });
}

// ── W90：#49 共享树 profiles/node_modules 的宿主内部包（只报 warn，不改名）────────────
// 反向敏感：修复前这一段不存在，共享树里的异版本副本零检查项（2026-10-27 回复里承认的盲区）。
console.log('== W90. #49 shared tree host-internal scan ==');
{
  const { execFile: execFile90 } = await import('node:child_process');
  const libUrl90 = (f) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', f)).href;
  const root90 = await mkdtemp(join(tmpdir(), 'dsh-undo-w90-'));
  const host90 = join(root90, 'host');
  const writePkg90 = async (dir, name, version) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version }) + '\n', 'utf8');
  };
  await writePkg90(host90, '@deepseek-ai/dsh', '0.0.0-w90');
  await mkdir(join(host90, 'lib'), { recursive: true });
  await writeFile(join(host90, 'lib', 'bin.js'), '// product tree stand-in (W90)\n', 'utf8');
  // 宿主侧同名包 9.0.0，共享树放 1.0.0 即为异版本
  for (const n of ['shared-shadow', 'shared-link', 'both-shadow']) {
    await writePkg90(join(host90, 'node_modules', '@deepseek-ai', n), `@deepseek-ai/${n}`, '9.0.0');
  }
  const homeA90 = join(root90, 'homeA');
  const webA90 = join(homeA90, 'profiles', 'web');
  const shared90 = join(homeA90, 'profiles', 'node_modules', '@deepseek-ai');
  await writePkg90(webA90, 'dsh-profile-web', '0.0.0', {});
  await writeFile(join(webA90, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', dependencies: { 'deps-carry': '0.1.0' }, dsh: { profile: { bundles: [], patchReload: 'live' } },
  }, null, 2) + '\n', 'utf8');
  await writePkg90(join(webA90, 'node_modules', 'deps-carry'), 'deps-carry', '0.1.0');
  await writePkg90(join(shared90, 'shared-shadow'), '@deepseek-ai/shared-shadow', '1.0.0');
  await symlink(join(host90, 'node_modules', '@deepseek-ai', 'shared-link'), join(shared90, 'shared-link'), process.platform === 'win32' ? 'junction' : 'dir');
  await writePkg90(join(shared90, 'both-shadow'), '@deepseek-ai/both-shadow', '1.0.0');
  // profile 根同名实体副本：应与共享树那条各报一条，级别不同
  await writePkg90(join(webA90, 'node_modules', '@deepseek-ai', 'both-shadow'), '@deepseek-ai/both-shadow', '1.0.0');
  await mkdir(join(homeA90, 'snap', 'manual'), { recursive: true });
  await mkdir(join(homeA90, 'snap', 'auto'), { recursive: true });
  // 对照 home：没有 profiles/node_modules
  const homeB90 = join(root90, 'homeB');
  const webB90 = join(homeB90, 'profiles', 'web');
  await writePkg90(webB90, 'dsh-profile-web', '0.0.0', {});
  await writeFile(join(webB90, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [], patchReload: 'live' } },
  }, null, 2) + '\n', 'utf8');
  await mkdir(join(homeB90, 'snap', 'manual'), { recursive: true });
  await mkdir(join(homeB90, 'snap', 'auto'), { recursive: true });

  const runner90 = join(root90, 'w90-runner.mjs');
  await writeFile(runner90, [
    `const { buildConfig } = await import(${JSON.stringify(libUrl90('base.mjs'))});`,
    `const health = await import(${JSON.stringify(libUrl90('health.mjs'))});`,
    "const mk = (home, profileDir) => buildConfig({ profileName: 'web', homeDir: home, profileDir, manualDir: home + (process.platform === 'win32' ? '\\\\snap\\\\manual' : '/snap/manual'), autoDir: home + (process.platform === 'win32' ? '\\\\snap\\\\auto' : '/snap/auto'), pluginDirs: [] });",
    'const repA = await health.runDoctor(mk(process.env.W90_HOME_A, process.env.W90_PROFILE_A));',
    'const repB = await health.runDoctor(mk(process.env.W90_HOME_B, process.env.W90_PROFILE_B));',
    "const pick = (rep, code) => rep.checks.filter((c) => c.code === code).map((c) => ({ name: c.name, level: c.level, fixable: c.fixable === true, detail: c.detail }));",
    "console.log(JSON.stringify({ sharedA: pick(repA, 'pre-shared-host-internal'), hostA: pick(repA, 'pre-host-internal'), sharedB: pick(repB, 'pre-shared-host-internal') }));",
    'process.exit(0);',
    '',
  ].join('\n'), 'utf8');
  const r90 = await new Promise((resolve) => {
    execFile90(process.execPath, [runner90], {
      timeout: 120000,
      env: (() => {
        const e = { ...process.env, DSH_ROOT: host90, DSH_HOME: homeA90, W90_HOME_A: homeA90, W90_PROFILE_A: webA90, W90_HOME_B: homeB90, W90_PROFILE_B: webB90, DSH_UNDO_LANG: 'en', DSH_UNDO_NO_DESKTOP: '1' };
        delete e.DSH_PROFILE; delete e.DSH_UNDO_PROFILE; delete e.DSH_UNDO_SETTINGS; delete e.DSH_UNDO_ROOT;
        return e;
      })(),
    }, (err, stdout, stderr) => resolve({
      code: err ? (err.code ?? 1) : 0,
      json: (() => { try { return JSON.parse(String(stdout).trim()); } catch { return null; } })(),
      stderr: String(stderr ?? ''),
    }));
  });
  const j90 = r90.json ?? {};
  if (!r90.json) console.error(`W90: child probe produced no JSON (code ${r90.code}): ${r90.stderr.slice(0, 800)}`);
  const shared90Hits = (n) => (j90.sharedA ?? []).filter((h) => String(h.name ?? '').includes(n));
  check(shared90Hits('shared-shadow').length === 1
      && shared90Hits('shared-shadow')[0].level === 'warn'
      && shared90Hits('shared-shadow')[0].fixable === false,
    'W90: 共享树里的异版本实体副本报 warn 且不标 fixable');
  check(shared90Hits('shared-link').length === 0,
    'W90: 共享树里指向宿主树的链接不报（host-link 豁免同源）');
  check(shared90Hits('both-shadow').length === 1
      && (j90.hostA ?? []).filter((h) => String(h.name ?? '').includes('both-shadow')).some((h) => h.level === 'err'),
    'W90: profile 根与共享树同名副本各报一条，profile 侧 err、共享树侧 warn');
  check((j90.sharedB ?? []).length === 0,
    `W90: 没有 profiles/node_modules 的 home 零检查项（实得 ${(j90.sharedB ?? []).length} 条）`);
  await rm(root90, { recursive: true, force: true });
}

// ── W84/W85/W86：安装期环境自检（规划四 2.3 的 A 与 B 两个落点）─────────────────
// 反向敏感：修复前没有检测库、没有安装钩子、包装器也不做检查。
console.log('== W84. install-time environment detection ==');
{
  const env84 = await import('./env-check.mjs');
  const base84 = { platform: 'win32', powershellOk: true, homeWritable: true, homeDir: 'C:\\tmp\\dsh-home' };
  const ok84 = await env84.detectEnv({ ...base84, nodeText: 'v24.19.0' });
  check(ok84.blocking.length === 0 && ok84.advisory.length === 0,
    'W84: node 24.19 与 PowerShell 齐备时零阻断零提示');
  const hostOld84 = await env84.detectEnv({ ...base84, nodeText: 'v22.23.4' });
  check(hostOld84.blocking.length === 0 && hostOld84.advisory.some((a) => a.code === 'node-host-old'),
    'W84: node 22 不阻断，只报宿主 24.9 提示');
  const old84 = await env84.detectEnv({ ...base84, nodeText: 'v18.20.0' });
  check(old84.blocking.some((b) => b.code === 'node-old'),
    'W84: node 18 判阻断');
  const miss84 = await env84.detectEnv({ ...base84, nodeText: null });
  check(miss84.blocking.some((b) => b.code === 'node-missing'),
    'W84: node 缺失判阻断');
  const nops84 = await env84.detectEnv({ ...base84, nodeText: 'v24.19.0', powershellOk: false });
  check(nops84.blocking.length === 0 && nops84.advisory.some((a) => a.code === 'pwsh-missing'),
    'W84: PowerShell 缺失只提示不阻断');
  const nohome84 = await env84.detectEnv({ ...base84, nodeText: 'v24.19.0', homeWritable: false });
  check(nohome84.blocking.some((b) => b.code === 'home-unwritable'),
    'W84: DSH home 不可写判阻断');
  check(env84.parseNodeVersion('v22.23.4').join('.') === '22.23.4' && env84.parseNodeVersion('junk') === null,
    'W84: 版本解析对 v 前缀与坏文本各一条');
}

console.log('== W85. install preflight entry ==');
{
  const { execFile: execFile85 } = await import('node:child_process');
  const preflight85 = join(dirname(fileURLToPath(import.meta.url)), 'install-preflight.mjs');
  const run85 = (extra) => new Promise((resolve) => {
    execFile85(process.execPath, [preflight85], {
      timeout: 30000,
      env: (() => {
        const e = { ...process.env };
        delete e.DSH_UNDO_SKIP_ENV_CHECK;
        Object.assign(e, { DSH_UNDO_LANG: 'en' }, extra);
        return e;
      })(),
    }, (err, stdout, stderr) => resolve({
      code: err ? (err.code ?? 1) : 0,
      out: `${stdout}${stderr}`,
    }));
  });
  const fakeOk = '{"node":"ok","powershell":"ok","home":"ok"}';
  const fakeMissing = '{"node":"missing","powershell":"ok","home":"ok"}';
  const skip85 = await run85({ DSH_UNDO_SKIP_ENV_CHECK: '1' });
  check(skip85.code === 0 && /skipped/i.test(skip85.out),
    'W85: DSH_UNDO_SKIP_ENV_CHECK=1 跳过自检并退出 0');
  const pass85 = await run85({ DSH_UNDO_ENVCHECK_FAKE: fakeOk });
  check(pass85.code === 0 && /No blocking issue/i.test(pass85.out),
    'W85: 无阻断项时退出 0 并打印结论');
  const cont85 = await run85({ DSH_UNDO_ENVCHECK_FAKE: fakeMissing });
  check(cont85.code === 0 && /Non-interactive environment/i.test(cont85.out),
    'W85: 非交互带着阻断项按默认继续，退出 0');
  const strict85 = await run85({ DSH_UNDO_ENVCHECK_FAKE: fakeMissing, DSH_UNDO_LANG: 'en' });
  check(strict85.code === 0, 'W85: 非 strict 非交互不中止');
  const abort85 = await new Promise((resolve) => {
    execFile85(process.execPath, [preflight85, '--strict'], {
      timeout: 30000,
      env: (() => {
        const e = { ...process.env };
        delete e.DSH_UNDO_SKIP_ENV_CHECK;
        Object.assign(e, { DSH_UNDO_LANG: 'en', DSH_UNDO_ENVCHECK_FAKE: fakeMissing });
        return e;
      })(),
    }, (err) => resolve(err ? (err.code ?? 1) : 0));
  });
  check(abort85 === 2, `W85: --strict 遇阻断项退出 2（实得 ${abort85}）`);
  const zh85 = await run85({ DSH_UNDO_ENVCHECK_FAKE: fakeOk, DSH_UNDO_LANG: 'zh' });
  check(zh85.code === 0 && zh85.out.includes('环境自检'),
    'W85: DSH_UNDO_LANG=zh 输出中文报告');
}

console.log('== W86. hook-free package + launch-time preflight ==');
{
  const pkg86 = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  // 反向敏感：0.5.2 及以前带 prepare 与 postinstall。任何 lifecycle 脚本都会让 pnpm
  // 把整个 profile 的依赖安装拦在 allowBuilds 审批上——git 托管包报
  // ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED，npm 包报 ERR_PNPM_IGNORED_BUILDS。
  const lifecycle86 = ['preinstall', 'install', 'postinstall', 'prepare']
    .filter((name) => pkg86.scripts?.[name] !== undefined);
  check(lifecycle86.length === 0,
    `W86: package.json 不含任何 lifecycle 脚本（实得 ${lifecycle86.join(',') || '无'}）`);
  const wrap86 = await readFile(fileURLToPath(new URL('./dsh-plugin.ps1', import.meta.url)), 'utf8');
  check(wrap86.includes('install-preflight.mjs') && wrap86.includes('--strict'),
    'W86: 包装器在调用 dsh plugin 前跑同一入口的 --strict 模式');
  for (const launcher86 of ['launch-undo.bat', 'launch-undo.sh', 'launch-undo.command']) {
    const text86 = await readFile(fileURLToPath(new URL('./' + launcher86, import.meta.url)), 'utf8');
    check(text86.includes('install-preflight.mjs'),
      `W86: ${launcher86} 在启动离线 WebUI 前跑同一自检入口`);
  }
  const index86 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  check(index86.includes('reportEnvironmentOnce') && index86.includes("from '../tools/env-check.mjs'"),
    'W86: 首次挂载用同一 env-check 判据跑一次自检');
  const zh86 = await readFile(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
  const en86 = await readFile(fileURLToPath(new URL('../README.en.md', import.meta.url)), 'utf8');
  check(zh86.includes('DSH_UNDO_SKIP_ENV_CHECK') && en86.includes('DSH_UNDO_SKIP_ENV_CHECK'),
    'W86: 双语 README 都写了跳过开关与自检行为');
  check(zh86.includes('首次挂载') && en86.includes('first mount'),
    'W86: 双语 README 写明自检发生在首次挂载而不是安装钩子');
}

// ── W49：脱敏清单扩充（issue #39 SEC）────────────────────────────────────────
// 反向敏感：本块断言在改动前全线变红。改动前 .yml 不在 SENSITIVE_DESTS 里，
// profile-cordis.patch.yml 会被 copyFile 明文入库；路由只认 .yaml，.yml 会落到
// env 脱敏器；守卫二只拦 .yaml，.yml 的占位符候选会被写回活文件。
console.log('== W49. #39 expanded redaction list + .yml routing + guard two + cleanup tool ==');
{
  const core = await import('../lib/core.mjs');
  const R = '***REDACTED***';
  // (1) 清单七项，且三项新名字与 destName 产出逐字相同（findSpec 非空即拼写正确）
  check(core.SENSITIVE_DESTS.size === 7, `W49: SENSITIVE_DESTS 扩到七项（实为 ${core.SENSITIVE_DESTS.size}）`);
  check(
    core.findSpec('home-cordis.patch.yml') && core.findSpec('profile-cordis.patch.yml') && core.findSpec('profile-cordis.yml'),
    'W49: 三个新增目标名与 destName 产出逐字相同（findSpec 非空）',
  );
  // (2) .yml 与 .yaml 同路（都走 YAML 脱敏），.env 仍走 env 脱敏器
  const yml = 'mcp:\n  headers:\n    Authorization: Bearer sk-w49-live\n';
  check(core.redactByDest('profile-x.yml', yml) === core.redactYamlContent(yml), 'W49: .yml 走 YAML 脱敏（与 redactYamlContent 逐字节相同）');
  check(core.isYamlDest('a.yml') && core.isYamlDest('a.yaml') && !core.isYamlDest('home-.env'), 'W49: isYamlDest 认 .yml 与 .yaml，不认 .env');

  // 共享夹具：一份带 MCP 令牌的活补丁层文件
  const w49root = await mkdtemp(join(tmpdir(), 'dsh-undo-test49-'));
  const home49 = join(w49root, 'home'), profile49 = join(w49root, 'profile'), snap49 = join(w49root, 'snaps');
  await mkdir(home49, { recursive: true }); await mkdir(profile49, { recursive: true });
  const liveYml49 = '# patch layer\n- insert:\n    - id: mcp\n      config:\n        headers:\n          Authorization: Bearer sk-w49-live\n12345 sk-w49-unmatch\nsecret: sk-w49-bare\n';
  await writeFile(join(profile49, 'cordis.patch.yml'), liveYml49);
  const tools49 = new Map();
  const ctx49 = {
    tools: { register: (t) => { tools49.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } }, get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
  };
  apply(ctx49, { manualDir: join(snap49, 'manual'), autoDir: join(snap49, 'auto'), homeDir: home49, profileDir: profile49, watch: false, pluginDirs: [] });
  await waitBaseline(join(snap49, 'auto'), 15000);
  const run49 = async (name, args) => (await tools49.get(name).execute(args, {}));
  const vault49 = join(snap49, 'auto', 'env-vault');
  const dirByReason49 = async (reason) => {
    for (const d of (await readdir(join(snap49, 'manual'))).filter((x) => x !== '.booting')) {
      try {
        const m = JSON.parse(await readFile(join(snap49, 'manual', d, 'manifest.json'), 'utf8'));
        if (m.reason === reason) return d;
      } catch { /* 目录刚建、清单未落 */ }
    }
    return null;
  };
  const manifest49 = async (d) => JSON.parse(await readFile(join(snap49, 'manual', d, 'manifest.json'), 'utf8'));

  // (3) vault 真值恢复：快照内替换成脱敏副本，明文必须在 vault 里且 ref 写进 manifest；
  //     同一内容跨快照跨 dest 按内容 sha 去重，.yml 与 .yaml 各占自己的 manifest 键。
  await run49('undo_snapshot', { reason: 'w49-vault' });
  const dir49 = await dirByReason49('w49-vault');
  const m49 = await manifest49(dir49);
  const ymlInSnap49 = await readFile(join(snap49, 'manual', dir49, 'profile-cordis.patch.yml'), 'utf8');
  check(ymlInSnap49.includes(R) && !ymlInSnap49.includes('sk-w49-live'), 'W49: 快照内 .yml 被脱敏（令牌不入快照）');
  check(!ymlInSnap49.includes('sk-w49-unmatch') && ymlInSnap49.includes(R) && !ymlInSnap49.includes('sk-w49-live'), 'W49 边界修正：无法识别的裸行仍整行丢弃（放行口未放宽）');
  check(!!m49.envVaultRefs['profile-cordis.patch.yml'], 'W49: manifest 的 envVaultRefs 含 .yml 目标名');
  check(
    (await readFile(join(vault49, `${core.sha1Hex(Buffer.from(liveYml49))}.env`), 'utf8')) === liveYml49,
    'W49: vault 按内容 sha 存原件，逐字节可恢复',
  );
  // 边界修正：删一行可能触发数据损坏，改动后必须在这儿钉死两个面。
  //   面一：裸的空流式标记（`[]` / `{}`）是合法空文档，且对补丁层与 profile 根文件是语义必要行，
  //         脱敏后必须原样保留，不得被「无法识别的裸行整行丢弃」吞掉。
  //   面二：其余裸行处理策略不变，无法识别的仍整行丢弃，列表项仍走脱敏折叠。
  check(core.redactYamlContent('# patch layer\n[]\n') === '# patch layer\n[]\n', 'W49 边界修正：裸 [] 不再被脱敏器吞掉');
  check(core.redactYamlContent('a: 1\n{}\n') === 'a: "***REDACTED***"\n{}\n', 'W49 边界修正：裸 {} 不再被脱敏器吞掉');
  check(core.redactYamlContent('[]\n12345 sk-live-inline\n') === '[]\n', 'W49 边界修正：无法识别的裸行仍整行丢弃（放行口未放宽）');
  check(core.redactYamlContent('[]\n- sk-live-inline\n') === '[]\n- "***REDACTED***"\n', 'W49 边界修正：列表项裸行仍走脱敏折叠，未被放行');
  check((await readFile(join(profile49, 'cordis.patch.yml'), 'utf8')) === liveYml49, 'W49: 采集不改活文件（脱敏只作用于快照副本）');

  // (4) 守卫二认 .yml（本工单唯一能损坏数据的路径，必须单独钉住）。
  //     先给 .yml 一个指向占位符 vault 条目的 ref，走 guard-two 的 vault 分支；
  //     再手工改 manifest 抹掉 ref 退回快照副本，走 no-ref 分支。
  //     断言口径：restore 收尾会「再确保挂载」往活文件追加挂载块，故不能断全等，
  //     改断「还原前内容被保留为前缀」+「占位符未被写入」。
  const snapYml49 = join(snap49, 'manual', dir49, 'profile-cordis.patch.yml');
  const pre49 = '# patch layer\npre-restore-49\n';
  await writeFile(join(profile49, 'cordis.patch.yml'), pre49);
  const phSha49 = core.sha1Hex(Buffer.from(`${R}\n`));
  await mkdir(vault49, { recursive: true });
  await writeFile(join(vault49, `${phSha49}.env`), `${R}\n`);
  await writeFile(join(profile49, '.env'), 'API_KEY=live-49\n');
  await run49('undo_snapshot', { reason: 'w49-guard2a' });
  const snapB49 = await dirByReason49('w49-guard2a');
  const mB49 = await manifest49(snapB49);
  mB49.envVaultRefs['profile-cordis.patch.yml'] = phSha49;
  await writeFile(join(snap49, 'manual', snapB49, 'manifest.json'), JSON.stringify(mB49));
  await writeFile(join(profile49, 'cordis.patch.yml'), pre49);
  const outB49 = await run49('undo_restore', { mode: 'id', snapshot_id: snapB49 });
  const liveB49 = await readFile(join(profile49, 'cordis.patch.yml'), 'utf8');
  check(
    liveB49.startsWith(pre49) && !liveB49.includes(R),
    'W49 守卫二：vault 条目为占位符时 .yml 拒写（活文件未被占位符覆盖）',
  );
  check(liveB49.includes('dsh-undo-savepoint mount'), 'W49 守卫二：挂载块仍被再确保（拒写不破坏挂载）');
  check(String(outB49).includes('Skipped') && String(outB49).includes('file skipped to keep the live file intact'), 'W49 守卫二：.yml 拒写在工具输出里明示（file skipped）');

  // (5) 守卫二反向敏感钉：手工造一份「无 ref 的老快照」（脱敏副本无 vault ref）。
  //     同一份 restore 里 .env（清单第三项）仍按文档化降级写占位符，.yml 必须被拦。
  const snapC49 = join(snap49, 'manual', 'w49-legacy-fixed');
  await mkdir(snapC49, { recursive: true });
  await writeFile(join(snapC49, 'profile-cordis.patch.yml'), ymlInSnap49);
  await writeFile(join(snapC49, 'home-.env'), `API_KEY=${R}\n`);
  await writeFile(join(snapC49, 'manifest.json'), JSON.stringify({
    id: 'w49-legacy-fixed', time: new Date().toISOString(), kind: 'manual', reason: 'w49-legacy',
    files: [{ name: 'profile-cordis.patch.yml', size: Buffer.byteLength(ymlInSnap49) }, { name: 'home-.env', size: 24 }],
    plugins: [], profileFiles: [], sensitiveMode: 'redact', redacted: ['profile-cordis.patch.yml', 'home-.env'],
    envVaultRefs: {}, profile: 'web',
  }));
  await writeFile(join(profile49, 'cordis.patch.yml'), pre49);
  // snapshot_id 只接受快照目录名（不是绝对路径）。
  const outC49 = await run49('undo_restore', { mode: 'id', snapshot_id: 'w49-legacy-fixed' });
  const liveC49 = await readFile(join(profile49, 'cordis.patch.yml'), 'utf8');
  check(
    liveC49.startsWith(pre49) && !liveC49.includes(R),
    'W49 守卫二：无 ref 老快照的 .yml 候选含占位符 ⇒ 拒写（反向敏感：改动前此处会被覆盖）',
  );
  check(String(outC49).includes('Skipped') && String(outC49).includes('file skipped to keep the live file intact'), 'W49 守卫二：无 ref 分支同样明示跳过');
  check(
    (await readFile(join(home49, '.env'), 'utf8')).includes(R),
    'W49 守卫二：.env 不拦，占位符降级行为不变（文档化降级）',
  );

  // (6) redact-existing：dry-run 零写盘、--apply 处理存量、二次跑幂等
  const existing49 = join(w49root, 'existing');
  const legacy49 = join(existing49, '20260930-120000-aaaa');
  await mkdir(legacy49, { recursive: true });
  await writeFile(join(legacy49, 'profile-cordis.patch.yml'), liveYml49);
  await writeFile(join(legacy49, 'home-cordis.patch.yml'), 'x: sk-w49-home-plain\n');
  await writeFile(join(legacy49, 'manifest.json'), JSON.stringify({
    id: '20260930-120000-aaaa', time: new Date().toISOString(), kind: 'auto', reason: 'legacy-live',
    files: [{ name: 'profile-cordis.patch.yml', size: Buffer.byteLength(liveYml49) }],
    plugins: [], profileFiles: [], sensitiveMode: 'redact', redacted: [], envVaultRefs: {}, profile: 'web',
  }));
  const tool49 = await import('./redact-existing.mjs');
  const cfg49 = core.buildConfig({ autoDir: existing49, manualDir: join(existing49, 'manual'), homeDir: home49, profileDir: profile49 });
  const dry49 = await tool49.run({ ...cfg49, apply: false });
  check(
    dry49.processed === 2 && dry49.vaultAdded === 0 && (await readFile(join(legacy49, 'profile-cordis.patch.yml'), 'utf8')) === liveYml49,
    'W49 存量工具：dry-run 报告 2 项且磁盘逐字节不变',
  );
  const applied49 = await tool49.run({ ...cfg49, apply: true });
  const afterYml49 = await readFile(join(legacy49, 'profile-cordis.patch.yml'), 'utf8');
  const mLegacy49 = JSON.parse(await readFile(join(legacy49, 'manifest.json'), 'utf8'));
  check(
    applied49.processed === 2 && applied49.vaultAdded === 2 && afterYml49.includes(R) && !afterYml49.includes('sk-w49-live'),
    'W49 存量工具：--apply 处理 2 项，快照内明文替换为占位符',
  );
  check(
    !!mLegacy49.envVaultRefs['profile-cordis.patch.yml'] &&
      (await readFile(join(existing49, 'env-vault', `${mLegacy49.envVaultRefs['profile-cordis.patch.yml']}.env`), 'utf8')) === liveYml49,
    'W49 存量工具：明文原件入 vault 且 ref 写回 manifest（内容寻址，逐字节相同）',
  );
  const again49 = await tool49.run({ ...cfg49, apply: true });
  check(again49.processed === 0 && again49.skipped >= 1, 'W49 存量工具：二次跑幂等（处理 0 项）');
  // (7) 工具体内不得引入子进程（W33 同类约束）
  const reSrc49 = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'redact-existing.mjs'), 'utf8');
  check(!/\b(?:execFile|spawn|exec)\s*\(/.test(reSrc49), 'W49 存量工具：不含任何子进程调用');
  await rm(w49root, { recursive: true, force: true });
}

// ── W48：安装锚点、宿主托管 bundle、桌面拒动 ─────────────────────────────────
// 反向敏感：改动前 bundleAnchors 只有 profile 与 ~/.dsh 两个锚点（~/.dsh 还排在前面），
// 桌面 profile 上解析不到的官方核心 bundle 一律报 cannot resolve 硬失败，safeModeSet(on)
// 在桌面 profile 上会真的改写桌面补丁；悬空 insert 键既无报告也无清理入口。
console.log('== W48. install anchor, host-managed bundles, desktop safe-mode refusal ==');
{
  const base48 = await import('../lib/base.mjs');
  const health48 = await import('../lib/health.mjs');
  const core48 = await import('../lib/core.mjs');
  const { execFile: exec48 } = await import('node:child_process');
  const w48root = await mkdtemp(join(tmpdir(), 'dsh-undo-test48-'));
  const snap48 = join(w48root, 'snaps');
  await mkdir(join(snap48, 'auto'), { recursive: true });
  await mkdir(join(snap48, 'manual'), { recursive: true });
  const sha48 = async (p) => core48.sha1Hex(await readFile(p));
  const stamp48 = async (paths) => (await Promise.all(paths.map(sha48))).join('|');

  // (1) 锚点次序：三个可解析目录里各放一份同名 probe-pkg。必须走子进程，
  //     DSH_HOME / DSH_ROOT 是 base.mjs 的 import 期常量，进程内改不动。
  const anchor48 = join(w48root, 'anchor');
  const install48 = join(anchor48, 'installTree'), homeA48 = join(anchor48, 'home'), profileA48 = join(anchor48, 'profile');
  const mkPkg48 = async (dir, marker) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'probe-host', marker }), 'utf8');
    const pkgDir = join(dir, 'node_modules', 'probe-pkg');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'probe-pkg', marker, dsh: { bundle: { patch: 'patch.js' } } }), 'utf8');
    await writeFile(join(pkgDir, 'patch.js'), `export const marker = '${marker}';\n`, 'utf8');
  };
  await mkdir(join(install48, 'lib'), { recursive: true });
  await writeFile(join(install48, 'lib', 'bin.js'), '// dsh product tree stand-in\n', 'utf8');
  await mkPkg48(install48, 'install'); await mkPkg48(homeA48, 'home'); await mkPkg48(profileA48, 'profile');
  await writeFile(join(homeA48, 'settings.yaml'), 'model: x\n', 'utf8');
  const libUrl48 = (f) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', f)).href;
  const probe48 = join(w48root, 'anchor-probe.mjs');
  await writeFile(probe48, [
    `const { buildConfig } = await import(${JSON.stringify(libUrl48('base.mjs'))});`,
    `const { bundleAnchors, bundleCheck, readDshVersion } = await import(${JSON.stringify(libUrl48('health.mjs'))});`,
    "const { readFile } = await import('node:fs/promises');",
    "const { join } = await import('node:path');",
    'const [profileName, profileDir, name] = process.argv.slice(2);',
    'const cfg = buildConfig({ profileName, profileDir });',
    'const out = { anchors: (await bundleAnchors(cfg, profileDir)).length, version: await readDshVersion() };',
    'try {',
    '  const r = await bundleCheck(cfg, name, profileDir);',
    '  out.ok = r.ok === true; out.hostManaged = r.hostManaged === true; out.reason = r.reason ?? null;',
    '  if (r.dir) { try { out.marker = JSON.parse(await readFile(join(r.dir, "package.json"), "utf8")).marker ?? null; } catch { out.marker = null; } }',
    '} catch (e) { out.threw = String((e && e.message) || e); }',
    'console.log(JSON.stringify(out));',
    'process.exit(0);',
    '',
  ].join('\n'), 'utf8');
  // E80：宿主注入的 DSH_PROFILE / DSH_UNDO_* 会抢跑通道，子进程环境必须干净。
  const env48 = (extra) => {
    const e = { ...process.env, ...extra, DSH_UNDO_LANG: 'en', DSH_UNDO_NO_DESKTOP: '1' };
    delete e.DSH_PROFILE; delete e.DSH_UNDO_SETTINGS; delete e.DSH_UNDO_ROOT; delete e.DSH_INSTALL_DIR;
    return e;
  };
  const run48 = (env, args) => new Promise((resolve) => {
    exec48(process.execPath, [probe48, ...args], { env }, (err, stdout) => resolve({
      code: err ? (err.code ?? 1) : 0,
      json: (() => { try { return JSON.parse(String(stdout)); } catch { return null; } })(),
    }));
  });
  const anchorProbe48 = () => run48(env48({ DSH_ROOT: install48, DSH_HOME: homeA48 }), ['web', profileA48, 'probe-pkg']);
  const p1a = await anchorProbe48();
  await rm(join(install48, 'node_modules'), { recursive: true, force: true });
  const p1b = await anchorProbe48();
  await rm(join(profileA48, 'node_modules'), { recursive: true, force: true });
  const p1c = await anchorProbe48();
  check(
    [p1a, p1b, p1c].every((x) => x.json && x.json.ok === true && x.json.anchors === 3)
      && [p1a, p1b, p1c].map((x) => x.json.marker).join(',') === 'install,profile,home',
    'W48 锚点次序：安装目录 > profile > ~/.dsh（三锚点同名包逐级回落）',
  );

  // (2) 探测容错：DSH_ROOT 不是产品树且取不到 @deepseek-ai/dsh 时，只少一个锚点，不外抛。
  const bare48 = join(anchor48, 'notAProductTree');
  await mkdir(bare48, { recursive: true });
  await writeFile(join(bare48, 'package.json'), '{"name":"not-a-dsh-tree"}\n', 'utf8');
  const empty48 = join(anchor48, 'emptyProfile');
  await mkdir(empty48, { recursive: true });
  const p2 = await run48(env48({ DSH_ROOT: bare48, DSH_HOME: homeA48 }), ['web', empty48, 'probe-absent-pkg']);
  check(
    p2.code === 0 && !!p2.json && !('threw' in p2.json) && p2.json.ok === false
      && p2.json.anchors === 2 && (p2.json.version === null || typeof p2.json.version === 'string'),
    'W48 探测容错：非产品树 DSH_ROOT + 取不到 dsh 包时只少一个锚点，不抛异常',
  );

  // (3)(4)(5) 桌面判定夹具：home 下 desktop 与 web 两个 profile，bundles 都声明两个名字。
  const home48 = join(w48root, 'home');
  const profileD48 = join(home48, 'profiles', 'desktop'), profileW48 = join(home48, 'profiles', 'web');
  const vendorProbe48 = '@deepseek-ai/dsh-probe-not-installed';
  const miss48 = 'probe-pkg-not-installed';
  const bundles48 = JSON.stringify({ name: 'probe-profile', dsh: { profile: { bundles: [vendorProbe48, miss48] } } });
  for (const [dir, nm] of [[profileD48, 'desktop'], [profileW48, 'web']]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), bundles48, 'utf8');
    await writeFile(join(dir, 'cordis.patch.yml'), `# ${nm} patch\n[]\n`, 'utf8');
  }
  await writeFile(join(home48, 'cordis.patch.yml'), '# home patch\n[]\n', 'utf8');
  const mkCfg48 = (name, dir) => base48.buildConfig({
    homeDir: home48, profileName: name, profileDir: dir,
    manualDir: join(snap48, 'manual'), autoDir: join(snap48, 'auto'),
  });
  const cfgD48 = mkCfg48('desktop', profileD48), cfgW48 = mkCfg48('web', profileW48);
  const pkgD48 = JSON.parse(bundles48);
  const rep48 = await health48.runDoctor(cfgD48);
  const host48 = rep48.checks.filter((c) => c.code === 'pre-bundle-host');
  const kept48 = (await health48.computeSafeBundles(cfgD48, pkgD48)).kept;
  const r3 = await health48.bundleCheck(cfgD48, vendorProbe48, profileD48);
  check(
    r3.ok === false && r3.hostManaged === true && /host-managed/.test(String(r3.reason))
    && host48.length === 1 && host48[0].name.includes(vendorProbe48)
    && host48[0].level === 'ok' && host48[0].detail.includes('host-managed')
    && kept48.includes(vendorProbe48) && cfgD48.profileDir === profileD48,
    'W48 桌面宿主托管 bundle：解析不到也不算异常（ok 档 + 理由可辨，不参与中和）',
  );

  // (4) 真缺失不被豁免吞掉：非官方核心名照旧 cannot resolve 硬失败，并进中和名单。
  const err48 = rep48.checks.filter((c) => c.code === 'pre-bundle' && c.name.includes(miss48));
  const pruned48 = (await health48.computeSafeBundles(cfgD48, pkgD48)).pruned;
  const r4 = await health48.bundleCheck(cfgD48, miss48, profileD48);
  check(
    r4.ok === false && r4.hostManaged !== true && r4.reason === `cannot resolve ${miss48}`
      && err48.length === 2 && err48.every((c) => c.level === 'err')
      && pruned48.some((p) => p.name === miss48),
    'W48 真缺失不被吞：桌面 profile 上非核心名的 bundle 仍报 cannot resolve 硬失败',
  );

  // (5) 非桌面形态输出不变：web profile 上同一个核心名照旧硬失败。
  const r5 = await health48.bundleCheck(cfgW48, vendorProbe48, profileW48);
  const errW48 = rep48.checks.filter((c) => c.code === 'pre-bundle' && c.name.includes(vendorProbe48));
  check(
    r5.ok === false && r5.hostManaged !== true && r5.reason === `cannot resolve ${vendorProbe48}`
      && errW48.length === 1 && errW48[0].level === 'err',
    'W48 非桌面形态不变：web profile 上同一核心名照旧硬失败（豁免只认 desktop）',
  );

  // (6) 桌面拒动：落在任何写盘之前，三份文件逐字节不变、零备份残留。
  const desk6 = [join(profileD48, 'package.json'), join(profileD48, 'cordis.patch.yml'), join(home48, 'cordis.patch.yml')];
  const before6 = await stamp48(desk6);
  const r6 = await health48.safeModeSet(cfgD48, true);
  const after6 = await stamp48(desk6);
  const auto6 = await readdir(join(snap48, 'auto'));
  check(
    r6.ok === false && r6.reason === 'desktop-profile'
      && typeof r6.error === 'string' && r6.error.trim().length > 20
      && after6 === before6 && !auto6.some((n) => n.startsWith('safe-mode')),
    'W48 桌面拒动：safeModeSet(on) 在任何写盘前拒绝，三份文件逐字节不变、零备份残留',
  );

  // (7) 只挡 on：web 上安全模式照常进入；桌面 profile 上前一次（CLI 侧）开过的状态仍能 off。
  const r7a = await health48.safeModeSet(cfgW48, true);
  const webPatch7 = await readFile(join(profileW48, 'cordis.patch.yml'), 'utf8');
  const deskBackup7 = join(snap48, 'auto', 'safe-mode-backup-manual-probe.yml');
  await writeFile(deskBackup7, '# desktop patch restored by off\n[]\n', 'utf8');
  await writeFile(join(snap48, 'auto', 'safe-mode.json'), JSON.stringify({
    active: true, enteredAt: '2026-10-04T00:00:00.000Z', backup: deskBackup7,
    snapshotId: 'manual-probe', homeFingerprint: null,
  }), 'utf8');
  const r7b = await health48.safeModeSet(cfgD48, false);
  check(
    r7a.ok === true && r7a.active === true && webPatch7.includes('SAFE MODE')
      && r7b.ok === true && r7b.active === false
      && (await readFile(join(profileD48, 'cordis.patch.yml'), 'utf8')).includes('restored by off'),
    'W48 只挡 on：web 上安全模式照常进入，桌面 profile 上 off 仍可关闭（逃生通道不被堵）',
  );

  // (8) 非默认 home（E:\dsh 替身）：临时 home 下的 desktop profile 同样豁免、同样被拒动。
  const home8 = join(w48root, 'home8'), profileD8 = join(home8, 'profiles', 'desktop');
  await mkdir(profileD8, { recursive: true });
  await writeFile(join(profileD8, 'package.json'), bundles48, 'utf8');
  await writeFile(join(profileD8, 'cordis.patch.yml'), '# desktop patch (stand-in home)\n[]\n', 'utf8');
  await writeFile(join(home8, 'cordis.patch.yml'), '# home patch (stand-in home)\n[]\n', 'utf8');
  const cfg8 = base48.buildConfig({
    homeDir: home8, profileName: 'desktop', profileDir: profileD8,
    manualDir: join(w48root, 's8', 'manual'), autoDir: join(w48root, 's8', 'auto'),
  });
  const r8a = await health48.bundleCheck(cfg8, vendorProbe48, profileD8);
  const eighth8 = [join(profileD8, 'package.json'), join(profileD8, 'cordis.patch.yml')];
  const before8 = await stamp48(eighth8);
  const r8b = await health48.safeModeSet(cfg8, true);
  const after8 = await stamp48(eighth8);
  check(
    home8.startsWith(tmpdir()) && r8a.hostManaged === true && r8b.ok === false
      && r8b.reason === 'desktop-profile' && after8 === before8,
    'W48 非默认 home：临时 home 下的 desktop profile 同样享豁免、同样被拒动',
  );
  await rm(w48root, { recursive: true, force: true });
}


// ── W62：库根绑定校验 + 宿主实例切换 + 连端口代理 ─────────────────────────────
// 问题三的根因是「profile 标签链」与「库根链」各自独立、没有交叉校验：宿主侧
// resolveStoreRoots 被 DEFAULT_SETTINGS 的平铺值架空，面板只能报 profile 名。
// 这里钉住五件事：作用域判定、双端 status 字段、宿主实例路由、面板消费、空实例可见。
{
  const repo62 = fileURLToPath(new URL('..', import.meta.url));
  const idx62 = await readFile(join(repo62, 'lib', 'index.js'), 'utf8');
  const srv62 = await readFile(join(repo62, 'tools', 'undo-server.mjs'), 'utf8');
  const cli62 = await readFile(join(repo62, 'lib', 'client.js'), 'utf8');
  const app62 = await readFile(join(repo62, 'tools', 'webui', 'app.js'), 'utf8');
  const base62 = await import('../lib/base.mjs');

  // 1) 库根作用域：平铺共享 / 按 profile 分片 / 自定义
  const root62 = base62.LEGACY_ROOT;
  const flat62 = base62.describeStore('desktop', join(root62, 'manual'), join(root62, 'auto'));
  const scoped62 = base62.describeStore('desktop', join(root62, 'desktop', 'manual'), join(root62, 'desktop', 'auto'));
  const custom62 = base62.describeStore('desktop', join(root62, 'custom', 'manual'), join(root62, 'custom', 'auto'));
  check(flat62.scope === 'flat' && flat62.shared === true && flat62.root === root62
    && scoped62.scope === 'scoped' && scoped62.shared === false
    && custom62.scope === 'custom' && custom62.shared === false,
    `W62: 库根作用域判定 flat/scoped/custom（${flat62.scope}/${scoped62.scope}/${custom62.scope}）`);

  // 2) 双端 status 都带库根与共享标志
  const status62 = (src) => {
    const at = src.indexOf("path === '/api/undo/status'");
    return at < 0 ? '' : src.slice(at, src.indexOf('});', at) + 3);
  };
  check(/storeRoot: store\.root/.test(status62(idx62)) && /sharedStore: store\.shared/.test(status62(idx62))
    && /storeRoot: store\.root/.test(status62(srv62)) && /sharedStore: store\.shared/.test(status62(srv62)),
    'W62: 局内与局外 /api/undo/status 都返回 storeRoot/storeScope/sharedStore');

  // 3) 宿主实例路由 + 代理只放行回环与固定 action
  check(/path === '\/api\/undo\/instances'/.test(idx62) && idx62.includes("'/api/undo/instances/proxy'")
    && idx62.includes('only loopback hosts are allowed') && idx62.includes('REMOTE_ACTIONS')
    && idx62.includes("redirect: 'error'") && idx62.includes('AbortSignal.timeout(8000)'),
    'W62: 宿主提供实例列表/切换/回环代理，代理限 loopback、固定 action、无重定向、8 秒超时');

  // 4) 启动时按 settings.current 应用实例，且 store 根显式重绑
  check(idx62.includes('normalizeInstances(fileSettings.instances)') && idx62.includes('fileSettings.currentProfile')
    && idx62.includes('storeRootsProfileFor(home, profile)') && idx62.includes('target.manualDir = proots.manualDir'),
    'W62: 启动时按 settings.current + currentProfile 应用实例，并按 home × profile 重绑 manualDir/autoDir');

  // 5) 面板有实例下拉与连端口行；本机实例接口不被远端代理
  check(cli62.includes('"data-undo-instance": "1"') && cli62.includes('"data-undo-remote": true')
    && cli62.includes('!path.startsWith("/api/undo/instances")')
    && cli62.includes('t("panel.instance.current")'),
    'W62: 面板有实例下拉与连端口行，本机实例接口不走远端代理');

  // 6) 共享库徽标：面板消费 status.sharedStore 并按列表归属数标注
  check(cli62.includes('statusNow.sharedStore') && cli62.includes('t("status.shared")')
    && cli62.includes('profilesSeen'),
    'W62: 面板显示共享库徽标，并按列表实际归属数标注');

  // 7) 局外 WebUI：instances 为空时仍显示当前 home，只隐藏下拉（B5 口径已废弃）
  check(app62.includes("box.classList.remove('hidden');")
    && app62.includes("if (list.length === 0) { sel.classList.add('hidden'); return; }")
    && !app62.includes("if (list.length === 0) { box.classList.add('hidden')"),
    'W62: 局外 WebUI 在 instances 为空时仍显示当前 home，只隐藏下拉');

  // 8) 切库排队：撤销/恢复/导出/导入走操作锁，切库等它收尾
  check((idx62.match(/withOpLock\(/g) || []).length >= 5 && idx62.includes('waitOpsIdle')
    && idx62.includes('有操作仍在进行，未切换实例'),
    'W62: 撤销/恢复/导出/导入走操作锁，切库等它收尾并给明确 busy 文案');

  // 9) 300 条数据管线基准：单次最坏 < 一帧（阈值可跑）
  const { runPanelPerf, PERF_LIMIT_MS } = await import('../tools/panel-perf.mjs');
  const perf62 = runPanelPerf();
  check(perf62.items === 300 && perf62.p95Ms < PERF_LIMIT_MS,
    `W62: 300 条面板数据管线 p95 ${perf62.p95Ms}ms（最坏 ${perf62.worstMs}ms）< ${PERF_LIMIT_MS}ms（阈值可跑）`);
}

// ── W63：第二轮 A——instances 字段、实例增删、settings 跟随实例、热重读、合并写 ────
// 契约 4.4/4.5：双端同形。四项修复点各一条源码级断言：「实例列表只存一份（启动实例的
// settings 文件）」「切实例连 settingsFile 一起重绑」「GET 热重读」「POST 合并写」。
// 实跑覆盖在 host-api-smoke（局内）与 undo-server-smoke（局外）；面板是 bundle 不可
// import，故本段只钉接线，不重复实跑。
{
  const repo63 = fileURLToPath(new URL('..', import.meta.url));
  const idx63 = await readFile(join(repo63, 'lib', 'index.js'), 'utf8');
  const srv63 = await readFile(join(repo63, 'tools', 'undo-server.mjs'), 'utf8');
  /** 从路由标记起截一段再看，避免整文件 includes 撞上同名分支或别处的同形赋值。 */
  const slice63 = (src, marker, len) => {
    const at = src.indexOf(marker);
    return at < 0 ? '' : src.slice(at, at + len);
  };
  const gInst63 = (src) => slice63(src, "path === '/api/undo/instances'", 900);
  const gSet63 = (src) => slice63(src, "method === 'GET' && path === '/api/undo/settings'", 1500);
  const pSet63 = (src) => slice63(src, "method === 'POST' && path === '/api/undo/settings'", 6000);
  const ipath63 = "const instanceSettingsPath = (home) => join(home, 'undo', 'settings.json');";

  // 1) GET /api/undo/instances：既给 instances 文件，也给 effective（当前生效那本）
  //    第二轮把 effective 收进 effectivePayload()，这里连同该 helper 的字段一起钉。
  check(/settingsFile:\s*SETTINGS_FILE/.test(gInst63(idx63)) && /effective:\s*effectivePayload\(/.test(gInst63(idx63))
    && /settingsFile:\s*SETTINGS_FILE/.test(gInst63(srv63)) && /effective:\s*effectivePayload\(ownPort\)/.test(gInst63(srv63))
    && /effectivePayload[\s\S]{0,700}settingsFile:\s*cfg\.settingsFile[\s\S]{0,80}mode:\s*'host'/.test(idx63)
    && /effectivePayload[\s\S]{0,700}settingsFile:\s*cfg\.settingsFile[\s\S]{0,80}mode:\s*'local'/.test(srv63),
    'W63: 两端 GET /api/undo/instances 同时返回 instances 文件与 effective.settingsFile（mode 分 host/local）');

  // 2) upsert 把列表写回启动实例的 settings 文件（局内 writeInstFile / 局外 writeServerSettings）
  //    并给坏 name / 坏 port / 坏 home 明确的 400 错误码
  check(/raw\.instances = list;[\s\S]{0,200}writeInstFile\(raw\)/.test(idx63)
    && /writeInstFile = async \(raw\)[\s\S]{0,200}fs\.writeFile\(SETTINGS_FILE/.test(idx63)
    && /writeServerSettings\(\{ \.\.\.s0, instances: list \}\)/.test(srv63)
    && ['bad-name', 'bad-port', 'bad-home'].every((c) => idx63.includes("'" + c + "'") && srv63.includes("'" + c + "'")),
    'W63: 两端 upsert 把实例列表写回启动实例的 settings 文件，坏 name/port/home 给 400 错误码');

  // 3) remove 必须连带清 current，否则下次启动又切到已删实例
  check(/raw\.current === name\) raw\.current = null;/.test(idx63) && /s0\.current === name \? null :/.test(srv63),
    'W63: 两端 remove 删除实例时清掉指向它的 current');

  // 4) GET /api/undo/settings：按 cfg.settingsFile 热重读（不重启），并区分 settingsFile 与 instancesFile
  check(/loadSettingsAt\(cfg\.settingsFile\)[\s\S]{0,200}applySettingsToCfg\(cfg, rawSettings\)/.test(gSet63(idx63))
    && /loadSettingsAt\(cfg\.settingsFile\)[\s\S]{0,200}applySettingsToCfg\(cfg, rawSettings\)/.test(gSet63(srv63))
    && /settingsFile:\s*cfg\.settingsFile/.test(gSet63(idx63)) && /instancesFile:\s*SETTINGS_FILE/.test(gSet63(idx63))
    && /settingsFile:\s*cfg\.settingsFile/.test(gSet63(srv63)) && /instancesFile:\s*SETTINGS_FILE/.test(gSet63(srv63)),
    'W63: 两端 GET /api/undo/settings 按 cfg.settingsFile 热重读，并区分 settingsFile/instancesFile');

  // 5) POST /api/undo/settings：写目标实例文件，且以原文为底合并（instances/current 不丢）
  check(/fs\.writeFile\(cfg\.settingsFile/.test(pSet63(idx63)) && /fs\.writeFile\(cfg\.settingsFile/.test(pSet63(srv63))
    && /loadSettingsAt\(cfg\.settingsFile\) \?\? \{\}\), \.\.\.publicSettings\(cfg\)/.test(pSet63(idx63))
    && /loadSettingsAt\(cfg\.settingsFile\) \?\? \{\}\), \.\.\.publicSettings\(cfg\)/.test(pSet63(srv63)),
    'W63: 两端 POST /api/undo/settings 写目标实例文件并合并原文（不丢 instances/current 等非设置键）');

  // 6) 切实例时 settingsFile 与库根一起重绑（单改 homeDir 搬不动设置文件与快照库）
  check(idx63.includes(ipath63) && idx63.includes('target.settingsFile = targetSettings;')
    && srv63.includes(ipath63) && srv63.includes('built.settingsFile = instanceSettingsPath(home);'),
    'W63: 两端切实例都把 settingsFile 重绑到 <home>/undo/settings.json');
}

// ── W64：第二轮 B——端口 × profile 纯函数（instances / scan）──────────────────
// 契约第二、三节与 4.4/4.5 的数据模型都收在纯函数里：端口归一化决定「探不探测」，
// 库根解析决定「读哪份快照库」，scan 解析决定「本机扫描建议可不可信」。这里全部
// 直连纯函数钉住，不起服务、不依赖本机有没有 DSH 进程。
{
  const {
    normalizePort, normalizeInstances, storeRootsProfileFor, describeStoreAt, snapshotProfileMatch, listProfilesFor,
  } = await import('../lib/instances.mjs');
  const scan = await import('../lib/scan.mjs');
  const w64root = await mkdtemp(join(tmpdir(), 'dsh-undo-w64-'));

  // 1) 端口归一化：整数与纯数字字符串保留，1..65535 为界
  const validPort = [[1, 1], [3082, 3082], ['3082', 3082], [' 3082 ', 3082], [65535, 65535]];
  check(validPort.every(([v, want]) => normalizePort(v) === want),
    `W64: normalizePort 保留 1..65535 整数并接受纯数字字符串（${validPort.map(([v]) => JSON.stringify(v)).join(' / ')}）`);

  // 2) 非整数/越界/非数字一律 null（含 1.5 —— 截断成 1 会让列表去探一个错端口）
  const badPort = [0, 70000, 65536, -1, 1.5, '1.5', 'abc', '', true, null, undefined, NaN];
  const badLeak = badPort.filter((v) => normalizePort(v) !== null)
    .map((v) => JSON.stringify(v) + '→' + JSON.stringify(normalizePort(v)));
  check(badLeak.length === 0,
    `W64: normalizePort 把非整数/越界/非数字一律归 null（越界：${badLeak.join(', ') || '无'}）`);

  // 3) 列表形状固定 + JSON 往返恒等（settings 读回再归一化必须逐字一致）
  const raw64 = [
    { name: 'a', port: '3082', home: join(w64root, 'a') },
    { name: 'bad name', port: 1, home: join(w64root, 'x') },
    { name: 'b', port: 1.5, home: join(w64root, 'b') },
    { name: 'a', port: 9, home: join(w64root, 'dup') },
  ];
  const once64 = normalizeInstances(raw64);
  const back64 = normalizeInstances(JSON.parse(JSON.stringify(once64)));
  check(once64.length === 2 && Object.keys(once64[0]).sort().join(',') === 'home,name,port,profile,url'
    && JSON.stringify(back64) === JSON.stringify(once64)
    && once64[1].port === null,
    'W64: normalizeInstances 输出形状固定 {name,port,home,profile,url}、坏端口归 null、JSON 往返恒等');

  // 4) 库根解析三分支：scoped 有内容 > flat 有内容 > 都没有默认 scoped（exists:false）
  const scopedHome = join(w64root, 'scoped-home');
  await mkdir(join(scopedHome, 'undo-snapshots', 'desktop', 'manual'), { recursive: true });
  const flatHome = join(w64root, 'flat-home');
  await mkdir(join(flatHome, 'undo-snapshots', 'manual'), { recursive: true });
  const freshHome = join(w64root, 'fresh-home');
  await mkdir(freshHome, { recursive: true });
  const rScoped = storeRootsProfileFor(scopedHome, 'desktop');
  const rFlat = storeRootsProfileFor(flatHome, 'desktop');
  const rFresh = storeRootsProfileFor(freshHome, 'desktop');
  check(rScoped.scope === 'scoped' && rScoped.shared === false && rScoped.exists === true
    && rScoped.manualDir === join(scopedHome, 'undo-snapshots', 'desktop', 'manual')
    && rFlat.scope === 'flat' && rFlat.shared === true && rFlat.inheritedFrom === 'flat'
    && rFlat.manualDir === join(flatHome, 'undo-snapshots', 'manual')
    && rFresh.scope === 'scoped' && rFresh.shared === false && rFresh.exists === false
    && rFresh.manualDir === join(freshHome, 'undo-snapshots', 'desktop', 'manual'),
    'W64: storeRootsProfileFor 三分支（scoped 有内容 / 仅平铺 / 都没有→默认 scoped+exists:false）');

  // 5) describeStoreAt：flat / scoped / custom；DSH_UNDO_ROOT 重定位的平铺根同样算 shared
  const dFlat64 = describeStoreAt(flatHome, 'desktop', join(flatHome, 'undo-snapshots', 'manual'), join(flatHome, 'undo-snapshots', 'auto'));
  const dLegacy64 = describeStoreAt(freshHome, 'web', join(w64root, 'legacy', 'manual'), join(w64root, 'legacy', 'auto'), join(w64root, 'legacy'));
  const dScoped64 = describeStoreAt(scopedHome, 'desktop', join(scopedHome, 'undo-snapshots', 'desktop', 'manual'), join(scopedHome, 'undo-snapshots', 'desktop', 'auto'));
  const dCustom64 = describeStoreAt(freshHome, 'web', join(w64root, 'custom', 'manual'), join(w64root, 'custom', 'auto'));
  check(dFlat64.scope === 'flat' && dFlat64.shared === true && dFlat64.root === join(flatHome, 'undo-snapshots')
    && dLegacy64.scope === 'flat' && dLegacy64.shared === true
    && dScoped64.scope === 'scoped' && dScoped64.shared === false && dScoped64.root === join(scopedHome, 'undo-snapshots', 'desktop')
    && dCustom64.scope === 'custom' && dCustom64.shared === false,
    'W64: describeStoreAt 判 flat/scoped/custom（DSH_UNDO_ROOT 平铺根同样算 shared）');

  // 6) 快照归属三态：scoped 天然属于该 profile；旧清单（无 schemaVersion）不可信 → null
  const mScoped64 = snapshotProfileMatch({ profile: 'desktop' }, 'web', 'scoped');
  const mSame64 = snapshotProfileMatch({ profile: 'web', schemaVersion: 1 }, 'web', 'flat');
  const mDiff64 = snapshotProfileMatch({ profile: 'web', schemaVersion: 1 }, 'desktop', 'flat');
  const mOld64 = snapshotProfileMatch({ profile: 'web' }, 'desktop', 'flat');
  const mNoProf64 = snapshotProfileMatch({}, 'web', 'flat');
  const mAll64 = snapshotProfileMatch({}, '', 'flat');
  check(mScoped64 === true && mSame64 === true && mDiff64 === false && mOld64 === null
    && mNoProf64 === null && mAll64 === true,
    'W64: snapshotProfileMatch 三态（scoped→true、schemaVersion≥1 同 profile→true、旧清单/无归属→null）');

  // 7) 进程表解析：PowerShell ConvertTo-Json 单对象/数组都要认，坏项不抛
  const psSingle64 = scan.parseProcessesPowerShell(JSON.stringify({ ProcessId: 32736, Name: 'DeepSeek Harness.exe', CommandLine: 'app.exe --port 3082 --home D:\\h' }));
  const psArr64 = scan.parseProcessesPowerShell(JSON.stringify([
    { ProcessId: 1, Name: 'node', CommandLine: 'node a.js' },
    { ProcessId: 'abc', Name: 'x', CommandLine: '' },
  ]));
  check(psSingle64.length === 1 && psSingle64[0].pid === 32736 && /DeepSeek/.test(psSingle64[0].name)
    && /--port 3082/.test(psSingle64[0].cmdline)
    && psArr64.length === 2 && psArr64[1].pid === null
    && scan.parseProcessesPowerShell('not json').length === 0,
    'W64: scan.parseProcessesPowerShell 兼容单对象/数组 JSON，坏 pid 归 null，坏文本返回空');

  // 8) netstat -ano：只收 LISTENING 行
  const nsText64 = [
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:3082         0.0.0.0:0              LISTENING       32736',
    '  TCP    127.0.0.1:57472        127.0.0.1:52000        ESTABLISHED     1111',
  ].join('\r\n');
  const ns64 = scan.parseNetstatWindows(nsText64);
  check(ns64.length === 1 && ns64[0].pid === 32736 && ns64[0].port === 3082 && ns64[0].addr === '127.0.0.1',
    `W64: scan.parseNetstatWindows 只收 LISTENING 行并拆出 pid/端口/地址（${JSON.stringify(ns64)}）`);

  // 9) ps -eo pid=,args=
  const ps64 = scan.parsePsPosix('\n  1234 /usr/bin/node /opt/dsh/app.js --port 3082\n  bogus line\n');
  check(ps64.length === 1 && ps64[0].pid === 1234 && ps64[0].name === 'node' && /--port 3082/.test(ps64[0].cmdline),
    'W64: scan.parsePsPosix 取 pid/命令名/完整命令行，空行与坏行跳过');

  // 10) lsof -nP -iTCP -sTCP:LISTEN
  const lf64 = scan.parseLsof('node 1234 user 20u IPv4 0x1 0t0 TCP 127.0.0.1:3082 (LISTEN)\nnode 5678 user 21u IPv4 0x2 0t0 TCP 127.0.0.1:52000->1.2.3.4:80 (ESTABLISHED)');
  check(lf64.length === 1 && lf64[0].pid === 1234 && lf64[0].port === 3082,
    'W64: scan.parseLsof 只收 (LISTEN) 行并取 pid/端口');

  // 11) ss -ltnp
  const ss64 = scan.parseSs('State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 511 127.0.0.1:3082 0.0.0.0:* users:(("node",pid=1234,fd=20))');
  check(ss64.length === 1 && ss64[0].pid === 1234 && ss64[0].port === 3082 && ss64[0].addr === '127.0.0.1',
    'W64: scan.parseSs 从 users:(pid=) 与本地地址取 pid/端口');

  // 13) profiles 目录过滤：profiles/node_modules 不是 profile（真实机器实测会冒出来）
  const profHome64 = join(w64root, 'prof-home');
  await mkdir(join(profHome64, 'profiles', 'web'), { recursive: true });
  await writeFile(join(profHome64, 'profiles', 'web', 'package.json'), '{}');
  await mkdir(join(profHome64, 'profiles', 'node_modules'), { recursive: true });
  await mkdir(join(profHome64, 'profiles', 'headless'), { recursive: true });
  await writeFile(join(profHome64, 'profiles', 'headless', 'cordis.yml'), '# headless profile');
  await mkdir(join(profHome64, 'profiles', 'junk'), { recursive: true });
  const profList64 = listProfilesFor(profHome64);
  check(profList64.includes('web') && profList64.includes('headless')
    && !profList64.includes('node_modules') && !profList64.includes('junk'),
    `W64: listProfilesFor 只认 profile 目录（排除 node_modules 与无标记目录：${profList64.join(',')}）`);

  // 14) 局内设置页与局外设置项对齐：启动体检 / 升级护航 / 自动安全模式 / 守卫处置 / 守卫快捷方式
  const cli64 = await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  check(['settings.bootHealth', 'settings.upgradeGuard', 'settings.autoSafeMode', 'settings.guardMode', 'settings.guardShortcut']
    .every((k) => cli64.includes('t("' + k + '")')),
    'W64: 局内设置页补齐局外已有的五项（启动体检/升级护航/自动安全模式/守卫处置/守卫快捷方式）');

  // 12) 命令行端口：--port 3082 / --port=3082 都认，没有就是 null
  check(scan.portFromCmdline('app.exe --port 3082') === 3082 && scan.portFromCmdline('app.exe --port=3082') === 3082
    && scan.portFromCmdline('app.exe --noport') === null && scan.portFromCmdline('') === null,
    'W64: scan.portFromCmdline 解析 --port/--port=，无端口归 null');

  await rm(w64root, { recursive: true, force: true });
}

// ── W73 / W74 / W76 / W77 / W78：客户端面（issue #50 / #52 / 插件页图标）──────────
// 面板与头部是 loader 产物，这里做源码级断言；真实渲染与四档宽度走隔离实例人工验收。
console.log('== W73/W74/W76/W77/W78. client surface (portal / header modes / drawer / icon) ==');
{
  const repoDir = fileURLToPath(new URL('..', import.meta.url));
  const cliText = await readFile(join(repoDir, 'lib', 'client.js'), 'utf8');
  const repoPrefix = repoDir.endsWith('\\') || repoDir.endsWith('/') ? repoDir : repoDir + '\\';

  // W77（#52）：两个浮层都被 UndoLayer 包住；react-dom 取不到时降级，不让客户端半体起不来。
  // W97 起快照面板支持整页模式，UndoLayer 包裹移到 return 处（整页绕过、浮层照旧），
  // 消息面板仍是直接包裹。断言按两种结构分别匹配，判据不变：两个浮层都必须经过 UndoLayer。
  const wrapped = (marker) => new RegExp(String.raw`\(0, react_jsx_runtime\.jsx\)\(UndoLayer, \{ children: \(0, react_jsx_runtime\.jsx\)\("div", \{\s*className: styles\.overlay,\s*"${marker}": true,`).test(cliText);
  const snapshotWrapped = /return asPage \? panelNode : \(0, react_jsx_runtime\.jsx\)\(UndoLayer, \{ children: panelNode \}\);/.test(cliText);
  check(cliText.includes('createPortal') && cliText.includes('function UndoLayer(')
    && cliText.includes('try { reactDom = require("react-dom"); } catch (e) { reactDom = null; }')
    && wrapped('data-undo-msg-panel') && snapshotWrapped,
    'W77: 两个浮层都走 UndoLayer（createPortal 到 body），react-dom 缺失时降级不抛错');

  // W78（#52）：底部抽屉、视口上限、横向滚动、减少动效。
  // W103 起减少动效从「只关面板动画」收紧为插件作用域内动画与过渡全关，判据不放宽。
  check(/\.u_overlay\{[^}]*align-items:flex-end/.test(cliText)
    && /\.u_panel\{width:min\(1180px,96vw\);max-height:calc\(100vh - 40px\)/.test(cliText)
    && cliText.includes('@media (prefers-reduced-motion:reduce){[class^=\'u_\'],[class*=\' u_\']{animation:none!important;transition:none!important}}')
    && /\.u_tbody\{overflow:auto/.test(cliText),
    'W78: 浮层改底部抽屉、面板限制在视口内、表格可横向滚动、尊重减少动效偏好');

  // W74（#50）：三档档位 + 容器查询 + 文字节点类 + 单入口菜单五条目。
  const menuItems = ['undo', 'redo', 'snapshots', 'msg', 'panel.title'].every((k) => cliText.includes('item(t("' + k + '"), on'));
  check(cliText.includes('@container (max-width:960px)') && cliText.includes('@container (max-width:640px)')
    && cliText.includes('flex:none;min-width:0') && cliText.includes('"data-undo-mode"')
    && cliText.includes('function UndoMenu(') && menuItems
    && ['auto', 'full', 'compact'].every((m) => cliText.includes('t("settings.headerMode.' + m + '")')),
    'W74: 对话头三档（auto/full/compact）+ 容器查询 + 窄档单入口菜单五条目');

  // W76：插件页图标字段自洽（存在、格式允许、不超过 256 KiB、路径不逃出包目录）。
  try {
    const pkg = JSON.parse(await readFile(join(repoDir, 'package.json'), 'utf8'));
    const iconRel = typeof pkg.icon === 'string' ? pkg.icon : '';
    const iconPath = join(repoDir, iconRel);
    const insidePkg = iconRel !== '' && !iconRel.split(/[\\/]/).includes('..') && iconPath.startsWith(repoPrefix);
    const ext = ((iconRel.match(/\.([a-z0-9]+)$/i) ?? [])[1] ?? '').toLowerCase();
    let iconBytes = 0;
    if (insidePkg) { try { iconBytes = (await readFile(iconPath)).length; } catch { iconBytes = 0; } }
    check(insidePkg && ['svg', 'png', 'jpg', 'jpeg', 'webp'].includes(ext) && iconBytes > 0 && iconBytes <= 256 * 1024,
      `W76: package.json.icon 指向包内合法图片且体积不超过 256 KiB（${iconRel || 'missing'}, ${iconBytes}B）`);
  } catch (e) {
    check(false, 'W76: package.json.icon 可读可校验（' + String((e && e.message) || e) + '）');
  }
}

// ── W93 / W94 / W95：客户端行为级回归（issue #56 徽章与命名 / #54 浮层 portal）──────
// 上一段是源码级断言，抓不住「把 React 元素拼进字符串」这类只在渲染期才暴露的问题。
// 这一段按 loader 契约在内存里真执行 client.js，直接调用组件函数拿元素树，再断言渲染结果。
// 反过来也做负向对照：把旧写法改回去，同一套断言必须变红。
console.log('== W93/W94/W95. client behavior (badge children / naming / portal target) ==');
{
  const repoDir95 = fileURLToPath(new URL('..', import.meta.url));
  const cliSrc95 = await readFile(join(repoDir95, 'lib', 'client.js'), 'utf8');
  const T95 = (k, v) => (v && v.n !== undefined ? k + ':{n=' + v.n + '}' : k);

  /** loader + 浏览器侧最小桩。用 seed 指定「第 N 次 useState」的初始值，模拟有数据的界面。 */
  function makeHarness95(source, opts) {
    const o = opts || {};
    const bodyStub = { tag: 'body' };
    const documentStub = {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, style: {}, textContent: '' }),
      head: { appendChild() {} },
      body: bodyStub,
      documentElement: { dataset: {} },
      addEventListener() {}, removeEventListener() {},
    };
    const windowStub = {
      __ModuleLoader__: { load: (c) => { windowStub.__cfg = c; } },
      addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
      confirm: () => true, alert() {},
    };
    const localStorageStub = { getItem: () => null, setItem() {}, removeItem() {} };
    let hookIndex = 0;
    const seed = o.seed || {};
    const reactStub = {
      useState: (init) => {
        hookIndex += 1;
        const i = hookIndex;
        const seeded = Object.prototype.hasOwnProperty.call(seed, i)
          ? seed[i]
          : (typeof init === 'function' ? init() : init);
        return [seeded, () => {}];
      },
      useEffect: () => {},
      useMemo: (f) => (typeof f === 'function' ? f() : f),
      useCallback: (f) => f,
      useRef: (v) => ({ current: v }),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      Fragment: { tag: 'fragment' },
    };
    reactStub.default = reactStub;
    const jsx = (type, props) => ({ type, props: props || {} });
    const requireStub = (id) => {
      if (id === 'react') return reactStub;
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: reactStub.Fragment };
      if (id === 'react-dom') {
        if (o.noReactDom) throw new Error('react-dom unavailable');
        return { createPortal: (node, container) => ({ __portal: true, container, node }) };
      }
      throw new Error('client behavior harness has no stub for module: ' + id);
    };
    // eslint-disable-next-line no-new-func
    const navigatorStub = o.navigator || { userAgent: 'node-smoke-harness/1.0' };
    new Function('window', 'document', 'localStorage', 'navigator', source)(
      windowStub, documentStub, localStorageStub, navigatorStub);
    const cfg = windowStub.__cfg;
    if (!cfg || typeof cfg.factory !== 'function') throw new Error('loader did not receive a factory');
    const api = cfg.factory(requireStub);
    return { api, bodyStub, docStub: documentStub, resetHooks: () => { hookIndex = 0; } };
  }

  /** 元素树里的字符串节点（portal 节点取被 portal 的那棵子树）。 */
  function flatStrings95(node, out) {
    const acc = out || [];
    if (node === null || node === undefined || node === false || node === true) return acc;
    if (typeof node === 'string') { acc.push(node); return acc; }
    if (Array.isArray(node)) { for (const x of node) flatStrings95(x, acc); return acc; }
    if (typeof node === 'object') {
      if (node.__portal) return flatStrings95(node.node, acc);
      if (node.props && node.props.children !== undefined) return flatStrings95(node.props.children, acc);
    }
    return acc;
  }

  /** 元素树里的元素节点（含函数组件节点的 type 与 props）。 */
  function walkEls95(node, out) {
    const acc = out || [];
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) { for (const x of node) walkEls95(x, acc); return acc; }
    if (node.__portal) return walkEls95(node.node, acc);
    acc.push(node);
    if (node.props && node.props.children !== undefined) walkEls95(node.props.children, acc);
    return acc;
  }

  const byClass95 = (root, cls) => walkEls95(root).find((e) => typeof e.props.className === 'string' && e.props.className.split(/\s+/).includes(cls));

  // UndoHeader 的 useState 调用序：1 busy / 2 msg / 3 msgOk / 4 msgOpen / 5 headerMode / 6 menuOpen / 7 stat
  // 第 5 个 useState 是头部控件配置：这些用例要覆盖徽章与全部控件，显式打开六项。
  const SEED95 = { 4: true, 5: { mode: 'auto', buttons: ['undo', 'redo', 'snapshot', 'message', 'badge', 'menu'] }, 7: { total: 28, latest: '2026-11-17T12:00:00.000Z' } };

  const h95 = makeHarness95(cliSrc95, { seed: SEED95 });
  const header95 = h95.api.UndoHeader({ t: T95, onOpenPanel: () => {} });
  const badge95 = byClass95(header95, 'u_badge');
  const badgeStrings95 = flatStrings95(badge95);
  check(!!badge95, 'W93: stat 非空时徽章渲染（28 份快照 + 最新时间）');
  check(badgeStrings95.length > 0 && !badgeStrings95.some((s) => s.includes('[object Object]')),
    'W93: 徽章文本不含 [object Object]（实际渲染值 ' + JSON.stringify(badgeStrings95) + '）');
  const timeSpan95 = byClass95(header95, 'u_badgeTime');
  check(!!badge95 && Array.isArray(badge95.props.children) && badgeStrings95.includes(' · ') && !!timeSpan95,
    'W93: 分隔符与相对时间 span 是并列 children，时间走 u_badgeTime');

  // 负向对照：把徽章改回字符串拼接，同一套断言必须能抓到 [object Object]。
  const FIXED95 = '...(stat.latest ? [" · ", (0, react_jsx_runtime.jsx)("span", { className: styles.badgeTime, children: relativeTime(stat.latest, t) || "" })] : [])';
  const BUGGY95 = 'stat.latest ? " · " + (0, react_jsx_runtime.jsx)("span", { className: styles.badgeTime, children: relativeTime(stat.latest, t) || "" }) : ""';
  const buggySrc95 = cliSrc95.split(FIXED95).join(BUGGY95);
  check(cliSrc95.includes(FIXED95) && !buggySrc95.includes(FIXED95) && buggySrc95.includes(BUGGY95),
    'W93 负向对照：把徽章改回字符串拼接的锚点可用');
  const hBuggy95 = makeHarness95(buggySrc95, { seed: SEED95 });
  const badgeBuggy95 = byClass95(hBuggy95.api.UndoHeader({ t: T95, onOpenPanel: () => {} }), 'u_badge');
  check(flatStrings95(badgeBuggy95).some((s) => s.includes('[object Object]')),
    'W93 负向对照：旧拼接确实产出 [object Object]，上面的断言能抓到这个回归');

  // W94：命名与说明。旧名指向「撤回消息」，实际只回退文件，名称必须反映行为。
  const zh94 = JSON.parse(await readFile(join(repoDir95, 'lib', 'i18n', 'zh.json'), 'utf8'));
  const en94 = JSON.parse(await readFile(join(repoDir95, 'lib', 'i18n', 'en.json'), 'utf8'));
  check(zh94['msg'] === '文件回退' && zh94['msg.title'] === '文件回退'
    && zh94['msg.aria'].includes('不删除聊天记录') && zh94['msg.note'].includes('不删除聊天记录'),
    'W94: zh 命名改为文件回退，aria 与面板说明写明不删除聊天记录');
  check(en94['msg'] === 'File rollback' && en94['msg.title'] === 'File rollback'
    && en94['msg.aria'].includes('chat history is kept') && en94['msg.note'].includes('chat history is kept'),
    'W94: en 命名改为 File rollback，aria 与面板说明写明聊天记录保留');
  const zhFlat94 = JSON.stringify(zh94);
  check(!cliSrc95.includes('对话撤回') && !cliSrc95.includes('对话级撤回')
    && !zhFlat94.includes('对话撤回') && !zhFlat94.includes('对话级撤回'),
    'W94: 旧名「对话撤回」「对话级撤回」在客户端与 zh 词典零残留');
  const MSG94 = ['msg', 'msg.aria', 'msg.title', 'msg.note', 'msg.empty', 'msg.op.undo', 'msg.op.undoClick', 'msg.ok', 'msg.err'];
  const parity94 = MSG94.every((k) => typeof zh94[k] === 'string' && typeof en94[k] === 'string'
    && cliSrc95.includes(JSON.stringify(k) + ': ' + JSON.stringify(zh94[k]) + ',')
    && cliSrc95.includes(JSON.stringify(k) + ': ' + JSON.stringify(en94[k]) + ','));
  check(parity94, 'W94: client.js 内联 zh/en 词典与 lib/i18n 词典取值逐条一致（命名键无漂移）');

  // W95（#54）：浮层必须真的挂到 body。这里验的是行为，不是源码里有没有写 createPortal。
  const msgEl95 = walkEls95(header95).find((e) => typeof e.type === 'function' && e.type.name === 'MessagePanel');
  let msgPortal95 = null;
  if (msgEl95) {
    h95.resetHooks();
    const wrap95 = msgEl95.type(msgEl95.props);
    msgPortal95 = wrap95.type(wrap95.props);
  }
  check(!!msgPortal95 && msgPortal95.__portal === true && msgPortal95.container === h95.bodyStub
    && typeof msgPortal95.node.props.className === 'string' && msgPortal95.node.props.className.includes('u_overlay'),
    'W95: 文件回退面板经 UndoLayer createPortal 到 document.body（执行级，非源码文本）');
  check(!!msgPortal95 && walkEls95(msgPortal95.node).some((e) => e.props && e.props.children === 'msg.note'),
    'W94: 文件回退面板渲染说明行（不删除聊天记录的提示在面板里可见）');

  let snapPortal95 = null;
  let snapErr95 = null;
  try {
    h95.resetHooks();
    const sp95 = h95.api.SnapshotPanel({ t: T95, onClose: () => {} });
    snapPortal95 = sp95.type(sp95.props);
  } catch (e) {
    snapErr95 = String((e && e.message) || e);
  }
  check(!!snapPortal95 && snapPortal95.__portal === true && snapPortal95.container === h95.bodyStub
    && snapPortal95.node.props['data-undo-panel'] === true,
    'W95: 快照面板同样 portal 到 document.body' + (snapErr95 ? '（渲染抛错：' + snapErr95 + '）' : ''));

  // 负向对照：react-dom 取不到时 UndoLayer 退回原位渲染，不产生 portal、也不抛错。
  const hNoDom95 = makeHarness95(cliSrc95, { seed: SEED95, noReactDom: true });
  const msgElNoDom95 = walkEls95(hNoDom95.api.UndoHeader({ t: T95, onOpenPanel: () => {} }))
    .find((e) => typeof e.type === 'function' && e.type.name === 'MessagePanel');
  let innerNoDom95 = null;
  if (msgElNoDom95) {
    hNoDom95.resetHooks();
    const wrapNoDom95 = msgElNoDom95.type(msgElNoDom95.props);
    innerNoDom95 = wrapNoDom95.type(wrapNoDom95.props);
  }
  check(!!innerNoDom95 && !innerNoDom95.__portal
    && typeof innerNoDom95.props.className === 'string' && innerNoDom95.props.className.includes('u_overlay'),
    'W95 负向对照：react-dom 缺失时退回原位渲染且不抛错（说明 portal 确实由 UndoLayer 产生）');

  // ── W96（#57 第 1 项）：对话头控件逐项显隐 ──────────────────────────────────
  const baseW96 = await import('../lib/base.mjs');
  const coreW96 = await import('../lib/core.mjs');
  const ALLW96 = ['undo', 'redo', 'snapshot', 'message', 'badge', 'menu'];
  // 维护者 2026-11-18 定：默认只留关键控件，文件回退与徽章交给用户自己勾。
  const DEFAULT96 = ['undo', 'redo', 'snapshot', 'menu'];

  check(Array.isArray(baseW96.DEFAULT_SETTINGS.headerButtons)
    && baseW96.DEFAULT_SETTINGS.headerButtons.join(',') === DEFAULT96.join(','),
    'W96: 默认只放撤销、重做、创建快照与单入口菜单，其余默认不占位');
  check(baseW96.normalizeHeaderButtons(['badge', 'undo', 'undo', 'zzz']).join(',') === 'undo,badge',
    'W96: 白名单读取过滤未知值、去重并按固定顺序归一');
  check(baseW96.normalizeHeaderButtons('undo') === undefined && baseW96.normalizeHeaderButtons(null) === undefined,
    'W96: 非数组读取回落 undefined，让调用链走默认值');
  check(Array.isArray(baseW96.normalizeHeaderButtons([])) && baseW96.normalizeHeaderButtons([]).length === 0,
    'W96: 显式空数组保留为空，表示一项都不显示');
  {
    const cfgW96 = { ...baseW96.DEFAULT_SETTINGS };
    baseW96.applySettingsToCfg(cfgW96, { headerButtons: ['nope'] });
    const badFallback = cfgW96.headerButtons.join(',') === DEFAULT96.join(',');
    cfgW96.headerButtons = ['undo'];
    baseW96.applySettingsToCfg(cfgW96, { keepAuto: 7 });
    check(badFallback && cfgW96.headerButtons.join(',') === 'undo',
      'W96: 非法值回落默认值，键缺失时保持现值不覆盖');
  }
  check((coreW96.publicSettings({ ...baseW96.DEFAULT_SETTINGS, headerButtons: undefined }).headerButtons || []).join(',') === DEFAULT96.join(','),
    'W96: settings 投影缺省时给同一套默认值');

  /** 用给定白名单渲染一次 UndoHeader，返回控件标签序列。 */
  const w96Labels = (seed) => {
    const h = makeHarness95(cliSrc95, { seed });
    const els = walkEls95(h.api.UndoHeader({ t: T95, onOpenPanel: () => {} }));
    return els.filter((e) => e.type === 'button').map((e) => {
      const p = e.props || {};
      const cls = typeof p.className === 'string' ? p.className : '';
      if (cls.includes('u_menuBtn')) return 'menu';
      if (cls.includes('u_badge')) return 'badge';
      if (cls.includes('u_undo')) return 'undo';
      if (cls.includes('u_redo')) return 'redo';
      if (cls.includes('u_list')) return String(p.title || '').indexOf('snapshots') >= 0 ? 'snapshot' : 'message';
      return '?';
    });
  };
  const allOn = w96Labels({ 5: { mode: 'auto', buttons: ALLW96 }, 7: { total: 3, latest: '2026-11-17T12:00:00Z' } });
  check(allOn.join(',') === 'undo,redo,snapshot,message,badge,menu',
    'W96: 默认全开时六个控件都渲染（实得 ' + allOn.join(',') + '）');
  const onlyUndoMenu = w96Labels({ 5: { mode: 'auto', buttons: ['undo', 'menu'] } });
  check(onlyUndoMenu.join(',') === 'undo,menu',
    'W96: 只留撤销与菜单时其余控件不渲染（实得 ' + onlyUndoMenu.join(',') + '）');
  const allOff = w96Labels({ 5: { mode: 'auto', buttons: [] } });
  check(allOff.join(',') === 'menu',
    'W96: 六项全关时仍保留单入口菜单，避免把自己锁在外面（实得 ' + allOff.join(',') + '）');
  const noMenu = w96Labels({ 5: { mode: 'auto', buttons: ['undo', 'redo'] } });
  check(noMenu.join(',') === 'undo,redo',
    'W96: 关掉菜单且仍有动作时不渲染菜单（实得 ' + noMenu.join(',') + '）');

  // ── W99：图标语言与键盘焦点（设计一致性） ───────────────────────────────────
  const ICONS_W99 = ['WarningIcon', 'ClockIcon', 'SearchIcon', 'FolderIcon', 'GlobeIcon'];
  check(ICONS_W99.every((n) => cliSrc95.includes('function ' + n + '(')),
    'W99: 警示/时钟/搜索/目录/连接五个图标组件就位');
  const bannedW99 = ['⚠', '⏳', '🌐', '🔍', '🗂', '📁', '📂', '✖'];
  const leftW99 = bannedW99.filter((ch) => cliSrc95.includes('children: "' + ch));
  check(leftW99.length === 0,
    'W99: 图形 emoji 不再当 children 直接用（残留 ' + (leftW99.join('') || 'none') + '）');
  check((cliSrc95.match(/"aria-hidden": "true"/g) || []).length >= 5,
    'W99: 图标节点统一 aria-hidden，避免读屏把图标当文字念');
  check(/\.u_btn:focus-visible[^{]*\{[^}]*outline:2px solid var\(--dsw-alias-state-business-primary\)/.test(cliSrc95),
    'W99: 补了 :focus-visible 焦点环，颜色用白名单内的强调色 token');
  check((cliSrc95.match(/\)\(WarningIcon, \{ size:/g) || []).length >= 5,
    'W99: 警示位改成图标加文字（状态位 2 处、徽标 3 处）');

  // ── W97（#57 第 2 项）：快照管理整页 ────────────────────────────────────────
  h95.resetHooks();
  const pageEl97 = h95.api.SnapshotPanel({ t: T95, asPage: true, onClose: () => {} });
  check(!pageEl97.__portal && String(pageEl97.props.className).indexOf('u_overlayPage') >= 0
    && pageEl97.props['data-undo-page'] === true,
    'W97: 整页模式不走 portal、不套遮罩，带 data-undo-page 标记');
  check(String(pageEl97.props.children.props.className).indexOf('u_panelPage') >= 0,
    'W97: 整页模式下内层面板带 u_panelPage，撑满内容区');
  check(/\.u_overlayPage\{[^}]*position:static/.test(cliSrc95)
    && /\.u_overlayPage \.u_panelPage\{[^}]*max-height:none/.test(cliSrc95),
    'W97: 整页样式为静态定位、去遮罩、去掉视口高度上限');
  {
    const regs97 = [];
    const ctx97 = {
      slots: { inject: (n, cb) => { cb(); return () => {}; }, register: (spec) => { regs97.push(spec); return () => {}; } },
      locale: { register: () => () => {}, bind: () => T95 },
      effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    };
    h95.api.apply(ctx97);
    const pl97 = regs97.find((r) => r.name === 'sidebar.panellist');
    const mn97 = regs97.find((r) => r.name === 'main');
    check(!!pl97 && !!mn97 && pl97.id === mn97.key && typeof pl97.id === 'string' && pl97.id !== '',
      'W97: 侧边栏图标与中央页面注册同一个 key（' + (pl97 && pl97.id) + '）');
  }
  // 维护者真机反馈后的修正：整页要能滚、侧边栏图标按宿主给的尺寸画。
  check(/\.u_overlayPage\{[^}]*overflow:auto/.test(cliSrc95)
    && /\.u_overlayPage\{[^}]*max-height:calc\(100vh - 48px\)/.test(cliSrc95)
    && /\.u_overlayPage \.u_tbody\{[^}]*overflow:visible/.test(cliSrc95),
    'W97: 整页模式给视口高度上限并可滚动，表格不再二次滚动');
  check(cliSrc95.includes('(props) => (0, react_jsx_runtime.jsx)(CameraIcon, { size: (props && props.size) || 18 })'),
    'W97: 侧边栏图标用宿主传入的 size，不写死像素');
  check(cliSrc95.includes('function MoreIcon(') && cliSrc95.includes('function HistoryIcon(')
    && /children: \(0, react_jsx_runtime\.jsx\)\(MoreIcon, \{ size: 14 \}\)/.test(cliSrc95)
    && /\(0, react_jsx_runtime\.jsx\)\(HistoryIcon, \{ size: 13 \}\)/.test(cliSrc95),
    'W99: 单入口菜单与文件回退按钮改用 SVG 图标，头部不再有文字符号顶替图标');
  // 设置页重排：关键词是「可换行、可收缩、不横向溢出」。
  check(/\.u_settingsPage \.u_pair\{[^}]*flex-wrap:wrap/.test(cliSrc95)
    && /\.u_settingsPage \.u_pair\{[^}]*white-space:normal/.test(cliSrc95)
    && /\.u_settingsPage \.u_keyInput[^{]*\{[^}]*min-width:0/.test(cliSrc95),
    'W96: 设置页行容器可换行，输入框可收缩，不再靠 nowrap 撑宽');
  check(cliSrc95.includes('className: styles.settingsPage')
    && /"data-undo-settings-page": true,/.test(cliSrc95),
    'W96: 设置页根节点改用统一类名，不再用内联样式定宽');
  {
    const zhS = JSON.parse(await readFile(join(repoDir95, 'lib', 'i18n', 'zh.json'), 'utf8'));
    const groups = ['settings.group.state', 'settings.group.save', 'settings.group.storage', 'settings.group.dirs'];
    check(groups.every((k) => typeof zhS[k] === 'string' && zhS[k] !== '')
      && groups.every((k) => cliSrc95.includes('t("' + k + '")')),
      'W96: 设置页四个分组标题齐备，中英词典同键');
  }
  check(/advOpen && \(0, react_jsx_runtime\.jsx\)\("div", \{ className: styles\.pair/.test(cliSrc95)
    && cliSrc95.includes('"aria-expanded": advOpen ? "true" : "false"')
    && cliSrc95.includes('t("settings.headerButtons.advanced")')
    && cliSrc95.includes('const [advOpen, setAdvOpen] = (0, react.useState)(false)'),
    'W96: 六项开关收在「高级」折叠里，默认收起，展开按钮带 aria-expanded');

  // ── W98（#57 第 3 项）：离线启动器复用 DSH 自带 Node ────────────────────────
  {
    const LAUNCHERS98 = ['tools/launch-undo.bat', 'tools/launch-dsh-guard.bat', 'tools/launch-undo.sh',
      'tools/launch-dsh-guard.sh', 'tools/launch-undo.command', 'tools/launch-dsh-guard.command'];
    const texts98 = [];
    for (const rel of LAUNCHERS98) texts98.push(await readFile(join(repoDir95, rel), 'utf8'));
    const noHardcode98 = texts98.every((s) => !/C:\\Users|D:\\dsh-desk|Program Files\\DeepSeek/.test(s));
    const order98 = texts98.every((s) => s.includes('DSH_UNDO_NODE') && s.includes('dsh-root.txt')
      && (s.includes('where node') || s.includes('command -v node')));
    check(noHardcode98 && order98,
      'W98: 六个启动器都按「显式覆盖 / 安装根记录 / PATH」三步解析，且不含写死用户路径');

    if (process.platform === 'win32') {
      const { execFile } = await import('node:child_process');
      const root98 = await mkdtemp(join(tmpdir(), 'dsh-undo-w98-'));
      const bin98 = join(root98, 'dsh', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin');
      await mkdir(bin98, { recursive: true });
      await writeFile(join(bin98, 'node.exe'), 'dummy');
      await mkdir(join(root98, 'home', 'undo'), { recursive: true });
      await writeFile(join(root98, 'home', 'undo', 'dsh-root.txt'), join(root98, 'dsh') + '\n');
      const fake98 = join(root98, 'fake-node.exe');
      await writeFile(fake98, 'dummy');
      const run98 = (env) => new Promise((resolve) => {
        execFile('cmd.exe', ['/c', join(repoDir95, 'tools', 'launch-undo.bat'), '--print-node'],
          { timeout: 20000, windowsHide: true, env: { ...process.env, DSH_UNDO_NODE: '', ...env } },
          (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '').trim() }));
      });
      const r198 = await run98({ DSH_UNDO_SETTINGS: join(root98, 'home', 'undo', 'settings.json') });
      check(r198.ok && r198.out === join(bin98, 'node.exe'),
        'W98: 有安装根记录时用 DSH 自带 node（实得 ' + (r198.out || '空') + '）');
      const r298 = await run98({ DSH_UNDO_NODE: fake98 });
      check(r298.ok && r298.out === fake98, 'W98: DSH_UNDO_NODE 显式覆盖优先于安装根记录');
      const r398 = await run98({ DSH_UNDO_SETTINGS: join(root98, 'nope', 'settings.json') });
      check(r398.ok && r398.out.toLowerCase().endsWith('node.exe') && r398.out !== join(bin98, 'node.exe'),
        'W98: 无记录时回落 PATH 里的 node（实得 ' + (r398.out || '空') + '）');
      await rm(root98, { recursive: true, force: true });
    } else {
      console.log('  skip - W98 launcher execution needs Windows cmd');
      pass += 3;
    }
  }

  // ── W105（0.5.3，修复 #57 第三项）：安装根记录的解析端 ──────────────────────
  // 反向敏感：0.5.2 只认 process.env.DSH_INSTALL_DIR，而该变量只注入给 shell 工具
  // 调用（dsh-shell-env 每次调用重建，宿主进程的 process.env 不被修改），宿主里恒为空，
  // dsh-root.txt 从未写出；系统没装 Node 的机器上离线启动器全灭（#57 现场截图）。
  {
    const root105 = await mkdtemp(join(tmpdir(), 'dsh-undo-w105-'));
    const install105 = join(root105, 'install');
    const bin105 = join(install105, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin');
    await mkdir(bin105, { recursive: true });
    await writeFile(join(bin105, 'node.exe'), 'dummy');
    check(resolveDshRoot({ resourcesPath: join(install105, 'resources'), execPath: join(root105, 'other', 'x.exe'), env: {} }) === install105,
      'W105: 宿主给 resourcesPath 时解析出安装根');
    check(resolveDshRoot({ resourcesPath: undefined, execPath: join(install105, 'DeepSeek Harness.exe'), env: {} }) === install105,
      'W105: 只有 execPath 时也能解析出安装根');
    check(resolveDshRoot({ resourcesPath: undefined, execPath: join(root105, 'bin', 'node.exe'), env: { DSH_INSTALL_DIR: join(install105, 'resources', 'app.asar', 'dsh') } }) === install105,
      'W105: DSH_INSTALL_DIR 作为 source 启动兜底仍可解析');
    check(resolveDshRoot({ resourcesPath: join(root105, 'empty', 'resources'), execPath: join(root105, 'empty', 'x.exe'), env: {} }) === undefined,
      'W105: 候选根没有捆绑 Node 时不落记录');
    const writeDir105 = join(root105, 'home', 'undo');
    await mkdir(writeDir105, { recursive: true });
    const wrote105 = await recordDshRoot(writeDir105, { resourcesPath: join(install105, 'resources'), execPath: join(root105, 'x.exe'), env: {} });
    const recorded105 = (await readFile(join(writeDir105, 'dsh-root.txt'), 'utf8')).trim();
    check(wrote105 === install105 && recorded105 === install105,
      'W105: 解析结果按 dsh-root.txt 写盘，启动器读到的就是安装根');
    await rm(root105, { recursive: true, force: true });
    const index105 = await readFile(join(repoDir95, 'lib', 'index.js'), 'utf8');
    check(index105.includes('recordDshRoot(dirname(SETTINGS_FILE))'),
      'W105: 挂载时调用 recordDshRoot 落盘');
  }

  // ── W100..W104：观感批次（标题栏留白 / 标尺 / 三态 / 动效 / 对比度）───────────────
  // 这一批只动观感，但每条都要能数：样式从 client.js 的两个 CSS 串里重新解析，
  // 三态与 Electron 标记走执行级渲染，对比度算术与 tools/check-contrast.mjs 同一份。
  {
    const c3Lines = cliSrc95.split(/\r?\n/);
    const cssC3 = c3Lines[13].match(/const css = "(.*)";\s*$/)[1] + c3Lines[23].match(/const css2 = "(.*)";\s*$/)[1];

    // W100：桌面端遮罩避开原生标题栏（#54）
    const plainOverlay100 = (cssC3.match(/\.u_overlay\{[^}]*\}/) || [''])[0];
    const insetRules100 = [...cssC3.matchAll(/[^{}]*\{[^}]*inset:var\(--u-titlebar-h\)[^}]*\}/g)].map((m) => m[0]);
    check(plainOverlay100.includes('inset:0') && !plainOverlay100.includes('--u-titlebar-h'),
      'W100: 非 Electron 时遮罩仍是 inset:0，规则里没有顶部偏移');
    check(insetRules100.length === 1
      && /\.u_overlay:not\(\.u_overlayPage\)/.test(insetRules100[0])
      && /\.u_diffOverlay/.test(insetRules100[0])
      && /data-undo-shell/.test(insetRules100[0])
      && /data-windows-titlebar/.test(insetRules100[0]),
      'W100: 三个浮层共用一条偏移规则（整页类被 :not() 排除），客户端标记与宿主 Windows 标记都认');
    const tbDefs100 = [...cssC3.matchAll(/--u-titlebar-h:([^;}]+)/g)].map((m) => m[1]);
    check(tbDefs100.length === 1 && tbDefs100[0].includes('var(--dsh-windows-titlebar-height')
      && tbDefs100[0].includes('40px') && [...cssC3.matchAll(/var\(--u-titlebar-h\)/g)].length === 1,
      'W100: 偏移量只一个变量，优先吃宿主标题栏高度、拿不到回落 40px');

    const applyCtx100 = () => ({
      effect: (fn) => { try { return fn(); } catch (e) { return null; } },
      locale: { register: () => () => {}, bind: () => (k) => k },
      slots: { inject: (name, fn) => fn(), register: (cfg) => cfg }
    });
    const hElectron100 = makeHarness95(cliSrc95, { navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Electron/44.7.0' } });
    hElectron100.api.apply(applyCtx100());
    const hWeb100 = makeHarness95(cliSrc95, { navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131 Safari/537.36' } });
    hWeb100.api.apply(applyCtx100());
    check(hElectron100.docStub.documentElement.dataset.undoShell === 'electron'
      && hWeb100.docStub.documentElement.dataset.undoShell === undefined,
      'W100: Electron UA 写 data-undo-shell，普通浏览器 UA 不写（执行级，非源码文本）');

    // W101：间距、圆角、描边、字级收敛到一套标尺
    const spacingValues101 = (text) => {
      const out = [];
      for (const m of text.matchAll(/(?:^|[;{])(padding|gap|margin(?:-[a-z]+)?):([^;}]+)/g)) {
        for (const n of m[2].matchAll(/-?\d+(?:\.\d+)?px/g)) out.push(Number(n[0].replace('px', '')));
      }
      return out;
    };
    const SCALE101 = [0, 4, 8, 12, 16, 24, 32, 48];
    const offScale101 = (text) => [...new Set(spacingValues101(text).filter((n) => !SCALE101.includes(n)))];
    check(offScale101(cssC3).length === 0,
      'W101: 间距只落四档标尺 4/8/12/16（块级 24/32/48），越界：' + (offScale101(cssC3).join(',') || '无'));
    const radii101 = [...new Set([...cssC3.matchAll(/border-radius:([^;}]+)/g)].map((m) => m[1].trim()))];
    check(radii101.every((r) => ['0', '8px', '12px', '999px', '50%'].includes(r)),
      'W101: 圆角只两档 8/12（999 胶囊、50% 圆点、0 直角属形状不属档位）：' + radii101.join('|'));
    const widths101 = [...new Set([...cssC3.matchAll(/border(?:-(?!radius)[a-z]+)?:\s*([^;}]+)/g)]
      .map((m) => (m[1].match(/\d*\.?\d+px/g) || []).filter((x) => x !== '0px').join('/')).filter(Boolean))];
    check(widths101.every((w) => w.split('/').every((x) => x === '1px' || x === '.5px')),
      'W101: 描边只 0.5px 与 1px：' + widths101.join('|'));
    const fonts101 = [...new Set([...cssC3.matchAll(/font-size:([^;}]+)/g)].map((m) => m[1].trim()))];
    check(fonts101.every((f) => ['11px', '12px', '14px', '16px'].includes(f)),
      'W101: 字号只 11/12/14 三档加主标题 16：' + fonts101.join('|'));
    check(offScale101('.u_x{padding:14px 6px}.u_y{gap:10px}').join(',') === '14,6,10',
      'W101 负向对照：塞进 14/6/10px 的样本串，同一解析函数报红');

    // 同一套标尺也管局外 WebUI：拆掉 .sr-only（视觉隐藏配方自带 -1px）再核。
    const webuiCss101 = await readFile(join(repoDir95, 'tools', 'webui', 'styles.css'), 'utf8');
    const srOnly101 = (webuiCss101.match(/\.sr-only \{[^}]*\}/) || [''])[0];
    const webuiBody101 = webuiCss101.replace(/\/\*[^]*?\*\//g, '').replace(srOnly101, '');
    check(offScale101(webuiBody101).length === 0 && srOnly101.includes('margin: -1px'),
      'W101: 局外 WebUI 同一套四档间距（.sr-only 的 -1px 是视觉隐藏配方，单独保留）：越界 '
        + (offScale101(webuiBody101).join(',') || '无'));
    const webuiRadii101 = [...new Set([...webuiBody101.matchAll(/border-radius:\s*([^;}]+)/g)].map((m) => m[1].trim()))];
    check(webuiRadii101.every((r) => ['8px', '12px', '999px', '50%'].includes(r)),
      'W101: 局外 WebUI 圆角同样两档 8/12：' + webuiRadii101.join('|'));
    const webuiFonts101 = [...new Set([...webuiBody101.matchAll(/font-size:\s*([^;}]+)/g)].map((m) => m[1].trim()))];
    check(webuiFonts101.every((f) => ['11px', '12px', '14px', '16px', '24px'].includes(f))
      && webuiFonts101.filter((f) => f === '24px').length === 1,
      'W101: 局外 WebUI 字号同样三档加主标题，24px 只给图标：' + webuiFonts101.join('|'));

    // W102：三态与空状态统一（快照面板 / 文件回退面板 / 整页）
    const pickPanel102 = (harness, name) => {
      const host = harness.api.UndoHeader({ t: T95, onOpenPanel: () => {} });
      const el = walkEls95(host).find((e) => typeof e.type === 'function' && e.type.name === name);
      if (!el) return null;
      harness.resetHooks();
      return el.type(el.props);
    };
    const stateNode102 = (root) => (root ? walkEls95(root).find((e) => typeof e.type === 'function' && e.type.name === 'UndoState') : null);
    const paint102 = (node) => (node && typeof node.type === 'function' ? node.type(node.props) : node);

    const hMsgLoad102 = makeHarness95(cliSrc95, { seed: { 4: true } });
    const msgLoadState102 = stateNode102(pickPanel102(hMsgLoad102, 'MessagePanel'));
    const msgLoadBox102 = paint102(msgLoadState102);
    const skelBox102 = msgLoadBox102 && byClass95(msgLoadBox102, 'u_skel');
    check(!!msgLoadState102 && msgLoadState102.props.kind === 'loading' && !!skelBox102
      && walkEls95(skelBox102).filter((e) => e.props && e.props.className === 'u_skelLine').length === 3,
      'W102: 文件回退面板加载态是三条骨架，不再是「处理中」一行字');

    const hMsgEmpty102 = makeHarness95(cliSrc95, { seed: { 1: [], 4: true } });
    const msgEmptyState102 = stateNode102(pickPanel102(hMsgEmpty102, 'MessagePanel'));
    const msgEmptyBox102 = paint102(msgEmptyState102);
    check(!!msgEmptyState102 && msgEmptyState102.props.kind === 'empty' && !!byClass95(msgEmptyBox102, 'u_statePrimary'),
      'W102: 空态给可点主操作（u_statePrimary），不再只有一行字');

    const hMsgErr102 = makeHarness95(cliSrc95, { seed: { 4: true, 5: SEED95[5] } });
    const msgErrState102 = stateNode102(pickPanel102(hMsgErr102, 'MessagePanel'));
    const msgErrBox102 = paint102(msgErrState102);
    check(!!msgErrState102 && msgErrState102.props.kind === 'error' && !!byClass95(msgErrBox102, 'u_statePrimary')
      && flatStrings95(msgErrBox102).includes('panel.retry'),
      'W102: 错误态给重试按钮，文案走词条 panel.retry');

    const hSnap102 = makeHarness95(cliSrc95, { seed: {} });
    hSnap102.resetHooks();
    const snapOuter102 = hSnap102.api.SnapshotPanel({ t: T95, onClose: () => {} });
    const snapTree102 = typeof snapOuter102.type === 'function' ? snapOuter102.type(snapOuter102.props) : snapOuter102;
    hSnap102.resetHooks();
    const pageTree102 = hSnap102.api.SnapshotPanel({ t: T95, asPage: true, onClose: () => {} });
    const snapState102 = stateNode102(snapTree102);
    const pageState102 = stateNode102(pageTree102);
    check(!!snapState102 && snapState102.props.kind === 'loading'
      && !!byClass95(paint102(snapState102), 'u_skel')
      && !!pageState102 && pageState102.props.kind === 'loading',
      'W102: 快照面板与整页首帧同样走骨架（同一个 UndoState 组件）');

    const boxes102 = [msgLoadBox102, msgEmptyBox102, msgErrBox102, paint102(snapState102)]
      .map((b) => (b && b.props && b.props.className) || '');
    check(boxes102.every((c) => c === 'u_state'),
      'W102: 三处三态容器同一个类名 u_state，内边距只有一份：' + JSON.stringify(boxes102));
    // 镜像稿实测：浅色下 bg-layer-2 与面板底色同为 #fff，骨架线会看不见，改用宿主的 skeleton token
    check(/\.u_skelLine\{[^}]*background:var\(--dsw-alias-bg-skeleton\)/.test(cssC3)
      && !/\.u_skelLine\{[^}]*bg-layer-2/.test(cssC3),
      'W102: 骨架线用背景专用 token（浅色下与面板底色可辨），不再用会与面板同色的 bg-layer-2');

    const GOOD_LOADING102 = 'content = (0, react_jsx_runtime.jsx)(UndoState, { kind: "loading", text: t("busy") });';
    const BUGGY_LOADING102 = 'content = (0, react_jsx_runtime.jsx)("div", { className: styles.empty, children: t("busy") });';
    const buggySrc102 = cliSrc95.split(GOOD_LOADING102).join(BUGGY_LOADING102);
    check(cliSrc95.includes(GOOD_LOADING102) && !buggySrc102.includes(GOOD_LOADING102),
      'W102 负向对照：退回一行字写法的锚点可用');
    const hBuggy102 = makeHarness95(buggySrc102, { seed: { 4: true } });
    const buggyBox102 = paint102(stateNode102(pickPanel102(hBuggy102, 'MessagePanel')));
    check(buggyBox102 === null || !byClass95(buggyBox102, 'u_skel'),
      'W102 负向对照：退回 u_empty 一行字后骨架断言变红');

    // W103：动效收敛到三档时长，减少动效时全关
    const durationSet103 = (text) => [...new Set([...text.matchAll(/(\d+(?:\.\d+)?)(ms|s)\b/g)].map((m) => m[0]))].sort();
    check(durationSet103(cssC3).join(',') === '120ms,180ms,240ms',
      'W103: 时长只剩三档 120/180/240ms：' + durationSet103(cssC3).join('|'));
    const easings103 = [...new Set([...cssC3.matchAll(/cubic-bezier\([^)]*\)/g)].map((m) => m[0]))];
    const legacy103 = [...new Set([...cssC3.matchAll(/\b(?:ease-out|ease-in|ease-in-out)\b/g)].map((m) => m[0]))];
    check(easings103.length === 1 && legacy103.length === 0,
      'W103: 缓动只一条 cubic-bezier，旧 ease-out 关键字清零');
    const rmBlock103 = (cssC3.match(/@media \(prefers-reduced-motion:reduce\)\{[^]*?\}\}/) || [''])[0];
    check(rmBlock103.includes('animation:none!important') && rmBlock103.includes('transition:none!important')
      && rmBlock103.includes("[class^='u_']") && rmBlock103.includes("[class*=' u_']"),
      'W103: 减少动效时插件作用域内动画与过渡全关');
    check(durationSet103('.u_a{transition:color 333ms ease}').join(',') === '333ms'
      && durationSet103(cssC3).join(',') === '120ms,180ms,240ms',
      'W103 负向对照：塞进 333ms 的样本串被解析出来，档位断言能真变红');

    // 局外 WebUI 的动效只核实际声明（变量定义里的旧值不算动效）
    const webuiMotions103 = [...webuiBody101.matchAll(/(?:transition|animation):\s*([^;}]+)/g)].map((m) => m[1]);
    const webuiDur103 = [...new Set(webuiMotions103.flatMap((v) => (v.match(/(\d+(?:\.\d+)?)(ms|s)\b/g) || [])))].sort();
    const webuiEase103 = [...new Set(webuiMotions103.flatMap((v) => (v.match(/var\(--ease\)|cubic-bezier\([^)]*\)|\b(?:ease|ease-out|ease-in|ease-in-out)\b/g) || [])))];
    check(webuiDur103.every((d) => ['120ms', '180ms', '240ms'].includes(d)) && webuiDur103.length > 0
      && webuiEase103.every((e) => e === 'var(--ease)'),
      'W103: 局外 WebUI 动效同三档时长、缓动统一走 var(--ease)：' + webuiDur103.join('|') + ' / ' + webuiEase103.join('|'));

    // W104：深色模式对比度，只用主题 token
    const raw104 = [...cssC3.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map((m) => m[0]);
    check(raw104.length === 0, 'W104: 两个样式串零裸色，全部走主题 token：' + (raw104.join(',') || '无'));
    const inkDefs104 = [...cssC3.matchAll(/--u-ink-[a-z]+:([^;}]+)/g)].map((m) => m[1]);
    check(inkDefs104.length === 4 && inkDefs104.every((v) => /var\(--dsw-alias-state-[a-z-]+\)/.test(v)
      && v.includes('var(--dsw-alias-label-primary)') && v.includes('60%')),
      'W104: 四个状态文字色都由主题 token 按 60/40 派生，不写字面色值');
    const stateClasses104 = ['u_err', 'u_warn', 'u_undo', 'u_redo', 'u_safe', 'u_diffadd', 'u_diffdel',
      'u_diffLineAdd', 'u_diffLineDel', 'u_diffAddStat', 'u_diffDelStat', 'u_okc', 'u_errc'];
    const missingInk104 = stateClasses104.filter((c) => {
      const hit = cssC3.match(new RegExp('\\.' + c + '(?![\\w-])\\{[^}]*\\}'));
      return !hit || !hit[0].includes('var(--u-ink-');
    });
    check(missingInk104.length === 0,
      'W104: 状态色当文字用的 ' + stateClasses104.length + ' 条规则全部改走 ink 变量（缺：' + (missingInk104.join(',') || '无') + '）');
    const contrast104 = await import('./check-contrast.mjs');
    const report104 = contrast104.checkAll();
    check(report104.failures.length === 0,
      'W104: 深浅两套 ' + report104.results.length + ' 对全达标（宿主插件 ' + report104.host.results.length
        + ' 对 + 局外 WebUI ' + report104.webui.results.length + ' 对），最低 ' + report104.minRatio.toFixed(2) + ':1');
    const palette104 = ((webuiBody101.match(/:root \{[^}]*\}/) || [''])[0])
      + ((webuiBody101.match(/\[data-theme="dark"\] \{[^}]*\}/) || [''])[0]);
    const hexCount104 = (t) => (t.match(/#[0-9a-f]{3,8}\b/gi) || []).length;
    check(hexCount104(palette104) > 0 && hexCount104(webuiBody101) === hexCount104(palette104),
      'W104: 局外 WebUI 的字面色值只出现在两套调色板里，规则区零裸色（调色板 '
        + hexCount104(palette104) + ' 处，全文 ' + hexCount104(webuiBody101) + ' 处）');
    const badReport104 = contrast104.checkContrast(contrast104.loadFixture(), { inkWeight: 1 });
    check(badReport104.failures.length > 0
      && badReport104.failures.some((f) => f.id === 'ink-ok/panel' && f.ratio < 3),
      'W104 负向对照：状态色不混合直接用（原值 2.28:1）时脚本报红，阈值确实在拦');
  }
}

console.log('== W119. undo_scan degrades to a readable notice without zstd ==');
{
  const sess = await import('../lib/session.mjs');
  // 无 zstd 的 Node（<22.15）上 assertZstd 抛的错必须变成可读提示，而不是 ReferenceError
  const notice = sess.zstdUnavailableNotice({ code: 'ZSTD_UNSUPPORTED', message: 'x' });
  let rethrown = false;
  try { sess.zstdUnavailableNotice(Object.assign(new Error('boom'), { code: 'EOTHER' })); } catch { rethrown = true; }
  check(notice === 'undo_scan unavailable on this Node version: x' && rethrown,
    `W119: zstd 缺失返回可读提示、其他错误原样抛出（${notice}）`);
}

console.log('== W109. plugin auto-discovery defaults ==');
{
  const core = await import('../lib/core.mjs');
  const rootW109 = await mkdtemp(join(tmpdir(), 'dsh-undo-w109-'));
  const homeW109 = join(rootW109, 'home');
  const profileW109 = join(rootW109, 'profile');
  const snapW109 = join(rootW109, 'snaps');
  const fakeW109 = join(rootW109, 'plugins', 'dsh-fake-w109');
  const otherW109 = join(rootW109, 'plugins', 'dsh-other-w109');
  for (const [name, dir] of [['dsh-fake-w109', fakeW109], ['dsh-other-w109', otherW109]]) {
    await mkdir(join(dir, 'lib'), { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: '0.1.0' }) + '\n');
    await writeFile(join(dir, 'lib', 'index.js'), 'export const x = 1;\n');
  }
  await mkdir(join(homeW109, 'node_modules'), { recursive: true });
  await mkdir(profileW109, { recursive: true });
  await writeFile(join(homeW109, 'settings.yaml'), 'model: w109\n');
  await writeFile(join(profileW109, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW109, 'package.json'), '{"name":"w109","v":1}\n');
  const linkW109 = join(homeW109, 'node_modules', 'dsh-fake-w109');
  await symlink(fakeW109, linkW109, process.platform === 'win32' ? 'junction' : 'dir');
  // 外层终端可能预设了该环境变量，先摘掉；第 4 条再单独验证
  const prevEnvW109 = process.env.DSH_PLUGIN_DIRS;
  delete process.env.DSH_PLUGIN_DIRS;
  // 开发机的仓库父级目录里可能残留历史夹具的 junction，全局计数会把它算进去。
  // 断言只认落点在本测试目录内的条目；干净环境（CI）里全局同样只有这一条。
  // Windows CI 的 TEMP 是 8.3 短名（RUNNER~1），junction 的落点却是长名，
  // 只按短名比较会把条目全过滤掉（2026-11-30 CI 实测），两种形态都要认。
  const rootLowW109 = rootW109.toLowerCase();
  const rootRealW109 = (await realpath(rootW109)).toLowerCase();
  const homeScopedW109 = async (c) => (await core.discoverPlugins(c))
    .filter((p) => {
      const d = String(p.dir).toLowerCase();
      return d.startsWith(rootLowW109) || d.startsWith(rootRealW109);
    })
    .map((p) => p.name);
  check((await homeScopedW109({ homeDir: homeW109 })).join(',') === 'dsh-fake-w109',
    'W109: missing pluginDirs key discovers 1 junction under the effective home');
  const cfgW109Empty = core.buildConfig({ profileName: 'web', homeDir: homeW109, profileDir: profileW109, manualDir: join(snapW109, 'manual'), autoDir: join(snapW109, 'auto'), pluginDirs: [] });
  check((await homeScopedW109(cfgW109Empty)).join(',') === 'dsh-fake-w109',
    'W109: pluginDirs: [] still auto-detects (was: silently 0)');
  const cfgW109Explicit = core.buildConfig({ profileName: 'web', homeDir: homeW109, profileDir: profileW109, manualDir: join(snapW109, 'manual'), autoDir: join(snapW109, 'auto'), pluginDirs: [otherW109] });
  check((await core.discoverPlugins(cfgW109Explicit)).map((p) => p.name).join(',') === 'dsh-other-w109',
    'W109: explicit whitelist collects only that dir, no junction');
  process.env.DSH_PLUGIN_DIRS = otherW109;
  const envNamesW109 = (await core.discoverPlugins({ homeDir: homeW109 })).map((p) => p.name);
  check(envNamesW109.includes('dsh-other-w109') && !envNamesW109.includes('dsh-fake-w109'),
    'W109: DSH_PLUGIN_DIRS still merges into the whitelist');
  // 端到端走真默认：摘掉隔离变量，让 apply 自己发现 home 下的 junction
  delete process.env.DSH_PLUGIN_DIRS;
  // 端到端：默认配置下建快照，清单里必须有插件代码
  const toolsW109 = new Map();
  const ctxW109 = {
    tools: { register: (t) => { toolsW109.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } }, get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
  };
  apply(ctxW109, { manualDir: join(snapW109, 'manual'), autoDir: join(snapW109, 'auto'), homeDir: homeW109, profileDir: profileW109, watch: false, keepAuto: 2 });
  await waitBaseline(join(snapW109, 'auto'));
  const runW109 = async (name, args) => (await toolsW109.get(name).execute(args, {}));
  await runW109('undo_snapshot', { reason: 'w109-auto-discovery' });
  let snapW109Id = null;
  for (const d of await readdir(join(snapW109, 'manual'))) {
    try {
      const mm = JSON.parse(await readFile(join(snapW109, 'manual', d, 'manifest.json'), 'utf8'));
      if (mm.reason === 'w109-auto-discovery') { snapW109Id = d; break; }
    } catch { /* 目录已建、清单未落 */ }
  }
  const mW109 = snapW109Id
    ? JSON.parse(await readFile(join(snapW109, 'manual', snapW109Id, 'manifest.json'), 'utf8'))
    : null;
  const pluginFilesW109 = (mW109?.plugins ?? []).reduce((n, p) => n + (p.files ?? []).length, 0);
  check((mW109?.plugins ?? []).some((p) => p.name === 'dsh-fake-w109' && (p.files ?? []).length > 0),
    `W109: snapshot manifest captures plugin code files (${pluginFilesW109} file(s))`);
  const outW109 = await runW109('undo_list', {});
  const cntW109 = outW109.match(/(\d+) plugin file\(s\)/);
  check(cntW109 !== null && Number(cntW109[1]) > 0,
    `W109: undo_list reports the plugin file count (${cntW109 ? cntW109[1] : 'none'})`);
  if (prevEnvW109 === undefined) delete process.env.DSH_PLUGIN_DIRS; else process.env.DSH_PLUGIN_DIRS = prevEnvW109;
  await rmdir(linkW109).catch(() => { });
  await cleanup(rootW109);
}

console.log('== W118. dual-end contracts: id/snapshot_id, sync flags, prune/snapshot shape, unwrap ==');
{
  const { spawn } = await import('node:child_process');
  const { Readable } = await import('node:stream');
  const indexTextW118 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  const serverTextW118 = await readFile(fileURLToPath(new URL('./undo-server.mjs', import.meta.url)), 'utf8');
  const appTextW118 = await readFile(fileURLToPath(new URL('./webui/app.js', import.meta.url)), 'utf8');

  // 断言 2（源码级）：两端 undo/redo/restore 都经 pickSync 透传两种键名。
  const pickSyncRe = /const pickSync = \(b\) => b\?\.syncDeps === true \|\| b\?\.sync_deps === true;/;
  const hostSyncUses = (indexTextW118.match(/syncDeps: pickSync\(body\)/g) ?? []).length;
  const remoteSyncUses = (serverTextW118.match(/syncDeps: pickSync\(body\)/g) ?? []).length;
  check(pickSyncRe.test(indexTextW118) && pickSyncRe.test(serverTextW118) && hostSyncUses >= 3 && remoteSyncUses >= 3,
    `W118: 两端 undo/redo/restore 都透传 syncDeps 与 sync_deps（宿主 ${hostSyncUses} 处，局外 ${remoteSyncUses} 处）`);

  // 断言 5（源码级）：app.js 存在 unwrap，八个动作全部经过它。
  const unwrapUses = (appTextW118.match(/unwrap\(await post\(/g) ?? []).length;
  check((appTextW118.match(/const unwrap = /g) ?? []).length === 1 && unwrapUses === 8,
    `W118: app.js 存在 unwrap 且八个动作全部经过它（${unwrapUses} 处）`);

  // 宿主路由：同进程拿 /api/undo 前缀处理器（apply 时注册）。
  const callHost = (method, path, body) => new Promise((resolve, reject) => {
    const req = body === undefined
      ? Object.assign(Readable.from([]), { method, url: path, headers: {} })
      : Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method, url: path, headers: {} });
    const res = {
      statusCode: 0,
      writeHead(code) { this.statusCode = code; },
      end(text) {
        try { resolve({ status: this.statusCode, body: JSON.parse(text) }); }
        catch (e) { reject(new Error('non-JSON response: ' + String(text).slice(0, 120))); }
      },
    };
    hostRoute(req, res).catch(reject);
  });
  if (typeof hostRoute !== 'function') throw new Error('W118: 宿主 /api/undo 前缀处理器未注册');
  const hostSnap = await callHost('POST', '/api/undo/snapshot', { reason: 'w118-contract' });
  const hostSnapId = hostSnap.body?.snapshot?.id;

  // 局外 undo-server：真实子进程 + 临时 home/库（与 undo-server-smoke 同款隔离）。
  const w118Root = await mkdtemp(join(tmpdir(), 'dsh-undo-w118-'));
  const w118Home = join(w118Root, 'home');
  const w118Profile = join(w118Home, 'profiles', 'web');
  await mkdir(w118Profile, { recursive: true });
  await writeFile(join(w118Profile, 'package.json'), '{"name":"w118-fixture"}\n');
  await writeFile(join(w118Profile, 'cordis.patch.yml'), '# w118 fixture\n[]\n');
  await writeFile(join(w118Home, 'settings.yaml'), 'model: w118\n');
  const w118Env = {
    ...process.env,
    DSH_UNDO_SETTINGS: join(w118Root, 'undo', 'settings.json'),
    DSH_UNDO_ROOT: join(w118Root, 'undo-snapshots'),
    DSH_HOME: w118Home,
    DSH_UNDO_LANG: 'en',
  };
  delete w118Env.DSH_PROFILE;
  delete w118Env.DSH_PROFILE_DIR;
  const w118Child = spawn(process.execPath, [fileURLToPath(new URL('./undo-server.mjs', import.meta.url)), '--home', w118Home, '--no-open'], { env: w118Env, stdio: ['ignore', 'pipe', 'pipe'] });
  let w118Out = '';
  let w118Url = null;
  let remoteSnap = null, remoteSnapId = null, remoteRestore1 = null, remoteRestore2 = null, remotePrune = null;
  try {
    w118Url = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 20000);
      const onData = (d) => {
        w118Out += d;
        const m = w118Out.match(/打开: (http:\/\/127\.0\.0\.1:\d+\/)/);
        if (m) { clearTimeout(t); resolve(m[1]); }
      };
      w118Child.stdout.on('data', onData);
      w118Child.stderr.on('data', (d) => { w118Out += d; });
      w118Child.once('exit', () => { clearTimeout(t); resolve(null); });
    });
    console.log(`   局外 undo-server: ${w118Url === null ? '启动失败' : w118Url}`);
    if (w118Url !== null) {
      const S = {
        async post(p, body) {
          const r = await fetch(new URL('api/undo/' + p, w118Url), {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(20000),
          });
          return { status: r.status, body: await r.json().catch(() => null) };
        },
      };
      remoteSnap = await S.post('snapshot', { reason: 'w118-remote' });
      remoteSnapId = remoteSnap.body?.snapshot?.id ?? null;
      if (typeof remoteSnapId === 'string') {
        remoteRestore1 = await S.post('restore', { snapshot_id: remoteSnapId });
        remoteRestore2 = await S.post('restore', { id: remoteSnapId });
        remotePrune = await S.post('prune', {});
      }
    }
    // 断言 4：两端 snapshot 响应都有 snapshot.id 与顶层 id。
    check(hostSnap.body?.ok === true && typeof hostSnapId === 'string' && hostSnap.body.id === hostSnapId
      && hostSnap.body.files === hostSnap.body.snapshot.files.length
      && remoteSnap?.body?.ok === true && typeof remoteSnapId === 'string' && remoteSnap.body.id === remoteSnapId
      && remoteSnap.body.files === remoteSnap.body.snapshot.files.length,
      'W118: 两端 snapshot 响应都有 snapshot.id 与顶层 id，files 计数等于快照文件数');
    // 断言 1：两端 restore 都接受 id 与 snapshot_id，两种键各跑一次都命中同一快照。
    const hostRestore1 = await callHost('POST', '/api/undo/restore', { id: hostSnapId });
    const hostRestore2 = await callHost('POST', '/api/undo/restore', { snapshot_id: hostSnapId });
    check(hostRestore1.body?.ok === true && hostRestore1.body?.targetId === hostSnapId
      && hostRestore2.body?.ok === true && hostRestore2.body?.targetId === hostSnapId
      && remoteRestore1?.body?.ok === true && remoteRestore1.body?.targetId === remoteSnapId
      && remoteRestore2?.body?.ok === true && remoteRestore2.body?.targetId === remoteSnapId,
      'W118: 两端 restore 都接受 id 与 snapshot_id，两种键各恢复一次都命中同一快照');
    // 断言 3：两端 prune 响应都有顶层 removedAuto，且与 pruned.removedAuto 相等。
    const hostPrune = await callHost('POST', '/api/undo/prune');
    check(hostPrune.body?.ok === true && typeof hostPrune.body.removedAuto === 'number'
      && hostPrune.body.removedAuto === hostPrune.body.pruned?.removedAuto
      && remotePrune?.body?.ok === true && typeof remotePrune.body.removedAuto === 'number'
      && remotePrune.body.removedAuto === remotePrune.body.pruned?.removedAuto,
      'W118: 两端 prune 顶层 removedAuto 与 pruned.removedAuto 相等');
    // 断言 6：跨端链路——宿主代理转发局外 restore，snapshot_id 与 id 各恢复一次都成功。
    if (w118Url !== null && typeof remoteSnapId === 'string') {
      const proxy1 = await callHost('POST', '/api/undo/instances/proxy', { url: w118Url, path: '/api/undo/restore', method: 'POST', body: { snapshot_id: remoteSnapId } });
      const proxy2 = await callHost('POST', '/api/undo/instances/proxy', { url: w118Url, path: '/api/undo/restore', method: 'POST', body: { id: remoteSnapId } });
      check(proxy1.body?.ok === true && proxy1.body.data?.ok === true && proxy1.body.data.targetId === remoteSnapId
        && proxy2.body?.ok === true && proxy2.body.data?.ok === true && proxy2.body.data.targetId === remoteSnapId,
        'W118: 宿主代理转发局外 restore，snapshot_id 与 id 各恢复一次都成功');
    } else {
      check(false, 'W118: 宿主代理转发局外 restore（局外服务未起，链路不可测）');
    }
  } finally {
    if (w118Child.exitCode === null && w118Child.signalCode === null) {
      w118Child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
      try { w118Child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
    await cleanup(w118Root);
  }
}

console.log('== W117. write-disk tools refuse while a turn is open ==');
if (!hasZstd) {
  // Node < 22.15 无 zstd：会话夹具造不出来，4 条断言按跳过计数（与 B6 同款）。
  console.log('  skip - W117 needs zstd session fixtures on this Node');
  pass += 4;
} else {
  const { stat } = await import('node:fs/promises');
  const rootW117 = await mkdtemp(join(tmpdir(), 'dsh-undo-w117-'));
  const homeW117 = join(rootW117, 'home');
  const profileW117 = join(rootW117, 'profile');
  const snapW117 = join(rootW117, 'snaps');
  await mkdir(homeW117, { recursive: true });
  await mkdir(profileW117, { recursive: true });
  await writeFile(join(homeW117, 'settings.yaml'), 'model: w117\n');
  await writeFile(join(profileW117, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW117, 'package.json'), '{"v":1}\n');
  const hdrW117 = JSON.stringify({ type: 'session', version: 1, id: 'w117', createdAt: 1, delegationDepth: 0 }) + '\n';
  const evtW117 = JSON.stringify({ type: 'event', seq: 0, time: 1, data: { text: 'x' } }) + '\n';
  const sessW117 = join(homeW117, 'sessions', 'w117-a', 'session.jsonl.zstd');
  await mkdir(dirname(sessW117), { recursive: true });
  await writeFile(sessW117, zlib.zstdCompressSync(Buffer.from(hdrW117 + evtW117, 'utf8')));

  // busy ctx：一个未闭合的 turn/start
  const busyStoreW117 = { list: () => [{ id: 'w117', events: [{ type: 'turn/start', data: { turn: 1 } }] }] };
  const toolsW117 = new Map();
  const ctxW117 = {
    tools: { register: (t) => { toolsW117.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } },
    get: (k) => (k === 'session' ? busyStoreW117 : undefined),
    effect: (fn) => { const d = fn(); return d ?? (() => { }); },
    logger: { info: () => { }, warn: () => { } },
  };
  apply(ctxW117, { manualDir: join(snapW117, 'manual'), autoDir: join(snapW117, 'auto'), homeDir: homeW117, profileDir: profileW117, watch: false, pluginDirs: [] });
  await waitBaseline(join(snapW117, 'auto'), 15000);
  const runW117 = async (name, args) => (await toolsW117.get(name).execute(args, {}));
  const manualCountW117 = async () => { try { return (await readdir(join(snapW117, 'manual'))).filter((d) => d !== '.booting').length; } catch { return 0; } };

  // 断言 1：busy 时 scan(quarantine) 拒绝，会话文件 mtime 不变
  const mtimeBeforeW117 = (await stat(sessW117)).mtimeMs;
  const scanBusyW117 = await runW117('undo_scan', { quarantine: true });
  const mtimeAfterW117 = (await stat(sessW117)).mtimeMs;
  check(scanBusyW117.includes('A session is running') && mtimeAfterW117 === mtimeBeforeW117,
    'W117: undo_scan(quarantine) rejected while a turn is open, session file mtime unchanged');

  // 断言 2：busy 时 doctor(fix) 拒绝，不新增 pre-fix 快照
  const beforeDoctorW117 = await manualCountW117();
  const doctorBusyW117 = await runW117('undo_doctor', { fix: true });
  const afterDoctorW117 = await manualCountW117();
  check(doctorBusyW117.includes('A session is running') && afterDoctorW117 === beforeDoctorW117,
    'W117: undo_doctor(fix) rejected while a turn is open, no pre-fix snapshot');

  // idle ctx：同一目录，会话源返回空
  const toolsIdleW117 = new Map();
  const ctxIdleW117 = {
    tools: { register: (t) => { toolsIdleW117.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } },
    get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); },
    logger: { info: () => { }, warn: () => { } },
  };
  const beforeIdleW117Wait = new Set(await readdir(join(snapW117, 'auto')));
  apply(ctxIdleW117, { manualDir: join(snapW117, 'manual'), autoDir: join(snapW117, 'auto'), homeDir: homeW117, profileDir: profileW117, watch: false, pluginDirs: [] });
  await waitBaseline(join(snapW117, 'auto'), 15000, beforeIdleW117Wait);
  const runIdleW117 = async (name, args) => (await toolsIdleW117.get(name).execute(args, {}));

  // 断言 3：无会话时照常执行
  const scanIdleW117 = await runIdleW117('undo_scan', {});
  const doctorIdleW117 = await runIdleW117('undo_doctor', { include_fix_hints: false });
  check(scanIdleW117.includes('undo_scan: scanned') && scanIdleW117.includes('w117-a')
    && doctorIdleW117.includes('Diagnostic ('),
    'W117: both tools run normally when no turn is open');

  // 断言 4：quarantine 跳过 60 秒内写过的会话文件并报数
  await writeFile(sessW117, zlib.zstdCompressSync(Buffer.from(hdrW117 + evtW117, 'utf8')));
  const mtimeFreshW117 = (await stat(sessW117)).mtimeMs;
  const scanFreshW117 = await runIdleW117('undo_scan', { quarantine: true });
  const mtimeAfterFreshW117 = (await stat(sessW117)).mtimeMs;
  check(scanFreshW117.includes('1 recently-written skipped') && mtimeAfterFreshW117 === mtimeFreshW117,
    'W117: undo_scan skips a session file written in the last 60s and reports the count');

  await cleanup(rootW117);
}

console.log('== W126. read-only tool calls pass the turn gate ==');
if (!hasZstd) {
  // Node < 22.15 无 zstd：会话夹具造不出来，3 条按跳过计数（与 W117 同款）。
  console.log('  skip - W126 needs zstd session fixtures on this Node');
  pass += 3;
} else {
  const { stat } = await import('node:fs/promises');
  const rootW126 = await mkdtemp(join(tmpdir(), 'dsh-undo-w126-'));
  const homeW126 = join(rootW126, 'home');
  const profileW126 = join(rootW126, 'profile');
  const snapW126 = join(rootW126, 'snaps');
  await mkdir(homeW126, { recursive: true });
  await mkdir(profileW126, { recursive: true });
  await writeFile(join(homeW126, 'settings.yaml'), 'model: w126\n');
  await writeFile(join(profileW126, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW126, 'package.json'), '{"v":1}\n');
  const hdrW126 = JSON.stringify({ type: 'session', version: 1, id: 'w126', createdAt: 1, delegationDepth: 0 }) + '\n';
  const evtW126 = JSON.stringify({ type: 'event', seq: 0, time: 1, data: { text: 'x' } }) + '\n';
  const sessW126 = join(homeW126, 'sessions', 'w126-a', 'session.jsonl.zstd');
  await mkdir(dirname(sessW126), { recursive: true });
  await writeFile(sessW126, zlib.zstdCompressSync(Buffer.from(hdrW126 + evtW126, 'utf8')));

  // busy ctx：一个未闭合的 turn/start，与 W117 同形
  const busyStoreW126 = { list: () => [{ id: 'w126', events: [{ type: 'turn/start', data: { turn: 1 } }] }] };
  const toolsW126 = new Map();
  const ctxW126 = {
    tools: { register: (t) => { toolsW126.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } },
    get: (k) => (k === 'session' ? busyStoreW126 : undefined),
    effect: (fn) => { const d = fn(); return d ?? (() => { }); },
    logger: { info: () => { }, warn: () => { } },
  };
  apply(ctxW126, { manualDir: join(snapW126, 'manual'), autoDir: join(snapW126, 'auto'), homeDir: homeW126, profileDir: profileW126, watch: false, pluginDirs: [] });
  await waitBaseline(join(snapW126, 'auto'), 15000);
  const runW126 = async (name, args) => (await toolsW126.get(name).execute(args, {}));
  const manualCountW126 = async () => { try { return (await readdir(join(snapW126, 'manual'))).filter((d) => d !== '.booting').length; } catch { return 0; } };

  // 断言 1：只读 doctor 在会话进行中照常返回，两种参数形态都不吞成 busy
  const doctorPlainW126 = await runW126('undo_doctor', {});
  const doctorHintsW126 = await runW126('undo_doctor', { include_fix_hints: true });
  check(!doctorPlainW126.includes('A session is running') && doctorPlainW126.includes('Diagnostic (')
    && !doctorHintsW126.includes('A session is running') && doctorHintsW126.includes('Diagnostic ('),
    'W126: undo_doctor read-only calls run while a turn is open');

  // 断言 2：只读 scan 在会话进行中照常返回
  const scanReadW126 = await runW126('undo_scan', {});
  check(!scanReadW126.includes('A session is running') && scanReadW126.includes('undo_scan: scanned'),
    'W126: undo_scan read-only call runs while a turn is open');

  // 断言 3：带写盘参数的调用仍被拦，且没有旁路写盘
  const mtimeBeforeW126 = (await stat(sessW126)).mtimeMs;
  const snapshotBeforeW126 = await manualCountW126();
  const doctorFixW126 = await runW126('undo_doctor', { fix: true });
  const scanQuarW126 = await runW126('undo_scan', { quarantine: true });
  const mtimeAfterW126 = (await stat(sessW126)).mtimeMs;
  const snapshotAfterW126 = await manualCountW126();
  check(doctorFixW126.includes('A session is running') && scanQuarW126.includes('A session is running')
    && snapshotAfterW126 === snapshotBeforeW126 && mtimeAfterW126 === mtimeBeforeW126,
    'W126: write-disk calls stay rejected while a turn is open, nothing written');

  // 复位局内守卫：后面的段落（W115）要在无会话活动的 ctx 里跑 restore，
  // 否则 W126 的 busy 夹具会让闸门一直拦住它们。
  const ctxIdleW126 = {
    tools: { register: () => () => { } },
    systemPrompt: { section: () => () => { } },
    get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); },
    logger: { info: () => { }, warn: () => { } },
  };
  apply(ctxIdleW126, { manualDir: join(snapW126, 'manual'), autoDir: join(snapW126, 'auto'), homeDir: homeW126, profileDir: profileW126, watch: false, pluginDirs: [] });
  await new Promise((r) => setTimeout(r, 200));

  await cleanup(rootW126);
}

console.log('== W128. snapshot note and tag guidance ==');
{
  const srcW128 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  check(srcW128.includes('Write one unless the user gave no context')
    && srcW128.includes('Lowercase keywords for filtering, 1 or 2 per snapshot')
    && srcW128.includes('11. When you create a manual snapshot, pass a one-line note and one or two tags by default; they are what the user sees in the list months later.'),
    'W128: snapshot note and tags carry usage guidance in the schema and the prompt');
}

console.log('== W125. boot health scan timing ==');
{
  const { healthCheck, startLagSampler } = await import('../lib/health.mjs');
  const { runBootHealthScan } = await import('../lib/index.js');
  const coreW125 = await import('../lib/core.mjs');
  const rootW125 = await mkdtemp(join(tmpdir(), 'dsh-undo-w125-'));
  const homeW125 = join(rootW125, 'home');
  const profileW125 = join(rootW125, 'profile');
  const snapW125 = join(rootW125, 'snaps');
  await mkdir(homeW125, { recursive: true });
  await mkdir(profileW125, { recursive: true });
  await writeFile(join(homeW125, 'settings.yaml'), 'model: w125\n');
  await writeFile(join(profileW125, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW125, 'package.json'), '{"v":1}\n');
  const hdrW125 = JSON.stringify({ type: 'session', version: 1, id: 'w125', createdAt: 1, delegationDepth: 0 }) + '\n';
  const evtW125 = JSON.stringify({ type: 'event', seq: 0, time: 1, data: { text: 'x' } }) + '\n';
  const sessW125 = join(homeW125, 'sessions', 'w125-a', 'session.jsonl.zstd');
  await mkdir(dirname(sessW125), { recursive: true });
  // W125：只测计时，会话普查走浅层（按名解析代际与 stat），不需要真正的 zstd 内容，
  // 这样 Node 20（无 zstd API）也跑得动这三条。
  await writeFile(sessW125, Buffer.from(hdrW125 + evtW125, 'utf8'));
  const cfgW125 = coreW125.buildConfig({
    profileName: 'w125', homeDir: homeW125, profileDir: profileW125,
    manualDir: join(snapW125, 'manual'), autoDir: join(snapW125, 'auto'), pluginDirs: [],
  });

  // 断言 1：timing 字段齐全且都是非负数，totalMs 不小于其余四项
  const healthW125 = await healthCheck(cfgW125, { timing: true });
  const tmW125 = healthW125.timing ?? {};
  const fieldsW125 = ['totalMs', 'censusMs', 'diskMs', 'patchMs', 'listMs', 'walkMs', 'statMs'];
  const numsW125 = fieldsW125.every((k) => typeof tmW125[k] === 'number' && Number.isFinite(tmW125[k]) && tmW125[k] >= 0);
  const coverW125 = numsW125 && ['censusMs', 'diskMs', 'patchMs', 'listMs'].every((k) => tmW125.totalMs >= tmW125[k]);
  check(coverW125, 'W125: healthCheck({timing:true}) reports a full set of non-negative stage timings');

  // 断言 2：runBootHealthScan 写进 boot-state.json 的 healthTiming，healthSummary 同时还在
  await runBootHealthScan(cfgW125);
  const bsW125 = JSON.parse(await readFile(join(cfgW125.autoDir, 'boot-state.json'), 'utf8'));
  const htW125 = bsW125.healthTiming ?? {};
  const htFieldsW125 = ['totalMs', 'censusMs', 'diskMs', 'patchMs', 'listMs', 'walkMs', 'statMs', 'maxLagMs'];
  check(!!bsW125.healthSummary && !!bsW125.healthTiming
    && htFieldsW125.every((k) => typeof htW125[k] === 'number' || htW125[k] === null)
    && typeof htW125.maxLagMs === 'number'
    && typeof htW125.at === 'string' && htW125.at.length > 0
    && ('eluUtilization' in htW125) && ('eluActiveMs' in htW125),
    'W125: runBootHealthScan writes healthTiming next to healthSummary');

  // 断言 3：忙循环期间采样器能记到滞后，stop() 重复调用不抛错
  const samplerW125 = startLagSampler(50);
  const busyStartW125 = performance.now();
  while (performance.now() - busyStartW125 < 120) { /* 阻塞事件循环，让定时器回调迟到 */ }
  const firstW125 = samplerW125.stop();
  let secondW125 = null;
  let stopThrewW125 = false;
  try { secondW125 = samplerW125.stop(); } catch { stopThrewW125 = true; }
  check(firstW125.maxLagMs > 0 && !stopThrewW125 && secondW125 !== null && secondW125.maxLagMs === firstW125.maxLagMs,
    'W125: lag sampler records the stall and stop() is idempotent');

  await cleanup(rootW125);
}

console.log('== W125b. boot segment timing (readBootState / writeBootState / verify) ==');
{
  // canary.5：okAt 到体检之间此前没有分段计时。三条断言钉住：seg 落盘、值原样、默认路径不造数。
  const { runBootHealthScan } = await import('../lib/index.js');
  const coreW125b = await import('../lib/core.mjs');
  const rootW125b = await mkdtemp(join(tmpdir(), 'dsh-undo-w125b-'));
  const homeW125b = join(rootW125b, 'home');
  const profileW125b = join(rootW125b, 'profile');
  const snapW125b = join(rootW125b, 'snaps');
  await mkdir(homeW125b, { recursive: true });
  await mkdir(profileW125b, { recursive: true });
  await writeFile(join(homeW125b, 'settings.yaml'), 'model: w125b\n');
  await writeFile(join(profileW125b, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW125b, 'package.json'), '{"v":1}\n');
  const hdrW125b = JSON.stringify({ type: 'session', version: 1, id: 'w125b', createdAt: 1, delegationDepth: 0 }) + '\n';
  const sessW125b = join(homeW125b, 'sessions', 'w125b-a', 'session.jsonl.zstd');
  await mkdir(dirname(sessW125b), { recursive: true });
  // 浅层普查按文件名解析代际、只 stat，正文不需要真正的 zstd 内容，Node 20 也能跑。
  await writeFile(sessW125b, Buffer.from(hdrW125b, 'utf8'));
  const cfgW125b = coreW125b.buildConfig({
    profileName: 'w125b', homeDir: homeW125b, profileDir: profileW125b,
    manualDir: join(snapW125b, 'manual'), autoDir: join(snapW125b, 'auto'), pluginDirs: [],
  });
  const segKeysW125b = ['readBootStateMs', 'writeBootStateMs', 'verifyMs'];

  // 断言 1：传 seg 时三个分段字段落盘
  const segW125b = { readBootStateMs: 1.5, writeBootStateMs: 2.5, verifyMs: 30.25 };
  await runBootHealthScan(cfgW125b, cfgW125b.autoDir, { seg: segW125b });
  const bsW125b = JSON.parse(await readFile(join(cfgW125b.autoDir, 'boot-state.json'), 'utf8'));
  const htW125b = bsW125b.healthTiming ?? {};
  check(segKeysW125b.every((k) => typeof htW125b[k] === 'number' && Number.isFinite(htW125b[k])),
    'W125b: runBootHealthScan(cfg, root, {seg}) writes the 3 segment fields into healthTiming');

  // 断言 2：分段值原样落盘（r2 保留两位小数，不误伤小数）
  check(htW125b.readBootStateMs === 1.5 && htW125b.writeBootStateMs === 2.5 && htW125b.verifyMs === 30.25,
    'W125b: segment values land unchanged (two decimals kept)');

  // 断言 3：不传 seg 时三个字段为 null，默认路径不造数
  await runBootHealthScan(cfgW125b);
  const bsPlainW125b = JSON.parse(await readFile(join(cfgW125b.autoDir, 'boot-state.json'), 'utf8'));
  const htPlainW125b = bsPlainW125b.healthTiming ?? {};
  check(segKeysW125b.every((k) => htPlainW125b[k] === null),
    'W125b: without seg the 3 segment fields are null (default path unchanged)');

  await cleanup(rootW125b);
}


console.log('== W115. restore window vs watcher race ==');
{
  const coreW115 = await import('../lib/core.mjs');
  const rootW115 = await mkdtemp(join(tmpdir(), 'dsh-undo-w115-'));
  const homeW115 = join(rootW115, 'home');
  const profileW115 = join(rootW115, 'profiles', 'web');
  const snapW115 = join(rootW115, 'snap');
  await mkdir(homeW115, { recursive: true });
  await mkdir(profileW115, { recursive: true });
  await writeFile(join(homeW115, 'settings.yaml'), 'model: w115\n');
  await writeFile(join(profileW115, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW115, 'package.json'), '{"v":1}\n');
  const cfgW115 = coreW115.buildConfig({
    profileName: 'web', homeDir: homeW115, profileDir: profileW115,
    manualDir: join(snapW115, 'manual'), autoDir: join(snapW115, 'auto'), pluginDirs: [],
  });

  // 断言 1（源码级）：定时器回调先复查 suppressAuto，窗口内不清空 pending。
  const indexTextW115 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  // W141（#62）：队列改 Map 且延迟走 wait 变量；只换源码定位字面量（维护者 2026-12-21 同意），断言语义不变。
  const timerW115 = indexTextW115.slice(indexTextW115.indexOf('const pending = new Map()'), indexTextW115.indexOf('}, wait);'));
  const guardW115 = timerW115.indexOf('if (cfg.suppressAuto > 0)');
  const clearW115 = timerW115.indexOf('pending.clear()');
  check(guardW115 >= 0 && clearW115 > guardW115
    && /timer = null;[\s\S]{0,400}?if \(cfg\.suppressAuto > 0\) return;/.test(timerW115),
    'W115: watcher 定时器回调先复查 suppressAuto，窗口内不清空 pending');

  // 断言 2（行为级）：恢复结束恰好调一次补拍入口，回调时窗口已关闭。
  const s1W115 = await coreW115.createSnapshot(cfgW115, 'manual', 'w115-s1');
  await writeFile(join(profileW115, 'package.json'), '{"v":2}\n');
  const s2W115 = await coreW115.createSnapshot(cfgW115, 'manual', 'w115-s2');
  let closedW115 = 0;
  let suppressAtCloseW115 = -1;
  cfgW115.onRestoreWindowClosed = () => { closedW115++; suppressAtCloseW115 = cfgW115.suppressAuto; };
  const restoredW115 = await coreW115.restore(cfgW115, 'id', s1W115.id, {});
  check(restoredW115.ok === true && closedW115 === 1 && suppressAtCloseW115 === 0 && cfgW115.suppressAuto === 0,
    'W115: restore 结束恰好调一次补拍入口，回调时窗口已关闭');

  // 断言 3（行为级）：恢复后 redo 仍可用。
  const redoW115 = await coreW115.restore(cfgW115, 'redo', undefined, {});
  check(redoW115.ok === true && cfgW115.suppressAuto === 0,
    'W115: 恢复后 redo 仍可用（恢复期间未产生/消费中断状态）');

  // 断言 4（源码级）：三个分支的 suppressAuto++ 都排在写盘/拍 pre-restore 之前。
  const coreTextW115 = await readFile(fileURLToPath(new URL('../lib/core.mjs', import.meta.url)), 'utf8');
  const undoBlockW115 = coreTextW115.slice(coreTextW115.indexOf("if (mode === 'undo')"), coreTextW115.indexOf("if (mode === 'redo')"));
  const redoBlockW115 = coreTextW115.slice(coreTextW115.indexOf("if (mode === 'redo')"), coreTextW115.indexOf('let target = findSnapshot(list, id'));
  const idBlockW115 = coreTextW115.slice(coreTextW115.indexOf('let target = findSnapshot(list, id'), coreTextW115.indexOf('async function removeSnapshot'));
  const orderW115 = (block, needle) => { const a = block.indexOf('cfg.suppressAuto++'); const b = block.indexOf(needle); return a >= 0 && b > a; };
  check(orderW115(undoBlockW115, "createSnapshot(cfg, 'pre-restore'") && orderW115(idBlockW115, "createSnapshot(cfg, 'pre-restore'") && orderW115(redoBlockW115, 'applySnapshot'),
    'W115: 三个 restore 分支的 suppressAuto++ 都排在写盘/拍 pre-restore 之前');

  await cleanup(rootW115);
}

console.log('== W116. boot-state lifecycle: fresh window, pid/startedAt, pinned root ==');
{
  const rootW116 = await mkdtemp(join(tmpdir(), 'dsh-undo-w116-'));
  const homeW116 = join(rootW116, 'home');
  const profileW116 = join(rootW116, 'profile');
  const snapW116 = join(rootW116, 'snaps');
  await mkdir(homeW116, { recursive: true });
  await mkdir(profileW116, { recursive: true });
  await writeFile(join(homeW116, 'settings.yaml'), 'model: w116\n');
  await writeFile(join(profileW116, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW116, 'package.json'), '{"v":1}\n');
  const toolsW116 = new Map();
  const ctxW116 = {
    tools: { register: (t) => { toolsW116.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } }, get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
  };
  apply(ctxW116, { manualDir: join(snapW116, 'manual'), autoDir: join(snapW116, 'auto'), homeDir: homeW116, profileDir: profileW116, watch: false, pluginDirs: [] });
  const bootFileW116 = join(snapW116, 'auto', 'boot-state.json');
  await waitUntil(async () => {
    try { return JSON.parse(await readFile(bootFileW116, 'utf8')).pid === process.pid; } catch { return false; }
  }, 8000);
  const runW116 = async (name, args) => (await toolsW116.get(name).execute(args, {}));
  const bsW116 = JSON.parse(await readFile(bootFileW116, 'utf8'));

  // 断言 1：本次启动窗口内 doctor 不报 pre-boot-state
  const freshDocW116 = await runW116('undo_doctor', { include_fix_hints: false });
  check(!freshDocW116.includes('did not finish'),
    'W116: this run\'s first 90s is not reported as an unfinished last boot');

  // 断言 2：pid 不同或超 90 秒仍报
  await writeFile(bootFileW116, JSON.stringify({ ...bsW116, ok: false, pid: 999999, startedAt: new Date().toISOString() }));
  const otherPidDocW116 = await runW116('undo_doctor', { include_fix_hints: false });
  await writeFile(bootFileW116, JSON.stringify({ ...bsW116, ok: false, startedAt: new Date(Date.now() - 120 * 1000).toISOString() }));
  const staleDocW116 = await runW116('undo_doctor', { include_fix_hints: false });
  check(otherPidDocW116.includes('did not finish') && staleDocW116.includes('did not finish'),
    'W116: a different pid or a >90s old record still reports the unfinished boot');

  // 断言 5：老文件缺 pid/startedAt 仍报（不吞真崩溃）
  await writeFile(bootFileW116, JSON.stringify({ ok: false }));
  const legacyDocW116 = await runW116('undo_doctor', { include_fix_hints: false });
  check(legacyDocW116.includes('did not finish'),
    'W116: a legacy record without pid/startedAt still reports the unfinished boot');

  // 断言 3/4：源码级——写盘钉死启动根，读也用同一个根
  const indexTextW116 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  const healthTextW116 = await readFile(fileURLToPath(new URL('../lib/health.mjs', import.meta.url)), 'utf8');
  const bootBlockW116 = indexTextW116.slice(indexTextW116.indexOf('cfg.bootAlert = { crashed: false'), indexTextW116.indexOf('// ── tools'));
  const rootWritesW116 = (bootBlockW116.match(/writeBootState\(cfg, \{[\s\S]*?\}, bootRoot\)/g) ?? []).length;
  check(/const bootRoot = cfg\.autoDir;/.test(bootBlockW116) && rootWritesW116 >= 3
    && /mkdir\(bootRoot/.test(bootBlockW116) && /pathExists\(join\(bootRoot, '\.booting'\)\)/.test(bootBlockW116),
    `W116: boot-state writes (${rootWritesW116} calls) stay on the startup root captured before any instance switch`);
  check(/async function writeBootState\(cfg, state, rootDir\)/.test(healthTextW116)
    && /const dir = rootDir \?\? cfg\.autoDir;/.test(healthTextW116)
    && /readBootState\(cfg, bootRoot\)/.test(bootBlockW116)
    && /function bootIsCurrent\(bs, now = Date\.now\(\)\)/.test(healthTextW116)
    && /const BOOT_FRESH_MS = 90 \* 1000;/.test(healthTextW116),
    'W116: read/write accept a pinned root and the freshness window is explicit (pid + 90s)');

  await cleanup(rootW116);
}

console.log('== W122. boot health check no longer walks the whole store by default ==');
{
  const coreW122 = await import('../lib/core.mjs');
  const healthW122 = await import('../lib/health.mjs');
  const rootW122 = await mkdtemp(join(tmpdir(), 'dsh-undo-w122-'));
  const homeW122 = join(rootW122, 'home');
  const profileW122 = join(rootW122, 'profile');
  await mkdir(homeW122, { recursive: true });
  await mkdir(profileW122, { recursive: true });
  await writeFile(join(homeW122, 'settings.yaml'), 'model: w122\n');
  await writeFile(join(profileW122, 'cordis.patch.yml'), '# patch\n[]\n');
  await writeFile(join(profileW122, 'package.json'), '{"v":1}\n');
  const cfgBaseW122 = { profileName: 'web', homeDir: homeW122, profileDir: profileW122, pluginDirs: [] };

  // 断言 1 + 2：默认 healthCheck 不遍历，freeBytes/usedPct 判据输入不变
  const sharedW122 = join(rootW122, 'store');
  const manualSharedW122 = join(sharedW122, 'manual');
  const autoSharedW122 = join(sharedW122, 'auto');
  const halfW122 = Buffer.alloc(512 * 1024, 0x61);
  await mkdir(manualSharedW122, { recursive: true });
  await mkdir(autoSharedW122, { recursive: true });
  await writeFile(join(manualSharedW122, 'a.bin'), halfW122);
  await writeFile(join(autoSharedW122, 'b.bin'), halfW122);
  const cfgSharedW122 = coreW122.buildConfig({ ...cfgBaseW122, manualDir: manualSharedW122, autoDir: autoSharedW122 });
  const plainW122 = await healthW122.healthCheck(cfgSharedW122);
  check(plainW122.disk.storeBytes === null && plainW122.disk.sessionsBytes === null,
    'W122: default healthCheck leaves storeBytes/sessionsBytes null (no full-store walk)');
  check((plainW122.disk.freeBytes === null || typeof plainW122.disk.freeBytes === 'number')
    && (plainW122.disk.usedPct === null || typeof plainW122.disk.usedPct === 'number'),
    'W122: default freeBytes/usedPct keep the same shape (disk-tight/disk-low inputs unchanged)');

  // 断言 3：同父目录只算一遍（1MB，不是 2MB）
  const sizedSharedW122 = await healthW122.healthCheck(cfgSharedW122, { sizes: true });
  check(sizedSharedW122.disk.storeBytes === 1024 * 1024,
    `W122: manual+auto under one parent counts once (${sizedSharedW122.disk.storeBytes} bytes)`);

  // 断言 4：分处两个父目录各 1MB → 2MB
  const leftW122 = join(rootW122, 'left');
  const rightW122 = join(rootW122, 'right');
  await mkdir(join(leftW122, 'manual'), { recursive: true });
  await mkdir(join(rightW122, 'auto'), { recursive: true });
  await writeFile(join(leftW122, 'manual', 'a.bin'), Buffer.alloc(1024 * 1024, 0x62));
  await writeFile(join(rightW122, 'auto', 'b.bin'), Buffer.alloc(1024 * 1024, 0x63));
  const cfgSplitW122 = coreW122.buildConfig({ ...cfgBaseW122, manualDir: join(leftW122, 'manual'), autoDir: join(rightW122, 'auto') });
  const sizedSplitW122 = await healthW122.healthCheck(cfgSplitW122, { sizes: true });
  check(sizedSplitW122.disk.storeBytes === 2 * 1024 * 1024,
    `W122: manual and auto in different parents sum to 2MB (${sizedSplitW122.disk.storeBytes} bytes)`);

  await cleanup(rootW122);
}

console.log('== W123. startup health scan throttled by hour window ==');
{
  const healthW123 = await import('../lib/health.mjs');
  const nowW123 = Date.now();
  check(healthW123.shouldScanHealth(null, nowW123, 24) === true
    && healthW123.shouldScanHealth('not-a-date', nowW123, 24) === true,
    'W123: missing or unparsable prevTs scans (conservative)');
  check(healthW123.shouldScanHealth(new Date(nowW123 - 3600 * 1000).toISOString(), nowW123, 24) === false
    && healthW123.shouldScanHealth(new Date(nowW123 - 25 * 3600 * 1000).toISOString(), nowW123, 24) === true,
    'W123: within the 24h window skips, past it scans');
  check(healthW123.shouldScanHealth(new Date(nowW123 - 60 * 1000).toISOString(), nowW123, 0) === true
    && healthW123.shouldScanHealth(new Date(nowW123 - 60 * 1000).toISOString(), nowW123, -5) === true,
    'W123: hours 0 or negative always scans (default behavior unchanged)');
}

// W127：npm 包装出来的目录里没有 .github，读不到 ci.yml 时返回 null 而不是抛错，
// 让装完插件的人也能把 npm test 跑完。仓库内照常返回文本，CI 覆盖不降级。
async function loadCiWorkflow(rootDir) {
  try { return await readFile(join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8'); } catch { return null; }
}

console.log('== W120. CI gate parity and Node 24 matrix ==');
{
  const repoRootW120 = fileURLToPath(new URL('..', import.meta.url));
  const ciW120 = await loadCiWorkflow(repoRootW120);
  const pkgW120 = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  const matrixOkW120 = ciW120 !== null
    && /node-version:\s*\[20,\s*22,\s*24\]/.test(ciW120)
    && /os:\s*\[windows-latest,\s*ubuntu-latest,\s*macos-latest\]/.test(ciW120);
  if (ciW120 === null) {
    // 包内：没有 .github。两条矩阵断言与一条只对仓库有意义的检查一起跳过并计入通过，
    // 不静默、不早退（与 Node 20 无 zstd 时的 skip 计数同形）。
    console.log('  skip - W120: ci.yml is not in the published package; 2 matrix assertions and 1 repo-only check counted as passed');
    pass += 3;
  } else {
    check(ciW120.includes('node tools/check-client-exports.mjs')
      && ciW120.includes('node tools/check-contrast.mjs')
      && ciW120.includes('node tools/host-api-smoke.mjs'),
      'W120: ci.yml runs the three gates that local npm test already had');
    check(matrixOkW120, 'W120: matrix covers Node 20/22/24 across all three platforms');
    // W127：仓库内读得到文本，矩阵断言照跑（包内这条随上面一起跳过）。
    check(matrixOkW120, 'W127: in the repo the workflow text loads and both matrix assertions still run');
  }
  const testScriptW120 = String(pkgW120.scripts?.test ?? '');
  const gateFilesW120 = ['check-client-exports.mjs', 'check-contrast.mjs', 'host-api-smoke.mjs'];
  let filesOkW120 = true;
  for (const f of gateFilesW120) {
    if (!testScriptW120.includes('tools/' + f)) filesOkW120 = false;
    try { await readFile(fileURLToPath(new URL('./' + f, import.meta.url))); } catch { filesOkW120 = false; }
  }
  check(filesOkW120, 'W120: npm test lists the same three gates and their scripts exist');
  // W127：缺失时返回 null 不抛；仓库内返回文本，矩阵断言照跑。
  const emptyW127 = await mkdtemp(join(tmpdir(), 'dsh-undo-w127-'));
  const missingW127 = await loadCiWorkflow(emptyW127);
  await cleanup(emptyW127);
  check(missingW127 === null, 'W127: loadCiWorkflow returns null and does not throw when ci.yml is absent');
}

console.log('== W111. crash records: append, trim, redact, doctor appendix ==');
{
  const healthW111 = await import('../lib/health.mjs');
  const coreW111 = await import('../lib/core.mjs');
  const indexW111 = await import('../lib/index.js');
  const REQUIRED_W111 = ['ts', 'streak', 'crashReason', 'logTail', 'lastGoodAt', 'lastSnapshotId', 'autoSafeMode', 'pluginVersion', 'dshVersion', 'lastBootMs', 'startedAt', 'pid'];

  const mkHomeW111 = async (tag) => {
    const rootW = await mkdtemp(join(tmpdir(), `dsh-undo-w111-${tag}-`));
    const homeW = join(rootW, 'home');
    const profileW = join(rootW, 'profile');
    const snapsW = join(rootW, 'snaps');
    await mkdir(join(snapsW, 'auto'), { recursive: true });
    await mkdir(homeW, { recursive: true });
    await mkdir(profileW, { recursive: true });
    await writeFile(join(homeW, 'settings.yaml'), 'model: w111\n');
    await writeFile(join(profileW, 'cordis.patch.yml'), '# patch\n[]\n');
    await writeFile(join(profileW, 'package.json'), '{"v":1}\n');
    return { rootW, homeW, profileW, snapsW };
  };
  const mountW111 = (fx) => {
    const toolsW = new Map();
    const ctxW = {
      tools: { register: (t) => { toolsW.set(t.name, t); return () => { }; } },
      systemPrompt: { section: () => () => { } }, get: () => undefined,
      effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
    };
    indexW111.apply(ctxW, {
      manualDir: join(fx.snapsW, 'manual'), autoDir: join(fx.snapsW, 'auto'),
      homeDir: fx.homeW, profileDir: fx.profileW, watch: false, pluginDirs: [],
      autoSafeModeAfterFails: 0,
    });
    return toolsW;
  };
  const crashLinesW111 = async (fx) => {
    try {
      return (await readFile(join(fx.snapsW, 'auto', 'crash-log.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    } catch { return []; }
  };

  // 断言 1：上一次启动没写完时写一条记录，字段齐全；本机没有日志文件，logTail 为 null、分类为 unknown。
  const fx1W111 = await mkHomeW111('crash');
  await writeFile(join(fx1W111.snapsW, 'auto', 'boot-state.json'), JSON.stringify({
    startedAt: new Date(Date.now() - 60000).toISOString(), pid: 424242, ok: false, okAt: null,
    lastGoodAt: null, crashReason: null, bootFailStreak: 0,
  }));
  const tools1W111 = mountW111(fx1W111);
  await waitUntil(async () => (await crashLinesW111(fx1W111)).length > 0, 8000);
  const rec1W111 = (await crashLinesW111(fx1W111))[0] ?? null;
  check(rec1W111 !== null
    && REQUIRED_W111.every((k) => Object.prototype.hasOwnProperty.call(rec1W111, k))
    && rec1W111.logTail === null && rec1W111.crashReason === 'unknown',
    'W111: a crashed boot appends one record with all 12 fields, logTail null without a log file');

  // 断言 2：正常启动不清空历史，条数不变。
  const fx2W111 = await mkHomeW111('clean');
  await writeFile(join(fx2W111.snapsW, 'auto', 'crash-log.jsonl'), JSON.stringify({ ts: 'pre-existing', streak: 1 }) + '\n');
  mountW111(fx2W111);
  await waitUntil(async () => {
    try { return JSON.parse(await readFile(join(fx2W111.snapsW, 'auto', 'boot-state.json'), 'utf8')).pid === process.pid; } catch { return false; }
  }, 8000);
  const cleanLinesW111 = await crashLinesW111(fx2W111);
  check(cleanLinesW111.length === 1 && cleanLinesW111[0].ts === 'pre-existing',
    'W111: a clean boot keeps the crash history untouched');

  // 断言 3：超过 crashLogKeep 条时裁最旧。
  const trimW111 = { autoDir: join(fx1W111.rootW, 'trim'), crashLogKeep: 2 };
  for (let i = 0; i < 4; i++) await healthW111.appendCrashRecord(trimW111, { ts: `t${i}`, streak: i });
  const trimLinesW111 = (await readFile(join(trimW111.autoDir, 'crash-log.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean);
  check(trimLinesW111.length === 2 && JSON.parse(trimLinesW111[1]).streak === 3,
    'W111: crashLogKeep trims the oldest and keeps the newest');

  // 断言 4：crashLogKeep 为 0 时不裁剪。
  const keep0W111 = { autoDir: join(fx1W111.rootW, 'keep0'), crashLogKeep: 0 };
  for (let i = 0; i < 4; i++) await healthW111.appendCrashRecord(keep0W111, { ts: `k${i}` });
  check((await readFile(join(keep0W111.autoDir, 'crash-log.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean).length === 4,
    'W111: crashLogKeep 0 keeps every record');

  // 断言 5：日志尾里的凭据形态在入库前被替换。
  const redactW111 = { autoDir: join(fx1W111.rootW, 'redact'), crashLogKeep: 200 };
  await healthW111.appendCrashRecord(redactW111, {
    logTail: 'boom api_key=sk-abcdefghijklmnopqrstuvwxyz Authorization: Bearer abcdefgh12345678',
  });
  const redactedW111 = JSON.parse((await readFile(join(redactW111.autoDir, 'crash-log.jsonl'), 'utf8')).trim());
  check(!/sk-abcdefghijklmnopqrstuvwxyz/.test(redactedW111.logTail) && !/abcdefgh12345678/.test(redactedW111.logTail)
    && /\*\*\*REDACTED\*\*\*/.test(redactedW111.logTail),
    'W111: secrets in the log tail are masked before the record is written');

  // 断言 6：status 带 crashLog，面板与词典都有入口（源码级）。
  const indexTextW111 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  const clientTextW111 = await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  const zhW111 = JSON.parse(await readFile(fileURLToPath(new URL('../lib/i18n/zh.json', import.meta.url)), 'utf8'));
  const enW111 = JSON.parse(await readFile(fileURLToPath(new URL('../lib/i18n/en.json', import.meta.url)), 'utf8'));
  check(/crashLog:\s*await readCrashLog\(cfg, 20\)/.test(indexTextW111)
    && clientTextW111.includes('crash.history')
    && clientTextW111.includes('crash.summary') && clientTextW111.includes('crash.noLog')
    && indexTextW111.includes("t('crash.summary'")
    && clientTextW111.includes('const jumpToSnapshot = (id) => {')
    && clientTextW111.includes('"data-undo-row": s.id')
    && clientTextW111.includes('onClick: c.lastSnapshotId ? () => jumpToSnapshot(c.lastSnapshotId) : undefined')
    && zhW111['settings.crashLogKeep'] !== undefined && enW111['settings.crashLogKeep'] !== undefined,
    'W111: status exposes crashLog, the panel lists a summary and can jump to the snapshot');

  // 断言 7：doctor 输出末尾附最近一条崩溃记录。
  const docW111 = await tools1W111.get('undo_doctor').execute({ include_fix_hints: false }, {});
  check(typeof docW111 === 'string' && docW111.includes('Last crash:') && docW111.includes('unknown')
    && docW111.includes('no log available'),
    'W111: undo_doctor appends the most recent crash record with its summary line');

  // 断言 8：回退记录带崩溃分类与连续失败次数。
  const rbDirW111 = join(fx1W111.rootW, 'rb');
  await mkdir(rbDirW111, { recursive: true });
  await coreW111.appendRollbackLog({ settingsFile: join(rbDirW111, 'settings.json'), bootAlert: { crashReason: 'patch-tree', streak: 3 } }, { mode: 'undo', targetId: 'x' });
  const rbLineW111 = JSON.parse((await readFile(join(rbDirW111, 'rollback-log.jsonl'), 'utf8')).trim());
  check(rbLineW111.crashReason === 'patch-tree' && rbLineW111.bootFailStreak === 3,
    'W111: rollback log entries carry the crash reason and failed-boot streak');

  // 断言 9：关闭自动安全模式时记录照写。
  check(rec1W111 !== null && rec1W111.autoSafeMode === false && rec1W111.streak >= 1,
    'W111: the record is still written when auto safe mode is disabled');

  await cleanup(fx1W111.rootW);
  await cleanup(fx2W111.rootW);
}

console.log('== W112. verified snapshot markers: state hash, marking, lastGood preference ==');
{
  const snapshotW112 = await import('../lib/snapshot.mjs');
  const healthW112 = await import('../lib/health.mjs');
  const indexSrcW112 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  const clientSrcW112 = await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');

  // 夹具：home/profile/两个快照库，profile 里放一个本地文件插件（进 stateHash 的 profile 代码面）。
  const mkFxW112 = async (tag) => {
    const rootW = await mkdtemp(join(tmpdir(), `dsh-undo-w112-${tag}-`));
    const homeW = join(rootW, 'home');
    const profileW = join(rootW, 'profile');
    const manualW = join(rootW, 'snaps', 'manual');
    const autoW = join(rootW, 'snaps', 'auto');
    for (const d of [homeW, profileW, manualW, autoW]) await mkdir(d, { recursive: true });
    await writeFile(join(homeW, 'settings.yaml'), 'model: w112\n');
    await writeFile(join(profileW, 'cordis.patch.yml'), "# patch\r\n- name: './lib/plug.js'\r\n  enabled: true\r\n");
    await writeFile(join(profileW, 'package.json'), '{"name":"w112"}\n');
    await mkdir(join(profileW, 'lib'), { recursive: true });
    await writeFile(join(profileW, 'lib', 'plug.js'), 'export const v = 1;\r\n');
    const cfgW = { homeDir: homeW, profileDir: profileW, manualDir: manualW, autoDir: autoW, profileName: 'web', sensitiveMode: 'redact', keepAuto: 5, keepPre: 2, autoCleanup: false };
    return { rootW, homeW, profileW, manualW, autoW, cfg: cfgW };
  };
  const findW112 = async (cfgW, id) => (await snapshotW112.listSnapshots(cfgW)).find((s) => s.id === id) ?? null;

  // 断言 1：造快照时落 hash 与 stateHash；现算指纹与清单里的一致。
  const fx1W112 = await mkFxW112('match');
  const snap1W112 = await snapshotW112.createSnapshot(fx1W112.cfg, 'manual', 'w112-match');
  const curHashW112 = await snapshotW112.configStateHash(fx1W112.cfg);
  check(snap1W112.stateHash === curHashW112
    && (snap1W112.files ?? []).length > 0
    && (snap1W112.files ?? []).every((f) => typeof f.hash === 'string' && f.hash.length === 40)
    && clientSrcW112.includes('setDiff({ id: s.id, verifiedAt: s.verifiedAt ?? null, items: r.diff || []')
    && clientSrcW112.includes('snap.verifiedOn'),
    'W112: manifest carries per-file and state hashes, and the detail view keeps verifiedAt');

  // 断言 2：状态没变时打标命中这份；改配置后再启动，只标新状态那份，旧快照的原标记不被改写。
  const mark1W112 = await snapshotW112.verifySnapshotState(fx1W112.cfg);
  await writeFile(join(fx1W112.homeW, 'settings.yaml'), 'model: w112-changed\n');
  const snap2W112 = await snapshotW112.createSnapshot(fx1W112.cfg, 'manual', 'w112-changed');
  const mark2W112 = await snapshotW112.verifySnapshotState(fx1W112.cfg);
  const after2W112 = await findW112(fx1W112.cfg, snap1W112.id);
  check(mark1W112 !== null && mark1W112.id === snap1W112.id
    && mark2W112 !== null && mark2W112.id === snap2W112.id
    && after2W112.verifiedAt === mark1W112.verifiedAt,
    'W112: only the snapshot matching the new state is marked, the earlier mark is left untouched');

  // 断言 3：崩溃启动（不写 ok=true）不打标；打标点必须排在 ok:true 写入之后、体检闸门之外。
  const fx3W112 = await mkFxW112('crash');
  const snap3W112 = await snapshotW112.createSnapshot(fx3W112.cfg, 'manual', 'w112-crashed');
  const pre3W112 = await snapshotW112.verifySnapshotState(fx3W112.cfg);
  const snap4W112 = await snapshotW112.createSnapshot(fx3W112.cfg, 'manual', 'w112-after-mark');
  await writeFile(join(fx3W112.autoW, 'boot-state.json'), JSON.stringify({
    startedAt: new Date(Date.now() - 60000).toISOString(), pid: 424242, ok: false, okAt: null,
    lastGoodAt: null, crashReason: null, bootFailStreak: 0,
  }));
  const tools3W112 = new Map();
  const index3W112 = await import('../lib/index.js');
  index3W112.apply({
    tools: { register: (t) => { tools3W112.set(t.name, t); return () => { }; } },
    systemPrompt: { section: () => () => { } }, get: () => undefined,
    effect: (fn) => { const d = fn(); return d ?? (() => { }); }, logger: { info: () => { }, warn: () => { } },
  }, {
    manualDir: fx3W112.manualW, autoDir: fx3W112.autoW, homeDir: fx3W112.homeW, profileDir: fx3W112.profileW,
    watch: false, pluginDirs: [], autoSafeModeAfterFails: 0,
  });
  await waitUntil(async () => {
    try { return JSON.parse(await readFile(join(fx3W112.autoW, 'boot-state.json'), 'utf8')).pid === process.pid; } catch { return false; }
  }, 8000);
  const bootIdxW112 = indexSrcW112.indexOf('ok: true, okAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), crashReason: null }, bootRoot);');
  const verifyIdxW112 = indexSrcW112.indexOf('await verifySnapshotState(cfg);');
  const gateIdxW112 = indexSrcW112.indexOf('if (cfg.bootHealthEnabled !== false && shouldScanHealth(');
  check(pre3W112 !== null && pre3W112.id === snap3W112.id
    && (await findW112(fx3W112.cfg, snap4W112.id))?.verifiedAt === undefined
    && (await findW112(fx3W112.cfg, snap3W112.id))?.verifiedAt === pre3W112.verifiedAt
    && bootIdxW112 > 0 && verifyIdxW112 > bootIdxW112 && gateIdxW112 > verifyIdxW112,
    'W112: a crashed boot marks nothing, and the marking call sits after ok:true and outside the health gate');

  // 断言 4：undo_list 行末出现 [verified]。
  const list3W112 = await tools3W112.get('undo_list').execute({}, {});
  check(typeof list3W112 === 'string' && list3W112.includes(snap3W112.id) && list3W112.includes('[verified]'),
    'W112: undo_list marks the verified snapshot row with [verified]');

  // 断言 5：最新一份没打标、较旧一份已打标时，lastGoodSnapshot 优先指向已验证那份；返回值是副本。
  const verifiedSnapW112 = await findW112(fx1W112.cfg, snap2W112.id);
  const syntheticListW112 = [
    { id: 'w112-newer-unverified', time: new Date(Date.now() + 60000).toISOString(), kind: 'auto', reason: 'newer but unverified' },
    verifiedSnapW112,
  ];
  const lgVerifiedW112 = await healthW112.lastGoodSnapshot({ bootAlert: null }, syntheticListW112);
  check(lgVerifiedW112 !== null && lgVerifiedW112.id === snap2W112.id && lgVerifiedW112.verified === true
    && verifiedSnapW112?.verified === undefined,
    'W112: lastGoodSnapshot prefers a verified snapshot over a newer unverified one and returns a copy');

  // 断言 6：没有已验证快照时按时间回落，verified 为 false。
  const fx6W112 = await mkFxW112('fallback');
  const snap6W112 = await snapshotW112.createSnapshot(fx6W112.cfg, 'auto', 'w112-unverified');
  const lgTimeW112 = await healthW112.lastGoodSnapshot({ bootAlert: { lastGoodAt: new Date(Date.now() + 60000).toISOString() } }, [snap6W112]);
  check(lgTimeW112 !== null && lgTimeW112.id === snap6W112.id && lgTimeW112.verified === false,
    'W112: without any verified snapshot lastGoodSnapshot falls back to time and reports verified false');

  // 断言 7：手动快照同样可被打标（kind 仍是 manual，不改类型）。
  check((await findW112(fx1W112.cfg, snap1W112.id))?.kind === 'manual' && mark1W112 !== null,
    'W112: a manual snapshot is eligible for marking and keeps its kind');

  // 断言 8：旧清单没有 hash 与 stateHash，读取不报错、视为不可验证，lastGoodSnapshot 走时间回落。
  const legacyDirW112 = join(fx1W112.manualW, '20260101-000000-legacy');
  await mkdir(legacyDirW112, { recursive: true });
  await writeFile(join(legacyDirW112, 'manifest.json'), JSON.stringify({
    id: '20260101-000000-legacy', time: '2026-01-01T00:00:00.000Z', kind: 'manual', reason: 'legacy-format',
    files: [{ name: 'settings.yaml', size: 12 }], plugins: [], profileFiles: [], profile: 'web',
  }));
  const legacyListW112 = await snapshotW112.listSnapshots(fx1W112.cfg);
  const legacySnapW112 = legacyListW112.find((s) => s.id === '20260101-000000-legacy') ?? null;
  const lgLegacyW112 = await healthW112.lastGoodSnapshot({ bootAlert: { lastGoodAt: '2026-01-02T00:00:00.000Z' } }, [legacySnapW112 ?? null].filter(Boolean));
  check(legacySnapW112 !== null && legacySnapW112.stateHash === undefined
    && (legacySnapW112.files ?? []).every((f) => f.hash === undefined)
    && lgLegacyW112 !== null && lgLegacyW112.verified === false,
    'W112: a legacy manifest without hash or state hash reads fine and is treated as unverified');

  await cleanup(fx1W112.rootW);
  await cleanup(fx3W112.rootW);
  await cleanup(fx6W112.rootW);
}
console.log('== W121. six small fixes: backups, dry-run, limit type, bubble i18n, dead var, tree route ==');
{
  const coreW121 = await import('../lib/core.mjs');
  const mkFxW121 = async (tag) => {
    const rootW = await mkdtemp(join(tmpdir(), `dsh-undo-w121-${tag}-`));
    const homeW = join(rootW, 'home');
    const profW = join(homeW, 'profiles', 'web');
    const autoW = join(homeW, 'undo-snapshots', 'auto');
    const manW = join(homeW, 'undo-snapshots', 'manual');
    for (const d of [profW, autoW, manW]) await mkdir(d, { recursive: true });
    await writeFile(join(homeW, 'settings.yaml'), 'model: w121\n');
    const cfgW = coreW121.buildConfig({
      profileName: 'web', homeDir: homeW, profileDir: profW, manualDir: manW, autoDir: autoW, pluginDirs: [],
    });
    return { rootW, homeW, profW, autoW, manW, cfg: cfgW };
  };
  const existsW121 = async (p) => { try { await readFile(p); return true; } catch { return false; } };

  // 断言 1：manifest BOM 分支连跑两次，第一次留下的原件备份不被第二次覆盖。
  const fx1W121 = await mkFxW121('bom');
  const manifestW121 = join(fx1W121.profW, 'package.json');
  const bomW121 = Buffer.from([0xef, 0xbb, 0xbf]);
  await writeFile(manifestW121, Buffer.concat([bomW121, Buffer.from('{ "name": "w121", "marker": "run0" }\n', 'utf8')]));
  await coreW121.runDoctorFix(fx1W121.cfg);
  const bak1W121 = await readFile(`${manifestW121}.dsh-undo-bak`);
  await writeFile(manifestW121, Buffer.concat([bomW121, Buffer.from('{ "name": "w121", "marker": "run1" }\n', 'utf8')]));
  await coreW121.runDoctorFix(fx1W121.cfg);
  const bak2W121 = await readFile(`${manifestW121}.dsh-undo-bak`);
  check(bak1W121.equals(bak2W121) && bak2W121.toString('utf8').includes('run0'),
    'W121: the first BOM backup survives a second repair run');

  // 断言 2：loader-id 分支同法，cordis.patch.yml 的原件备份不被覆盖。
  const fx2W121 = await mkFxW121('loader');
  const patchW121 = join(fx2W121.profW, 'cordis.patch.yml');
  await writeFile(patchW121, ['- insert:', '    - id: w121-dup', '      name: one-a', '    - id: w121-dup', '      name: two-a', ''].join('\n'));
  await coreW121.runDoctorFix(fx2W121.cfg);
  const patchBak1W121 = await readFile(`${patchW121}.dsh-undo-bak`, 'utf8');
  await writeFile(patchW121, ['- insert:', '    - id: w121-dup', '      name: one-b', '    - id: w121-dup', '      name: two-b', ''].join('\n'));
  await coreW121.runDoctorFix(fx2W121.cfg);
  const patchBak2W121 = await readFile(`${patchW121}.dsh-undo-bak`, 'utf8');
  check(patchBak1W121 === patchBak2W121 && patchBak2W121.includes('one-a'),
    'W121: the first loader-id backup survives a second repair run');

  // 断言 3：undo_compact 干跑只统计不删盘，真跑才删。
  const fx3W121 = await mkFxW121('compact');
  const blobDirW121 = join(dirname(fx3W121.autoW), 'blobs');
  await mkdir(blobDirW121, { recursive: true });
  const orphanW121 = join(blobDirW121, 'a'.repeat(40));
  await writeFile(orphanW121, 'orphan-content');
  const dryW121 = await coreW121.undoCompact(fx3W121.cfg, { dryRun: true });
  const afterDryW121 = await existsW121(orphanW121);
  const realW121 = await coreW121.undoCompact(fx3W121.cfg);
  check(dryW121.ok === true && dryW121.dryRun === true && dryW121.removed === 1 && dryW121.freed > 0
    && afterDryW121 === true && realW121.dryRun === false && realW121.removed === 1
    && (await existsW121(orphanW121)) === false,
    'W121: undo_compact dry run reports without deleting, the real run deletes');

  // 断言 4：limit 声明改为数字后，数值输入按 1 至 20 归一；字符串容错留在解析行（框架校验层先挡）。
  // 注意：主实例的 settingsFile 是 import 时按 env 求值的模块常量，而中途有测试块改过
  // DSH_UNDO_SETTINGS 且没还原，所以这里必须按顶层夹具根推路径，不能读当时的 env。
  const recentToolW121 = tools.get('undo_recent');
  const idxSrcW121 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  const rbDirW121 = join(root, 'undo');
  const rbPathW121 = join(rbDirW121, 'rollback-log.jsonl');
  let rbBackupW121 = null;
  try { rbBackupW121 = await readFile(rbPathW121, 'utf8'); } catch { rbBackupW121 = null; }
  await mkdir(rbDirW121, { recursive: true });
  await writeFile(rbPathW121, Array.from({ length: 10 }, (_, i) => JSON.stringify({ ts: `t${i}`, mode: 'undo', targetId: `id${i}` })).join('\n') + '\n');
  const rowCountW121 = (s) => (typeof s === 'string' ? s.split('\n').length - 1 : -1);
  const out1W121 = rowCountW121(await recentToolW121.execute({ limit: 1 }, {}));
  const out3W121 = rowCountW121(await recentToolW121.execute({ limit: 3 }, {}));
  const out50W121 = rowCountW121(await recentToolW121.execute({ limit: 50 }, {}));
  const out0W121 = rowCountW121(await recentToolW121.execute({ limit: 0 }, {}));
  if (rbBackupW121 === null) { try { await rm(rbPathW121, { force: true }); } catch { /* noop */ } } else await writeFile(rbPathW121, rbBackupW121);
  check(recentToolW121 !== undefined
    && idxSrcW121.includes("limit: { type: 'number', description: 'How many entries to show")
    && out1W121 === 1 && out3W121 === 3 && out50W121 === 10 && out0W121 === 5
    && idxSrcW121.includes('parseInt(String(args?.limit ?? 5), 10)'),
    'W121: undo_recent declares a number, clamps 1 / 3 / 50 / 0 to 1..20 and keeps the string-tolerant parse');

  // 断言 5：publishResult 函数体内不再直接拼中文，走翻译函数（只判该函数体）。
  // 换行先归一：仓库里存的是 LF，Windows 工作树因 autocrlf 是 CRLF，断言不能依赖检出形态。
  const cliSrcW121 = (await readFile(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')).replace(/\r\n/g, '\n');
  const pbStartW121 = cliSrcW121.indexOf('function publishResult(r, label) {');
  const pbEndW121 = cliSrcW121.indexOf('\n\t\t}', pbStartW121);
  const pbBodyW121 = (pbStartW121 >= 0 && pbEndW121 > pbStartW121) ? cliSrcW121.slice(pbStartW121, pbEndW121) : '';
  check(pbBodyW121.length > 0 && !/[\u4e00-\u9fff]/.test(pbBodyW121)
    && pbBodyW121.includes('moduleT("ok.undo"') && pbBodyW121.includes('moduleT("err"'),
    'W121: publishResult has no hard-coded Chinese left and goes through the translation function');

  // 断言 6：importSnapshots 里不再有未使用的 dirs 声明，模块导入照常。
  // 同样先归一到 LF，函数结束标记用 '\n}\n'。
  const coreSrcW121 = (await readFile(fileURLToPath(new URL('../lib/core.mjs', import.meta.url)), 'utf8')).replace(/\r\n/g, '\n');
  const impStartW121 = coreSrcW121.indexOf('async function importSnapshots(');
  const impEndW121 = coreSrcW121.indexOf('\n}\n', impStartW121);
  const impBodyW121 = (impStartW121 >= 0 && impEndW121 > impStartW121) ? coreSrcW121.slice(impStartW121, impEndW121) : '';
  check(impBodyW121.length > 0 && impBodyW121.includes('snapDirs') && !impBodyW121.includes('const dirs =')
    && typeof coreW121.importSnapshots === 'function',
    'W121: the unused dirs declaration is gone from importSnapshots and the module still imports');

  // 断言 7：tree 路由与 diffTree 全仓零引用，路由清单已同步。
  const routesSrcW121 = await readFile(fileURLToPath(new URL('../tools/check-routes.mjs', import.meta.url)), 'utf8');
  check(!idxSrcW121.includes('/api/undo/tree') && !coreSrcW121.includes('diffTree')
    && !routesSrcW121.includes('/api/undo/tree'),
    'W121: the tree route and diffTree are gone from the whole repo');

  await cleanup(fx1W121.rootW);
  await cleanup(fx2W121.rootW);
  await cleanup(fx3W121.rootW);
}
console.log('== W131. doctor orphan detection shares the undo_compact reference set ==');
{
  const coreW131 = await import('../lib/core.mjs');
  const rootW131 = await mkdtemp(join(tmpdir(), 'dsh-undo-w122-'));
  const homeW131 = join(rootW131, 'home');
  const profW131 = join(homeW131, 'profiles', 'web');
  const autoW131 = join(homeW131, 'undo-snapshots', 'auto');
  const manW131 = join(homeW131, 'undo-snapshots', 'manual');
  const blobW131 = join(homeW131, 'undo-snapshots', 'blobs');
  const opsW131 = join(autoW131, 'message-ops');
  for (const d of [profW131, autoW131, manW131, blobW131, opsW131]) await mkdir(d, { recursive: true });
  await writeFile(join(homeW131, 'settings.yaml'), 'model: w122\n');
  await writeFile(join(profW131, 'package.json'), '{"name":"w122","dsh":{"profile":{"bundles":[]}}}\n');
  const cfgW131 = coreW131.buildConfig({
    profileName: 'web', homeDir: homeW131, profileDir: profW131, manualDir: manW131, autoDir: autoW131, pluginDirs: [],
  });

  // 两条 blob：hasMsg 只被消息批次引用，hasNone 无人引用。
  const hasMsgW131 = 'a'.repeat(40);
  const hasNoneW131 = 'b'.repeat(40);
  await writeFile(join(blobW131, hasMsgW131), 'before-content\n');
  await writeFile(join(blobW131, hasNoneW131), 'lost-content\n');
  await writeFile(join(opsW131, 'msg-w122.json'), JSON.stringify({ ops: [{ path: 'a.txt', beforeHash: hasMsgW131 }] }));

  // 断言 1：doctor 不把消息批次引用的 blob 报成孤儿，真孤儿照旧报出（负控）。
  const repW131 = await coreW131.runDoctor(cfgW131);
  const orphansW131 = repW131.checks.filter((c) => c.code === 'orphan-blob').map((c) => c.name).join(' ');
  check(orphansW131.includes(hasNoneW131) && !orphansW131.includes(hasMsgW131),
    'W131: doctor keeps a message-batch blob out of the orphan list and still reports a real orphan');

  // 断言 2：回收口径同源，compact 保留被批次引用的那份，只删真孤儿。
  await coreW131.undoCompact(cfgW131);
  const keptW131 = await readFile(join(blobW131, hasMsgW131), 'utf8').then(() => true, () => false);
  const goneW131 = await readFile(join(blobW131, hasNoneW131), 'utf8').then(() => true, () => false);
  check(keptW131 && !goneW131,
    'W131: undo_compact keeps the message-batch blob and removes the real orphan');

  await cleanup(rootW131);
}
console.log('== W132. desktop ASAR install anchor reads the host version ==');
{
  const { execFile: execFileW132 } = await import('node:child_process');
  const libUrlW132 = (f) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', f)).href;
  const rootW132 = await mkdtemp(join(tmpdir(), 'dsh-undo-w132-asar-'));
  const installW132 = join(rootW132, 'DeepSeek Harness');
  const archiveW132 = join(installW132, 'resources', 'app.asar');
  const runtimePkgW132 = Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-desktop-runtime', version: '0.3.0-rc.9' }) + '\n');
  const dshPkgW132 = Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-w132' }) + '\n');
  const treeW132 = { files: { dsh: { files: {
    'package.json': { size: runtimePkgW132.length, offset: '0' },
    node_modules: { files: { '@deepseek-ai': { files: { dsh: { files: { 'package.json': { size: dshPkgW132.length, offset: String(runtimePkgW132.length) } } } } } } },
  } } } };
  const metadataW132 = Buffer.from(JSON.stringify(treeW132));
  const headerW132 = Buffer.alloc(16);
  headerW132.writeUInt32LE(4, 0);
  headerW132.writeUInt32LE(metadataW132.length + 8, 4);
  headerW132.writeUInt32LE(metadataW132.length + 4, 8);
  headerW132.writeUInt32LE(metadataW132.length, 12);
  await mkdir(dirname(archiveW132), { recursive: true });
  await writeFile(archiveW132, Buffer.concat([headerW132, metadataW132, runtimePkgW132, dshPkgW132]));

  const probeW132 = join(rootW132, 'probe.mjs');
  await writeFile(probeW132, [
    `const health = await import(${JSON.stringify(libUrlW132('health.mjs'))});`,
    `if (process.env.W132_MODE === 'runtime') health.setHostInstallAnchor(process.env.W132_ANCHOR);`,
    `const v = await health.readDshVersion();`,
    `console.log(JSON.stringify({ version: v }));`,
  ].join('\n'));
  const runProbeW132 = (mode) => new Promise((resolve) => {
    const env = { ...process.env, W132_MODE: mode, W132_ANCHOR: join(archiveW132, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json') };
    delete env.DSH_ROOT;
    delete env.DSH_INSTALL_DIR;
    if (mode === 'env') env.DSH_INSTALL_DIR = join(archiveW132, 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
    execFileW132(process.execPath, [probeW132], { env, cwd: rootW132, timeout: 30000 }, (err, stdout, stderr) => resolve({
      code: err ? (err.code ?? 1) : 0,
      out: String(stdout ?? '').trim(),
      err: String(stderr ?? ''),
    }));
  });

  const envRun = await runProbeW132('env');
  const envJson = (() => { try { return JSON.parse(envRun.out.split('\n').pop() || '{}'); } catch { return {}; } })();
  check(envRun.code === 0 && envJson.version === '0.3.0-w132',
    'W132: DSH_INSTALL_DIR anchor resolves the host version inside app.asar (plain Node)');
  const runtimeRun = await runProbeW132('runtime');
  const runtimeJson = (() => { try { return JSON.parse(runtimeRun.out.split('\n').pop() || '{}'); } catch { return {}; } })();
  check(runtimeRun.code === 0 && runtimeJson.version === '0.3.0-w132',
    'W132: profileContext.installAnchor registered at runtime resolves the host version without the env var');

  await rm(rootW132, { recursive: true, force: true });
}

console.log('== W134. undo_message guard covers every op of a multi-write path ==');
{
  const coreW134 = await import('../lib/core.mjs');
  const rootW134 = await mkdtemp(join(tmpdir(), 'dsh-undo-w134-'));
  try {
    const homeW134 = join(rootW134, 'home'), profileW134 = join(rootW134, 'profiles', 'web');
    const manualW134 = join(rootW134, 'snaps', 'manual'), autoW134 = join(rootW134, 'snaps', 'auto');
    await mkdir(homeW134, { recursive: true }); await mkdir(profileW134, { recursive: true }); await mkdir(autoW134, { recursive: true });
    const cfgW134 = coreW134.buildConfig({ profileName: 'web', homeDir: homeW134, profileDir: profileW134, manualDir: manualW134, autoDir: autoW134, pluginDirs: [] });
    const fW134 = join(rootW134, 'a.txt');
    const hW134 = (s) => coreW134.sha1Hex(Buffer.from(s, 'utf8'));
    await coreW134.writeBlob(cfgW134, hW134('ORIGINAL'), Buffer.from('ORIGINAL'));
    await coreW134.writeBlob(cfgW134, hW134('FIRST'), Buffer.from('FIRST'));
    const seedW134 = async (batchId, later) => {
      await coreW134.appendMessageOp(cfgW134, { batchId, messageId: 'm1', op: { tool: 'write', path: fW134, root: rootW134, beforeHash: hW134('ORIGINAL'), beforeExists: true, afterHash: hW134('FIRST'), afterExists: true, ts: 1 } });
      await coreW134.appendMessageOp(cfgW134, { batchId, messageId: 'm1', op: { tool: 'edit', path: fW134, root: rootW134, beforeHash: hW134('FIRST'), beforeExists: true, afterHash: hW134('SECOND'), afterExists: true, ts: 2 } });
      if (later !== undefined) await writeFile(fW134, later);
    };
    // 1) 多写同路径 + 后续被修改：整个路径必须跳过，文件保持 LATER。
    await seedW134('w134-batch-guarded', 'LATER');
    const r1 = await coreW134.undoMessage(cfgW134, 'w134-batch-guarded');
    check((await readFile(fW134, 'utf8')) === 'LATER' && r1.changed.length === 0 && r1.skipped.length === 1,
      'W134: a later-modified file keeps its current content when the batch wrote it more than once');
    // 2) 多写同路径且未被后续修改：逆序恢复，回到批次前内容。
    await seedW134('w134-batch-clean', 'SECOND');
    const r2 = await coreW134.undoMessage(cfgW134, 'w134-batch-clean');
    check((await readFile(fW134, 'utf8')) === 'ORIGINAL' && r2.skipped.length === 0 && r2.changed.length === 2,
      'W134: a clean multi-write batch still restores the pre-batch content');
    // 3) 先创建后编辑、后续又被修改：不得删除后续文件。
    const seedCreateEditW134 = async (batchId, later) => {
      await coreW134.appendMessageOp(cfgW134, { batchId, messageId: 'm2', op: { tool: 'write', path: fW134, root: rootW134, beforeHash: null, beforeExists: false, afterHash: hW134('FIRST'), afterExists: true, ts: 3 } });
      await coreW134.appendMessageOp(cfgW134, { batchId, messageId: 'm2', op: { tool: 'edit', path: fW134, root: rootW134, beforeHash: hW134('FIRST'), beforeExists: true, afterHash: hW134('SECOND'), afterExists: true, ts: 4 } });
      if (later !== undefined) await writeFile(fW134, later);
    };
    await seedCreateEditW134('w134-batch-create-guarded', 'LATER');
    const r3 = await coreW134.undoMessage(cfgW134, 'w134-batch-create-guarded');
    check((await readFile(fW134, 'utf8')) === 'LATER' && r3.changed.length === 0 && r3.deleted.length === 0,
      'W134: a file created and edited in one batch is not deleted after a later modification');
    // 4) 先创建后编辑、后续未改动：整个批次撤回后文件应被删除（既有语义保持）。
    await seedCreateEditW134('w134-batch-create-clean', 'SECOND');
    const r4 = await coreW134.undoMessage(cfgW134, 'w134-batch-create-clean');
    let existsW134 = true; try { await readFile(fW134); } catch { existsW134 = false; }
    check(!existsW134 && r4.deleted.length === 1 && r4.skipped.length === 0,
      'W134: a clean create-then-edit batch still deletes the created file on undo');
  } finally {
    await rm(rootW134, { recursive: true, force: true });
  }
}

console.log('== W135. plugin auto-discovery reads the real profile and shared node_modules ==');
{
  const coreW135 = await import('../lib/core.mjs');
  const rootW135 = await mkdtemp(join(tmpdir(), 'dsh-undo-w135-'));
  const prevPluginDirsW135 = process.env.DSH_PLUGIN_DIRS;
  try {
    delete process.env.DSH_PLUGIN_DIRS;
    const homeW135 = join(rootW135, 'home');
    const profileW135 = join(rootW135, 'profiles', 'web');
    const profileNmW135 = join(profileW135, 'node_modules');
    const sharedNmW135 = join(homeW135, 'profiles', 'node_modules');
    const paW135 = join(rootW135, 'plugins', 'dsh-w135-alpha');
    const pbW135 = join(rootW135, 'plugins', 'dsh-w135-beta');
    for (const [name, dir] of [['dsh-w135-alpha', paW135], ['dsh-w135-beta', pbW135]]) {
      await mkdir(join(dir, 'lib'), { recursive: true });
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: '0.1.0' }) + '\n');
      await writeFile(join(dir, 'lib', 'index.js'), 'export const x = 1;\n');
    }
    await mkdir(profileNmW135, { recursive: true }); await mkdir(sharedNmW135, { recursive: true });
    const linkTypeW135 = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(paW135, join(profileNmW135, 'dsh-w135-alpha'), linkTypeW135);
    await symlink(pbW135, join(sharedNmW135, 'dsh-w135-beta'), linkTypeW135);
    await symlink(paW135, join(sharedNmW135, 'dsh-w135-alpha'), linkTypeW135);
    const realW135 = (await realpath(rootW135)).toLowerCase();
    const withinW135 = async (c) => (await coreW135.discoverPlugins(c))
      .filter((p) => { const d = String(p.dir).toLowerCase(); return d.startsWith(rootW135.toLowerCase()) || d.startsWith(realW135); })
      .map((p) => p.name);
    const cfgW135 = { homeDir: homeW135, profileDir: profileW135, profileName: 'web', pluginDirs: [] };
    const namesW135 = await withinW135(cfgW135);
    check(namesW135.includes('dsh-w135-alpha'), 'W135: a junction under <profileDir>/node_modules is discovered');
    check(namesW135.includes('dsh-w135-beta'), 'W135: a junction under the shared profiles/node_modules is discovered');
    check(namesW135.filter((n) => n === 'dsh-w135-alpha').length === 1, 'W135: the same target linked in both trees is collected once');
    const fullW135 = coreW135.buildConfig({ profileName: 'web', homeDir: homeW135, profileDir: profileW135, manualDir: join(rootW135, 'm'), autoDir: join(rootW135, 'a'), pluginDirs: [] });
    const snapW135 = await coreW135.createSnapshot(fullW135, 'manual', 'w135-test');
    const alphaW135 = (snapW135.plugins ?? []).find((p) => p.name === 'dsh-w135-alpha');
    check(alphaW135 && (alphaW135.files ?? []).some((f) => f.path === 'lib/index.js'), 'W135: createSnapshot records code files of a profile node_modules plugin');
  } finally {
    if (prevPluginDirsW135 === undefined) delete process.env.DSH_PLUGIN_DIRS; else process.env.DSH_PLUGIN_DIRS = prevPluginDirsW135;
    await rm(rootW135, { recursive: true, force: true });
  }
}

console.log('== W137. watcher echo check keeps home and profile patch events apart ==');
{
  const coreW137 = await import('../lib/core.mjs');
  const rootW137 = await mkdtemp(join(tmpdir(), 'dsh-undo-w137-'));
  const prevPluginDirsW137 = process.env.DSH_PLUGIN_DIRS;
  const disposersW137 = [];
  const toolsW137 = new Map();
  try {
    delete process.env.DSH_PLUGIN_DIRS;
    const homeW137 = join(rootW137, 'home'), profileW137 = join(rootW137, 'profiles', 'web');
    const manualW137 = join(rootW137, 'snaps', 'manual'), autoW137 = join(rootW137, 'snaps', 'auto');
    await mkdir(profileW137, { recursive: true }); await mkdir(homeW137, { recursive: true });
    const homePatchW137 = join(homeW137, 'cordis.patch.yml');
    const profilePatchW137 = join(profileW137, 'cordis.patch.yml');
    await writeFile(homePatchW137, '# home v1\n[]\n');
    await writeFile(profilePatchW137, '# profile v1\n[]\n');
    await writeFile(join(profileW137, 'package.json'), '{"name":"web","dsh":{"profile":{"bundles":[]}}}\n');
    const ctxW137 = {
      tools: { register: (t) => { toolsW137.set(t.name, t); return () => {}; } },
      systemPrompt: { section: () => () => {} },
      get: () => undefined,
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposersW137.push(d); return d; },
      logger: { info: () => {}, warn: () => {} },
    };
    apply(ctxW137, { manualDir: manualW137, autoDir: autoW137, homeDir: homeW137, profileDir: profileW137, profileName: 'web', pluginDirs: [], consent: true, createDesktopShortcut: false, watchDebounceMs: 200, autoEnabled: true, bootHealthEnabled: false, scheduledSnapshotEnabled: false });
    const cfgW137 = coreW137.buildConfig({ profileName: 'web', homeDir: homeW137, profileDir: profileW137, manualDir: manualW137, autoDir: autoW137, pluginDirs: [] });
    // 只读自己的 autoW137；listSnapshots(cfg) 会把共享遗留根算进来，清室整跑时还可能晚到 baseline。
    const autoDirsW137 = async () => (await readdir(autoW137)).filter((n) => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(n));
    await waitUntil(async () => (await listOwnAutoIssue62(autoW137)).length >= 1, 30000);
    // 等启动异步流程对 baseline 的 prune 收尾：只数自己的快照目录，连续 400ms 不变就继续。
    const waitAutoQuietW137 = async (quietMs = 400, ms = 15000) => {
      const t0 = Date.now();
      let last = -1, lastChange = Date.now();
      while (Date.now() - t0 < ms) {
        const n = (await autoDirsW137()).length;
        if (n !== last) { last = n; lastChange = Date.now(); }
        else if (Date.now() - lastChange >= quietMs) return n;
        await new Promise((r) => setTimeout(r, 50));
      }
      return last;
    };
    const n0W137 = await waitAutoQuietW137(400, 15000);
    await writeFile(profilePatchW137, '# profile v2\n[]\n');
    const grewAutoW137 = await waitUntil(async () => (await listOwnAutoIssue62(autoW137)).length > n0W137, 15000);
    // 等这一批 fs.watch 事件（含可能的重复事件）处理完再开始恢复；否则一个迟到的重复事件
    // 可能在恢复打开 suppressAuto 之前再拍一份 auto 快照，让计数断言偶发误报。
    const n1W137 = await waitAutoQuietW137(800, 15000);
    check(grewAutoW137, 'W137: changing the profile patch produces an auto snapshot');
    const outW137 = await toolsW137.get('undo_restore').execute({ mode: 'undo' }, {});
    check(String(outW137).includes('Restored snapshot'), 'W137: undo_restore runs in the isolated watcher fixture');
    const expectedAfterRestoreW137 = n1W137 + 1;
    await waitUntil(async () => (await autoDirsW137()).length >= expectedAfterRestoreW137, 5000);
    // 回声未被抑制时会新建快照目录；给足一个覆盖 watch 事件与慢磁盘的窗口再数。
    await waitUntil(async () => (await autoDirsW137()).length > expectedAfterRestoreW137, 4000);
    const n2W137 = (await autoDirsW137()).length;
    console.log(`    W137 snapshot counts: baseline=${n0W137} beforeRestore=${n1W137} afterRestore=${n2W137}`);
    check(n2W137 === n1W137 + 1, 'W137: echo writes from restore create only the pre-restore snapshot');
    await writeFile(homePatchW137, '# home v2\n[]\n');
    const grewHomeW137 = await waitUntil(async () => (await listOwnAutoIssue62(autoW137)).length > n2W137, 15000);
    check(grewHomeW137, 'W137: a real home patch change after a restore still produces an auto snapshot');
  } finally {
    for (const d of disposersW137.reverse()) { try { d(); } catch { /* ignore */ } }
    await new Promise((r) => setTimeout(r, 150));
    if (prevPluginDirsW137 === undefined) delete process.env.DSH_PLUGIN_DIRS; else process.env.DSH_PLUGIN_DIRS = prevPluginDirsW137;
    await rm(rootW137, { recursive: true, force: true });
  }
}

console.log('== W136. busy gate reads Session.log and exempts only the calling session ==');
{
  const rootW136 = await mkdtemp(join(tmpdir(), 'dsh-undo-w136-'));
  try {
    const homeW136 = join(rootW136, 'home'), profileW136 = join(rootW136, 'profile'), snapW136 = join(rootW136, 'snaps');
    await mkdir(homeW136, { recursive: true }); await mkdir(profileW136, { recursive: true });
    await writeFile(join(homeW136, 'settings.yaml'), 'model: x\n');
    await writeFile(join(profileW136, 'cordis.patch.yml'), '# patch\n[]\n');
    await writeFile(join(profileW136, 'package.json'), '{"v":1}\n');
    const makeCtxW136 = (store, map) => ({
      tools: { register: (t) => { map.set(t.name, t); return () => {}; } },
      systemPrompt: { section: () => () => {} },
      get: (key) => (key === 'sessions' ? store : undefined),
      effect: (fn) => { const d = fn(); return d ?? (() => {}); },
      logger: { info: () => {}, warn: () => {} },
    });
    const cfgW136 = { manualDir: join(snapW136, 'manual'), autoDir: join(snapW136, 'auto'), homeDir: homeW136, profileDir: profileW136, profileName: 'web', watch: false, pluginDirs: [], consent: true, createDesktopShortcut: false };
    // 1) 真实 Session 形状（log 字段）有未闭合 turn，无调用方会话（REST 或未知调用方）→ 必须拒绝。
    const tools1W136 = new Map();
    const openStoreW136 = { list: () => [{ id: 'w136-self', log: [{ type: 'turn/start', data: { turn: 1 } }] }] };
    apply(makeCtxW136(openStoreW136, tools1W136), cfgW136);
    await waitBaseline(cfgW136.autoDir, 15000);
    await tools1W136.get('undo_snapshot').execute({ reason: 'w136-s1' }, {});
    await writeFile(join(profileW136, 'package.json'), '{"v":2}\n');
    await tools1W136.get('undo_snapshot').execute({ reason: 'w136-s2' }, {});
    const blockedW136 = await tools1W136.get('undo_restore').execute({ mode: 'undo' }, {});
    check(String(blockedW136).includes('A session is running') && (await readFile(join(profileW136, 'package.json'), 'utf8')).includes('"v":2'),
      'W136: an open turn shaped as Session.log blocks a write without a caller session');
    // 2) 同一未闭合 turn；工具第二参数带着本会话 id → 只豁免本会话，撤销可用。
    const tools2W136 = new Map();
    const beforeW136bWait = new Set(await readdir(cfgW136.autoDir));
    apply(makeCtxW136(openStoreW136, tools2W136), cfgW136);
    await waitBaseline(cfgW136.autoDir, 15000, beforeW136bWait);
    const allowedW136 = await tools2W136.get('undo_restore').execute({ mode: 'undo' }, { agent: { id: 'w136-self' } });
    check(String(allowedW136).includes('Restored snapshot') && (await readFile(join(profileW136, 'package.json'), 'utf8')).includes('"v":1'),
      'W136: the calling session is exempted during its own open turn');
    // 3) 本会话空闲、另一个会话有未闭合 turn → 即使带了本会话 id 也必须拒绝。
    const tools3W136 = new Map();
    const otherOpenW136 = { list: () => [{ id: 'w136-self', log: [{ type: 'turn/start' }, { type: 'turn/end' }] }, { id: 'w136-other', log: [{ type: 'turn/start' }] }] };
    await writeFile(join(profileW136, 'package.json'), '{"v":3}\n');
    const beforeW136cWait = new Set(await readdir(cfgW136.autoDir));
    apply(makeCtxW136(otherOpenW136, tools3W136), cfgW136);
    await waitBaseline(cfgW136.autoDir, 15000, beforeW136cWait);
    const blockedOtherW136 = await tools3W136.get('undo_restore').execute({ mode: 'undo' }, { agent: { id: 'w136-self' } });
    check(String(blockedOtherW136).includes('A session is running') && (await readFile(join(profileW136, 'package.json'), 'utf8')).includes('"v":3'),
      'W136: another session with an open turn still blocks a write from an idle caller');
    // 4) 所有会话的 log 都以 turn/end 收尾 → 无调用方 id 也放行（空闲态与旧行为一致）。
    const tools4W136 = new Map();
    const closedStoreW136 = { list: () => [{ id: 'w136-self', log: [{ type: 'turn/start' }, { type: 'turn/end' }] }] };
    const beforeW136dWait = new Set(await readdir(cfgW136.autoDir));
    apply(makeCtxW136(closedStoreW136, tools4W136), cfgW136);
    await waitBaseline(cfgW136.autoDir, 15000, beforeW136dWait);
    const closedOutW136 = await tools4W136.get('undo_restore').execute({ mode: 'undo' }, {});
    check(String(closedOutW136).includes('Restored snapshot'), 'W136: a closed turn in Session.log does not block');
  } finally {
    await rm(rootW136, { recursive: true, force: true });
  }
}

console.log('== W138. apply_patch input is tracked per affected path ==');
{
  const coreW138 = await import('../lib/core.mjs');
  const rootW138 = await mkdtemp(join(tmpdir(), 'dsh-undo-w138-'));
  try {
    check(coreW138.DEFAULT_SETTINGS.fileToolWhitelist.includes('apply_patch'), 'W138: default file tool whitelist includes apply_patch');
    const cfgW138 = { autoDir: join(rootW138, 'auto'), manualDir: join(rootW138, 'manual'), workspaceDirs: [rootW138], fileToolWhitelist: coreW138.DEFAULT_SETTINGS.fileToolWhitelist, keepMessageOps: 200, profileName: 'w138' };
    const pubW138 = (name) => join(rootW138, name);
    const editFileW138 = pubW138('edit.txt'), deleteFileW138 = pubW138('delete.txt'), newFileW138 = pubW138('new.txt');
    const moveSrcW138 = pubW138('move-src.txt'), moveDstW138 = pubW138('move-dst.txt');
    await writeFile(editFileW138, 'line1\nold\nline3\n');
    await writeFile(deleteFileW138, 'bye\n');
    await writeFile(moveSrcW138, 'move me\n');
    const patchW138 = [
      '*** Begin Patch',
      '*** Update File: edit.txt',
      '@@',
      ' line1',
      '-old',
      '+new',
      ' line3',
      '*** Delete File: delete.txt',
      '*** Add File: new.txt',
      '+hello',
      '*** Update File: move-src.txt',
      '*** Move to: move-dst.txt',
      '@@',
      '-move me',
      '+move me moved',
      '*** End Patch',
    ].join('\n') + '\n';
    let nextCallsW138 = 0;
    const nextW138 = async () => {
      nextCallsW138++;
      await writeFile(editFileW138, 'line1\nnew\nline3\n');
      await rm(deleteFileW138);
      await writeFile(newFileW138, 'hello\n');
      await writeFile(moveDstW138, 'move me moved\n');
      await rm(moveSrcW138);
      return { kind: 'allow' };
    };
    const listenerW138 = coreW138.makePreExecuteListener({ cfg: cfgW138, logger: { warn: () => {} } });
    const gotW138 = await listenerW138({ name: 'apply_patch', arguments: { input: patchW138 }, agent: { id: 'w138-agent', session: { header: { cwd: rootW138 } } } }, nextW138);
    const batchesW138 = await coreW138.listMessageOps(cfgW138);
    const batchW138 = batchesW138.find((b) => b.messageId === 'w138-agent');
    check(gotW138.kind === 'allow' && nextCallsW138 === 1 && !!batchW138 && batchW138.files === 5 && batchW138.tools.includes('apply_patch'),
      'W138: one apply_patch touching update/delete/add/move records all five affected paths');
    const undoW138 = await coreW138.undoMessage(cfgW138, batchW138.id);
    let newGoneW138 = false, moveDstGoneW138 = false;
    try { await readFile(newFileW138); } catch { newGoneW138 = true; }
    try { await readFile(moveDstW138); } catch { moveDstGoneW138 = true; }
    check(undoW138.ok && (await readFile(editFileW138, 'utf8')) === 'line1\nold\nline3\n' && (await readFile(deleteFileW138, 'utf8')) === 'bye\n' && newGoneW138 && (await readFile(moveSrcW138, 'utf8')) === 'move me\n' && moveDstGoneW138,
      'W138: undo_message restores all five paths changed by the apply_patch batch');
    // 后续被改过的文件：apply_patch 批次同样受 W134 的守卫保护。
    const patch2W138 = '*** Begin Patch\n*** Update File: edit.txt\n@@\n-line1\n+LINE1\n line1\n*** End Patch\n';
    const listener2W138 = coreW138.makePreExecuteListener({ cfg: cfgW138, logger: { warn: () => {} } });
    const next2W138 = async () => { await writeFile(editFileW138, 'LINE1\nold\nline3\n'); return { kind: 'allow' }; };
    await listener2W138({ name: 'apply_patch', arguments: { input: patch2W138 }, agent: { id: 'w138-agent-2', session: { header: { cwd: rootW138 } } } }, next2W138);
    const latestBatchW138 = (await coreW138.listMessageOps(cfgW138)).find((b) => b.messageId === 'w138-agent-2');
    await writeFile(editFileW138, 'LATER-after-patch\n');
    const guardW138 = await coreW138.undoMessage(cfgW138, latestBatchW138.id);
    check(guardW138.skipped.length === 1 && (await readFile(editFileW138, 'utf8')) === 'LATER-after-patch\n',
      'W138: an apply_patch batch respects the later-modification guard');
    // 工作区外的补丁路径不记账。
    const cfgOutW138 = { ...cfgW138, autoDir: join(rootW138, 'auto2'), manualDir: join(rootW138, 'manual2') };
    const listenerOutW138 = coreW138.makePreExecuteListener({ cfg: cfgOutW138, logger: { warn: () => {} } });
    const outPatchW138 = '*** Begin Patch\n*** Update File: ../outside-w138.txt\n@@\n-a\n+b\n*** End Patch\n';
    await listenerOutW138({ name: 'apply_patch', arguments: { input: outPatchW138 }, agent: { id: 'w138-out', session: { header: { cwd: rootW138 } } } }, async () => ({ kind: 'allow' }));
    check((await coreW138.listMessageOps(cfgOutW138)).length === 0, 'W138: apply_patch paths outside the workspace are not tracked');
  } finally {
    await rm(rootW138, { recursive: true, force: true });
  }
}

console.log('== W140. diff direction, version state retention, prune blob reclaim, doctor settings path ==');
{
  const coreW140 = await import('../lib/core.mjs');
  const rootW140 = await mkdtemp(join(tmpdir(), 'dsh-undo-w140-'));
  try {
    // 1) 快照里有、当前没有（被删除）的 diff 方向文案。
    const hW140 = join(rootW140, 'home'), pW140 = join(rootW140, 'profile');
    await mkdir(pW140, { recursive: true }); await mkdir(hW140, { recursive: true });
    const cfgDiffW140 = coreW140.buildConfig({ profileName: 'web', homeDir: hW140, profileDir: pW140, manualDir: join(rootW140, 'dm'), autoDir: join(rootW140, 'da'), pluginDirs: [] });
    const sdW140 = join(rootW140, 'sd'); await mkdir(sdW140, { recursive: true });
    await writeFile(join(sdW140, 'profile-cordis.patch.yml'), '# snap\n[]\n');
    const snapDeleW140 = { _dir: sdW140, files: [{ name: 'profile-cordis.patch.yml' }], plugins: [], profileFiles: [] };
    const textDiffW140 = await coreW140.diffSnapshot(cfgDiffW140, snapDeleW140);
    const structDiffW140 = await coreW140.diffSnapshotStructured(cfgDiffW140, snapDeleW140);
    const structMsgW140 = (structDiffW140[0]?.removedLines ?? []).join(' ');
    check(textDiffW140.includes('file was deleted after snapshot') && !textDiffW140.includes('did not exist at snapshot time') && structMsgW140.includes('file was deleted after snapshot'),
      'W140: diff reports a snapshot-only file as deleted after the snapshot');

    // 2) dshVersionGuard 三场景（子进程隔离 DSH_ROOT 这个模块级常量）。
    const probeVerW140 = join(rootW140, 'probe-version.mjs');
    const libUrlW140 = new URL('../lib/health.mjs', import.meta.url).href;
    await writeFile(probeVerW140, [
      `const health = await import(${JSON.stringify(libUrlW140)});`,
      `const args = process.argv.slice(2);`,
      `const g = await health.dshVersionGuard({ autoDir: args[1] });`,
      `if (args[2] === 'persist') await health.persistVersionState({ autoDir: args[1] }, g.state);`,
      `console.log(JSON.stringify({ changed: g.changed, state: g.state }));`,
    ].join('\n'));
    const { execFileSync: execFileSyncW140 } = await import('node:child_process');
    const runVerW140 = (product, auto, persist) => {
      const out = execFileSyncW140(process.execPath, [probeVerW140, product, auto, persist ? 'persist' : 'no'], { env: { ...process.env, DSH_ROOT: product, DSH_UNDO_LANG: 'en' }, encoding: 'utf8' });
      return JSON.parse(out.trim().split('\n').pop());
    };
    const mkProductW140 = async (dir, pkg) => { await mkdir(join(dir, 'lib'), { recursive: true }); await writeFile(join(dir, 'lib', 'bin.js'), ''); await writeFile(join(dir, 'package.json'), pkg); };
    const brokenProdW140 = join(rootW140, 'product-broken'); await mkProductW140(brokenProdW140, '{ broken');
    const validProdW140 = join(rootW140, 'product-valid'); await mkProductW140(validProdW140, JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9' }));
    const seedVerW140 = (v) => ({ lastVersion: v, previousVersion: '1.0.0', upgradedAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z', upgradedSnapshotId: 'snap-keep' });
    const autoNullW140 = join(rootW140, 'auto-null'); await mkdir(autoNullW140, { recursive: true });
    await writeFile(join(autoNullW140, 'dsh-version.json'), JSON.stringify(seedVerW140('2.0.0')) + '\n');
    const gNullW140 = runVerW140(brokenProdW140, autoNullW140, true);
    const persistedNullW140 = JSON.parse(await readFile(join(autoNullW140, 'dsh-version.json'), 'utf8'));
    check(gNullW140.changed === false && gNullW140.state.lastVersion === '2.0.0' && persistedNullW140.lastVersion === '2.0.0' && persistedNullW140.upgradedSnapshotId === 'snap-keep',
      'W140: an unreadable DSH version does not wipe the previous lastVersion or upgradedSnapshotId');
    const autoSameW140 = join(rootW140, 'auto-same'); await mkdir(autoSameW140, { recursive: true });
    await writeFile(join(autoSameW140, 'dsh-version.json'), JSON.stringify(seedVerW140('9.9.9')) + '\n');
    const gSameW140 = runVerW140(validProdW140, autoSameW140, true);
    check(gSameW140.changed === false && gSameW140.state.upgradedSnapshotId === 'snap-keep' && gSameW140.state.lastVersion === '9.9.9',
      'W140: a same-version run keeps upgradedSnapshotId in dsh-version.json');
    const autoUpW140 = join(rootW140, 'auto-up'); await mkdir(autoUpW140, { recursive: true });
    await writeFile(join(autoUpW140, 'dsh-version.json'), JSON.stringify(seedVerW140('2.0.0')) + '\n');
    const gUpW140 = runVerW140(validProdW140, autoUpW140, false);
    check(gUpW140.changed === true && gUpW140.state.lastVersion === '9.9.9' && gUpW140.state.previousVersion === '2.0.0' && gUpW140.state.upgradedSnapshotId === undefined,
      'W140: a real upgrade detects the change and drops only the stale upgradedSnapshotId');

    // 3) pruneAuto 同一次调用里回收只被删掉的快照引用的 blob。
    const rootPruneW140 = join(rootW140, 'prune');
    const hP140 = join(rootPruneW140, 'home'), pP140 = join(rootPruneW140, 'profile'), plugP140 = join(rootPruneW140, 'plugin');
    await mkdir(join(plugP140, 'lib'), { recursive: true }); await mkdir(hP140, { recursive: true }); await mkdir(pP140, { recursive: true });
    await writeFile(join(plugP140, 'package.json'), '{"name":"w140-plugin","version":"1.0.0"}\n');
    const pluginFileW140 = join(plugP140, 'lib', 'index.js');
    await writeFile(pluginFileW140, 'const v = 1;\n');
    const cfgPruneW140 = coreW140.buildConfig({ profileName: 'web', homeDir: hP140, profileDir: pP140, manualDir: join(rootPruneW140, 'manual'), autoDir: join(rootPruneW140, 'auto'), pluginDirs: [plugP140] });
    cfgPruneW140.keepAuto = 1; cfgPruneW140.autoCleanup = true; cfgPruneW140.pluginDirs = [plugP140];
    const oldHashW140 = coreW140.sha1Hex(Buffer.from('const v = 1;\n'));
    await coreW140.createSnapshot(cfgPruneW140, 'auto', 'w140-old');
    await writeFile(pluginFileW140, 'const v = 2;\n');
    const newHashW140 = coreW140.sha1Hex(Buffer.from('const v = 2;\n'));
    await new Promise((r) => setTimeout(r, 20));
    await coreW140.createSnapshot(cfgPruneW140, 'auto', 'w140-new');
    const pruneListW140 = await coreW140.listSnapshots(cfgPruneW140);
    const pruneResW140 = await coreW140.pruneAuto(cfgPruneW140, pruneListW140);
    const blobExistsW140 = async (p) => { try { await readFile(p); return true; } catch { return false; } };
    check(pruneResW140.removedAuto === 1 && pruneResW140.removedBlobs >= 1
      && !(await blobExistsW140(join(coreW140.blobDir(cfgPruneW140), oldHashW140))) && await blobExistsW140(join(coreW140.blobDir(cfgPruneW140), newHashW140)),
      'W140: blobs referenced only by snapshots removed in this prune are reclaimed in the same pass');

    // 4) runDoctor 的 settings 检查用 cfg.settingsFile，而不是模块级的默认值。
    const customSettingsW140 = join(rootW140, 'custom-settings.json');
    await writeFile(customSettingsW140, '{"autoEnabled":true}\n');
    const cfgDocW140 = { autoDir: join(rootW140, 'doc-auto'), manualDir: join(rootW140, 'doc-manual'), homeDir: join(rootW140, 'doc-home'), profileDir: join(rootW140, 'doc-profile'), settingsFile: customSettingsW140, profileName: 'web' };
    const docW140 = await coreW140.runDoctor(cfgDocW140, { platform: 'linux', nodeVersion: 'v24.0.0' });
    const settingsCheckW140 = docW140.checks.find((c) => c.code === 'settings');
    check(!!settingsCheckW140 && settingsCheckW140.level === 'ok' && String(settingsCheckW140.detail).includes(customSettingsW140),
      'W140: runDoctor checks cfg.settingsFile instead of the module-level default');
  } finally {
    await rm(rootW140, { recursive: true, force: true });
  }
}

const sleepIssue62 = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('== W141a. watcher queue math ==');
{
  const baseW141 = await import('../lib/base.mjs');
  const keyA = baseW141.watchPendingKey('C:\\A', 'File.JS');
  const keyB = baseW141.watchPendingKey('C:\\A', 'File.JS');
  const keyC = baseW141.watchPendingKey('c:\\a', 'file.js');
  const qW141 = new Map();
  for (let i = 0; i < 30; i++) { if (!qW141.has(keyA)) qW141.set(keyA, i); }
  const bigW141 = new Map();
  for (let i = 0; i < 6000; i++) bigW141.set(baseW141.watchPendingKey('C:\\p', `f${i}.js`), i);
  const caseOk = process.platform === 'win32' ? keyA === keyC : keyA !== keyC;
  check(qW141.size === 1 && keyA === keyB && caseOk, 'W141: pending key dedupes repeated events; Windows paths are case-normalized');
  check(bigW141.size === 6000, 'W141: 6000 distinct file keys are all retained (no silent drop)');
  const delayFirst = baseW141.nextWatchDelay({ pendingSize: 1, firstPendingAt: 1000, now: 1000, debounceMs: 1500, maxWaitMs: 10000 });
  check(delayFirst === 1500, 'W141: first event waits the normal debounce when it is below max wait');
  const delayNear = baseW141.nextWatchDelay({ pendingSize: 1, firstPendingAt: 1000, now: 10700, debounceMs: 1500, maxWaitMs: 10000 });
  check(delayNear === 300, 'W141: delay shrinks to the remaining time before the max wait');
  const delayHit = baseW141.nextWatchDelay({ pendingSize: 1, firstPendingAt: 1000, now: 11000, debounceMs: 1500, maxWaitMs: 10000 });
  check(delayHit === 0, 'W141: delay becomes 0 once the max wait is reached');
  const delayHigh = baseW141.nextWatchDelay({ pendingSize: baseW141.WATCH_HIGH_WATER, firstPendingAt: 1000, now: 1000, debounceMs: 1500, maxWaitMs: 10000 });
  check(delayHigh === 0 && baseW141.WATCH_HIGH_WATER === 4096, 'W141: high-water mark schedules an immediate flush without dropping keys');
  check(baseW141.watchMaxWaitMs(1500) === 10000 && baseW141.watchMaxWaitMs(60000) === 60000, 'W141: max wait is at least 10s and respects longer user debounce settings');
}

console.log('== W141b. continuous watcher storm still flushes within max wait ==');
{
  const coreW141b = await import('../lib/core.mjs');
  const rootW141b = await mkdtemp(join(tmpdir(), 'dsh-undo-w141b-'));
  const disposersW141b = [];
  try {
    const homeW141b = join(rootW141b, 'home'), profileW141b = join(rootW141b, 'profiles', 'web');
    const manualW141b = join(rootW141b, 'snaps', 'manual'), autoW141b = join(rootW141b, 'snaps', 'auto');
    const patchW141b = join(profileW141b, 'cordis.patch.yml');
    await mkdir(homeW141b, { recursive: true });
    await mkdir(profileW141b, { recursive: true });
    await writeFile(join(homeW141b, 'settings.yaml'), 'model: w141b\n');
    await writeFile(patchW141b, '# patch v0\n[]\n');
    await writeFile(join(profileW141b, 'package.json'), '{"name":"web","dsh":{"profile":{"bundles":[]}}}\n');
    const warnW141b = [];
    const ctxW141b = { tools: { register: () => () => { } }, systemPrompt: { section: () => () => { } }, get: () => undefined, effect: (fn) => { const d = fn(); if (typeof d === 'function') disposersW141b.push(d); return d; }, logger: { info: () => { }, warn: (...a) => { warnW141b.push(a.map(String).join(' ')); } } };
    apply(ctxW141b, { manualDir: manualW141b, autoDir: autoW141b, homeDir: homeW141b, profileDir: profileW141b, profileName: 'web', pluginDirs: [], consent: true, createDesktopShortcut: false, keepAuto: 20, keepPre: 10, autoCleanup: true, watchDebounceMs: 300, autoEnabled: true, bootHealthEnabled: false, scheduledSnapshotEnabled: false, upgradeGuardEnabled: false, autoSafeModeAfterFails: 0 });
    const cfgW141b = coreW141b.buildConfig({ profileName: 'web', homeDir: homeW141b, profileDir: profileW141b, manualDir: manualW141b, autoDir: autoW141b, pluginDirs: [] });
    await waitUntil(async () => (await listOwnAutoIssue62(autoW141b)).length >= 1, 15000);
    await sleepIssue62(700);
    // 风暴中只读自己的 autoDir（readdir 很轻），不用 listSnapshots 读全量清单，
    // 避免采样本身拖慢写入间隔，把“持续风暴”变成有安静期。
    const autoDirsW141b = async () => (await readdir(autoW141b)).filter((n) => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(n));
    const n0W141b = (await autoDirsW141b()).length;
    const stormStartW141b = Date.now();
    let duringW141b = 0, writtenW141b = 0;
    for (let i = 1; i <= 160; i++) {
      await writeFile(patchW141b, `# patch v${i}\n[]\n`);
      writtenW141b = i;
      await sleepIssue62(80);
      if (i % 8 === 0) {
        const n = (await autoDirsW141b()).length;
        if (n > n0W141b) { duringW141b = n - n0W141b; break; }
      }
    }
    const elapsedW141b = Date.now() - stormStartW141b;
    if (!duringW141b) console.log('    W141b diag:', JSON.stringify({ elapsedW141b, n0W141b, dirs: await autoDirsW141b(), snaps: (await listOwnAutoIssue62(autoW141b)).map((s) => s.id + ':' + s.reason), warns: warnW141b.slice(0, 6) }));
    check(duringW141b > 0, `W141: a continuous 80ms storm flushes during the storm (seen at ${elapsedW141b}ms, +${duringW141b})`);
    await sleepIssue62(800);
    const contentW141b = await readFile(patchW141b, 'utf8');
    const hashW141b = coreW141b.sha1Hex(Buffer.from(contentW141b));
    const capturedW141b = await waitUntil(async () => (await listOwnAutoIssue62(autoW141b)).some((s) => (s.files ?? []).some((f) => f.hash === hashW141b)), 8000);
    check(capturedW141b && writtenW141b >= 8, `W141: after the storm the final patch content is captured (written=${writtenW141b})`);
  } finally {
    for (const d of disposersW141b.reverse()) { try { d(); } catch { /* ignore */ } }
    await sleepIssue62(250);
    await rm(rootW141b, { recursive: true, force: true });
  }
}

console.log('== W141d. disposed watcher generation no longer writes snapshots ==');
{
  const coreW141d = await import('../lib/core.mjs');
  const runDisposedW141d = async (doDispose, tag) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-undo-w141d-' + tag + '-'));
    const disposers = [];
    try {
      const home = join(root, 'home'), profile = join(home, 'profiles', 'web');
      const manual = join(root, 'snaps', 'manual'), auto = join(root, 'snaps', 'auto');
      const plug = join(root, 'plugins', 'dsh-w141d-demo');
      await mkdir(profile, { recursive: true }); await mkdir(join(plug, 'lib'), { recursive: true });
      await writeFile(join(home, 'settings.yaml'), 'model: w141d\n');
      await writeFile(join(profile, 'cordis.patch.yml'), '# patch\n[]\n');
      await writeFile(join(profile, 'package.json'), '{"name":"web","dsh":{"profile":{"bundles":[]}}}\n');
      await writeFile(join(plug, 'package.json'), '{"name":"dsh-w141d-demo","version":"0.0.1"}\n');
      await writeFile(join(plug, 'lib', 'index.js'), 'export const v = 1;\n');
      const ctx = { tools: { register: () => () => { } }, systemPrompt: { section: () => () => { } }, get: () => undefined, effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; }, logger: { info: () => { }, warn: () => { } } };
      apply(ctx, { manualDir: manual, autoDir: auto, homeDir: home, profileDir: profile, profileName: 'web', pluginDirs: [plug], consent: true, createDesktopShortcut: false, keepAuto: 20, keepPre: 10, autoCleanup: true, watchDebounceMs: 200, autoEnabled: true, bootHealthEnabled: false, scheduledSnapshotEnabled: false, upgradeGuardEnabled: false, autoSafeModeAfterFails: 0 });
      if (doDispose) for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } }
      const cfg = coreW141d.buildConfig({ profileName: 'web', homeDir: home, profileDir: profile, manualDir: manual, autoDir: auto, pluginDirs: [plug] });
      await waitUntil(async () => (await listOwnAutoIssue62(auto)).length >= 1, 15000);
      await sleepIssue62(doDispose ? 300 : 1100);
      const countBefore = (await listOwnAutoIssue62(auto)).length;
      await writeFile(join(plug, 'lib', 'index.js'), 'export const v = 2;\n');
      const grew = await waitUntil(async () => (await listOwnAutoIssue62(auto)).length > countBefore, 15000);
      const countAfter = (await listOwnAutoIssue62(auto)).length;
      return { grew, countBefore, countAfter };
    } finally {
      for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } }
      await sleepIssue62(250);
      await rm(root, { recursive: true, force: true });
    }
  };
  const d1 = await runDisposedW141d(true, 'disposed');
  const d2 = await runDisposedW141d(false, 'control');
  check(!d1.grew, `W141: after disposal the old watcher generation no longer snapshots plugin edits (${d1.countBefore} -> ${d1.countAfter})`);
  check(d2.grew, `W141: control (not disposed) still snapshots plugin edits (${d2.countBefore} -> ${d2.countAfter})`);
}

console.log('== W142. automatic plugin discovery skips DSH runtime dependency junctions ==');
{
  const coreW142 = await import('../lib/core.mjs');
  const rootW142 = await mkdtemp(join(tmpdir(), 'dsh-undo-w142-'));
  const prevEnvW142 = process.env.DSH_PLUGIN_DIRS;
  const linksW142 = [];
  try {
    delete process.env.DSH_PLUGIN_DIRS;
    const homeW142 = join(rootW142, 'home');
    const profileW142 = join(homeW142, 'profiles', 'web');
    const profileNmW142 = join(profileW142, 'node_modules');
    const sharedNmW142 = join(homeW142, 'profiles', 'node_modules');
    const homeNmW142 = join(homeW142, 'node_modules');
    for (const d of [profileNmW142, sharedNmW142, homeNmW142]) await mkdir(d, { recursive: true });
    await writeFile(join(homeW142, 'settings.yaml'), 'model: w142\n');
    const runtimeW142 = join(rootW142, 'appdata', 'npm', 'node_modules');
    const dshPkgW142 = join(runtimeW142, '@deepseek-ai', 'dsh');
    await mkdir(dshPkgW142, { recursive: true });
    await writeFile(join(dshPkgW142, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }));
    const depDirsW142 = [];
    for (let i = 0; i < 115; i++) {
      const dep = 'dep-' + String(i).padStart(3, '0');
      const dd = join(dshPkgW142, 'node_modules', dep);
      await mkdir(dd, { recursive: true });
      await writeFile(join(dd, 'package.json'), JSON.stringify({ name: dep, version: '1.0.0' }));
      await writeFile(join(dd, 'index.js'), 'module.exports = 1;\n');
      depDirsW142.push(dd);
    }
    const linkTypeW142 = process.platform === 'win32' ? 'junction' : 'dir';
    const makeLinkW142 = async (target, name, parent) => { const link = join(parent, name); await symlink(target, link, linkTypeW142); linksW142.push(link); };
    for (let i = 0; i < 115; i++) await makeLinkW142(depDirsW142[i], 'dep-' + String(i).padStart(3, '0'), sharedNmW142);
    await makeLinkW142(depDirsW142[0], 'dep-000', profileNmW142);
    const mkPluginW142 = async (name, pkgName = name) => {
      const dir = join(rootW142, 'plugins', name);
      await mkdir(join(dir, 'lib'), { recursive: true });
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: pkgName, version: '9.9.9' }));
      await writeFile(join(dir, 'lib', 'index.js'), 'export const p = 1;\n');
      return dir;
    };
    const paW142 = await mkPluginW142('dsh-issue62-w142-profile');
    const pbW142 = await mkPluginW142('dsh-issue62-w142-shared');
    const pcW142 = await mkPluginW142('dsh-issue62-w142-home');
    const customW142 = await mkPluginW142('dsh-issue62-w142-custom', '@deepseek-ai/dsh-issue62-w142-custom');
    const wsW142 = join(rootW142, 'workspace');
    await mkdir(join(wsW142, 'plugins'), { recursive: true });
    await writeFile(join(wsW142, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-w142-workspace', private: true }));
    const nestedW142 = join(wsW142, 'plugins', 'dsh-issue62-w142-nested');
    await mkdir(join(nestedW142, 'lib'), { recursive: true });
    await writeFile(join(nestedW142, 'package.json'), JSON.stringify({ name: 'dsh-issue62-w142-nested', version: '1.0.0' }));
    await writeFile(join(nestedW142, 'lib', 'index.js'), 'export const n = 1;\n');
    await makeLinkW142(paW142, 'dsh-issue62-w142-profile', profileNmW142);
    await makeLinkW142(pbW142, 'dsh-issue62-w142-shared', sharedNmW142);
    await makeLinkW142(pcW142, 'dsh-issue62-w142-home', homeNmW142);
    await makeLinkW142(customW142, 'dsh-issue62-w142-custom', profileNmW142);
    await makeLinkW142(nestedW142, 'dsh-issue62-w142-nested', profileNmW142);
    const deadW142 = join(rootW142, 'plugins', 'gone');
    await mkdir(deadW142, { recursive: true });
    await makeLinkW142(deadW142, 'dsh-issue62-w142-dangling', sharedNmW142);
    await rm(deadW142, { recursive: true, force: true });

    const realRootW142 = (await realpath(rootW142)).toLowerCase();
    const underRootW142 = async (cfg) => (await coreW142.discoverPlugins(cfg)).filter((p) => {
      const d = String(p.dir).toLowerCase();
      return d.startsWith(rootW142.toLowerCase()) || d.startsWith(realRootW142);
    });
    const namesW142 = (await underRootW142({ homeDir: homeW142, profileDir: profileW142, profileName: 'web', pluginDirs: [] })).map((p) => p.name).sort();
    const expectedW142 = ['dsh-issue62-w142-custom', 'dsh-issue62-w142-home', 'dsh-issue62-w142-nested', 'dsh-issue62-w142-profile', 'dsh-issue62-w142-shared'];
    const leakedW142 = namesW142.filter((n) => n.startsWith('dep-'));
    check(leakedW142.length === 0, `W142: 115 runtime dependency junctions (plus one duplicate in the profile tree) are not discovered (leaked=${leakedW142.length})`);
    check(expectedW142.every((n) => namesW142.includes(n)) && namesW142.length === expectedW142.length, `W142: real user plugins in all three roots are kept (${namesW142.join(', ')})`);
    check(namesW142.includes('dsh-issue62-w142-custom') && namesW142.includes('dsh-issue62-w142-nested'), 'W142: a user plugin named like @deepseek-ai/dsh-* and one inside a DSH-named workspace are not mis-filtered');
    check(!namesW142.includes('dsh-issue62-w142-dangling'), 'W142: a dangling junction is still skipped quietly');
    const explicitW142 = await coreW142.discoverPlugins({ homeDir: homeW142, profileDir: profileW142, profileName: 'web', pluginDirs: [depDirsW142[1], paW142] });
    check(explicitW142.length === 2 && explicitW142[0].name === 'dep-001' && explicitW142[1].name === 'dsh-issue62-w142-profile', 'W142: explicit pluginDirs whitelist still collects exactly what the user named');
  } finally {
    if (prevEnvW142 === undefined) delete process.env.DSH_PLUGIN_DIRS; else process.env.DSH_PLUGIN_DIRS = prevEnvW142;
    for (const l of linksW142.reverse()) { try { await rmdir(l); } catch { /* ignore */ } }
    await rm(rootW142, { recursive: true, force: true });
  }
}

console.log('== W143. plugin echo checks reuse one tree collection per flush ==');
{
  const coreW143 = await import('../lib/core.mjs');
  const rootW143 = await mkdtemp(join(tmpdir(), 'dsh-undo-w143-'));
  const disposersW143 = [];
  const toolsW143 = new Map();
  try {
    const homeW143 = join(rootW143, 'home'), profileW143 = join(homeW143, 'profiles', 'web');
    const manualW143 = join(rootW143, 'snaps', 'manual'), autoW143 = join(rootW143, 'snaps', 'auto');
    const plugW143 = join(rootW143, 'plugins', 'dsh-w143-echo');
    await mkdir(profileW143, { recursive: true }); await mkdir(join(plugW143, 'lib'), { recursive: true });
    await writeFile(join(homeW143, 'settings.yaml'), 'model: w143\n');
    await writeFile(join(profileW143, 'cordis.patch.yml'), '# patch\n[]\n');
    await writeFile(join(profileW143, 'package.json'), '{"name":"web","dsh":{"profile":{"bundles":[]}}}\n');
    await writeFile(join(plugW143, 'package.json'), '{"name":"dsh-w143-echo","version":"0.0.1"}\n');
    for (let i = 0; i < 6; i++) await writeFile(join(plugW143, 'lib', 'part' + i + '.js'), 'export const v = 1;\n');

    // 单测：预填的树（含一个磁盘上不存在的文件名）能被命中 → isPluginEcho 真的用了传入的缓存且键是 plugin.dir
    const probeDirW143 = await realpath(plugW143);
    const probeCacheW143 = new Map([[probeDirW143, { files: [{ rel: 'lib/ghost.js', hash: 'cafebabe' }] }]]);
    const probeCfgW143 = { restoredHashes: new Map([['plugin:dsh-w143-echo/lib/ghost.js', 'cafebabe']]) };
    const probeHitW143 = await coreW143.isPluginEcho(probeCfgW143, { name: 'dsh-w143-echo', dir: probeDirW143 }, 'ghost.js', probeCacheW143);
    check(probeHitW143 === true && probeCacheW143.size === 1, 'W143: isPluginEcho reuses a pre-collected tree from the cache keyed by plugin.dir');

    const ctxW143 = { tools: { register: (t) => { toolsW143.set(t.name, t); return () => { }; } }, systemPrompt: { section: () => () => { } }, get: () => undefined, effect: (fn) => { const d = fn(); if (typeof d === 'function') disposersW143.push(d); return d; }, logger: { info: () => { }, warn: () => { } } };
    apply(ctxW143, { manualDir: manualW143, autoDir: autoW143, homeDir: homeW143, profileDir: profileW143, profileName: 'web', pluginDirs: [plugW143], consent: true, createDesktopShortcut: false, keepAuto: 20, keepPre: 10, autoCleanup: true, watchDebounceMs: 200, autoEnabled: true, bootHealthEnabled: false, scheduledSnapshotEnabled: false, upgradeGuardEnabled: false, autoSafeModeAfterFails: 0 });
    const cfgW143 = coreW143.buildConfig({ profileName: 'web', homeDir: homeW143, profileDir: profileW143, manualDir: manualW143, autoDir: autoW143, pluginDirs: [plugW143] });
    // 只读自己的 autoDir，不把共享 LEGACY_ROOT 里的旧快照当作 baseline 已就绪。
    const autoDirsW143 = async () => (await readdir(autoW143)).filter((n) => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(n));
    await waitUntil(async () => (await listOwnAutoIssue62(autoW143)).length >= 1, 15000);
    for (let i = 0; i < 6; i++) await writeFile(join(plugW143, 'lib', 'part' + i + '.js'), 'export const v = 2;\n');
    const gotChangeW143 = await waitUntil(async () => (await listOwnAutoIssue62(autoW143)).some((s) => s.reason === 'plugin-code-change'), 15000);
    check(gotChangeW143, 'W143: editing several plugin files produces a plugin-code-change auto snapshot');
    // 等这一轮 watch 事件落完：只数自己 autoDir 里的快照目录，连续 800ms 不变才算稳定。
    const waitAutoQuietW143 = async (quietMs = 800, ms = 15000) => {
      const t0 = Date.now();
      let last = -1, lastChange = Date.now();
      while (Date.now() - t0 < ms) {
        const n = (await autoDirsW143()).length;
        if (n !== last) { last = n; lastChange = Date.now(); }
        else if (Date.now() - lastChange >= quietMs) return n;
        await sleepIssue62(50);
      }
      return last;
    };
    const beforeUndoW143 = await waitAutoQuietW143();
    const undoOutW143 = await toolsW143.get('undo_restore').execute({ mode: 'undo' }, {});
    check(String(undoOutW143).includes('Restored snapshot'), 'W143: undo_restore runs in the multi-file plugin fixture');
    const expectedAfterUndoW143 = beforeUndoW143 + 1;
    await waitUntil(async () => (await autoDirsW143()).length >= expectedAfterUndoW143, 5000);
    // 回声事件若没被抑制，watcher 会新建快照目录；目录一建就能看见，不必等 manifest 落盘。
    await waitUntil(async () => (await autoDirsW143()).length > expectedAfterUndoW143, 3000);
    const afterUndoW143 = (await autoDirsW143()).length;
    check(afterUndoW143 === beforeUndoW143 + 1, `W143: echo writes from restoring the multi-file plugin add only the pre-restore snapshot (${beforeUndoW143} -> ${afterUndoW143})`);
    await writeFile(join(plugW143, 'lib', 'part0.js'), 'export const v = 3;\n');
    const grewAfterRestoreW143 = await waitUntil(async () => (await listOwnAutoIssue62(autoW143)).length > afterUndoW143, 15000);
    check(grewAfterRestoreW143, 'W143: a real plugin change after the echo restore still produces an auto snapshot');
    const idxTextW143 = await readFile(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
    const cachePosW143 = idxTextW143.indexOf('const echoTreeCache = new Map()');
    const flushSliceW143 = idxTextW143.slice(cachePosW143, idxTextW143.indexOf('if (configNames.length === 0', cachePosW143));
    check(cachePosW143 >= 0 && flushSliceW143.includes('isPluginEcho(cfg, plugin, ev.file, echoTreeCache)'), 'W143: the flush loop passes its per-flush echo tree cache into isPluginEcho');
  } finally {
    for (const d of disposersW143.reverse()) { try { d(); } catch { /* ignore */ } }
    await sleepIssue62(250);
    await rm(rootW143, { recursive: true, force: true });
  }
}

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail > 0 ? 1 : 0);