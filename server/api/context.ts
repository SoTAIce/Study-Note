/**
 * refactor-002：server/api.ts 拆分后的共用部分（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 * 代码原样从 api.ts 搬过来。
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type AiMode } from "../ai.ts";
import { sendJson } from "../app.ts";
import { type StreamTurn } from "../agent.ts";
import { upsertGroup, validateGroupName } from "../groups.ts";
import { defaultBrowser, printPdf, type ExportLayout } from "../export.ts";
import { type BackupService } from "../backup.ts";
import type { Indexer } from "../indexer.ts";
import { type NoteStore } from "../store.ts";
import { ReviewLog } from "../review.ts";
import { createReviewRoutes } from "../review-api.ts";
import { createBookRoutes, createBookService } from "../book.ts";
import { createTemplatesRoutes, resolveNewNoteTemplate } from "../templates.ts";
import { createHelpRoutes, createHelpService, DEFAULT_MANUAL_DIR } from "../help.ts";

export const MAX_BODY = 5 * 1024 * 1024;

export const AI_MODES: AiMode[] = [
  "expand",
  "summarize",
  "explain",
  "quiz",
  "continue",
  "ask",
  "polish",
  "shorten",
  "tidy",
  "rewrite",
];

/** 列表分页参数（perf-004）：limit 默认 200、1～1000；offset 从 0 起。不合法的值回到默认，不报错 */
export const NOTES_PAGE = 200;
export const NOTES_PAGE_MAX = 1000;
export function pageParams(url: URL): { limit: number; offset: number } {
  const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const rawOffset = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(NOTES_PAGE_MAX, rawLimit) : NOTES_PAGE;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  return { limit, offset };
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type ApiDeps = {
  store: NoteStore;
  indexer: Indexer;
  db: DatabaseSync;
  dataDir?: string;
  now?: () => Date;
  aiFetch?: typeof fetch;
  backup?: BackupService;
  /** 测试注入：替掉真实的服务商流式调用 */
  agentStream?: StreamTurn;
  /** 测试注入：找导出 PDF 用的浏览器（默认按 STUDY_PDF_BROWSER → Edge → Chrome 查找） */
  findPdfBrowser?: () => string | null;
  /** 知识简卡的复习记录（srs-001）；不传就按 dataDir 打开 */
  review?: ReviewLog;
  /** 代码指纹（repo-003）：推送通道的 hello 带给页面，页面据此提示「应用已更新」 */
  stamp?: string;
  /** 使用手册（help-001）在哪个目录；默认仓库里的 manual/，测试可以换 */
  manualDir?: string;
};

export type NoteRow = {
  id: string;
  path: string;
  title: string;
  type: string;
  created: string;
  updated: string;
  excerpt: string;
  group: string | null;
  hash: string | null;
};

export function summarize(row: NoteRow, tags: string[]) {
  return {
    id: row.id,
    relPath: row.path,
    title: row.title,
    type: row.type,
    created: row.created,
    updated: row.updated,
    excerpt: row.excerpt,
    tags,
    group: row.group,
  };
}

export async function readJson(req: IncomingMessage, maxBytes = MAX_BODY): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    // 超了也把请求体读完（丢弃，不占内存）再回 413：提前回应会让连接被重置，
    // 浏览器只看到「连不上」而不是超限的原因
    if (size <= maxBytes) chunks.push(buf);
  }
  if (size > maxBytes) throw new HttpError(413, `请求体过大（上限 ${Math.round(maxBytes / 1024 / 1024)}MB）`);
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("必须是对象");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "JSON 解析失败");
  }
}


/**
 * refactor-002：原来写在 createApi 里的共用部分——找笔记、分组参数、重新索引、导出的出口，
 * 以及复习 / 连读 / 模板 / 帮助这几个已有的路由模块。各路由文件从这里按原名取用。
 */
