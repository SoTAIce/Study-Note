import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTools } from "../agent-tools.ts";
import { openDb } from "../db.ts";
import { NoteStore } from "../store.ts";

test("fix-205：生产布局（笔记库在 data/notes）下 read_file / read_dir 能读笔记和附件；data 里别的、钥匙目录都读不到", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "study-guard-"));
  const dataDir = path.join(root, "data");
  const notesRoot = path.join(dataDir, "notes");
  const keyDir = path.join(root, "AppData", "StudyNotes");
  fs.mkdirSync(path.join(notesRoot, "attachments"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "chats"), { recursive: true });
  fs.mkdirSync(keyDir, { recursive: true });
  fs.writeFileSync(path.join(notesRoot, "a.md"), "---\ntitle: A\n---\n正文第一行\n");
  fs.writeFileSync(path.join(notesRoot, "attachments", "x.txt"), "附件");
  fs.writeFileSync(path.join(dataDir, "config.json"), '{"apiKey":"enc:v1:x"}');
  fs.writeFileSync(path.join(dataDir, "chats", "c.json"), "{}");
  fs.writeFileSync(path.join(keyDir, "secret.key"), "钥匙");
  const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir, ".history"), trashDir: path.join(dataDir, ".trash") });
  const db = openDb(path.join(dataDir, "index.db"));
  // 用户把整个 root 都加进了白名单：数据目录和钥匙目录仍然挡住
  const tools = createTools({ db, store, notesRoot, readRoots: [root], dataDir, secretDir: keyDir });
  try {
    const file = await tools.run("read_file", { path: path.join(notesRoot, "a.md") });
    assert.match(file.content, /正文第一行/);
    assert.match((await tools.run("read_file", { path: "attachments/x.txt" })).content, /附件/);
    assert.match((await tools.run("read_dir", { path: notesRoot })).content, /a\.md/);
    for (const target of [path.join(dataDir, "config.json"), path.join(dataDir, "chats", "c.json"), path.join(keyDir, "secret.key")]) {
      assert.match((await tools.run("read_file", { path: target })).content, /这个目录不许读/, target);
    }
    assert.match((await tools.run("read_dir", { path: dataDir })).content, /这个目录不许读/);
    const listing = (await tools.run("read_dir", { path: root, depth: 2 })).content;
    assert.equal(listing.includes("config.json") || listing.includes("secret.key") || listing.includes("c.json"), false, `列目录也看不到里面：${listing}`);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
