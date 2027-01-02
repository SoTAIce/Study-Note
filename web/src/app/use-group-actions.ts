import * as api from "../api.ts";
import type { NoteDetail } from "../api.ts";
import * as groupsApi from "../groups-api.ts";
import { isInGroup, replacePrefix } from "../lib/group-tree.ts";
import type { Filter } from "../lib/nav.ts";
import * as templatesApi from "../templates-api.ts";
import type { TemplatesState } from "../templates-api.ts";
import type { useEditor } from "./use-editor.ts";
import type { useLists } from "./use-lists.ts";
import type { ToastKind } from "./use-toast.ts";

type Editor = ReturnType<typeof useEditor>;
type Lists = ReturnType<typeof useLists>;

/**
 * refactor-001：分组操作（原来在 App.tsx 里）——新建 / 改名 / 删除分组、把当前笔记移进某个组；
 * 改名 / 删除后子项目默认模板会跟着变，顺带重读模板。代码原样搬过来，依赖走 deps。
 */
export function useGroupActions(
  deps: {
    filter: Filter;
    setFilter: (filter: Filter) => void;
    current: NoteDetail | null;
    showToast: (text: string, kind?: ToastKind) => void;
    setTemplates: (state: TemplatesState | null) => void;
  } & Pick<Lists, "loadList" | "refreshSidebar"> &
    Pick<Editor, "doSave" | "hashRef" | "refreshCurrentNote">,
) {
  async function handleCreateGroup(name: string): Promise<void> {
    try {
      const res = await groupsApi.createGroup(name);
      await deps.refreshSidebar();
      deps.showToast(res.created ? `已建分组「${name}」` : `分组「${name}」已经有了`, "ok");
    } catch (err) {
      deps.showToast(`新建分组失败：${api.errorMessage(err)}`, "error");
    }
  }

  async function reloadTemplates(): Promise<void> {
    try {
      deps.setTemplates(await templatesApi.getTemplates());
    } catch {
      // 读不到就保留旧的
    }
  }

  async function handleRenameGroup(from: string, to: string): Promise<void> {
    try {
      const res = await groupsApi.renameGroup(from, to);
      const failed = res.failed.length;
      // 当前正开着这个组里的笔记：跟着改筛选，别让用户看着空列表
      // 改父分组名时，正在看的子项目也跟着换前缀
      const followUp: Filter =
        deps.filter.kind === "group" && isInGroup(deps.filter.name, from)
          ? { kind: "group", name: replacePrefix(deps.filter.name, from, to) }
          : deps.filter;
      if (followUp !== deps.filter) deps.setFilter(followUp);
      // 子项目默认模板（tpl-001）跟着分组改名 / 删除变了，重读一次
      await Promise.all([deps.loadList(followUp), deps.refreshSidebar(), reloadTemplates()]);
      if (deps.current) await deps.refreshCurrentNote();
      deps.showToast(
        failed === 0 ? `已改名为「${to}」` : `已改名，但有 ${failed} 篇没改成功（可能刚被外部改过）`,
        failed === 0 ? "ok" : "error",
      );
    } catch (err) {
      deps.showToast(`改名失败：${api.errorMessage(err)}`, "error");
    }
  }

  async function handleDeleteGroup(name: string): Promise<void> {
    try {
      const res = await groupsApi.deleteGroup(name);
      const followUp: Filter = deps.filter.kind === "group" && isInGroup(deps.filter.name, name) ? { kind: "all" } : deps.filter;
      if (followUp !== deps.filter) deps.setFilter(followUp);
      // 子项目默认模板（tpl-001）跟着分组改名 / 删除变了，重读一次
      await Promise.all([deps.loadList(followUp), deps.refreshSidebar(), reloadTemplates()]);
      if (deps.current) await deps.refreshCurrentNote();
      deps.showToast(
        res.failed.length === 0
          ? `已删除分组「${name}」，${res.ungrouped} 篇笔记退回未分组`
          : `分组已删，但 ${res.failed.length} 篇没改成功`,
        res.failed.length === 0 ? "ok" : "error",
      );
    } catch (err) {
      deps.showToast(`删除分组失败：${api.errorMessage(err)}`, "error");
    }
  }

  /** 重新读当前笔记的元信息（移动/改名会改磁盘 hash，不刷新会让下次保存撞冲突）。 */
  /** 把当前笔记移到某个组（null = 移出分组）。组织动作不改 updated，也不写历史。 */
  async function handleMoveToGroup(group: string | null): Promise<boolean> {
    const note = deps.current;
    if (!note) return false;
    const before = note.meta.group ?? null;
    // 大小写不同算同一个组（服务端也不区分大小写），别再发一次没用的移动
    if ((before ?? "").toLowerCase() === (group ?? "").toLowerCase()) return true;
    if (!(await deps.doSave())) {
      deps.showToast("当前笔记还没保存成功，先处理冲突再分组", "error");
      return false;
    }
    try {
      // 带上 baseHash：移动前如果有人改过磁盘上的文件，这里会 409 而不是覆盖掉
      await groupsApi.moveNote(note.id, group, deps.hashRef.current ?? undefined);
      // hash 变了，先刷新当前笔记，再刷列表/侧栏，免得下次保存用旧 hash 撞冲突
      await deps.refreshCurrentNote();
      const followUp: Filter = deps.filter.kind === "group" || deps.filter.kind === "none" ? { kind: "all" } : deps.filter;
      if (followUp !== deps.filter) deps.setFilter(followUp);
      await Promise.all([deps.loadList(followUp), deps.refreshSidebar()]);
      deps.showToast(group ? `已移到「${group}」` : "已移出分组", "ok");
      return true;
    } catch (err) {
      deps.showToast(`分组失败：${api.errorMessage(err)}`, "error");
      return false;
    }
  }

  return { handleCreateGroup, reloadTemplates, handleRenameGroup, handleDeleteGroup, handleMoveToGroup };
}
