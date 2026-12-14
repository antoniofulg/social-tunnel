import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { CONSUMER_MAX_AGE_S, parseConsumer, type ConsumerView } from "../src/device-protocol";

export const CONSUMER_RESULT = "/run/social-tunnel-domains/consumer.json";
const MAX_BYTES = 512;

// The root probe writes this file; home Macs read it through the status reply. It is advice for
// `doctor`, so anything unexpected (a link, another owner, a large or malformed file) means no result.
export function readConsumerResult(path = CONSUMER_RESULT, now = Date.now(), owner = 0): ConsumerView | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== owner || stat.size > MAX_BYTES || (stat.mode & 0o022) !== 0) return null;
    const buffer = Buffer.alloc(MAX_BYTES);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, MAX_BYTES, 0)).toString("utf8");
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return null; }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).sort().join() !== "reason,state") return null;
    const ageSeconds = Math.min(CONSUMER_MAX_AGE_S, Math.max(0, Math.floor((now - stat.mtimeMs) / 1000)));
    return parseConsumer({ ...raw, ageSeconds });
  } catch { return null; } finally { closeSync(fd); }
}
