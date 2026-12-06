/**
 * Wire-level historical-image stripping (issue #321, kernel #215).
 *
 * Opt-in primitive used by the proxy's pi-inprocess `strip-images` hook: drop
 * image parts from every message older than the most recent `keepRecent`, so
 * raw image bytes stop riding along on every provider request. Pure: returns
 * `{ removed: 0 }` when nothing changes; message count and role ordering are
 * preserved (an image-only message collapses to a `[image]` text placeholder).
 */

export type StripProtocol = "anthropic" | "openai" | "responses" | null;

export interface StripResult {
  body?: unknown;
  removed: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function partKind(part: unknown, protocol: Exclude<StripProtocol, null>): "image" | "text" | null {
  if (!isRecord(part)) return null;
  const type = typeof part.type === "string" ? part.type : "";
  if (protocol === "anthropic") {
    if (type === "image") return "image";
    if (type === "text") return "text";
    return null;
  }
  if (protocol === "openai") {
    if (type === "image_url") return "image";
    if (type === "text") return "text";
    return null;
  }
  if (type === "input_image") return "image";
  if (type === "input_text" || type === "text") return "text";
  return null;
}

function stripMessage(
  message: unknown,
  protocol: Exclude<StripProtocol, null>,
): { changed: boolean; removed: number } {
  if (!isRecord(message)) return { changed: false, removed: 0 };
  const content = message.content;
  if (!Array.isArray(content)) return { changed: false, removed: 0 };
  let removed = 0;
  const kept: unknown[] = [];
  for (const part of content) {
    const kind = partKind(part, protocol);
    if (kind === "image") {
      removed += 1;
      continue;
    }
    kept.push(part);
  }
  if (removed === 0) return { changed: false, removed: 0 };
  if (kept.length === 0) {
    const placeholder = protocol === "anthropic"
      ? { type: "text", text: "[image]" }
      : protocol === "openai"
        ? { type: "text", text: "[image]" }
        : { type: "input_text", text: "[image]" };
    kept.push(placeholder);
  }
  message.content = kept;
  return { changed: true, removed };
}

/**
 * Strip image parts from messages older than the most recent `keepRecent`
 * messages. `body` is the raw parsed provider request body.
 */
export function stripHistoricalImages(
  body: unknown,
  protocol: StripProtocol,
  keepRecent: number,
): StripResult {
  if (protocol === null) return { removed: 0 };
  if (!isRecord(body)) return { removed: 0 };
  const list = protocol === "responses" ? body.input : body.messages;
  if (!Array.isArray(list)) return { removed: 0 };
  const cutoff = Math.max(0, list.length - Math.max(0, keepRecent));
  let removed = 0;
  let changed = false;
  for (let i = 0; i < cutoff; i += 1) {
    const res = stripMessage(list[i], protocol);
    if (res.changed) changed = true;
    removed += res.removed;
  }
  if (!changed) return { removed: 0 };
  return { body, removed };
}
