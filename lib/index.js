/**
 * dsh-undo-savepoint: undo/rollback system for DeepSeek Harness.
 *
 * - Tools: undo_snapshot / undo_list / undo_diff / undo_restore
 * - Two save modes with SEPARATE stores (paths configurable in settings):
 *   manual snapshots -> <manualDir> (default D:\dsh\undo-snapshots\manual)
 *   auto/baseline/pre-restore -> <autoDir> (default D:\dsh\undo-snapshots\auto)
 *   Legacy flat layout under <snapshotDir> is read and auto-migrated.
 * - Auto-archiving: snapshots config files AND user-plugin code files whenever
 *   they change (debounced), plus a baseline on mount; all parameters live in
 *   the settings file (D:\dsh\undo\settings.json) and are editable from WebUI.
 * - Plugin code tree (v0.2, module 1): user plugins (junction targets under
 *   node_modules) and profile-local code files (name: './xxx' in
 *   cordis.patch.yml) are snapshotted by content hash into a shared blob store
 *   (<snapshotRoot>/blobs) — plugin code edits are undoable even when no config
 *   file changed (e.g. the whale-kit "yield* is not async iterable" incident).
 *   Snapshot scope comes from lib/spec.json (single source of truth, shared
 *   with the PowerShell tooling — module 7).
 * - WebUI: REST endpoints under /api/undo/* power the header buttons, the
 *   snapshot manager panel (view / delete / restore-to-version) and the
 *   settings row (client half in lib/client.js).
 * - Undo/redo stack: undo restores the newest snapshot whose state differs
 *   from the current one (identical snapshots are skipped with a clear
 *   "nothing to undo" message). Every restore first stores the current state
 *   as a pre-restore snapshot; redo re-applies the newest unconsumed one
 *   (blocked when a real newer change exists). The watcher ignores the
 *   restore's own file writes (content-hash echo detection) so redo is never
 *   blocked by itself. Restoring cordis.patch.yml re-ensures the mount line.
 *
 * The external PowerShell tooling (tools/) shares the same stores/formats and
 * works even when DSH cannot boot.
 *
 * @module dsh-undo-savepoint
 */
import { createRequire } from 'node:module';
import { promises as fs, watch as fsWatch, existsSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  t,
  setTurnProvider,
  renderRestoreResult,
  restorePayload,
  DSH_HOME,
  SETTINGS_FILE,
  LEGACY_ROOT,
  DEFAULT_SETTINGS,
  FILE_SPECS,
  WATCHED_BASENAMES,
  sha1Hex,
  isCodeFile,
  rootDir,
  filePath,
  destName,
  fmtBytes,
  pathExists,
  loadSettingsFile,
  resolveProfileName,
  resolveStoreRoots,
  discoverPlugins,
  collectPluginTree,
  collectProfileCodeRefs,
  isPluginEcho,
  snapshotMissingInfo,
  readBootState,
  writeBootState,
  classifyCrash,
  crashAdvice,
  readCrashLogTail,
  // W111：崩溃现场记录与脱敏。readDshVersion 与 readPluginVersion 供记录里的版本字段。
  appendCrashRecord,
  readCrashLog,
  readDshVersion,
  readPluginVersion,
  zstdUnavailable,
  zstdUnavailableNotice,
  assertZstd,
  analyzeSessionBytes,
  recodeSessionBytes,
  walkSessionFiles,
  patchVerify,
  lastGoodSnapshot,
  safeModeStatus,
  safeModeSet,
  createSnapshot,
  verifySnapshotState,
  listSnapshots,
  dirLabel,
  findSnapshot,
  runDoctor,
  runDoctorFix,
  healthCheck,
  // W125：启动体检埋点用的采样器（经 core re-export）。
  startLagSampler,
  shouldScanHealth,
  dshVersionGuard,
  persistVersionState,
  appendMessageOp,
  makePreExecuteListener,
  listMessageOps,
  pruneMessageOps,
  undoMessage,
  undoCompact,
  ensureDesktopShortcut,
  ensureGuardShortcut,
  writeBlob,
  currentState,
  sameState,
  undoCandidates,
  ensureMount,
  dedupeMount,
  restore,
  removeSnapshot,
  pruneAuto,
  pruneOrphanBlobs,
  markFlag,
  migrateLegacy,
  classifyChange,
  diffSnapshotStructured,
  diffSnapshot,
  exportSnapshots,
  importSnapshots,
  pickDirectory,
  pickFile,
  publicSettings,
  setSnapshotMeta,
  getConsentText,
  promptConsent,
  setHostInstallAnchor,
} from './core.mjs';

import { describeStore, loadSettingsAt, applySettingsToCfg, normalizeHeaderMode, normalizeHeaderButtons, watchPendingKey, nextWatchDelay, WATCH_HIGH_WATER } from './base.mjs';
import {
  NAME_RE, normalizeInstances, resolveInstance, storeRootsFor, storeRootsProfileFor,
  describeStoreAt, listProfilesFor, isImplicitStoreDir, snapshotProfileMatch, portFromHost, normalizePort,
} from './instances.mjs';
import { scanLocalInstances } from './scan.mjs';
import { detectEnv, formatEnvReport, pickLang, SKIP_ENV } from '../tools/env-check.mjs';

const DSH_ROOT = process.env.DSH_ROOT ?? '';

/**
 * 快照时间按运行机器的本地时区显示（清单里存的仍是 UTC ISO，只改展示）。
 * 之前直接截 ISO 串，非 UTC+0 时区的用户看到的时间与本地差若干小时。
 */
