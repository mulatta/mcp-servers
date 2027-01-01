export const toolNames = [
  "instagram_list_collections",
  "instagram_list_saved",
  "instagram_save_posts",
  "instagram_unsave_posts",
] as const;
export type ToolName = (typeof toolNames)[number];
