import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { contentHash } from "./parse.ts";
import { reviewLogPath } from "./review.ts";
import { templatesPath } from "./templates.ts";
import { toLocalIso } from "./store.ts";
import { maskSecret, patchSection, readSection } from "./config.ts";
import { createWebdavClient, WebdavError, type WebdavClient } from "./webdav.ts";

/**
 * 通用 WebDAV 备份。
 *
 * 设计要点：
 * - 本地 `data/notes` 永远是唯一真源，这里只读不写
 * - 云端 `latest/` 是增量镜像，`snapshots/<日期>/` 是每日全量，`monthly/<年-月>/` 永久归档
 * - 本地 manifest 记录"已上传的 hash"，内容没变时**一次请求都不发**
 * - 免费额度每 30 分钟 600 次请求 → 不逐次保存触发，靠 60 分钟定时 + 手动
 * - backup-001：请求按滚动 30 分钟窗口计数，到了额度（默认 550）就停下、记好进度，额度恢复后自动接着传；
 *   先传 latest/（最重要），快照和月度归档传一篇记一篇，中断后只补没传的。设计：2026-12-31-backup-request-budget-design.md
 */

/** 坚果云：免费版每 30 分钟 600 次、付费版 1500 次；默认留 50 次余量给测试连接、恢复读取 */
export const REQUEST_WINDOW_MS = 30 * 60_000;
export const DEFAULT_REQUEST_BUDGET = 550;

export type BackupConfig = {
  url: string;
  account: string;
  appPassword: string;
  remoteRoot: string;
  intervalMinutes: number;
  keepDays: number;
  /** 每 30 分钟最多发多少次 WebDAV 请求（backup-001） */
  requestBudget: number;
};

export type BackupConfigView = {
  url: string;
  account: string;
  passwordMasked: string;
  remoteRoot: string;
  intervalMinutes: number;
  keepDays: number;
  requestBudget: number;
  configured: boolean;
};

export type BackupStatus = {
  configured: boolean;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastAttemptAt: string | null;
  pending: number;
  nextRunAt: string | null;
  snapshots: number;
  keepDays: number;
  intervalMinutes: number;
  /** 最近 30 分钟用掉的请求数 / 额度（backup-001） */
  requestsUsed: number;
  requestBudget: number;
  /** 上次因为额度或限流停在半路：什么时候接着传（本地时间）；没有停在半路是 null */
  resumeAt: string | null;
};

export type SnapshotSummary = {
  day: string;
  files: number;
  bytes: number;
  monthly: boolean;
};

export type SnapshotFile = { path: string; bytes: number };

export type BackupResult = {
  ok: boolean;
  skipped: boolean;
  uploaded: number;
  removed: number;
  snapshotDay: string | null;
  tookMs: number;
  /** 这次因为额度用完或被服务器限流停在半路（backup-001）；进度已保存 */
  partial?: boolean;
  /** 停在半路时还剩多少个文件没传（latest + 快照 + 归档） */
  remaining?: number;
  /** 什么时候接着传 */
  resumeAt?: string | null;
  /** 停下的原因：BUDGET 本地额度用完，RATE_LIMIT 服务器说太频繁 */
  stopReason?: "BUDGET" | "RATE_LIMIT";
  /** 这次发了多少次请求 */
  requests?: number;
};

type Manifest = {
  version: 1;
  updatedAt: string;
  /** 远端指纹：换了账号/地址/根目录就必须重传全量，否则本地清单会谎报"云端已有" */
  remote: string;
  uploaded: Record<string, string>;
  /** complete: false = 这天的快照还没传完（backup-001 断点续传）；旧清单没有这个字段，当作传完了 */
  snapshots: Array<{ day: string; files: string[]; complete?: boolean }>;
  monthly: string[];
  /** 本月归档传了一部分时的进度（backup-001） */
  monthlyProgress?: { month: string; files: string[] };
};

type State = {
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  /** 最近 30 分钟内发出的 WebDAV 请求的时间（毫秒），重启后照样算（backup-001） */
  requests?: number[];
  /** 停在半路时什么时候接着传（毫秒） */
  resumeAt?: number | null;
};

const DEFAULTS = {
  url: "",
  remoteRoot: "study-notes",
  intervalMinutes: 60,
  keepDays: 14,
  requestBudget: DEFAULT_REQUEST_BUDGET,
};