function fmtLocalTime(iso) {
  const d = new Date(iso ?? '');
  if (Number.isNaN(d.getTime())) return String(iso ?? '').replace('T', ' ').slice(0, 19);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
let defineTool;
/**
 * 模块级解析锚点（v0.4：跨机预检等多锚点探测复用）。
 * 解析失败时下面会直接 throw，所以此处保证非 null。
 */
let toolsRequire = null;
{
  const candidates = [
    import.meta.url,
    DSH_ROOT ? join(DSH_ROOT, 'package.json') : null,
    process.env.DSH_HOME ? join(process.env.DSH_HOME, 'runtime', 'package.json') : null,
    process.env.DSH_HOME ? join(process.env.DSH_HOME, 'profiles', 'desktop', 'package.json') : null
  ].filter(Boolean);
  let lastError = null;
  for (const c of candidates) {
    try {
      const r = createRequire(c);
      const resolved = r.resolve('@deepseek-ai/dsh-tools');
      let mod;
      try {
        mod = r('@deepseek-ai/dsh-tools');
      } catch {
        // 旧 Node 没有 require(esm)，或模块在加载时抛错，再试动态 import。
        mod = await import(pathToFileURL(resolved).href);
      }
      if (typeof mod?.defineTool !== 'function') throw new Error('defineTool missing');
      defineTool = mod.defineTool;
      toolsRequire = r;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!toolsRequire) {
    const detail = lastError ? ` Last error: ${String(lastError.message ?? lastError)}` : '';
    throw new Error('dsh-undo-savepoint: cannot load a usable "@deepseek-ai/dsh-tools". Install the plugin via `dsh plugin add` (peer deps resolve automatically), or set DSH_ROOT to your DSH install root for local junction mounts.' + detail);
  }
}

export const name = 'dsh-undo-savepoint';
export const inject = ['tools', 'systemPrompt', 'webServer'];

/** 最近一次 apply() 的 ctx 引用（供 hasOpenTurn 取 session store）。 */
let ctxRef = null;

/**
 * 是否有会话正在运行（日志以 turn/start 结尾、未被 turn/end 闭合 = agent 正在执行）。
 * 撤销/恢复会写回配置并触发 DSH 内置 HMR 重建插件树，可能中断所有正在跑的会话——
 * 运行中一律拒绝（修复方案 A 安全闸）。
 */
function hasOpenTurn(excludeSessionId) {
  // canary.5：DSH 的会话服务名是 sessions（复数），0.2.x 与 0.3.0 都如此。
  // 旧写法取单数 session，服务不存在时拿到 undefined，hasOpenTurn 在生产恒为 false，
  // 写盘闸门因此从未真正拦住过任何调用。保留单数兜底，防止未来改名后无声失效。
  const store = ctxRef?.get?.('sessions') ?? ctxRef?.get?.('session');
  const sessions = (typeof store?.list === 'function') ? store.list() : [];
  // W136：DSH 0.3.0 的 Session 没有 events，真实事件数组在 log（或 snapshotEvents()）。
  // 旧的 s.events 形状只在旧宿主与测试夹具里存在，作为最后兜底保留。
  // excludeSessionId 只能来自工具第二参数（ToolRunContext.agent.id），不接受模型参数。
  const excluded = typeof excludeSessionId === 'string' && excludeSessionId !== '' ? excludeSessionId : null;
  return sessions.some((s) => {
    if (excluded !== null && s?.id === excluded) return false;
    const live = Array.isArray(s?.log) ? s.log : null;
    let ev = live;
    if (!ev) {
      if (Array.isArray(s?.events)) ev = s.events;
      else if (typeof s?.snapshotEvents === 'function') ev = s.snapshotEvents();
    }
    if (!Array.isArray(ev) || ev.length === 0) return false;
    for (let i = ev.length - 1; i >= 0; i--) {
      if (ev[i].type === 'turn/end') return false;
      if (ev[i].type === 'turn/start') return true;
    }
    return false;
  });
}

// 把局内会话运行守卫注入 core 引擎（局外服务器不注入，默认放行）。
setTurnProvider(hasOpenTurn);

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

const PROMPT_TEXT = `## Undo / rollback (dsh-undo-savepoint)
When the user asks to undo the previous action ("撤销上一步", "回退", "恢复", "redo", "保存快照", "查看快照") — typically after installing a plugin, applying a skin, or changing settings — do NOT guess or hand-edit config files:
1. Call undo_list to show available snapshots (auto-created on config changes, plus manual ones).
2. Call undo_restore with mode "undo" to revert the latest change, mode "redo" to re-apply the state saved before the last undo, or mode "id" with a snapshot id from undo_list. Use undo_diff to preview first when unsure.
3. undo_restore never destroys the current state (kept as a pre-restore snapshot) and re-ensures the dsh-undo-savepoint mount itself.
4. Manual snapshots are stored separately from auto snapshots (settings: manualDir / autoDir).
5. PROACTIVE notice: whenever the user mentions or performs a config change (installing a plugin, applying a skin, changing a setting), proactively tell them "配置已自动保存为快照,改错了随时可以撤销/回退", and offer to show the recent snapshots via undo_list. Do not wait to be asked.
6. Crash alert: if undo_list output starts with "⚠️ Previous DSH run did not finish starting", proactively suggest undoing back to the last good state (undo_restore mode "undo") and explain that the previous run crashed before this plugin finished starting.
7. Config-state confusion: when the user is confused about the current config (a plugin/skin/setting suddenly missing or different, or a long futile debugging loop), FIRST call undo_recent to check whether a recent rollback explains it; if so, tell the user exactly which files were rolled back and when. Rollbacks may have happened in another session or via the offline tools, so the user/AI may not have seen them happen.
8. Plugin code: snapshots also include user-plugin CODE files (junction targets under node_modules, e.g. D:\\dsh\\plugins\\*, plus profile-local files like router-global.mjs). A broken plugin EDIT (e.g. "yield* (intermediate value) is not async iterable") can be rolled back even when no config file changed — undo_list rows show the plugin file count.
9. SAFE MODE: when DSH cannot boot at all or a plugin breaks startup, use undo_safe_mode action "on" to disable every user plugin except undo itself, then restart DSH and diagnose; action "off" restores the previous plugin set (restart again). undo_list crash alerts name a concrete last-known-good snapshot to restore (undo_restore mode "id").
10. Dependency sync: when a restore touches package.json / pnpm-lock.yaml, the result reports that node_modules may be out of sync. Re-run undo_restore with sync_deps=true only when the user confirms, because it runs pnpm install --frozen-lockfile.
11. When you create a manual snapshot, pass a one-line note and one or two tags by default; they are what the user sees in the list months later.
Note: this system only reverts DSH config/plugin/skin state, not chat history.`;

/**
 * W105（0.5.3，修复 #57 第三项）：解析 DSH 安装根。
 * 0.5.2 直接读 process.env.DSH_INSTALL_DIR，但该变量只注入给 shell 工具调用
 * （dsh-shell-env 每次调用重建受管环境，宿主进程的 process.env 不被修改），
 * 宿主里恒为空，dsh-root.txt 从未写出；系统没装 Node 时离线启动器因此全灭。
 * 现在按宿主自身信息解析：Electron 的 process.resourcesPath → execPath 所在目录
 * → 环境变量 DSH_INSTALL_DIR（source 启动兜底）。候选根必须真的带捆绑 Node 才算命中。
 * 参数全部可注入，便于测试。
 */
export function resolveDshRoot(opts = {}) {
  const resourcesPath = opts.resourcesPath ?? process.resourcesPath;
  const execPath = opts.execPath ?? process.execPath;
  const env = opts.env ?? process.env;
  const hasBundledNode = (root) => {
    const bin = join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin');
    return existsSync(join(bin, 'node.exe')) || existsSync(join(bin, 'node'));
  };
  const candidates = [];
  if (typeof resourcesPath === 'string' && resourcesPath.trim() !== '') candidates.push(dirname(resourcesPath));
  if (typeof execPath === 'string' && execPath.trim() !== '') candidates.push(dirname(execPath));
  const instDir = env?.DSH_INSTALL_DIR;
  if (typeof instDir === 'string' && instDir.trim() !== '') {
    const cut = instDir.replace(/\\/g, '/').indexOf('/resources/');
    if (cut > 0) candidates.push(instDir.slice(0, cut));
  }
  for (const raw of candidates) {
    const root = raw.replace(/[\\/]+$/, '');
    if (root !== '' && hasBundledNode(root)) return root;
  }
  return undefined;
}

/**
 * W105（0.5.3）：把解析到的安装根写到 undo home，供离线启动器读取。
 * 解析不到（或写失败）都不影响挂载；返回写入的根，没写返回 undefined。
 */
export async function recordDshRoot(dir, opts = {}) {
  const root = resolveDshRoot(opts);
  if (!root) return undefined;
  await fs.writeFile(join(dir, 'dsh-root.txt'), `${root}\n`, 'utf8');
  return root;
}

/**
 * W99（0.5.3）：环境自检从 package lifecycle 脚本移到首次挂载。
 * 起因：`prepare` 与 `postinstall` 让 pnpm 把整个 profile 的安装拦在 allowBuilds
 * 审批上——git 托管包报 ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED，npm 包报
 * ERR_PNPM_IGNORED_BUILDS，与插件本身是否需要构建无关。
 * 规则：每个进程只跑一次；只记日志，绝不抛出；DSH_UNDO_SKIP_ENV_CHECK=1 跳过；
 * 既无阻断也无提示时不打扰。判据与 tools/install-preflight.mjs 共用 env-check.mjs。
 */
let envChecked = false;

async function reportEnvironmentOnce(ctx) {
  if (envChecked) return;
  envChecked = true;
  if (process.env[SKIP_ENV] === '1') return;
  try {
    const result = await detectEnv();
    if (result.blocking.length === 0 && result.advisory.length === 0) return;
    const lang = pickLang(process.env);
    const report = formatEnvReport(result, lang).trimEnd();
    const head = lang === 'en'
      ? 'startup environment check (no install hooks since 0.5.3)'
      : lang === 'zh'
        ? '启动期环境自检（0.5.3 起不再用安装钩子）'
        : '启动期环境自检 / startup environment check（0.5.3 起不再用安装钩子 / no install hooks since 0.5.3）';
    const text = `[dsh-undo-savepoint] ${head}\n${report}`;
    if (result.blocking.length > 0) ctx.logger.warn(text);
    else ctx.logger.info(text);
  } catch (error) {
    try { ctx.logger.warn(`[dsh-undo-savepoint] environment check skipped: ${String(error?.message ?? error)}`); } catch { /* logger 不可用时静默 */ }
  }
}

// canary.5：分段计时保留两位小数，非数字一律 null，不造数。
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/**
 * W125：启动体检的埋点入口。体检 + 写 boot-state（healthSummary 与 healthTiming）一次做完，
 * 冒烟可直接调用，不必等 30 秒定时器。采样器在 finally 里停，体检抛错也不留定时器。
 * bootRoot 默认取 cfg.autoDir；启动路径传启动时捕获的根，避免切库后写错位置（W116）。
 * canary.5：extra.seg 收 okAt 到体检之间的三段耗时（读 boot-state、写 ok:true、verifySnapshotState）。
 */
export async function runBootHealthScan(cfg, bootRoot = cfg.autoDir, extra = {}) {
  const sampler = startLagSampler(50);
  const eluStart = typeof performance !== 'undefined' && typeof performance.eventLoopUtilization === 'function'
    ? performance.eventLoopUtilization()
    : null;
  try {
    const health = await healthCheck(cfg, { timing: true });
    const lag = sampler.stop();
    let eluUtilization = null;
    let eluActiveMs = null;
    try {
      if (typeof performance !== 'undefined' && typeof performance.eventLoopUtilization === 'function') {
        const elu = eluStart ? performance.eventLoopUtilization(eluStart) : performance.eventLoopUtilization();
        if (Number.isFinite(elu.utilization)) eluUtilization = Math.round(elu.utilization * 1000) / 1000;
        if (Number.isFinite(elu.active)) eluActiveMs = Math.round(elu.active);
      }
    } catch { /* 取不到就写 null */ }
    const t = health.timing ?? {};
    const healthTiming = {
      at: health.ts,
      totalMs: t.totalMs ?? null,
      censusMs: t.censusMs ?? null,
      diskMs: t.diskMs ?? null,
      patchMs: t.patchMs ?? null,
      listMs: t.listMs ?? null,
      walkMs: t.walkMs ?? null,
      statMs: t.statMs ?? null,
      maxLagMs: lag.maxLagMs,
      eluUtilization,
      eluActiveMs,
      // canary.5：okAt 到体检之间的逐段耗时。对账恒等式：
      // (healthSummary.ts − okAt) ≈ readBootStateMs + writeBootStateMs + verifyMs + totalMs
      // shouldScanHealth 是纯函数、微秒级，不单独计，落在残差里。
      readBootStateMs: r2(extra?.seg?.readBootStateMs),
      writeBootStateMs: r2(extra?.seg?.writeBootStateMs),
      verifyMs: r2(extra?.seg?.verifyMs),
    };
    const cur = await readBootState(cfg, bootRoot) ?? {};
    await writeBootState(cfg, {
      ...cur,
      healthSummary: { ts: health.ts, findings: health.findings.length, sessions: health.sessions.total, snapshots: health.snapshots.total, lastSnapshotAgeMin: health.snapshots.lastSnapshotAgeMin },
      healthTiming,
    }, bootRoot);
    return { health, healthTiming };
  } finally {
    sampler.stop();
  }
}

export function apply(ctx, config = {}) {
  ctxRef = ctx;
  /**
   * rc8 兼容盖子（2026-08-20）：DSH 服务 API（tools / systemPrompt / webServer
   * 等）调用逐项包 try/catch——rc8 若改了某个服务签名，单项失败只 logger.warn
   * 降级跳过，绝不从 apply() 抛出中断整个插件树（安全模式与离线工具不受影响）。
   */
  const safeEffect = (effectFn, label) => {
    try {
      return ctx.effect(effectFn, label);
    } catch (error) {
      try { ctx.logger.warn(`[dsh-undo-savepoint] ${label} skipped (degraded): ${String(error?.message ?? error)}`); } catch { /* logger 也不可用时静默 */ }
      return undefined;
    }
  };
  /**
   * I12 注册防御：工具注册统一走这里。重复注册（双重挂载漏网、include 未被扫描
   * 到等）只告警跳过，绝不抛错炸掉启动；与 safeEffect 构成双重保险。
   */
  const registeredTools = new Set();
  /**
   * W31：本实例已注册副作用的 dispose 集合。用户首次挂载拒绝 consent 时，
   * 需要把已经同步注册的工具全部回收（工具注册在 apply 同步段，拿不到
   * 异步的 consent 结果，所以用「先注册、拒绝则回收」而不是异步 apply：
   * cordis 的 fiber.execute 不 await 插件回调，异步 apply 会让 ctx.effect
   * 注册晚于 fiber 建立，破坏卸载/HMR 的注销语义）。
   */
  const mountedDisposers = [];
  const registerToolOnce = (tool) => {
    const name = tool?.name;
    if (registeredTools.has(name)) {
      ctx.logger.warn(`[dsh-undo-savepoint] tool "${name}" already registered by this instance; skipping duplicate.`);
      return undefined;
    }
    try {
      // 返回真实 dispose：插件卸载/HMR 时工具要能正常注销（勿吞掉）
      const dispose = ctx.tools.register(tool);
      registeredTools.add(name);
      // W31：登记到本实例的回收集合。consent 被拒时按此逐个注销；正常挂载时
      // 这些 dispose 由 cordis 的 ctx.effect 生命周期负责，此处仅作回收备份。
      if (typeof dispose === 'function' && !mountedDisposers.includes(dispose)) mountedDisposers.push(dispose);
      return dispose ?? (() => { /* 服务未返回 dispose 时空操作 */ });
    } catch (error) {
      if (/already registered/i.test(String(error?.message ?? error))) {
        ctx.logger.warn(`[dsh-undo-savepoint] tool "${name}" is already registered (duplicate mount); degraded: skipped.`);
        return undefined;
      }
      throw error;
    }
  };
  const fileSettings = loadSettingsFile();
  // Legacy option: config.snapshotDir (old flat root) derives the new stores.
  const legacyRoot = config.snapshotDir ?? undefined;
  // 当前 profile（v0.3.3，issue #3）：W47 起统一走 lib/base.mjs 的六层解析器，
  // 层序 = plugin config > settings 文件 > argv --profile > 宿主 profile 通道 > DSH_PROFILE > web。
  // 宿主侧此前另有一份「只扫 argv」的解析，与 buildConfig 漂移；现在两处共用同一实现。
  let hostProfileName = null;
  try {
    // 仅由 dsh profile 启动时存在（profile-boot.d.ts：Context.profileContext 可选）。
    // 服务缺失时静默跳过本层，绝不让 profile 探测影响插件加载。
    const pc = ctx?.profileContext;
    if (pc && typeof pc.name === 'string' && pc.name.trim().length > 0) hostProfileName = pc.name.trim();
    // W132：登记运行期安装锚点（profileContext.installAnchor 指向 @deepseek-ai/dsh 的
    // package.json）。桌面 asar 布局下 DSH_INSTALL_DIR 只注入给 shell 工具，宿主进程读不到，
    // readDshVersion 与 bundle 锚点探测靠这个值才拿得到宿主安装位置。
    if (pc && typeof pc.installAnchor === 'string' && pc.installAnchor.trim().length > 0) setHostInstallAnchor(pc.installAnchor);
  } catch { /* 服务不存在或访问器抛错：本层视为未命中 */ }
  const resolvedProfile = resolveProfileName({ configProfileName: config.profileName, hostProfileName });
  const profileName = resolvedProfile.name;
  // 快照仓库默认根：按 profile 隔离，旧平铺目录兼容回退；W47 起带连续性守卫
  const storeRoots = resolveStoreRoots(profileName, { source: resolvedProfile.source });
  const cfg = {
    settingsFile: SETTINGS_FILE,
    profileName,
    /** W47：profile 名的解析来源（config / settings / arg / host / env / default）。 */
    profileSource: resolvedProfile.source,
    /** W47：作用域为空而沿用历史快照位置时，记下沿用的位置。 */
    storeInheritedFrom: storeRoots.inheritedFrom ?? null,
    homeDir: config.homeDir ?? undefined,
    // profileDir 默认 = 当前 profile 目录（此前硬编码 web，issue #3）
    profileDir: config.profileDir ?? join(DSH_HOME, 'profiles', profileName),
    manualDir: config.manualDir ?? (legacyRoot ? join(legacyRoot, 'manual') : undefined) ?? fileSettings.manualDir ?? storeRoots.manualDir,
    autoDir: config.autoDir ?? (legacyRoot ? join(legacyRoot, 'auto') : undefined) ?? fileSettings.autoDir ?? storeRoots.autoDir,
    keepAuto: config.keepAuto ?? fileSettings.keepAuto,
    keepPre: config.keepPre ?? fileSettings.keepPre ?? DEFAULT_SETTINGS.keepPre,
    autoCleanup: config.autoCleanup ?? fileSettings.autoCleanup ?? DEFAULT_SETTINGS.autoCleanup,
    watchDebounceMs: config.watchDebounceMs ?? fileSettings.watchDebounceMs,
    autoEnabled: config.autoEnabled ?? fileSettings.autoEnabled,
    /** 敏感模式（v0.3.2）：'redact' 脱敏+vault（默认）| 'keep' 明文旧行为。 */
    sensitiveMode: config.sensitiveMode ?? fileSettings.sensitiveMode ?? 'redact',
    /** W73（#50）：对话头按钮档位。白名单外的值（含两端历史文件里的脏值）一律回落 auto。 */
    headerMode: normalizeHeaderMode(config.headerMode) ?? normalizeHeaderMode(fileSettings.headerMode) ?? DEFAULT_SETTINGS.headerMode,
    /** 用户插件目录白名单（v0.2）：留空（空数组或未配置）= 自动发现 node_modules 下的 junction。 */
    pluginDirs: Array.isArray(config.pluginDirs) ? config.pluginDirs : (Array.isArray(fileSettings.pluginDirs) ? fileSettings.pluginDirs : []),
    /** 消息级撤销（V0.4.0，P6）设置。 */
    keepMessageOps: config.keepMessageOps ?? fileSettings.keepMessageOps ?? DEFAULT_SETTINGS.keepMessageOps,
    fileToolWhitelist: Array.isArray(config.fileToolWhitelist) ? config.fileToolWhitelist : (Array.isArray(fileSettings.fileToolWhitelist) ? fileSettings.fileToolWhitelist : DEFAULT_SETTINGS.fileToolWhitelist),
    workspaceDirs: Array.isArray(config.workspaceDirs) ? config.workspaceDirs : (Array.isArray(fileSettings.workspaceDirs) ? fileSettings.workspaceDirs : DEFAULT_SETTINGS.workspaceDirs),
    workspaceWatch: config.workspaceWatch ?? fileSettings.workspaceWatch ?? DEFAULT_SETTINGS.workspaceWatch,
    /** 桌面快捷方式（V0.4.0 新增）：插件加载后自动在桌面创建打开局外工具的快捷方式。 */
    createDesktopShortcut: config.createDesktopShortcut ?? fileSettings.createDesktopShortcut ?? DEFAULT_SETTINGS.createDesktopShortcut,
    desktopDir: config.desktopDir ?? fileSettings.desktopDir,
    /** 定时快照（V0.4.0 P4）：间隔制，0=关闭。 */
    scheduledSnapshotEnabled: config.scheduledSnapshotEnabled ?? fileSettings.scheduledSnapshotEnabled ?? DEFAULT_SETTINGS.scheduledSnapshotEnabled,
    scheduledSnapshotMs: config.scheduledSnapshotMs ?? fileSettings.scheduledSnapshotMs ?? DEFAULT_SETTINGS.scheduledSnapshotMs,

    /** 启动体检开关（默认开，键由 base.DEFAULT_SETTINGS 提供）。必须接进运行时 cfg，
     *  否则 publicSettings 与 30 秒体检守卫读到的永远是 undefined。 */
    bootHealthEnabled: config.bootHealthEnabled ?? fileSettings.bootHealthEnabled ?? DEFAULT_SETTINGS.bootHealthEnabled,
    /** W123：启动体检节流窗口（小时；0 = 每次启动都扫）。与 bootHealthEnabled 同形接进运行时 cfg。 */
    healthScanEveryHours: config.healthScanEveryHours ?? fileSettings.healthScanEveryHours ?? DEFAULT_SETTINGS.healthScanEveryHours,
    /** W111：崩溃记录条数上限（0 = 不限）。与 bootHealthEnabled 同形接进运行时 cfg。 */
    crashLogKeep: config.crashLogKeep ?? fileSettings.crashLogKeep ?? DEFAULT_SETTINGS.crashLogKeep,
    /**
     * V0.5.0 F3：DSH 升级护航开关（默认开，键由 base.DEFAULT_SETTINGS 提供）。
     * 与 bootHealthEnabled 同形：必须接进运行时 cfg，否则 W19 启动块读到的永远是 undefined。
     */
    upgradeGuardEnabled: config.upgradeGuardEnabled ?? fileSettings.upgradeGuardEnabled ?? DEFAULT_SETTINGS.upgradeGuardEnabled,
    /**
     * V0.5.0 F3：崩溃自愈阈值（连续启动失败次数；0 = 关闭）。与 bootHealthEnabled 同形，
     * 必须接进运行时 cfg，否则 W30 启动块读到的永远是 undefined（退化为默认 2，设置不生效）。
     */
    autoSafeModeAfterFails: config.autoSafeModeAfterFails ?? fileSettings.autoSafeModeAfterFails ?? DEFAULT_SETTINGS.autoSafeModeAfterFails,
    /**
     * V0.5.0 W31 安装确认。三态：undefined 从未确认（首次挂载走询问）、
     * true 已确认启用、false 用户拒绝（停用模式：不注册工具、不建快捷方式）。
     */
    consent: config.consent ?? fileSettings.consent,
    consentAt: config.consentAt ?? fileSettings.consentAt ?? null,
    /** >0 while a restore is writing files: the watcher must NOT auto-snapshot
     * the restore's own writes, or the new auto snapshot would block redo. */
    suppressAuto: 0,
    /** destName -> sha1 of what the last restore wrote (echo detection). */
    restoredHashes: new Map(),
  };

  // W62：实例切换的运行时身份。默认是本进程宿主自己；切到 settings.instances 的某项后，
  // 库根会显式重绑到目标 home，这两个字段只用于界面显示。
  cfg.instanceName = null;
  cfg.instanceSource = 'host';
  cfg.instancePort = null;
  // 切回默认（POST {reset:true}）要用的启动快照，与 settings 的 current 分开存。
  const bootDefaults = {
    homeDir: cfg.homeDir,
    profileDir: cfg.profileDir,
    profileName: cfg.profileName,
    profileSource: cfg.profileSource,
    manualDir: cfg.manualDir,
    autoDir: cfg.autoDir,
    settingsFile: cfg.settingsFile,
    storeInheritedFrom: cfg.storeInheritedFrom,
  };
  // 切库会把这些键替换成目标实例的值，reset 必须逐键还原（只还原路径不够）。
  const BOOT_EDITABLE = ['autoEnabled', 'watchDebounceMs', 'keepAuto', 'keepPre', 'autoCleanup', 'manualDir', 'autoDir', 'sensitiveMode', 'pluginDirs', 'workspaceDirs', 'workspaceWatch', 'createDesktopShortcut', 'desktopDir', 'scheduledSnapshotEnabled', 'scheduledSnapshotMs', 'bootHealthEnabled', 'healthScanEveryHours', 'crashLogKeep', 'upgradeGuardEnabled', 'autoSafeModeAfterFails', 'guardAutoSafeMode', 'guardShortcutEnabled', 'keepMessageOps', 'fileToolWhitelist', 'headerButtons'];
  const bootEditable = Object.fromEntries(BOOT_EDITABLE.map((k) => [k, Array.isArray(cfg[k]) ? [...cfg[k]] : cfg[k]]));
  /** 实例自己的 settings 文件；切到某实例后，所有可编辑设置都以这份文件为准。 */
  const instanceSettingsPath = (home) => join(home, 'undo', 'settings.json');
  /** 把一次实例裁决落到运行时 cfg：库根与 settingsFile 一起切，单改 homeDir 搬不动快照库。 */
  /**
   * 把一次实例裁决落到运行时 cfg：home、profile、库根、settingsFile 一起切。
   * profileOverride 优先于实例自带的 profile 提示；home 决定库根与 settings 文件。
   */
  const applyInstanceCfg = (target, res, profileOverride) => {
    const home = res?.home;
    const roots = storeRootsFor(home);
    if (!roots) return false;
    const profile = String(profileOverride ?? res?.profile ?? target.profileName ?? 'web').trim() || 'web';
    const targetSettings = instanceSettingsPath(home);
    const raw = loadSettingsAt(targetSettings);
    const proots = storeRootsProfileFor(home, profile);
    target.homeDir = home;
    target.profileName = profile;
    target.profileSource = res.source ?? target.profileSource;
    target.profileDir = join(home, 'profiles', profile);
    target.manualDir = proots.manualDir;
    target.autoDir = proots.autoDir;
    target.settingsFile = targetSettings;
    if (raw) applySettingsToCfg(target, raw);
    // settings 里的 manualDir/autoDir 是 publicSettings 每次都写的固定值，直接当覆盖会把
    // 上一份 profile 的默认路径钉死。只有真正自定义（非默认布局）的目录才保留。
    target.manualDir = raw && !isImplicitStoreDir(home, raw.manualDir) ? raw.manualDir : proots.manualDir;
    target.autoDir = raw && !isImplicitStoreDir(home, raw.autoDir) ? raw.autoDir : proots.autoDir;
    target.instanceName = res.name ?? null;
    target.instanceSource = res.source ?? null;
    target.instancePort = res.port ?? null;
    target.storeInheritedFrom = proots.inheritedFrom ?? null;
    return true;
  };
  /** 快照目录里 manifest 的条数（不解析 manifest 内容，只用于 profile 维度总量显示）。 */
  const countStoreSnapshots = async (roots) => {
    let n = 0;
    for (const base of [roots?.manualDir, roots?.autoDir]) {
      if (!base) continue;
      try {
        const entries = await fs.readdir(base, { withFileTypes: true });
        for (const e of entries) if (e.isDirectory() && existsSync(join(base, e.name, 'manifest.json'))) n += 1;
      } catch { /* 目录不存在 = 0 条 */ }
    }
    return n;
  };
  /** 某个 home × profile 的库根详情；liveCfg 传入时复用已算好的列表，避免重复扫盘。 */
  const profileInfoFor = async (home, profile, liveCfg) => {
    const roots = storeRootsProfileFor(home, profile);
    let manualDir = roots.manualDir;
    let autoDir = roots.autoDir;
    const raw = loadSettingsAt(instanceSettingsPath(home));
    if (raw && !isImplicitStoreDir(home, raw.manualDir)) manualDir = raw.manualDir;
    if (raw && !isImplicitStoreDir(home, raw.autoDir)) autoDir = raw.autoDir;
    const store = describeStoreAt(home, profile, manualDir, autoDir, LEGACY_ROOT);
    const total = liveCfg ? (await listSnapshots(liveCfg)).length : await countStoreSnapshots({ manualDir, autoDir });
    return {
      name: profile, manualDir, autoDir,
      storeRoot: store.root, storeScope: store.scope, sharedStore: store.shared,
      total, exists: roots.exists === true,
    };
  };
  /** 一个 home 下所有 profile 的库根详情（web 在前、desktop 次之）。 */
  const profilesInfoFor = async (home) => {
    const out = [];
    for (const name of listProfilesFor(home)) {
      out.push(await profileInfoFor(home, name, name === cfg.profileName ? cfg : null));
    }
    return out;
  };
  /** 同 home 切到另一个 profile：只换库根与 profileDir，settingsFile 不变。 */
  const cfgForProfile = (target, profile) => {
    const home = target.homeDir ?? DSH_HOME;
    const roots = storeRootsProfileFor(home, profile);
    const raw = loadSettingsAt(target.settingsFile ?? instanceSettingsPath(home));
    let manualDir = roots.manualDir;
    let autoDir = roots.autoDir;
    if (raw && !isImplicitStoreDir(home, raw.manualDir)) manualDir = raw.manualDir;
    if (raw && !isImplicitStoreDir(home, raw.autoDir)) autoDir = raw.autoDir;
    return {
      ...target, profileName: profile, profileDir: join(home, 'profiles', profile),
      manualDir, autoDir, storeInheritedFrom: roots.inheritedFrom ?? null,
    };
  };
  /** 生效实例的统一形状：GET /instances 的 effective 与切换响应共用。 */
  const effectivePayload = (port) => {
    const home = cfg.homeDir ?? DSH_HOME;
    const store = describeStoreAt(home, cfg.profileName, cfg.manualDir, cfg.autoDir, LEGACY_ROOT);
    return {
      name: cfg.instanceName ?? null, port: cfg.instancePort ?? port ?? null,
      home, profile: cfg.profileName ?? null, profileSource: cfg.profileSource ?? null,
      source: cfg.instanceSource ?? null, storeRoot: store.root, storeScope: store.scope,
      settingsFile: cfg.settingsFile, mode: 'host',
    };
  };
  /** 探测一个实例端口：能答 status 即在线；旧版插件（无 profileName/storeRoot）标 hasApi=false。 */
  const probeInstance = async (inst) => {
    const out = {
      name: inst.name, port: inst.port ?? null, home: inst.home, profile: inst.profile ?? null, url: inst.url ?? null,
      reachable: false, hasApi: false, apiVersion: null, currentProfile: null,
      profiles: listProfilesFor(inst.home), total: null, storeRoot: null, settingsFile: null, instanceName: null, probedHome: null, homeMismatch: false, error: null,
    };
    if (out.port) {
      try {
        const r = await fetch(`http://127.0.0.1:${out.port}/api/undo/status`, { signal: AbortSignal.timeout(1200) });
        out.reachable = true;
        if (r.ok) {
          const data = await r.json().catch(() => null);
          if (data && data.ok === true) {
            out.hasApi = data.profileName !== undefined || data.storeRoot !== undefined;
            out.apiVersion = out.hasApi ? 2 : null;
            if (typeof data.profileName === 'string') out.currentProfile = data.profileName;
            if (typeof data.homeDir === 'string' && data.homeDir !== '') out.probedHome = data.homeDir;
            if (Number.isFinite(data.total)) out.total = data.total;
            if (typeof data.storeRoot === 'string') out.storeRoot = data.storeRoot;
            if (typeof data.settingsFile === 'string') out.settingsFile = data.settingsFile;
            if (typeof data.instanceName === 'string') out.instanceName = data.instanceName;
            out.profiles = listProfilesFor(out.home);
          }
        }
      } catch (error) {
        out.error = String(error?.message ?? error);
      }
    }
    // 配置里的 home 是用户写的意志，探测只补「端口实际指向哪」的旁证，绝不覆盖。
    out.homeMismatch = !!(out.probedHome && String(out.probedHome).toLowerCase().replace(/[\\/]+$/, '') !== String(out.home).toLowerCase().replace(/[\\/]+$/, ''));
    const settings = loadSettingsAt(instanceSettingsPath(out.home)) ?? {};
    if (!out.currentProfile) {
      out.currentProfile = typeof settings.currentProfile === 'string' ? settings.currentProfile
        : typeof settings.profileName === 'string' ? settings.profileName : (out.profile ?? 'web');
    }
    if (out.total === null) {
      const pi = await profileInfoFor(out.home, out.currentProfile, null);
      out.total = pi.total;
      out.storeRoot = out.storeRoot ?? pi.storeRoot;
    }
    if (!out.settingsFile) out.settingsFile = instanceSettingsPath(out.home);
    return out;
  };
  // W62：settings 里登记了实例且 current 指向一个存在的 home 时，启动即切过去，
  // 与离线启动器的 current 语义一致；配置坏了只跳过，不影响插件加载。
  try {
    const bootInstances = normalizeInstances(fileSettings.instances);
    if (bootInstances.length > 0) {
      const bootRes = resolveInstance({ instances: bootInstances, current: fileSettings.current, envHome: null });
      if (bootRes.ok && bootRes.home && existsSync(bootRes.home)) applyInstanceCfg(cfg, bootRes, fileSettings.currentProfile);
    }
  } catch { /* 实例配置损坏：保持宿主默认 */ }
  // W62：切库要等长操作收尾（撤销/恢复/导出/导入），排队不拒绝。
  let inflightOps = 0;
  const withOpLock = async (fn) => {
    inflightOps += 1;
    try { return await fn(); } finally { inflightOps -= 1; }
  };
  const waitOpsIdle = async (timeoutMs = 30000) => {
    const t0 = Date.now();
    while (inflightOps > 0 && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 50));
    return inflightOps === 0;
  };

  void (async () => {
    try {
      /**
       * W31 首次挂载声明与确认（first-run consent）。
       * 顺序说明：工具注册在 apply 的同步段（拿不到异步确认结果），因此这里是
       * 「先注册、用户拒绝则回收」——consent=false 的终态是工具全部注销、
       * 设置保留 consent:false，后续每次挂载到此直接返回，不再重复询问。
       * 设置文件一旦存在就不再询问（无论 y/n），避免每次启动都弹问题。
       */
      if (cfg.consent === false) {
        ctx.logger.warn('[dsh-undo-savepoint] consent was declined; running in disabled mode (no tools registered). Uninstall with node tools/uninstall.mjs, or set consent:true in settings and restart.');
        return;
      }
      if (cfg.consent !== true) {
        const firstRun = !(await pathExists(cfg.settingsFile));
        if (firstRun) {
          ctx.logger.info(`\n${getConsentText()}\n`);
          const verdict = await promptConsent(cfg);
          const accepted = verdict?.accepted !== false;
          const rawConsent = accepted ? true : false;
          cfg.consent = rawConsent;
          cfg.consentAt = new Date().toISOString();
          try {
            await fs.mkdir(dirname(cfg.settingsFile), { recursive: true });
            await fs.writeFile(cfg.settingsFile, JSON.stringify({ ...(loadSettingsAt(cfg.settingsFile) ?? {}), ...publicSettings(cfg) }, null, 2), 'utf8');
          } catch (error) {
            ctx.logger.warn(`[dsh-undo-savepoint] consent could not be persisted: ${String(error?.message ?? error)}`);
          }
          if (!accepted) {
            let removed = 0;
            for (const d of mountedDisposers.splice(0)) {
              try { d(); removed += 1; } catch { /* 单个注销失败不影响其余 */ }
            }
            ctx.logger.warn(`[dsh-undo-savepoint] 已停用：用户拒绝首次运行确认（${verdict?.reason ?? 'declined'}），已注销 ${removed} 个工具并跳过启动副作用。`);
            ctx.logger.warn('[dsh-undo-savepoint] 卸载方法见 README 卸载一节，或运行 node tools/uninstall.mjs。');
            return;
          }
          if (verdict?.asked === false) ctx.logger.info('[dsh-undo-savepoint] consent: auto-accepted (non-interactive)');
        }
      }
      // W99（0.5.3）：启动期环境自检，替代原来的 prepare / postinstall 安装钩子。
      // fire-and-forget，只记日志；拒绝 consent 的路径在上面已经 return，不会跑到这里。
      void reportEnvironmentOnce(ctx);
      await fs.mkdir(cfg.manualDir, { recursive: true });
      await fs.mkdir(cfg.autoDir, { recursive: true });
      // V0.4.0 桌面快捷方式：插件加载后自动在桌面创建打开局外工具的快捷方式。
      // fire-and-forget（不 await，绝不拖慢启动时序）+ 永不抛出（失败仅告警）。
      try {
        void ensureDesktopShortcut(cfg).then((ds) => {
          if (ds.action === 'created' || ds.action === 'exists') ctx.logger.info(`[dsh-undo-savepoint] desktop shortcut ${ds.action}: ${ds.path ?? ''}`);
          else if (ds.action === 'error') ctx.logger.warn(`[dsh-undo-savepoint] desktop shortcut skipped: ${ds.error ?? 'unknown'}`);
        }).catch((e) => { try { ctx.logger.warn(`[dsh-undo-savepoint] desktop shortcut skipped: ${String(e?.message ?? e)}`); } catch { /* noop */ } });
      } catch (e) { try { ctx.logger.warn(`[dsh-undo-savepoint] desktop shortcut skipped: ${String(e?.message ?? e)}`); } catch { /* noop */ } }
      // v0.5.0 W29：守卫快捷方式（guardShortcutEnabled 默认 false，静默跳过）
      void ensureGuardShortcut(cfg).then((gs) => {
        if (gs.action === 'created') ctx.logger.info(`[dsh-undo-savepoint] guard shortcut created: ${gs.path ?? ''}`);
        else if (gs.action === 'error') ctx.logger.warn(`[dsh-undo-savepoint] guard shortcut skipped: ${gs.error ?? 'unknown'}`);
      }).catch(() => { /* noop */ });
      // I12：启动去重自愈——同插件多处挂载（bundle / profile patch / home patch
      // 叠加，或 include 引用重复）会导致工具重复注册、DSH 启动即崩；启动时
      // 扫描并只保留 canonical 挂载（见 dedupeMount 注释）。
      const dup = await dedupeMount(cfg);
      if (dup.removed.length > 0) {
        ctx.logger.warn(`[dsh-undo-savepoint] duplicate mounts found (${dup.found}): kept ${dup.kept}, removed ${dup.removed.join(', ')}`);
      }
      // R5/B2：安全模式启动校验——残留状态（换 home/profile/重建）降级不激活；
      // 激活中的安全模式若丢了 undo 挂载（profile 初始化竞态 H1），自动补回。
      const sm = await safeModeStatus(cfg);
      if (sm.active) {
        const patch = filePath(cfg, { root: 'profile', rel: 'cordis.patch.yml' });
        if (await pathExists(patch)) {
          const text = await fs.readFile(patch, 'utf8');
          if (!text.includes('dsh-undo-savepoint')) {
            if (await ensureMount(cfg)) ctx.logger.warn('[dsh-undo-savepoint] safe mode: undo mount was missing, re-ensured automatically.');
          }
        }
      } else if (sm.stale) {
        ctx.logger.warn('[dsh-undo-savepoint] safe-mode state belongs to another home/profile; treated as not active.');
      }
      const moved = await migrateLegacy(cfg);
      if (moved > 0) ctx.logger.info(`[dsh-undo-savepoint] migrated ${moved} legacy snapshot(s)`);
      // B4：启动时只读校验补丁托管清单——缺补丁只告警提示（绝不自动改文件），
      // 修复走离线脚本 tools/apply-dsh-patches.ps1 apply。
      try {
        const pv = await patchVerify(cfg);
        if (pv.ok === false && Array.isArray(pv.missing) && pv.missing.length > 0) {
          ctx.logger.warn(`[dsh-undo-savepoint] dsh-session-persistence-jsonl 缺 ${pv.missing.length} 个容错补丁（${pv.missing.join(', ')}）——会话文件损坏仍可能导致启动崩溃。离线运行 tools/apply-dsh-patches.ps1 apply 修复。`);
        } else if (pv.ok === false && typeof pv.reason === 'string' && pv.reason.startsWith('unmatched:')) {
          // v0.4.5：DSH 版本演进后补丁子串在产物中找不到（unmatched）此前完全
          // 静默——明确告警，提示清单待更新，避免 rc.1+ 用户误以为补丁仍在。
          ctx.logger.warn(`[dsh-undo-savepoint] 容错补丁与当前 DSH 版本不匹配（${pv.reason}）——补丁子串在产物中未命中，运行 tools/apply-dsh-patches.ps1 status 查看详情。插件功能不受影响，仅容错补丁失效。`);
        }
      } catch { /* 校验失败不影响启动 */ }
      // W98（#57 第 3 项）：把宿主安装根记到 undo home，供离线启动器在系统没装 Node 时
      // 复用安装包自带的 Node。W105（0.5.3）起按宿主自身信息解析，见 resolveDshRoot。
      try {
        await recordDshRoot(dirname(SETTINGS_FILE));
      } catch { /* 尽力而为，写不了不影响挂载 */ }
      const snap = await createSnapshot(cfg, 'baseline', 'plugin-mounted');
      const list = await listSnapshots(cfg);
      const pruned = await pruneAuto(cfg, list);
      const prunedN = pruned.removedAuto + pruned.removedPre;
      ctx.logger.info(`[dsh-undo-savepoint] baseline snapshot ${snap.id}${prunedN > 0 ? ` (pruned ${prunedN})` : ''}`);
      // v0.5.0 F3：DSH 升级护航——版本变化先打保险快照，再持久化新状态（顺序不可反）。
      if (cfg.upgradeGuardEnabled !== false) {
        try {
          const guard = await dshVersionGuard(cfg);
          if (guard.changed) {
            const ins = await createSnapshot(cfg, 'auto', 'dsh-upgrade-guard', { tags: ['dsh-upgrade'] });
            ctx.logger.info(`[dsh-undo-savepoint] DSH 版本变化 ${guard.previous} -> ${guard.current}，升级保险快照 ${ins.id}。`);
            // v0.5.0 F3：升级后首次启动的兼容体检与会话普查报告（浅层；深层分类按需用 undo_scan）
            const upg = await healthCheck(cfg);
            const g = upg.sessions.byGeneration;
            const gHigher = upg.sessions.higherGenerations > 0 ? `，另有 ${upg.sessions.higherGenerations} 个更高代际` : '';
            ctx.logger.info(`[dsh-undo-savepoint] 升级后体检：会话 ${upg.sessions.total} 个（v0 ${g.v0} / v2 ${g.v2} / v3 ${g.v3} / v4 ${g.v4}${gHigher}），快照 ${upg.snapshots.total} 个，磁盘占用 ${upg.disk.storeBytes} 字节。`);
            for (const f of upg.findings) ctx.logger.warn(`[dsh-undo-savepoint] 体检发现 [${f.level}] ${f.code}：${f.detail}`);
            await persistVersionState(cfg, { ...guard.state, upgradedSnapshotId: ins.id });
          } else {
            await persistVersionState(cfg, guard.state);
          }
        } catch { /* 护航失败不影响启动 */ }
      }
    } catch (error) {
      ctx.logger.warn(`[dsh-undo-savepoint] startup: ${String(error?.message ?? error)}`);
    }
  })();

  // ── crash self-check (v0.3, module 3): boot-state.json ────────────────
  // 旧版 .booting 30s 标记；v0.3 升级为 boot-state.json，记录每次启动结果
  // 并保留"最后正常启动时间"(lastGoodAt)：
  //   apply 时 → 读上次状态，若上次 ok!=true 判定崩溃，写入本次 startedAt
  //   30s 后   → ok=true, lastGoodAt=now（正常启动完成）
  //   dispose  → 正常关闭，立即标记 ok=true
  // 崩溃瞬间无法写文件，靠"下一次启动发现上次 ok!=true"归因；lastGoodAt 用于
  // 计算"最后正常状态的快照"，undo_list / WebUI 给出具体回退目标（模块 3）。
  cfg.bootAlert = { crashed: false, lastGoodAt: null, crashReason: null };
  // W116：启动时捕获写盘根；切库只改 cfg.autoDir，不碰本次启动的 boot-state 位置。
  const bootRoot = cfg.autoDir;
  const bootStatePath = join(bootRoot, 'boot-state.json');
  safeEffect(async () => {
    try {
      await fs.mkdir(bootRoot, { recursive: true });
      // 旧版 .booting 兼容：文件残留也视为上次异常；读后即删
      const legacyCrashed = await pathExists(join(bootRoot, '.booting'));
      if (legacyCrashed) fs.rm(join(bootRoot, '.booting'), { force: true }).catch(() => { /* noop */ });
      let prev = null;
      try { prev = JSON.parse(await fs.readFile(bootStatePath, 'utf8')); } catch { /* 首次启动 */ }
      const crashed = legacyCrashed || (prev !== null && prev.ok !== true);
      // B5：崩溃归因 v2——上次崩溃时扫描日志尾部匹配签名，分类存进 bootAlert
      // 与 boot-state.json（下次启动直接复用，避免日志被滚动覆盖后丢失归因）。
      let crashReason = prev?.crashReason ?? null;
      // W111：日志尾只读一次，既用于分类也进崩溃记录。
      let crashTail = null;
      if (crashed) {
        crashTail = await readCrashLogTail(cfg);
        if (!crashReason && crashTail) crashReason = classifyCrash(crashTail.text);
      }
      // v0.5.0 崩溃自愈：连续失败计数，达阈值自动进安全模式（autoSafeModeAfterFails=0 关闭）。
      // 阈值默认 2：手动 kill 等单次异常不触发（仍走既有横幅建议），连续两次才是真崩溃循环。
      const threshold = Number.isFinite(cfg.autoSafeModeAfterFails) ? cfg.autoSafeModeAfterFails : 2;
      const streak = crashed ? (Number(prev?.bootFailStreak) || 0) + 1 : 0;
      let autoSafeMode = false;
      if (crashed && threshold > 0 && streak >= threshold) {
        try {
          const sm = await safeModeStatus(cfg);
          if (!sm.active) {
            // W48：桌面 profile 会被 safeModeSet 拒动（改写桌面补丁会伤启动），
            // 因此这里必须看返回值再宣布结果，否则日志会谎报「已自动进入安全模式」。
            const r = await safeModeSet(cfg, true); // 自带 safe-mode-before 预快照与插件集备份
            if (r.ok) {
              autoSafeMode = true;
              ctx.logger.warn(`[dsh-undo-savepoint] 连续 ${streak} 次启动未完成，已自动进入安全模式。插件集已备份，用 undo_safe_mode action="off" 一键退出。`);
            } else {
              ctx.logger.warn(`[dsh-undo-savepoint] 连续 ${streak} 次启动未完成，自动安全模式未执行：${typeof r.error === 'string' ? r.error : (r.reason ?? 'unknown')}`);
            }
          }
        } catch { /* 自愈失败不影响启动 */ }
      }
      cfg.bootAlert = { crashed, lastGoodAt: prev?.lastGoodAt ?? null, crashReason, ...(autoSafeMode ? { autoSafeMode: true, streak } : {}) };
      // W111：崩溃现场落盘。放在安全模式判定之后、写本次启动状态之前，字段取最终值，只写一条。
      // 此时还没有实例切换，cfg.autoDir 就是启动根。
      if (crashed) {
        let lastSnapshotId = null;
        try { lastSnapshotId = (await lastGoodSnapshot(cfg, await listSnapshots(cfg)))?.id ?? null; } catch { /* 取不到留 null */ }
        const startedMs = prev?.startedAt ? Date.parse(prev.startedAt) : NaN;
        const lastBootMs = crashTail?.mtimeMs && Number.isFinite(startedMs) ? Math.max(0, crashTail.mtimeMs - startedMs) : null;
        await appendCrashRecord(cfg, {
          ts: new Date().toISOString(),
          streak,
          crashReason: crashReason ?? 'unknown',
          logTail: crashTail ? crashTail.text.slice(-2048) : null,
          lastGoodAt: prev?.lastGoodAt ?? null,
          lastSnapshotId,
          autoSafeMode,
          pluginVersion: await readPluginVersion(),
          dshVersion: await readDshVersion(),
          lastBootMs,
          startedAt: prev?.startedAt ?? null,
          pid: process.pid,
        });
      }
      await writeBootState(cfg, { startedAt: new Date().toISOString(), pid: process.pid, ok: false, okAt: null, lastGoodAt: prev?.lastGoodAt ?? null, crashReason, bootFailStreak: streak }, bootRoot);
      const timer = setTimeout(async () => {
        try {
          // canary.5：okAt 到 healthSummary 之间逐段计时，定位「44 秒缺口」落在哪一段。
          let tSeg = performance.now();
          const cur = await readBootState(cfg, bootRoot) ?? {};
          const readBootStateMs = performance.now() - tSeg;
          tSeg = performance.now();
          await writeBootState(cfg, { ...cur, ok: true, okAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), crashReason: null }, bootRoot);
          const writeBootStateMs = performance.now() - tSeg;
          // W112：这次真的启动成功了，给当前状态对应的那份快照打验证标记。
          // 放在体检之前：体检被节流跳过、或体检整个关掉时，验证照做。
          tSeg = performance.now();
          await verifySnapshotState(cfg);
          const verifyMs = performance.now() - tSeg;
          // v0.5.0 F1：启动健康体检。挂在既有 30 秒 boot-state 定时器上（冲突 3
          // 裁决：不新建生命周期）。静默策略：findings 为空时零输出。
          if (cfg.bootHealthEnabled !== false && shouldScanHealth(cur.healthSummary?.ts ?? null, Date.now(), cfg.healthScanEveryHours ?? 0)) {
            try {
              // W125：体检与写盘收进 runBootHealthScan，多写一份 healthTiming 读数；
              // 被 W123 节流跳过时不调用，旧读数保留。
              const { health } = await runBootHealthScan(cfg, bootRoot, { seg: { readBootStateMs, writeBootStateMs, verifyMs } });
              for (const f of health.findings) {
                ctx.logger.warn(`[dsh-undo-savepoint] 体检发现 [${f.level}] ${f.code}：${f.detail}`);
              }
            } catch { /* 体检失败不影响启动 */ }
          }
        } catch { /* noop */ }
      }, 30000);
      return () => {
        clearTimeout(timer);
        // 正常关闭：标记本次启动成功，避免误报崩溃
        writeBootState(cfg, { startedAt: new Date().toISOString(), pid: process.pid, ok: true, okAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), crashReason: null }, bootRoot).catch(() => { /* noop */ });
      };
    } catch (error) {
      ctx.logger.warn(`[dsh-undo-savepoint] boot state failed: ${String(error?.message ?? error)}`);
      return () => { /* noop */ };
    }
  }, 'dsh-undo-savepoint.bootstate');

  // ── tools ──────────────────────────────────────────────────────────────
  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_snapshot',
    description: 'Create a MANUAL config snapshot (stored in the manual store, never auto-pruned; e.g. "before installing X", "known-good baseline"). Snapshots are also auto-created on config changes (auto store).',
    parameters: {
      reason: { type: 'string', description: 'Why this snapshot is taken.' },
      note: { type: 'string', description: 'A short human note: why this snapshot matters and what was about to change. Write one unless the user gave no context.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Lowercase keywords for filtering, 1 or 2 per snapshot, e.g. ["plugin","skin"].' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const reason = typeof args?.reason === 'string' && args.reason !== '' ? args.reason : 'manual';
      const note = typeof args?.note === 'string' ? args.note : undefined;
      const tags = Array.isArray(args?.tags) ? args.tags : undefined;
      const snap = await createSnapshot(cfg, 'manual', reason, { note, tags });
      return t('snap.created', { id: snap.id, n: snap.files.length, reason, dir: cfg.manualDir }) + (tags?.length ? '\n[' + tags.join(', ') + ']' : '');
    },
  })), 'dsh-undo-savepoint.tool.snapshot');

  // V0.4.0 P4：给快照设置/清空备注与标签。
  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_note',
    description: 'Set or clear a snapshot\'s note/tags. Useful to annotate a snapshot after creation. Pass note (or note: \'\' to clear) and/or tags.',
    parameters: {
      id: { type: 'string', description: 'Snapshot id.' },
      note: { type: 'string', description: 'New note; empty string clears the note.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'New tags list; empty array clears the tags.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const id = typeof args?.id === 'string' && args.id ? args.id : null;
      if (!id) return 'Please provide a snapshot id (undo_note id=<id>).';
      const patch = {};
      if ('note' in (args ?? {})) patch.note = args.note ?? null;
      if ('tags' in (args ?? {})) patch.tags = Array.isArray(args.tags) ? args.tags : [];
      const r = await setSnapshotMeta(cfg, id, patch);
      if (!r.ok) return `Failed to update snapshot ${id}: ${r.error ?? 'unknown'}`;
      return `Snapshot ${id} updated: note=${JSON.stringify(r.note ?? '')}, tags=${(r.tags ?? []).join(', ') || '(none)'}`;
    },
  })), 'dsh-undo-savepoint.tool.note');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_list',
    description: 'List all undo snapshots (newest first): id, time, kind (auto/manual/baseline/pre-restore), store (manual/auto), reason, file count, markers (stepped/consumed). Use before undo_restore to pick a target.',
    parameters: {},
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async () => {
      const list = await listSnapshots(cfg);
      const lastGood = await lastGoodSnapshot(cfg, list);
      const latestRedacted = (list[0]?.redacted ?? []).length;
      if (list.length === 0) return t('list.empty');
      const rows = list.map((s) => {
        const mark = [s.stepped ? 'stepped' : '', s.consumed ? 'consumed' : ''].filter(Boolean).join(',');
        const loc = s._store ?? dirLabel(cfg, s._dir);
        const pluginCount = (s.plugins ?? []).reduce((n, p) => n + (p.files ?? []).length, 0)
          + (s.profileFiles ?? []).filter((f) => f.hash).length;
        const miss = snapshotMissingInfo(s);
        const sizeTxt = typeof s.totalBytes === 'number' ? `, ${fmtBytes(s.totalBytes)}` : '';
        return `${s.id}  ${fmtLocalTime(s.time)}  ${s.kind}${s.verifiedAt ? ' [verified]' : ''}${mark ? ` [${mark}]` : ''}${miss.count > 0 ? ` [missing ${miss.count}]` : ''}${miss.truncated ? ' [truncated]' : ''}  [${loc}]  ${(s.reason ?? '').slice(0, 50)}  (${s.files.length} file(s)${pluginCount > 0 ? `, ${pluginCount} plugin file(s)` : ''}${sizeTxt})`;
      });
      const alert = cfg.bootAlert?.crashed
        ? `⚠️ Previous DSH run did not finish starting (crashed or was killed).${lastGood ? ` Last known-good snapshot: ${lastGood.id} (${fmtLocalTime(lastGood.time)}${lastGood.reason ? `, ${lastGood.reason}` : ''}).` : ''} You may want to undo back to it: undo_restore mode "id" snapshot_id ${lastGood?.id ?? '<id from list>'}.${crashAdvice(cfg.bootAlert?.crashReason)} If DSH cannot boot at all, use undo_safe_mode action "on" to boot with only this plugin.\n`
        : '';
      // W47 来源可观测：桌面用户跑一次 undo_list 就能看出 profile 是怎么定出来的，
      // problem report 不必再靠猜。沿用历史位置时一并说明，免得误以为快照丢了。
      const srcTail = cfg.profileSource ? `\n${t('profile.source', { src: cfg.profileSource })}` : '';
      const inhTail = cfg.storeInheritedFrom ? `\n${t('profile.inherited', { from: cfg.storeInheritedFrom })}` : '';
      return `${alert}Snapshots (newest first):\n${rows.join('\n')}\n\nProfile: ${cfg.profileName}${srcTail}${inhTail}\nSensitive mode: ${cfg.sensitiveMode ?? 'redact'}${latestRedacted > 0 ? ` (latest snapshot redacted ${latestRedacted} file(s))` : ''}\nManual store: ${cfg.manualDir}\nAuto store: ${cfg.autoDir}`;
    },
  })), 'dsh-undo-savepoint.tool.list');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_diff',
    description: 'Preview the difference between the current config and a snapshot, before restoring it.',
    parameters: {
      snapshot_id: { type: 'string', required: true, description: 'Snapshot id from undo_list, or "latest" for the newest one.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const id = typeof args?.snapshot_id === 'string' ? args.snapshot_id : '';
      const list = await listSnapshots(cfg);
      const snap = id === 'latest' ? list[0] ?? null : findSnapshot(list, id);
      if (!snap) return t('diff.notFound', { id: id ?? '(empty)' });
      return t('diff.title', { id: snap.id }) + '\n' + await diffSnapshot(cfg, snap);
    },
  })), 'dsh-undo-savepoint.tool.diff');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_restore',
    description: 'Roll back DSH config to a snapshot. mode "undo" reverts the latest change (undo last action; repeats walk further back); mode "redo" re-applies the state saved before the last undo (only when nothing changed since); mode "id" restores an explicit snapshot from undo_list (restore to a fixed version). The current state is always preserved as a pre-restore snapshot first, and the dsh-undo-savepoint mount itself is re-ensured.',
    parameters: {
      mode: { type: 'string', required: true, description: '"undo" | "redo" | "id"' },
      snapshot_id: { type: 'string', description: 'Required when mode is "id".' },
      sync_deps: { type: 'boolean', description: 'After restoring package.json/pnpm-lock.yaml, run pnpm install --frozen-lockfile so node_modules matches the snapshot. Default false: only reports that dependencies may be out of sync.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const mode = typeof args?.mode === 'string' ? args.mode : 'undo';
      const id = typeof args?.snapshot_id === 'string' ? args.snapshot_id : undefined;
      if (!['undo', 'redo', 'id'].includes(mode)) return t('restore.unknownMode', { mode });
      // W136 方案 C：只把工具运行上下文里的 agent.id 当作调用方会话，模型参数不能指定它。
      return renderRestoreResult(await restore(cfg, mode, id, { syncDeps: args?.sync_deps === true, callerSessionId: exec?.agent?.id }));
    },
  })), 'dsh-undo-savepoint.tool.restore');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_prune',
    description: 'Delete expired snapshots right now: auto/baseline beyond keepAuto and pre-restore beyond keepPre (respects the autoCleanup setting; manual snapshots are never touched). Use when the user asks to clean up snapshots.',
    parameters: {},
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async () => {
      const list = await listSnapshots(cfg);
      const r = await pruneAuto(cfg, list);
      if (cfg.autoCleanup === false) return t('prune.disabled');
      return t('prune.done', { a: r.removedAuto, p: r.removedPre, blobs: r.removedBlobs > 0 ? t('prune.blobs', { b: r.removedBlobs }) : '', keepAuto: cfg.keepAuto, keepPre: cfg.keepPre });
    },
  })), 'dsh-undo-savepoint.tool.prune');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_doctor',
    description: 'Run a one-click diagnostic of the snapshot store AND the boot preflight (store dirs writable, blob integrity, settings file, snapshot counts, plus the things that stop DSH from booting before any plugin mounts: profile manifest BOM/JSON/shape, dsh.profile.bundles, link: junctions, duplicate loader entry ids, last unfinished boot). With fix=true it repairs what it can (pre-fix manual snapshot first, re-checked afterwards). Use when the user asks to diagnose, check health, or "is my undo snapshots okay", or when DSH failed to start.',
    // 参数必须是「属性映射」形式（value schema 平铺），与 undo_scan 等一致；
    // dsh-tools 0.0.1-rc.1 的 defineTool 拒绝 { type:'object', properties } 包装（M1 修复）。
    parameters: {
      include_fix_hints: {
        type: 'boolean',
        description: 'Include actionable fix hints for any warn/error checks (default true).',
      },
      fix: {
        type: 'boolean',
        description: 'Repair the fixable problems found by the preflight check (default false). Takes a pre-fix manual snapshot and re-checks the result.',
      },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => false,
    execute: async (p, exec) => {
      // W117 建闸；W126 按「本次调用是否写盘」判：只读放行，fix=true 才拦。
      if (p?.fix === true && hasOpenTurn(exec?.agent?.id)) return t('err.busy');
      const hints = p?.include_fix_hints !== false;
      const render = (r, crashes) => {
        const lines = [t('doctor.head', { level: r.summary.level, ok: r.summary.ok, warn: r.summary.warn, err: r.summary.err })];
        for (const c of r.checks) {
          const mark = c.level === 'err' ? '❌' : c.level === 'warn' ? '⚠️' : c.level === 'info' ? 'ℹ️' : '✅';
          lines.push(`${mark} ${c.name}${c.fixable ? ' [fixable]' : ''}: ${c.detail}`);
          if (hints && c.fix) lines.push(`   → ${c.fix}`);
        }
        if (r.fixable > 0) lines.push(t('doctor.canFix', { n: r.fixable }));
        lines.push(t('doctor.tail', { total: r.counts.total }));
        // W111：最近一条崩溃记录。没有记录时整段不出现。
        if (Array.isArray(crashes) && crashes.length > 0) {
          const c = crashes[crashes.length - 1];
          lines.push(t('doctor.crashHead', { at: fmtLocalTime(c.ts) }));
          lines.push(t('doctor.crashLine', { reason: c.crashReason ?? 'unknown', streak: c.streak ?? 0, snap: c.lastSnapshotId ?? '-' }));
          // W111：摘要取脱敏后日志尾的最后一行；取不到日志时如实写无日志可取。
          lines.push(t('crash.summary', { sum: c.logTail ? String(c.logTail).split(/\r?\n/).filter(Boolean).slice(-1)[0].slice(0, 160) : t('crash.noLog') }));
        }
        // W47 来源可观测：profile 是怎么定出来的，一次诊断就能看明白。
        lines.push(t('profile.doctorLine', {
          name: cfg.profileName,
          src: cfg.profileSource ?? 'default',
          extra: cfg.storeInheritedFrom ? t('profile.inherited', { from: cfg.storeInheritedFrom }) : '',
        }));
        return lines;
      };
      if (p?.fix) {
        const r = await runDoctorFix(cfg, { desktopShortcut: true });
        const lines = [t('doctor.fixHead')];
        if (r.snapshotId) lines.push(t('doctor.fixSnapshot', { id: r.snapshotId }));
        if (r.applied.length === 0) lines.push(t('doctor.fixNothing'));
        for (const a of r.applied) {
          lines.push(`${a.ok ? '✅' : '❌'} ${a.code}  ${a.target}`);
          lines.push(`   ${a.action}${a.error ? ` (${a.error})` : ''}`);
        }
        lines.push(t('doctor.fixSummary', { fixed: r.fixed, failed: r.failed }));
        if (r.patchEntriesMoved > 0) lines.push(t('doctor.fixPatchMoved', { n: r.patchEntriesMoved }));
        lines.push('', t('doctor.recheck'), ...render(r.report, await readCrashLog(cfg, 1)));
        return lines.join('\n');
      }
      return render(await runDoctor(cfg, { desktopShortcut: true }), await readCrashLog(cfg, 1)).join('\n');
    },
  })), 'dsh-undo-savepoint.tool.doctor');

  // ── 消息级撤销（V0.4.0，P6）──────────
  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_message_list',
    description: 'List recorded message-level file-change batches (most recent first). Each batch = a group of file writes by one AI message or a 60s window. Use before undo_message to pick a batch id.',
    parameters: {},
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async () => {
      const l = await listMessageOps(cfg);
      if (!l.length) return t('msg.none');
      return t('msg.list', { n: l.length }) + '\n' + l.map((b) => `- ${b.id}  ${b.startedAt ?? '?'}  ${b.files} files  ${b.messageId ? `msg=${b.messageId}` : ''}  [${(b.tools ?? []).join(', ')}]${b.legacy ? '  [legacy]' : ''}`).join('\n');
    },
  })), 'dsh-undo-savepoint.tool.msgl');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_message',
    description: 'Roll back the file changes made by a message batch (reverse order): restore files to their before-content, or delete newly-created files. Use after undo_message_list to pick a batch id. Does NOT touch the DSH session store (no public delete API); it only restores the workspace files.',
    parameters: {
      message_id: {
        type: 'string',
        description: 'Batch id from undo_message_list, or "latest" (default) for the most recent batch.',
      },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (p) => {
      const r = await undoMessage(cfg, p?.message_id ?? 'latest');
      if (!r.ok) return t('msg.failed', { err: r.error });
      return t('msg.undone', { id: r.batchId, msg: r.messageId ?? '-', c: r.changed.length, d: r.deleted.length, m: r.missing.length, n: r.skipped.length }) + (r.notes ? `\n${r.notes}` : '');
    },
  })), 'dsh-undo-savepoint.tool.msg');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_compact',
    description: 'Garbage-collect orphan blob files (blobs not referenced by any snapshot or message batch) and leftover .tmp files. Frees disk space without touching any live snapshot data.',
    parameters: {
      dry_run: { type: 'boolean', description: 'Only report what would be removed without deleting anything (default false).' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (p) => {
      // W121：dry_run 真走干跑分支，只统计不删盘。
      const dry = p?.dry_run === true;
      const r = await undoCompact(cfg, { dryRun: dry });
      if (!r.ok) return t('compact.failed', { err: r.error });
      if (dry) return r.removed === 0 ? t('compact.none') : t('compact.would', { n: r.removed, freed: fmtBytes(r.freed) });
      return r.removed === 0 ? t('compact.none') : t('compact.done', { n: r.removed, freed: fmtBytes(r.freed) });
    },
  })), 'dsh-undo-savepoint.tool.compact');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_export',
    description: 'Export ALL snapshots (manual + auto) into a portable ZIP archive (default: <snapshot root>/../undo-exports). Use for backup or moving to another machine. Returns the archive path.',
    parameters: {},
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async () => {
      const r = await exportSnapshots(cfg);
      if (!r.ok) return t('export.failed', { err: r.error });
      const warn = r.sensitiveWarning ? t('export.warn') : '';
      return t('export.done', { n: r.count, path: r.path }) + warn;
    },
  })), 'dsh-undo-savepoint.tool.export');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_import',
    description: 'Import snapshots from a dsh-undo-savepoint export ZIP. Snapshots are restored into the matching store by kind; same-id snapshots are skipped. The user can give you the zip path, or you can ask them to click Import in the snapshot panel.',
    parameters: {
      path: { type: 'string', required: true, description: 'Absolute path of the export zip file.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const path = typeof args?.path === 'string' ? args.path : '';
      const r = await importSnapshots(cfg, path);
      if (!r.ok) return t('import.failed', { err: r.error });
      return t('import.done', { n: r.imported, source: r.source, skipped: r.skipped > 0 ? t('import.skipped', { s: r.skipped }) : '' });
    },
  })), 'dsh-undo-savepoint.tool.import');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_recent',
    description: 'List the most recent rollback operations (undo/redo/restore): time, mode, target snapshot, and WHICH config files were rolled back. Use this when the user is confused about the current config state (e.g. a plugin or setting suddenly missing or different, or a long futile debugging loop) to check whether a recent rollback explains it. Rollbacks may have happened in another session or via the offline tools.',
    parameters: {
      limit: { type: 'number', description: 'How many entries to show (default 5, max 20).' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const limit = Math.min(20, Math.max(1, parseInt(String(args?.limit ?? 5), 10) || 5));
      const file = join(dirname(cfg.settingsFile), 'rollback-log.jsonl');
      let lines = [];
      try { lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean); } catch { /* none yet */ }
      if (lines.length === 0) return t('recent.empty');
      const rows = lines.slice(-limit).reverse().map((l) => {
        try {
          const e = JSON.parse(l);
          return `${e.ts ?? ''}  ${e.mode ?? '?'}  -> ${e.targetId ?? ''}${Array.isArray(e.files) && e.files.length > 0 ? `  files: ${e.files.join(', ')}` : ''}`;
        } catch { return '(unreadable entry)'; }
      });
      return `Recent rollback operations (newest first):\n${rows.join('\n')}`;
    },
  })), 'dsh-undo-savepoint.tool.recent');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_safe_mode',
    description: 'Toggle SAFE MODE (v0.3.8): disable ALL user plugins except dsh-undo-savepoint so DSH can always boot even when a plugin broke startup. Entering also neutralizes profile bundles that would fail the boot loader hard check (unresolvable / no dsh.bundle.patch / missing patch file) — the original profile package.json is backed up and fully restored on exit. action "on" enters (auto-snapshots first, backs up cordis.patch.yml), "off" restores the previous plugin set, "status" reports. A DSH restart is required for on/off to take effect.',
    parameters: {
      action: { type: 'string', required: true, description: '"on" | "off" | "status"' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const action = typeof args?.action === 'string' ? args.action : 'status';
      if (action === 'on' || action === 'off') {
        const r = await safeModeSet(cfg, action === 'on', { callerSessionId: exec?.agent?.id });
        if (!r.ok) return t('safemode.failed', { err: typeof r.error === 'string' ? r.error : (r.error?.message ?? 'unknown error') });
        return r.message;
      }
      const st = await safeModeStatus(cfg);
      return st.active ? t('safe.statusOn', { entered: st.enteredAt ?? '?', backup: st.backup ?? '?' }) : t('safe.statusOff');
    },
  })), 'dsh-undo-savepoint.tool.safemode');

  safeEffect(() => registerToolOnce(defineTool({
    name: 'undo_scan',
    description: 'Scan DSH session files (<home>/sessions/**/session.jsonl.zstd) for health: "ok" (compliant multi-frame layout), "fixable" (single-frame layout violation — the 8/18 crash root cause — or synthetic-closer seq overlap), or "corrupt" (undecodable / invalid header / bad JSON lines). With quarantine=true, fixable files are repaired in place: original is copied to <undo root>/corrupt-quarantine/ and kept as <file>.bak, then recoded to header frame + event frames with triple verification (round-trip text, per-line JSON, re-analysis); corrupt files are only isolated (copied, never touched). Read-only by default.',
    parameters: {
      quarantine: { type: 'boolean', description: 'Repair fixable files (backup + recode + verify + replace); corrupt files are isolated only. Default false = read-only scan.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      // W117 建闸；W126 按「本次调用是否写盘」判：只读放行，quarantine=true 才拦。
      if (args?.quarantine === true && hasOpenTurn(exec?.agent?.id)) return t('err.busy');
      try { assertZstd(); } catch (e) { return zstdUnavailableNotice(e); }
      const quarantine = args?.quarantine === true;
      const allFiles = await walkSessionFiles(cfg);
      // W117：隔离模式跳过最近 60 秒内被写过的会话文件，避免改到正在写的日志。
      const recentCutoff = Date.now() - 60 * 1000;
      const files = [];
      let skippedRecent = 0;
      for (const p of allFiles) {
        if (quarantine) {
          try { const st = await fs.stat(p); if (st.mtimeMs >= recentCutoff) { skippedRecent++; continue; } } catch { /* 读不到就照旧交给后面处理 */ }
        }
        files.push(p);
      }
      const lines = [];
      let ok = 0, fixed = 0, needsFix = 0, isolated = 0, corrupt = 0;
      for (const p of files) {
        let raw;
        try { raw = await fs.readFile(p); } catch (error) {
          lines.push(`  unreadable ${p} (${String(error?.message ?? error)})`);
          corrupt++;
          continue;
        }
        const a = analyzeSessionBytes(raw);
        if (a.status === 'ok') {
          lines.push(`  ok       ${p} (${a.events} events, ${a.frames} frames)`);
          ok++;
          continue;
        }
        if (a.status === 'fixable') {
          if (quarantine) {
            try {
              const fixedBytes = recodeSessionBytes(raw, a);
              const qdir = join(cfg.autoDir, '..', 'corrupt-quarantine');
              await fs.mkdir(qdir, { recursive: true });
              const stamp = new Date().toISOString().replace(/[:.]/g, '-');
              await fs.writeFile(join(qdir, `${basename(dirname(p))}-${stamp}.jsonl.zstd`), raw);
              await fs.writeFile(p + '.bak', raw);
              await fs.writeFile(p, fixedBytes);
              const label = a.reason === 'synthetic-closer overlap'
                ? `synthetic-closer overlap, removed ${a.repairEnd - a.repairStart} bytes -> contiguous tail`
                : 'single-frame violation, header frame + event frame';
              lines.push(`  fixed    ${p} (${label}; original -> .bak)`);
              fixed++;
            } catch (error) {
              lines.push(`  failed   ${p} (${String(error?.message ?? error)})`);
              corrupt++;
            }
          } else {
            const label = a.reason === 'synthetic-closer overlap'
              ? `synthetic-closer overlap, ${a.events} events; rerun with quarantine=true to repair`
              : `single-frame violation, ${a.events} events; rerun with quarantine=true to repair`;
            lines.push(`  fixable  ${p} (${label})`);
            needsFix++;
          }
          continue;
        }
        // corrupt：quarantine 时只隔离（复制），绝不动原件
        let didIsolate = false;
        if (quarantine) {
          try {
            const qdir = join(cfg.autoDir, '..', 'corrupt-quarantine');
            await fs.mkdir(qdir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            await fs.writeFile(join(qdir, `${basename(dirname(p))}-${stamp}-corrupt.jsonl.zstd`), raw);
            didIsolate = true;
            isolated++;
          } catch { /* 隔离失败不阻断扫描 */ }
        }
        lines.push(`  corrupt  ${p} (${a.reason})${didIsolate ? ' -> isolated' : ''}`);
        corrupt++;
      }
      const head = `undo_scan: scanned ${allFiles.length} session file(s)${quarantine ? ' (quarantine mode)' : ''}${skippedRecent > 0 ? `, ${skippedRecent} recently-written skipped` : ''}`;
      return [head, ...lines, `summary: ${ok} ok, ${fixed} fixed, ${needsFix} fixable, ${isolated} isolated, ${corrupt} corrupt`].join('\n');
    },
  })), 'dsh-undo-savepoint.tool.scan');

  safeEffect(() => ctx.systemPrompt.section({
    name: 'tool:dsh-undo-savepoint',
    order: 117,
    text: PROMPT_TEXT,
  }), 'dsh-undo-savepoint.prompt');

  // ── auto-archive watcher (debounced, rebuildable) ──────────────────────
  // v0.2：除 profile/home 配置目录外，还监听用户插件代码树（每个子目录单独
  // fs.watch——Windows 不支持 recursive）。事件只记录 {dir, file}，flush 时
  // 再区分配置变更与插件代码变更，各自做 echo 检测（恢复动作不误伤）。
  let watcherDispose = null;
  const startWatcher = () => {
    if (watcherDispose) { try { watcherDispose(); } catch { /* noop */ } watcherDispose = null; }
    if (!cfg.autoEnabled) return;
    let timer = null;
    // W141（#62）：pending 改 Map，按 dir+NUL+file 去重。旧实现每次 new 一个对象进 Set，
    // 重复事件永远判不重；事件流不断时又被纯防抖一直重排，队列只增不减，最终让 Set.add
    // 在 fs.watch 回调里抛 RangeError 带走宿主。去重后条目数被被监听的路径数封顶。
    const pending = new Map(); // key → { dir, file }
    let firstPendingAt = 0; // 第一条未消费事件的入队时刻；最大等待按它算，每轮消费后归零
    let flushing = false; // 同一时刻只允许一轮 createSnapshot 在跑
    let disposed = false; // 本代 watcher 已被替换或卸载：旧闭包不得再排定时器或挂 watcher
    const pluginByDir = new Map(); // 插件目录 → 插件信息（flush 时判断事件归属）
    const schedule = () => {
      if (disposed || cfg.suppressAuto > 0) return; // 已卸载的代际不排；a restore is writing files right now
      if (timer) clearTimeout(timer);
      const wait = nextWatchDelay({
        pendingSize: pending.size, firstPendingAt, now: Date.now(),
        debounceMs: cfg.watchDebounceMs, highWater: WATCH_HIGH_WATER, // maxWait 由 helper 按 debounce 现算（至少 10 秒）
      });
      timer = setTimeout(async () => {
        timer = null;
        if (disposed) return; // 旧代际已经排在事件队列里的定时器也不得再消费或拍照
        // W115：窗口内到期的定时器先不消费事件——恢复还在写盘，半还原状态不能拍快照。
        // 事件留在 pending 里，等 restore 的 finally 通过 onRestoreWindowClosed 补拍一次。
        if (cfg.suppressAuto > 0) return;
        // W141（#62）：上一轮 flush 还在 await 磁盘时本轮让路，事件留在 pending；
        // 由上一轮 finally 统一重排。输入与等待都不丢，但不会叠出第二份并发快照。
        if (flushing) return;
        if (pending.size === 0) return;
        flushing = true;
        try {
          const items = [...pending.values()];
          pending.clear();
          firstPendingAt = 0;
          const profileRoot = rootDir(cfg, 'profile');
          const configDirs = new Set([profileRoot, rootDir(cfg, 'home')]);
          // W137：configEvents 保留事件所在目录；spec 必须按完整路径匹配。此前只有文件名，
          // home 级 cordis.patch.yml 会被拿去和 profile 级比较，恢复后的真实 home 变更会被丢掉。
          const configEvents = [];
          const pluginEvents = [];
          const profileCodeEvents = []; // #33：profile 根下被 cordis.patch.yml 引用的代码文件
          const normEventPath = (v) => { const s = resolve(String(v)); return process.platform === 'win32' ? s.toLowerCase() : s; };
          const specForConfigEvent = (dir, file) => {
            const p = normEventPath(join(dir, file));
            return FILE_SPECS.find((s) => normEventPath(filePath(cfg, s)) === p) ?? null;
          };
          for (const { dir, file } of items) {
            if (configDirs.has(dir)) {
              if (WATCHED_BASENAMES.has(basename(file))) configEvents.push({ dir, file, spec: specForConfigEvent(dir, file) });
              else if (isCodeFile(file) && normEventPath(dir) === normEventPath(profileRoot)) profileCodeEvents.push(file);
            } else if (isCodeFile(file)) {
              pluginEvents.push({ dir, file });
            }
          }
          // #33：profile 根下的事件按 cordis.patch.yml 引用集合过滤——只关心被引用
          // 的代码文件（快照采集收的就是这批，collectProfileCodeRefs 与之同源），
          // 其余（临时文件、无关脚本）不触发。已知边界：fs.watch 对 profile 根是
          // 非递归监听，引用子目录路径时不触发，后续有真实用例再补。
          // echo 检测：恢复动作写回的 profile 代码文件内容仍与 restoredHashes 的
          // `profile:` 记录一致 → echo，不触发快照（否则挡住 redo）。
          const isProfileCodeEcho = async (file) => {
            if (!cfg.restoredHashes || cfg.restoredHashes.size === 0) return false;
            try {
              const h = sha1Hex(await fs.readFile(join(rootDir(cfg, 'profile'), file)));
              return cfg.restoredHashes.get(`profile:${file}`) === h;
            } catch { return false; /* 读不到（已删除）→ 真实变更 */ }
          };
          let profileReasons = [];
          if (profileCodeEvents.length > 0) {
            try {
              const refSet = new Set((await collectProfileCodeRefs(cfg)).map((r) => r.path));
              const candidates = profileCodeEvents.filter((f) => refSet.has(f));
              for (const f of candidates) {
                if (!(await isProfileCodeEcho(f))) profileReasons.push(`profile:${f}`);
              }
            } catch { profileReasons = []; /* 引用集合读不出来时按无事件处理 */ }
          }
          // 配置文件 echo 检测：恢复动作自己写的内容不存档（否则挡住 redo）。
          // W137：逐事件判 echo，命中自身 spec 的恢复哈希才过滤；不同目录的同名文件互不影响。
          const configsToSnapshot = [];
          for (const ev of configEvents) {
            let echo = false;
            if (ev.spec && cfg.restoredHashes && cfg.restoredHashes.size > 0) {
              try {
                const h = sha1Hex(await fs.readFile(filePath(cfg, ev.spec)));
                echo = h === cfg.restoredHashes.get(destName(ev.spec));
              } catch { echo = false; }
            }
            if (!echo) configsToSnapshot.push(ev);
          }
          const configNames = [...new Set(configsToSnapshot.map((ev) => basename(ev.file)))];
          // 插件代码 echo 检测：事件文件在插件树里仍全部等于恢复写入的内容 → echo
          // W143（#62）：同一次恢复会给多文件插件写回很多文件，watcher 对每个事件都会进来。
          // 旧写法每事件都调 isPluginEcho，每次都 collectPluginTree 整树重哈希，开销按 事件数×树大小
          // 放大。按 plugin.dir（不是可能重名的 plugin.name）在本轮缓存一次收集结果，不跨轮复用。
          const pluginReasons = [];
          const echoTreeCache = new Map(); // plugin.dir → 本轮 collectPluginTree 的结果
          for (const ev of pluginEvents) {
            const plugin = pluginByDir.get(ev.dir);
            if (!plugin) continue;
            // restoredHashes 为空说明不在恢复窗口，一定是真实变更，连树都不用收集（既有语义）。
            if (cfg.restoredHashes && cfg.restoredHashes.size > 0
              && await isPluginEcho(cfg, plugin, ev.file, echoTreeCache)) continue;
            pluginReasons.push(`plugin:${plugin.name}/${ev.file}`);
          }
          if (configNames.length === 0 && pluginReasons.length === 0 && profileReasons.length === 0) return;
          cfg.restoredHashes = new Map(); // a real change supersedes echo records
          try {
            // 优先级沿用既有约定：插件代码 > profile 代码 > 配置文件分类
            const reason = pluginReasons.length > 0 ? 'plugin-code-change'
              : profileReasons.length > 0 ? 'profile-code-change'
                : classifyChange(configNames);
            const snap = await createSnapshot(cfg, 'auto', reason);
            const list = await listSnapshots(cfg);
            const pruned = await pruneAuto(cfg, list);
            const prunedN = pruned.removedAuto + pruned.removedPre;
            if (snap.files.length > 0 || (snap.plugins ?? []).length > 0 || (snap.profileFiles ?? []).length > 0) ctx.logger.info(`[dsh-undo-savepoint] auto snapshot ${snap.id} (${snap.files.length} config file(s), ${(snap.plugins ?? []).length} plugin tree(s), ${(snap.profileFiles ?? []).length} profile code file(s), ${reason}${prunedN > 0 ? `, pruned ${prunedN}` : ''})`);
          } catch (error) {
            ctx.logger.warn(`[dsh-undo-savepoint] auto snapshot failed: ${String(error?.message ?? error)}`);
          }
        } catch (error) {
          // W141（#62）：分类/回声阶段若有意外异常也只告警，不能让定时器回调变成未处理的 rejection。
          try { ctx.logger.warn('[dsh-undo-savepoint] watcher flush failed: ' + String(error?.message ?? error)); } catch { /* noop */ }
        } finally {
          flushing = false;
          // flush 期间新到的事件可能让上一轮定时器“到点让路”；这里统一重排，不能丢唤醒。
          if (!disposed && cfg.suppressAuto === 0 && pending.size > 0) schedule();
        }
      }, wait);
    };
    // W115：恢复窗口关闭后补拍一次（窗口期间的 watcher 事件留在 pending 里，不丢也不多拍）。
    const onRestoreWindowClosed = () => { if (!disposed && pending.size > 0) schedule(); };
    cfg.onRestoreWindowClosed = onRestoreWindowClosed;
    const onEvent = (dir, _event, filename) => {
      try {
        if (disposed || typeof filename !== 'string') return;
        const key = watchPendingKey(dir, filename);
        if (!pending.has(key)) {
          if (pending.size === 0) firstPendingAt = Date.now();
          pending.set(key, { dir, file: filename });
        }
        schedule();
      } catch (error) {
        // W141（#62）：fs.watch 回调里的任何同步异常都不能逃出去把整个宿主带崩，只告警。
        try { ctx.logger.warn('[dsh-undo-savepoint] watcher event skipped: ' + String(error?.message ?? error)); } catch { /* noop */ }
      }
    };
    const watchers = [];
    const watchDir = (dir) => {
      if (disposed || !existsSync(dir)) return;
      try {
        const w = fsWatch(dir, (e, f) => onEvent(dir, e, f));
        // Windows 上被监听目录被删除/重命名时，FSWatcher 会异步抛 EPERM；
        // 不挂 error 处理器会变成未捕获 'error' 事件，直接把进程炸掉
        // （smoke-test 删临时目录、真实使用中卸载插件/改目录名都会触发）。
        w.on('error', (error) => {
          const idx = watchers.indexOf(w);
          if (idx >= 0) watchers.splice(idx, 1);
          try { w.close(); } catch { /* noop */ }
          ctx.logger.warn(`[dsh-undo-savepoint] watcher stopped on ${dir}: ${String(error?.message ?? error)}`);
        });
        watchers.push(w);
      } catch (error) {
        ctx.logger.warn(`[dsh-undo-savepoint] cannot watch ${dir}: ${String(error?.message ?? error)}`);
      }
    };
    watcherDispose = safeEffect(() => {
      for (const dir of [rootDir(cfg, 'profile'), rootDir(cfg, 'home')]) watchDir(dir);
      // 插件代码树：异步发现（junction 解析），注册配置目录后补上
      void (async () => {
        for (const p of await discoverPlugins(cfg)) {
          if (disposed) return; // 异步发现还没走完这一代已被替换，绝不能再挂旧 watcher
          const tree = await collectPluginTree(cfg, p.dir);
          if (disposed) return;
          // 子目录事件也要能反查到所属插件（fs.watch 每个子目录单独监听）
          pluginByDir.set(p.dir, p);
          watchDir(p.dir);
          for (const rel of tree.dirs) {
            pluginByDir.set(join(p.dir, rel), p);
            watchDir(join(p.dir, rel));
          }
        }
      })();
      return () => {
        disposed = true; // 先立闸：之后旧闭包所有调度入口都直接返回
        for (const w of watchers) { try { w.close(); } catch { /* noop */ } }
        if (timer) { clearTimeout(timer); timer = null; }
        // 恢复窗口结束的补拍入口只在仍是本代时清掉，不能误删新代刚装上的回调。
        if (cfg.onRestoreWindowClosed === onRestoreWindowClosed) cfg.onRestoreWindowClosed = null;
      };
    }, 'dsh-undo-savepoint.watch');
  };
  startWatcher();

  // ── 定时快照（V0.4.0 P4）：可选，按设置间隔自动创建 auto 快照，销毁时清理。
  let scheduledTimer = null;
  const startScheduledTimer = () => {
    if (scheduledTimer) { clearInterval(scheduledTimer); scheduledTimer = null; }
    const ms = cfg.scheduledSnapshotEnabled ? Math.max(Number(cfg.scheduledSnapshotMs) || 0, 60_000) : 0;
    if (!ms) return;
    scheduledTimer = setInterval(() => {
      void (async () => {
        try {
          await createSnapshot(cfg, 'auto', 'scheduled');
          await pruneAuto(cfg, await listSnapshots(cfg));
        } catch (e) {
          try { ctx.logger.warn(`[dsh-undo-savepoint] scheduled snapshot failed: ${String(e?.message ?? e)}`); } catch { /* noop */ }
        }
      })();
    }, ms);
    if (scheduledTimer.unref) scheduledTimer.unref();
  };
  safeEffect(() => {
    startScheduledTimer();
    return () => { if (scheduledTimer) { clearInterval(scheduledTimer); scheduledTimer = null; } };
  }, 'dsh-undo-savepoint.schedule');

  // ── 消息级撤销追踪（V0.4.0，P6）：tools/pre-execute 记录工作区文件变更 ────
  // 只关心白名单里的文件写入工具；越界/大文件/配置目录一律放行不追踪；
  // 归属按"消息 id（若可解析）否则 60s 时间窗口"分组。追踪是旁路：任何失败只告警，
  // 但瀑布事件的返回值必须原样传下去，且 next() 只调用一次 —— 实现见
  // lib/core.mjs 的 makePreExecuteListener（0.5.0 修复「只 await 不返回」导致的
  // write/edit 反斜杠路径必崩）。
  if (typeof ctx.on === 'function') {
    safeEffect(() => {
      return ctx.on('tools/pre-execute', makePreExecuteListener({ cfg, logger: ctx.logger }));
    }, 'dsh-undo-savepoint.msgops');
  }

  // ── REST API for the WebUI ─────────────────────────────────────────────
  const webServer = ctx.webServer ?? ctx.get('webServer');
  if (webServer) {
    const send = (res, status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(text);
    };
    const readJson = (req) => new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 65536) { req.destroy(); return; } chunks.push(c); });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (raw === '') return resolve({});
        try { resolve(JSON.parse(raw)); } catch { resolve({}); }
      });
      req.on('error', () => resolve({}));
    });
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    // W118：双端契约——宿主与局外都接受两种键名（id/snapshot_id、syncDeps/sync_deps）。
    // 旧版两端各读各的键，跨端代理原样转发后宿主读不到 id，恢复空转。
    const pickId = (b) => (typeof b?.id === 'string' && b.id) || (typeof b?.snapshot_id === 'string' && b.snapshot_id) || '';
    const pickSync = (b) => b?.syncDeps === true || b?.sync_deps === true;
    // W62：连端口的宿主代理。只允许回环 http、固定 action 白名单、无重定向、8 秒超时；
    // token 只进目标 URL 的查询串，不写日志、不回显。
    const REMOTE_ACTIONS = new Set(['status', 'list', 'settings', 'diff', 'messages', 'undo', 'redo', 'restore', 'remove', 'snapshot', 'safe-mode', 'note', 'prune']);
    const proxyRemote = async (body) => {
      let target;
      try { target = new URL(String(body?.url ?? '').trim()); } catch { return { ok: false, error: { code: 'bad-url', message: 'invalid remote url' } }; }
      if (target.protocol !== 'http:' || target.username !== '' || target.password !== '') {
        return { ok: false, error: { code: 'bad-url', message: 'only plain http:// loopback urls are allowed' } };
      }
      const host = target.hostname.toLowerCase();
      if (!(host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]')) {
        return { ok: false, error: { code: 'bad-host', message: 'only loopback hosts are allowed' } };
      }
      const rawPath = String(body?.path ?? '');
      if (!/^\/api\/undo\/[a-z/-]+(\?.*)?$/.test(rawPath) || rawPath.includes('..')) {
        return { ok: false, error: { code: 'bad-path', message: 'unsupported remote path' } };
      }
      const action = rawPath.slice('/api/undo/'.length).split('?')[0];
      if (!REMOTE_ACTIONS.has(action)) return { ok: false, error: { code: 'bad-action', message: 'unsupported remote action: ' + action } };
      const u = new URL(rawPath, target.origin);
      if (typeof body?.token === 'string' && body.token !== '') u.searchParams.set('token', body.token);
      const up = String(body?.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
      try {
        const r = await fetch(u, {
          method: up,
          headers: up === 'POST' ? { 'content-type': 'application/json' } : undefined,
          body: up === 'POST' ? JSON.stringify(body?.body ?? {}) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        const text = await r.text();
        let data;
        try { data = JSON.parse(text); } catch { data = { ok: false, error: { code: 'bad-json', message: 'remote returned non-JSON' } }; }
        return { ok: true, status: r.status, data };
      } catch (error) {
        return { ok: false, error: { code: 'remote-failed', message: String(error?.message ?? error) } };
      }
    };
    safeEffect(() => webServer.register({
      kind: 'prefix',
      path: '/api/undo',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://dsh.local');
          const path = url.pathname;
          const method = (req.method ?? 'GET').toUpperCase();
          // M2 加固：跨站 CSRF 防护——浏览器跨源 POST 必带 Origin，与 Host 不符即拒；
          // 无 Origin（本机脚本/curl）放行。同源 UI 请求 Origin.host === Host，不受影响。
          const origin = req.headers?.origin;
          if (origin) {
            let ok = false;
            try {
              const o = new URL(origin);
              const host = String(req.headers?.host ?? '');
              ok = o.host === host && (o.protocol === 'http:' || o.protocol === 'https:');
            } catch { ok = false; }
            if (!ok) {
              return send(res, 403, { ok: false, error: { code: 'forbidden', message: 'cross-origin request rejected' } });
            }
          }
          if (method === 'GET' && path === '/api/undo/list') {
            // 第二轮：profile 只做归属标注与统计，不丢数据（includeShared 预留给旧前端）。
            const wantProfile = (url.searchParams.get('profile') ?? '').trim() || (cfg.profileName ?? '');
            const includeShared = url.searchParams.get('includeShared') === '1' || url.searchParams.get('includeShared') === 'true';
            const homeNow = cfg.homeDir ?? DSH_HOME;
            const store = describeStoreAt(homeNow, cfg.profileName, cfg.manualDir, cfg.autoDir, LEGACY_ROOT);
            const snapshots = (await listSnapshots(cfg)).map((s) => {
              const { _dir, _store, ...rest } = s;
              return {
                ...rest,
                location: _store ?? dirLabel(cfg, _dir),
                profileMatch: snapshotProfileMatch(rest, wantProfile, store.scope),
              };
            });
            const countByProfile = { web: 0, desktop: 0, unknown: 0 };
            for (const s of snapshots) {
              const bucket = store.scope === 'scoped'
                ? (cfg.profileName ?? 'unknown')
                : (s.profileMatch === null ? 'unknown' : (typeof s.profile === 'string' ? s.profile : 'unknown'));
              if (bucket === 'web' || bucket === 'desktop') countByProfile[bucket] += 1;
              else countByProfile.unknown += 1;
            }
            return send(res, 200, {
              ok: true, snapshots, profile: wantProfile, includeShared,
              store: { root: store.root, scope: store.scope, shared: store.shared }, countByProfile,
            });
          }
          if (method === 'GET' && path === '/api/undo/status') {
            const list = await listSnapshots(cfg);
            const cur = await currentState(cfg);
            const candidates = await undoCandidates(cfg, list);
            const canUndo = candidates.some((c) => !sameState(cur, c.st));
            const pre = list.find((s) => s.kind === 'pre-restore' && !s.consumed);
            const canRedo = pre !== undefined
              && !list.some((s) => s.time > pre.time && (s.kind !== 'pre-restore' || !s.consumed));
            const lastGood = await lastGoodSnapshot(cfg, list);
            const safeMode = await safeModeStatus(cfg);
            const homeNow = cfg.homeDir ?? DSH_HOME;
            const store = describeStoreAt(homeNow, cfg.profileName, cfg.manualDir, cfg.autoDir, LEGACY_ROOT);
            const profilesInfo = await profilesInfoFor(homeNow);
            const profileDetail = profilesInfo.find((p) => p.name === cfg.profileName) ?? null;
            return send(res, 200, { ok: true, canUndo, canRedo, total: list.length, bootAlert: cfg.bootAlert?.crashed === true, crashReason: cfg.bootAlert?.crashReason ?? null, autoSafeMode: cfg.bootAlert?.autoSafeMode === true, bootFailStreak: cfg.bootAlert?.streak ?? 0, lastGoodSnapshotId: lastGood?.id ?? null, lastGoodVerified: lastGood?.verified === true, crashLog: await readCrashLog(cfg, 20), safeModeActive: safeMode.active === true, safeModeEnteredAt: safeMode.enteredAt ?? null, profileName: cfg.profileName ?? null, profileSource: cfg.profileSource ?? null, storeRoot: store.root, storeScope: store.scope, sharedStore: store.shared, storeInheritedFrom: cfg.storeInheritedFrom ?? null, instanceName: cfg.instanceName ?? null, instanceSource: cfg.instanceSource ?? null, instancePort: cfg.instancePort ?? null, port: portFromHost(req.headers?.host), homeDir: homeNow, settingsFile: cfg.settingsFile, instancesFile: SETTINGS_FILE, mode: 'host', profileDetail, profilesInfo, profiles: profilesInfo.map((p) => p.name) });
          }
          // W62：实例列表与切换。列表来自 settings.instances；effective 是当前运行时。
          if (method === 'GET' && path === '/api/undo/instances') {
            const s = loadSettingsFile();
            const list = normalizeInstances(s.instances);
            const instances = await Promise.all(list.map((inst) => probeInstance(inst)));
            const homeNow = cfg.homeDir ?? DSH_HOME;
            return send(res, 200, {
              ok: true, instances,
              current: typeof s.current === 'string' ? s.current : null,
              currentProfile: typeof s.currentProfile === 'string' ? s.currentProfile : (cfg.profileName ?? null),
              settingsFile: SETTINGS_FILE, homeDir: homeNow, port: portFromHost(req.headers?.host),
              profiles: listProfilesFor(homeNow),
              effective: effectivePayload(portFromHost(req.headers?.host)),
            });
          }
          if (method === 'POST' && path === '/api/undo/scan') {
            // 扫描只产出建议，不自动写 settings；命令缺失/超时都返回空列表而不是抛栈。
            const known = normalizeInstances(loadSettingsFile().instances);
            let scanned;
            try { scanned = await scanLocalInstances(); } catch (error) { scanned = { ok: false, durationMs: 0, scannedAt: new Date().toISOString(), suggestions: [], error: String(error?.message ?? error) }; }
            return send(res, 200, { ok: true, ...scanned, known });
          }
          if (method === 'POST' && path === '/api/undo/instances') {
            const body = await readJson(req);
            const readInstFile = () => loadSettingsAt(SETTINGS_FILE) ?? {};
            const writeInstFile = async (raw) => {
              await fs.mkdir(dirname(SETTINGS_FILE), { recursive: true });
              await fs.writeFile(SETTINGS_FILE, JSON.stringify(raw, null, 2) + '\n', 'utf8');
            };
            if (body && typeof body.upsert === 'object' && body.upsert !== null) {
              // 增改：name 必须合法；port 可缺省（= 只按 home 读，不探测），给了就必须合法。
              const up = body.upsert;
              const name = typeof up.name === 'string' ? up.name.trim() : '';
              const home = typeof up.home === 'string' ? up.home.trim() : '';
              const portRaw = up.port;
              const portGiven = !(portRaw === undefined || portRaw === null || portRaw === '');
              const port = portGiven ? normalizePort(portRaw) : null;
              if (!NAME_RE.test(name)) return send(res, 400, { ok: false, error: { code: 'bad-name', message: '实例名只允许字母、数字、点、下划线、短横线，长度 1-64' } });
              if (portGiven && port === null) return send(res, 400, { ok: false, error: { code: 'bad-port', message: '端口必须是 1-65535 的整数：' + String(portRaw) } });
              if (!home || !existsSync(home)) return send(res, 400, { ok: false, error: { code: 'bad-home', message: '实例 home 目录不存在：' + home } });
              const raw = readInstFile();
              const list = normalizeInstances(raw.instances).filter((x) => x.name !== name);
              list.push({ name, port, home, profile: typeof up.profile === 'string' && up.profile.trim() !== '' ? up.profile.trim() : null, url: typeof up.url === 'string' && up.url.trim() !== '' ? up.url.trim() : null });
              raw.instances = list;
              await writeInstFile(raw);
              return send(res, 200, { ok: true, instances: list, current: typeof raw.current === 'string' ? raw.current : null, currentProfile: typeof raw.currentProfile === 'string' ? raw.currentProfile : null, settingsFile: SETTINGS_FILE });
            }
            if (typeof body?.remove === 'string') {
              const name = body.remove.trim();
              const raw = readInstFile();
              const list = normalizeInstances(raw.instances).filter((x) => x.name !== name);
              raw.instances = list;
              if (raw.current === name) raw.current = null;
              await writeInstFile(raw);
              return send(res, 200, { ok: true, instances: list, current: typeof raw.current === 'string' ? raw.current : null, currentProfile: typeof raw.currentProfile === 'string' ? raw.currentProfile : null, settingsFile: SETTINGS_FILE });
            }
            if (hasOpenTurn()) return send(res, 409, { ok: false, error: { code: 'busy', message: '有会话正在运行，未切换实例；请等本轮结束后重试' } });
            if (body?.reset === true) {
              // 先逐键还原启动快照，再覆盖宿主自己 settings 文件里的现值（可能被另一个入口改过）。
              for (const k of BOOT_EDITABLE) cfg[k] = Array.isArray(bootEditable[k]) ? [...bootEditable[k]] : bootEditable[k];
              cfg.homeDir = bootDefaults.homeDir;
              cfg.profileDir = bootDefaults.profileDir;
              cfg.profileName = bootDefaults.profileName;
              cfg.profileSource = bootDefaults.profileSource;
              cfg.manualDir = bootDefaults.manualDir;
              cfg.autoDir = bootDefaults.autoDir;
              cfg.settingsFile = bootDefaults.settingsFile;
              cfg.storeInheritedFrom = bootDefaults.storeInheritedFrom;
              cfg.instanceName = null;
              cfg.instanceSource = 'host';
              cfg.instancePort = null;
              const bootRaw = loadSettingsAt(SETTINGS_FILE);
              if (bootRaw) applySettingsToCfg(cfg, bootRaw);
              // reset 必须同时清掉持久化的 current/currentProfile，否则下次启动又会切回去。
              try {
                const raw = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
                if (raw.current !== null || raw.currentProfile !== undefined) { raw.current = null; raw.currentProfile = null; await writeInstFile(raw); }
              } catch { /* 没有设置文件就不写 */ }
              startWatcher();
              return send(res, 200, { ok: true, switched: true, reset: true, effective: effectivePayload(portFromHost(req.headers?.host)), home: cfg.homeDir ?? null, profile: cfg.profileName ?? null, storeRoot: dirname(cfg.manualDir), settingsFile: cfg.settingsFile });
            }
            const s = loadSettingsFile();
            const list = normalizeInstances(s.instances);
            const sw = body && typeof body.switch === 'object' && body.switch !== null ? body.switch : body;
            const instanceName = typeof sw?.instance === 'string' ? sw.instance.trim() : '';
            const homeArg = typeof sw?.home === 'string' ? sw.home.trim() : '';
            // 只给 profile（面板的 Profile 分段控件）时保持当前 home，不被 settings.current 带去别的实例。
            const stayCurrent = instanceName === '' && homeArg === '';
            const next = stayCurrent
              ? { ok: true, home: cfg.homeDir ?? DSH_HOME, name: cfg.instanceName ?? null, port: cfg.instancePort ?? null, source: cfg.instanceSource ?? 'host' }
              : resolveInstance({ instances: list, current: s.current, instance: instanceName || null, home: homeArg || null, profile: null, envHome: null });
            if (!next.ok) return send(res, 400, { ok: false, error: { code: 'bad-instance', message: next.error, known: next.known ?? [] } });
            const home = homeArg !== '' ? homeArg : next.home;
            if (!home || !existsSync(home)) return send(res, 400, { ok: false, error: { code: 'bad-home', message: '实例 home 目录不存在：' + (home ?? '') } });
            const hit = instanceName ? list.find((x) => x.name === instanceName) ?? null : null;
            const wantedProfile = typeof sw?.profile === 'string' && sw.profile.trim() !== ''
              ? sw.profile.trim()
              : (hit?.profile ?? (typeof s.currentProfile === 'string' && s.currentProfile.trim() !== '' ? s.currentProfile.trim() : (cfg.profileName ?? 'web')));
            if (!NAME_RE.test(wantedProfile)) return send(res, 400, { ok: false, error: { code: 'bad-profile', message: 'profile 名不合法：' + wantedProfile } });
            const idle = await waitOpsIdle();
            if (!idle) return send(res, 409, { ok: false, error: { code: 'busy', message: '有操作仍在进行，未切换实例；请等待当前操作结束后重试' } });
            applyInstanceCfg(cfg, { ...next, home, port: hit?.port ?? next.port ?? null }, wantedProfile);
            try {
              const raw = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
              if (hit) raw.current = hit.name;
              raw.currentProfile = wantedProfile;
              await writeInstFile(raw);
            } catch { /* 记不住 current 不影响本次切换 */ }
            startWatcher();
            return send(res, 200, { ok: true, switched: true, name: cfg.instanceName, source: cfg.instanceSource, effective: effectivePayload(portFromHost(req.headers?.host)), home: cfg.homeDir ?? null, profile: cfg.profileName ?? null, storeRoot: dirname(cfg.manualDir), settingsFile: cfg.settingsFile });
          }
          if (method === 'POST' && path === '/api/undo/instances/proxy') {
            const body = await readJson(req);
            return send(res, 200, await proxyRemote(body));
          }
          if (method === 'GET' && path === '/api/undo/settings') {
            // 热重读：另一个入口（局外 WebUI / 插件页）改了同一个 settings 文件时，这里立刻跟上。
            const rawSettings = loadSettingsAt(cfg.settingsFile);
            if (rawSettings) {
              const rr = applySettingsToCfg(cfg, rawSettings);
              if (rr.dirsChanged) { try { startWatcher(); } catch { /* watcher 不可用时保持原状 */ } }
            }
            return send(res, 200, { ok: true, settings: publicSettings(cfg), settingsFile: cfg.settingsFile, instancesFile: SETTINGS_FILE, instanceName: cfg.instanceName ?? null, instancePort: cfg.instancePort ?? null, profileName: cfg.profileName ?? null, homeDir: cfg.homeDir ?? null, reloaded: rawSettings !== null });
          }
          if (method === 'GET' && path === '/api/undo/diff') {
            const id = url.searchParams.get('id') ?? '';
            const list = await listSnapshots(cfg);
            const snap = id === 'latest' ? list[0] ?? null : findSnapshot(list, id);
            if (!snap) return send(res, 404, { ok: false, error: { code: 'not-found', message: `snapshot not found: ${id}` } });
            return send(res, 200, { ok: true, id: snap.id, diff: await diffSnapshotStructured(cfg, snap) });
          }
          if (method === 'POST' && path === '/api/undo/note') {
            const body = await readJson(req);
            const r = await setSnapshotMeta(cfg, body?.id ?? '', body ?? {});
            return send(res, r.ok ? 200 : 404, { ok: r.ok, ...r });
          }
          if (method === 'POST' && path === '/api/undo/settings') {
            const body = await readJson(req);
            if (typeof body.autoEnabled === 'boolean') cfg.autoEnabled = body.autoEnabled;
            if (typeof body.autoCleanup === 'boolean') cfg.autoCleanup = body.autoCleanup;
            if (Number.isFinite(body.watchDebounceMs)) cfg.watchDebounceMs = clamp(Math.round(body.watchDebounceMs), 200, 60000);
            if (Number.isFinite(body.keepAuto)) cfg.keepAuto = clamp(Math.round(body.keepAuto), 1, 500);
            if (Number.isFinite(body.keepPre)) cfg.keepPre = clamp(Math.round(body.keepPre), 0, 500);
            const normDir = (v) => (typeof v === 'string' ? v.trim().replace(/[\\/]+$/, '') : '');
            if (normDir(body.manualDir) !== '') cfg.manualDir = normDir(body.manualDir);
            if (normDir(body.autoDir) !== '') cfg.autoDir = normDir(body.autoDir);
            // v0.2：插件目录白名单（数组或逗号/分号分隔字符串）
            if (Array.isArray(body.pluginDirs)) cfg.pluginDirs = body.pluginDirs.map((s) => String(s).trim()).filter(Boolean);
            else if (typeof body.pluginDirs === 'string') cfg.pluginDirs = body.pluginDirs.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
            // v0.4.0：消息级撤销工作区范围（逗号/分号分隔可多选；非空时覆盖默认 [process.cwd()]；留空=仅当前目录）
            if (Array.isArray(body.workspaceDirs)) cfg.workspaceDirs = body.workspaceDirs.map((s) => String(s).trim()).filter(Boolean);
            else if (typeof body.workspaceDirs === 'string') cfg.workspaceDirs = body.workspaceDirs.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
            // v0.3.2：敏感模式（redact 脱敏+vault | keep 明文）
            if (body.sensitiveMode === 'redact' || body.sensitiveMode === 'keep') cfg.sensitiveMode = body.sensitiveMode;
            // W73（#50）：对话头按钮档位（auto / full / compact），非法值不写。
            const headerModeNow = normalizeHeaderMode(body.headerMode);
            if (headerModeNow) cfg.headerMode = headerModeNow;
            // canary.2（#57）：对话头控件逐项显隐，非法值不写。
            const headerButtonsNow = normalizeHeaderButtons(body.headerButtons);
            if (headerButtonsNow !== undefined) cfg.headerButtons = headerButtonsNow;
            // V0.4.0：桌面快捷方式开关（true 时即时创建）
            if (typeof body.createDesktopShortcut === 'boolean') {
              cfg.createDesktopShortcut = body.createDesktopShortcut;
              if (body.createDesktopShortcut) void ensureDesktopShortcut(cfg).catch(() => { /* 尽力而为 */ });
            }
            // V0.4.0 P4：定时快照设置（改了即时生效，重启定时器）。
            if (typeof body.scheduledSnapshotEnabled === 'boolean') cfg.scheduledSnapshotEnabled = body.scheduledSnapshotEnabled;
            if (Number.isFinite(body.scheduledSnapshotMs)) cfg.scheduledSnapshotMs = Math.max(Math.round(body.scheduledSnapshotMs) || 0, 0);
            // v0.5.0：启动体检开关（写回 publicSettings 时一并落盘）
            if (typeof body.bootHealthEnabled === 'boolean') cfg.bootHealthEnabled = body.bootHealthEnabled;
            // W123：启动体检节流窗口（小时；负数按 0 处理；两端接口一致）
            if (Number.isFinite(body.healthScanEveryHours)) cfg.healthScanEveryHours = Math.max(0, Math.round(body.healthScanEveryHours));
            // W111：崩溃记录条数上限，0 = 不限。
            if (Number.isFinite(body.crashLogKeep)) cfg.crashLogKeep = Math.max(0, Math.round(body.crashLogKeep));
            // v0.5.0 F3：DSH 升级护航开关（与 bootHealthEnabled 同形，两端接口一致）
            if (typeof body.upgradeGuardEnabled === 'boolean') cfg.upgradeGuardEnabled = body.upgradeGuardEnabled;
            // v0.5.0 F3：崩溃自愈阈值（0 = 关闭；两端接口一致）
            if (Number.isFinite(body.autoSafeModeAfterFails)) cfg.autoSafeModeAfterFails = Math.max(0, Math.round(body.autoSafeModeAfterFails));
            // v0.5.0 W29：守卫处置档与守卫快捷方式开关（勾选即建，与桌面快捷方式同款）
            if (body.guardAutoSafeMode === 'ask' || body.guardAutoSafeMode === 'on' || body.guardAutoSafeMode === 'off') cfg.guardAutoSafeMode = body.guardAutoSafeMode;
            if (typeof body.guardShortcutEnabled === 'boolean') {
              cfg.guardShortcutEnabled = body.guardShortcutEnabled;
              if (body.guardShortcutEnabled) void ensureGuardShortcut(cfg).catch(() => { /* 尽力而为 */ });
            }
            await fs.mkdir(dirname(cfg.settingsFile), { recursive: true });
            await fs.writeFile(cfg.settingsFile, JSON.stringify({ ...(loadSettingsAt(cfg.settingsFile) ?? {}), ...publicSettings(cfg) }, null, 2), 'utf8');
            await fs.mkdir(cfg.manualDir, { recursive: true });
            await fs.mkdir(cfg.autoDir, { recursive: true });
            startWatcher();
            startScheduledTimer();
            // apply the new retention limits immediately
            const pruned = await pruneAuto(cfg, await listSnapshots(cfg));
            return send(res, 200, { ok: true, settings: publicSettings(cfg), pruned, settingsFile: cfg.settingsFile, profileName: cfg.profileName ?? null });
          }
          if (method === 'GET' && path === '/api/undo/messages') {
            return send(res, 200, { ok: true, messages: (await listMessageOps(cfg)).map((m) => ({ id: m.id, messageId: m.messageId ?? null, files: m.files ?? 0, tools: m.tools ?? [], startedAt: m.startedAt ?? null, deleted: m.deleted ?? false, legacy: m.legacy === true })) });
          }
          if (method === 'POST' && path === '/api/undo/message') {
            const body = await readJson(req);
            const r = await undoMessage(cfg, body?.id ?? 'latest');
            return send(res, 200, { ok: r.ok, ...r });
          }
          if (method === 'POST' && path === '/api/undo/prune') {
            const r = await pruneAuto(cfg, await listSnapshots(cfg));
            // W118：两端同形——顶层平铺计数，另留 pruned 对象一个版本兼容旧面板。
            return send(res, 200, { ok: true, ...r, pruned: r });
          }
          if (method === 'POST' && path === '/api/undo/undo') {
            const body = await readJson(req);
            const r = await withOpLock(() => restore(cfg, 'undo', undefined, { syncDeps: pickSync(body) }));
            return send(res, 200, restorePayload(r));
          }
          if (method === 'POST' && path === '/api/undo/redo') {
            const body = await readJson(req);
            const r = await withOpLock(() => restore(cfg, 'redo', undefined, { syncDeps: pickSync(body) }));
            return send(res, 200, restorePayload(r));
          }
          if (method === 'POST' && path === '/api/undo/restore') {
            const body = await readJson(req);
            const r = await withOpLock(() => restore(cfg, 'id', pickId(body), { syncDeps: pickSync(body) }));
            return send(res, 200, restorePayload(r));
          }
          if (method === 'POST' && path === '/api/undo/remove') {
            const body = await readJson(req);
            return send(res, 200, { ok: true, ...await removeSnapshot(cfg, body?.id) });
          }
          if (method === 'POST' && path === '/api/undo/snapshot') {
            const body = await readJson(req);
            const snapshot = await createSnapshot(cfg, 'manual', body?.reason ?? 'manual:api');
            // W118：两端同形——面板按 snapshot.id 取，顶层 id/files 兼容旧调用方。
            return send(res, 200, { ok: true, snapshot, id: snapshot.id, files: snapshot.files.length });
          }
          if (method === 'POST' && path === '/api/undo/safe-mode') {
            const body = await readJson(req);
            const action = typeof body?.action === 'string' ? body.action : (body?.on === true ? 'on' : body?.on === false ? 'off' : 'status');
            const targetProfile = typeof body?.profile === 'string' && body.profile.trim() !== '' ? body.profile.trim() : (cfg.profileName ?? 'web');
            const targetCfg = targetProfile === cfg.profileName ? cfg : cfgForProfile(cfg, targetProfile);
            const targetIsDesktop = basename(String(targetCfg.profileDir ?? '')).trim().toLowerCase() === 'desktop';
            if (action === 'on' || action === 'off') {
              // 桌面 profile 默认拒动（W48）；显式 confirmDesktop 才允许离线写文件（先快照再改）。
              if (action === 'on' && targetIsDesktop && body?.confirmDesktop !== true) {
                return send(res, 200, { ok: false, reason: 'desktop-profile', needConfirm: true, profile: targetProfile, error: t('safe.err.desktop') });
              }
              const r = await safeModeSet(targetCfg, action === 'on', { allowDesktop: body?.confirmDesktop === true });
              return send(res, 200, { ok: r.ok, ...r, profile: targetProfile, confirmedDesktop: targetIsDesktop && body?.confirmDesktop === true });
            }
            const st = await safeModeStatus(targetCfg);
            return send(res, 200, { ok: true, active: st.active === true, enteredAt: st.enteredAt ?? null, profile: targetProfile });
          }
          if (method === 'POST' && path === '/api/undo/pick-dir') {
            return send(res, 200, { ok: true, ...await pickDirectory() });
          }
          if (method === 'POST' && path === '/api/undo/export') {
            const body = await readJson(req);
            const r = await withOpLock(() => exportSnapshots(cfg, body?.password ?? ''));
            return send(res, r.ok ? 200 : 500, { ok: r.ok, ...r });
          }
          if (method === 'POST' && path === '/api/undo/pick-file') {
            return send(res, 200, { ok: true, ...await pickFile() });
          }
          if (method === 'POST' && path === '/api/undo/import') {
            const body = await readJson(req);
            const r = await withOpLock(() => importSnapshots(cfg, body?.path, body?.password ?? ''));
            return send(res, r.ok ? 200 : 500, { ok: r.ok, ...r });
          }
          return send(res, 404, { ok: false, error: { code: 'not-found', message: `unknown route ${path}` } });
        } catch (error) {
          return send(res, 500, { ok: false, error: { code: 'internal', message: String(error?.message ?? error) } });
        }
      },
    }), 'dsh-undo-savepoint.api');
  }
}
