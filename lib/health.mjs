/**
 * dsh-undo-savepoint: 启动健康与安全守卫（崩溃归因 / 补丁托管 / 安全模式 / doctor / 体检）。
 *
 * V0.5.0 拆分（W17）：本模块承接原 lib/core.mjs 的崩溃归因（A）、补丁托管与安全模式（B）、
 * doctor 与修复（C）、环境预检辅助（W34）与体检族（D 区段），逐字节搬移、零行为变化。
 * core.mjs 保持同名 re-export，对外 API 面不变；W18 的升级护航追加在本文件末尾。
 *
 * 依赖方向：health -> snapshot -> session -> base（单向）。
 */
import { execFile } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, dirname, basename, resolve, isAbsolute, sep } from 'node:path';
import { t } from './i18n.mjs';
import {
  DSH_HOME,
  DSH_ROOT,
  PLUGIN_ROOT,
  REDACTED_PLACEHOLDER,
  SENSITIVE_DESTS,
  SETTINGS_FILE,
  TOOLS_DIR,
  blobDir,
  busyError,
  filePath,
  fmtBytes,
  hasOpenTurn,
  pathExists,
  resolveToolsRequire,
  rootDir,
  sha1Hex,
  snapshotMissingInfo,
  storeDirs,
  vaultDir,
} from './base.mjs';
import {
  analyzeSessionBytes,
  assertZstd,
  parseSessionLogZstdName,
  walkSessionFiles,
} from './session.mjs';
import {
  createSnapshot,
  listSnapshots,
  messageOpBlobRefs,
} from './snapshot.mjs';

// ── 崩溃归因（v0.3 模块 3）：boot-state.json 读写 ─────────────────────────
// W116：本次启动自己的 30 秒窗口内 boot-state 还是 ok:false（定时器未到），
// preflight 不能把它当成「上次启动未完成」。判定加 pid + 时间窗。
const BOOT_FRESH_MS = 90 * 1000;
function bootIsCurrent(bs, now = Date.now()) {
  if (!bs || typeof bs !== 'object') return false;
  if (bs.pid !== process.pid) return false;
  const t = Date.parse(bs.startedAt ?? '');
  return Number.isFinite(t) && (now - t) < BOOT_FRESH_MS;
}
async function readBootState(cfg, rootDir) {
  const dir = rootDir ?? cfg.autoDir;
  try { return JSON.parse(await fs.readFile(join(dir, 'boot-state.json'), 'utf8')); } catch { return null; }
}
async function writeBootState(cfg, state, rootDir) {
  const dir = rootDir ?? cfg.autoDir;
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'boot-state.json'), JSON.stringify(state, null, 2), 'utf8');
  } catch { /* 状态文件写失败不阻塞启动 */ }
}

// ── B5 崩溃归因 v2（v0.3.8）：日志签名分类 ─────────────────────────────────
function classifyCrash(text) {
  if (/corrupt Zstandard session log/i.test(text)) return 'session-corrupt';
  if (/declares no dsh\.bundle|cannot resolve profile bundle/i.test(text)) return 'bundle-check';
  if (/already registered|duplicate loader entry|failed to load plugin|cannot find (module|package)/i.test(text)) return 'patch-tree';
  return 'unknown';
}
async function candidateLogs(cfg) {
  const homeRoot = cfg.homeDir ?? DSH_HOME;
  const out = [];
  try {
    for (const f of await fs.readdir(join(homeRoot, 'logs'))) {
      if (f.toLowerCase().endsWith('.log')) out.push(join(homeRoot, 'logs', f));
    }
  } catch { /* logs 目录不存在 */ }
  try {
    for (const f of await fs.readdir(homeRoot)) {
      if (f.toLowerCase() === 'dsh.log') out.push(join(homeRoot, f));
    }
  } catch { /* home 不存在 */ }
  return out;
}
async function readCrashLogTail(cfg) {
  for (const p of await candidateLogs(cfg)) {
    try {
      const st = await fs.stat(p);
      if (st.size === 0) continue;
      const fd = await fs.open(p, 'r');
      try {
        const len = Math.min(st.size, 262144);
        const buf = Buffer.alloc(len);
        await fd.read(buf, 0, len, st.size - len);
        return { path: p, mtimeMs: st.mtimeMs, text: buf.toString('utf8') };
      } finally { await fd.close(); }
    } catch { /* 单个日志失败跳过 */ }
  }
  return null;
}
function crashAdvice(reason) {
  switch (reason) {
    case 'session-corrupt': return t('crash.session');
    case 'bundle-check': return t('crash.bundle');
    case 'patch-tree': return t('crash.patch');
    default: return '';
  }
}

// ── W111：崩溃现场记录（只追加，不参与任何自动决策）────────────────────────
// 存储 <autoDir>/crash-log.jsonl，一行一条。条数上限 cfg.crashLogKeep（0 = 不限），
// 写入后按上限裁最旧。写失败只吞错，绝不影响启动路径。

/** 插件自身版本。读不到返回 null，崩溃记录里如实留 null。 */
async function readPluginVersion() {
  try {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : null;
  } catch { return null; }
}

/**
 * 日志尾脱敏（W111）。黑名单式，只挡常见凭据形态，不承诺覆盖全部：
 * Bearer 令牌、sk- 长串、key/token/secret/password 赋值。行结构保留。
 */
function redactLogText(text) {
  if (typeof text !== 'string' || text === '') return text;
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***REDACTED***')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '***REDACTED***')
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization)\b\s*[:=]\s*["']?[^\s"',;]+/gi, (m, key) => `${key}=***REDACTED***`);
}

/** 追加一条崩溃记录。logTail 在这里统一脱敏，调用方传原文即可。 */
async function appendCrashRecord(cfg, entry) {
  try {
    const dir = cfg.autoDir;
    await fs.mkdir(dir, { recursive: true });
    const record = { ...entry };
    if (typeof record.logTail === 'string') record.logTail = redactLogText(record.logTail);
    const file = join(dir, 'crash-log.jsonl');
    let text = '';
    try { text = await fs.readFile(file, 'utf8'); } catch { /* 首次写入 */ }
    text += JSON.stringify(record) + '\n';
    const keep = Number.isFinite(cfg.crashLogKeep) ? Math.max(0, Math.round(cfg.crashLogKeep)) : 200;
    if (keep > 0) {
      const lines = text.split(/\r?\n/).filter(Boolean);
      if (lines.length > keep) text = lines.slice(lines.length - keep).join('\n') + '\n';
    }
    await fs.writeFile(file, text, 'utf8');
    return true;
  } catch { return false; }
}

/** 读最近 N 条崩溃记录（新的在后），坏行跳过。 */
async function readCrashLog(cfg, limit = 20) {
  const out = [];
  try {
    const text = await fs.readFile(join(cfg.autoDir, 'crash-log.jsonl'), 'utf8');
    const lines = text.split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(-Math.max(1, Math.round(limit)))) {
      try { out.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
    }
  } catch { /* 没有记录 */ }
  return out;
}

// ── B4 补丁托管（v0.3.8）：dsh-session-persistence-jsonl 容错补丁校验 ────────
// 补丁目标定位。DSH_ROOT 指向一份 dsh 产品树时进入严格隔离模式：只认该产品树，
// 不再回落到全局安装与用户级 node_modules，隔离实例（副本 DSH）据此保证补丁
// 永不落到本体产物树上。
// 产品树判定要求同时存在 package.json 与 lib/bin.js。DSH_ROOT 另有既存含义（dsh
// 依赖树解析根，测试与 CI 里指向 /tmp/dsh-fake15、用户主目录这类目录），那种目录
// 不是产品树，不会触发严格模式，探测顺序与改动前逐条一致。
async function isDshProductTree(dir) {
  if (!dir) return false;
  try {
    await fs.access(join(dir, 'package.json'));
    await fs.access(join(dir, 'lib', 'bin.js'));
    return true;
  } catch { return false; }
}
async function locatePatchTarget(relTarget) {
  if (await isDshProductTree(DSH_ROOT)) {
    for (const p of [join(DSH_ROOT, 'node_modules', relTarget), join(DSH_ROOT, relTarget)]) {
      try { await fs.access(p); return p; } catch { /* 下一个候选根 */ }
    }
    return null;
  }
  const roots = [];
  if (process.env.APPDATA) {
    roots.push(join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'));
    roots.push(join(process.env.APPDATA, 'npm', 'node_modules'));
  }
  roots.push(join(homedir(), 'node_modules'));
  roots.push(join(DSH_HOME, 'node_modules'));
  for (const r of roots) {
    const p = join(r, relTarget);
    try { await fs.access(p); return p; } catch { /* 下一个候选根 */ }
  }
  return null;
}

// ── 条目切分与悬空 insert 键（W46 交付，W48 由 core.mjs 下沉到本模块）─────────
// 下沉原因：doctor 的启动预检要报告悬空 `insert:` 键，而分层是 health -> snapshot
// -> session -> base 单向的，health 不能反向 import core。这几个都是纯文本函数，
// 只依赖自身与 fs，落在本模块不引入任何新依赖；core.mjs 改为从本模块导入后再
// 按原样 re-export（findDanglingInserts / cleanDanglingInserts 对外 API 面不变）。

/**
 * 条目级判定（W46，issue #43）。
 * 摘除粒度是条目而非行，因此判定也必须落在条目上，否则「同一 `- insert:` 键下
 * 并列用户条目」会被连带删除。
 */
const ITEM_START_RE = /^\s*-\s+/;

/** 按条目切分文本，兼顾缩进层级：一条 `- ` 起行的记录连同其后缩进更深的行算一个条目；
 * 缩进回到同级或更浅的 `- ` 行开启下一个条目。返回的条目数组按原序拼接即原文，不丢行。
 * 缩进跟踪必须落在「条目起始行」的缩进上，否则同级兄弟条目会被吞进上一条目的树里。 */
function splitItems(text) {
  const lines = text.split('\n');
  const items = [];
  let cur = null;
  let itemIndent = -1;    // 当前条目起始 `- ` 行的缩进
  let childIndent = -1;   // 当前条目内已出现的最深缩进（吸收子行用）
  for (const line of lines) {
    const m = line.match(/^[ \t]*/);
    const ind = (m ? m[0].length : 0);
    if (line.trim() === '') { if (cur) cur.push(line); else items.push([line]); continue; }
    if (ITEM_START_RE.test(line)) {
      const startsNew = !cur || ind <= itemIndent || ind <= childIndent;
      if (startsNew) {
        if (cur) items.push(cur);
        cur = [line];
        itemIndent = ind;
        childIndent = ind;
      } else {
        cur.push(line);
        childIndent = Math.max(childIndent, ind);
      }
      continue;
    }
    if (cur && ind > itemIndent) {
      cur.push(line);
      // W48 实测修正：注释行的缩进是排版自由度，不代表真实嵌套层级。让注释抬高
      // childIndent，会把紧随其后、同缩进的真子条目判成兄弟条目，于是「键下有内容」
      // 被误判成悬空 `insert:` 键；实机 profile patch 里 `- insert:` + 缩进注释 +
      // 缩进子条目就是这种形态。注释仍然随条目保留，只是不再影响层级判定。
      if (!/^\s*#/.test(line)) childIndent = Math.max(childIndent, ind);
      continue;
    }
    if (cur) items.push(cur);
    cur = null;
    itemIndent = -1;
    childIndent = -1;
    items.push([line]);
  }
  if (cur) items.push(cur);
  return { items };
}

/** 条目是否「以 insert 键起头且键下没有任何列表子条目」。
 * 列表形（`- insert:`）与映射形（`insert:`）都认，判定落在条目边界上，
 * 因此不会把 `- insert:` 的同级兄弟条目误当成它的子条目。 */
function isDanglingInsertItem(item) {
  if (!item || !item.length) return false;
  const head = item[0];
  if (!/^\s*(?:-\s*)?insert:\s*(\{\s*\})?\s*$/.test(head)) return false;
  for (let i = 1; i < item.length; i += 1) {
    const l = item[i];
    if (l.trim() === '' || /^\s*#/.test(l)) continue;
    return false;   // 键下还有实内容或子条目 ⇒ 不算悬空
  }
  return true;
}

/**
 * 悬空 `insert:` 键检出（W46）。悬空定义：键起头的条目里除键行自身外没有任何实内容。
 * @returns {Array<{line:number,text:string}>} 行号从 1 起
 */
function findDanglingInserts(text) {
  const lines = String(text).split('\n');
  const hits = [];
  let cursor = 0;
  for (const it of splitItems(String(text)).items) {
    const startLine = cursor + 1;
    cursor += it.length;
    if (isDanglingInsertItem(it)) hits.push({ line: startLine, text: it[0] });
  }
  return hits;
}

/** 就地清理悬空 `insert:` 键条目，返回清理条数。幂等。
 * 不牵连注释：注释行不进入条目树，无法判定归属，而紧邻的注释通常是文件级说明，
 * 误删的代价高于留一行注释。插件挂载自带的标记注释由 removeMountBlock 随条目清除。 */
async function cleanDanglingInserts(file) {
  const text = await fs.readFile(file, 'utf8');
  const hits = findDanglingInserts(text);
  if (!hits.length) return 0;
  const keep = [];
  for (const it of splitItems(text).items) {
    if (isDanglingInsertItem(it)) continue;
    keep.push(...it);
  }
  await fs.writeFile(file, keep.join('\n').replace(/\s+$/, '') + '\n', 'utf8');
  return hits.length;
}
/**
 * 纯函数（v0.4.5，供 patchVerify 与离线测试共用）：在产物文本上匹配补丁清单。
 * 补丁可带多版本子串（variants，DSH 0.1.2-rc.1 起 appendBatch 签名变化），
 * 无 variants 的按扁平 old/new 处理。任一形态 new 命中 = 已应用；任一形态
 * old 命中 = missing；全不命中 = unmatched（版本演进后清单待更新）；
 * 清单标了 obsoletedOn 且传入 version 命中该版本线时 = obsoleted（官方产物
 * 已消解该问题，无锚点属预期，不算异常）。
 * @param {string} text 目标产物源码
 * @param {object[]} patches 清单 patches 数组
 * @param {string} [version] 目标产物的包版本（用于 obsoletedOn 判定）
 * @returns {{ missing: string[], unmatched: string[], obsoleted: string[] }}
 */
function matchPatchesInText(text, patches, version) {
  const missing = [], unmatched = [], obsoleted = [];
  for (const p of patches ?? []) {
    const variants = p.variants ?? [{ old: p.old, new: p.new }];
    if (variants.some((v) => text.includes(v.new))) continue;
    if (variants.some((v) => text.includes(v.old))) { missing.push(p.id); continue; }
    if (patchObsoletedOn(p, version)) { obsoleted.push(p.id); continue; }
    unmatched.push(p.id);
  }
  return { missing, unmatched, obsoleted };
}

// obsoletedOn 声明某补丁在哪些 DSH 版本线上已被官方产物消解（无锚点属预期）。
// 只有传入 version 且前缀命中时才判定，纯文本调用保持既有语义（未命中即 unmatched）。
function patchObsoletedOn(patch, version) {
  const on = patch?.obsoletedOn;
  if (!Array.isArray(on) || on.length === 0 || !version) return false;
  return on.some((prefix) => String(version).startsWith(String(prefix)));
}

// 补丁目标是 <pkg>/lib/index.js，包版本从 <pkg>/package.json 读取。
function readPatchTargetVersion(target) {
  try { return JSON.parse(readFileSync(join(dirname(target), '..', 'package.json'), 'utf8')).version; } catch { return undefined; }
}

async function patchVerify(cfg) {
  try {
    const manifest = JSON.parse(readFileSync(join(TOOLS_DIR, 'dsh-patches.json'), 'utf8'));
    const target = await locatePatchTarget(manifest.target);
    if (!target) return { ok: false, reason: 'target-not-found' };
    const text = readFileSync(target, 'utf8');
    const { missing, unmatched, obsoleted } = matchPatchesInText(text, manifest.patches, readPatchTargetVersion(target));
    if (unmatched.length > 0) {
      return { ok: false, reason: `unmatched:${unmatched[0]}`, unmatched, target };
    }
    return { ok: missing.length === 0, missing, obsoleted, target };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

async function lastGoodSnapshot(cfg, list) {
  // W112：先取最近一份打过 verifiedAt 的快照（该状态确实启动成功过），没有再按时间回落。
  // 一律返回副本，不改列表里的原对象；verified 供 undo_list、status 与两端界面读。
  const all = Array.isArray(list) ? list : [];
  const hitVerified = all.find((s) => s.kind !== 'pre-restore' && s.verifiedAt) ?? null;
  if (hitVerified) return { ...hitVerified, verified: true };
  const at = cfg.bootAlert?.lastGoodAt ?? null;
  if (!at) return null;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  const hit = all.find((s) => s.kind !== 'pre-restore' && Date.parse(s.time) <= t) ?? null;
  return hit ? { ...hit, verified: false } : null;
}

// ── 一键安全模式（v0.3 模块 4；v0.3.7/0.3.8 按复盘补完）───────────────────
async function readSafeModeState(cfg) {
  try { return JSON.parse(await fs.readFile(join(cfg.autoDir, 'safe-mode.json'), 'utf8')); } catch { return { active: false }; }
}
async function homeFingerprint(cfg) {
  return sha1Hex(Buffer.from(`${rootDir(cfg, 'home')}|${cfg.profileName}`, 'utf8'));
}
/** W48：桌面形态判定。输入复用 W47 的解析结果（cfg.profileName），这里不重新解析
 * profile 名；体检逐个 profile 判定时传被检 profile 的目录，判定跟着那一份 profile 走。
 * 工单原文另有「来源为 W47 的 host 层且宿主报的是桌面」一条，实现上与名字判定合并：
 * W47 已把宿主报出的名字写进 cfg.profileName，来源为 host 且名为 desktop 时第一条即
 * 命中，因此不必再读 profileSource，也避免留下一条永不生效的分支。 */
const DESKTOP_PROFILE_NAME = 'desktop';
function isDesktopProfile(cfg, profileDir) {
  // W48 施工期修正（E83）：只认「将要被改写的那个 profile 目录」的末级名，不再回落到
  // cfg.profileName。真实桌面形态下本插件拿到的 profileDir 就是 <home>/profiles/desktop，
  // 末级名即 profile 名，两种口径判定一致；而 profileName 可以被宿主或环境注入
  // （本机 shell 就常驻 DSH_PROFILE=desktop），profileDir 又常被工具与隔离实例显式覆盖，
  // 两者不一致时只有目录能说明这次写盘落在谁身上，按 profileName 判会误拒非桌面 profile。
  const dir = profileDir ?? rootDir(cfg, 'profile');
  return basename(String(dir ?? '')).trim().toLowerCase() === DESKTOP_PROFILE_NAME;
}

/** W43：桌面端进程名。三平台同一个字符串，win32 的映像名多一个 .exe 后缀，按子串匹配即可
 * 覆盖两种写法（本机实测映像名为 `DeepSeek Harness.exe`）。 */
const DESKTOP_PROCESS_NAME = 'DeepSeek Harness';

/** W43：子进程探测的超时上界。原在 core.mjs 的快捷方式段落，doctor 的桌面探测要用同一个
 * 上界，按分层方向（health 在 core 之下）下沉到本模块，core.mjs 改为从本模块导入，
 * 单点定义、不复刻数值；数值与用法均未变。 */
const SHORTCUT_TOOL_TIMEOUT = 15000;

/** W43：桌面端是否在运行。三种结果 running / not-running / unknown，任何失败都不外抛：
 * unknown 与 not-running 一样不报警，避免误伤在 CI、隔离实例或没有权限枚举进程的机器上
 * 跑的体检。命令与参数可注入（inOpts.desktopProbeCommand / desktopProbeArgs），门禁用假输出
 * 钉住解析分支；DSH_UNDO_NO_DESKTOP=1 短路为 not-running（隔离实例与冒烟测试的既有开关）。
 * 平台口径：win32 用 tasklist.exe 全量列举后对映像名做子串匹配，不按 IMAGENAME 过滤。
 * 过滤写法要求写全 .exe，且无匹配时输出的提示文案随系统语言变化，两者都不可依赖。
 * 其余平台用 pgrep -f，退出码 1 是「没有匹配进程」的约定语义，其余失败记 unknown。 */
async function desktopProcessState(inOpts = {}) {
  if (process.env.DSH_UNDO_NO_DESKTOP === '1') return 'not-running';
  const win = (inOpts.platform ?? process.platform) === 'win32';
  const cmd = inOpts.desktopProbeCommand ?? (win ? 'tasklist.exe' : 'pgrep');
  const args = inOpts.desktopProbeArgs ?? (win ? ['/nh', '/fo', 'csv'] : ['-f', DESKTOP_PROCESS_NAME]);
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: SHORTCUT_TOOL_TIMEOUT, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        // pgrep 无匹配时退出码为 1，属正常结果，不是探测失败。
        resolve(!win && err.code === 1 ? 'not-running' : 'unknown');
        return;
      }
      resolve(String(stdout ?? '').toLowerCase().includes(DESKTOP_PROCESS_NAME.toLowerCase()) ? 'running' : 'not-running');
    });
  });
}