const MANIFEST_NAME = "manifest.json";

function emptyManifest(): Manifest {
  return { version: 1, updatedAt: "", remote: "", uploaded: {}, snapshots: [], monthly: [] };
}

function remoteFingerprint(cfg: BackupConfig): string {
  return `${cfg.url.replace(/\/+$/, "")}|${cfg.account}|${cfg.remoteRoot}`;
}

function emptyState(): State {
  return { lastSuccessAt: null, lastAttemptAt: null, lastError: null };
}

function manifestFile(dataDir: string): string {
  return path.join(dataDir, "backup-manifest.json");
}

function stateFile(dataDir: string): string {
  return path.join(dataDir, "backup-state.json");
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// —— 配置 ——

export function loadBackupConfig(dataDir: string): BackupConfig | null {
  const raw = readSection<Partial<BackupConfig>>(dataDir, "backup");
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  const account = typeof raw.account === "string" ? raw.account.trim() : "";
  const appPassword = typeof raw.appPassword === "string" ? raw.appPassword : "";
  if (!url || !account || !appPassword) return null;
  return {
    url,
    account,
    appPassword,
    remoteRoot: (typeof raw.remoteRoot === "string" && raw.remoteRoot.trim()) || DEFAULTS.remoteRoot,
    intervalMinutes: clampInt(raw.intervalMinutes, DEFAULTS.intervalMinutes, 5, 1440),
    keepDays: clampInt(raw.keepDays, DEFAULTS.keepDays, 1, 3650),
    requestBudget: clampInt(raw.requestBudget, DEFAULTS.requestBudget, 20, 10_000),
  };
}

export function saveBackupConfig(
  dataDir: string,
  patch: Partial<BackupConfig> & { password?: string },
): BackupConfig | null {
  const current = readSection<Partial<BackupConfig>>(dataDir, "backup");
  const next: Partial<BackupConfig> = {
    url: patch.url ?? current.url ?? DEFAULTS.url,
    account: patch.account ?? current.account ?? "",
    remoteRoot: patch.remoteRoot ?? current.remoteRoot ?? DEFAULTS.remoteRoot,
    intervalMinutes: clampInt(patch.intervalMinutes ?? current.intervalMinutes, DEFAULTS.intervalMinutes, 5, 1440),
    keepDays: clampInt(patch.keepDays ?? current.keepDays, DEFAULTS.keepDays, 1, 3650),
    requestBudget: clampInt(patch.requestBudget ?? current.requestBudget, DEFAULTS.requestBudget, 20, 10_000),
  };
  // 空密码 = 不改（前端只会回传掩码串，不能把真密码覆盖掉）
  const password = typeof patch.password === "string" && patch.password ? patch.password : current.appPassword;
  if (password) next.appPassword = password;
  patchSection(dataDir, "backup", next);
  return loadBackupConfig(dataDir);
}

export function maskBackupConfig(cfg: BackupConfig | null): BackupConfigView {
  return {
    url: cfg?.url ?? DEFAULTS.url,
    account: cfg?.account ?? "",
    passwordMasked: cfg ? maskSecret(cfg.appPassword) : "",
    remoteRoot: cfg?.remoteRoot ?? DEFAULTS.remoteRoot,
    intervalMinutes: cfg?.intervalMinutes ?? DEFAULTS.intervalMinutes,
    keepDays: cfg?.keepDays ?? DEFAULTS.keepDays,
    requestBudget: cfg?.requestBudget ?? DEFAULTS.requestBudget,
    configured: Boolean(cfg),
  };
}

// —— 扫描本地笔记 ——

/** binary：图片附件（media-001），只进 latest/，不进每日快照和每月归档 */
type LocalFile = { relPath: string; abs: string; hash: string; bytes: number; binary: boolean };

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg)$/i;

/** 读出要上传的内容：笔记按文字，图片按二进制 */
function readForUpload(file: LocalFile): string | Buffer {
  return file.binary ? fs.readFileSync(file.abs) : fs.readFileSync(file.abs, "utf8");
}

/** 复习记录（srs-001）在云端的位置：和笔记放在一起，跟着 latest / 快照 / 月度归档 */
export const REVIEW_BACKUP_PATH = "_review/log.jsonl";

/** 笔记模板（tpl-001）在云端的位置：不含密钥，跟笔记一起备份（config.json 有密钥，不传） */
export const TEMPLATES_BACKUP_PATH = "_templates/templates.json";

