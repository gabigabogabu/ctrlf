import { appendTextLine, ensureDir, readJsonFileIfExists, writeJsonFile, atomicWriteFile, removeFileIfExists } from './storage.ts';
import type { IndexRecord } from './types.ts';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { rm } from 'node:fs/promises';

export class IndexStore {
  constructor(private root: string) {}

  private tableDir(table: string): string {
    return join(this.root, table, 'indexes');
  }

  private indexLogPath(table: string, indexName: string): string {
    return join(this.tableDir(table), `index_${indexName}.log`);
  }

  private indexMetaPath(table: string): string {
    return join(this.tableDir(table), `indexes.meta.json`);
  }

  private indexKeyDir(table: string, indexName: string): string {
    return join(this.tableDir(table), `keys_${indexName}`);
  }

  private encodeKey(key: string): string {
    return Buffer.from(key).toString('base64url');
  }

  private keyFilePath(table: string, indexName: string, skey: string): string {
    return join(this.indexKeyDir(table, indexName), this.encodeKey(skey) + '.txt');
  }

  async loadIndexMeta(table: string): Promise<Record<string, string>> {
    await ensureDir(this.tableDir(table));
    return readJsonFileIfExists(this.indexMetaPath(table), {});
  }

  async saveIndexMeta(table: string, meta: Record<string, string>): Promise<void> {
    await ensureDir(this.tableDir(table));
    await writeJsonFile(this.indexMetaPath(table), meta);
  }

  async appendIndexRecord(table: string, indexName: string, record: IndexRecord): Promise<void> {
    const path = this.indexLogPath(table, indexName);
    await appendTextLine(path, JSON.stringify(record));
    // Also append to per-key file for O(1) lookup
    const kdir = this.indexKeyDir(table, indexName);
    await ensureDir(kdir);
    const kpath = this.keyFilePath(table, indexName, record.key);
    await appendTextLine(kpath, record.pk);
  }

  // Index log remains for append-only history; lookups use per-key files.

  async rebuildIndex(table: string, indexName: string, records: IndexRecord[]): Promise<void> {
    // Overwrite index log atomically
    const path = this.indexLogPath(table, indexName);
    const lines = records.map((r) => JSON.stringify(r)).join("\n");
    await atomicWriteFile(path, lines ? lines + "\n" : "");
    // Rebuild per-key files
    const kdir = this.indexKeyDir(table, indexName);
    await rm(kdir, { recursive: true, force: true });
    await ensureDir(kdir);
    const grouped: Record<string, string[]> = {};
    for (const r of records) {
      (grouped[r.key] ||= []).push(r.pk);
    }
    for (const [key, pks] of Object.entries(grouped)) {
      const kpath = this.keyFilePath(table, indexName, key);
      const content = pks.join("\n") + (pks.length ? "\n" : "");
      await atomicWriteFile(kpath, content);
    }
  }

  async getPksForKey(table: string, indexName: string, skey: string): Promise<string[]> {
    const path = this.keyFilePath(table, indexName, skey);
    const file = Bun.file(path);
    if (!(await file.exists())) return [];
    const text = await file.text();
    return text
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  async addPkToKey(table: string, indexName: string, skey: string, pk: string): Promise<void> {
    const kdir = this.indexKeyDir(table, indexName);
    await ensureDir(kdir);
    const path = this.keyFilePath(table, indexName, skey);
    const file = Bun.file(path);
    if (await file.exists()) {
      const current = await file.text();
      const lines = current
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (lines.includes(pk)) return;
      await atomicWriteFile(path, current + (current.endsWith('\n') ? '' : '\n') + pk + '\n');
    } else {
      await atomicWriteFile(path, pk + '\n');
    }
  }

  async removePkFromKey(table: string, indexName: string, skey: string, pk: string): Promise<void> {
    const path = this.keyFilePath(table, indexName, skey);
    const file = Bun.file(path);
    if (!(await file.exists())) return;
    const current = await file.text();
    const filtered = current
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== pk);
    if (filtered.length === 0) {
      await removeFileIfExists(path);
    } else {
      await atomicWriteFile(path, filtered.join('\n') + '\n');
    }
  }

  async dropIndex(table: string, indexName: string): Promise<void> {
    const logPath = this.indexLogPath(table, indexName);
    const keyDir = this.indexKeyDir(table, indexName);
    await removeFileIfExists(logPath);
    await rm(keyDir, { recursive: true, force: true });
  }
}


