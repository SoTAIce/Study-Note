import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ChangeEvent } from "./events.ts";
import { diffIndexed, type IndexChanges, type IndexedShape } from "./index-diff.ts";
import { indexCards, matchRenamed, parseCards, type IndexedCard } from "./cards.ts";
import { contentHash, excerpt, extractLinks, extractTags, stripHtmlComments } from "./parse.ts";
import { toLocalIso, type NoteStore, type StoredNote } from "./store.ts";

const DEBOUNCE_MS = 250;
/** 自己的写入事件通常几毫秒内就到；超过这个窗口的事件当外部修改，正常索引。 */
const SELF_WRITE_WINDOW_MS = 800;
/** reindexAll 每写这么多篇提交一次事务 */
const REINDEX_BATCH = 500;

/** indexFile 的结果：保存接口据此告诉前端要不要刷新左栏 / 反链 */
export type IndexResult = {
  id: string;
  hash: string;
  excerpt: string;
  /** 索引里的标签（frontmatter + 正文 #标签），与列表接口一致 */
  tags: string[];
  changes: IndexChanges;
};

export class Indexer {
  private readonly db: DatabaseSync;
  private readonly store: NoteStore;
  private readonly now: () => Date;
  private readonly ignored = new Map<string, number>();
  private readonly listeners = new Set<(event: ChangeEvent) => void>();
  /** 简卡改了标题、认回原卡时通知（复习日志记别名，srs-001） */
  private cardRenamed: ((newId: string, oldId: string) => void) | null = null;
  /** reindexAll 期间不逐篇发事件，结束时发一次 resync */
  private muted = 0;

  constructor(deps: { db: DatabaseSync; store: NoteStore; now?: () => Date }) {
    this.db = deps.db;
    this.store = deps.store;
    this.now = deps.now ?? (() => new Date());
  }

  onCardRenamed(listener: (newId: string, oldId: string) => void): void {
    this.cardRenamed = listener;
  }

  private cardsOf(noteId: string): IndexedCard[] {
    return this.db
      .prepare("SELECT id, ord, kind, title, body, line FROM cards WHERE note_id = ? ORDER BY ord")
      .all(noteId) as IndexedCard[];
  }

