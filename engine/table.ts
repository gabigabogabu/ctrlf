import { ensureDir, readJsonFileIfExists, writeJsonFile, appendTextLine, fileExists, listDir, readJsonFile, removeFileIfExists } from './storage.ts';
import { validateRowAgainstTableSchema } from './schema.ts';
import type { TableSchema, FieldSchema } from './schema.ts';
import type { StoredRow } from './types.ts';
import { IndexStore } from './index_store.ts';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';

export type FilterPlan<T> = (row: T) => boolean;
export type MapPlan<T, U> = (row: T) => U;

export interface QueryPlan<T, U = T> {
  type: 'filter' | 'map';
  fn: FilterPlan<T> | MapPlan<any, any>;
}

export class Table<T extends Record<string, any>> {
  private logFile: string;
  private metaFile: string;
  private rowDir: string;
  private indexStore: IndexStore;
  private schema: TableSchema<T>;
  private indexSources: Record<string, string>; // name -> extractor source

  constructor(private root: string, private name: string, options: { schema: TableSchema<T>; indexStore: IndexStore }) {
    this.logFile = join(root, name, 'data.log');
    this.metaFile = join(root, name, 'table.meta.json');
    this.indexStore = options.indexStore;
    this.schema = options.schema;
    this.indexSources = {};
    this.rowDir = join(root, name, 'rows');
  }

  private async loadMeta(): Promise<void> {
    await ensureDir(join(this.root, this.name));
    const meta = await readJsonFileIfExists<{ schema: TableSchema<T> }>(this.metaFile, {
      schema: this.schema,
    });
    this.schema = meta.schema;
    this.indexSources = await this.indexStore.loadIndexMeta(this.name);
  }

  private async saveMeta(): Promise<void> {
    await writeJsonFile(this.metaFile, { schema: this.schema });
    await this.indexStore.saveIndexMeta(this.name, this.indexSources);
  }

  async init(): Promise<void> {
    await this.loadMeta();
    await this.saveMeta();
    await ensureDir(this.rowDir);
  }

  async insert(row: T): Promise<void> {
    validateRowAgainstTableSchema(row, this.schema);
    const uuid = crypto.randomUUID();
    // Enforce uniqueness by checking row file
    const rowPath = this.rowFilePath(uuid);
    if (await fileExists(rowPath)) {
      throw new Error(`Duplicate UUID '${uuid}' in table '${this.name}'`);
    }
    const stored: StoredRow<T> = { key: uuid, value: row };
    await appendTextLine(this.logFile, JSON.stringify(stored));
    // Persist row for O(1) retrieval by UUID
    await writeJsonFile(rowPath, row);
    // Update indexes
    for (const [indexName, extractorSrc] of Object.entries(this.indexSources)) {
      const extractor = this.rehydrateExtractor(extractorSrc);
      const key = extractor(row);
      const skey = Table.serializeIndexKey(key);
      await this.indexStore.appendIndexRecord(this.name, indexName, { key: skey, pk: uuid });
      await this.indexStore.addPkToKey(this.name, indexName, skey, uuid);
    }
  }

  async add_index(name: string, extractor: (row: T) => unknown): Promise<void> {
    if (this.indexSources[name]) return; // idempotent
    this.indexSources[name] = extractor.toString();
    await this.saveMeta();
    // Backfill: rebuild from existing rows
    const records: { key: string; pk: string }[] = [];
    for await (const [uuid, row] of this.iterateRowsWithUuid()) {
      const key = extractor(row);
      const skey = Table.serializeIndexKey(key);
      records.push({ key: skey, pk: uuid });
    }
    await this.indexStore.rebuildIndex(this.name, name, records);
  }

  async remove_index(name: string): Promise<void> {
    if (!this.indexSources[name]) return;
    delete this.indexSources[name];
    await this.saveMeta();
    await this.indexStore.dropIndex(this.name, name);
  }

  async update_index(name: string, newExtractor: (row: T) => unknown): Promise<void> {
    this.indexSources[name] = newExtractor.toString();
    await this.saveMeta();
    // Rebuild from existing rows with new extractor
    const records: { key: string; pk: string }[] = [];
    for await (const [uuid, row] of this.iterateRowsWithUuid()) {
      const key = newExtractor(row);
      const skey = Table.serializeIndexKey(key);
      records.push({ key: skey, pk: uuid });
    }
    await this.indexStore.rebuildIndex(this.name, name, records);
  }