export function createApiContext(deps: ApiDeps) {
  const { store, indexer, db } = deps;
  const dataDir = deps.dataDir ?? path.dirname(store.notesRoot);

  function exportLayout(raw: unknown): ExportLayout {
    const layout = raw ?? "phone";
    if (layout !== "phone" && layout !== "a4") throw new HttpError(400, "layout 只能是 phone 或 a4");
    return layout;
  }

  /** 导出的出口：html 直接回（打印对话框兜底）；pdf 交给后台浏览器打印，找不到浏览器回 503 */
  async function sendExport(res: ServerResponse, kind: string, html: string, filename: string, timeoutMs?: number): Promise<void> {
    if (kind === "html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    const browser = (deps.findPdfBrowser ?? defaultBrowser)();
    if (!browser) {
      sendJson(res, 503, { error: "没找到 Edge 或 Chrome，没法在后台生成 PDF", code: "no-browser" });
      return;
    }
    let pdf: Buffer;
    try {
      pdf = await printPdf(browser, html, timeoutMs ? { timeoutMs } : {});
    } catch (err) {
      sendJson(res, 500, { error: `生成 PDF 失败：${(err as Error).message}`, code: "print-failed" });
      return;
    }
    res.writeHead(200, {
      "content-type": "application/pdf",
      "content-length": String(pdf.length),
      "content-disposition": `attachment; filename="note.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "cache-control": "no-store",
    });
    res.end(pdf);
  }

  function findNote(id: string): NoteRow {
    const row = db
      .prepare(
        'SELECT id, path, title, type, created, updated, excerpt, group_name AS "group", content_hash AS hash FROM notes WHERE id = ?',
      )
      .get(id) as NoteRow | undefined;
    if (!row) throw new HttpError(404, `笔记不存在：${id}`);
    return row;
  }

  /** 把请求里的 group 规整成可落盘的值：非空则校验（不登记分组）。 */
  function groupValue(raw: unknown): string | null {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw !== "string") throw new HttpError(400, "参数错误：group 必须是字符串");
    const check = validateGroupName(raw);
    if (!check.ok) throw new HttpError(400, `参数错误：${check.error}`);
    return check.name;
  }

  /** 校验并把分组登记到 groups.json（新建笔记时立刻可见）。 */
  function groupInput(raw: unknown): string | null {
    const name = groupValue(raw);
    if (name) upsertGroup(dataDir, name);
    return name;
  }

  function tagsOf(id: string): string[] {
    return (db.prepare("SELECT tag FROM tags WHERE note_id = ? ORDER BY tag").all(id) as Array<{
      tag: string;
    }>).map((t) => t.tag);
  }

  function reindex(relPath: string): void {
    indexer.ignoreNext(relPath);
    indexer.indexFile(relPath);
  }

  const groupsDeps = { db, store, dataDir, reindex };
  // 知识简卡（srs-001）：改了标题的卡在复习日志里记别名，接着用原来的记录
  const reviewLog = deps.review ?? new ReviewLog({ dataDir });
  indexer.onCardRenamed((newId, oldId) => reviewLog.alias(newId, oldId));
  const reviewRoutes = createReviewRoutes({ db, log: reviewLog, dataDir });
  // 新建章节时套用模板（tpl-001）：显式传了用传的，没传用所在组的默认模板
  const templateFor = (group: string, requested: unknown) => resolveNewNoteTemplate(dataDir, group, requested);
  const bookService = createBookService({ db, store, reindex, templateFor });
  const bookRoutes = createBookRoutes({ db, store, reindex, templateFor }, bookService);
  const templatesRoutes = createTemplatesRoutes({ db, store, dataDir, reindex });
  const helpRoutes = createHelpRoutes(
    createHelpService({
      db,
      store,
      dataDir,
      manualDir: deps.manualDir ?? DEFAULT_MANUAL_DIR,
      reindex,
      removeFromIndex: (relPath) => indexer.removeFile(relPath),
    }),
  );
  /** 每次进程启动不同：前端重连后发现它变了，就知道服务重启过，整体刷新一次 */
  const bootId = randomUUID();


  return {
    deps,
    store,
    indexer,
    db,
    dataDir,
    exportLayout,
    sendExport,
    findNote,
    groupValue,
    groupInput,
    tagsOf,
    reindex,
    groupsDeps,
    reviewLog,
    reviewRoutes,
    templateFor,
    bookService,
    bookRoutes,
    templatesRoutes,
    helpRoutes,
    bootId,
  };
}

export type ApiContext = ReturnType<typeof createApiContext>;
