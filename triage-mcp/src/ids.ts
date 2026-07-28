import { randomBytes } from "node:crypto";

export type IdPrefix =
  | "ws"
  | "artifact"
  | "compiler"
  | "lsp"
  | "edit"
  | "scenario"
  | "bisect"
  | "audit";

export function createOpaqueId(prefix: IdPrefix): string {
  return `${prefix}_${randomBytes(18).toString("base64url")}`;
}

export function isOpaqueId(value: string, prefix: IdPrefix): boolean {
  return new RegExp(`^${prefix}_[A-Za-z0-9_-]{24}$`, "u").test(value);
}
