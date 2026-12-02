import fs from 'node:fs';
import path from 'node:path';

/**
 * File-backed state under data/. All paths are relative to the data root.
 *
 * Dry runs use an overlay: reads prefer the overlay and fall back to the real data,
 * writes go only to the overlay (data/dry-run/). That lets `scout → plan → draft` dry runs
 * chain together without touching real state.
 *
 * `writable` restricts which relative paths may be written (the secretary's permission boundary).
 */
export class Store {
  constructor(
    readonly root: string,
    readonly opts: { overlay?: string; writable?: (rel: string) => boolean } = {},
  ) {}

  private writeRoot() {
    return this.opts.overlay ?? this.root;
  }

  private guard(rel: string) {
    const norm = path.posix.normalize(rel.replaceAll('\\', '/'));
    if (norm.startsWith('..') || path.isAbsolute(norm)) throw new Error(`refusing path outside data/: ${rel}`);
    if (this.opts.writable && !this.opts.writable(norm)) throw new Error(`write not permitted: ${norm}`);
    return norm;
  }

  /** Absolute path for reading (overlay first). */
  readPath(rel: string) {
    if (this.opts.overlay) {
      const o = path.join(this.opts.overlay, rel);
      if (fs.existsSync(o)) return o;
    }
    return path.join(this.root, rel);
  }

  writePath(rel: string) {
    const p = path.join(this.writeRoot(), this.guard(rel));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return p;
  }

  exists(rel: string) {
    return fs.existsSync(this.readPath(rel));
  }

  readJson<T>(rel: string, fallback: T): T {
    const p = this.readPath(rel);
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
  }

  writeJson(rel: string, value: unknown) {
    this.writeText(rel, JSON.stringify(value, null, 2) + '\n');
  }

  writeText(rel: string, text: string) {
    const p = this.writePath(rel);
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, p);
  }

  readText(rel: string): string | undefined {
    const p = this.readPath(rel);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined;
  }

  appendJsonl(rel: string, value: unknown) {
    fs.appendFileSync(this.writePath(rel), JSON.stringify(value) + '\n');
  }

  /** Base lines followed by overlay lines (so dry-run totals include real history). */
  readJsonl<T>(rel: string): T[] {
    const files = [path.join(this.root, rel)];
    if (this.opts.overlay) files.push(path.join(this.opts.overlay, rel));
    const out: T[] = [];
    for (const f of files) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as T);
        } catch {
          /* skip a torn line rather than crash the reader */
        }
      }
    }
    return out;
  }

  list(relDir: string): string[] {
    const names = new Set<string>();
    for (const r of [this.root, this.opts.overlay]) {
      if (!r) continue;
      const d = path.join(r, relDir);
      if (fs.existsSync(d)) for (const n of fs.readdirSync(d)) names.add(n);
    }
    return [...names].sort();
  }

  remove(rel: string) {
    const p = path.join(this.writeRoot(), this.guard(rel));
    fs.rmSync(p, { force: true });
  }

  /** Read-modify-write under a lock file, so the secretary and radar-cron don't clobber each other. */
  update<T>(rel: string, fallback: T, fn: (v: T) => T | void): T {
    return withLock(this.writePath(rel) + '.lock', () => {
      const cur = this.readJson(rel, fallback);
      const next = (fn(cur) ?? cur) as T;
      this.writeJson(rel, next);
      return next;
    });
  }
}

export function withLock<R>(lockPath: string, fn: () => R, staleMs = 30_000): R {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {
        /* raced with another remover */
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for lock ${lockPath}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { recursive: true, force: true });
  }
}