/** 要备份的文件：笔记、图片，再加上知识简卡的复习日志、笔记模板 */
export function scanBackupFiles(notesRoot: string, dataDir: string): LocalFile[] {
  return scanForBackup(notesRoot, dataDir).files;
}

/**
 * unreadable：存在但这次读不出来的文件 / 文件夹的相对路径（被别的程序锁住、没权限、盘掉线；整个笔记库读不出来时是空串）。
 * 它们不在 files 里，但绝不能当成「本地删掉了」去删云端那份——那可能正是仅剩的一份（data-002）。
 */
type BackupScan = { files: LocalFile[]; unreadable: string[] };

/** 扫描途中刚好被删掉的，才算真的没有了 */
function isGone(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** 云端的这一份，对应的本地文件这次没读出来（自己读不出来，或在读不出来的文件夹里） */
function isUnreadable(scan: BackupScan, relPath: string): boolean {
  return scan.unreadable.some((item) =>
    item === ""
      ? relPath !== REVIEW_BACKUP_PATH && relPath !== TEMPLATES_BACKUP_PATH
      : relPath === item || relPath.startsWith(`${item}/`),
  );
}

function describeUnreadable(unreadable: string[]): string {
  if (unreadable.includes("")) return "笔记文件夹读不出来，这次没有备份笔记；云端已有的备份没有动";
  const names = unreadable.slice(0, 3).join("、");
  const more = unreadable.length > 3 ? ` 等 ${unreadable.length} 处` : "";
  return `${names}${more}读不出来（可能正被别的程序占用），这次没有备份；云端已有的备份没有动，其余已备份好`;
}

function scanForBackup(notesRoot: string, dataDir: string): BackupScan {
  const { files, unreadable } = scanTree(notesRoot);
  const extras: Array<[string, string]> = [
    [REVIEW_BACKUP_PATH, reviewLogPath(dataDir)],
    [TEMPLATES_BACKUP_PATH, templatesPath(dataDir)],
  ];
  for (const [relPath, abs] of extras) {
    try {
      const raw = fs.readFileSync(abs, "utf8");
      files.push({ relPath, abs, hash: contentHash(raw), bytes: Buffer.byteLength(raw, "utf8"), binary: false });
    } catch (err) {
      // 还没复习过 / 没改过模板：没有这个文件
      if (!isGone(err)) unreadable.push(relPath);
    }
  }
  return { files, unreadable };
}

export function scanNotes(notesRoot: string): LocalFile[] {
  return scanTree(notesRoot).files;
}

function scanTree(notesRoot: string): BackupScan {
  const out: LocalFile[] = [];
  const unreadable: string[] = [];
  const relOf = (full: string): string => path.relative(notesRoot, full).split(path.sep).join("/");
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // 笔记库的根目录本来一定在：连它都找不到，是盘掉线了，不是笔记全删了
      if (dir === notesRoot || !isGone(err)) unreadable.push(relOf(dir));
      return;
    }
    for (const entry of entries) {
      // 跳过隐藏文件/目录（.gitkeep、.trash、.history 都不会被扫到）
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        try {
          const raw = fs.readFileSync(full, "utf8");
          out.push({
            relPath: relOf(full),
            abs: full,
            hash: contentHash(raw),
            bytes: Buffer.byteLength(raw, "utf8"),
            binary: false,
          });
        } catch (err) {
          // 单个文件读失败不影响整次备份
          if (!isGone(err)) unreadable.push(relOf(full));
        }
      } else if (entry.isFile() && IMAGE_FILE.test(entry.name)) {
        try {
          const data = fs.readFileSync(full);
          out.push({
            relPath: relOf(full),
            abs: full,
            hash: createHash("sha256").update(data).digest("hex"),
            bytes: data.length,
            binary: true,
          });
        } catch (err) {
          // 单个文件读失败不影响整次备份
          if (!isGone(err)) unreadable.push(relOf(full));
        }
      }
    }
  };
  walk(notesRoot);
  return { files: out.sort((a, b) => a.relPath.localeCompare(b.relPath)), unreadable };
}

// —— 服务 ——

export type BackupDeps = {
  dataDir: string;
  notesRoot: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** 每次自动检查的最小间隔（毫秒），默认 60s，测试里会调小 */
  tickMs?: number;
};

