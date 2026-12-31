import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_REQUEST_BUDGET } from "../../../server/backup.ts";
import { budgetLine, budgetOptions, DEFAULT_BUDGET, runMessage } from "./backup-budget.ts";

test("runMessage：停在半路时说清原因、还剩多少、什么时候接着传；没变化 / 传完照旧", () => {
  assert.equal(
    runMessage({ skipped: false, uploaded: 300, tookMs: 5000, partial: true, remaining: 352, stopReason: "BUDGET" }, "今天 10:30 "),
    "这 30 分钟的请求额度用完了：这次传了 300 篇，还剩 352 个文件，进度已保存，今天 10:30 自动接着传",
  );
  assert.match(runMessage({ skipped: false, uploaded: 0, tookMs: 1, partial: true, stopReason: "RATE_LIMIT" }, ""), /^云盘说请求太频繁/);
  assert.equal(runMessage({ skipped: true, uploaded: 0, tookMs: 1 }, ""), "没有变化，跳过上传（0 请求）");
  assert.equal(runMessage({ skipped: false, uploaded: 3, tookMs: 2400 }, ""), "已上传 3 篇，用时 2 秒");
});

test("budgetOptions / budgetLine", () => {
  assert.deepEqual(budgetOptions(550).map((o) => o.value), [550, 1400]);
  assert.deepEqual(budgetOptions(800).map((o) => o.value), [550, 1400, 800]);
  assert.equal(budgetLine(120, 550), "最近 30 分钟用了 120 / 550 次");
  assert.equal(budgetLine(undefined, 550), "—");
});

test("前端的默认额度和服务端一致", () => {
  assert.equal(DEFAULT_BUDGET, DEFAULT_REQUEST_BUDGET);
});
