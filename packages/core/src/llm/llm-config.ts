/**
 * LLM provider configuration persistence and runtime resolution.
 *
 * {@link LlmConfigManager} reads/writes the `~/.npm-safe/llm.json` file. The
 * configuration is optional: when no API key is configured and no supported
 * environment variable is present, LLM scanning is silently disabled and the
 * rest of the engine keeps working normally.
 *
 * API keys are stored in plain text at the configured path. The file is created
 * with `0o600` permissions when possible (best effort on Windows).
 *
 * 本模块负责 LLM 提供商配置的持久化与运行时解析。
 * LlmConfigManager 读写 `~/.npm-safe/llm.json` 文件。配置是可选
 * 的：当未配置 API Key 且环境中也不存在受支持的密钥时，LLM 扫描
 * 会静默禁用，引擎其余功能照常工作。API Key 以明文存储，文件创建
 * 时尽可能设置 0o600 权限（Windows 上尽力而为）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLlmProvider, LlmProviderType } from './provider.js';
import type { LlmProviderOptions, LlmScanProvider } from './provider.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_INPUT_CHARS = 12_000;
const DEFAULT_MAX_TOKENS = 2000;

// 各提供商对应的环境变量映射表：API Key / Base URL / 模型名。
const ENV_KEY_MAP: Readonly<Record<LlmProviderType, string>> = {
  [LlmProviderType.OpenAi]: 'OPENAI_API_KEY',
  [LlmProviderType.Gemini]: 'GEMINI_API_KEY',
  [LlmProviderType.Anthropic]: 'ANTHROPIC_API_KEY',
};

const ENV_BASE_URL_MAP: Readonly<Record<LlmProviderType, string>> = {
  [LlmProviderType.OpenAi]: 'OPENAI_BASE_URL',
  [LlmProviderType.Gemini]: 'GEMINI_BASE_URL',
  [LlmProviderType.Anthropic]: 'ANTHROPIC_BASE_URL',
};

const ENV_MODEL_MAP: Readonly<Record<LlmProviderType, string>> = {
  [LlmProviderType.OpenAi]: 'OPENAI_MODEL',
  [LlmProviderType.Gemini]: 'GEMINI_MODEL',
  [LlmProviderType.Anthropic]: 'ANTHROPIC_MODEL',
};

/** Persisted LLM configuration. */
/** 持久化的 LLM 配置结构，与 llm.json 文件内容一一对应。 */
export interface LlmConfig {
  /** Whether LLM scanning is enabled. */
  readonly enabled: boolean;
  /** Backend provider. */
  readonly provider: LlmProviderType;
  /** API key (optional; environment variable fallback is supported). */
  readonly apiKey?: string;
  /** Base URL of the LLM API endpoint. */
  readonly baseUrl?: string;
  /** Model identifier to use. */
  readonly model?: string;
  /** Request timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Maximum README characters to send to the model. */
  readonly maxInputChars?: number;
  /** Anthropic maximum response tokens. */
  readonly maxTokens?: number;
}

/** Runtime status of the LLM integration, safe to display. */
/** LLM 集成的运行时状态（可安全展示给用户，API Key 已脱敏）。 */
export interface LlmStatus {
  /** Whether LLM scanning is enabled. */
  readonly enabled: boolean;
  /** Backend provider. */
  readonly provider: LlmProviderType;
  /** Whether an API key is available (from config or env). */
  readonly configured: boolean;
  /** Model identifier in use, if any. */
  readonly model?: string;
  /** Base URL in use, if any. */
  readonly baseUrl?: string;
  /** Masked API key (e.g. `"sk-****1234"`), or `undefined`. */
  readonly apiKey?: string;
}

/** Returns the default path for the LLM configuration file. */
/** 返回 LLM 配置文件的默认路径（~/.npm-safe/llm.json）。 */
export function getDefaultLlmConfigPath(): string {
  return path.join(os.homedir(), '.npm-safe', 'llm.json');
}

/** Masks an API key for display: keeps the first 4 and last 4 characters. */
/** 对 API Key 脱敏显示：仅保留前 4 位与后 4 位，其余以 * 代替。 */
function maskApiKey(key: string | undefined): string | undefined {
  if (!key) return undefined;
  if (key.length <= 8) return '*'.repeat(key.length);
  return `${key.slice(0, 4)}${'*'.repeat(key.length - 8)}${key.slice(-4)}`;
}

/**
 * Loads, mutates, and persists LLM provider configuration.
 *
 * Thread-safe per instance; concurrent instances may race on the file, which is
 * acceptable for a single-user desktop tool.
 *
 * 负责加载、修改并持久化 LLM 提供商配置。
 * 单实例内线程安全；多实例并发写同一文件时可能竞争，对单用户桌面工具可接受。
 */
export class LlmConfigManager {
  private readonly filePath: string;
  private config: LlmConfig;

  constructor(filePath?: string) {
    this.filePath = filePath ?? getDefaultLlmConfigPath();
    this.config = this.load();
  }

