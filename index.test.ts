import { describe, it, expect, beforeEach } from 'bun:test';
import { rm } from 'node:fs/promises';
import { Database } from './engine/database.ts';

const DATA_DIR = './data-test';

async function createDb(): Promise<Database> {
  await rm(DATA_DIR, { recursive: true, force: true });
  const db = new Database(DATA_DIR);
  await db.init();
  return db;
}

describe('DB DSL', () => {
  let db: Database;

  beforeEach(async () => {
    db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.add_index('by_id', (u) => u.id)");
    await db.cmd("users.insert({ id: '1', email: 'abc@test.com', name: 'Alice' })");
    await db.cmd("users.insert({ id: '2', email: 'abc2@test.com', name: 'Bob' })");
  });

  it('filters and maps via plan query', async () => {
    const ids = await db.cmd("users.filter((u) => u.email === 'abc@test.com').map((u) => u.id)");
    expect(ids).toEqual("['1']");
  });

  it('looks up via O(1) index', async () => {
    const rows = await db.cmd("users.indexes['by_email']('abc@test.com')");
    expect(rows).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice' }]");
  });

  it('looks up by id via O(1) index', async () => {
    const rows = await db.cmd("users.indexes['by_id']('1')");
    expect(rows).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice' }]");
  });

  it('index returns multiple entries with same key', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.insert({ id: '1', email: 'shared@test.com', name: 'Alice' })");
    await db.cmd("users.insert({ id: '2', email: 'shared@test.com', name: 'Bob' })");
    await db.cmd("users.insert({ id: '3', email: 'unique@test.com', name: 'Charlie' })");

    const sharedEmailRows = await db.cmd("users.indexes['by_email']('shared@test.com')");
    expect(sharedEmailRows).toEqual("[{ id: '1', email: 'shared@test.com', name: 'Alice' }, { id: '2', email: 'shared@test.com', name: 'Bob' }]");

    const uniqueEmailRows = await db.cmd("users.indexes['by_email']('unique@test.com')");
    expect(uniqueEmailRows).toEqual("[{ id: '3', email: 'unique@test.com', name: 'Charlie' }]");

    const nonExistentRows = await db.cmd("users.indexes['by_email']('nonexistent@test.com')");
    expect(nonExistentRows).toEqual("[]");
  });

  it('reduces to count', async () => {
    const count = await db.cmd("users.reduce(0, (acc, u) => acc + 1)");
    expect(count).toBe("2");
  });

  it('reduce count & group by email', async () => {
    const count = await db.cmd("users.reduce({}, (acc, u) => { acc[u.email] = (acc[u.email] || 0) + 1; return acc; })");
    expect(count).toEqual("{ 'abc@test.com': 1, 'abc2@test.com': 1 }");
  });

  it('updates rows and maintains indexes', async () => {
    const updated = await db.cmd("users.filter((u) => u.email === 'abc@test.com').update((u) => ({ ...u, name: 'Alice Updated' }))");
    expect(updated).toBe("1");
    const after = await db.cmd("users.indexes['by_email']('abc@test.com')");
    expect(after).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice Updated' }]");
  });

  it('deletes rows and maintains indexes', async () => {
    const deleted = await db.cmd("users.filter((u) => u.email === 'abc2@test.com').delete()");
    expect(deleted).toBe("1");
    const after = await db.cmd("users.indexes['by_email']('abc2@test.com')");
    expect(after).toEqual("[]");
  });

  it('fails on syntax error in command', async () => {
    await expect(db.cmd("users.filter(")).rejects.toThrow();
  });

  it('fails when referencing unknown table', async () => {
    await expect(db.cmd("does_not_exist.filter(u => true)")).rejects.toThrow();
  });

  it('rejects insert with missing required field', async () => {
    await expect(db.cmd("users.insert({ id: '3' })")).rejects.toThrow();
  });

  it('rejects insert with wrong field type', async () => {
    await expect(db.cmd("users.insert({ id: '3', email: 123 })")).rejects.toThrow();
  });

  it('rejects insert with extra/unknown field', async () => {
    await expect(db.cmd("users.insert({ id: '3', email: 'x@test.com', extra: true })")).rejects.toThrow();
  });

  it('restarts on existing data and still works', async () => {
    const ROOT = './data-test-restart';
    await rm(ROOT, { recursive: true, force: true });
    // First instance creates data
    let db = new Database(ROOT);
    await db.init();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.add_index('by_id', (u) => u.id)");
    await db.cmd("users.insert({ id: '1', email: 'abc@test.com', name: 'Alice' })");

    // Simulate restart with same root
    db = new Database(ROOT);
    await db.init();

    const after = await db.cmd("users.indexes['by_email']('abc@test.com')");
    expect(after).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice' }]");
  });
});

