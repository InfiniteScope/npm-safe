/**
 * Optional usage telemetry for @npm-safe/core.
 *
 * Telemetry is opt-in (disabled by default). When enabled, command runs and
 * scan outcomes are aggregated into `~/.npm-safe/telemetry.json`:
 * counters per event type, security-level distribution, error counts, and a
 * rolling window of recent events. Nothing is sent anywhere — the data stays
 * local and can be exported or reset via the `npm-safe telemetry` CLI.
 *
 * 中文说明：本文件实现 @npm-safe/core 的可选用量遥测功能。
 * 遥测默认关闭（opt-in），开启后会将命令运行与扫描结果聚合并写入
 * `~/.npm-safe/telemetry.json`：包含各类事件计数器、安全级别分布、
 * 错误计数以及最近事件的滚动窗口。数据完全保存在本地，不会上传到
 * 任何服务器，可通过 `npm-safe telemetry` 命令导出或重置。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A single recorded telemetry event. */
/** 单条遥测事件记录：描述一次命令执行（如 check、ci、search）的完整统计信息。 */
export interface TelemetryEvent {
  /** Event type, e.g. `check`, `ci`, `search`. */
  readonly event: string;
  /** ISO-8601 timestamp. */
  readonly timestamp: string;
  /** Number of packages scanned by this event. */
  readonly packageCount?: number;
  /** Wall-clock duration of the command, in milliseconds. */
  readonly durationMs?: number;
  /** Security-level distribution across scanned packages. */
  readonly levels?: Readonly<Record<string, number>>;
  /** Error message when the event failed. */
  readonly error?: string;
}

/** Shape of the persisted telemetry file. */
/** 持久化遥测文件（telemetry.json）的整体结构。 */
export interface TelemetryState {
  /** Whether telemetry collection is enabled. */
  readonly enabled: boolean;
  /** ISO-8601 timestamp of when telemetry was first enabled. */
  readonly since?: string;
  /** Per-event counters. */
  readonly counts: Readonly<Record<string, number>>;
  /** Total packages scanned across all events. */
  readonly totalPackagesScanned: number;
  /** Security-level distribution across all scanned packages. */
  readonly levelTotals: Readonly<Record<string, number>>;
  /** Number of failed events. */
  readonly totalErrors: number;
  /** Rolling window of recent events (newest last, capped). */
  readonly recentEvents: readonly TelemetryEvent[];
}

/** Default location of the telemetry file. */
/** 返回遥测文件的默认路径：`~/.npm-safe/telemetry.json`。 */
export function getDefaultTelemetryPath(): string {
  return path.join(os.homedir(), ".npm-safe", "telemetry.json");
}

// 最近事件滚动窗口的最大容量，超出后丢弃最旧的记录。
const MAX_RECENT_EVENTS = 200;

/**
 * Aggregates and persists local usage telemetry. Thread-safe per instance;
 * concurrent instances may race on the file, which is acceptable for a
 * single-user CLI.
 *
 * 中文说明：TelemetryManager 负责本地使用遥测数据的聚合与持久化。
 * 每个实例内部是线程安全的；多个并发实例可能同时读写同一个文件，
 * 对单用户 CLI 场景而言这种竞争是可以接受的。
 */
export class TelemetryManager {
  private readonly filePath: string;
  private state: TelemetryState;

  constructor(filePath?: string) {
    // 未显式指定路径时使用默认路径，并在初始化时加载已有状态。
    this.filePath = filePath ?? getDefaultTelemetryPath();
    this.state = this.load();
  }

  private load(): TelemetryState {
    try {
      // 读取并解析 JSON 文件；缺省字段回退到默认值。
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<TelemetryState>;
      return {
        enabled: parsed.enabled ?? false,
        since: parsed.since,
        counts: parsed.counts ?? {},
        totalPackagesScanned: parsed.totalPackagesScanned ?? 0,
        levelTotals: parsed.levelTotals ?? {},
        totalErrors: parsed.totalErrors ?? 0,
        recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(-MAX_RECENT_EVENTS) : [],
      };
    } catch {
      // 文件不存在或解析失败时，返回一个全新的空状态（遥测视为未启用）。
      return {
        enabled: false,
        counts: {},
        totalPackagesScanned: 0,
        levelTotals: {},
        totalErrors: 0,
        recentEvents: [],
      };
    }
  }

  private save(): void {
    try {
      // 确保目录存在后，将当前状态以美化格式写回磁盘。
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2));
    } catch {
      // Best-effort persistence; in-memory state remains valid.
      // 尽力而为的持久化：写入失败时内存中的状态仍然有效。
    }
  }

  /** Whether telemetry collection is enabled. */
  /** 当前是否已启用遥测收集。 */
  isEnabled(): boolean {
    return this.state.enabled;
  }

  /** Enable telemetry collection. */
  /** 启用遥测收集：记录启用时间并立即持久化。 */
  enable(): void {
    if (!this.state.enabled) {
      this.state = {
        ...this.state,
        enabled: true,
        since: new Date().toISOString(),
      };
      this.save();
    }
  }

  /** Disable telemetry collection (keeps existing data). */
  /** 禁用遥测收集（保留已收集的历史数据，不删除文件）。 */
  disable(): void {
    if (this.state.enabled) {
      this.state = { ...this.state, enabled: false };
      this.save();
    }
  }

  /**
   * Record a telemetry event. No-op while telemetry is disabled.
   *
   * 中文说明：记录一条遥测事件。遥测未启用时该方法为空操作（不记录）。
   */
  record(event: TelemetryEvent): void {
    if (!this.state.enabled) return;

    // 先基于当前状态生成新的计数字段，避免直接修改共享状态。
    const counts = { ...this.state.counts };
    counts[event.event] = (counts[event.event] ?? 0) + 1;

    // 累加本次事件中各安全级别的扫描包数量。
    const levelTotals = { ...this.state.levelTotals };
    if (event.levels) {
      for (const [level, count] of Object.entries(event.levels)) {
        levelTotals[level] = (levelTotals[level] ?? 0) + count;
      }
    }

    // 合并计数器、扫描总量与错误数，并把新事件追加到滚动窗口（超出容量自动截断）。
    this.state = {
      ...this.state,
      counts,
      totalPackagesScanned: this.state.totalPackagesScanned + (event.packageCount ?? 0),
      levelTotals,
      totalErrors: this.state.totalErrors + (event.error ? 1 : 0),
      recentEvents: [...this.state.recentEvents, event].slice(-MAX_RECENT_EVENTS),
    };
    this.save();
  }

  /** Current aggregated telemetry state. */
  /** 返回当前聚合后的遥测状态快照。 */
  getState(): TelemetryState {
    return this.state;
  }

  /** Clear all collected telemetry data. */
  /** 清空所有已收集的遥测数据（启用状态与启用时间保留）。 */
  reset(): void {
    this.state = {
      enabled: this.state.enabled,
      since: this.state.enabled ? new Date().toISOString() : undefined,
      counts: {},
      totalPackagesScanned: 0,
      levelTotals: {},
      totalErrors: 0,
      recentEvents: [],
    };
    this.save();
  }
}