export type BackupService = {
  status(): BackupStatus;
  pendingCount(): number;
  run(): Promise<BackupResult>;
  /** 定时器调用：到点才真正备份，返回是否真的跑了 */
  autoRun(): Promise<BackupResult | null>;
  test(): Promise<void>;
  listSnapshots(): SnapshotSummary[];
  snapshotFiles(day: string): SnapshotFile[];
  readSnapshotFile(day: string, relPath: string): Promise<string | null>;
  invalidate(): void;
};

/** 最近 30 分钟内的请求时间（去掉更早的） */
function recentRequests(st: State, nowMs: number): number[] {
  return (st.requests ?? []).filter((at) => typeof at === "number" && nowMs - at < REQUEST_WINDOW_MS);
}

export function createBackupService(deps: BackupDeps): BackupService {
  const baseFetch = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());

  /**
   * 计数的 fetch（backup-001）：每发一次 WebDAV 请求记一笔时间。enforce 时，最近 30 分钟已经到额度就不发，
   * 抛 BUDGET。测试连接、恢复读取只记不拦（用户点的，额度里留了余量）。
   */
  function meteredFetch(budget: number, enforce: boolean): { fetchImpl: typeof fetch; used: () => number; save: () => void } {
    const st = state();
    let times = recentRequests(st, now().getTime());
    let sent = 0;
    const impl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const at = now().getTime();
      times = times.filter((t) => at - t < REQUEST_WINDOW_MS);
      if (enforce && times.length >= budget) {
        throw new WebdavError("BUDGET", `这 30 分钟的请求额度（${budget} 次）用完了`);
      }
      times.push(at);
      sent += 1;
      return baseFetch(input, init);
    }) as typeof fetch;
    return {
      fetchImpl: impl,
      used: () => sent,
      save: () => {
        const latest = state();
        latest.requests = times;
        writeJson(stateFile(deps.dataDir), latest);
      },
    };
  }
  let running: Promise<BackupResult> | null = null;
  let lastAutoAttempt = 0;

  const manifest = (): Manifest => readJson(manifestFile(deps.dataDir), emptyManifest());
  const state = (): State => readJson(stateFile(deps.dataDir), emptyState());

  /** 测试连接、恢复读取用：计数但不拦 */
  function client(): { webdav: WebdavClient; save: () => void } {
    const cfg = loadBackupConfig(deps.dataDir);
    if (!cfg) throw new BackupError("未配置 WebDAV 地址、账号与应用密码", "UNCONFIGURED", 400);
    const meter = meteredFetch(cfg.requestBudget, false);
    return {
      webdav: createWebdavClient(
        { url: cfg.url, account: cfg.account, appPassword: cfg.appPassword, remoteRoot: cfg.remoteRoot },
        meter.fetchImpl,
      ),
      save: meter.save,
    };
  }

  function pendingCount(): number {
    const m = manifest();
    const scan = scanForBackup(deps.notesRoot, deps.dataDir);
    const present = new Set(scan.files.map((file) => file.relPath));
    const changed = scan.files.filter((file) => m.uploaded[file.relPath] !== file.hash).length;
    const deleted = Object.keys(m.uploaded).filter((relPath) => !present.has(relPath) && !isUnreadable(scan, relPath)).length;
    return changed + deleted;
  }

  function status(): BackupStatus {
    const cfg = loadBackupConfig(deps.dataDir);
    const st = state();
    const m = manifest();
    let nextRunAt: string | null = null;
    if (cfg) {
      const base = st.lastAttemptAt ? new Date(st.lastAttemptAt) : now();
      const next = new Date(base.getTime() + cfg.intervalMinutes * 60_000);
      nextRunAt = toLocalIso(st.resumeAt ? new Date(st.resumeAt) : next);
    }
    return {
      configured: Boolean(cfg),
      lastSuccessAt: st.lastSuccessAt,
      lastError: st.lastError,
      lastAttemptAt: st.lastAttemptAt,
      pending: cfg ? pendingCount() : 0,
      nextRunAt,
      snapshots: m.snapshots.filter((entry) => entry.complete !== false).length,
      keepDays: cfg?.keepDays ?? DEFAULTS.keepDays,
      intervalMinutes: cfg?.intervalMinutes ?? DEFAULTS.intervalMinutes,
      requestsUsed: recentRequests(st, now().getTime()).length,
      requestBudget: cfg?.requestBudget ?? DEFAULTS.requestBudget,
      resumeAt: st.resumeAt ? toLocalIso(new Date(st.resumeAt)) : null,
    };
  }

  function dayCutoff(keepDays: number): string {
    const cutoff = new Date(now().getTime() - keepDays * 86_400_000);
    return toLocalIso(cutoff).slice(0, 10);
  }

  async function doRun(): Promise<BackupResult> {
    const started = Date.now();
    const cfg = loadBackupConfig(deps.dataDir);
    if (!cfg) throw new BackupError("未配置 WebDAV 地址、账号与应用密码", "UNCONFIGURED", 400);

    const meter = meteredFetch(cfg.requestBudget, true);
    const webdav = createWebdavClient(
      { url: cfg.url, account: cfg.account, appPassword: cfg.appPassword, remoteRoot: cfg.remoteRoot },
      meter.fetchImpl,
    );
    const m = manifest();
    // 换了远端（账号/地址/根目录）：本地清单不再可信，按首次备份重来
    if (m.remote !== remoteFingerprint(cfg)) {
      m.remote = remoteFingerprint(cfg);
      m.uploaded = {};
      m.snapshots = [];
      m.monthly = [];
      delete m.monthlyProgress;
    }
    const scan = scanForBackup(deps.notesRoot, deps.dataDir);
    const files = scan.files;
    // 有读不出来的（data-002）：其余照常备份，备份完在状态里说明
    const warning = scan.unreadable.length > 0 ? describeUnreadable(scan.unreadable) : null;
    const today = toLocalIso(now()).slice(0, 10);
    const month = today.slice(0, 7);

    const byPath = new Map(files.map((file) => [file.relPath, file]));
    const changed = files.filter((file) => m.uploaded[file.relPath] !== file.hash);
    const deletedPaths = (): string[] =>
      Object.keys(m.uploaded).filter((relPath) => !byPath.has(relPath) && !isUnreadable(scan, relPath));
    const deleted = deletedPaths();
    const notes = files.filter((file) => !file.binary);
    const existingToday = m.snapshots.find((entry) => entry.day === today);
    // 快照里缺的（拍快照时读不出来、或传到一半停了）：内容没变也要补进去
    const missingToday = (entry: { files: string[] } | undefined): LocalFile[] => {
      const have = new Set(entry?.files ?? []);
      return notes.filter((file) => !have.has(file.relPath));
    };
    const todayDone =
      existingToday !== undefined && existingToday.complete !== false && missingToday(existingToday).length === 0;
    // 归档要完整：有读不出来的就等下次，这次不传也不算没做完
    const monthPending = !m.monthly.includes(month) && scan.unreadable.length === 0;

    const st = state();
    st.lastAttemptAt = toLocalIso(now());
    writeJson(stateFile(deps.dataDir), st);

    if (scan.unreadable.includes("")) {
      // 什么都没读到：别拍一份空快照，更不能把空的当成这个月的永久归档
      st.lastError = warning;
      st.resumeAt = null;
      writeJson(stateFile(deps.dataDir), st);
      throw new BackupError(warning ?? "", "NOTES_UNREADABLE", 500);
    }

    if (changed.length === 0 && deleted.length === 0 && todayDone && !monthPending) {
      const skipped: BackupResult = {
        ok: true,
        skipped: true,
        uploaded: 0,
        removed: 0,
        snapshotDay: today,
        tookMs: Date.now() - started,
      };
      st.lastSuccessAt = toLocalIso(now());
      st.lastError = warning;
      st.resumeAt = null;
      writeJson(stateFile(deps.dataDir), st);
      return skipped;
    }

    let uploaded = 0;
    let removed = 0;
    // 当天快照：今天第一次备份时开一条「没传完」的记录，传一篇记一篇（backup-001 断点续传）
    let todayEntry = existingToday;
    const remainingCount = (): number => {
      const latestLeft = files.filter((file) => m.uploaded[file.relPath] !== file.hash).length;
      const deletesLeft = deletedPaths().length;
      const snapLeft = missingToday(todayEntry).length;
      const monthFiles = new Set(m.monthlyProgress?.month === month ? m.monthlyProgress.files : []);
      const monthLeft =
        !monthPending || m.monthly.includes(month) ? 0 : notes.filter((file) => !monthFiles.has(file.relPath)).length;
      return latestLeft + deletesLeft + snapLeft + monthLeft;
    };

    try {
      await webdav.ensureDir("latest");
      // 1. latest/ 最先传：这是最重要的一份
      for (const file of changed) {
        await webdav.put(`latest/${file.relPath}`, readForUpload(file));
        m.uploaded[file.relPath] = file.hash;
        uploaded += 1;
      }
      for (const relPath of deleted) {
        await webdav.remove(`latest/${relPath}`);
        delete m.uploaded[relPath];
        removed += 1;
      }

      // 2. 当天快照：每天第一次备份时全量传，传一篇记一篇。开了头之后已有的保持当天首次备份时的样子，
      //    缺的随时补进去：当天新增的（上午新建、下午写坏也能恢复）、拍的时候读不出来的、上次传到一半的。
      //    图片文件名带内容指纹、不会再变：只放 latest/，不进快照
      if (!todayEntry) {
        todayEntry = { day: today, files: [], complete: false };
        m.snapshots.push(todayEntry);
      }
      for (const file of missingToday(todayEntry)) {
        await webdav.put(`snapshots/${today}/${file.relPath}`, readForUpload(file));
        todayEntry.files.push(file.relPath);
      }
      todayEntry.complete = true;

      // 3. 每月第一次备份：永久归档，同样传一篇记一篇
      if (monthPending) {
        if (m.monthlyProgress?.month !== month) m.monthlyProgress = { month, files: [] };
        const progress = m.monthlyProgress;
        const done = new Set(progress.files);
        for (const file of notes) {
          if (done.has(file.relPath)) continue;
          await webdav.put(`monthly/${month}/${file.relPath}`, fs.readFileSync(file.abs, "utf8"));
          progress.files.push(file.relPath);
          done.add(file.relPath);
        }
        m.monthly.push(month);
        delete m.monthlyProgress;
      }

      // 4. 清理过期的日快照（月度归档不动）。额度用完就留到下次，清单里的条目不先删
      const cutoff = dayCutoff(cfg.keepDays);
      for (const entry of m.snapshots.filter((item) => item.day < cutoff)) {
        for (const relPath of [...entry.files]) {
          try {
            await webdav.remove(`snapshots/${entry.day}/${relPath}`);
          } catch (err) {
            if (err instanceof WebdavError && (err.code === "BUDGET" || err.code === "RATE_LIMIT")) throw err;
            // 其他清理失败不影响这次备份的结论；没删掉的留在清单里，下次再试（data-002）
            continue;
          }
          entry.files = entry.files.filter((item) => item !== relPath);
        }
        if (entry.files.length === 0) m.snapshots = m.snapshots.filter((item) => item !== entry);
      }

      m.updatedAt = toLocalIso(now());
      await webdav.put(MANIFEST_NAME, JSON.stringify(m, null, 2));
      writeJson(manifestFile(deps.dataDir), m);
      meter.save();

      const done = state();
      done.lastSuccessAt = toLocalIso(now());
      done.lastError = warning;
      done.lastAttemptAt = done.lastSuccessAt;
      done.resumeAt = null;
      writeJson(stateFile(deps.dataDir), done);

      return {
        ok: true,
        skipped: false,
        uploaded,
        removed,
        snapshotDay: today,
        tookMs: Date.now() - started,
        requests: meter.used(),
      };
    } catch (err) {
      // 已成功的部分写回，避免下次重复上传
      writeJson(manifestFile(deps.dataDir), m);
      meter.save();
      const after = state();
      // 额度用完 / 服务器限流：不算失败，记好什么时候接着传（backup-001）
      if (err instanceof WebdavError && (err.code === "BUDGET" || err.code === "RATE_LIMIT")) {
        const nowMs = now().getTime();
        const window = recentRequests(after, nowMs);
        const resumeAt =
          err.code === "BUDGET" && window.length > 0 ? Math.min(...window) + REQUEST_WINDOW_MS : nowMs + REQUEST_WINDOW_MS;
        after.resumeAt = resumeAt;
        after.lastError = warning;
        writeJson(stateFile(deps.dataDir), after);
        return {
          ok: true,
          skipped: false,
          uploaded,
          removed,
          snapshotDay: today,
          tookMs: Date.now() - started,
          partial: true,
          remaining: remainingCount(),
          resumeAt: toLocalIso(new Date(resumeAt)),
          stopReason: err.code === "BUDGET" ? "BUDGET" : "RATE_LIMIT",
          requests: meter.used(),
        };
      }
      after.lastError = err instanceof Error ? err.message : String(err);
      writeJson(stateFile(deps.dataDir), after);
      throw err;
    }
  }

  function run(): Promise<BackupResult> {
    // 单飞：定时与手动撞在一起时共用一个在跑的 Promise
    if (running) return running;
    running = doRun().finally(() => {
      running = null;
    });
    return running;
  }

  async function autoRun(): Promise<BackupResult | null> {
    const cfg = loadBackupConfig(deps.dataDir);
    if (!cfg) return null;
    const st = state();
    const nowMs = now().getTime();
    if (st.resumeAt) {
      // 上次停在半路（backup-001）：额度恢复了就接着传，不等满一个备份间隔
      if (nowMs < st.resumeAt) return null;
    } else {
      const base = st.lastAttemptAt ? new Date(st.lastAttemptAt).getTime() : 0;
      if (base && nowMs - base < cfg.intervalMinutes * 60_000) return null;
    }
    // 同一进程内也别检查太密（默认 60s 一次，纯本地计算，不发请求）
    if (Date.now() - lastAutoAttempt < (deps.tickMs ?? 60_000)) return null;
    lastAutoAttempt = Date.now();
    try {
      return await run();
    } catch {
      return null;
    }
  }

  async function test(): Promise<void> {
    // 先存后测：前端点"测试连接"时可能刚填了密码但没保存
    const { webdav, save } = client();
    try {
      await webdav.probe();
    } finally {
      save();
    }
  }

  function listSnapshots(): SnapshotSummary[] {
    const m = manifest();
    const files = scanBackupFiles(deps.notesRoot, deps.dataDir);
    const sizes = new Map(files.map((file) => [file.relPath, file.bytes]));
    return m.snapshots
      // 还没传完的当天快照不列出来，免得恢复时缺文件（backup-001）
      .filter((entry) => entry.complete !== false)
      .map((entry) => ({
        day: entry.day,
        files: entry.files.length,
        bytes: entry.files.reduce((sum, relPath) => sum + (sizes.get(relPath) ?? 0), 0),
        monthly: m.monthly.includes(entry.day.slice(0, 7)),
      }))
      .sort((a, b) => (a.day < b.day ? 1 : -1));
  }

  function snapshotFiles(day: string): SnapshotFile[] {
    const entry = manifest().snapshots.find((item) => item.day === day);
    if (!entry) return [];
    // 复习日志、模板不是笔记，不出现在「从快照恢复笔记」的列表里（需要时手动从云端拷回 data/ 下）
    return entry.files
      .filter((relPath) => relPath !== REVIEW_BACKUP_PATH && relPath !== TEMPLATES_BACKUP_PATH)
      .map((relPath) => ({ path: relPath, bytes: 0 }));
  }

  async function readSnapshotFile(day: string, relPath: string): Promise<string | null> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BackupError("快照日期格式不对", "BAD_REQUEST", 400);
    if (!isSafeRelPath(relPath)) throw new BackupError("非法的文件路径", "BAD_REQUEST", 400);
    const { webdav, save } = client();
    try {
      return await webdav.get(`snapshots/${day}/${relPath}`);
    } finally {
      save();
    }
  }

  function invalidate(): void {
    // 配置变了就重算 pending / nextRunAt —— 目前状态都是现算的，这里留个钩子
  }

  return { status, pendingCount, run, autoRun, test, listSnapshots, snapshotFiles, readSnapshotFile, invalidate };
}

export class BackupError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status = 502) {
    super(message);
    this.name = "BackupError";
    this.code = code;
    this.status = status;
  }
}

/** 只允许相对路径：拒绝绝对路径、上跳、盘符、反斜杠。 */
export function isSafeRelPath(relPath: string): boolean {
  if (!relPath || relPath.length > 512) return false;
  if (path.isAbsolute(relPath)) return false;
  if (relPath.includes("\\") || relPath.includes("\0")) return false;
  const parts = relPath.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

export function describeWebdavError(err: unknown): { message: string; code: string } {
  if (err instanceof WebdavError) return { message: err.message, code: err.code };
  if (err instanceof BackupError) return { message: err.message, code: err.code };
  return { message: err instanceof Error ? err.message : String(err), code: "UNKNOWN" };
}
