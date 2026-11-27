/**
 * 给 AI 看「库的全貌」的只读查询（ai-002）：标签、分组树、双链关系、相似笔记。
 * 全部基于 SQLite 索引（可重建），不读写 .md；不加新依赖：相似度用字符三元组的重合度，不上向量库。
 */
import type { DatabaseSync } from "node:sqlite";
import { isInGroup, parentGroup, readGroups } from "./groups.ts";

type NoteRow = { id: string; path: string; title: string | null; group: string | null };

function titleOf(row: { path: string; title: string | null }): string {
  return row.title || row.path.replace(/^.*\//, "").replace(/\.md$/i, "");
}

/** 全部标签和篇数，按篇数从多到少（大小写不同的算同一个，显示用出现最多的写法） */
export function listTags(db: DatabaseSync, limit = 300): Array<{ tag: string; count: number }> {
  const rows = db.prepare("SELECT tag, count(*) AS n FROM tags GROUP BY tag").all() as Array<{ tag: string; n: number }>;
  const merged = new Map<string, { tag: string; count: number; best: number }>();
  for (const row of rows) {
    const key = row.tag.toLowerCase();
    const hit = merged.get(key);
    if (!hit) merged.set(key, { tag: row.tag, count: row.n, best: row.n });
    else {
      hit.count += row.n;
      if (row.n > hit.best) {
        hit.tag = row.tag;
        hit.best = row.n;
      }
    }
  }
  return [...merged.values()]
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, limit)
    .map(({ tag, count }) => ({ tag, count }));
}

/** 分组树：每个分组（含子项目、空分组）和它下面的篇数（含子项目），外加未分组的篇数 */
export function listGroups(db: DatabaseSync, dataDir: string): { groups: Array<{ name: string; notes: number; direct: number }>; ungrouped: number } {
  const rows = db.prepare('SELECT group_name AS "group" FROM notes').all() as Array<{ group: string | null }>;
  const names = new Map<string, string>();
  let ungrouped = 0;
  for (const row of rows) {
    if (!row.group) ungrouped += 1;
    else if (!names.has(row.group.toLowerCase())) names.set(row.group.toLowerCase(), row.group);
  }
  for (const entry of readGroups(dataDir)) if (!names.has(entry.name.toLowerCase())) names.set(entry.name.toLowerCase(), entry.name);
  for (const name of [...names.values()]) {
    for (let parent = parentGroup(name); parent; parent = parentGroup(parent)) {
      if (!names.has(parent.toLowerCase())) names.set(parent.toLowerCase(), parent);
    }
  }
  const groups = [...names.values()]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      notes: rows.filter((row) => isInGroup(row.group, name)).length,
      direct: rows.filter((row) => (row.group ?? "").toLowerCase() === name.toLowerCase()).length,
    }));
  return { groups, ungrouped };
}

function noteByPath(db: DatabaseSync, relPath: string): NoteRow | undefined {
  return db.prepare('SELECT id, path, title, group_name AS "group" FROM notes WHERE path = ?').get(relPath) as NoteRow | undefined;
}

function bodyOf(db: DatabaseSync, id: string): string {
  const row = db.prepare("SELECT body FROM notes_fts WHERE note_id = ?").get(id) as { body: string } | undefined;
  return row?.body ?? "";
}

/** 提到标题那一处前后各 30 字 */
function around(text: string, at: number, length: number): string {
  const start = Math.max(0, at - 30);
  const end = Math.min(text.length, at + length + 30);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
}

export type LinksReport = {
  path: string;
  title: string;
  outgoing: Array<{ target: string; path: string | null }>;
  backlinks: Array<{ path: string; title: string }>;
  /** 正文里写到了这篇的标题、却没加 [[双链]] 的笔记 */
  unlinkedMentions: Array<{ path: string; title: string; context: string }>;
};

