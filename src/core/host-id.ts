import { MAX_PERSISTED_ID_CHARS } from "./limits.js";
import { maskSecrets } from "./redact.js";

export function validId(id: unknown): id is string {
  // Accept printable ASCII except double quotes and backslashes.
  return typeof id === "string" && id.length > 0 && id.length <= MAX_PERSISTED_ID_CHARS
    && !/[^\x21\x23-\x5b\x5d-\x7e]/u.test(id) && maskSecrets(id) === id;
}

export function validThreadId(id: unknown): id is string {
  // §10: thread IDs cannot contain colons so "threadId:turnId" claim keys split unambiguously.
  return validId(id) && !id.includes(":");
}
