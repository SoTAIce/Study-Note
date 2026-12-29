import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.ts";
import { createApi } from "../api.ts";
import { normalizePlan, retargetLinks } from "../agent-plan.ts";
import { createBookService } from "../book.ts";
import { openDb } from "../db.ts";
import { Indexer } from "../indexer.ts";
import { parseNote } from "../parse.ts";
import { NoteStore } from "../store.ts";
import { findChapter } from "../../web/src/lib/book.ts";

/** link-003：双链认文件头的 aliases（别名） */

describe("解析 aliases", () => {
  const aliasesOf = (fm: string) => parseNote(`---\ntitle: 反向传播\n${fm}\n---\n正文`, { path: "a.md", mtime: "2026-12-01T10:00:00" }).meta.aliases;
  test("行内列表、块状列表（缩进 / 顶格）、单个字符串、旧写法 alias", () => {
    assert.deepEqual(aliasesOf("aliases: [反传, BP]"), ["反传", "BP"]);
    assert.deepEqual(aliasesOf('aliases:\n  - 反传\n  - "BP"'), ["反传", "BP"]);
    assert.deepEqual(aliasesOf("aliases:\n- 反传"), ["反传"]);
    assert.deepEqual(aliasesOf("aliases: 反传"), ["反传"]);
    assert.deepEqual(aliasesOf("alias: 旧写法"), ["旧写法"]);
  });
  test("去重、丢掉空串和与标题相同的；没有别名时不出现这个字段", () => {
    assert.deepEqual(aliasesOf("aliases: [反向传播, 反传, 反传, '']"), ["反传"]);
    assert.equal(aliasesOf("aliases: []"), undefined);
    assert.equal(aliasesOf("tags: [a]"), undefined);
  });
});