/** 一篇笔记的出链、反链，以及「提到了标题但没加链接」的地方（最多 20 处） */
export function linksOf(db: DatabaseSync, relPath: string): LinksReport | null {
  const note = noteByPath(db, relPath);
  if (!note) return null;
  const title = titleOf(note);
  const outgoing = (
    db
      .prepare("SELECT l.target_title AS target, n.path AS path FROM links l LEFT JOIN notes n ON n.id = l.target_id WHERE l.src_id = ?")
      .all(note.id) as Array<{ target: string; path: string | null }>
  )
    .filter((row, index, all) => all.findIndex((other) => other.target === row.target) === index)
    .map((row) => ({ target: row.target, path: row.path ?? null }));
  const linking = db
    .prepare(
      `SELECT DISTINCT n.id AS id, n.path AS path, n.title AS title FROM links l JOIN notes n ON n.id = l.src_id
        WHERE (l.target_id = ? OR lower(l.target_title) = lower(?)) AND n.id <> ?`,
    )
    .all(note.id, title, note.id) as Array<{ id: string; path: string; title: string | null }>;
  const backlinks = linking.map((row) => ({ path: row.path, title: titleOf(row) }));

  const unlinkedMentions: LinksReport["unlinkedMentions"] = [];
  if (title.trim().length >= 2) {
    const linked = new Set(linking.map((row) => row.id));
    const candidates = db
      .prepare("SELECT f.note_id AS id, n.path AS path, n.title AS title, f.body AS body FROM notes_fts f JOIN notes n ON n.id = f.note_id WHERE f.note_id <> ? AND instr(lower(f.body), lower(?)) > 0")
      .all(note.id, title) as Array<{ id: string; path: string; title: string | null; body: string }>;
    for (const row of candidates) {
      if (linked.has(row.id)) continue;
      const at = row.body.toLowerCase().indexOf(title.toLowerCase());
      unlinkedMentions.push({ path: row.path, title: titleOf(row), context: around(row.body, at, title.length) });
      if (unlinkedMentions.length >= 20) break;
    }
  }
  return { path: note.path, title, outgoing, backlinks, unlinkedMentions };
}

/** 正文前 6000 字的字符三元组（去掉空白和常见 Markdown 符号），用来比相似度 */
function shingles(text: string): Set<string> {
  const clean = text.slice(0, 6000).toLowerCase().replace(/[\s#>*_`\-[\]()|!:：，。、；“”"'.,]+/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 3 <= clean.length; i += 1) out.add(clean.slice(i, i + 3));
  return out;
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const gram of small) if (large.has(gram)) shared += 1;
  // 用较短那篇做分母：一篇短笔记被另一篇长笔记整个包含，也算高度重复
  return shared / small.size;
}

export type SimilarHit = { path: string; title: string; group: string | null; score: number };

/**
 * 相似笔记（找重复用）：
 * - 给 path：和这一篇最像的几篇（范围可以限定在 group 里）；
 * - 只给 group：这个分组（含子项目）里两两之间最像的几对。
 * score 是 0～1 的重合度（按较短那篇算），低于 minScore 的不报。
 */
export function findSimilar(
  db: DatabaseSync,
  opts: { path?: string; group?: string; limit?: number; minScore?: number },
): { hits: SimilarHit[]; pairs: Array<{ a: SimilarHit; b: SimilarHit; score: number }> } {
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30);
  // 0.5 以下多是「同一主题、讲法不同」，不算重复；短笔记和长笔记比时尤其容易虚高
  const minScore = opts.minScore ?? 0.5;
  const all = db
    .prepare('SELECT n.id AS id, n.path AS path, n.title AS title, n.group_name AS "group", f.body AS body FROM notes n JOIN notes_fts f ON f.note_id = n.id')
    .all() as Array<NoteRow & { body: string }>;
  const scope = opts.group ? all.filter((row) => isInGroup(row.group, opts.group!)) : all;
  const view = (row: NoteRow, score: number): SimilarHit => ({ path: row.path, title: titleOf(row), group: row.group, score: Math.round(score * 100) / 100 });

  if (opts.path) {
    const target = all.find((row) => row.path === opts.path);
    if (!target) return { hits: [], pairs: [] };
    const mine = shingles(`${titleOf(target)} ${target.body}`);
    const hits = scope
      .filter((row) => row.id !== target.id)
      .map((row) => ({ row, score: similarity(mine, shingles(`${titleOf(row)} ${row.body}`)) }))
      .filter((item) => item.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => view(item.row, item.score));
    return { hits, pairs: [] };
  }

  // 分组内两两比：最多取 200 篇，免得一次比太久
  const members = scope.slice(0, 200).map((row) => ({ row, grams: shingles(`${titleOf(row)} ${row.body}`) }));
  const pairs: Array<{ a: SimilarHit; b: SimilarHit; score: number }> = [];
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const score = similarity(members[i].grams, members[j].grams);
      if (score >= minScore) pairs.push({ a: view(members[i].row, score), b: view(members[j].row, score), score: Math.round(score * 100) / 100 });
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  return { hits: [], pairs: pairs.slice(0, limit) };
}
