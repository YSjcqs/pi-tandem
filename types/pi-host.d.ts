/**
 * 宿主模块的最小类型声明。
 *
 * Pi 在运行时通过 jiti 把 `@earendil-works/pi-*` / `typebox` 映射到自己的副本，
 * 但这些包不在本工程的 node_modules 里。这里只声明扩展实际用到的符号，
 * 让 `tsc --noEmit` 与 VSCode 补全在任何机器上都不需要本地绝对路径。
 */

declare module "@earendil-works/pi-coding-agent" {
  export interface ExtensionContext {
    ui: {
      notify(message: string, type?: "info" | "warning" | "error"): void;
      setStatus(key: string, text: string | undefined): void;
      select(title: string, options: string[]): Promise<string | undefined>;
      confirm(title: string, message: string): Promise<boolean>;
    };
    hasUI: boolean;
    signal: AbortSignal | undefined;
    model?: { id: string; provider: string };
    modelRegistry?: { refresh(options?: unknown): Promise<unknown> };
  }
  export interface ExtensionCommandContext extends ExtensionContext {}
  export interface ExtensionAPI {
    registerProvider(provider: unknown): void;
    registerCommand(name: string, options: {
      description?: string;
      getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null | Promise<{ value: string; label: string }[] | null>;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
    }): void;
    on(event: string, handler: (...args: any[]) => any): void;
    exec(command: string, args: string[], options?: unknown): Promise<unknown>;
  }
}

declare module "@earendil-works/pi-ai" {
  export type Api = string;
  export interface Model<TApi = Api> {
    id: string;
    name: string;
    api: TApi;
    provider: string;
    baseUrl: string;
    input: string[];
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    reasoning: boolean;
    contextWindow: number;
    maxTokens: number;
    [key: string]: unknown;
  }
  export interface Provider {
    id: string;
    name: string;
    auth: unknown;
    getModels(): readonly Model[];
    refreshModels?(context: RefreshModelsContext): Promise<void>;
    stream(model: Model, context: unknown, options?: StreamOptions): unknown;
    streamSimple(model: Model, context: unknown, options?: StreamOptions): unknown;
  }
  export interface RefreshModelsContext {
    stored?: { models: readonly Model[] };
    allowNetwork: boolean;
    signal: AbortSignal;
    publish(publication: { persist?: unknown; update?: () => void }): Promise<boolean>;
  }
  export interface ProviderStreams {
    stream(model: unknown, context: unknown, options?: StreamOptions): unknown;
    streamSimple(model: unknown, context: unknown, options?: StreamOptions): unknown;
  }
  export interface StreamOptions {
    sessionId?: string;
    signal?: AbortSignal;
    [key: string]: unknown;
  }
}

declare module "@earendil-works/pi-ai/compat" {
  import type { ProviderStreams } from "@earendil-works/pi-ai";
  export function openAICompletionsApi(): ProviderStreams;
  export function anthropicMessagesApi(): ProviderStreams;
}

declare module "typebox" {
  export const Type: unknown;
}
