export function redactText(
  text: string,
  roots: readonly string[],
): string {
  let redacted = text;
  for (const root of roots) {
    if (!root) continue;
    redacted = redacted.replaceAll(root, "<managed-root>");
    redacted = redacted.replaceAll(root.replaceAll("\\", "/"), "<managed-root>");
    if (process.platform === "win32") {
      redacted = redacted.replace(
        new RegExp(escapeRegExp(root), "giu"),
        "<managed-root>",
      );
    }
  }
  return redacted;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