  /** 订阅索引变化（外部编辑、应用自己的写入、整体重建都会发）。返回取消订阅函数。 */
  onChange(listener: (event: ChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ChangeEvent): void {
    if (this.muted > 0) return;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        // 某个订阅者出错不能影响索引本身
        console.warn(`[index] 变化通知失败：${(err as Error).message}`);
      }
    }
  }

  /**
   * 自己写入文件时先登记。watcher 在时间窗内看到该路径时，读一下文件和索引比内容：
   * 一样（就是自己刚写的）才跳过；不一样说明外部恰好在这时改了它，照常索引。
   * 以前时间窗内一律跳过，外部在保存后 0.8 秒内的修改会丢（CI 上偶发）。
   */
  ignoreNext(relPath: string): void {
    this.ignored.set(relPath, Date.now() + SELF_WRITE_WINDOW_MS);
    setTimeout(() => {
      const until = this.ignored.get(relPath);
      if (until !== undefined && until <= Date.now()) this.ignored.delete(relPath);
    }, SELF_WRITE_WINDOW_MS + 50).unref?.();
  }

  /** 磁盘上的这篇和索引里记的内容一样（hash 相同） */
  private matchesIndex(relPath: string): boolean {
    if (!fs.existsSync(this.store.absPath(relPath))) return false;
    const row = this.db.prepare("SELECT content_hash AS hash FROM notes WHERE path = ?").get(relPath) as
      | { hash: string }
      | undefined;
    return row !== undefined && this.store.read(relPath).hash === row.hash;
  }

  private isSelfWrite(relPath: string): boolean {
    const until = this.ignored.get(relPath);
    if (until === undefined) return false;
    if (Date.now() <= until) return true;
    this.ignored.delete(relPath);
    return false;
  }

  /**
   * 两个文件可能共用同一个 frontmatter id（Explorer 里复制 .md 就会发生）。
   * 索引按「路径优先」：后出现的那个改用从路径派生的稳定 id，两条笔记都留在索引里。
   */
  private uniqueId(candidate: string, relPath: string): string {
    const row = this.db.prepare("SELECT path FROM notes WHERE id = ?").get(candidate) as
      | { path: string }
      | undefined;
    if (!row || row.path === relPath) return candidate;
    const derived = `${candidate}-${contentHash(relPath).slice(0, 6)}`;
    console.warn(`[index] id 冲突：${relPath} 与 ${row.path} 共用 id ${candidate}，前者索引为 ${derived}`);
    return derived;
  }

  /**
   * 占着这个 id 的旧路径在磁盘上已经没有了：是同一篇挪了位置，不是复制。先清掉旧记录，
   * id 才能保持不变（复习记录按 id 认，data-002）。返回原来解析到旧记录的链接名，和 deleteById 一样。
   */
  private dropMoved(id: string, relPath: string): string[] {
    const row = this.db.prepare("SELECT path FROM notes WHERE id = ?").get(id) as { path: string } | undefined;
    if (!row || row.path === relPath || fs.existsSync(this.store.absPath(row.path))) return [];
    return this.deleteById(id);
  }

  /**
   * 一篇笔记的几张表要么全写成、要么全不写（data-002）。写到一半就停下的话，notes 里已经是新 hash，
   * 下次启动会当成「没变」跳过，缺的标签 / 全文 / 简卡再也补不上。用 SAVEPOINT：可以套在 reindexAll 的事务里。
   */
  private atomically<T>(write: () => T): T {
    this.db.exec("SAVEPOINT one_note");
    try {
      const result = write();
      this.db.exec("RELEASE one_note");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK TO one_note");
      this.db.exec("RELEASE one_note");
      throw err;
    }
  }

  /** 索引一个文件；文件已不存在时从索引移除并返回 null */
  indexFile(relPath: string): IndexResult | null {
    if (!fs.existsSync(this.store.absPath(relPath))) {
      this.removeFile(relPath);
      return null;
    }
    const note = this.store.read(relPath);
    const { result, renamedCards } = this.atomically(() => this.writeNote(relPath, note));
    // 写成了再通知：订阅者看到的一定是已经生效的索引
    if (this.cardRenamed) for (const [newId, oldId] of renamedCards) this.cardRenamed(newId, oldId);
    this.emit({ kind: "changed", id: result.id, path: relPath, hash: note.hash });
    return result;
  }

  private writeNote(relPath: string, note: StoredNote): { result: IndexResult; renamedCards: Array<[string, string]> } {
    const at = toLocalIso(this.now());

    const previous = this.db.prepare("SELECT id FROM notes WHERE path = ?").get(relPath) as
      | { id: string }
      | undefined;
    const before = previous ? this.indexedShape(previous.id) : null;
    const cardsBefore = previous ? this.cardsOf(previous.id) : [];
    // 原来解析到这篇的链接名：重新索引后按新的标题 / 别名再解析一次（link-003）
    const orphaned = previous ? this.deleteById(previous.id) : [];
    orphaned.push(...this.dropMoved(note.id, relPath));
    const id = this.uniqueId(note.id, relPath);
    const aliases = note.parsed.meta.aliases ?? [];

    const tags = new Set<string>([...note.parsed.meta.tags, ...extractTags(note.parsed.body)]);
    const links = extractLinks(note.parsed.body);
    const summary = excerpt(note.parsed.body, 160);

    this.db
      .prepare(
        `INSERT OR REPLACE INTO notes (id, path, title, excerpt, type, created, updated, content_hash, chars, indexed_at, group_name, template)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        relPath,
        note.parsed.meta.title,
        summary,
        note.parsed.meta.type,
        note.parsed.meta.created,
        note.parsed.meta.updated,
        note.hash,
        note.parsed.body.length,
        at,
        note.parsed.meta.group ?? null,
        note.parsed.meta.template ?? null,
      );

    const insertTag = this.db.prepare("INSERT OR IGNORE INTO tags (note_id, tag) VALUES (?, ?)");
    for (const tag of tags) insertTag.run(id, tag);

    const insertLink = this.db.prepare(
      "INSERT INTO links (src_id, target_title, target_id) VALUES (?, ?, ?)",
    );
    for (const link of links) {
      insertLink.run(id, link.title, this.resolveTargetId(link.title));
    }

    const insertAlias = this.db.prepare("INSERT OR IGNORE INTO aliases (note_id, alias) VALUES (?, ?)");
    for (const alias of aliases) insertAlias.run(id, alias);

    // 全文行的 rowid 和 notes 行的 rowid 对齐：删改都按 rowid 定位（note_id 是 UNINDEXED 列，按它查会扫整张表）
    const { rowid } = this.db.prepare("SELECT rowid FROM notes WHERE id = ?").get(id) as { rowid: number };
    this.db.prepare("DELETE FROM notes_fts WHERE rowid = ?").run(rowid);
    this.db
      .prepare("INSERT INTO notes_fts (rowid, note_id, title, body) VALUES (?, ?, ?, ?)")
      // 模板提示注释（tpl-001）不进全文索引：否则搜「为什么做」会命中每一篇模板笔记
      // 别名也进 title 列（link-003）：搜别名能搜到这篇
      .run(rowid, id, [note.parsed.meta.title, ...aliases].join(" "), stripHtmlComments(note.parsed.body));

    // 知识简卡（srs-001）
    const cards = indexCards(id, parseCards(note.parsed.body));
    const insertCard = this.db.prepare(
      "INSERT OR REPLACE INTO cards (id, note_id, ord, kind, title, body, line) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const card of cards) insertCard.run(card.id, id, card.ord, card.kind, card.title, card.body, card.line);
    const renamedCards = cardsBefore.length > 0 ? matchRenamed(cardsBefore, cards) : [];

    // 指向我标题 / 别名的链接、以及原来解析到我的链接，按「标题优先、再别名」重新解析（link-003）。
    // 标题要无条件重算：新建一篇标题等于别人别名的笔记时，链接要从别名那篇改指过来。
    this.reresolve([note.parsed.meta.title, ...aliases, ...orphaned]);

    const after: IndexedShape = {
      title: note.parsed.meta.title,
      type: note.parsed.meta.type,
      group: note.parsed.meta.group ?? null,
      tags: [...tags],
      links: links.map((link) => link.title),
    };
    const result = { id, hash: note.hash, excerpt: summary, tags: [...tags], changes: diffIndexed(before, after) };
    return { result, renamedCards };
  }

  private indexedShape(id: string): IndexedShape | null {
    const row = this.db.prepare("SELECT title, type, group_name FROM notes WHERE id = ?").get(id) as
      | { title: string; type: string; group_name: string | null }
      | undefined;
    if (!row) return null;
    const tags = (this.db.prepare("SELECT tag FROM tags WHERE note_id = ?").all(id) as Array<{ tag: string }>).map(
      (r) => r.tag,
    );
    const links = (
      this.db.prepare("SELECT target_title FROM links WHERE src_id = ?").all(id) as Array<{ target_title: string }>
    ).map((r) => r.target_title);
    return { title: row.title, type: row.type, group: row.group_name, tags, links };
  }

  removeFile(relPath: string): void {
    const row = this.db.prepare("SELECT id FROM notes WHERE path = ?").get(relPath) as
      | { id: string }
      | undefined;
    if (!row) return;
    // 原来解析到这篇的链接，可能还能落到同名 / 同别名的别的笔记（link-003）
    this.atomically(() => this.reresolve(this.deleteById(row.id)));
    this.emit({ kind: "removed", id: row.id, path: relPath });
  }

  /** 删掉一篇的索引行；返回原来解析到它的链接名（调用方再重新解析） */
  private deleteById(id: string): string[] {
    const orphaned = (
      this.db.prepare("SELECT DISTINCT target_title FROM links WHERE target_id = ?").all(id) as Array<{ target_title: string }>
    ).map((r) => r.target_title);
    // 先按 rowid 删全文行（必须在删 notes 行之前取 rowid）
    const row = this.db.prepare("SELECT rowid FROM notes WHERE id = ?").get(id) as { rowid: number } | undefined;
    if (row) this.db.prepare("DELETE FROM notes_fts WHERE rowid = ? AND note_id = ?").run(row.rowid, id);
    this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM tags WHERE note_id = ?").run(id);
    this.db.prepare("DELETE FROM links WHERE src_id = ?").run(id);
    this.db.prepare("DELETE FROM cards WHERE note_id = ?").run(id);
    this.db.prepare("DELETE FROM aliases WHERE note_id = ?").run(id);
    this.db.prepare("UPDATE links SET target_id = NULL WHERE target_id = ?").run(id);
    return orphaned;
  }

  /** 双链名 → 笔记 id：标题完全一样的优先，没有再找别名完全一样的；多篇时按路径取第一篇（link-003） */
  private resolveTargetId(title: string): string | null {
    const byTitle = this.db
      .prepare("SELECT id FROM notes WHERE title = ? ORDER BY path LIMIT 1")
      .get(title) as { id: string } | undefined;
    if (byTitle) return byTitle.id;
    const byAlias = this.db
      .prepare("SELECT n.id FROM aliases a JOIN notes n ON n.id = a.note_id WHERE a.alias = ? ORDER BY n.path LIMIT 1")
      .get(title) as { id: string } | undefined;
    return byAlias ? byAlias.id : null;
  }

  /** 这些链接名的所有链接重新解析一遍 */
  private reresolve(names: string[]): void {
    const update = this.db.prepare("UPDATE links SET target_id = ? WHERE target_title = ?");
    for (const name of new Set(names)) update.run(this.resolveTargetId(name), name);
  }

  /**
   * 启动时把索引和磁盘对齐（perf-006）：
   * - 内容 hash 和索引里一样的文件直接跳过（平时启动绝大多数文件都没变）；
   * - 变了的、新的重新索引，磁盘上没有了的移除；
   * - 每 REINDEX_BATCH 篇一个事务，免得每写一行就落一次盘。
   * 索引里的数据只由文件内容决定，所以跳过没变的文件结果不变。
   * force：左栏「重建索引」按钮用，不管有没有变都重写一遍（怀疑索引不对时的兜底）。
   */
  reindexAll(opts: { force?: boolean } = {}): { indexed: number; unchanged: number; removed: number; failed: number } {
    const files = this.store.list();
    const known = new Map(
      (this.db.prepare("SELECT path, content_hash AS hash FROM notes").all() as Array<{ path: string; hash: string }>).map(
        (r) => [r.path, r.hash],
      ),
    );
    let indexed = 0;
    let unchanged = 0;
    let removed = 0;
    let failed = 0;
    let inBatch = 0;
    this.muted += 1;
    this.db.exec("BEGIN");
    const commitEvery = () => {
      inBatch += 1;
      if (inBatch >= REINDEX_BATCH) {
        this.db.exec("COMMIT");
        this.db.exec("BEGIN");
        inBatch = 0;
      }
    };
    try {
      for (const relPath of files) {
        const indexedHash = known.get(relPath);
        known.delete(relPath);
        try {
          if (!opts.force && indexedHash !== undefined && indexedHash === contentHash(fs.readFileSync(this.store.absPath(relPath), "utf8"))) {
            unchanged += 1;
            continue;
          }
          this.indexFile(relPath);
          indexed += 1;
          commitEvery();
        } catch (err) {
          // 单个文件坏掉（编码异常、被别的程序锁住、同名目录）不该拖垮整次启动
          failed += 1;
          console.warn(`[index] 跳过无法索引的文件 ${relPath}：${(err as Error).message}`);
        }
      }
      for (const stale of known.keys()) {
        this.removeFile(stale);
        removed += 1;
        commitEvery();
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.muted -= 1;
    }
    this.emit({ kind: "resync" });
    return { indexed, unchanged, removed, failed };
  }

  /**
   * 文件夹改名 / 移走时，系统往往只报文件夹这一个变化，里面的 .md 没有各自的事件（data-002）。
   * - 文件夹不在了：清掉它下面的索引；
   * - 文件夹在：把里面还没进索引的补上（已有的不读盘——Windows 上存一篇笔记也会带出一次所在文件夹的变化）。
   */
  private syncFolder(relDir: string): void {
    const prefix = `${relDir}/`;
    const indexed = this.db
      .prepare("SELECT path FROM notes WHERE substr(path, 1, ?) = ?")
      .all([...prefix].length, prefix) as Array<{ path: string }>;
    const stat = fs.statSync(this.store.absPath(relDir), { throwIfNoEntry: false });
    if (!stat) {
      for (const row of indexed) if (!fs.existsSync(this.store.absPath(row.path))) this.removeFile(row.path);
      return;
    }
    if (!stat.isDirectory()) return;
    const known = new Set(indexed.map((row) => row.path));
    for (const relPath of this.store.list(relDir)) if (!known.has(relPath)) this.indexFile(relPath);
  }

  watch(): () => void {
    const timers = new Map<string, NodeJS.Timeout>();
    const later = (key: string, run: () => void): void => {
      clearTimeout(timers.get(key));
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          try {
            run();
          } catch (err) {
            // 文件在防抖窗口内又变了 / 暂时被占用；下次变化或重建索引会纠正
            console.warn(`[index] 处理外部变化失败 ${key}：${(err as Error).message}`);
          }
        }, DEBOUNCE_MS),
      );
    };
    const watcher = fs.watch(this.store.notesRoot, { recursive: true }, (_event, filename) => {
      // 一次变化太多、系统缓冲装不下时没有文件名（Windows）：整体对一遍，没变的文件会跳过
      if (!filename) return later("*", () => this.reindexAll());
      const rel = String(filename).split(path.sep).join("/").split("\\").join("/");
      if (!rel.toLowerCase().endsWith(".md")) {
        // 隐藏的（.obsidian、.git 等）不归这里管
        if (!rel.split("/").some((part) => part.startsWith("."))) later(rel, () => this.syncFolder(rel));
        return;
      }
      const selfWrite = this.isSelfWrite(rel);
      later(rel, () => {
        if (selfWrite && this.matchesIndex(rel)) return;
        this.indexFile(rel);
      });
    });
    // 没有监听 error 的话，监听出错会让整个服务退出；停掉的只是「外部修改自动同步」
    watcher.on("error", (err) => console.warn(`[index] 监听笔记文件夹出错，外部修改要重启后才能同步：${(err as Error).message}`));
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      watcher.close();
    };
  }
}

export type { StoredNote };
