import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * perf-005：只在打开时才用到的页面和面板走 components/lazy.tsx 按需加载。
 * 在首屏就会加载的文件里直接 import 它们，会把它们打回主包，这里拦一下。
 */
const here = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAZY = [
  "AiChatPage",
  "CardsView",
  "BookView",
  "TrashView",
  "ReadingMode",
  "ExportDialog",
  "HistoryPanel",
  "HelpPanel",
  "ArrangeDialog",
  "TemplatesPanel",
  "BackupPanel",
  "ProviderSettings",
];
const EAGER_FILES = ["App.tsx", "components/AiPanel.tsx", "components/RightRail.tsx", "components/Sidebar.tsx", "components/EditorPane.tsx"];

test("首屏文件不直接 import 按需加载的组件（只允许 import type）", () => {
  for (const file of EAGER_FILES) {
    const source = fs.readFileSync(path.join(here, file), "utf8");
    for (const name of LAZY) {
      const direct = new RegExp(`^import\\s+(?!type\\b)[^;]*from\\s+["'][./]+(components/)?${name}\\.tsx["']`, "m");
      assert.equal(direct.test(source), false, `${file} 直接 import 了 ${name}，应改从 components/lazy.tsx 引入`);
    }
  }
});

test("lazy.tsx 里每个按需组件都是动态 import", () => {
  const source = fs.readFileSync(path.join(here, "components/lazy.tsx"), "utf8");
  for (const name of LAZY) assert.match(source, new RegExp(`export const ${name} = deferred\\(\\(\\) => import\\("\\./${name}\\.tsx"\\)`));
});
