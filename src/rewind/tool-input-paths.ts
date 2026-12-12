import { toolPaths } from "../tool-input.ts";

/** File targets for rewind checkpointing; shares the main parser so `@@:open`, hashline, apply_patch, magic, and replace stay in sync. */
export function toolInputPaths(toolName: string, input: unknown): string[] {
	if (toolName !== "edit" && toolName !== "write" && toolName !== "apply_patch") return [];
	return toolPaths({ toolName, toolCallId: "", input });
}
