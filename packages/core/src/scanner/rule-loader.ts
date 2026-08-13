/**
 * Plugin rule discovery: loads third-party {@link ScanRule}s from a directory
 * of ES module files. Each `.mjs` (or `.js`) file may export a single rule,
 * an array of rules, or a factory function returning either.
 *
 * 中文说明：本文件实现插件规则发现功能：从一个目录中的 ES 模块文件中
 * 加载第三方 {@link ScanRule} 规则。每个 `.mjs`（或 `.js`）文件可以导出一个
 * 单条规则、一个规则数组，或者一个返回上述内容的工厂函数。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ScanRule } from './types.js';

/** Default directory scanned for third-party rule plugins. */
/** 默认扫描第三方规则插件的目录：`~/.npm-safe/rules`。 */
export function getDefaultRulesDir(): string {
  return path.join(os.homedir(), '.npm-safe', 'rules');
}

/** A rule exported by a plugin module, or a factory producing one. */
/** 插件模块的导出类型：单条规则、规则数组，或产生二者的工厂函数。 */
export type RuleModuleExport =
  | ScanRule
  | ScanRule[]
  | (() => ScanRule | ScanRule[]);

/** Result of loading one plugin file. */
/** 单个插件文件加载后的结果。 */
export interface LoadedRuleFile {
  /** Absolute path of the loaded file. */
  /** 已加载文件的绝对路径。 */
  readonly filePath: string;
  /** Rules exported by the file. */
  /** 该文件导出的规则列表。 */
  readonly rules: ScanRule[];
}

/** Normalize a module export into an array of rules. */
/** 将模块导出内容规范化为规则数组。 */
function toRules(exported: RuleModuleExport | undefined): ScanRule[] {
  if (exported === undefined) return [];
  // 若导出的是工厂函数，先调用它取得实际内容。
  const resolved = typeof exported === 'function' ? exported() : exported;
  if (Array.isArray(resolved)) {
    // 数组形式：过滤掉不符合规则结构的非法元素。
    return resolved.filter(
      (r): r is ScanRule => r !== null && typeof r === 'object' && 'id' in r,
    );
  }
  // 单对象形式：仅当带有 `id` 字段时才视为有效规则。
  if (resolved !== null && typeof resolved === 'object' && 'id' in resolved) {
    return [resolved as ScanRule];
  }
  return [];
}

/**
 * Load all rule plugin files from a directory.
 *
 * Files are read in lexical order so rule order is deterministic. Invalid
 * files are skipped — a broken plugin must not take down the whole scan.
 *
 * 中文说明：按字典序读取文件，保证规则加载顺序是确定的。无效文件会被
 * 跳过——一个损坏的插件绝不能拖垮整个扫描流程。
 *
 * @param dir - Directory to scan for `*.mjs` / `*.js` rule files.
 * @returns Per-file load results for every successfully loaded file.
 */
export async function loadRulesFromDirectory(
  dir?: string,
): Promise<LoadedRuleFile[]> {
  const target = dir ?? getDefaultRulesDir();
  let entries: string[];
  try {
    // 仅收集 .mjs / .js 文件并按名称排序，保证确定性。
    entries = fs
      .readdirSync(target)
      .filter((f) => f.endsWith('.mjs') || f.endsWith('.js'))
      .sort();
  } catch {
    return []; // Directory does not exist — nothing to load.
    // 目录不存在，无需加载任何内容。
  }

  const results: LoadedRuleFile[] = [];
  for (const entry of entries) {
    const filePath = path.join(target, entry);
    try {
      // 通过 file:// URL 动态导入插件模块（webpackIgnore 防止打包器静态解析）。
      const mod = (await import(
        /* webpackIgnore: true */ pathToFileURL(filePath).href
      )) as Record<string, unknown>;
      // Prefer a named `rule` / `rules` export, fall back to `default`.
      // 优先采用命名的 `rule` / `rules` 导出，其次回退到 `default` 导出。
      const candidate = mod.rule ?? mod.rules ?? mod.default;
      const rules = toRules(candidate as RuleModuleExport);
      if (rules.length > 0) {
        results.push({ filePath, rules });
      }
    } catch {
      // Skip unparseable plugin files silently.
      // 静默跳过无法解析的插件文件。
    }
  }
  return results;
}
