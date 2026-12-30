/**
 * 本插件自带的最小结构类型。
 *
 * 刻意不从 pi / pi-ai 导入类型：pi-ai 的 compat 入口标注了「ModelManager 迁移后删除」，
 * 且 pi-coding-agent 1.12.0 的 exports 已不再暴露 `./extensions` 子路径（文档里的写法失效）。
 * 结构类型 + 运行时能力探测（typeof 判断）比绑死版本更耐改。
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** pi registerProvider({ models }) 里的一条模型（ProviderModelConfig 的结构子集） */
export interface ProviderModelConfig {
  id: string;
  name: string;
  api?: string;
  type?: "chat";
  input: Array<"text" | "image">;
  reasoning: boolean;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  rank?: number;
  label?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  [key: string]: unknown;
}

/** 传给 streamSimple 的模型对象（pi-ai Model 的结构子集） */
export interface PiModel {
  id: string;
  provider?: string;
  api: string;
  name?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

export interface TranscriptContext {
  messages: unknown[];
  [key: string]: unknown;
}

/** pi-ai StreamOptions 的结构子集（原样透传给内置实现） */
export interface StreamOptions {
  apiKey?: string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  sessionId?: string;
  onPayload?: (payload: unknown, model: unknown) => unknown;
  onResponse?: (response: unknown, model: unknown) => void;
  [key: string]: unknown;
}

export interface AssistantMessageEvent {
  type: string;
  [key: string]: unknown;
}

/** pi-ai AssistantMessageEventStream 的最小面：造错误事件要用 push/end */
export interface AssistantEventStream extends AsyncIterable<AssistantMessageEvent> {
  push(event: AssistantMessageEvent): void;
  end(): void;
}

/** pi 持久化的 OAuth 凭据（自定义键会一并写进 auth.json） */
export interface OAuthCredentials {
  refresh: string;
  access: string;
  expires: number;
  [key: string]: unknown;
}

export interface OAuthLoginCallbacks {
  onAuth?(args: { url: string; instructions?: string }): void | Promise<void>;
  onProgress?(message: string): void;
  signal?: AbortSignal;
}

export interface OAuthConfig {
  name: string;
  login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
  refreshToken(credential: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials>;
  getApiKey(credential: OAuthCredentials): string;
}

export interface RefreshModelsContext {
  credential?: OAuthCredentials;
  allowNetwork?: boolean;
  force?: boolean;
  signal?: AbortSignal;
}

export interface ExtensionContext {
  hasUI?: boolean;
  mode?: string;
  cwd?: string;
  ui?: Record<string, unknown>;
  modelRegistry?: unknown;
  [key: string]: unknown;
}

export interface ProviderRegistration {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  authHeader?: boolean;
  models?: ProviderModelConfig[];
  refreshModels?(ctx: RefreshModelsContext): Promise<ProviderModelConfig[]>;
  getDefaultModelId?(): string;
  oauth?: OAuthConfig;
  streamSimple?(
    model: PiModel,
    context: TranscriptContext,
    options?: StreamOptions,
  ): AssistantEventStream | Promise<AssistantEventStream>;
}

export interface ExtensionAPI {
  registerProvider(provider: string, config: ProviderRegistration): void;
  registerTool?(definition: {
    name: string;
    label?: string;
    description?: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    defaultActive?: boolean;
    parameters: Record<string, unknown>;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ): Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }>;
    [key: string]: unknown;
  }): void;
  getActiveTools?(): string[];
  setActiveTools?(names: readonly string[]): void;
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler(args: string, ctx: ExtensionContext): void | Promise<void>;
    },
  ): void;
  on?(
    event: string,
    handler: (data: unknown, ctx: ExtensionContext) => void | Promise<void>,
  ): void;
  [key: string]: unknown;
}
