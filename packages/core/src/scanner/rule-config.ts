/**
 * Per-rule configuration: enable/disable, severity overrides, and free-form
 * options. Configuration is persisted as JSON (default
 * `~/.npm-safe/rules.json`) and can be managed at runtime through the
 * {@link RuleConfigManager}.
 *
 * 中文说明：本文件实现每条扫描规则的配置管理：启用/禁用、严重级别覆盖
 * 以及自由格式的选项。配置以 JSON 形式持久化（默认保存在
 * `~/.npm-safe/rules.json`），可在运行时通过 {@link RuleConfigManager} 管理。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Severity } from './types.js';

/** Free-form options passed to a rule at match time. */
/** 规则匹配时传入的自由格式选项（键值对结构，内容由规则自身解释）。 */
export type RuleOptions = Readonly<Record<string, unknown>>;

/** Per-rule configuration overrides. */
/** 单条规则的配置覆盖项。 */
export interface RuleConfig {
  /** Whether the rule is enabled. Defaults to the rule's own default. */
  readonly enabled?: boolean;
  /** Severity override applied to findings produced by the rule. */
  readonly severity?: Severity;
  /** Free-form options made available to the rule implementation. */
  readonly options?: RuleOptions;
}

/** Shape of the persisted rules configuration file. */
/** 持久化的规则配置文件（rules.json）的整体结构。 */
export interface RuleConfigFile {
  /** Per-rule overrides keyed by rule id. */
  /** 以规则 ID 为键、按规则维度存放的配置覆盖项。 */
  readonly rules: Readonly<Record<string, RuleConfig>>;
}

/** Default location of the rules configuration file. */
/** 返回规则配置文件的默认路径：`~/.npm-safe/rules.json`。 */
export function getDefaultRulesConfigPath(): string {
  return path.join(os.homedir(), '.npm-safe', 'rules.json');
}

/**
 * Loads, mutates, and persists per-rule configuration. Thread-safe per
 * instance; concurrent instances may race on the file, which is acceptable
 * for a single-user desktop tool.
 *
 * 中文说明：RuleConfigManager 负责按规则加载、修改并持久化配置。
 * 每个实例内部是线程安全的；多个实例并发读写同一文件可能产生竞争，
 * 对单用户桌面工具而言可以接受。
 */
export class RuleConfigManager {
  private readonly filePath: string;
  private config: RuleConfigFile;

  /**
   * @param filePath - Path to the JSON config file.
   */
  constructor(filePath?: string) {
    // 未显式指定路径时使用默认路径，并在初始化时加载已有配置。
    this.filePath = filePath ?? getDefaultRulesConfigPath();
    this.config = this.load();
  }

  /** Load (or initialize) the config file. */
  /** 加载配置文件；文件不存在或损坏时初始化为空配置。 */
  private load(): RuleConfigFile {
    try {
      // 读取并解析 JSON，rules 字段缺省时回退为空对象。
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<RuleConfigFile>;
      return { rules: parsed.rules ?? {} };
    } catch {
      return { rules: {} };
    }
  }

  /** Persist the current configuration to disk. */
  /** 将当前配置持久化到磁盘（先确保目录存在，再以美化格式写入）。 */
  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.config, null, 2));
    } catch {
      // Best-effort persistence; in-memory config remains valid.
      // 尽力而为的持久化：写入失败时内存中的配置仍然有效。
    }
  }

  /** Get the configuration for a single rule, or `undefined` if unset. */
  /** 获取单条规则的配置；未配置时返回 `undefined`。 */
  getRule(ruleId: string): RuleConfig | undefined {
    return this.config.rules[ruleId];
  }

  /** Whether a rule is enabled, honoring config overrides. */
  /** 判断规则是否启用：优先采用配置中的覆盖值，否则使用规则自身默认值。 */
  isEnabled(ruleId: string, defaultEnabled: boolean): boolean {
    const rule = this.config.rules[ruleId];
    return rule?.enabled ?? defaultEnabled;
  }

  /** Severity override for a rule, or `undefined` if not overridden. */
  getSeverityOverride(ruleId: string): Severity | undefined {
    return this.config.rules[ruleId]?.severity;
  }

  /** Options for a rule, or `{}` if none are configured. */
  getOptions(ruleId: string): RuleOptions {
    return this.config.rules[ruleId]?.options ?? {};
  }

  /** Enable or disable a rule (persisted). */
  /** 启用或禁用规则，并持久化到磁盘。 */
  setEnabled(ruleId: string, enabled: boolean): void {
    // 获取可变视图后与已有配置合并，再写回磁盘。
    const rules = this.mutableRules();
    const existing = rules[ruleId] ?? {};
    rules[ruleId] = { ...existing, enabled };
    this.save();
  }

  /** Override a rule's severity (persisted). `undefined` clears the override. */
  /** 覆盖规则的严重级别并持久化；传入 `undefined` 表示清除覆盖。 */
  setSeverity(ruleId: string, severity: Severity | undefined): void {
    const rules = this.mutableRules();
    const existing = rules[ruleId] ?? {};
    if (severity === undefined) {
      // 清除覆盖时从已有配置中剔除 severity 字段。
      const { severity: _removed, ...rest } = existing;
      rules[ruleId] = rest;
    } else {
      rules[ruleId] = { ...existing, severity };
    }
    this.save();
  }

  /** Set a rule's options (persisted). */
  setOptions(ruleId: string, options: RuleOptions): void {
    const rules = this.mutableRules();
    const existing = rules[ruleId] ?? {};
    rules[ruleId] = { ...existing, options };
    this.save();
  }

  /** All configured rule ids. */
  /** 返回所有已配置过（无论启用与否）的规则 ID 列表。 */
  getConfiguredRuleIds(): string[] {
    return Object.keys(this.config.rules);
  }

  /** Mutable view of the rules map for writing. */
  /** 返回规则映射的可写视图，供各 setter 方法修改后统一持久化。 */
  private mutableRules(): Record<string, RuleConfig> {
    return this.config.rules as Record<string, RuleConfig>;
  }
}
