export const toolNames = [
  "instagram_list_collections",
  "instagram_list_saved",
  "instagram_save_posts",
  "instagram_unsave_posts",
  "instagram_create_collection",
  "instagram_rename_collection",
  "instagram_add_to_collection",
  "instagram_remove_from_collection",
  "instagram_delete_collection",
] as const;
export type ToolName = (typeof toolNames)[number];
