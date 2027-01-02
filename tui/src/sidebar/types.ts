import type { SidebarItemRef } from "../messages";
import type { MoveSidebarItemsOptions } from "../protocol";

export type SidebarKeyResult =
  | { type: "handled" }
  | { type: "select"; convId: string }
  | { type: "delete_conversation"; convId: string }
  | { type: "delete_conversations"; convIds: string[] }
  | { type: "delete_folder"; folderId: string; mode: "recursive" | "unwrap" }
  | { type: "undo_delete" }
  | { type: "redo_delete" }
  | { type: "mark_conversation"; convId: string; marked: boolean }
  | { type: "mute_conversation"; convId: string; muted: boolean }
  | { type: "set_conversation_unread"; convId: string; unread: boolean }
  | { type: "rename_conversation"; convId: string; title: string }
  | { type: "pin_conversation"; convId: string; pinned: boolean }
  | { type: "pin_folder"; folderId: string; pinned: boolean }
  | { type: "mute_folder"; folderId: string; muted: boolean }
  | { type: "pin_sidebar_items"; pins: { item: SidebarItemRef; pinned: boolean }[] }
  | { type: "move_conversation"; convId: string; direction: "up" | "down" }
  | { type: "move_sidebar_item"; item: SidebarItemRef; direction: "up" | "down"; reqId?: string }
  | ({ type: "move_sidebar_items"; items: SidebarItemRef[]; parentId: string | null; before?: SidebarItemRef; reqId?: string } & MoveSidebarItemsOptions)
  | { type: "clone_conversation"; convId: string }
  | { type: "create_folder"; name: string; parentId: string | null; items: SidebarItemRef[]; after?: SidebarItemRef }
  | { type: "rename_folder"; folderId: string; name: string }
  | { type: "move_to_done"; moves: { items: SidebarItemRef[]; parentId: string | null; reqId?: string }[]; create: SidebarItemRef[]; notice?: string }
  | { type: "unhandled" };
