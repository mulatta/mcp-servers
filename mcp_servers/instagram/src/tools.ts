export const toolNames = [
  "instagram_list_collections",
  "instagram_list_saved",
] as const;
export type ToolName = (typeof toolNames)[number];
