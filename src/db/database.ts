import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { initializeSchema } from "./schema";

export type SqliteDatabase = Database.Database;

const defaultDatabasePath = path.resolve(process.cwd(), ".data", "healthtech1.sqlite");

export const createDatabase = (
  filename = process.env.SQLITE_DATABASE_PATH ?? defaultDatabasePath,
): SqliteDatabase => {
  if (filename !== ":memory:") {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
  }

  const db = new Database(filename);
  initializeSchema(db);
  return db;
};
