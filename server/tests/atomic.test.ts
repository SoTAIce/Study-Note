import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeFileAtomic } from "../atomic.ts";

test("原子写：建好上级文件夹、内容正确、不留临时文件（data-002）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sn-atomic-"));
  const file = path.join(dir, "子文件夹", "groups.json");
  writeFileAtomic(file, "第一版");
  writeFileAtomic(file, Buffer.from("第二版", "utf8"));
  assert.equal(fs.readFileSync(file, "utf8"), "第二版");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["groups.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("原子写：写到一半出错，原文件还是完整的旧内容，临时文件清掉（data-002）", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sn-atomic-"));
  const file = path.join(dir, "groups.json");
  writeFileAtomic(file, "完整的旧内容");
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", ((target: string) => {
    write(target, "写了一");
    throw new Error("磁盘满了");
  }) as typeof fs.writeFileSync);
  assert.throws(() => writeFileAtomic(file, "写了一半的新内容"), /磁盘满了/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(file, "utf8"), "完整的旧内容");
  assert.deepEqual(fs.readdirSync(dir), ["groups.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});
