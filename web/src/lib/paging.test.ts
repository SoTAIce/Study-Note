import assert from "node:assert/strict";
import test from "node:test";
import { appendPage, hasMore, pageStatus } from "./paging.ts";

test("appendPage：按 id 去重，保留先到的顺序", () => {
  const a = [{ id: "1", v: "a" }, { id: "2", v: "b" }];
  assert.deepEqual(appendPage(a, [{ id: "2", v: "x" }, { id: "3", v: "c" }]), [
    { id: "1", v: "a" },
    { id: "2", v: "b" },
    { id: "3", v: "c" },
  ]);
  assert.deepEqual(appendPage([], []), []);
});

test("hasMore / pageStatus：没拿完时提示已显示几篇、共几篇", () => {
  assert.equal(hasMore(200, 2500), true);
  assert.equal(hasMore(2500, 2500), false);
  assert.equal(hasMore(0, null), false);
  assert.equal(pageStatus(200, 2500), "已显示 200 / 共 2500 篇");
  assert.equal(pageStatus(2500, 2500), null);
  assert.equal(pageStatus(10, null), null);
});
