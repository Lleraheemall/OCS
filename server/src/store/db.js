import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_DB = {
  rooms: [],
  participants: [],
  messages: [],
  rtc_sessions: [],
};

function isObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function normalizeDbShape(raw) {
  if (!isObject(raw)) return structuredClone(DEFAULT_DB);

  return {
    rooms: Array.isArray(raw.rooms) ? raw.rooms : [],
    participants: Array.isArray(raw.participants) ? raw.participants : [],
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    rtc_sessions: Array.isArray(raw.rtc_sessions) ? raw.rtc_sessions : [],
  };
}

export class JsonDb {
  /**
   * @param {{ filePath: string | URL }} opts
   */
  constructor({ filePath }) {
    this.filePath =
      filePath instanceof URL
        ? fileURLToPath(filePath)
        : typeof filePath === "string" && filePath.startsWith("file:")
          ? fileURLToPath(new URL(filePath))
          : filePath;
    this._queue = Promise.resolve();
  }

  async ensure() {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });

    try {
      await fs.access(this.filePath);
    } catch {
      await this._atomicWrite(DEFAULT_DB, { skipEnsure: true });
    }
  }

  /**
   * Read without taking the write lock (fast path).
   * Suitable when caller won't immediately write.
   */
  async read() {
    await this.ensure();
    const txt = await fs.readFile(this.filePath, "utf8");
    try {
      return normalizeDbShape(JSON.parse(txt));
    } catch {
      // If file is corrupted/partial for any reason, do not throw here:
      // keep service bootable; treat as empty db.
      return structuredClone(DEFAULT_DB);
    }
  }

  /**
   * Serialize all writes via an in-process queue.
   * @template T
   * @param {(db: any) => (T|Promise<T>)} fn
   * @returns {Promise<T>}
   */
  transact(fn) {
    const run = async () => {
      const db = await this.read();
      const result = await fn(db);
      await this._atomicWrite(db);
      return result;
    };

    // Ensure the queue keeps flowing even if a task rejects.
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async _atomicWrite(db, { skipEnsure = false } = {}) {
    if (!skipEnsure) await this.ensure();

    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    const tmp = path.join(
      dir,
      `.${base}.tmp-${process.pid}-${Date.now()}-${Math.random()
        .toString(16)
        .slice(2)}`,
    );

    const payload = JSON.stringify(db, null, 2) + "\n";
    await fs.writeFile(tmp, payload, "utf8");

    // Atomic replace on same filesystem.
    await fs.rename(tmp, this.filePath);
  }
}

