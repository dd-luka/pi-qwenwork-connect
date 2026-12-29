/**
 * pi-ai compat 边界（本插件唯一依赖的 pi 内部模块）。
 *
 * compat 入口在 pi-ai 中标注「ModelManager 迁移后删除」，所以对外只暴露：
 * streamFor() / errorStream() / pushErrorEvent()。真到删除那天，把下面 4 行 import 换成
 * `@earendil-works/pi-ai/api/openai-completions.lazy` 等直接路径即可，其余代码不动。
 */

import {
  anthropicMessagesApi,
  createAssistantMessageEventStream,
  googleGenerativeAIApi,
  openAICompletionsApi,
  openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";

import type {
  AssistantEventStream,
  PiModel,
  StreamOptions,
  TranscriptContext,
} from "./types.ts";

export type BuiltinStreamSimple = (
  model: PiModel,
  context: TranscriptContext,
  options?: StreamOptions,
) => AssistantEventStream;

/** pi-ai 的 api 标识 → 内置 streamSimple 实现 */
const IMPLEMENTATIONS: Record<string, () => { streamSimple: BuiltinStreamSimple }> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
};

export function supportsApi(api: string | undefined): boolean {
  return api !== undefined && Object.hasOwn(IMPLEMENTATIONS, api);
}

export function streamFor(api: string): BuiltinStreamSimple {
  const factory = IMPLEMENTATIONS[api];
  if (factory === undefined) {
    throw new Error(`qwenwork-connect: 不支持的 pi-ai api "${api}"`);
  }
  return factory().streamSimple;
}

const emptyUsage = () => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** 统一构造 pi 的 error 事件，避免两处字段格式分叉 */
export function pushErrorEvent(
  stream: AssistantEventStream,
  model: PiModel,
  api: string,
  message: string,
): void {
  stream.push({
    type: "error",
    reason: "error",
    error: {
      role: "assistant",
      content: [],
      api,
      provider: model.provider ?? "qwenwork",
      model: model.id,
      usage: emptyUsage(),
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
    },
  });
}

/**
 * pi 期望 streamSimple 返回事件流；失败也要以 error 事件收尾，
 * 否则 TUI / pi-web 会停在「正在生成」而没有提示。
 */
export function errorStream(model: PiModel, message: string): AssistantEventStream {
  const stream = createAssistantMessageEventStream() as unknown as AssistantEventStream;
  pushErrorEvent(stream, model, model.api, message);
  stream.end();
  return stream;
}

export { createAssistantMessageEventStream };
