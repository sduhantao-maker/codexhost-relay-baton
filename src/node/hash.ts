import { createHash } from "node:crypto";

export function packageHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}