/** W43-4：插件自身的包名。清单的挂载声明与补丁文件的条目都按这个字符串判定，
 * 官方 sanitize 痕迹的三要素之一也是它。 */
const PLUGIN_NAME = 'dsh-undo-savepoint';

// ── W59：桌面快捷方式有效性（仅 Windows）────────────────────────────────────
// 旧口径是「.lnk 存在就跳过」。本次事故就是这个口径的直接后果：桌面快捷方式被改成指向
// 隔离实例的启动脚本（启动-隔离DSH-3082.ps1），它本该指向 tools/launch-undo.bat，插件一直
// 没发现。现在的口径：读回 .lnk 的 target 与 arguments 跟当前安装位置比对，一致才跳过
// （用户自定义图标原样保留），不一致或目标失效则重写，并让 doctor 报一条 warn。
const DESKTOP_LNK_NAME = 'dsh-undo-savepoint.lnk';

/** Windows 路径归一：分隔符统一、去尾部反斜杠、忽略大小写。 */
function normWinPath(p) {
  return String(p ?? '').replace(/\//g, '\\').replace(/\\{2,}/g, '\\').replace(/\\$/, '').toLowerCase();
}

/** 读回 .lnk 的字段。与创建走同一个 WScript.Shell COM，不引入二进制解析（规划层建议的
 * 手写二进制方案路径内偏移不固定，收益为负）。字段用 | 拼一行回传。
 * 必须先钉子进程的输出编码：中文 Windows 上 powershell.exe 默认按系统代码页写 stdout，
 * 按 UTF-8 解码会把中文路径变成 U+FFFD，比对必然失配（实测踩过）。 */
async function readDesktopShortcut(lnkPath) {
  const esc = (s) => String(s).replace(/'/g, "''");
  const cmd = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; $ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('${esc(lnkPath)}'); Write-Output ($s.TargetPath + '|' + $s.Arguments + '|' + $s.WorkingDirectory + '|' + $s.IconLocation)`;
  return await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: SHORTCUT_TOOL_TIMEOUT, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) { resolve({ ok: false, error: String(err?.message ?? err) }); return; }
      const [target = '', args = '', wd = '', icon = ''] = String(stdout ?? '').replace(/\r/g, '').split('|');
      resolve({ ok: true, target: target.trim(), arguments: args.trim(), workingDirectory: wd.trim(), iconLocation: icon.trim() });
    });
  });
}

/** 判定读回值是否指向当前安装位置：target 是 cmd.exe、arguments 里含目标 bat、工作目录是
 * 目标所在目录。三者同时成立才算一致，只对一半也算失配（旧版本指向别的安装位置就是这样）。 */
function shortcutMatches(actual, expectedTarget) {
  if (!actual?.ok) return false;
  const target = normWinPath(actual.target);
  const want = normWinPath(expectedTarget);
  const args = String(actual.arguments ?? '').replace(/"/g, '').toLowerCase();
  const wd = normWinPath(actual.workingDirectory);
  return /(^|\\)cmd(\.exe)?$/.test(target) && args.includes(want) && wd === normWinPath(dirname(expectedTarget));
}

/** 桌面目录。GetFolderPath 处理 OneDrive 桌面重定向，比 USERPROFILE\Desktop 可靠；
 * 调用失败按 USERPROFILE\Desktop 回落。 */
async function resolveDesktopDirWin() {
  try {
    const out = await new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop')`], { timeout: SHORTCUT_TOOL_TIMEOUT, windowsHide: true, encoding: 'utf8' }, (err, stdout) => resolve(err ? null : String(stdout ?? '').trim()));
    });
    if (out) return out;
  } catch { /* 回落 */ }
  return join(process.env.USERPROFILE ?? homedir(), 'Desktop');
}

/** 写回快捷方式（仅 Windows）。目标恒为 cmd.exe 加 /c ""<bat>""，工作目录为目标所在目录，
 * 图标优先 tools/webui/logo.ico、其次 logo.png、再回退系统默认。 */
async function writeDesktopShortcut(lnkPath, batPath, icon) {
  const esc = (s) => String(s).replace(/'/g, "''");
  const ico = icon ?? ((await pathExists(join(PLUGIN_ROOT, 'tools', 'webui', 'logo.ico'))) ? join(PLUGIN_ROOT, 'tools', 'webui', 'logo.ico') : null);
  const iconSpec = ico ? `${esc(ico)},0` : 'shell32.dll,13';
  const cmd = `$ErrorActionPreference='Stop'; $ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('${esc(lnkPath)}'); $s.TargetPath='cmd.exe'; $s.Arguments='/c ""${esc(batPath)}""'; $s.WorkingDirectory='${esc(dirname(batPath))}'; $s.IconLocation='${iconSpec}'; $s.Description='dsh-undo-savepoint - open offline undo tool'; $s.Save();`;
  await new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: SHORTCUT_TOOL_TIMEOUT, windowsHide: true }, (err, stdout, stderr) => { if (err) reject(new Error(String(stderr || err))); else resolve(stdout); });
  });
}

/** 桌面快捷方式审计。ok 三态：true 一致、false 失配、null 没有快捷方式（用户删了属正常，
 * doctor 不报）。非 Windows 一律 checked:false。 */
async function desktopShortcutAudit(inOpts = {}) {
  const platform = inOpts.platform ?? process.platform;
  if (platform !== 'win32') return { checked: false, ok: null, reason: 'not-win32' };
  // 与创建侧同一个隔离开关：DSH_UNDO_NO_DESKTOP=1 时完全不动运行者的真实桌面。冒烟测试全局
  // 设它，避免 undo_doctor 的 fix 路径在测试里改写运行者桌面上的快捷方式（实测踩过）。
  // force 与创建侧同义：显式指定了 desktopDir 的调用（测试）可以绕过隔离开关。
  if (process.env.DSH_UNDO_NO_DESKTOP === '1' && inOpts.force !== true) return { checked: false, ok: null, reason: 'disabled' };
  const pluginRoot = inOpts.pluginRoot ?? PLUGIN_ROOT;
  const expectedTarget = join(pluginRoot, 'tools', 'launch-undo.bat');
  const desktopDir = inOpts.desktopDir ?? await resolveDesktopDirWin();
  const lnkPath = inOpts.lnkPath ?? join(desktopDir, DESKTOP_LNK_NAME);
  if (!(await pathExists(lnkPath))) return { checked: true, ok: null, path: lnkPath, expectedTarget, reason: 'missing' };
  const actual = await readDesktopShortcut(lnkPath);
  return { checked: true, ok: shortcutMatches(actual, expectedTarget), path: lnkPath, expectedTarget, actual };
}

/** W43-4：官方 sanitize 备份文件名。桌面端启动失败时，官方恢复弹窗的第三项把补丁文件
 * 改名为 cordis.patch.yml.bak-<时间戳> 并在同目录留档，界面上没有恢复入口。 */
const SANITIZE_BACKUP_RE = /^cordis\.patch\.yml\.bak-/;

/** W43-4：识别官方 sanitize 痕迹。三要素必须同时成立，缺一个都不算，命中返回最新的那份
 * 备份名，否则返回 null：
 * 1) profile 目录下有 .bak-<时间戳> 备份；2) 当前补丁文件里不再出现本插件；
 * 3) 清单的 dsh.profile.bundles 里也没有本插件。
 * 只凭备份存在就报会误伤用户自己拖出来的备份，只凭插件缺失就报会把「用户主动卸载」
 * 也算成官方动作。时间戳串按字典序即时序，取最后一份即最新。 */
async function sanitizeTrace(dir, pkg) {
  let names;
  try { names = await fs.readdir(dir); } catch { return null; }
  const backups = names.filter((n) => SANITIZE_BACKUP_RE.test(n)).sort();
  if (backups.length === 0) return null;
  try {
    if ((await fs.readFile(join(dir, 'cordis.patch.yml'), 'utf8')).includes(PLUGIN_NAME)) return null;
  } catch { /* 当前补丁文件不存在，与「里面没有本插件」同解 */ }
  const bundles = pkg?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || bundles.includes(PLUGIN_NAME)) return null;
  return { backup: backups[backups.length - 1] };
}

// ── W50：部分 sanitize（第二个检出面）────────────────────────────────────
// W43-4 的三要素只在「补丁与 bundles 都没有本插件」时命中。桌面端官方恢复弹窗还有
// 第二种落点：bundles 已经恢复、补丁内容却缺了几条，三要素因此都不成立，现场表现为
// 插件在、配置静默消失。这里按条目名级比对最新备份与当前补丁，只报差集，不做文本 diff。

/** 条目首行的 id 值；不是 `- id:` 形态返回 null。
 *  id 后可跟 YAML 尾注释（# 前必须有空白，`foo#bar` 是完整标量），见 issue #53。 */
function entryIdOf(item) {
  const m = /^\s*-\s*id:\s*(\S+)\s*(?:\s+#.*)?$/.exec(item?.[0] ?? '');
  return m ? m[1] : null;
}

/** 行首缩进长度（空格与制表符都算 1 列）。 */
function indentOf(line) {
  const m = /^[ \t]*/.exec(String(line ?? ''));
  return m ? m[0].length : 0;
}

/**
 * 解析补丁文本里 `- ` 行的缩进树：每行给出 {idx,indent,parent}，parent 为 -1 表示顶层。
 * 必须自己解树，不能复用 splitItems：splitItems 每条目只吸收一层缩进，条目内一旦出现更深
 * 缩进，同缩进的兄弟子条目就被判成顶层。真机备份的 `- insert:` 下正是「子条目带更深 config
 * 行 + 第二条同缩进子条目」这种形态，用它会漏掉第二条 insert 条目、并把它错当顶层配置键，
 * 恢复时就会写到顶层（重复 loader entry id，冷启动进安全模式）。
 * 父链取「比本行更浅的最近候选行」，因此 `- id: x` 下再挂 `args:` 列表时，args 的列表项也
 * 会成为候选父，不会破坏 insert 子条目的父链深度。
 */
function seqLines(text) {
  const lines = String(text).split('\n');
  const rows = [];
  for (const [idx, line] of lines.entries()) {
    if (!ITEM_START_RE.test(line)) continue;
    const ind = indentOf(line);
    let parent = -1;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].indent < ind) { parent = rows[i].idx; break; }
    }
    rows.push({ idx, indent: ind, parent });
  }
  return rows;
}

/** 缩进树里某行的直属子行。 */
function seqChildren(lines, rows, parentIdx) {
  return rows.filter((r) => r.parent === parentIdx).map((r) => lines[r.idx]);
}

/** 条目首行是否 `insert:` 形态（列表形 `- insert:` 与映射形 `insert:` 都认）。 */
function isInsertKeyLine(line) {
  return /^\s*(?:-\s*)?insert:\s*$/.test(String(line ?? ''));
}

/** 条目首行是否顶层配置键（零缩进的 `key:`），是则返回键名。
 *  只认零缩进：缩进键属于某个条目的内部配置，不是顶层键。 */
function topLevelKeyOf(line) {
  const m = /^([A-Za-z_][\w.-]*):(?:\s.*)?$/.exec(String(line ?? ''));
  return m ? m[1] : null;
}

/**
 * W50：提取补丁文本的条目名集合（纯函数，零依赖）。
 * - 顶层配置键：零缩进的 `key:` 形态（`- id: x` 这类列表条目不是键，归下面的条目档）；
 * - insert 条目：`- insert:` 键条目树内的 `- id:` 子条目名，即真正会丢的那几条配置。
 * 比对粒度是条目名，同键名即视为存在，值不同不算差异（用户重配过是合法状态）。
 */
function collectPatchEntryIds(text) {
  const lines = String(text).split('\n');
  const rows = seqLines(text);
  const topKeys = new Set();
  const insertIds = new Set();
  for (const r of rows) {
    const line = lines[r.idx];
    const key = topLevelKeyOf(line);
    if (key) { topKeys.add(key); continue; }
    if (r.parent !== -1) continue;      // 序列子条目不是顶层配置键
    const id = entryIdOf([line]);
    if (id) topKeys.add(id);
    if (!isInsertKeyLine(line)) continue;
    for (const child of seqChildren(lines, rows, r.idx)) {
      const cid = entryIdOf([child]);
      if (cid) insertIds.add(cid);
    }
  }
  return { topKeys: [...topKeys], insertIds: [...insertIds] };
}

/** 排序后的差集（备份有、当前没有的名字）。 */
function missingNames(from, have) {
  const seen = new Set(have);
  return [...new Set(from)].filter((n) => !seen.has(n)).sort();
}

