/**
 * SQLite connection manager for @npm-safe/core.
 *
 * Owns a single `better-sqlite3` connection, configures WAL-mode pragmas for
 * safe concurrent reads, and runs the migration list declared in
 * {@link ./schema.ts} on construction. This module is pure connection +
 * migration management — no query helpers, no caching, no business logic.
 *
 * @module store/database
 */
// 本模块是 @npm-safe/core 的 SQLite 连接管理器：持有唯一的 better-sqlite3 连接，
// 配置 WAL 模式 pragma 以支持并发安全读取，并在构造时执行 schema.ts 中声明的迁移列表。
// 该模块只负责连接与迁移管理，不含查询助手、缓存或业务逻辑。

import Database from "better-sqlite3";
import {
  SCHEMA_SQL,
  getMigrationList,
  getInitialMigration,
  getCheckHistoryMigration,
} from "./schema.js";

/**
 * Error thrown by {@link DatabaseManager} when the underlying `better-sqlite3`
 * operation fails (open, pragma, migration). Wraps the original error so
 * callers can branch on a single typed error while still inspecting the cause.
 */
// 数据库管理器专用的类型化错误：包装底层 better-sqlite3 的打开、pragma 或迁移失败，
// 便于调用方按单一错误类型处理，同时仍可追溯原始 cause。
export class DatabaseManagerError extends Error {
  /**
   * @param message - Human-readable error message.
   * @param cause - The underlying error, if any.
   */
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "DatabaseManagerError";
  }
}

/**
 * Maps a migration file name to the SQL it should execute. Today only the
 * initial migration exists; future migrations add entries here.
 *
 * @param name - Migration file name from {@link getMigrationList}.
 * @returns The SQL string to run for that migration.
 */
// 将迁移文件名映射为要执行的 SQL。目前仅有初始迁移；未来新增迁移时在此登记。
function getMigrationSql(name: string): string {
  switch (name) {
    // 初始迁移：创建全部核心表。
    case "001_initial.sql":
      return getInitialMigration();
    // 检查历史迁移：创建 check_history 表。
    case "002_check_history.sql":
      return getCheckHistoryMigration();
    default:
      // 未登记的迁移名直接报错。
      throw new DatabaseManagerError(`Unknown migration: ${name}`);
  }
}

/**
 * Manages the lifecycle of a single SQLite database connection.
 *
 * On construction it opens the database file (creating it if missing),
 * applies WAL-mode and safety pragmas, then runs any unapplied migrations
 * from {@link getMigrationList} inside a transaction. The connection is
 * kept open and accessible via {@link DatabaseManager.getDb} until
 * {@link DatabaseManager.close} is called.
 */
// 数据库管理器类：管理单个 SQLite 连接的生命周期。
// 构造时打开（必要时创建）数据库文件、应用 WAL 及安全 pragma，
// 并在事务中执行所有尚未应用的迁移；连接保持打开直到调用 close()。
export class DatabaseManager {
  /** Underlying better-sqlite3 connection, or `null` after `close()`. */
  // 底层 better-sqlite3 连接；close() 之后为 null。
  private db: Database.Database | null;

  /**
   * Opens (or creates) the database at `dbPath`, configures pragmas, and
   * runs pending migrations. Throws {@link DatabaseManagerError} on any
   * failure during open, pragma, or migration.
   *
   * @param dbPath - Filesystem path to the SQLite database file.
   */
  constructor(dbPath: string) {
    // 打开数据库文件；fileMustExist=false 表示文件不存在时自动创建。
    try {
      this.db = new Database(dbPath, { fileMustExist: false });
    } catch (err) {
      // 打开失败时包装为 DatabaseManagerError 并携带原始错误。
      throw new DatabaseManagerError(
        `Failed to open database at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    // 依次应用连接级 pragma 与未执行的迁移。
    this.applyPragmas();
    this.runMigrations();
  }

  /**
   * Apply the connection-level pragmas: WAL journal mode, a 5s busy timeout,
   * NORMAL synchronous (safe under WAL), and foreign-key enforcement.
   */
  private applyPragmas(): void {
    // 连接级 pragma 列表：WAL 日志模式、5 秒忙超时、
    // NORMAL 同步级别（WAL 模式下安全）以及外键约束开启。
    const pragmas = [
      "journal_mode=WAL",
      "busy_timeout=5000",
      "synchronous=NORMAL",
      "foreign_keys=ON",
    ];
    // 逐个应用 pragma，任一失败则抛出包装错误。
    for (const stmt of pragmas) {
      try {
        this.db!.pragma(stmt);
      } catch (err) {
        throw new DatabaseManagerError(
          `Failed to apply pragma "${stmt}": ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
    }
  }

  /**
   * Run all migrations from {@link getMigrationList} that have not yet been
   * recorded in the `_migrations` table. The `_migrations` tracking table is
   * created idempotently first (it is also part of {@link SCHEMA_SQL}, but
   * we create it here so the very first migration can be recorded even when
   * the schema is empty).
   *
   * Each migration is applied in its own transaction; on success its name is
   * inserted into `_migrations`.
   */
  private runMigrations(): void {
    const db = this.db!;
    try {
      // 幂等创建 _migrations 迁移记录表；即使 schema 尚为空也必须存在，
      // 以便记录第一次迁移的执行结果。
      db.exec(`
        CREATE TABLE IF NOT EXISTS _migrations (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          name        TEXT NOT NULL UNIQUE,
          applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    } catch (err) {
      throw new DatabaseManagerError(
        `Failed to create _migrations tracking table: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    const selectApplied = db.prepare<string>(
      "SELECT name FROM _migrations WHERE name = ?",
    );

    const insertMigration = db.prepare<string>(
      "INSERT INTO _migrations (name) VALUES (?)",
    );

    const applyOne = (name: string, sql: string): void => {
      // 每条迁移在独立事务中执行：先执行 SQL，成功后写入迁移记录表。
      const tx = db.transaction(() => {
        db.exec(sql);
        insertMigration.run(name);
      });
      tx();
    };

    // 遍历迁移列表，跳过已应用过的迁移，仅执行未记录的迁移。
    for (const name of getMigrationList()) {
      const existing = selectApplied.get(name);
      if (existing !== undefined) {
        continue;
      }
      try {
        applyOne(name, getMigrationSql(name));
      } catch (err) {
        // 迁移失败时抛出带迁移名的包装错误，便于定位问题。
        throw new DatabaseManagerError(
          `Failed to apply migration "${name}": ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
    }
  }

  /**
   * Returns the underlying `better-sqlite3` connection. Throws if the
   * connection has been closed.
   *
   * @returns The active better-sqlite3 `Database` instance.
   */
  getDb(): Database.Database {
    // 连接已被关闭时禁止继续使用。
    if (this.db === null) {
      throw new DatabaseManagerError("Database is not open");
    }
    return this.db;
  }

  /**
   * Closes the database connection. Safe to call multiple times; subsequent
   * calls are no-ops. Throws {@link DatabaseManagerError} if the underlying
   * close fails.
   */
  close(): void {
    // 重复调用 close 是安全的：连接已关闭时直接返回（no-op）。
    if (this.db === null) {
      return;
    }
    try {
      this.db.close();
    } catch (err) {
      throw new DatabaseManagerError(
        `Failed to close database: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    } finally {
      // 无论关闭成功与否，都置空连接引用。
      this.db = null;
    }
  }

  /**
   * Whether the database connection is currently open.
   *
   * @returns `true` if the connection has not been closed.
   */
  isOpen(): boolean {
    return this.db !== null;
  }
}