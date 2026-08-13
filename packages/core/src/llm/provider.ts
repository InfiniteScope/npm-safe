/**
 * Multi-provider LLM scan core.
 *
 * This module hosts the unified {@link LlmProviderOptions} interface, the
 * {@link LlmProviderType} enum, and the {@link createLlmProvider} factory
 * that dispatches to a concrete provider implementation. The OpenAI-
 * compatible provider ({@link OpenAICompatibleLlmProvider}) lives here as
 * the reference implementation; Gemini and Anthropic providers live in
 * sibling modules and are wired up through the factory.
 *
 * Shared parsing/validation helpers and the {@link LlmProviderError} class
 * are imported from {@link ./parse.js} so every provider reuses the same
 * logic instead of duplicating it.
 *
 * 本模块是多提供商 LLM 扫描核心：统一提供 LlmProviderOptions 接口、
 * LlmProviderType 枚举与 createLlmProvider 工厂函数，由工厂分发到
 * 具体的提供商实现。OpenAI 兼容实现（OpenAICompatibleLlmProvider）作为
 * 参考实现置于本模块；Gemini 与 Anthropic 实现在兄弟模块中，通过工厂接入。
 * 共享的解析/校验工具与 LlmProviderError 类取自 ./parse.js，避免各提供商重复实现。
 */

import type { LlmScanReport } from "../scanner/types.js";

import {
  LlmProviderError,
  SYSTEM_PROMPT,
  buildReport,
  parseJsonObject,
} from "./parse.js";
import { GeminiLlmProvider } from "./gemini.js";
import { AnthropicLlmProvider } from "./anthropic.js";

// Re-export LlmProviderError for backward compatibility: index.ts and the
// existing test suite import it from this module.
export { LlmProviderError } from "./parse.js";
// Re-export the concrete provider classes so tests and consumers can import
// them from this barrel module alongside the factory and shared types.
export { GeminiLlmProvider } from "./gemini.js";
export { AnthropicLlmProvider } from "./anthropic.js";

/**
 * Input passed to an LLM scan provider.
 * 传给 LLM 扫描提供商的输入：包含待扫描包的名称、版本、描述与 README 等。
 */
export interface LlmScanInput {
  readonly packageName: string;
  readonly version: string;
  readonly description: string;
  readonly readme: string;
  readonly packageJson?: Record<string, unknown>;
}

/**
 * Contract every LLM scan provider implements.
 * 每个 LLM 扫描提供商都必须实现的统一契约（扫描 + 连通性测试）。
 */
export interface LlmScanProvider {
  scan(input: LlmScanInput): Promise<LlmScanReport>;
  testConnection(): Promise<boolean>;
}

/**
 * Supported LLM provider backends.
 * 受支持的 LLM 提供商后端类型。
 */
export enum LlmProviderType {
  OpenAi = "openai",
  Gemini = "gemini",
  Anthropic = "anthropic",
}

/**
 * Unified options accepted by {@link createLlmProvider} and every concrete
 * provider constructor. Fields not relevant to a given backend are ignored
 * by that backend.
 * 统一配置项：createLlmProvider 与各具体构造函数均接受；与当前后端无关的字段会被忽略。
 */
export interface LlmProviderOptions {
  /** Backend to instantiate. @default {@link LlmProviderType.OpenAi} */
  readonly provider?: LlmProviderType;
  /** API key. Falls back to a backend-specific env var when omitted. */
  readonly apiKey?: string;
  /** Base URL of the LLM API endpoint. */
  readonly baseUrl?: string;
  /** Model identifier to use for completions. */
  readonly model?: string;
  /** Request timeout in milliseconds. @default 30000 */
  readonly timeoutMs?: number;
  /** Maximum README characters to send to the model. @default 12000 */
  readonly maxInputChars?: number;
  /** Anthropic-only maximum response tokens. @default 2000 */
  readonly maxTokens?: number;
}

/**
 * Deprecated alias for {@link LlmProviderOptions}.
 * @deprecated Use {@link LlmProviderOptions} instead.
 */
export type OpenAICompatibleLlmOptions = LlmProviderOptions;

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_INPUT_CHARS = 12_000;

/**
 * Construct an {@link LlmScanProvider} for the backend selected via
 * {@link LlmProviderOptions.provider}. Defaults to the OpenAI-compatible
 * provider.
 *
 * @param options - Provider configuration. When omitted, an OpenAI-
 * compatible provider is constructed with environment-derived defaults.
 * @returns A concrete {@link LlmScanProvider} instance.
 * 按 options.provider 指定的后端构造对应的 LlmScanProvider 实例；
 * 未指定时默认 OpenAI 兼容实现；省略参数时使用环境变量推导的默认配置。
 */