/** YAML 标量去引号与尾注释。用于 `name:` 子行，失败时返回空串。 */
function yamlScalarOf(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const q = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(s);
  if (q) return q[2].trim();
  return s.replace(/\s+#.*$/, '').trim();
}

/** 条目块直属 `name:` 子行的包名；取不到返回 null。只看直属子层，避免把 config 内部的
 *  name 字段误当包名。 */
function entryPackageName(lines, rows, idx) {
  const self = rows.find((r) => r.idx === idx);
  if (!self) return null;
  const stop = rows.find((r) => r.idx > idx && r.indent <= self.indent)?.idx ?? lines.length;
  let childIndent = Infinity;
  for (let i = idx + 1; i < stop; i += 1) {
    if (!String(lines[i]).trim()) continue;
    const ind = indentOf(lines[i]);
    if (ind > self.indent) childIndent = Math.min(childIndent, ind);
  }
  if (childIndent === Infinity) return null;
  for (let i = idx + 1; i < stop; i += 1) {
    if (indentOf(lines[i]) !== childIndent) continue;
    const m = /^\s*name:\s*(.*?)\s*$/.exec(lines[i]);
    if (!m) continue;
    const name = yamlScalarOf(m[1]);
    if (name) return name;
  }
  return null;
}

/**
 * W50 修复守卫（issue #55）：备份里缺失条目对应的包是否还在当前 profile。
 * 判据与报告人给的一致，dependencies、dsh.profile.bundles、三处 node_modules 任一命中即算在装。
 * 只看备份文本里出现过的 `name:`，返回 name -> boolean。清单读不到时调用方不做跳过。
 */
async function installedPatchPackages(dir, home, pkg, backupText) {
  const declared = new Set([
    ...Object.keys(pkg?.dependencies ?? {}),
    ...((pkg?.dsh?.profile?.bundles ?? []).filter((b) => typeof b === 'string')),
  ]);
  const names = new Set();
  for (const line of String(backupText).split('\n')) {
    const m = /^\s*name:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const name = yamlScalarOf(m[1]);
    if (name) names.add(name);
  }
  const roots = [join(dir, 'node_modules'), join(home, 'node_modules'), join(home, 'profiles', 'node_modules')];
  const out = new Map();
  for (const name of names) {
    if (declared.has(name)) { out.set(name, true); continue; }
    let found = false;
    for (const root of roots) if (await pathExists(join(root, ...name.split('/')))) { found = true; break; }
    out.set(name, found);
  }
  return out;
}

/**
 * W50 检出：部分 sanitize 痕迹。四条件全中才算命中：
 * 1) 同目录有 `SANITIZE_BACKUP_RE` 备份，取字典序最新（13 位毫秒串，字典序即时序）；
 * 2) 时间不倒挂：最新备份的 mtime 不晚于当前补丁的 mtime（同秒视为不倒挂）。官方动作序列
 *    必然是「先备份后重建」，倒挂说明这份备份更可能是用户自己拖出来的，保守不报；
 * 3) 条目名级差集非空（顶层键或 insert 条目至少一条）；
 * 4) 分级：有缺失 insert 条目 ⇒ warn 且 fixable；只有顶层键差异 ⇒ info 且不带 fixable。
 * 与 sanitizeTrace 并存互不替代，真机上两者按各自条件独立判定。
 */
async function partialSanitizeTrace(dir) {
  let names;
  try { names = await fs.readdir(dir); } catch { return null; }
  const backups = names.filter((n) => SANITIZE_BACKUP_RE.test(n)).sort();
  if (backups.length === 0) return null;
  const backup = backups[backups.length - 1];
  const patch = join(dir, 'cordis.patch.yml');
  let patchText = null;
  try { patchText = await fs.readFile(patch, 'utf8'); } catch { /* 当前补丁缺失：整份内容都算缺失 */ }
  if (patchText !== null) {
    try {
      const bakMs = (await fs.stat(join(dir, backup))).mtimeMs;
      const curMs = (await fs.stat(patch)).mtimeMs;
      if (bakMs > curMs) return null;
    } catch { /* 取不到 mtime 就不做倒挂判断，交给差集 */ }
  }
  let bakText;
  try { bakText = await fs.readFile(join(dir, backup), 'utf8'); } catch { return null; }
  const pre = collectPatchEntryIds(bakText);
  const post = patchText === null
    ? { topKeys: [], insertIds: [] }
    : collectPatchEntryIds(patchText);
  const missingInserts = missingNames(pre.insertIds, post.insertIds);
  const missingKeys = missingNames(pre.topKeys, post.topKeys);
  if (missingInserts.length === 0 && missingKeys.length === 0) return null;
  return { backup, missingInserts, missingKeys, level: missingInserts.length > 0 ? 'warn' : 'info' };
}

/** 补丁文本里的根级条目缩进长度；没有任何 `- ` 行时退回 0。 */
function rootItemIndent(text) {
  const m = /^([ \t]*)- /.exec(String(text));
  return m ? m[1].length : 0;
}

/**
 * W50 恢复（纯函数）：条目级搬回。从备份抽出缺失条目的完整文本块，按备份原序追加到
 * 当前补丁的对应尾部；当前已有条目一律不动，绝不整文件覆盖（现场当前补丁含备份里没有的
 * 条目，覆盖会制造二次伤害）。缩进基准 = 现有条目实测缩进，取不到时按 YAML 序列约定退一级。
 * @param {{allowEntry?:(name:string)=>boolean}} [opts] W50 修复守卫（issue #55）：条目带
 *   `name:` 时先问一句包是否还在装，返回 false 的整条跳过并记进 skipped。不传则维持原行为。
 * @returns {{text:string,moved:number,skipped:Array<{id:string,name:string,kind:string}>}}
 *   moved 为实际搬回条数，skipped 为按守卫跳过的条目
 */
function mergePatchEntries(currentText, backupText, opts = {}) {
  const allowEntry = typeof opts.allowEntry === 'function' ? opts.allowEntry : null;
  const pre = collectPatchEntryIds(backupText);
  const post = collectPatchEntryIds(currentText);
  const missInsert = new Set(missingNames(pre.insertIds, post.insertIds));
  const missKeys = new Set(missingNames(pre.topKeys, post.topKeys));
  if (missInsert.size === 0 && missKeys.size === 0) return { text: currentText, moved: 0, skipped: [] };

  // 只定位插入点与缩进基准，原文一律按行原样保留（不重排、不重写任何既有行）。
  const lines = String(currentText).split('\n');
  const rootIndent = lines.some((l) => /^- /.test(l)) ? rootItemIndent(currentText)
    : (lines.some((l) => /^\s*(?:-\s*)?insert:\s*$/.test(l)) ? 2 : 0);
  const curRows = seqLines(currentText);
  const bakRows = seqLines(backupText);
  const bakLines = String(backupText).split('\n');
  const childrenOf = (rows, idx) => rows.filter((r) => r.parent === idx);
  /** 某行所属块（它自身 + 全部后代）的末行号。 */
  const blockEnd = (rows, idx) => {
    const kids = [];
    for (const r of rows) {
      let p = r.parent;
      for (let hop = 0; p !== -1 && hop < 64; hop += 1) {
        if (p === idx) { kids.push(r.idx); break; }
        p = rows.find((q) => q.idx === p)?.parent ?? -1;
      }
    }
    return kids.length ? Math.max(...kids) : idx;
  };
  /** 下一个同级或更浅的 `- ` 行（条目界的判据）。 */
  const nextRowAt = (rows, idx, limit) => rows.find((r) => r.idx > idx && r.indent <= limit);
  /** 条目自身结束的行号：含条目内部 name/config 行，止于下一个同级或更浅条目之前。 */
  const entryEnd = (text, rows, idx) => {
    const stop = nextRowAt(rows, idx, rows.find((r) => r.idx === idx).indent);
    const start = blockEnd(rows, idx);
    const src = String(text).split('\n');
    const limit = stop ? stop.idx : src.length;
    let last = start;
    for (let i = start + 1; i < limit; i += 1) if (src[i].trim() !== '') last = i;
    return last;
  };
  /** 「本插件挂载块」注释头之前的空行位置；没有挂载块时为 -1。 */
  const mountAnchor = (() => {
    for (let i = 0; i < lines.length; i += 1) {
      if (!/dsh-undo-savepoint mount/.test(lines[i])) continue;
      let head = i;
      while (head > 0 && lines[head - 1].trim() === '') head -= 1;
      return head - 1;
    }
    return -1;
  })();
  let insertEnd = -1;        // `- insert:` 条目块末行号 + 1（新增 insert 子条目插在这里）
  let insertIndent = null;   // 该块内直属子条目的实测缩进
  let rootsEnd = -1;         // 顶层条目区最后一行的行号（新增顶层条目接在它后面）
  for (const r of curRows) {
    if (r.parent !== -1) continue;
    const line = lines[r.idx];
    if (isInsertKeyLine(line)) {
      insertEnd = blockEnd(curRows, r.idx) + 1;
      const kids = childrenOf(curRows, r.idx).filter((c) => /^\s*- id:/.test(lines[c.idx]));
      if (kids.length) insertIndent = indentOf(lines[kids[0].idx]);
      continue;
    }
    if (entryIdOf([line])) rootsEnd = entryEnd(currentText, curRows, r.idx);
  }
  // 末段是挂载块时，新顶层条目插在它的注释头之前：挂载块永远保持在文件尾部。
  // 条目区有时会把挂载块前的注释行一并卷进来（注释行非空），这里按锚点收紧。
  if (mountAnchor >= 0) rootsEnd = Math.min(rootsEnd, mountAnchor);
  // 备份侧抽块：条目盒 = 从条目行到条目结束行，含 name/config 行与尾部注释空行；
  // 有后一个同级或更浅条目时以它为界，避免把下一条的内容卷进来。按备份原序产出。
  const boxEnd = (rows, idx) => {
    const stop = nextRowAt(rows, idx, rows.find((r) => r.idx === idx).indent);
    let end = entryEnd(backupText, rows, idx);
    if (!stop) {
      end = bakLines.length - 1;
      while (end > idx && bakLines[end].trim() === '') end -= 1;
      return end;
    }
    end = Math.max(end, stop.idx - 1);
    while (end > idx && bakLines[end].trim() === '') end -= 1;
    return Math.min(end, stop.idx - 1);
  };
  const newInserts = [];
  const newRoots = [];
  const skipped = [];
  let moveInsertCount = 0;
  let moveRootCount = 0;
  for (const r of bakRows) {
    if (isInsertKeyLine(bakLines[r.idx]) && r.parent === -1) {
      const indent = insertIndent ?? (r.indent + 2);
      const kids = childrenOf(bakRows, r.idx);
      for (const c of kids) {
        const cid = entryIdOf([bakLines[c.idx]]);
        if (!cid || !missInsert.has(cid)) continue;
        const pkgName = entryPackageName(bakLines, bakRows, c.idx);
        if (allowEntry && pkgName && allowEntry(pkgName) === false) {
          skipped.push({ id: cid, name: pkgName, kind: 'insert' });
          continue;
        }
        moveInsertCount += 1;
        const base = indentOf(bakLines[c.idx]);
        let stop = nextRowAt(bakRows, c.idx, c.indent)?.idx ?? bakLines.length;
        while (stop > c.idx && bakLines[stop - 1].trim() === '') stop -= 1;
        for (let i = c.idx; i < stop; i += 1) {
          const raw = bakLines[i];
          if (raw.trim() === '') { newInserts.push(''); continue; }
          const rest = raw.slice(Math.min(base, raw.length - raw.trimStart().length));
          newInserts.push(' '.repeat(indent) + rest);
        }
      }
      continue;
    }
    if (r.parent !== -1) continue;
    const tid = entryIdOf([bakLines[r.idx]]);
    if (!tid || !missKeys.has(tid)) continue;
    const pkgName = entryPackageName(bakLines, bakRows, r.idx);
    if (allowEntry && pkgName && allowEntry(pkgName) === false) {
      skipped.push({ id: tid, name: pkgName, kind: 'top' });
      continue;
    }
    moveRootCount += 1;
    const block = [];
    for (let i = r.idx; i <= boxEnd(bakRows, r.idx); i += 1) block.push(bakLines[i]);
    newRoots.push(block.join('\n'));
  }
  // 插入点：顶层条目接在最后一个顶层条目之后（挂载块因此自动留在末尾），insert 子条目接在
  // 现有 `- insert:` 块之后。两处同点时先顶层后 insert，用一次正序构建保住各自内部顺序。
  const at = new Map();
  const push = (pos, rows) => at.set(pos, [...(at.get(pos) ?? []), ...rows]);
  if (newRoots.length > 0) push(Math.max(rootsEnd + 1, 0), newRoots);
  if (newInserts.length > 0) {
    if (insertEnd >= 0) push(insertEnd, newInserts);
    else push(Math.max(rootsEnd + 1, 0), [
      ' '.repeat(rootIndent) + '- insert:',
      ...newInserts.map((l) => (l.trim() === '' ? l : ' '.repeat(rootIndent + 2) + l)),
    ]);
  }
  const out = [];
  for (let i = 0; i <= lines.length; i += 1) {
    if (at.has(i)) out.push(...at.get(i));
    if (i < lines.length) out.push(lines[i]);
  }
  const moved = moveInsertCount + moveRootCount;
  return { text: out.join('\n').replace(/\s+$/, '') + '\n', moved, skipped };
}

/** W48：官方核心 bundle 名单。这些件由桌面宿主自己拉起，桌面 profile 的 node_modules
 * 里通常没有它们，解析不到不算异常。判定范围限定在官方发行 scope 内（@deepseek-ai/dsh-*）：
 * 用户插件（含本插件 dsh-undo-savepoint）与第三方 scope 永不落入这一档，名单之外的名字
 * 照旧报 cannot resolve，真缺失不会被吞掉。
 * 实测依据：桌面 profile 的 bundles 里 @deepseek-ai/dsh-base 与 dsh-web-app 由宿主提供；
 * @deepseek-ai/dsh-experimental-voice-input-bundle 与 dsh-experimental-auto-review 在本机
 * 任何锚点下都解析不到，而桌面启动正常，说明它们同属宿主托管。 */
const HOST_MANAGED_BUNDLE_RE = /^@deepseek-ai\/dsh(?:-|$)/;
function isHostManagedBundle(name) {
  return typeof name === 'string' && HOST_MANAGED_BUNDLE_RE.test(name);
}

/** W132：宿主运行期交来的安装锚点（profileContext.installAnchor，指向 @deepseek-ai/dsh 的
 * package.json）。桌面 asar 布局下 DSH_INSTALL_DIR 只由 dsh-shell-env 注入给 shell 工具调用，
 * 宿主进程的环境变量里没有它；只有这个值是运行期真实可用的。index.js 在 apply 开头登记。 */
let runtimeInstallAnchor = null;
/** 登记宿主安装锚点。候选可以是 package.json 路径，也可以是包含它的目录；空值清空。 */
function setHostInstallAnchor(anchor) {
  runtimeInstallAnchor = typeof anchor === 'string' && anchor.trim() !== '' ? anchor.trim() : null;
}

/** W132：把一个候选归一成「含 package.json 的安装锚点目录」。读法走 readPkgVersion，
 * 所以 app.asar 内的路径在普通 Node 下也能读出。认这几种形态：@deepseek-ai/dsh 的
 * package.json 路径、包目录、resources 目录、安装根（<install>/resources/app.asar/dsh/...）。 */
async function anchorDirOf(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return null;
  const raw = candidate.trim();
  const dir = basename(raw).toLowerCase() === 'package.json' ? dirname(raw) : raw;
  const tries = [
    join(dir, 'package.json'),
    join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(dir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(dir, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(dir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  ];
  for (const file of tries) {
    if (await readPkgVersion(file)) return dirname(file);
  }
  return null;
}

/** W48：dsh 安装目录锚点。探测链：DSH_ROOT 产品树 → 运行期登记的 profileContext.installAnchor
 * → DSH_INSTALL_DIR 环境变量 → resolveToolsRequire 解析 @deepseek-ai/dsh 包。取不到返回 null，
 * 任何一环失败只跳过本锚点、不外抛。W132 补了中间两环：桌面 asar 布局下宿主进程读不到
 * DSH_INSTALL_DIR，而 readDshVersion 以前只认首尾两环，才在 asar 下恒为 null。
 * ASAR 内路径不能直接当 createRequire 的 base（普通 node 读不到 app.asar 内部），
 * 因此取包含 package.json 的那一级目录，该级不存在时本锚点作废。 */
async function installAnchorDir() {
  try {
    if (await isDshProductTree(DSH_ROOT)) return DSH_ROOT;
  } catch { /* 跳过本环 */ }
  for (const candidate of [runtimeInstallAnchor, process.env.DSH_INSTALL_DIR]) {
    try {
      const dir = await anchorDirOf(candidate);
      if (dir) return dir;
    } catch { /* 跳过本环 */ }
  }
  try {
    const req = resolveToolsRequire();
    if (req) {
      const dir = dirname(req.resolve('@deepseek-ai/dsh/package.json'));
      if (await readPkgVersion(join(dir, 'package.json'))) return dir;
    }
  } catch { /* 跳过本环 */ }
  return null;
}

/** W48：bundle 解析锚点，次序对齐官方 packages/boot/app-boot/src/profile.ts：
 * dsh 安装目录 > profile 目录 > ~/.dsh。安装锚点放首位（合集第 190 行，已向社区确认，
 * 不得改序）；后两个锚点的构造方式与 v0.4.8 一致。 */
async function bundleAnchors(cfg, profileDir) {
  const anchors = [];
  const install = await installAnchorDir();
  if (install) {
    try { anchors.push(createRequire(join(install, 'package.json'))); } catch { /* 安装目录无 package.json 也可 */ }
  }
  try { anchors.push(createRequire(join(profileDir ?? rootDir(cfg, 'profile'), 'package.json'))); } catch { /* profile 无 package.json 也可 */ }
  try { anchors.push(createRequire(join(DSH_HOME, 'package.json'))); } catch { /* DSH_HOME 无 package.json 也可 */ }
  return anchors;
}
// profileDir 缺省 = 当前 profile；体检要逐个 profile 判定（v0.4.8）。
async function bundleCheck(cfg, name, profileDir) {
  const pdir = profileDir ?? rootDir(cfg, 'profile');
  // W48：桌面形态下宿主托管的官方核心 bundle 解析不到时不算异常，理由串与真缺失分开。
  const hostManaged = isDesktopProfile(cfg, pdir) && isHostManagedBundle(name);
  for (const r of await bundleAnchors(cfg, pdir)) {
    for (const sp of (r.resolve.paths(name) ?? [])) {
      const cand = join(sp, name);
      let pkg;
      try { pkg = JSON.parse(await fs.readFile(join(cand, 'package.json'), 'utf8')); } catch { continue; }
      // dsh.bundle.patch 既可是字符串，也可是文件路径数组（DSH 0.1.7-rc.1 起扩展，
      // 对齐本体 packages/boot/app-boot/src/profile.ts 的归一化语义：
      // 字符串先包成数组再逐个解析）。@deepseek-ai/dsh-web-app 是数组形式第一个
      // 官方使用者，issue #40 的误报即由此而来。
      const patchRaw = pkg.dsh?.bundle?.patch;
      const patchList = typeof patchRaw === 'string' ? [patchRaw] : Array.isArray(patchRaw) ? patchRaw : null;
      if (!patchList || patchList.length === 0) {
        return { ok: false, reason: `no dsh.bundle.patch (${name})` };
      }
      for (const patch of patchList) {
        if (typeof patch !== 'string' || !patch) {
          return { ok: false, reason: `dsh.bundle.patch 含非字符串项: ${JSON.stringify(patch)} (${name})` };
        }
        if (!(await pathExists(join(cand, patch)))) {
          return { ok: false, reason: `dsh.bundle.patch 文件缺失: ${join(cand, patch)}` };
        }
      }
      return { ok: true, dir: cand };
    }
  }
  return hostManaged
    ? { ok: false, hostManaged: true, reason: `host-managed bundle (${name})` }
    : { ok: false, reason: `cannot resolve ${name}` };
}
async function computeSafeBundles(cfg, pkg) {
  const pruned = [];
  const kept = [];
  for (const name of (pkg.dsh?.profile?.bundles ?? [])) {
    if (typeof name !== 'string') {
      pruned.push({ name: String(name), reason: 'non-string bundle entry' });
      continue;
    }
    const r = await bundleCheck(cfg, name);
    // 宿主托管的件不参与中和（W48）：它们不是本插件装的，摘掉也换不回启动能力，
    // 反而会改坏桌面 profile 的 bundles 清单。
    if (r.ok || r.hostManaged) kept.push(name);
    else pruned.push({ name, reason: r.reason });
  }
  return { pruned, kept };
}
async function safeModeStatus(cfg) {
  const st = await readSafeModeState(cfg);
  if (st.active && st.homeFingerprint && st.homeFingerprint !== await homeFingerprint(cfg)) {
    return { ...st, active: false, stale: true };
  }
  return st;
}
async function safeModeSet(cfg, on, opts = {}) {
  // W48：桌面 profile 拒动。桌面上的逃生舱是官方恢复弹窗的第三按钮，不是本插件的
  // safe mode；拒动落在任何写盘之前（早于下面的快照与备份），保证桌面 profile 目录
  // 不被本插件触碰。只挡 on：在 CLI 上对桌面 profile 手动开过的状态仍要能用 off 关掉。
  // 第二轮：桌面 profile 默认仍拒动；用户二次确认后（opts.allowDesktop）允许离线写文件。
  // 默认路径的 early-return 文案与 W48 断言逐字保留，确认路径必须先落 safe-mode-before 快照。
  if (on && isDesktopProfile(cfg) && !opts.allowDesktop) {
    return { ok: false, reason: 'desktop-profile', error: t('safe.err.desktop') };
  }
  if (hasOpenTurn(opts.callerSessionId)) return busyError();
  const st = await safeModeStatus(cfg);
  const patch = filePath(cfg, { root: 'profile', rel: 'cordis.patch.yml' });
  const homePatch = filePath(cfg, { root: 'home', rel: 'cordis.patch.yml' });
  const pkgPath = filePath(cfg, { root: 'profile', rel: 'package.json' });
  if (on) {
    if (st.active) {
      let rescanned = [];
      try {
        const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
        rescanned = (await computeSafeBundles(cfg, pkg)).pruned;
      } catch { /* package.json 读不到则重扫结果为空 */ }
      return {
        ok: true, active: true,
        message: t('safe.alreadyOn', { entered: st.enteredAt ?? '?' })
          + (rescanned.length > 0
            ? t('safe.rescan.found', { n: rescanned.length, list: rescanned.map((p) => p.name).join(', ') })
            : t('safe.rescan.none')),
      };
    }
    const snap = await createSnapshot(cfg, 'manual', 'safe-mode-before');
    const backup = join(cfg.autoDir, `safe-mode-backup-${snap.id}.yml`);
    const homeBackup = join(cfg.autoDir, `safe-mode-home-backup-${snap.id}.yml`);
    const pkgBackup = join(cfg.autoDir, `safe-mode-pkg-${snap.id}.json`);
    await fs.mkdir(cfg.autoDir, { recursive: true });
    if (await pathExists(patch)) await fs.copyFile(patch, backup);
    else await fs.writeFile(backup, '[]\n', 'utf8');
    const homePatchExists = await pathExists(homePatch);
    if (homePatchExists) await fs.copyFile(homePatch, homeBackup);
    if (!(await pathExists(backup))) {
      return { ok: false, error: t('safe.err.backupWrite', { backup }) };
    }
    let prunedBundles = [];
    let pkgBackedUp = false;
    let pkgRaw = null;
    try { pkgRaw = await fs.readFile(pkgPath, 'utf8'); } catch { /* package.json 缺失 */ }
    if (pkgRaw !== null) {
      await fs.writeFile(pkgBackup, pkgRaw, 'utf8');
      pkgBackedUp = true;
      try {
        const pkg = JSON.parse(pkgRaw);
        const { pruned, kept } = await computeSafeBundles(cfg, pkg);
        prunedBundles = pruned;
        const orig = pkg.dsh?.profile?.bundles ?? [];
        if (kept.join('\u0000') !== orig.join('\u0000')) {
          pkg.dsh = pkg.dsh ?? {};
          pkg.dsh.profile = pkg.dsh.profile ?? {};
          pkg.dsh.profile.bundles = kept;
          await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
        }
      } catch (error) {
        return { ok: false, error: t('safe.err.corruptPkg', { msg: String(error?.message ?? error) }) };
      }
    }
    const minimal = `# dsh-undo-savepoint SAFE MODE (entered ${new Date().toISOString()})\n# All user plugins except dsh-undo-savepoint are temporarily disabled.\n- insert:\n    - id: dsh-undo-savepoint\n      name: dsh-undo-savepoint\n`;
    await fs.writeFile(patch, minimal, 'utf8');
    if (homePatchExists) {
      await fs.writeFile(homePatch, `# dsh-undo-savepoint SAFE MODE (home level, entered ${new Date().toISOString()})\n[]\n`, 'utf8');
    }
    const state = {
      active: true, enteredAt: new Date().toISOString(), backup, snapshotId: snap.id,
      homeBackup: homePatchExists ? homeBackup : undefined,
      homeFingerprint: await homeFingerprint(cfg),
    };
    if (pkgBackedUp) state.pkgBackup = pkgBackup;
    if (prunedBundles.length > 0) state.prunedBundles = prunedBundles;
    await fs.writeFile(join(cfg.autoDir, 'safe-mode.json'), JSON.stringify(state, null, 2), 'utf8');
    const prunedTxt = prunedBundles.length > 0
      ? t('safe.neutralized', { n: prunedBundles.length, list: prunedBundles.map((p) => `${p.name}（${p.reason}）`).join('；') })
      : '';
    let patchNote = '';
    try {
      const pv = await patchVerify(cfg);
      if (pv.ok === false && Array.isArray(pv.missing) && pv.missing.length > 0) {
        patchNote = t('safe.patchNote', { n: pv.missing.length, list: pv.missing.join(', ') });
      }
    } catch { /* 检测失败不影响安全模式 */ }
    return { ok: true, active: true, snapshotId: snap.id, prunedBundles, message: t('safe.on', { id: snap.id }) + prunedTxt + patchNote };
  }
  // off
  if (!st.active) {
    return st.stale
      ? { ok: true, active: false, message: t('safe.stale') }
      : { ok: true, active: false, message: t('safe.notActive') };
  }
  if (!st.backup || !(await pathExists(st.backup))) {
    return { ok: false, error: 'Safe-mode backup missing. Restore a snapshot from before the crash first (undo_list / undo_restore).' };
  }
  if (st.homeBackup && !(await pathExists(st.homeBackup))) {
    return { ok: false, error: 'Safe-mode home backup missing. Restore a snapshot from before the crash first (undo_list / undo_restore).' };
  }
  if (st.pkgBackup && !(await pathExists(st.pkgBackup))) {
    return { ok: false, error: 'Safe-mode package.json backup missing. Restore a snapshot from before the crash first (undo_list / undo_restore).' };
  }
  await fs.copyFile(st.backup, patch);
  if (st.homeBackup) await fs.copyFile(st.homeBackup, homePatch);
  let pkgRestored = false;
  if (st.pkgBackup) {
    await fs.copyFile(st.pkgBackup, pkgPath);
    pkgRestored = true;
  }
  await fs.rm(join(cfg.autoDir, 'safe-mode.json'), { force: true });
  const restoreTxt = pkgRestored
    ? t('safe.off.restorePkg', { n: st.prunedBundles?.length ?? 0 })
    : t('safe.off.legacy');
  return { ok: true, active: false, message: t('safe.off') + restoreTxt };
}

/** 一键诊断（V0.4.0，D4/P5）。返回结构化健康报告；offline 局外也复用。
 *  inOpts.platform / inOpts.nodeVersion 仅用于测试注入。 */
async function runDoctor(cfg, inOpts = {}) {
  const checks = [];
  const add = (level, code, name, detail, fix, opts) => checks.push({
    level, code, name,
    detail: String(detail ?? ''),
    fix: String(fix ?? ''),
    // fixable 的检查项可由 runDoctorFix 定点修复（v0.4.8 启动预检）
    ...(opts?.fixable ? { fixable: true } : {}),
  });
  const snapshots = await listSnapshots(cfg);
  // 1. store 目录存在且可写（真实写探针，避免平台误报）
  for (const [dir, label] of [[cfg.manualDir, 'manual'], [cfg.autoDir, 'auto']]) {
    if (!(await pathExists(dir))) { add('warn', `store-${label}`, `${label} store`, `directory not present (${dir})`, 'first snapshot creates it'); continue; }
    const probe = join(dir, '.doctor-probe');
    try { await fs.writeFile(probe, ''); await fs.rm(probe, { force: true }); add('ok', `store-${label}`, `${label} store`, `writable (${dir})`); }
    catch { add('err', `store-${label}`, `${label} store`, `not writable (${dir})`, 'check directory permissions'); }
  }
  // 2. blob 引用完整性（缺失 / 孤儿）
  const blobRoot = blobDir(cfg);
  const referenced = new Set();
  const refs = [];
  for (const s of snapshots) {
    for (const p of (s.plugins ?? [])) for (const f of (p.files ?? [])) if (f.hash) { referenced.add(f.hash); refs.push({ snap: s.id, hash: f.hash, ref: `plugin:${p.name}` }); }
    for (const f of (s.profileFiles ?? [])) if (f.hash) { referenced.add(f.hash); refs.push({ snap: s.id, hash: f.hash, ref: `profile:${f.path}` }); }
  }
  // W131：消息批次也持有 blob 引用（ops[].beforeHash）。孤儿判定必须与回收口径
  // collectReferencedBlobs（core.mjs）同源，否则会把消息撤销要用的 blob 报成孤儿，
  // 而 undo_compact 并不删它（两处口径不一致，doctor 的清理建议因此永远清不掉，
  // 照提示手删反而会毁掉消息撤销数据）。
  for (const h of await messageOpBlobRefs(cfg)) referenced.add(h);
  await fs.mkdir(blobRoot, { recursive: true }).catch(() => { /* ignore */ });
  let missingBlob = 0;
  const seen = new Set();
  for (const r of refs) {
    if (seen.has(r.hash)) continue; seen.add(r.hash);
    if (!(await pathExists(join(blobRoot, r.hash)))) { missingBlob++; add('err', 'missing-blob', `missing blob ${r.hash}`, `referenced by ${r.snap} (${r.ref})`, 'that data is unrecoverable; restore of that file may fail'); }
  }
  let orphan = 0;
  if (await pathExists(blobRoot)) {
    for (const e of await fs.readdir(blobRoot, { withFileTypes: true })) {
      if (e.isFile() && !referenced.has(e.name)) { orphan++; add('warn', 'orphan-blob', `orphan blob ${e.name}`, 'not referenced by any snapshot or message batch', 'run undo_compact to reclaim'); }
    }
  }
  // 3. settings 文件健康
  // W140：多实例下用本次 cfg 自己的 settings 文件；模块常量 SETTINGS_FILE 只是启动 home 的路径。
  const settingsPath = cfg.settingsFile ?? SETTINGS_FILE;
  try { const st = await fs.stat(settingsPath); add('ok', 'settings', 'settings file', `${st.size} bytes (${settingsPath})`); }
  catch { add('warn', 'settings', 'settings file', `missing (${settingsPath})`, 'using bundled defaults'); }
  // 4. 快照规模分布
  const byKind = { manual: 0, auto: 0, 'pre-restore': 0, baseline: 0 };
  for (const s of snapshots) byKind[s.kind] = (byKind[s.kind] ?? 0) + 1;
  add('ok', 'counts', 'snapshot counts', `total=${snapshots.length} manual=${byKind.manual} auto=${byKind.auto} pre=${byKind['pre-restore']} baseline=${byKind.baseline}`);
  // 5. 启动预检（v0.4.8）：这些硬失败都发生在插件挂载之前，进程内自救够不着
  await preflightChecks(cfg, add, checks, inOpts);
  // 6. 悬空 `insert:` 键（W48 挂接 W46 的检出能力）：宿主 sanitize 补丁后常留只带键行、
  //    键下没有内容的条目，这类键会把后续同级条目并进自己的树里，是启动期疑难杂症的来源。
  //    只读检测，命中给 warn 并标可清理，实际摘除走 runDoctorFix。
  for (const [rootName, label] of [['profile', 'profile patch'], ['home', 'home patch']]) {
    const p = filePath(cfg, { root: rootName, rel: 'cordis.patch.yml' });
    try {
      if (!(await pathExists(p))) continue;
      const hits = findDanglingInserts(await fs.readFile(p, 'utf8'));
      if (hits.length === 0) continue;
      add('warn', 'dangling-insert', `dangling insert key (${label})`,
        `${hits.length} dangling insert key(s) at line(s) ${hits.map((h) => h.line).join(', ')} (${p})`,
        'dsh-undo.ps1 doctor -Fix removes them', { fixable: true });
    } catch { /* 读不到就不报，交给上面的 patch 检查项 */ }
  }
  // 汇总
  const levels = { ok: 0, warn: 0, err: 0 };
  for (const c of checks) levels[c.level] = (levels[c.level] ?? 0) + 1;
  return {
    ok: levels.err === 0,
    healthy: levels.err === 0 && levels.warn === 0,
    summary: { level: levels.err ? 'err' : levels.warn ? 'warn' : 'ok', ...levels },
    checks,
    counts: { total: snapshots.length, ...byKind },
    fixable: checks.filter((c) => c.fixable === true).length,
  };
}
// ── 启动预检（v0.4.8）：硬失败规则来自隔离实例实测 ──────────────────────
// 2026-09-15 用独立临时 home 做破坏式启动实验，结论是下列失败都发生在任何插件
// 挂载之前，进程内的启动自愈完全够不着，只能靠这份局外体检兜住：
//   1. profile 清单带 UTF-8 BOM：引导在 readProfileManifest 的 JSON.parse 处硬失败；
//   2. bundles 里有解析不到或未声明 dsh.bundle.patch 的包：dsh-app-boot 硬失败；
//   3. dsh.profile.patchReload 不是 live/startup：dsh-app-boot 硬失败；
//   4. profiles/node_modules 下 junction 悬空：产品树被移动或删除后最常见；
//   5. 同一个 patch 文件里 loader entry id 重复：duplicate loader entry id。
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
// junction 重指用文件头已有的 PLUGIN_ROOT（= 插件包根目录）

function hasBom(buf) {
  return buf.length >= 3 && buf[0] === UTF8_BOM[0] && buf[1] === UTF8_BOM[1] && buf[2] === UTF8_BOM[2];
}

/** $DSH_HOME/profiles 下的 profile 目录（跳过共享的 node_modules 与隐藏目录）。 */
async function profileDirs(cfg) {
  const base = join(rootDir(cfg, 'home'), 'profiles');
  const out = [];
  try {
    for (const e of await fs.readdir(base, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      out.push(join(base, e.name));
    }
  } catch { /* profiles 目录缺失：DSH 还没起过一次 */ }
  return out;
}

/**
 * 判断缩进树里的一行是不是 loader 条目（#47）。
 * 只有零缩进的顶层条目，以及顶层 `- insert:` 的直接子条目算。缩进更深的 `- id:` 属于
 * 某条目的 config 内部（如 llm-pi-ai 的 providers.*.models），删它等于删用户配置。
 */
function isLoaderRow(lines, row, byIdx) {
  if (!row) return false;
  if (row.parent === -1) return true;
  const parent = byIdx.get(row.parent);
  if (!parent || parent.indent !== 0) return false;
  return isInsertKeyLine(lines[parent.idx]);
}

/**
 * 解析 YAML patch 文本里的 list item，给出每个 item 的行区间、id 值与它是否位于
 * insert 之下。只认 `- key:` 形式的 loader 条目，够覆盖 cordis.patch.yml 的实际结构。
 * W54b：id 只认顶层 `- insert:` 的直接子条目。顶格条目（含 override 写法）不再登记 id，
 * 否则「顶格 override 与 insert 子条目同 id」会被误判成重复 loader 条目。
 */
function scanLoaderItems(text) {
  const lines = text.split('\n');
  const seq = seqLines(text);
  const byIdx = new Map(seq.map((r) => [r.idx, r]));
  const items = [];
  for (const row of seq) {
    const i = row.idx;
    const m = /^(\s*)-\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!isLoaderRow(lines, row, byIdx)) continue;
    const col = row.indent;
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === '') continue;
      if (indentOf(l) <= col) break;
      end = j;
    }
    const parentKey = row.parent === -1 ? null : 'insert';
    const raw = m[3].trim().replace(/\s+#.*$/, '').replace(/^['"]|['"]$/g, '');
    items.push({ key: m[2], value: raw, id: m[2] === 'id' && raw && parentKey === 'insert' ? raw : null, start: i, end, col, parentKey, inserted: parentKey === 'insert' });
  }
  return items;
}

/** 同一 patch 文件内重复的 loader entry id（保留最后一条，返回该删的条目）。 */
function duplicateLoaderItems(items) {
  const byId = new Map();
  for (const it of items) {
    if (!it.id) continue;
    const a = byId.get(it.id) ?? [];
    a.push(it);
    byId.set(it.id, a);
  }
  const out = [];
  for (const [id, list] of byId) {
    if (list.length < 2) continue;
    out.push({ id, list, drop: list.slice(0, -1), inserted: list.some((x) => x.inserted) });
  }
  return out;
}

/** 列出一层 node_modules 里的 junction / 符号链接（@scope 下钻一层）。 */
async function listLinks(root) {
  const out = [];
  const scan = async (dir, prefix) => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const abs = join(dir, e.name);
      if (e.isSymbolicLink()) {
        let target = null;
        try { target = await fs.readlink(abs); } catch { target = null; }
        if (target && !isAbsolute(target)) target = resolve(dir, target);
        out.push({ path: abs, name: prefix + e.name, target, ok: target ? await pathExists(target) : false });
      } else if (e.isDirectory() && e.name.startsWith('@')) {
        await scan(abs, `${prefix}${e.name}/`);
      }
    }
  };
  await scan(root, '');
  return out;
}

/** 删掉一个 junction（只删链接本体，不跟随目标）。 */
async function removeLink(p) {
  try { await fs.rmdir(p); return; }
  catch { /* 非目录或已不存在，退回 force 删除 */ }
  await fs.rm(p, { force: true });
}

/** 创建 junction（Windows 目录联接），非 Windows 退回 dir 符号链接。 */
async function makeLink(target, linkPath) {
  await fs.mkdir(dirname(linkPath), { recursive: true });
  await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

// ── W65（issue #49）：宿主内部包六态判定 ─────────────────────────────────────
// 旧判据是「未在 profile manifest 的 dependencies 里声明即报」，在健康机器上会把正常的
// 宿主装配读成事故（报告人 13 个包只声明 1 个）。新判据按来源与版本分六态（规划三 3.1）：
// artifact / declared / host-link / same-version 一律豁免，只有 shadow 报 err + fixable。
// 检出侧（preflightChecks）与修复侧（runDoctorFix）共用 classifyHostInternal，避免
// 「诊断不报、一按修复却把文件挪走」的错位。版本读不到按 shadow 处理，宁可报也不放行。
// 硬约束（3.3）：宿主版本只按三个来源读取，不得用 resolveToolsRequire() 解析目标包——
// 那条链路在污染机上正好先命中 profile 里的副本，等于拿副本和它自己比，判定恒等。

/** realpath 的安全版：路径不存在、权限不足、junction 解析失败一律返回 null。 */
async function realpathOrNull(p) {
  try { return await fs.realpath(p); } catch { return null; }
}

/** readlink 的安全版：不是链接、路径不存在、权限不足一律返回 null。
 *  issue #49 A 组：真实场景里 junction 目标可能先于宿主升级被移走，realpath 解析不到时
 *  仍要能读到链接文本，用于判定它指向宿主安装树。 */
async function readlinkOrNull(p) {
  try { return await fs.readlink(p); } catch { return null; }
}

/** 归一化 readlink 文本。Windows 上 Node 22 等版本会把 junction 目标读成
 *  `\\?\C:\...`（设备命名空间前缀），直接 resolve 后与宿主树根比对会失配，
 *  这里去掉前缀；UNC 形态 `\\?\UNC\server\share` 还原成 `\\server\share`。 */
function normalizeLinkText(text) {
  const s = String(text ?? '');
  if (s.startsWith('\\\\?\\UNC\\')) return `\\\\${s.slice(8)}`;
  if (s.startsWith('\\\\?\\')) return s.slice(4);
  return s;
}

/** 桌面产品树的三种宿主内部包落点，见 issue #49 A 组。
 *  app/dsh 是解包安装形态，app.asar/dsh 与 app.asar.unpacked/dsh 是 asar 形态。
 *  只用于链接文本的兜底判定，不参与 profile 实体目录的判定。 */
const DESKTOP_HOST_TREE_PREFIX_RE = /[\\/]resources[\\/](?:app[\\/]dsh|app\.asar[\\/]dsh|app\.asar\.unpacked[\\/]dsh)(?=[\\/]|$)/i;
function isDesktopHostTreePath(p) {
  return typeof p === 'string' && DESKTOP_HOST_TREE_PREFIX_RE.test(String(p));
}

const asarHeaders = new Map();
async function readAsarHeader(archive) {
  if (asarHeaders.has(archive)) return asarHeaders.get(archive);
  const pending = (async () => {
    const handle = await fs.open(archive, 'r');
    try {
      const prefix = Buffer.alloc(16);
      if ((await handle.read(prefix, 0, 16, 0)).bytesRead !== 16) throw new Error('short ASAR header');
      const jsonBytes = prefix.readUInt32LE(12);
      if (jsonBytes === 0 || jsonBytes > 64 * 1024 * 1024) throw new Error('invalid ASAR header');
      const json = Buffer.alloc(jsonBytes);
      if ((await handle.read(json, 0, jsonBytes, 16)).bytesRead !== jsonBytes) throw new Error('short ASAR metadata');
      return { tree: JSON.parse(json.toString('utf8')), dataOffset: 8 + prefix.readUInt32LE(4) };
    } finally { await handle.close(); }
  })();
  asarHeaders.set(archive, pending);
  try { return await pending; } catch (error) { asarHeaders.delete(archive); throw error; }
}

/** W124：普通 Node 读不到 Electron 归档内部；只按需读出目标包的元数据。 */
async function readAsarPkgVersion(file) {
  try {
    const match = /^(.*?\.asar)[\\/](.+)$/i.exec(file);
    if (!match) return null;
    const [, archive, internal] = match;
    const { tree, dataOffset } = await readAsarHeader(archive);
    const parts = internal.split(/[\\/]+/);
    let node = tree;
    for (const part of parts) { node = node?.files?.[part]; if (!node) return null; }
    let text;
    if (node.unpacked) {
      text = await fs.readFile(join(`${archive}.unpacked`, ...parts), 'utf8');
    } else {
      const size = Number(node.size), offset = Number(node.offset);
      if (!Number.isSafeInteger(size) || size < 0 || size > 8 * 1024 * 1024 || !Number.isSafeInteger(offset) || offset < 0) return null;
      const handle = await fs.open(archive, 'r');
      try {
        const data = Buffer.alloc(size);
        if ((await handle.read(data, 0, size, dataOffset + offset)).bytesRead !== size) return null;
        text = data.toString('utf8');
      } finally { await handle.close(); }
    }
    const pkg = JSON.parse(text.replace(/^\uFEFF/, ''));
    return typeof pkg?.version === 'string' && pkg.version ? pkg.version : null;
  } catch { return null; }
}

/** 读 package.json 的 version；文件缺失、JSON 坏、version 不是非空字符串都按读不到处理。
 *  W124：普通 Node 读不到 .asar 内部，ENOENT/EISDIR 时回落到归档读取。 */
async function readPkgVersion(file) {
  try {
    const pkg = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    return typeof pkg?.version === 'string' && pkg.version ? pkg.version : null;
  } catch { return readAsarPkgVersion(file); }
}

/**
 * 宿主树根集合（规划三 3.2）。返回 [{ dir, source, anchor }]：
 *  - anchor=true 是第 1、2 项（DSH_ROOT 产品树、installAnchorDir），只参与
 *    isUnderHostTree 的前缀比对；
 *  - anchor=false 是第 3 项（<install>/node_modules 与向上取到的 node_modules 根）与
 *    第 4 项（桌面产品树的 app.asar / app.asar.unpacked / app 三种候选），既参与比对，
 *    也供 readHostVersion 第 3 来源读版本。
 * 每一项先 pathExists，取不到就跳过；不猜路径、不外抛。
 */
async function hostTreeRoots() {
  const out = [];
  const seen = new Set();
  const push = async (dir, source, anchor) => {
    if (!dir) return;
    let abs;
    try { abs = resolve(dir); } catch { return; }
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    // W124：桌面树根是 <resources>/app.asar/dsh，目录不存在但 package.json 在归档里。
    // 判据放宽为「目录存在，或 package.json 能经 ASAR 读到」。
    if (!(await pathExists(abs)) && !(await readPkgVersion(join(abs, 'package.json')))) return;
    out.push({ dir: abs, source, anchor });
  };
  if (await isDshProductTree(DSH_ROOT)) await push(DSH_ROOT, 'install-anchor', true);
  const install = await installAnchorDir();
  if (install) {
    await push(install, 'install-anchor', true);
    // 3.2 第 3 项：包自己的 node_modules，以及由安装锚点向上取到的 node_modules 根
    // （本机安装锚点是 @deepseek-ai/dsh 包目录，向上取到的是 npm 的 node_modules）。
    await push(join(install, 'node_modules'), 'install-anchor', false);
    let cur = dirname(install);
    while (cur && cur !== dirname(cur)) {
      if (basename(cur) === 'node_modules') { await push(cur, 'install-anchor', false); break; }
      cur = dirname(cur);
    }
  }
  // 3.2 第 4 项：桌面产品树。<resources> 优先取 Electron 的 process.resourcesPath；
  // 普通 node 进程再从安装锚点 / execPath / DSH_ROOT 里找 `resources` 段。三个候选
  // 都试、存在才收：本机只有 app.asar.unpacked/dsh 存在，不能只写报告人那条
  // resources/app/dsh。与安装锚点是否解析成功无关，故放在 if (install) 之外。
  const resources = new Set();
  // W124：安装根的两个补充来源。值可能已经是 resources 目录本身，也可能是它上一级，两种都认。
  const discovered = [];
  if (process.env.DSH_INSTALL_DIR) discovered.push(process.env.DSH_INSTALL_DIR);
  try { discovered.push((await fs.readFile(join(DSH_HOME || join(homedir(), '.dsh'), 'undo', 'dsh-root.txt'), 'utf8')).trim()); } catch { /* 首次启动还没有记录 */ }
  for (const candidate of discovered) {
    if (!candidate) continue;
    const dir = basename(candidate).toLowerCase() === 'resources' ? candidate : join(candidate, 'resources');
    if (await pathExists(dir)) resources.add(dir);
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) resources.add(process.resourcesPath);
  for (const base of [install, dirname(process.execPath), DSH_ROOT]) {
    if (!base) continue;
    let parts;
    try { parts = resolve(base).split(sep); } catch { continue; }
    const idx = parts.map((x) => x.toLowerCase()).lastIndexOf('resources');
    if (idx > 0) resources.add(parts.slice(0, idx + 1).join(sep));
  }
  for (const r of resources) {
    for (const cand of [join(r, 'app.asar', 'dsh'), join(r, 'app.asar.unpacked', 'dsh'), join(r, 'app', 'dsh')]) {
      await push(cand, 'desktop-tree', false);
    }
  }
  return out;
}

/** 路径是否落在宿主安装树内（规划三 3.2）。逐个根做边界感知的前缀比对：
 * 两端都先 realpath（取不到时退回原路径），Windows 下大小写不敏感。
 * 注意文件系统根不做前缀比对，否则任何绝对路径都会命中。 */
async function isUnderHostTree(p) {
  if (!p) return false;
  // 候选与根都保留「原样」与「realpath」两种形态后再比。只比 realpath 会漏掉别名前缀：
  // macOS 的 /var 与 /private/var、Windows 的 8.3 短名与长名、以及悬空链接目标
  // （realpath 必定失败，只能用原样路径）。CI 的 Node 22 上正是这条差异让 W89 误判。
  const norm = (x) => {
    const abs = resolve(x);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  };
  const candidates = new Set([norm(p)]);
  const candReal = await realpathOrNull(p);
  if (candReal) candidates.add(norm(candReal));
  const roots = [];
  for (const r of await hostTreeRoots()) {
    roots.push(norm(r.dir));
    const rootReal = await realpathOrNull(r.dir);
    if (rootReal) roots.push(norm(rootReal));
  }
  for (const c of candidates) {
    for (const root of roots) {
      if (root === sep) continue;
      if (c === root || c.startsWith(root.endsWith(sep) ? root : root + sep)) return true;
    }
  }
  return false;
}

/**
 * 宿主版本（规划三 3.3）。按 D2 依次试三个来源，返回第一个读到的 { version, source }：
 *  1. <installAnchor>/node_modules/@deepseek-ai/<name>/package.json → install-anchor
 *  2. installAnchor 的 createRequire 解析 <full>/package.json → require-resolve
 *  3. 3.2 第 3、4 项根下先试 <root>/<full>，再试 <root>/node_modules/<full> → install-anchor / desktop-tree
 * 全读不到返回 { version: null, source: null }，由调用方按 shadow 兜底。
 */
async function readHostVersion(full) {
  const rel = full.split('/');
  const install = await installAnchorDir();
  if (install) {
    const v1 = await readPkgVersion(join(install, 'node_modules', ...rel, 'package.json'));
    if (v1) return { version: v1, source: 'install-anchor' };
    try {
      const req = createRequire(join(install, 'package.json'));
      const v2 = await readPkgVersion(req.resolve(`${full}/package.json`));
      if (v2) return { version: v2, source: 'require-resolve' };
    } catch { /* 本来源不可用，继续试下一个 */ }
  }
  for (const r of await hostTreeRoots()) {
    if (r.anchor) continue;  // 第 1、2 项只走上面的来源，第 3 来源不重复
    // W124：两种根形态并列试。宿主树根与向上找到的 node_modules 根本来就在不同层，
    // 只拼一层 node_modules 会让后者读成 node_modules/node_modules/<full>。
    for (const base of [r.dir, join(r.dir, 'node_modules')]) {
      const v = await readPkgVersion(join(base, ...rel, 'package.json'));
      if (v) return { version: v, source: r.source };
    }
  }
  return { version: null, source: null };
}

/**
 * 宿主内部包的六态判定（规划三 3.1）。顺序固定 artifact → declared → host-link →
 * same-version → shadow：先判链接再判版本，链接到宿主树的条目本来就不可能版本不一致，
 * 先判可以少读一次盘。version-unknown（宿主版本读不到或本地版本读不到）并入 shadow，
 * 由调用方在 detail 里标出读不到的是哪一侧。
 */
async function classifyHostInternal(dir, name, pkg) {
  if (/\.dsh-undo-bak(-\d+)?$/.test(name)) return { kind: 'artifact' };
  const full = `@deepseek-ai/${name}`;
  if (Object.prototype.hasOwnProperty.call(pkg?.dependencies ?? {}, full)) return { kind: 'declared' };
  const src = join(dir, 'node_modules', '@deepseek-ai', name);
  const linkTarget = await realpathOrNull(src);
  if (linkTarget && await isUnderHostTree(linkTarget)) return { kind: 'host-link', target: linkTarget, linkState: 'resolved' };
  // 目标不可解析（悬空链接、目标被移走、宿主升级后安装树搬家）时，改读链接文本再判一次。
  // 只放行两种：文本落在已识别的宿主树根内，或落在桌面产品树的三种结构前缀内。
  const rawLinkText = await readlinkOrNull(src);
  const linkText = rawLinkText === null ? null : normalizeLinkText(rawLinkText);
  if (linkText) {
    let absLink = null;
    try { absLink = resolve(dirname(src), linkText); } catch { absLink = null; }
    if (absLink) {
      if (await isUnderHostTree(absLink)) return { kind: 'host-link', target: absLink, linkState: 'unresolved' };
      if (isDesktopHostTreePath(absLink)) return { kind: 'host-link', target: absLink, linkState: 'structural' };
    }
  }
  const localVersion = await readPkgVersion(join(src, 'package.json'));
  const host = await readHostVersion(full);
  if (localVersion && host.version && localVersion === host.version) {
    return { kind: 'same-version', version: localVersion, source: host.source };
  }
  return {
    kind: 'shadow',
    localVersion,
    hostVersion: host.version,
    hostSource: host.source,
    linkTarget,
    linkText: linkText ?? null,
  };
}

/** 启动预检检查项（v0.4.8）：只读扫描，不改任何文件；可修复项标 fixable。
 *  inOpts.platform / inOpts.nodeVersion 仅用于测试注入（缺省取真实值）。 */
async function preflightChecks(cfg, add, checks, inOpts = {}) {
  const start = checks.length;
  const home = rootDir(cfg, 'home');
  const dirs = await profileDirs(cfg);

  // W34-1：win32 长路径风险。路径超 MAX_PATH 260 时资源管理器手删会失败/留残骸，
  // 提前告警给出实测长度与处置建议（清理一律走 tools/uninstall.mjs）。
  const platform = inOpts.platform ?? process.platform;
  const longest = longestSnapshotPath(cfg, home, dirs, platform);
  if (longest !== null && longest > 240) {
    add('warn', 'pre-long-path', 'snapshot path length',
      `longest expected snapshot path is ${longest} chars, close to the Windows MAX_PATH limit of 260`,
      'enable Windows long paths (LongPathsEnabled) or use a shorter user directory; for cleanup run tools/uninstall.mjs instead of Explorer');
  }

  // W34-2：Node 能力。undo_scan 的会话修复依赖 Node 22.15+，低于此值降级为只读提示。
  const nodeVersion = inOpts.nodeVersion ?? process.version;
  if (belowVersion(parseMajorMinor(nodeVersion), MIN_SCAN_NODE)) {
    add('warn', 'pre-node-capability', 'Node.js capability',
      `${nodeVersion} is below ${MIN_SCAN_NODE.join('.')}; undo_scan falls back to a read-only notice and cannot repair sessions`,
      `upgrade Node.js to ${MIN_SCAN_NODE.join('.')} or newer to enable session scan repair`);
  }

  // W43-2：桌面端运行中指引。桌面端在运行时会持有 profile 与补丁文件，此时改动可能被宿主
  // 覆盖，所以要在确凿探测到运行中时给出「先完全退出再重试」的指引。探测失败（unknown）与
  // 确定未运行都不产出检查项：前者是环境限制，后者无需提示，两者都不该变成噪声。
  if (dirs.some((d) => isDesktopProfile(cfg, d)) && (await desktopProcessState(inOpts)) === 'running') {
    add('warn', 'pre-desktop-running', 'desktop app running', t('doctor.desktopRunning'),
      'quit DeepSeek Harness completely, then retry');
  }

  // W59：桌面快捷方式失配（仅 Windows）。存在但指向别的目标时用户双击得到的是另一个实例，
  // 而旧口径只判文件存在，永远发现不了。ok===null（没有快捷方式）不报：用户删掉属正常。
  // 只由真实入口（undo_doctor 工具、doctor 命令、离线 WebUI、启动守卫）传入 desktopShortcut
  // 打开：冒烟测试里几十次 runDoctor 不该去读或改运行者真实桌面上的快捷方式。
  if (platform === 'win32' && inOpts.desktopShortcut === true) {
    const sc = await desktopShortcutAudit({ platform, desktopDir: inOpts.desktopDir ?? cfg.desktopDir });
    if (sc.checked && sc.ok === false) {
      add('warn', 'pre-desktop-shortcut', 'desktop shortcut', t('doctor.desktopShortcut', { path: sc.path, target: sc.actual?.target ?? '?', want: sc.expectedTarget }),
        t('doctor.desktopShortcutFix'), { fixable: true });
    }
  }

  let bundlesChecked = 0;
  let linksChecked = 0;
  // 清单里 link: 声明的依赖名：只有这些（以及自身插件）的软链才纳入悬空检查。
  const declaredLinks = new Set();
  if (dirs.length === 0) {
    add('warn', 'pre-profiles', 'profiles', `no profile directory under ${join(home, 'profiles')}`, 'start DSH once to create it');
  }
  for (const dir of dirs) {
    const name = basename(dir);
    const manifest = join(dir, 'package.json');
    let buf;
    try { buf = await fs.readFile(manifest); }
    catch { add('err', 'pre-manifest-missing', `profile ${name} manifest`, `missing (${manifest})`, 'restore this file from a snapshot'); continue; }
    if (hasBom(buf)) {
      add('err', 'pre-manifest-bom', `profile ${name} manifest`, `starts with a UTF-8 BOM, DSH aborts at JSON.parse before loading any plugin (${manifest})`, 'repair: strip the BOM (dsh-undo.ps1 doctor -Fix)', { fixable: true });
    }
    let pkg = null;
    try { pkg = JSON.parse((hasBom(buf) ? buf.subarray(3) : buf).toString('utf8')); }
    catch (e) { add('err', 'pre-manifest-json', `profile ${name} manifest`, `invalid JSON (${e?.message ?? e})`, 'restore this file from a snapshot'); continue; }
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
      add('err', 'pre-manifest-shape', `profile ${name} manifest`, 'must hold a JSON object', 'restore this file from a snapshot');
      continue;
    }
    const prof = pkg?.dsh?.profile;
    const bundles = prof?.bundles;
    if (bundles !== undefined && !Array.isArray(bundles)) {
      add('err', 'pre-bundles-type', `profile ${name} bundles`, 'dsh.profile.bundles must be an array', 'fix the manifest or restore it from a snapshot');
    } else {
      for (const b of bundles ?? []) {
        if (typeof b !== 'string') { add('err', 'pre-bundles-item', `profile ${name} bundles`, `non-string bundle entry: ${JSON.stringify(b)}`, 'remove that entry'); continue; }
        bundlesChecked++;
        const r = await bundleCheck(cfg, b, dir);
        if (r.ok) continue;
        // W48：桌面形态下宿主托管的官方核心 bundle 报 ok 档并说明来源，不进硬失败；
        // 名字不在核心名单里的照旧报 err，真缺失不会被这一档吞掉。
        if (r.hostManaged) {
          add('ok', 'pre-bundle-host', `bundle ${b}`, t('doctor.hostManaged', { name: b }), 'no action needed');
          continue;
        }
        add('err', 'pre-bundle', `bundle ${b}`, `${r.reason}, DSH aborts before loading any plugin`, 'run dsh-undo.ps1 safe-mode -Label on, then restart DSH');
      }
    }
    const reload = prof?.patchReload;
    if (reload !== undefined && reload !== 'live' && reload !== 'startup') {
      add('err', 'pre-patchreload', `profile ${name} patchReload`, `${JSON.stringify(reload)} is invalid, must be "live" or "startup"`, 'set that field back to "live"');
    }
    // W43-4：官方 sanitize 痕迹。桌面端启动失败时，官方恢复弹窗的第三项会把本插件移出
    // bundles 并把补丁文件改名留档，界面上没有恢复入口，用户看到的现象是「插件无声消失」。
    // 三要素齐全才报，标 fixable 交由 runDoctorFix 定点恢复；文案写明这不是自动回退用户
    // 的那次选择，要不要装回来由用户定。
    const sanitize4 = await sanitizeTrace(dir, pkg);
    if (sanitize4) {
      add('warn', 'pre-sanitize-trace', `profile ${name} bundle entry`,
        t('doctor.sanitizeTrace', { backup: sanitize4.backup }),
        t('doctor.sanitizeTraceFix', { backup: sanitize4.backup }), { fixable: true });
    }
    // W50：部分 sanitize（第二检出面）。bundles 已恢复、补丁内容却缺条目时，上面三要素都不
    // 成立，靠条目名级差集兜住。与上一条互不排斥：真机按各自条件独立判定。
    const partialW50 = await partialSanitizeTrace(dir);
    if (partialW50) {
      const names = [...partialW50.missingInserts, ...partialW50.missingKeys].join(', ');
      if (partialW50.level === 'warn') {
        add('warn', 'pre-partial-sanitize', `profile ${name} patch content`,
          t('doctor.partialSanitize', { backup: partialW50.backup, names }),
          t('doctor.partialSanitizeFix'), { fixable: true });
      } else {
        add('info', 'pre-partial-sanitize', `profile ${name} patch content`,
          t('doctor.partialSanitize', { backup: partialW50.backup, names }),
          t('doctor.partialSanitizeInfo'));
      }
    }
    // W65（issue #49）：宿主内部包判定。旧判据「未在 profile manifest 的 dependencies 里
    // 声明即报」在健康机器上把正常装配读成事故（报告人 13 个包只声明 1 个），本机共享树
    // 布局又完全静默；新判据按来源与版本分六态（规划三 3.1）：隔离物、已声明、链接指向
    // 宿主安装树、与宿主同版本一律豁免，只有版本不一致或版本读不到（version-unknown 并入
    // shadow）才报 err + fixable。pkg.dependencies 缺失时本段整段跳过（现行为，别改）；
    // 元凶归属继续写进 detail。
    const hostScope = join(dir, 'node_modules', '@deepseek-ai');
    if (pkg?.dependencies && typeof pkg.dependencies === 'object' && (await pathExists(hostScope))) {
      const declared = pkg.dependencies;
      let hostEntries = [];
      try { hostEntries = await fs.readdir(hostScope, { withFileTypes: true }); } catch { hostEntries = []; }
      for (const ent of hostEntries) {
        if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
        const cls = await classifyHostInternal(dir, ent.name, pkg);
        if (cls.kind !== 'shadow') continue;
        const full = `@deepseek-ai/${ent.name}`;
        // 元凶归属：谁在自己的 dependencies 里声明了它。读不到某插件的清单时按未判定处理，
        // 不影响本条报错（report 里写 ? 表示没判定出来）。
        const caused = [];
        for (const dep of Object.keys(declared)) {
          try {
            const dp = JSON.parse((await fs.readFile(join(dir, 'node_modules', ...dep.split('/'), 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
            if (dp?.dependencies && Object.prototype.hasOwnProperty.call(dp.dependencies, full)) caused.push(dep);
          } catch { /* 该依赖未平铺在本 profile 根：不参与归属判定 */ }
        }
        const plugin = caused.length ? caused.join(', ') : '?';
        // W89（issue #49 A 组）：条目是链接但没被豁免时，把链接文本一并写进详情，
        // 复测时能直接区分「目标在宿主树外」与「根集合漏收」。
        const linkNote = cls.linkText ? ' ' + t('doctor.hostInternalLink', { link: cls.linkText }) : '';
        add('err', 'pre-host-internal', `profile ${name} ${full}`,
          t('doctor.hostInternal', {
            name: full,
            path: join(hostScope, ent.name),
            plugin,
            local: cls.localVersion ?? '?',
            host: cls.hostVersion ?? '?',
            source: cls.hostSource ?? 'unreadable',
          }) + linkNote,
          t('doctor.hostInternalFix', { name: full, plugin }), { fixable: true });
      }
    }
    // W90（issue #49）：共享树 <home>/profiles/node_modules 的宿主内部包见本循环之后的独立段。
    for (const [dep, spec] of Object.entries(pkg?.dependencies ?? {})) {
      if (typeof spec !== 'string' || !spec.startsWith('link:')) continue;
      declaredLinks.add(dep);
      const target = resolve(dir, spec.slice(5));
      const rel = dep.split('/');
      // DSH 两种落点都算装好：profile 自己的 node_modules（实测 0.1.5-rc.2 装插件走这里）
      // 与 profiles/node_modules 共享树（bundles 装配走这里）。
      const candidates = [join(dir, 'node_modules', ...rel), join(home, 'profiles', 'node_modules', ...rel)];
      let linked = false;
      for (const p of candidates) if (await pathExists(p)) { linked = true; break; }
      // 这两类都不是启动硬失败（真正让 DSH 起不来的是 bundles 声明面，已由 pre-bundle
      // 报错），因此一律 warn：能正常启动的机器上不该出现红色误报（2026-09-15 实机校准）。
      if (!(await pathExists(target))) {
        if (!(bundles ?? []).includes(dep)) add('warn', 'pre-link-target', `link ${dep}`, `link target missing (${target}), the linked package was moved or deleted`, 'fix the link: path in the profile manifest, or restore the package');
      } else if (!linked) {
        add('warn', 'pre-link-missing', `link ${dep}`, `no junction at ${candidates[0]} or ${candidates[1]} (target ${target})`, 'repair: recreate the junction (dsh-undo.ps1 doctor -Fix)', { fixable: true });
      }
    }
  }
  // W90（issue #49）：共享树 <home>/profiles/node_modules 的宿主内部包。pnpm 把依赖装在这里，
  // profile 根的上一段检查看不到，这一层 2026-10-27 的回复里承诺过下一批次补上。
  // 共享树只报 warn 不做隔离改名：它是 pnpm 的装配产物，改名会破坏装配结构，正确处置是
  // 回来源插件的依赖里移除，而不是在这里动文件。
  const sharedScope = join(home, 'profiles', 'node_modules', '@deepseek-ai');
  if (await pathExists(sharedScope)) {
    let sharedEntries = [];
    try { sharedEntries = await fs.readdir(sharedScope, { withFileTypes: true }); } catch { sharedEntries = []; }
    for (const ent of sharedEntries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const cls = await classifyHostInternal(join(home, 'profiles'), ent.name, {});
      if (cls.kind !== 'shadow') continue;
      const full = `@deepseek-ai/${ent.name}`;
      add('warn', 'pre-shared-host-internal', `shared tree ${full}`,
        t('doctor.sharedHostInternal', {
          name: full,
          path: join(sharedScope, ent.name),
          local: cls.localVersion ?? '?',
          host: cls.hostVersion ?? '?',
          source: cls.hostSource ?? 'unreadable',
        }),
        t('doctor.sharedHostInternalFix', { name: full }));
    }
  }
  for (const p of [filePath(cfg, { root: 'profile', rel: 'cordis.patch.yml' }), filePath(cfg, { root: 'home', rel: 'cordis.patch.yml' })]) {
    let raw;
    try { raw = await fs.readFile(p); }
    catch { continue; }
    const label = `patch ${basename(dirname(p))}/cordis.patch.yml`;
    if (hasBom(raw)) add('warn', 'pre-patch-bom', label, `starts with a UTF-8 BOM (${p})`, 'repair: strip the BOM (dsh-undo.ps1 doctor -Fix)', { fixable: true });
    for (const d of duplicateLoaderItems(scanLoaderItems(raw.toString('utf8').replace(/^\uFEFF/, '')))) {
      const lines = d.list.map((x) => `line ${x.start + 1}`).join(', ');
      const why = d.inserted ? 'DSH aborts with "duplicate loader entry id"' : 'the last entry wins, the earlier ones are dead weight';
      add(d.inserted ? 'err' : 'warn', 'pre-loader-id', `loader entry id "${d.id}"`, `appears ${d.list.length} times in the same file (${lines}), ${why} (${p})`, 'repair: keep the last entry and drop the earlier ones (dsh-undo.ps1 doctor -Fix)', { fixable: true });
    }
  }
  for (const root of [join(home, 'node_modules'), join(home, 'profiles', 'node_modules')]) {
    const links = await listLinks(root);
    linksChecked += links.length;
    for (const l of links) {
      if (l.ok) continue;
      const self = l.name === 'dsh-undo-savepoint';
      // 包树里 DSH 自己的内部软链（@deepseek-ai/* 之类）不归预检管：它们在能正常启动
      // 的机器上也常年悬空，全量上报会把真正的问题淹没（2026-09-15 实机 16 条误报）。
      if (!self && !declaredLinks.has(l.name)) continue;
      add(self ? 'err' : 'warn', 'pre-link-dangling', `link ${l.name || basename(l.path)}`, `points at a missing target (${l.target ?? 'unreadable'}), ${l.path}`, self ? 'repair: re-point this junction at the installed plugin (dsh-undo.ps1 doctor -Fix)' : 'reinstall the linked package, or fix the link: path in the profile manifest', { fixable: self });
    }
  }
  const bs = await readBootState(cfg);
  // W116：本次启动自己的窗口内（同 pid 且 90 秒内）不报「上次启动未完成」。
  if (bs && bs.ok !== true && !bootIsCurrent(bs)) {
    const at = bs.startedAt ? new Date(bs.startedAt).toLocaleString() : 'unknown time';
    add('warn', 'pre-boot-state', 'last boot', `did not finish (started ${at}${bs.crashReason ? `, classified as ${bs.crashReason}` : ''}${bs.lastGoodAt ? `, last known-good ${new Date(bs.lastGoodAt).toLocaleString()}` : ''})`, 'undo the last change, or run dsh-undo.ps1 safe-mode -Label on');
  }
  if (bs && bs.ok !== true && !bootIsCurrent(bs) && !bs.crashReason && (await candidateLogs(cfg)).length === 0) {
    add('warn', 'pre-crash-attribution', 'crash attribution', 'no crash-log source found ($DSH_HOME/logs/*.log and $DSH_HOME/dsh.log are both absent on DSH 0.1.5-rc.2), so the crash cause cannot be classified', 'start DSH through a wrapper that captures stdout/stderr');
  }
  // #41 体检项：本机 vault 的「真值」条目含占位符 = 历史污染（0.4.x 入库无守卫）。
  // 守卫二会拒绝还原这些条目，此检查主动提示用户清理。只读扫描，不改任何文件。
  {
    const vDir = vaultDir(cfg);
    if (await pathExists(vDir)) {
      for (const ent of await fs.readdir(vDir)) {
        if (!ent.endsWith('.env')) continue;
        let raw;
        try { raw = await fs.readFile(join(vDir, ent), 'utf8'); } catch { continue; }
        if (raw.includes(REDACTED_PLACEHOLDER)) {
          add('warn', 'pre-vault-contamination', `vault entry ${ent}`, 'contains redaction placeholders (contaminated "true value" from a pre-0.5.0 incident, #41); affected snapshots will refuse to restore this file', `delete the contaminated entry: ${join(vDir, ent)} (content-addressed, safe to remove)`);
        }
      }
    }
  }
  const problems = checks.slice(start).filter((c) => c.level !== 'ok').length;
  if (problems === 0) {
    add('ok', 'pre-summary', 'boot preflight', `${dirs.length} profile(s), ${bundlesChecked} bundle(s), ${linksChecked} link(s) checked, no blocking problem found`);
  }
}

/**
 * 启动预检的可修复子集（v0.4.8）：先快照再动手，只做有实测依据的定点修复，
 * 覆盖 UTF-8 BOM、同文件重复 loader id、悬空 junction（插件自身与 link: 依赖）。
 */
async function runDoctorFix(cfg, inOpts = {}) {
  const home = rootDir(cfg, 'home');
  const before = await runDoctor(cfg, inOpts);
  const applied = [];
  const rec = (code, target, action, ok, error, extra) => applied.push({ code, target, action, ok: ok === true, error: error ? String(error?.message ?? error) : null, ...(extra ?? {}) });
  let snapshotId = null;
  try { snapshotId = (await createSnapshot(cfg, 'manual', 'doctor-fix-before')).id; }
  catch (e) { rec('snapshot', cfg.manualDir, 'pre-fix snapshot', false, e); }
  // W43-4：官方 sanitize 痕迹的恢复。按三要素检出后，把插件写回清单的
  // dsh.profile.bundles，并用最新的官方备份覆盖当前补丁文件。这一步排在补丁内容修复之前，
  // 恢复出来的内容随后照常过 BOM 与重复 loader id 的检查；当前补丁文件若还没有
  // .dsh-undo-bak 备份就先留一份，不覆盖更早的原件。
  // 恢复不等于自动撤销用户的那次选择（弹窗第三项本就是用户点出来的），报告里按
  // 「已按检出结果恢复」记，用户不想要时仍可用修前快照撤回去。
  for (const dir of await profileDirs(cfg)) {
    let pkg = null;
    try { pkg = JSON.parse((await fs.readFile(join(dir, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { continue; }
    const trace = await sanitizeTrace(dir, pkg);
    if (!trace) continue;
    const patch = join(dir, 'cordis.patch.yml');
    try {
      if ((await pathExists(patch)) && !(await pathExists(`${patch}.dsh-undo-bak`))) await fs.copyFile(patch, `${patch}.dsh-undo-bak`);
      await fs.copyFile(join(dir, trace.backup), patch);
      const prof = pkg.dsh?.profile ?? {};
      const bundles = Array.isArray(prof.bundles) ? prof.bundles : [];
      pkg.dsh = { ...(pkg.dsh ?? {}), profile: { ...prof, bundles: [...bundles, PLUGIN_NAME] } };
      await fs.writeFile(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      rec('pre-sanitize-trace', dir, `restored ${trace.backup} over cordis.patch.yml and put ${PLUGIN_NAME} back into dsh.profile.bundles (the previous patch was copied to cordis.patch.yml.dsh-undo-bak when no such backup existed)`, true);
    } catch (e) { rec('pre-sanitize-trace', patch, `restore ${trace.backup}`, false, e); }
  }
  // W50：部分 sanitize 的条目级搬回。#55 起只处理 warn 级检出（有缺失 insert 条目），
  // info 级（只有顶层键差异）只报告、不动文件；修复前再按条目 name 校验包是否还在装，
  // 已卸载插件的条目跳过并写进详情，避免从旧备份把幽灵挂载搬回来。
  // 恢复不等于自动撤销用户的那次选择，用户仍可用修前快照或 .dsh-undo-bak 回退。
  for (const dir of await profileDirs(cfg)) {
    try {
      const partial = await partialSanitizeTrace(dir);
      if (!partial || partial.level !== 'warn') continue;
      const patch = join(dir, 'cordis.patch.yml');
      let cur = '';
      try { cur = await fs.readFile(patch, 'utf8'); } catch { /* 当前补丁缺失：整份内容按缺失处理 */ }
      const bakText = await fs.readFile(join(dir, partial.backup), 'utf8');
      let pkg = null;
      try { pkg = JSON.parse((await fs.readFile(join(dir, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { /* 清单读不到：不做安装校验，维持旧行为 */ }
      const installed = pkg ? await installedPatchPackages(dir, home, pkg, bakText) : null;
      const merged = mergePatchEntries(cur, bakText, installed
        ? { allowEntry: (name) => installed.get(name) !== false }
        : {});
      const skipNames = merged.skipped.map((s) => s.name).join(', ');
      if (merged.moved === 0 && merged.skipped.length === 0) continue;
      if (merged.moved > 0) {
        if (cur !== '') {
          const bak = `${patch}.dsh-undo-bak`;
          if (!(await pathExists(bak))) await fs.copyFile(patch, bak);
        }
        await fs.writeFile(patch, merged.text, 'utf8');
      }
      const action = merged.moved > 0
        ? `moved ${merged.moved} missing entr${merged.moved === 1 ? 'y' : 'ies'} back from ${partial.backup} (entry-level merge, later writes kept; the previous patch was copied to cordis.patch.yml.dsh-undo-bak when no such backup existed and a patch file was there)`
          + (skipNames ? `; skipped ${merged.skipped.length} missing entr${merged.skipped.length === 1 ? 'y' : 'ies'} whose package is not installed: ${skipNames}` : '')
        : `left ${merged.skipped.length} missing entr${merged.skipped.length === 1 ? 'y' : 'ies'} in place because the package is not installed: ${skipNames}`;
      rec('pre-partial-sanitize', patch, action, true, null, { moved: merged.moved, skipped: merged.skipped });
    } catch (e) { rec('pre-partial-sanitize', join(dir, 'cordis.patch.yml'), 'merge the missing patch entries back', false, e); }
  }
  for (const dir of await profileDirs(cfg)) {
    const manifest = join(dir, 'package.json');
    try {
      const buf = await fs.readFile(manifest);
      if (!hasBom(buf)) continue;
      if (!(await pathExists(`${manifest}.dsh-undo-bak`))) await fs.copyFile(manifest, `${manifest}.dsh-undo-bak`);
      await fs.writeFile(manifest, buf.subarray(3));
      rec('pre-manifest-bom', manifest, 'stripped the UTF-8 BOM (backup: package.json.dsh-undo-bak)', true);
    } catch (e) { rec('pre-manifest-bom', manifest, 'strip the UTF-8 BOM', false, e); }
  }
  for (const p of [filePath(cfg, { root: 'profile', rel: 'cordis.patch.yml' }), filePath(cfg, { root: 'home', rel: 'cordis.patch.yml' })]) {
    try {
      if (!(await pathExists(p))) continue;
      const raw = await fs.readFile(p);
      let text = raw.toString('utf8');
      const stripped = hasBom(raw);
      if (stripped) text = text.replace(/^\uFEFF/, '');
      const dups = duplicateLoaderItems(scanLoaderItems(text));
      const kill = new Set();
      const fixLines = text.split('\n');
      const fixSeq = seqLines(text);
      const fixByIdx = new Map(fixSeq.map((r) => [r.idx, r]));
      let dropped = 0;
      let skipped = 0;
      for (const d of dups) for (const it of d.drop) {
        // #47 守卫：删除前再确认这一行确实是 loader 条目。宁可少修，不可误删。
        if (!isLoaderRow(fixLines, fixByIdx.get(it.start), fixByIdx)) { skipped += 1; continue; }
        for (let i = it.start; i <= it.end; i++) { kill.add(i); dropped++; }
      }
      if (!stripped && kill.size === 0) continue;
      const next = kill.size > 0 ? fixLines.filter((_, i) => !kill.has(i)).join('\n') : text;
      if (!(await pathExists(`${p}.dsh-undo-bak`))) await fs.copyFile(p, `${p}.dsh-undo-bak`);
      await fs.writeFile(p, next, 'utf8');
      const what = [
        stripped ? 'stripped the UTF-8 BOM' : null,
        kill.size > 0 ? `dropped ${dropped} duplicate loader line(s) from ${dups.length} duplicated id(s), the last entry of each id is kept` : null,
        skipped > 0 ? `skipped ${skipped} entry(ies) that are not loader entries` : null,
      ].filter(Boolean).join('; ');
      rec('pre-loader-id', p, `${what} (backup: cordis.patch.yml.dsh-undo-bak)`, true);
    } catch (e) { rec('pre-loader-id', p, 'repair the patch file', false, e); }
  }
  // W48：悬空 `insert:` 键清理（W46 的检出能力落在这里）。与上一步同样先留备份，
  // 但上一步可能已经写过同名备份，这里只在备份不存在时补一份，不覆盖更早的原件；
  // 判定与清理都在条目粒度上，注释行不动。
  for (const p of [filePath(cfg, { root: 'profile', rel: 'cordis.patch.yml' }), filePath(cfg, { root: 'home', rel: 'cordis.patch.yml' })]) {
    try {
      if (!(await pathExists(p))) continue;
      const hits = findDanglingInserts(await fs.readFile(p, 'utf8'));
      if (hits.length === 0) continue;
      const bak = `${p}.dsh-undo-bak`;
      if (!(await pathExists(bak))) await fs.copyFile(p, bak);
      const n = await cleanDanglingInserts(p);
      rec('dangling-insert', p, `removed ${n} dangling insert key(s) at line(s) ${hits.map((h) => h.line).join(', ')} (backup: cordis.patch.yml.dsh-undo-bak)`, true);
    } catch (e) { rec('dangling-insert', p, 'remove the dangling insert keys', false, e); }
  }
  for (const root of [join(home, 'node_modules'), join(home, 'profiles', 'node_modules')]) {
    for (const l of await listLinks(root)) {
      if (l.ok || l.name !== 'dsh-undo-savepoint') continue;
      try {
        await removeLink(l.path);
        await makeLink(PLUGIN_ROOT, l.path);
        rec('pre-link-dangling', l.path, `re-pointed at ${PLUGIN_ROOT}`, true);
      } catch (e) { rec('pre-link-dangling', l.path, `re-point at ${PLUGIN_ROOT}`, false, e); }
    }
  }
  for (const dir of await profileDirs(cfg)) {
    let pkg = null;
    try { pkg = JSON.parse((await fs.readFile(join(dir, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { continue; }
    for (const [dep, spec] of Object.entries(pkg?.dependencies ?? {})) {
      if (typeof spec !== 'string' || !spec.startsWith('link:')) continue;
      const target = resolve(dir, spec.slice(5));
      const rel = dep.split('/');
      const candidates = [join(dir, 'node_modules', ...rel), join(home, 'profiles', 'node_modules', ...rel)];
      let linked = false;
      for (const p of candidates) if (await pathExists(p)) { linked = true; break; }
      if (!(await pathExists(target)) || linked) continue;
      const linkPath = candidates[0];
      try {
        await removeLink(linkPath);
        await makeLink(target, linkPath);
        rec('pre-link-missing', linkPath, `recreated the junction to ${target}`, true);
      } catch (e) { rec('pre-link-missing', linkPath, `recreate the junction to ${target}`, false, e); }
    }
  }
  // W66：宿主内部包污染的隔离搬移。判据与检出侧同源（classifyHostInternal），只对
  // kind === 'shadow' 的条目改名加 .dsh-undo-bak 后缀；host-link / same-version / declared /
  // artifact 一律跳过——指向宿主安装树的链接绝不能被改名。同名隔离物已存在时加序号后缀，
  // 不覆盖更早的那份。不改 manifest、不卸载元凶插件，三步处置顺序写进文案：先停用或卸载
  // 声明该包的插件，再修依赖状态，再重启。只隔离不处置元凶时，插件管理器下一次安装在
  // profile 上重装会把它原样装回来（调查报告 5.2）。
  for (const dir of await profileDirs(cfg)) {
    let pkg = null;
    try { pkg = JSON.parse((await fs.readFile(join(dir, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { continue; }
    if (!pkg?.dependencies || typeof pkg.dependencies !== 'object') continue;
    const scopeFix = join(dir, 'node_modules', '@deepseek-ai');
    if (!(await pathExists(scopeFix))) continue;
    let entriesFix = [];
    try { entriesFix = await fs.readdir(scopeFix, { withFileTypes: true }); } catch { continue; }
    for (const ent of entriesFix) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const cls = await classifyHostInternal(dir, ent.name, pkg);
      if (cls.kind !== 'shadow') continue;
      const src = join(scopeFix, ent.name);
      let dst = `${src}.dsh-undo-bak`;
      let n = 1;
      while (await pathExists(dst)) { dst = `${src}.dsh-undo-bak-${n}`; n++; }
      try {
        await fs.rename(src, dst);
        rec('pre-host-internal', src, `renamed the stray host-internal package to ${basename(dst)} (steps: disable or uninstall the plugin that declares it, fix the dependency state, then restart DSH)`, true, null, { kind: cls.kind });
      } catch (e) { rec('pre-host-internal', src, `rename to ${basename(dst)}`, false, e, { kind: cls.kind }); }
    }
  }
  // W59：桌面快捷方式失配重写（仅 Windows）。目标一致的快捷方式不动，保留用户自定义图标；
  // 没有快捷方式时也不动手，交给插件加载时的创建逻辑。与检出侧同样只由真实入口打开。
  if (process.platform === 'win32' && inOpts.desktopShortcut === true) {
    const scFix = await desktopShortcutAudit({ desktopDir: cfg.desktopDir });
    if (scFix.checked && scFix.ok === false) {
      try {
        await writeDesktopShortcut(scFix.path, scFix.expectedTarget);
        rec('pre-desktop-shortcut', scFix.path, `re-pointed the desktop shortcut at ${scFix.expectedTarget}`, true);
      } catch (e) { rec('pre-desktop-shortcut', scFix.path, `re-point at ${scFix.expectedTarget}`, false, e); }
    }
  }
  const report = await runDoctor(cfg, inOpts);
  // 主报告用的合计：本次向补丁实际追加了多少条缺失条目（#55 要求不只留在 applied 明细里）。
  const patchEntriesMoved = applied.reduce((n, a) => n
    + (a.code === 'pre-partial-sanitize' && Number.isFinite(a.moved) ? a.moved : 0), 0);
  return {
    ok: report.ok,
    snapshotId,
    applied,
    fixed: applied.filter((a) => a.ok).length,
    failed: applied.filter((a) => !a.ok).length,
    patchEntriesMoved,
    before: { ok: before.ok, summary: before.summary, fixable: before.fixable },
    report,
  };
}

// ══ v0.5.0 W34：doctor 环境预检两项（长路径风险 + Node 能力）══════════════
// 两项都只读、只提示，不进 runDoctorFix：路径长度与 Node 安装都不是插件可代修的
// 范畴，与 0.5.0「主动发现、不越权动手」的边界一致。

/** undo_scan 的会话修复能力所需的最低 Node 主次版本（文案里的 22.15 即此值）。 */
const MIN_SCAN_NODE = [22, 15];

/** 解析版本串为 [major, minor]（无法解析返回 null）。 */
function parseMajorMinor(version) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** 比较 [major, minor] 是否低于阈值。 */
function belowVersion(mm, min) {
  if (!mm) return false; // 解析不出来就不报，避免误报
  return mm[0] < min[0] || (mm[0] === min[0] && mm[1] < min[1]);
}

/** win32 上快照文件的实测最长路径长度；非 win32 返回 null（不做该检查）。 */
function longestSnapshotPath(cfg, home, dirs, platform) {
  if (platform !== 'win32') return null;
  // 层级：home / profiles / <name> / node_modules / <pkg> 之外的快照树：
  // undo-snapshots[/<profile>]/<manual|auto>/<id>/ 再加一个 blob 文件名（40 字符 hex）
  const profileName = String(cfg?.profileName ?? 'web');
  const bases = [join(home, 'undo-snapshots'), join(home, 'undo-snapshots', profileName)];
  let longest = 0;
  for (const b of bases) {
    for (const sub of ['manual', 'auto']) {
      const p = join(b, sub, '20260919-210712-ffff', 'blobs', '0'.repeat(40));
      if (p.length > longest) longest = p.length;
    }
  }
  return longest;
}

// T-07：快照敏感文件明文审计（只读）。0.4.9 把 home 级 settings.yaml 纳入
// 脱敏之前的历史快照可能存有明文令牌；按敏感文件清单 + 秘密形态正则逐快照
// 检查，报告「哪个快照的哪个文件里有几处什么形态的疑似明文」。
const SECRET_SHAPES = [
  { kind: 'api-key', re: /\bsk-[A-Za-z0-9]{16,}/g },
  { kind: 'gh-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  // 通用键值形态：负向前瞻排除脱敏占位值（含 redact 字样，大小写不敏感）
  { kind: 'generic-secret', re: /\b(?:token|secret|password|api[_-]?key)\b['"]?\s*[:=]\s*['"]?(?![^\s'"]*redact)[^\s'"]{8,}/gi },
];
async function auditSnapshots(cfg) {
  const list = await listSnapshots(cfg);
  const findings = [];
  for (const snap of list) {
    for (const f of (snap.files ?? [])) {
      if (!SENSITIVE_DESTS.has(f.name)) continue;
      let text = '';
      try { text = await fs.readFile(join(snap._dir, f.name), 'utf8'); } catch { continue; }
      for (const shape of SECRET_SHAPES) {
        const hits = [...text.matchAll(shape.re)].length;
        if (hits > 0) findings.push({ snapshot: snap.id, time: snap.time, file: f.name, kind: shape.kind, count: hits });
      }
    }
  }
  return { ok: findings.length === 0, scanned: list.length, findings };
}

// F1 · 会话普查：浅层（代际分布/体积/零字节异常）+ 深层（结构分类，同 undo_scan 链）。
// 代际桶按 DSH 命名代独立计数（v1 不存在于 DSH 命名序列）。v4 为 0.2.0 的
// SESSION_FORMAT_VERSION，此前被 gen >= 3 并进 v3 桶，代际分布在用户侧不可辨（勘误 E64）。
// gen > 4 的未代并入 v4 桶，并由 higherGenerations 标注，为将来的 v5 留出不改结构的余量。
// 浅层不读文件内容，启动期安全；深层供升级报告与 doctor 使用，启动体检不调用。
// Node 无 zstd API 时深层保持 null。
async function sessionCensus(cfg, opts = {}) {
  // W125：可选埋点。只加读数，不改普查结果与返回结构。
  const wantTiming = opts.timing === true;
  const deep = opts.deep === true;
  const root = join(cfg.homeDir ?? DSH_HOME, 'sessions');
  const censusStart = performance.now();
  const paths = await walkSessionFiles(cfg);
  const walkMs = performance.now() - censusStart;
  const byGeneration = { v0: 0, v2: 0, v3: 0, v4: 0 };
  let higherGenerations = 0;
  const anomalous = [];
  let bytes = 0;
  // W122：逐文件 stat 改小并发池（32 路），把成百上千次等待压到几十轮，
  // 降低宿主事件循环饱和时每次 await 的排队放大（issue #59 实测每次约 5.7ms）。
  const sizes = new Array(paths.length).fill(0);
  const STAT_CONCURRENCY = 32;
  const statStart = performance.now(); // W125
  for (let i = 0; i < paths.length; i += STAT_CONCURRENCY) {
    const batch = paths.slice(i, i + STAT_CONCURRENCY);
    await Promise.all(batch.map(async (p, j) => {
      try { sizes[i + j] = (await fs.stat(p)).size; } catch { /* 文件消失即忽略 */ }
    }));
  }
  const statMs = performance.now() - statStart; // W125
  for (let idx = 0; idx < paths.length; idx++) {
    const p = paths[idx];
    const gen = parseSessionLogZstdName(basename(p))?.generation ?? -1;
    if (gen === 0) byGeneration.v0++;
    else if (gen === 2) byGeneration.v2++;
    else if (gen === 3) byGeneration.v3++;
    else if (gen >= 4) { byGeneration.v4++; if (gen > 4) higherGenerations++; }
    const size = sizes[idx];
    bytes += size;
    if (size === 0) anomalous.push({ path: p, reason: 'zero-byte session log' });
  }
  const out = { root, total: paths.length, byGeneration, higherGenerations, bytes, anomalous, deep: null };
  // W125：三项读数只在显式计时时附加；旧读者拿到的键集合不变。
  if (wantTiming) out.timing = { walkMs: Math.round(walkMs), statMs: Math.round(statMs), censusMs: Math.round(performance.now() - censusStart) };
  if (deep && paths.length > 0) {
    try { assertZstd(); } catch { return out; } // Node 无 zstd API：深层静默缺省
    let ok = 0, fixable = 0, corrupt = 0;
    for (const p of paths) {
      try {
        const a = analyzeSessionBytes(await fs.readFile(p));
        if (a.status === 'ok') ok++;
        else if (a.status === 'fixable') fixable++;
        else corrupt++;
      } catch { corrupt++; }
    }
    out.deep = { ok, fixable, corrupt };
  }
  return out;
}

// F1 · 磁盘占用：快照仓库 + 会话目录体积，与文件系统剩余空间。
// fs.statfs 为 Node 内置（18.15+ 三平台可用），不破零依赖约束。
async function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop();
    let entries = [];
    try { entries = await fs.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try { total += (await fs.stat(p)).size; } catch { /* 单文件失败跳过 */ }
      }
    }
  }
  return total;
}

// 探测链 manualDir → DSH_HOME：目录不存在或平台异常时逐级回退，全失败为 null，
// 调用方按可缺省处理（不因取不到剩余空间而失败）。
async function diskUsage(cfg, opts = {}) {
  const withSizes = opts.sizes === true;
  let storeBytes = null;
  let sessionsBytes = null;
  if (withSizes) {
    // W122：默认不遍历——storeBytes/sessionsBytes 除放进返回值外无消费点，启动路径上
    // 两次全库遍历纯浪费。只有显式要体积时才走，且按父目录去重（默认布局 manual/auto
    // 同父，避免同一批文件被遍历两遍、字节加两遍）。
    const roots = [...new Set([cfg.manualDir, cfg.autoDir].map((d) => dirname(d)))];
    storeBytes = (await Promise.all(roots.map(dirSize))).reduce((a, b) => a + b, 0);
    sessionsBytes = await dirSize(join(cfg.homeDir ?? DSH_HOME, 'sessions'));
  }
  let freeBytes = null;
  let usedPct = null;
  for (const probe of [cfg.manualDir, DSH_HOME]) {
    try {
      const st = await fs.statfs(probe);
      freeBytes = st.bavail * st.bsize;
      usedPct = st.blocks > 0 ? Math.round((1 - st.bavail / st.blocks) * 100) : null;
      break;
    } catch { /* 下一候选 */ }
  }
  return { storeBytes, sessionsBytes, freeBytes, usedPct };
}

// F1 · 补丁状态聚合：包装 patchVerify 为计数形态（applied/unmatched/reason）。
async function patchStatus(cfg) {
  try {
    const pv = await patchVerify(cfg);
    const missing = Array.isArray(pv?.missing) ? pv.missing.length : 0;
    const unmatched = typeof pv?.reason === 'string' && pv.reason.startsWith('unmatched:') ? 1 : 0;
    return { ok: pv?.ok === true && missing === 0, missing, unmatched, reason: pv?.reason ?? (pv?.ok === true ? 'ok' : 'unchecked') };
  } catch (error) {
    return { ok: false, missing: 0, unmatched: 0, reason: `error: ${String(error?.message ?? error)}` };
  }
}

// W125：扫描期事件循环滞后采样器。每 intervalMs 采样一次，记相邻回调的最大滞后。
// stop() 可重复调用并返回同一读数；定时器 unref，体检漏停时也不拖住进程退出。
function startLagSampler(intervalMs = 50) {
  let last = performance.now();
  let maxLagMs = 0;
  let stopped = false;
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - last - intervalMs;
    if (lag > maxLagMs) maxLagMs = lag;
    last = now;
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    stop() {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
        const now = performance.now();
        const lag = now - last - intervalMs;
        if (lag > maxLagMs) maxLagMs = lag;
      }
      return { maxLagMs: Math.round(maxLagMs) };
    },
  };
}

// F1 · 体检聚合：会话普查 + 快照覆盖 + 补丁状态 + 磁盘占用 → 一份报告。
// 静默策略：findings 为空 = 正常（调用方不输出任何东西）。
async function healthCheck(cfg, opts = {}) {
  // W125：分段计时只在 opts.timing===true 时附加，默认返回结构不变。
  const wantTiming = opts.timing === true;
  const totalStart = performance.now();
  let stageStart = performance.now();
  const sessions = await sessionCensus(cfg, { deep: opts.deep === true, timing: wantTiming });
  const censusMs = performance.now() - stageStart;
  // W122：默认不遍历快照库/会话目录；只有显式 sizes:true 才统计体积。
  stageStart = performance.now();
  const disk = await diskUsage(cfg, { sizes: opts.sizes === true });
  const diskMs = performance.now() - stageStart;
  stageStart = performance.now();
  const patches = await patchStatus(cfg);
  const patchMs = performance.now() - stageStart;
  stageStart = performance.now();
  const list = await listSnapshots(cfg);
  const listMs = performance.now() - stageStart;
  const now = Date.now();
  let lastSnapshotAt = null;
  for (const s of list) {
    const tms = Date.parse(s.time);
    if (!Number.isNaN(tms) && (lastSnapshotAt === null || tms > lastSnapshotAt)) lastSnapshotAt = tms;
  }
  const lastSnapshotAgeMin = lastSnapshotAt === null ? null : Math.round((now - lastSnapshotAt) / 60000);
  const findings = [];
  if (sessions.anomalous.length > 0) findings.push({ level: 'warn', code: 'session-anomaly', detail: `${sessions.anomalous.length} session log(s) anomalous; run undo_scan to inspect` });
  if (sessions.deep && sessions.deep.corrupt > 0) findings.push({ level: 'err', code: 'session-corrupt', detail: `${sessions.deep.corrupt} corrupt session file(s); run undo_scan quarantine=true` });
  if (list.length === 0) findings.push({ level: 'warn', code: 'snapshot-none', detail: 'no snapshots yet; create a baseline with undo_snapshot' });
  if (lastSnapshotAgeMin !== null && lastSnapshotAgeMin > 7 * 24 * 60) findings.push({ level: 'warn', code: 'snapshot-stale', detail: `last snapshot was ${Math.floor(lastSnapshotAgeMin / 1440)} day(s) ago` });
  // W110：最近一份快照有插件文件没采全（单文件超限被跳过，或整份超 5MB 被截断）。
  // 这份提示只针对最新一份：旧的缺项快照会被新快照自然盖过去，不必反复报。
  const latestSnap = list[0] ?? null;
  if (latestSnap) {
    const miss = snapshotMissingInfo(latestSnap);
    if (miss.count > 0 || miss.truncated) {
      findings.push({
        level: 'warn',
        code: 'snapshot-incomplete',
        detail: `latest snapshot ${latestSnap.id} is missing ${miss.count} file(s)${miss.truncated ? ' and was truncated (>5MB total)' : ''}`,
      });
    }
  }
  if (patches.missing > 0) findings.push({ level: 'warn', code: 'patch-missing', detail: `${patches.missing} tolerance patch target(s) missing (${patches.reason})` });
  if (patches.unmatched > 0) findings.push({ level: 'warn', code: 'patch-unmatched', detail: `tolerance patches do not match the current DSH build (${patches.reason})` });
  if (disk.usedPct !== null && disk.usedPct >= 95) findings.push({ level: 'err', code: 'disk-tight', detail: `disk usage ${disk.usedPct}%` });
  else if (disk.usedPct !== null && disk.usedPct >= 90) findings.push({ level: 'warn', code: 'disk-tight', detail: `disk usage ${disk.usedPct}%` });
  if (disk.freeBytes !== null && disk.freeBytes < 100 * 1024 * 1024) findings.push({ level: 'err', code: 'disk-low', detail: `only ${fmtBytes(disk.freeBytes)} free` });
  const report = {
    ts: new Date().toISOString(),
    sessions: { root: sessions.root, total: sessions.total, byGeneration: sessions.byGeneration, bytes: sessions.bytes, anomalous: sessions.anomalous.length, deep: sessions.deep },
    snapshots: { total: list.length, lastSnapshotAt: lastSnapshotAt === null ? null : new Date(lastSnapshotAt).toISOString(), lastSnapshotAgeMin, profiles: [...new Set(list.map((s) => s.profile).filter(Boolean))] },
    patches,
    disk,
    findings,
  };
  if (wantTiming) {
    report.timing = {
      totalMs: Math.round(performance.now() - totalStart),
      censusMs: Math.round(censusMs),
      diskMs: Math.round(diskMs),
      patchMs: Math.round(patchMs),
      listMs: Math.round(listMs),
      walkMs: sessions.timing?.walkMs ?? null,
      statMs: sessions.timing?.statMs ?? null,
    };
  }
  return report;
}

// W123：启动体检节流判定（纯函数，便于直接测试）。
// hours 非正数 = 每次启动都扫（默认 0，行为不变）；prevTs 缺失或不可解析时保守返回 true。
function shouldScanHealth(prevTs, now = Date.now(), hours = 0) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0) return true;
  const t = Date.parse(prevTs ?? '');
  if (!Number.isFinite(t)) return true;
  return (now - t) >= h * 3600 * 1000;
}

// ── F3 · DSH 升级护航：版本读取与状态机（持久化文件 <autoDir>/dsh-version.json）──
// 探测链：DSH_ROOT 产品树 package.json → resolveToolsRequire 解析 dsh 包 → null（静默不启用）。
// W43 决策点 3：本函数保持原样不动。两条取版本的路径失败都收敛成 null，调用方按「读不到版本」
// 跳过升级护航，绝不外抛；桌面端把产品树装进 app.asar（普通 node 解析不到归档内部）时也只是
// 护航静默，不会连带拖垮体检与启动。ASAR 内取版本的做法推迟到 W45 的人工桌面验收一并核实，
// 此处不预先加分支。
async function readDshVersion() {
  if (DSH_ROOT && (await isDshProductTree(DSH_ROOT))) {
    try {
      return JSON.parse(await fs.readFile(join(DSH_ROOT, 'package.json'), 'utf8')).version ?? null;
    } catch { return null; }
  }
  // W132：先走安装锚点探测（运行期登记的 profileContext.installAnchor、DSH_INSTALL_DIR、
  // resolveToolsRequire），读文件用 readPkgVersion，桌面 asar 布局下的 package.json 才读得到。
  // 以前这里只认 DSH_ROOT 与 resolveToolsRequire 两环，桌面宿主两者都拿不到，版本恒为 null。
  try {
    const anchor = await installAnchorDir();
    if (anchor) {
      const version = await readPkgVersion(join(anchor, 'package.json'));
      if (version) return version;
    }
  } catch { /* 继续走下一环 */ }
  try {
    const req = resolveToolsRequire();
    return req('@deepseek-ai/dsh/package.json').version ?? null;
  } catch { return null; }
}
async function readVersionState(cfg) {
  try { return JSON.parse(await fs.readFile(join(cfg.autoDir, 'dsh-version.json'), 'utf8')); } catch { return null; }
}
async function persistVersionState(cfg, state) {
  try {
    await fs.mkdir(cfg.autoDir, { recursive: true });
    await fs.writeFile(join(cfg.autoDir, 'dsh-version.json'), JSON.stringify(state, null, 2), 'utf8');
  } catch { /* 状态写失败不致命 */ }
}
// 纯函数：比对并给出决策，不改盘。changed = 有前值且与当前不同（首次记录不算升级）。
async function dshVersionGuard(cfg) {
  const current = await readDshVersion();
  const prev = await readVersionState(cfg);
  const now = new Date().toISOString();
  // W140：读取失败（null）只更新时间戳，不把上一次有效的版本记录与升级信息抹掉。
  if (current === null) {
    const state = prev && typeof prev === 'object'
      ? { ...prev, lastSeen: now }
      : { lastVersion: null, lastSeen: now, previousVersion: null, upgradedAt: null };
    return { current, previous: state.previousVersion ?? null, changed: false, state };
  }
  const hasPrev = prev?.lastVersion != null;
  const changed = hasPrev && prev.lastVersion !== current;
  const state = {
    ...(prev && typeof prev === 'object' ? prev : {}),
    lastVersion: current,
    lastSeen: now,
    previousVersion: changed ? prev.lastVersion : prev?.previousVersion ?? null,
    upgradedAt: changed ? now : prev?.upgradedAt ?? null,
  };
  // 新一轮升级时旧的 upgradedSnapshotId 不再适用，去掉它；由调用方在拍完保险快照后写入新的。
  if (changed) delete state.upgradedSnapshotId;
  return { current, previous: state.previousVersion, changed, state };
}

export {
  readBootState,
  writeBootState,
  classifyCrash,
  candidateLogs,
  readCrashLogTail,
  crashAdvice,
  // W111：崩溃现场记录与日志尾脱敏。冒烟测试直接调这三个钉住字段、裁剪与脱敏。
  readPluginVersion,
  redactLogText,
  appendCrashRecord,
  readCrashLog,
  isDshProductTree,
  matchPatchesInText,
  patchVerify,
  lastGoodSnapshot,
  readSafeModeState,
  homeFingerprint,
  bundleAnchors,
  bundleCheck,
  computeSafeBundles,
  safeModeStatus,
  safeModeSet,
  // W43：桌面端运行中探测（doctor 环境预检用）。冒烟测试直接导入本模块调用它钉住三态结果。
  desktopProcessState,
  // W43：子进程探测的超时上界（core.mjs 的快捷方式调用也从这里取）。
  SHORTCUT_TOOL_TIMEOUT,
  runDoctor,
  profileDirs,
  listLinks,
  removeLink,
  runDoctorFix,
  // W59：桌面快捷方式有效性（Windows）。审计返回 ok 三态，读回与比对助手一并导出，冒烟测试
  // 直接钉住「一致不改写、失配重写、doctor 检出」三条行为。
  desktopShortcutAudit,
  shortcutMatches,
  auditSnapshots,
  sessionCensus,
  diskUsage,
  patchStatus,
  healthCheck,
  // W125：采样器导出供冒烟直接钉住「忙循环期间能记到滞后」。
  startLagSampler,
  shouldScanHealth,
  readDshVersion,
  setHostInstallAnchor,
  dshVersionGuard,
  persistVersionState,
  // W65（issue #49）：宿主内部包六态判定。检出侧与修复侧共用同一份判据，冒烟测试
  // 可直接钉住各态判定、宿主树归属与宿主版本来源。
  classifyHostInternal,
  isUnderHostTree,
  readHostVersion,
  realpathOrNull,
  readlinkOrNull,
  normalizeLinkText,
  isDesktopHostTreePath,
  // W48：由 core.mjs 下沉到本模块的纯文本工具。core.mjs 从本模块导入后按原样
  // re-export，对外 API 面（undo 工具的 findDanglingInserts / cleanDanglingInserts）不变。
  splitItems,
  isDanglingInsertItem,
  findDanglingInserts,
  cleanDanglingInserts,
  // W50：部分 sanitize 的检出与条目级搬回。纯文本助手一并导出，离线脚本与冒烟测试可直接钉。
  partialSanitizeTrace,
  collectPatchEntryIds,
  mergePatchEntries,
};
