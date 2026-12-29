import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.ts";
import { createApi } from "../api.ts";
import { openDb } from "../db.ts";
import { Indexer } from "../indexer.ts";
import { NoteStore } from "../store.ts";

/**
 * perf-004：超过 2000 篇时列表能分页拿全、计数准确；时间线不封顶。
 * 2500 行直接写进索引库（只测接口的查询，不需要真文件）。
 */
let tmp: string;
let server: http.Server;
let base: string;
let db: ReturnType<typeof openDb>;
const N = 2500;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sn-paging-"));
  const notesRoot = path.join(tmp, "notes");
  const store = new NoteStore({ notesRoot, historyDir: path.join(tmp, "history"), trashDir: path.join(tmp, "trash") });
  db = openDb(path.join(tmp, "index.db"));
  const indexer = new Indexer({ db, store });
  const api = createApi({ store, indexer, db, findPdfBrowser: () => null });
  const app = createApp({ dataDir: tmp, notesRoot, distDir: path.join(tmp, "dist"), api });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const insert = db.prepare(
    "INSERT INTO notes (id, path, title, excerpt, type, created, updated, group_name) VALUES (?, ?, ?, '', ?, ?, ?, ?)",
  );
  const tag = db.prepare("INSERT INTO tags (note_id, tag) VALUES (?, ?)");
  db.exec("BEGIN");
  for (let i = 0; i < N; i += 1) {
    const id = `n${String(i).padStart(5, "0")}`;
    // 越往后越新：updated / created 都按 i 递增
    const at = new Date(Date.UTC(2020, 0, 1) + i * 60_000).toISOString().slice(0, 19);
    insert.run(id, `${id}.md`, `笔记 ${i}`, i % 5 === 0 ? "idea" : "note", at, at, i % 2 === 0 ? "偶数组" : null);
    if (i % 10 === 0) tag.run(id, "十的倍数");
  }
  db.exec("COMMIT");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function get(p: string): Promise<any> {
  const res = await fetch(`${base}${p}`);
  assert.equal(res.status, 200, p);
  return res.json();
}

test("默认一页 200 篇，按 updated 倒序；total 是全部 2500", async () => {
  const page = await get("/api/notes");
  assert.equal(page.total, N);
  assert.equal(page.items.length, 200);
  assert.equal(page.offset, 0);
  assert.equal(page.limit, 200);
  assert.equal(page.items[0].title, `笔记 ${N - 1}`);
});

test("一页页往后翻能拿全 2500 篇，不重不漏；最早的那篇也在", async () => {
  const ids = new Set<string>();
  let offset = 0;
  for (;;) {
    const page = await get(`/api/notes?limit=1000&offset=${offset}`);
    assert.equal(page.total, N);
    for (const item of page.items) ids.add(item.id);
    offset += page.items.length;
    if (page.items.length === 0 || offset >= page.total) break;
  }
  assert.equal(ids.size, N);
  assert.ok(ids.has("n00000"), "最早的那篇也拿得到");
});

test("limit 上限 1000、不合法的值回到默认；offset 超过总数返回空页", async () => {
  assert.equal((await get("/api/notes?limit=5000")).items.length, 1000);
  assert.equal((await get("/api/notes?limit=abc&offset=-3")).items.length, 200);
  const past = await get(`/api/notes?offset=${N + 10}`);
  assert.deepEqual(past.items, []);
  assert.equal(past.total, N);
});

test("筛选下的 total 也准；这一页的标签带上了", async () => {
  const ideas = await get("/api/notes?type=idea&limit=1");
  assert.equal(ideas.total, N / 5);
  const tagged = await get(`/api/notes?tag=${encodeURIComponent("十的倍数")}`);
  assert.equal(tagged.total, N / 10);
  assert.ok(tagged.items.every((item: any) => item.tags.includes("十的倍数")));
  const grouped = await get(`/api/notes?group=${encodeURIComponent("偶数组")}&limit=1`);
  assert.equal(grouped.total, N / 2);
  const none = await get("/api/notes?group=none&limit=1");
  assert.equal(none.total, N / 2);
});

test("时间线不再封顶 2000：2500 篇全在（首页计数、双链解析靠它）", async () => {
  const timeline = await get("/api/timeline");
  assert.equal(timeline.items.length, N);
  assert.equal(timeline.items.at(-1).id, "n00000");
});
