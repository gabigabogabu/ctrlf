export type PrimaryKey = string;

export interface StoredRow<T> {
  key: PrimaryKey;
  value: T;
}

export interface IndexRecord {
  key: string; // serialized index key
  pk: PrimaryKey;
}


