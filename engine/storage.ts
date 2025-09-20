import { mkdir, rename, readdir, appendFile, rm, exists } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

export async function fileExists(path: string): Promise<boolean> {
  return await exists(path);
}

export async function atomicWriteFile(path: string, data: string | Uint8Array): Promise<void> {
  const dir = dirname(path);
  await ensureDir(dir);
  const tmp = path + '.tmp';
  await Bun.write(tmp, data);
  await rename(tmp, path);
}

export async function readJsonFile<T>(path: string): Promise<T> {
  const f = Bun.file(path);
  if (!(await f.exists())) {
    throw new Error(`File does not exist: ${path}`);
  }
  const text = await f.text();
  return JSON.parse(text) as T;
}

export async function readJsonFileIfExists<T>(path: string, fallback: T): Promise<T> {
  const f = Bun.file(path);
  if (!(await f.exists())) return fallback;
  const text = await f.text();
  return JSON.parse(text) as T;
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  const text = JSON.stringify(value, null, 2);
  await atomicWriteFile(path, text);
}

export async function listDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    console.error(`Failed to list directory: ${path}`);
    return [];
  }
}

export async function appendTextLine(path: string, text: string): Promise<void> {
  await ensureDir(dirname(path));
  await appendFile(path, text + "\n", { encoding: 'utf8' });
}

export async function removeFileIfExists(path: string): Promise<void> {
  try {
    await rm(path);
  } catch {
    console.error(`Failed to remove file: ${path}`);
  }
}