  get indexes() {
    const self = this;
    return new Proxy(
      {},
      {
        get(_target, prop) {
          const indexName = String(prop);
          return async (key: unknown): Promise<T[]> => {
            const skey = Table.serializeIndexKey(key);
            const pks = await self.indexStore.getPksForKey(self.name, indexName, skey);
            const rows: (T | null)[] = await Promise.all(pks.map((pk) => self.getRowByPk(pk)));
            return rows.filter((r): r is T => r !== null);
          };
        },
      },
    ) as Record<string, (key: unknown) => Promise<T[]>>;
  }

  async *iterateRows(): AsyncIterable<T> {
    const files = await listDir(this.rowDir);
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const row = await readJsonFile<T>(join(this.rowDir, f));
      yield row;
    }
  }

  async *iterateRowsWithUuid(): AsyncIterable<[string, T]> {
    const files = await listDir(this.rowDir);
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const uuid = f.slice(0, -5); // remove .json extension
      const row = await readJsonFile<T>(join(this.rowDir, f));
      yield [uuid, row];
    }
  }

  private rehydrateExtractor(source: string): (row: T) => any {
    // Expect forms like: (u) => u.email OR function(u) { return u.email }
    // eslint-disable-next-line no-new-func
    const fn = new Function(`return (${source})`)();
    return fn as (row: T) => any;
  }

  static serializeIndexKey(key: unknown): string {
    return typeof key === 'string' ? `s:${key}` : typeof key === 'number' ? `n:${key}` : typeof key === 'boolean' ? `b:${key ? '1' : '0'}` : key === null ? 'null' : `u`;
  }

  filter(fn: FilterPlan<T>): Query<T, T> {
    return new Query<T, T>(this, [{ type: 'filter', fn }]);
  }

  map<U>(fn: MapPlan<T, U>): Query<T, U> {
    return new Query<T, U>(this, [{ type: 'map', fn }]);
  }

  async reduce<R>(seed: R, reducer: (acc: R, value: T) => R): Promise<R> {
    return new Query<T, T>(this, []).reduce(seed, reducer as any);
  }

  private async rebuildAllIndexes(): Promise<void> {
    for (const [indexName, extractorSrc] of Object.entries(this.indexSources)) {
      const extractor = this.rehydrateExtractor(extractorSrc);
      const records: { key: string; pk: string }[] = [];
      for await (const [uuid, row] of this.iterateRowsWithUuid()) {
        const key = extractor(row);
        const skey = Table.serializeIndexKey(key);
        records.push({ key: skey, pk: uuid });
      }
      await this.indexStore.rebuildIndex(this.name, indexName, records);
    }
  }

  private extractorUsesColumn(extractorSrc: string, column: string): boolean {
    const dot = new RegExp(`\\.${column}(\\W|$)`);
    const sq = new RegExp(`\\['${column}'\\]`);
    const dq = new RegExp(`\\[\"${column}\"\\]`);
    return dot.test(extractorSrc) || sq.test(extractorSrc) || dq.test(extractorSrc);
  }

  private rewriteExtractorForRename(extractorSrc: string, oldCol: string, newCol: string): string {
    // Best-effort string replacement for common property accesses
    extractorSrc = extractorSrc.replace(new RegExp(`\\.${oldCol}(\\W|$)`, 'g'), (m) => m.replace(`.${oldCol}`, `.${newCol}`));
    extractorSrc = extractorSrc.replace(new RegExp(`\\['${oldCol}'\\]`, 'g'), `['${newCol}']`);
    extractorSrc = extractorSrc.replace(new RegExp(`\\[\"${oldCol}\"\\]`, 'g'), `["${newCol}"]`);
    return extractorSrc;
  }

  async add_column(column: keyof T & string, field: FieldSchema, defaultValue?: unknown): Promise<void> {
    if ((this.schema as any)[column]) return; // idempotent add
    (this.schema as any)[column] = field;
    // Backfill existing rows
    for await (const [uuid, row] of this.iterateRowsWithUuid()) {
      if ((row as any)[column] === undefined) {
        // If not optional and no default provided, error
        if (!field.optional && defaultValue === undefined) {
          throw new Error(`Missing default for non-optional column '${column}'`);
        }
        (row as any)[column] = defaultValue;
        validateRowAgainstTableSchema(row as any, this.schema as any);
        await writeJsonFile(this.rowFilePath(uuid), row);
        await appendTextLine(this.logFile, JSON.stringify({ key: uuid, value: row } as StoredRow<T>));
      }
    }
    await this.saveMeta();
    await this.rebuildAllIndexes();
  }

  async drop_column(column: keyof T & string, options?: { force?: boolean }): Promise<void> {
    if (!(column in (this.schema as any))) return; // idempotent drop
    const affected = Object.entries(this.indexSources)
      .filter(([_, src]) => this.extractorUsesColumn(src, column as string))
      .map(([name]) => name);
    if (affected.length && !options?.force) {
      throw new Error(`Column '${column}' is used by indexes: ${affected.join(', ')}. Use force option to drop and remove affected indexes.`);
    }
    // Remove affected indexes if forced
    if (affected.length && options?.force) {
      for (const name of affected) {
        await this.remove_index(name);
      }
    }
    // Remove column from schema then rows
    const newSchema: any = { ...(this.schema as any) };
    delete newSchema[column];
    this.schema = newSchema;
    for await (const [uuid, row] of this.iterateRowsWithUuid()) {
      if ((row as any)[column] !== undefined) {
        delete (row as any)[column];
        validateRowAgainstTableSchema(row as any, this.schema as any);
        await writeJsonFile(this.rowFilePath(uuid), row);
        await appendTextLine(this.logFile, JSON.stringify({ key: uuid, value: row } as StoredRow<T>));
      }
    }
    await this.saveMeta();
    await this.rebuildAllIndexes();
  }

  async rename_column(oldName: keyof T & string, newName: string): Promise<void> {
    if (!(oldName in (this.schema as any))) return;
    if (newName in (this.schema as any)) throw new Error(`Target column '${newName}' already exists`);
    // Rename in schema
    const newSchema: any = {};
    for (const [k, v] of Object.entries(this.schema as any)) {
      if (k === oldName) newSchema[newName] = v as any;
      else newSchema[k] = v as any;
    }
    this.schema = newSchema as any;
    // Rewrite index extractors
    for (const [name, src] of Object.entries(this.indexSources)) {
      const rewritten = this.rewriteExtractorForRename(src, oldName as string, newName);
      this.indexSources[name] = rewritten;
    }
    // Update rows
    for await (const [uuid, row] of this.iterateRowsWithUuid()) {
      if (Object.prototype.hasOwnProperty.call(row, oldName)) {
        (row as any)[newName] = (row as any)[oldName];
        delete (row as any)[oldName];
        validateRowAgainstTableSchema(row as any, this.schema as any);
        await writeJsonFile(this.rowFilePath(uuid), row);
        await appendTextLine(this.logFile, JSON.stringify({ key: uuid, value: row } as StoredRow<T>));
      }
    }
    await this.saveMeta();
    await this.rebuildAllIndexes();
  }

  async alter_column(column: keyof T & string, field: FieldSchema, transform?: (oldValue: unknown) => unknown): Promise<void> {
    if (!(column in (this.schema as any))) throw new Error(`Column '${column}' does not exist`);
    const prevSchema = this.schema as any;
    (this.schema as any)[column] = field;
    for await (const [uuid, row] of this.iterateRowsWithUuid()) {
      const oldVal = (row as any)[column];
      let newVal = oldVal;
      if (transform) newVal = transform(oldVal);
      (row as any)[column] = newVal;
      validateRowAgainstTableSchema(row as any, this.schema as any);
      await writeJsonFile(this.rowFilePath(uuid), row);
      await appendTextLine(this.logFile, JSON.stringify({ key: uuid, value: row } as StoredRow<T>));
    }
    await this.saveMeta();
    await this.rebuildAllIndexes();
  }

  private rowFilePath(pk: string): string {
    return join(this.rowDir, `${pk}.json`);
  }

  private async getRowByPk(pk: string): Promise<T | null> {
    const path = this.rowFilePath(pk);
    if (!(await fileExists(path))) return null;
    return readJsonFile<T>(path);
  }

  async updateByPk(pk: string, updater: (row: T) => T): Promise<T> {
    const existing = await this.getRowByPk(pk);
    if (!existing) throw new Error(`Row not found for pk '${pk}'`);
    const updated = updater(existing);
    validateRowAgainstTableSchema(updated, this.schema);
    await writeJsonFile(this.rowFilePath(pk), updated);
    await appendTextLine(this.logFile, JSON.stringify({ key: pk, value: updated } satisfies StoredRow<T>));
    // Update indexes: remove old keys, add new keys
    for (const [indexName, extractorSrc] of Object.entries(this.indexSources)) {
      const extractor = this.rehydrateExtractor(extractorSrc);
      const oldKey = Table.serializeIndexKey(extractor(existing));
      const newKey = Table.serializeIndexKey(extractor(updated));
      if (oldKey !== newKey) {
        await this.indexStore.removePkFromKey(this.name, indexName, oldKey, pk);
        await this.indexStore.addPkToKey(this.name, indexName, newKey, pk);
        await this.indexStore.appendIndexRecord(this.name, indexName, { key: newKey, pk });
      }
    }
    return updated;
  }

  async deleteByPk(pk: string): Promise<void> {
    const existing = await this.getRowByPk(pk);
    if (!existing) return;
    // Remove from indexes
    for (const [indexName, extractorSrc] of Object.entries(this.indexSources)) {
      const extractor = this.rehydrateExtractor(extractorSrc);
      const key = Table.serializeIndexKey(extractor(existing));
      await this.indexStore.removePkFromKey(this.name, indexName, key, pk);
      // Note: we keep append-only log for history; could add a tombstone if desired
    }
    // Remove row file
    const path = this.rowFilePath(pk);
    await removeFileIfExists(path);
  }
}

