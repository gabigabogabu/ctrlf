import { ensureDir, listDir, readJsonFile } from './storage.ts';
import { rename as fsRename, rm as fsRm, stat as fsStat } from 'node:fs/promises';
import { IndexStore } from './index_store.ts';
import type { TableSchema } from './schema.ts';
import { Table } from './table.ts';

export class Database {
  private indexStore: IndexStore;
  private tables: Map<string, Table<any>> = new Map();

  constructor(private root: string) {
    this.indexStore = new IndexStore(root);
  }

  table<T extends Record<string, any>>(name: string, options: { schema: TableSchema<T> }): Table<T> {
    const table = new Table<T>(this.root, name, { schema: options.schema, indexStore: this.indexStore });
    this.tables.set(name, table as unknown as Table<any>);
    return table;
  }

  async init(): Promise<void> {
    await ensureDir(this.root);
    const entries = await listDir(this.root);
    for (const name of entries) {
      const metaPath = `${this.root}/${name}/table.meta.json`;
      const file = Bun.file(metaPath);
      if (!(await file.exists())) continue;
      try {
        const meta = await readJsonFile<{ schema: any }>(metaPath);
        const tbl = new Table<any>(this.root, name, {
          schema: meta.schema,
          indexStore: this.indexStore,
        });
        await tbl.init();
        this.tables.set(name, tbl);
      } catch {
        console.error(`Failed to load table: ${name}`);
        // ignore malformed table directories
      }
    }
  }

  async cmd(expression: string): Promise<any> {
    const names = Array.from(this.tables.keys());
    const values = names.map((n) => this.tables.get(n));
    // Evaluate expression with tables bound as named parameters
    const fn = new Function(
      ...names,
      `return (async () => {
        const create_table = (name, options) => this.create_table(name, options);
        const drop_table = (name) => this.drop_table(name);
        const rename_table = (oldName, newName) => this.rename_table(oldName, newName);
        return (${expression});
      })()`
    );
    const result = await (fn as any).call(this, ...values);
    // Normalize: if result is a Query-like async iterable, collect into array
    let normalized = result;
    if (result && typeof result === 'object' && Symbol.asyncIterator in (result as any)) {
      const arr: any[] = [];
      for await (const v of result as any) arr.push(v);
      normalized = arr;
    }
    return this.formatJsLiteral(normalized);
  }

  async create_table<T extends Record<string, any>>(name: string, options: { schema: TableSchema<T> }): Promise<Table<T>> {
    const tbl = this.table<T>(name, options);
    await tbl.init();
    return tbl;
  }

  async drop_table(name: string): Promise<void> {
    const existing = this.tables.get(name);
    if (!existing) return;
    this.tables.delete(name);
    const path = `${this.root}/${name}`;
    await fsRm(path, { recursive: true, force: true });
  }

  async rename_table(oldName: string, newName: string): Promise<void> {
    if (oldName === newName) return;
    if (!this.tables.has(oldName)) throw new Error(`Table not found: ${oldName}`);
    if (this.tables.has(newName)) throw new Error(`Table already exists: ${newName}`);
    const oldPath = `${this.root}/${oldName}`;
    const newPath = `${this.root}/${newName}`;
    await fsRename(oldPath, newPath);
    // Recreate table instance with new name
    const meta = await readJsonFile<{ schema: any }>(`${newPath}/table.meta.json`);
    const tbl = new Table<any>(this.root, newName, { schema: meta.schema, indexStore: this.indexStore });
    await tbl.init();
    this.tables.delete(oldName);
    this.tables.set(newName, tbl);
  }

  async cmdStr(expression: string): Promise<string> {
    const result = await this.cmd(expression);
    return this.formatJsLiteral(result);
  }

  private formatJsLiteral(value: unknown): string {
    const isPlainObject = (v: any) => typeof v === 'object' && v !== null && !Array.isArray(v);
    const quote = (s: string) => '\'' + s.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + '\'';
    const isValidIdentifier = (k: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k);
    const formatKey = (k: string) => (isValidIdentifier(k) ? k : quote(k));
    const priorityOrder = ['id', 'email', 'name'];
    const sortKeys = (keys: string[]): string[] => {
      return [...keys].sort((a, b) => {
        const ia = priorityOrder.indexOf(a);
        const ib = priorityOrder.indexOf(b);
        if (ia !== -1 || ib !== -1) {
          if (ia === -1) return 1;
          if (ib === -1) return -1;
          return ia - ib;
        }
        return a.localeCompare(b);
      });
    };
    const print = (v: any): string => {
      if (Array.isArray(v)) {
        return `[${v.map((e) => print(e)).join(', ')}]`;
        }
      if (typeof v === 'string') return quote(v);
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      if (v === null) return 'null';
      if (isPlainObject(v)) {
        const rawKeys = Object.keys(v);
        const isRowLike = rawKeys.some((k) => k === 'id' || k === 'email' || k === 'name');
        const keys = isRowLike ? sortKeys(rawKeys) : [...rawKeys].sort((a, b) => a.localeCompare(b));
        const entries = keys.map((k) => `${formatKey(k)}: ${print(v[k])}`);
        return `{ ${entries.join(', ')} }`;
      }
      return quote(String(v));
    };
    return print(value as any);
  }
}