describe("索引与接口", () => {
  let tmp: string;
  let notesRoot: string;
  let server: http.Server;
  let base: string;
  let store: NoteStore;
  let db: ReturnType<typeof openDb>;
  let indexer: Indexer;

  const write = (rel: string, raw: string) => {
    const abs = path.join(notesRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, raw);
    indexer.indexFile(rel);
  };
  const remove = (rel: string) => {
    fs.rmSync(path.join(notesRoot, rel));
    indexer.indexFile(rel);
  };
  const note = (id: string, title: string, extra = "", body = "正文") =>
    `---\nid: ${id}\ntitle: ${title}\ncreated: 2026-12-01T10:00:00\nupdated: 2026-12-01T10:00:00\n${extra}---\n\n${body}\n`;
  const targetOf = (src: string, name: string) =>
    (db.prepare("SELECT target_id FROM links WHERE src_id = ? AND target_title = ?").get(src, name) as { target_id: string | null }).target_id;
  async function get(p: string): Promise<any> {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 200, p);
    return res.json();
  }

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sn-alias-"));
    notesRoot = path.join(tmp, "notes");
    store = new NoteStore({ notesRoot, historyDir: path.join(tmp, "history"), trashDir: path.join(tmp, "trash") });
    db = openDb(path.join(tmp, "index.db"));
    indexer = new Indexer({ db, store });
    const api = createApi({ store, indexer, db, findPdfBrowser: () => null });
    server = http.createServer(createApp({ dataDir: tmp, notesRoot, distDir: path.join(tmp, "dist"), api }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("先有 [[反传]] 的链接、后建带别名的笔记：链接补上；反向链接、时间线、搜索都认别名", async () => {
    write("用的人.md", note("user1", "用的人", "", "看 [[反传]] 和 [[BP|这个]]"));
    assert.equal(targetOf("user1", "反传"), null);
    write("反向传播.md", note("bp0001", "反向传播", "aliases: [反传, BP]\n"));
    assert.equal(targetOf("user1", "反传"), "bp0001");
    assert.equal(targetOf("user1", "BP"), "bp0001");

    const links = await get("/api/backlinks/bp0001");
    assert.deepEqual(links.backlinks.map((b: any) => b.title), ["用的人"]);
    const outs = await get("/api/backlinks/user1");
    assert.ok(outs.outlinks.every((o: any) => o.resolved));

    const timeline = await get("/api/timeline");
    assert.deepEqual(timeline.items.find((i: any) => i.id === "bp0001").aliases, ["BP", "反传"]);
    assert.deepEqual(timeline.items.find((i: any) => i.id === "user1").aliases, []);

    const found = await get(`/api/search?q=${encodeURIComponent("反传")}`);
    assert.ok(found.items.some((i: any) => i.id === "bp0001"), "搜别名能搜到");

    const detail = await get("/api/notes/bp0001");
    assert.deepEqual(detail.meta.aliases, ["反传", "BP"]);
  });

  test("标题优先于别名：新建一篇标题叫「BP」的笔记，[[BP]] 改指向它；删掉它又落回别名那篇", () => {
    write("BP.md", note("bptitle", "BP"));
    assert.equal(targetOf("user1", "BP"), "bptitle");
    remove("BP.md");
    assert.equal(targetOf("user1", "BP"), "bp0001");
  });

  test("两篇有同一个别名：按路径取第一篇；改掉别名后链接重新解析", () => {
    write("a-另一篇.md", note("other1", "另一篇", "aliases: [反传]\n"));
    assert.equal(targetOf("user1", "反传"), "other1", "路径 a-另一篇.md 排在 反向传播.md 前面");
    write("a-另一篇.md", note("other1", "另一篇", "aliases: [别的]\n"));
    assert.equal(targetOf("user1", "反传"), "bp0001");
    write("反向传播.md", note("bp0001", "反向传播", "aliases: [BP]\n"));
    assert.equal(targetOf("user1", "反传"), null, "别名删了，链接变成找不到");
    write("反向传播.md", note("bp0001", "反向传播", "aliases: [反传, BP]\n"));
    assert.equal(targetOf("user1", "反传"), "bp0001");
  });

  test("应用改了这篇（标题 / 正文）后，文件头里的 aliases 原样保留", () => {
    const current = store.read("反向传播.md");
    store.save("反向传播.md", "改过的正文", current.hash, { title: "反向传播算法", tags: ["ml"] });
    indexer.indexFile("反向传播.md");
    const saved = store.read("反向传播.md");
    assert.equal(saved.parsed.meta.title, "反向传播算法");
    assert.deepEqual(saved.parsed.meta.aliases, ["反传", "BP"]);
    assert.match(saved.raw, /aliases: \[反传, BP\]/);
    assert.equal(targetOf("user1", "反传"), "bp0001", "改标题后别名链接仍然指向它");
  });

  test("合并：别处的 [[来源别名]] 改成 [[新标题|别名]]；留下那篇的别名不改", () => {
    write("合并甲.md", note("mergeA", "合并甲", "aliases: [甲别名]\n"));
    write("合并乙.md", note("mergeB", "合并乙", "aliases: [乙别名]\n"));
    write("引用者.md", note("refer1", "引用者", "", "[[甲别名]]、[[甲别名|显示]]、[[乙别名]]"));
    const plan = normalizePlan(
      { summary: "合并", ops: [{ kind: "merge", paths: ["合并甲.md", "合并乙.md"], path: "合并乙.md", title: "合并乙", body: "合并后的正文" }] },
      { store, notesRoot, db },
    );
    const edit = plan.ops.find((op) => op.kind === "edit" && op.path === "引用者.md");
    assert.ok(edit, JSON.stringify(plan.ops.map((op) => `${op.kind}:${op.path}`)));
    assert.equal(edit.after.trim(), "[[合并乙|甲别名]]、[[合并乙|显示]]、[[乙别名]]");
  });

  test("连读：目录里写的是别名也能对上章节", () => {
    write("书/目录.md", note("bookidx", "书 目录", "type: index\ngroup: 书\n", "- [[第一章别名]]"));
    write("书/第一章.md", note("ch1", "第一章", "group: 书\naliases: [第一章别名]\n"));
    const book = createBookService({ db, store, reindex: (rel) => indexer.indexFile(rel) }).buildBook("书");
    assert.equal(book.chapters[0].kind, "note");
    assert.equal(book.chapters[0].kind === "note" ? book.chapters[0].title : "", "第一章");
    assert.deepEqual(book.chapters[0].kind === "note" ? book.chapters[0].aliases : [], ["第一章别名"]);
  });
});

describe("前端纯函数", () => {
  test("findChapter：标题找不到时按别名找", () => {
    assert.equal(findChapter(["第一章", null, "第二章"], "二", [[], undefined, ["二"]]), 2);
    assert.equal(findChapter(["第一章"], "不存在", [["别的"]]), -1);
  });
  test("retargetLinks keepDisplay：没写显示文字的补上原名，写了的不动", () => {
    assert.equal(retargetLinks("[[反传]] [[反传#小节]] [[反传|显示]]", "反传", "新", { keepDisplay: true }).body, "[[新|反传]] [[新#小节|反传]] [[新|显示]]");
  });
});