export function createLlmProvider(options?: LlmProviderOptions): LlmScanProvider {
  switch (options?.provider ?? LlmProviderType.OpenAi) {
    case LlmProviderType.Gemini:
      return new GeminiLlmProvider(options);
    case LlmProviderType.Anthropic:
      return new AnthropicLlmProvider(options);
    default:
      return new OpenAICompatibleLlmProvider(options);
  }
}

/**
 * OpenAI-compatible chat completions LLM scan provider.
 *
 * Talks to any endpoint that implements the `/chat/completions` surface
 * (OpenAI, Azure OpenAI, local LM Studio / Ollama OpenAI shims, etc.).
 * 兼容 OpenAI /chat/completions 接口的扫描提供商：可对接 OpenAI、
 * Azure OpenAI、本地 LM Studio / Ollama 等任何实现该接口的服务。
 */
export class OpenAICompatibleLlmProvider implements LlmScanProvider {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxInputChars: number;

  /**
   * @param options - Provider configuration. Env-var fallbacks:
   *   `apiKey` defaults to `process.env.OPENAI_API_KEY`.
   *   apiKey 缺省时回退到环境变量 OPENAI_API_KEY。
   */
  constructor(options: LlmProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.model = options.model ?? DEFAULT_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxInputChars = options.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS;
  }

  /** @inheritdoc */
  async scan(input: LlmScanInput): Promise<LlmScanReport> {
    // 未配置 API Key 时返回未启用状态，不阻断其他扫描流程。
    if (!this.apiKey) {
      return {
        enabled: false,
        reason: "LLM provider is not configured.",
      };
    }

    // 组装发送给模型的 JSON 载荷，README 截断到 maxInputChars 上限；
    // 要求模型以 JSON 对象格式输出，便于后续解析为扫描报告。
    const content = JSON.stringify({
      packageName: input.packageName,
      version: input.version,
      description: input.description,
      readme: input.readme.slice(0, this.maxInputChars),
      packageJson: input.packageJson,
    });
    const payload = await this.request({
      model: this.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content },
      ],
    });
    const parsed = parseJsonObject(payload);
    return buildReport(parsed, new Date().toISOString());
  }

  /** @inheritdoc */
  async testConnection(): Promise<boolean> {
    // 无 API Key 直接判定失败；否则发送最小请求验证连通性。
    if (!this.apiKey) return false;
    await this.request({
      model: this.model,
      messages: [{ role: "user", content: "Reply with OK." }],
      max_tokens: 3,
    });
    return true;
  }

  /**
   * Issue a POST to `/chat/completions` with timeout and error normalization.
   *
   * @param body - The JSON request body.
   * @returns The `choices[0].message.content` string from the response.
 * @throws {LlmProviderError} On network, timeout, HTTP, or shape errors.
 * 向 /chat/completions 发起 POST 请求：带超时控制与错误归一化，
 * 网络/超时/HTTP 状态/响应结构等异常统一抛出 LlmProviderError。
 */
  private async request(body: Record<string, unknown>): Promise<string> {
    if (!this.apiKey) {
      throw new LlmProviderError("LLM provider is not configured.");
    }
    // 通过 AbortController 与定时器实现请求超时自动中止。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new LlmProviderError(
          `LLM request failed with HTTP ${response.status}.`,
          response.status,
        );
      }
      const json = (await response.json()) as unknown;
      const content = readResponseContent(json);
      if (!content) throw new LlmProviderError("LLM response contained no content.");
      return content;
    } catch (error) {
      if (error instanceof LlmProviderError) throw error;
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new LlmProviderError("LLM request timed out.");
      }
      throw new LlmProviderError(
        `LLM request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Extract the `choices[0].message.content` string from an OpenAI-shaped
 * chat completion response. Returns `undefined` when the shape does not
 * match.
 *
 * @param value - The parsed JSON response body.
 * @returns The content string, or `undefined`.
 * 从 OpenAI 风格的 chat completion 响应中提取 choices[0].message.content，
 * 响应结构不符时返回 undefined。
 */
function readResponseContent(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const choices = (value as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = choices[0];
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { message?: { content?: unknown } }).message?.content;
  return typeof content === "string" ? content : undefined;
}