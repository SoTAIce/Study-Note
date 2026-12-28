import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { appStamp } from "./app-stamp.ts";
import { configCorrupt, migrateSecrets } from "./config.ts";
import { createApi } from "./api.ts";
import { createBackupService } from "./backup.ts";
import { openDb } from "./db.ts";
import { Indexer } from "./indexer.ts";
import { ReviewLog } from "./review.ts";
import { NoteStore, TRASH_RETENTION_DAYS } from "./store.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.STUDY_DATA ?? path.join(root, "data");
const notesRoot = path.join(dataDir, "notes");
fs.mkdirSync(notesRoot, { recursive: true });

// 密钥加密存放（sec-001）：旧版 config.json 里的明文密钥，启动时改成密文（值不变）
try {
  const sealed = migrateSecrets(dataDir);
  if (sealed > 0) console.log(`已把 ${sealed} 处密钥改成加密存放`);
} catch (err) {
  console.warn(`密钥加密失败，暂时保持原样：${(err as Error).message}`);
}
// fix-209：坏的 config.json 启动时就说清楚，别等保存时才发现
if (configCorrupt(dataDir)) {
  console.warn("data/config.json 不是合法的 JSON：AI 和备份设置先按默认处理；下次保存设置前会先把坏文件备份成 config.json.bad-<时间>");
}

const store = new NoteStore({
  notesRoot,
  historyDir: path.join(dataDir, ".history"),
  trashDir: path.join(dataDir, ".trash"),
});
const db = openDb(path.join(dataDir, "index.db"));
const indexer = new Indexer({ db, store });
// 知识简卡的复习记录要在启动索引之前就绪：关着应用时在别的编辑器里改了卡片标题，启动时也能认回原卡
const review = new ReviewLog({ dataDir });
indexer.onCardRenamed((newId, oldId) => review.alias(newId, oldId));
const built = indexer.reindexAll();
indexer.watch();

const backup = createBackupService({ dataDir, notesRoot });

// 回收站自动清理（trash-001）：启动时一次，之后每 6 小时一次，删掉超过保留天数的条目
function purgeTrash(): void {
  try {
    const { removed } = store.purgeTrash();
    if (removed > 0) console.log(`回收站：清理了 ${removed} 篇超过 ${TRASH_RETENTION_DAYS} 天的笔记`);
  } catch (err) {
    console.warn(`回收站自动清理失败：${(err as Error).message}`);
  }
}
purgeTrash();
const trashTick = setInterval(purgeTrash, 6 * 60 * 60 * 1000);

const port = Number(process.env.STUDY_PORT ?? 7777);
// 代码指纹（repo-003）：一键启动拿它和磁盘上的代码比，对不上就把这个旧进程换掉
const stamp = appStamp(root);
const app = createApp({ dataDir, notesRoot, stamp, api: createApi({ store, indexer, db, dataDir, backup, review, stamp }) });
const server = http.createServer(app);

// 备份定时器：每分钟醒一次做纯本地判断（不发请求），真正到点才备份。
// 免费 WebDAV 额度是每 30 分钟 600 次请求，所以默认 60 分钟一轮。
const backupTick = setInterval(() => {
  void backup.autoRun();
}, 60_000);
// 启动 15 秒后先探一次（避免和服务启动抢资源）
const backupKickoff = setTimeout(() => {
  void backup.autoRun();
}, 15_000);

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`端口 ${port} 已被占用。换一个端口再启动，例如：set STUDY_PORT=7788 && node server/main.ts`);
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Study Notes 已启动：http://127.0.0.1:${port}`);
  console.log(`数据目录：${dataDir}`);
  console.log(`索引：${built.indexed} 篇重新索引，${built.unchanged} 篇没变跳过，清理 ${built.removed} 条陈旧记录`);
  if (built.failed > 0) console.warn(`有 ${built.failed} 个文件没能索引，见上方警告`);
});

const shutdown = (): void => {
  try {
    clearInterval(backupTick);
    clearTimeout(backupKickoff);
    clearInterval(trashTick);
    server.close();
    db.close();
  } finally {
    process.exit(0);
  }
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
