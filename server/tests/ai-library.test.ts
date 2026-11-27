import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTools } from "../agent-tools.ts";
import { executePlan, undoPlan } from "../agent-exec.ts";
import { normalizePlan, PlanError, retargetLinks } from "../agent-plan.ts";
import { openDb } from "../db.ts";
import { upsertGroup } from "../groups.ts";
import { Indexer } from "../indexer.ts";
import { findSimilar, linksOf, listGroups, listTags } from "../library.ts";
import { NoteStore } from "../store.ts";

const LONG = "Go 的 context 用来在一组 goroutine 之间传递取消信号和截止时间。超时用 WithTimeout，手动取消用 WithCancel，传值用 WithValue 但要少用。";

function makeLib() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-lib-"));
  const notesRoot = path.join(dataDir, "notes");
  fs.mkdirSync(notesRoot, { recursive: true });
  const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir, ".history"), trashDir: path.join(dataDir, ".trash") });
  const db = openDb(path.join(dataDir, "index.db"));
  const indexer = new Indexer({ db, store });
  const add = (title: string, body: string, extra: { tags?: string[]; group?: string } = {}) => store.create({ title, body, ...extra }).relPath;
  const notes = {
    ctxA: add("context 用法", `${LONG}\n\n见 [[并发模式]]。`, { tags: ["go", "并发"], group: "Go 学习/并发" }),
    ctxB: add("context 笔记（重复）", `${LONG}\n\n补一句：别把 context 存进结构体。`, { tags: ["Go"], group: "Go 学习/并发" }),
    pattern: add("并发模式", "常见并发模式：扇入扇出、流水线。取消要靠 context 用法 里讲的那套。", { tags: ["go"], group: "Go 学习" }),
    user: add("读书清单", "下周读完《程序员修炼之道》。复习 [[context 笔记（重复）]] 和 [[context 用法|ctx]]。"),
  };
  upsertGroup(dataDir, "空的分组");
  indexer.reindexAll();
  const tools = createTools({ db, store, notesRoot, readRoots: [notesRoot], dataDir });
  return {
    dataDir,
    store,
    db,
    indexer,
    notes,
    tools,
    raw: (rel: string) => fs.readFileSync(path.join(notesRoot, rel), "utf8"),
    cleanup: () => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("看库全貌的工具（ai-002）", () => {
  test("list_tags：大小写不同算同一个，按篇数从多到少", () => {
    const lib = makeLib();
    try {
      assert.deepEqual(listTags(lib.db), [
        { tag: "go", count: 3 },
        { tag: "并发", count: 1 },
      ]);
    } finally {
      lib.cleanup();
    }
  });

  test("list_groups：分组树含父分组、子项目、空分组；篇数含子项目；未分组单列", () => {
    const lib = makeLib();
    try {
      const tree = listGroups(lib.db, lib.dataDir);
      assert.deepEqual(tree.groups, [
        { name: "Go 学习", notes: 3, direct: 1 },
        { name: "Go 学习/并发", notes: 2, direct: 2 },
        { name: "空的分组", notes: 0, direct: 0 },
      ]);
      assert.equal(tree.ungrouped, 1);
    } finally {
      lib.cleanup();
    }
  });

  test("get_links：出链（目标不存在时 path 为 null）、反链（含 [[标题|别名]]）、提到标题却没加链接的地方带上下文", () => {
    const lib = makeLib();
    try {
      const report = linksOf(lib.db, lib.notes.ctxA)!;
      assert.deepEqual(report.outgoing, [{ target: "并发模式", path: lib.notes.pattern }]);
      assert.deepEqual(report.backlinks.map((item) => item.title), ["读书清单"]);
      assert.deepEqual(report.unlinkedMentions.map((item) => item.title), ["并发模式"]);
      assert.match(report.unlinkedMentions[0].context, /取消要靠 context 用法 里讲的那套/);
      assert.equal(linksOf(lib.db, "不存在.md"), null);
    } finally {
      lib.cleanup();
    }
  });

  test("find_similar：给 path 找到重复的那篇、不相干的不报；只给 group 报两两最像的一对", () => {
    const lib = makeLib();
    try {
      const { hits } = findSimilar(lib.db, { path: lib.notes.ctxA });
      assert.equal(hits[0].path, lib.notes.ctxB);
      assert.ok(hits[0].score >= 0.8, `重复的两篇重合度应很高：${hits[0].score}`);
      assert.ok(!hits.some((hit) => hit.path === lib.notes.user), "读书清单不相干");
      const { pairs } = findSimilar(lib.db, { group: "Go 学习" });
      assert.equal(pairs.length, 1);
      assert.deepEqual([pairs[0].a.path, pairs[0].b.path].sort(), [lib.notes.ctxA, lib.notes.ctxB].sort());
    } finally {
      lib.cleanup();
    }
  });

  test("工具入口：五个新工具都在；read_notes 一次读多篇、读不到的那篇单独报错；超过 10 篇拒绝", async () => {
    const lib = makeLib();
    try {
      const names = lib.tools.specs.map((spec) => spec.name);
      for (const name of ["list_tags", "list_groups", "get_links", "find_similar", "read_notes"]) assert.ok(names.includes(name), name);
      const batch = await lib.tools.run("read_notes", { paths: [lib.notes.ctxA, "没有.md", lib.notes.pattern] });
      const items = JSON.parse(batch.content) as Array<{ title?: string; error?: string }>;
      assert.deepEqual(items.map((item) => item.title ?? "ERR"), ["context 用法", "ERR", "并发模式"]);
      assert.match(items[1].error!, /笔记不存在/);
      assert.equal(batch.summary, "读了 2 / 3 篇");
      // read_note / read_notes 给的标题和标签来自文件头（以前给的是文件名和空标签）
      assert.deepEqual((items[0] as { tags: string[] }).tags, ["go", "并发"]);
      const tooMany = await lib.tools.run("read_notes", { paths: Array.from({ length: 11 }, (_, i) => `${i}.md`) });
      assert.match(tooMany.content, /一次最多读 10 篇/);
      assert.match((await lib.tools.run("find_similar", {})).content, /path 和 group 至少给一个/);
      assert.match((await lib.tools.run("list_groups", {})).summary, /3 个分组，未分组 1 篇/);
      assert.match((await lib.tools.run("get_links", { path: lib.notes.ctxA })).summary, /链出 1、反链 1、未加链接的提及 1/);
    } finally {
      lib.cleanup();
    }
  });
});

describe("合并动作 merge（ai-002）", () => {
  test("retargetLinks：[[旧]]、[[旧|别名]]、[[旧#小节]]、![[旧]] 都改，纯文字和别的链接不动；标题里的正则符号按字面", () => {
    assert.deepEqual(retargetLinks("[[a]] [[a|显示]] [[A#节]] ![[a]] a [[ab]]", "a", "新"), {
      body: "[[新]] [[新|显示]] [[新#节]] ![[新]] a [[ab]]",
      count: 4,
    });
    assert.equal(retargetLinks("[[a.b]] [[axb]]", "a.b", "c").body, "[[c]] [[axb]]");
    assert.equal(retargetLinks("[[同名]]", "同名", "同名").count, 0);
  });

  test("展开成 新建 + 来源进回收站 + 别处双链改指向；标签取并集、分组取第一篇的；执行后都对，整批撤销全部复原", () => {
    const lib = makeLib();
    try {
      const deps = { store: lib.store, notesRoot: lib.tools.planDeps.notesRoot, db: lib.db };
      const plan = normalizePlan(
        {
          summary: "合并两篇重复的 context 笔记",
          ops: [{ kind: "merge", paths: [lib.notes.ctxA, lib.notes.ctxB], title: "Go context", body: `${LONG}\n\n别把 context 存进结构体。见 [[并发模式]]。` }],
        },
        deps,
      );
      assert.deepEqual(plan.ops.map((op) => `${op.kind}:${op.title}`), [
        "create:Go context",
        "trash:context 用法",
        "trash:context 笔记（重复）",
        "edit:读书清单",
      ]);
      assert.equal(plan.ops[0].detail, "合并 2 篇：《context 用法》《context 笔记（重复）》");
      assert.deepEqual(plan.ops[0].tags, ["go", "并发", "Go"]);
      assert.equal(plan.ops[0].group, "Go 学习/并发");
      assert.equal(plan.ops[3].detail, "双链改指向《Go context》：2 处");

      const before = lib.raw(lib.notes.user);
      const deps2 = { store: lib.store, indexer: lib.indexer, dataDir: lib.dataDir };
      const { results } = executePlan(deps2, plan);
      assert.ok(results.every((result) => result.status === "ok"), JSON.stringify(results));
      assert.match(lib.raw(lib.notes.user), /复习 \[\[Go context\]\] 和 \[\[Go context\|ctx\]\]。/);
      assert.equal(fs.existsSync(lib.store.absPath(lib.notes.ctxA)), false);
      const merged = lib.store.read(plan.ops[0].path);
      assert.equal(merged.parsed.meta.title, "Go context");
      assert.match(merged.parsed.body, /别把 context 存进结构体/);
      const backlinks = linksOf(lib.db, plan.ops[0].path)!.backlinks.map((item) => item.title);
      assert.deepEqual(backlinks, ["读书清单"], "执行后索引里读书清单指向新笔记");

      undoPlan(deps2, plan);
      assert.equal(lib.raw(lib.notes.user), before);
      assert.ok(fs.existsSync(lib.store.absPath(lib.notes.ctxA)) && fs.existsSync(lib.store.absPath(lib.notes.ctxB)));
      assert.equal(fs.existsSync(lib.store.absPath(plan.ops[0].path)), false);
    } finally {
      lib.cleanup();
    }
  });

  test("参数不对就拒绝：来源少于两篇、缺标题、缺正文、合并后的路径已存在", () => {
    const lib = makeLib();
    try {
      const deps = { store: lib.store, notesRoot: lib.tools.planDeps.notesRoot, db: lib.db };
      const err = (op: Record<string, unknown>) => {
        try {
          normalizePlan({ summary: "s", ops: [{ kind: "merge", ...op }] }, deps);
          return "NO_ERROR";
        } catch (error) {
          return `${(error as PlanError).code}: ${(error as Error).message}`;
        }
      };
      const two = [lib.notes.ctxA, lib.notes.ctxB];
      assert.match(err({ paths: [lib.notes.ctxA, lib.notes.ctxA], title: "t", body: "b" }), /至少要两篇/);
      assert.match(err({ paths: two, body: "b" }), /缺少合并后的标题/);
      assert.match(err({ paths: two, title: "t" }), /缺少合并后的正文/);
      assert.match(err({ paths: two, title: "t", body: "b", path: lib.notes.pattern }), /CONFLICT: 合并后的笔记路径已存在/);
      assert.match(err({ paths: [lib.notes.ctxA, "没有.md"], title: "t", body: "b" }), /MISSING_FILE/);
    } finally {
      lib.cleanup();
    }
  });
});
