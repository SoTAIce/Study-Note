import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBackupService, DEFAULT_REQUEST_BUDGET, loadBackupConfig, REQUEST_WINDOW_MS, saveBackupConfig } from "../backup.ts";

/** backup-001：请求额度、断点续传、坚果云 503 限流 */

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeLibrary(count: number): { dataDir: string; notesRoot: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-budget-"));
  const notesRoot = path.join(dataDir, "notes");
  fs.mkdirSync(path.join(notesRoot, "组"), { recursive: true });
  for (let i = 0; i < count; i += 1) fs.writeFileSync(path.join(notesRoot, "组", `n${i}.md`), `# 第 ${i} 篇\n\n正文 ${i}\n`);
  saveBackupConfig(dataDir, { url: "https://dav.test/dav/", account: "me", password: "p", remoteRoot: "study-notes" });
  tempDirs.push(dataDir);
  return { dataDir, notesRoot };
}

/** 内存版 WebDAV；blockAfterPuts：第几次 PUT 之后开始回坚果云式的 503 */
function fakeWebdav(opts: { blockAfterPuts?: number } = {}) {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const puts: string[] = [];
  let requests = 0;
  let blocked = false;
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    requests += 1;
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const rel = decodeURIComponent(url.pathname).replace(/^\/dav\/study-notes\/?/, "");
    if (blocked) return new Response("BlockedTemporarily: Too many requests are received recently", { status: 503 });
    if (method === "MKCOL") {
      if (dirs.has(rel)) return new Response(null, { status: 405 });
      dirs.add(rel);
      return new Response(null, { status: 201 });
    }
    if (method === "PUT") {
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      if (parent && !dirs.has(parent)) return new Response(null, { status: 409 });
      files.set(rel, String(init.body ?? ""));
      puts.push(rel);
      if (opts.blockAfterPuts !== undefined && puts.length === opts.blockAfterPuts) blocked = true; // 只封一次
      return new Response(null, { status: 201 });
    }
    if (method === "DELETE") {
      files.delete(rel);
      return new Response(null, { status: 204 });
    }
    if (method === "PROPFIND") return new Response(null, { status: 207 });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, files, puts, requests: () => requests, unblock: () => (blocked = false) };
}

function clock(start = new Date(2026, 11, 31, 10, 0, 0).getTime()) {
  let at = start;
  return { now: () => new Date(at), advance: (ms: number) => (at += ms), at: () => at };
}

const count = (files: Map<string, string>, prefix: string) => [...files.keys()].filter((key) => key.startsWith(prefix)).length;

test("默认额度 550；设置里能改，夹在 20～10000", () => {
  const { dataDir } = makeLibrary(1);
  assert.equal(DEFAULT_REQUEST_BUDGET, 550);
  assert.equal(loadBackupConfig(dataDir)!.requestBudget, 550);
  saveBackupConfig(dataDir, { requestBudget: 1400 });
  assert.equal(loadBackupConfig(dataDir)!.requestBudget, 1400);
  saveBackupConfig(dataDir, { requestBudget: 5 });
  assert.equal(loadBackupConfig(dataDir)!.requestBudget, 20);
});

test("300 篇首次备份：第一个窗口最多 550 次请求，latest 全部传完；额度恢复后接着传、不重复，最后快照和归档完整", async () => {
  const { dataDir, notesRoot } = makeLibrary(300);
  const dav = fakeWebdav();
  const time = clock();
  const service = createBackupService({ dataDir, notesRoot, fetchImpl: dav.fetchImpl, now: time.now });

  const first = await service.run();
  assert.equal(first.partial, true);
  assert.equal(first.stopReason, "BUDGET");
  assert.ok(dav.requests() <= 550, `第一个窗口发了 ${dav.requests()} 次`);
  assert.equal(dav.requests(), 550);
  assert.equal(count(dav.files, "latest/"), 300, "latest 先传完");
  assert.equal(first.remaining, 300 * 3 - dav.puts.length);
  const status = service.status();
  assert.equal(status.requestsUsed, 550);
  assert.ok(status.resumeAt, "记下什么时候接着传");
  assert.equal(status.lastError, null, "额度用完不算失败");
  assert.deepEqual(service.listSnapshots(), [], "没传完的快照不列出来");

  // 还在窗口里：自动备份不动，手动备份一次请求都不发
  assert.equal(await service.autoRun(), null);
  const blocked = await service.run();
  assert.equal(blocked.partial, true);
  assert.equal(dav.requests(), 550);

  // 重启（新实例）后计数还在
  const restarted = createBackupService({ dataDir, notesRoot, fetchImpl: dav.fetchImpl, now: time.now });
  assert.equal(restarted.status().requestsUsed, 550);

  time.advance(REQUEST_WINDOW_MS + 1000);
  const second = await restarted.autoRun();
  assert.ok(second && !second.partial, JSON.stringify(second));
  assert.equal(new Set(dav.puts).size, dav.puts.length, "同一个文件没传两遍");
  assert.equal(count(dav.files, "snapshots/2026-12-31/"), 300);
  assert.equal(count(dav.files, "monthly/2026-12/"), 300);
  assert.ok(dav.files.has("manifest.json"));
  assert.equal(restarted.status().resumeAt, null);
  assert.deepEqual(restarted.listSnapshots().map((item) => item.files), [300]);
  // 之后没变化：一次请求都不发
  const before = dav.requests();
  const idle = await restarted.run();
  assert.equal(idle.skipped, true);
  assert.equal(dav.requests(), before);
});

test("额度够时一次传完（和以前一样）", async () => {
  const { dataDir, notesRoot } = makeLibrary(20);
  const dav = fakeWebdav();
  const service = createBackupService({ dataDir, notesRoot, fetchImpl: dav.fetchImpl, now: clock().now });
  const result = await service.run();
  assert.equal(result.partial, undefined);
  assert.equal(result.uploaded, 20);
  assert.equal(count(dav.files, "snapshots/"), 20);
  assert.equal(count(dav.files, "monthly/"), 20);
});

test("坚果云 503 BlockedTemporarily：当成限流，停下、保存进度、30 分钟后接着传，不重传", async () => {
  const { dataDir, notesRoot } = makeLibrary(50);
  const dav = fakeWebdav({ blockAfterPuts: 70 });
  const time = clock();
  const service = createBackupService({ dataDir, notesRoot, fetchImpl: dav.fetchImpl, now: time.now });
  const first = await service.run();
  assert.equal(first.partial, true);
  assert.equal(first.stopReason, "RATE_LIMIT");
  assert.equal(service.status().lastError, null);
  assert.equal(first.resumeAt, service.status().resumeAt);
  assert.equal(count(dav.files, "latest/"), 50);
  assert.equal(count(dav.files, "snapshots/"), 20, "快照传到一半");

  dav.unblock();
  time.advance(10 * 60_000);
  assert.equal(await service.autoRun(), null, "30 分钟没到不动");
  time.advance(REQUEST_WINDOW_MS);
  const second = await service.autoRun();
  assert.ok(second && !second.partial, JSON.stringify(second));
  assert.equal(new Set(dav.puts).size, dav.puts.length, "不重传");
  assert.equal(count(dav.files, "snapshots/"), 50);
  assert.equal(count(dav.files, "monthly/"), 50);
});

test("测试连接也计数（但不被额度拦）", async () => {
  const { dataDir, notesRoot } = makeLibrary(1);
  const dav = fakeWebdav();
  const service = createBackupService({ dataDir, notesRoot, fetchImpl: dav.fetchImpl, now: clock().now });
  await service.test();
  assert.equal(service.status().requestsUsed, 1);
});