export class Query<T extends Record<string, any>, U = T> {
  constructor(private table: Table<T>, private plans: QueryPlan<any, any>[]) {}

  filter(fn: FilterPlan<U>): Query<T, U> {
    this.plans.push({ type: 'filter', fn });
    return this as any;
  }

  map<V>(fn: MapPlan<U, V>): Query<T, V> {
    this.plans.push({ type: 'map', fn });
    return (this as unknown) as Query<T, V>;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<U, void, unknown> {
    for await (const row of this.table.iterateRows()) {
      let current: any = row;
      let keep = true;
      for (const step of this.plans) {
        if (step.type === 'filter') {
          if (!(step.fn as (r: any) => boolean)(current)) {
            keep = false;
            break;
          }
        } else if (step.type === 'map') {
          current = (step.fn as (r: any) => any)(current);
        }
      }
      if (keep) {
        yield current as U;
      }
    }
  }

  async reduce<R>(seed: R, reducer: (acc: R, value: U) => R): Promise<R> {
    let acc: R = seed;
    for await (const current of this) {
      acc = reducer(acc, current as U);
    }
    return acc;
  }

  async update(mutator: (row: U extends T ? T : never) => T): Promise<number> {
    let updated = 0;
    for await (const [uuid, row] of this.table['iterateRowsWithUuid']()) {
      let include = true;
      let current: any = row;
      for (const step of this.plans) {
        if (step.type === 'filter') {
          if (!(step.fn as (r: any) => boolean)(current)) {
            include = false;
            break;
          }
        } else if (step.type === 'map') {
          // mapping means we cannot update reliably
          include = false;
          break;
        }
      }
      if (!include) continue;
      await this.table.updateByPk(uuid, (mutator as any));
      updated++;
    }
    return updated;
  }

  async delete(): Promise<number> {
    let deleted = 0;
    for await (const [uuid, row] of this.table['iterateRowsWithUuid']()) {
      let include = true;
      let current: any = row;
      for (const step of this.plans) {
        if (step.type === 'filter') {
          if (!(step.fn as (r: any) => boolean)(current)) {
            include = false;
            break;
          }
        } else if (step.type === 'map') {
          include = false;
          break;
        }
      }
      if (!include) continue;
      await this.table.deleteByPk(uuid);
      deleted++;
    }
    return deleted;
  }
}


