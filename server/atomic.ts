import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 原子写（data-002）：先写同目录的临时文件再改名，写到一半断电或进程被关，原文件还是完整的旧内容。
 * 临时文件名不以 .md 结尾，不会被当成笔记索引或备份。
 */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
