import type { DeploySummary, RunStartedEvent } from "../../../contract/src/index";
import type { ProjectRecord } from "../api-schemas";
import type {
  RegisteredTool,
  StandardSchemaWithJSON,
  ToolAnnotations,
  ToolCallback,
} from "@modelcontextprotocol/server";

export type ToolServer = {
  registerTool<
    OutputArgs extends StandardSchemaWithJSON,
    InputArgs extends StandardSchemaWithJSON | undefined = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    handler: ToolCallback<InputArgs>,
  ): RegisteredTool;
};

export type ApiResponseClient = {
  get(this: void, path: string): Promise<Response>;
  post(this: void, path: string, body?: unknown): Promise<Response>;
  put(this: void, path: string, body: unknown): Promise<Response>;
  delete(this: void, path: string): Promise<Response>;
};

export type SseReadResult = {
  logs: string;
  error?: string;
  structuredError?: { code: string; message: string };
  deploy?: DeploySummary;
  run?: RunStartedEvent;
};

export type ToolContext = {
  apiResponse: ApiResponseClient;
  resolveProject(this: void, name: string): Promise<ProjectRecord>;
  readErrorMessage(this: void, res: Response): Promise<string>;
  readSSE(this: void, res: Response, options?: { stopAfterRun?: boolean }): Promise<SseReadResult>;
};