describe('tables', () => {
  it ('creates a table', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.insert({ id: '1', email: 'abc@test.com', name: 'Alice' })");

    const rows = await db.cmd("users.indexes['by_email']('abc@test.com')");
    expect(rows).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice' }]");
  });

  it('renames a table and preserves data/indexes', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.insert({ id: '1', email: 'abc@test.com', name: 'Alice' })");

    await db.cmd("rename_table('users', 'people')");

    const rows = await db.cmd("people.indexes['by_email']('abc@test.com')");
    expect(rows).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice' }]");
  });

  it('drops a table and removes its data', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.insert({ id: '1', email: 'abc@test.com', name: 'Alice' })");

    await db.cmd("drop_table('users')");

    await expect(db.cmd("users.reduce(0, (a,u)=>a+1)"))
      .rejects.toThrow();
  });
});

describe('indexes', () => {
  it('adds index and supports lookups on existing rows', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.insert({ id: '1', email: 'late@test.com', name: 'Late' })");
    await db.cmd("users.insert({ id: '2', email: 'other@test.com', name: 'Other' })");

    // Add index after data exists
    await db.cmd("users.add_index('by_email', (u) => u.email)");

    const found = await db.cmd("users.indexes['by_email']('late@test.com')");
    expect(found).toEqual("[{ id: '1', email: 'late@test.com', name: 'Late' }]");
  });

  it('removes an index and lookups stop working', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.insert({ id: '1', email: 'abc@test.com', name: 'Alice' })");
    const before = await db.cmd("users.indexes['by_email']('abc@test.com')");
    expect(before).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice' }]");
    await db.cmd("users.remove_index('by_email')");
    const after = await db.cmd("users.indexes['by_email']('abc@test.com')");
    expect(after).toEqual("[]");
  });

  it('updates an index and rebuilds keys', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.insert({ id: '1', email: 'abc@test.com', name: 'Alice' })");
    // Change index to use name instead of email
    await db.cmd("users.update_index('by_email', (u) => u.name)");
    const byOldKey = await db.cmd("users.indexes['by_email']('abc@test.com')");
    expect(byOldKey).toEqual("[]");
    const byNewKey = await db.cmd("users.indexes['by_email']('Alice')");
    expect(byNewKey).toEqual("[{ id: '1', email: 'abc@test.com', name: 'Alice' }]");
  });

  it('fails when referencing unknown table (index lookup)', async () => {
    const db = await createDb();
    await expect(db.cmd("unknown.indexes['x']('y')")).rejects.toThrow();
  });
});

describe('columns', () => {
  it('adds a non-optional column with default and rebuilds indexes', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await db.cmd("users.insert({ id: '1', email: 'a@test.com' })");
    await db.cmd("users.add_column('name', { type: 'string' }, 'Unknown')");
    const rows = await db.cmd("users.indexes['by_email']('a@test.com')");
    expect(rows).toEqual("[{ id: '1', email: 'a@test.com', name: 'Unknown' }]");
  });

  it('drops a column and updates schema/rows', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string' } } })");
    await db.cmd("users.insert({ id: '1', email: 'a@test.com', name: 'A' })");
    await db.cmd("users.drop_column('name', { force: true })");
    const rows = await db.cmd("users.filter(u => u.id === '1')");
    expect(rows).toEqual("[{ id: '1', email: 'a@test.com' }]");
  });

  it('renames a column and rewrites affected index extractors', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, mail: { type: 'string' } } })");
    await db.cmd("users.add_index('by_mail', (u) => u.mail)");
    await db.cmd("users.insert({ id: '1', mail: 'a@test.com' })");
    await db.cmd("users.rename_column('mail', 'email')");
    const byOld = await db.cmd("users.indexes['by_mail']('a@test.com')");
    expect(byOld).toEqual("[{ id: '1', email: 'a@test.com' }]");
  });

  it('alters a column type with transform', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, age: { type: 'string' } } })");
    await db.cmd("users.insert({ id: '1', age: '10' })");
    await db.cmd("users.alter_column('age', { type: 'number' }, (v) => Number(v))");
    const rows = await db.cmd("users.filter(u => u.id === '1').map(u => u.age)");
    expect(rows).toEqual("[10]");
  });

  it('add_column without default on existing rows throws', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' } } })");
    await db.cmd("users.insert({ id: '1' })");
    await expect(db.cmd("users.add_column('age', { type: 'number' })")).rejects.toThrow();
  });

  it('drop_column used by index without force throws', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' } } })");
    await db.cmd("users.add_index('by_email', (u) => u.email)");
    await expect(db.cmd("users.drop_column('email')")).rejects.toThrow();
  });

  it('rename_column to existing name throws', async () => {
    const db = await createDb();
    await db.cmd("create_table('users', { schema: { id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', optional: true } } })");
    await expect(db.cmd("users.rename_column('name', 'email')")).rejects.toThrow();
  });

});