  /** Load (or initialize) the config file. */
  /** 从磁盘加载配置文件（文件缺失或解析失败时返回默认配置）。 */
  private load(): LlmConfig {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LlmConfig>;
      return this.normalize(parsed);
    } catch {
      return this.normalize({});
    }
  }

  /** Persist the current configuration to disk. */
  /** 将当前配置写回磁盘（自动创建目录并尽可能设置 0o600 权限）。 */
  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.config, null, 2));
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // Ignore platforms/filesystems where chmod is unsupported.
      }
    } catch {
      // Best-effort persistence; in-memory config remains valid.
    }
  }

  /** Normalize a partial config into a full config with defaults. */
  /** 将部分配置规范化为带默认值的完整配置（校验 provider 取值合法性）。 */
  private normalize(input: Partial<LlmConfig>): LlmConfig {
    const provider =
      input.provider && Object.values(LlmProviderType).includes(input.provider)
        ? input.provider
        : LlmProviderType.OpenAi;
    return {
      enabled: input.enabled ?? false,
      provider,
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      model: input.model,
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxInputChars: input.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS,
      maxTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
    };
  }

  /** Returns the current persisted config, including the raw API key. */
  getConfig(): LlmConfig {
    return this.config;
  }

  /** Returns a masked status view suitable for display. */
  /** 返回适合展示的脱敏状态视图（内部会解析生效的 API Key 并脱敏）。 */
  getStatus(): LlmStatus {
    const resolved = this.resolveApiKey();
    return {
      enabled: this.config.enabled,
      provider: this.config.provider,
      configured: !!resolved,
      model: this.resolveModel(),
      baseUrl: this.resolveBaseUrl(),
      apiKey: maskApiKey(resolved),
    };
  }

  /** Update the persisted config. */
  /** 按传入的更新项合并配置，并立即持久化到磁盘。 */
  setConfig(update: Partial<LlmConfig>): void {
    const nextApiKey = update.apiKey !== undefined ? update.apiKey : this.config.apiKey;
    const next: LlmConfig = {
      enabled: update.enabled ?? this.config.enabled,
      provider: update.provider && Object.values(LlmProviderType).includes(update.provider)
        ? update.provider
        : this.config.provider,
      apiKey: nextApiKey,
      baseUrl: update.baseUrl !== undefined ? update.baseUrl : this.config.baseUrl,
      model: update.model !== undefined ? update.model : this.config.model,
      timeoutMs: update.timeoutMs ?? this.config.timeoutMs,
      maxInputChars: update.maxInputChars ?? this.config.maxInputChars,
      maxTokens: update.maxTokens ?? this.config.maxTokens,
    };
    this.config = next;
    this.save();
  }

  /**
   * Resolve the effective API key, preferring the persisted config and falling
   * back to a provider-specific environment variable.
   * 解析生效的 API Key：优先使用配置文件中的值，其次回退到
   * 当前提供商对应的环境变量。
   */
  private resolveApiKey(): string | undefined {
    if (this.config.apiKey && this.config.apiKey.trim().length > 0) {
      return this.config.apiKey.trim();
    }
    const envKey = ENV_KEY_MAP[this.config.provider];
    return process.env[envKey]?.trim() || undefined;
  }

  /** Resolve the effective base URL. */
  private resolveBaseUrl(): string | undefined {
    return this.config.baseUrl?.trim() || process.env[ENV_BASE_URL_MAP[this.config.provider]]?.trim() || undefined;
  }

  /** Resolve the effective model. */
  private resolveModel(): string | undefined {
    return this.config.model?.trim() || process.env[ENV_MODEL_MAP[this.config.provider]]?.trim() || undefined;
  }

  /**
   * Create a configured {@link LlmScanProvider} if LLM scanning is enabled and
   * an API key is available; otherwise return `undefined`.
   * 当 LLM 扫描已启用且存在可用 API Key 时，创建配置好的 LlmScanProvider；
   * 否则返回 undefined（不启用 LLM 扫描）。
   */
  createProvider(): LlmScanProvider | undefined {
    const apiKey = this.resolveApiKey();
    if (!this.config.enabled || !apiKey) return undefined;

    const options: LlmProviderOptions = {
      provider: this.config.provider,
      apiKey,
      baseUrl: this.resolveBaseUrl(),
      model: this.resolveModel(),
      timeoutMs: this.config.timeoutMs,
      maxInputChars: this.config.maxInputChars,
      maxTokens: this.config.maxTokens,
    };
    return createLlmProvider(options);
  }

  /**
   * Test whether the current configuration can connect to the provider.
   *
   * Returns `false` when the provider is not configured or disabled.
   * 测试当前配置能否连通提供商；提供商未配置或扫描被禁用时返回 false。
   */
  async testConnection(): Promise<boolean> {
    const provider = this.createProvider();
    if (!provider) return false;
    return provider.testConnection();
  }
}
