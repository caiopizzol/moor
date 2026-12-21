import type {
  CreateCronRequest,
  CreateProjectRequest,
  SetEnvVarsRequest,
  UpdateCronRequest,
  UpdateProjectRequest,
} from "@moor-sh/contract";
import { parseErrorMessage } from "@moor-sh/contract";
import {
  authStatusSchema,
  dnsSchema,
  buildOutputSchema,
  containerStatsSchema,
  cronSchema,
  cronsSchema,
  envVarsSchema,
  execSchema,
  logsSchema,
  messageSchema,
  okSchema,
  portMappingsSchema,
  projectHistorySchema,
  projectSchema,
  projectsSchema,
  runSchema,
  runsSchema,
  serverStatsSchema,
  terminalSessionsSchema,
  undefinedSchema,
} from "./api-schemas";

export type {
  ContainerStats,
  Cron,
  EnvVar,
  PortMapping,
  Project,
  ProjectHistory,
  Run,
  TerminalSession,
} from "@moor-sh/contract";

type ResponseParser<T> = (value: unknown) => T;
const parse =
  <T>(schema: { parse: (value: unknown) => T }): ResponseParser<T> =>
  (value) =>
    schema.parse(value);

async function request<T>(path: string, parser: ResponseParser<T>, opts?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (res.status === 401 && !path.startsWith("/api/auth/")) {
    window.dispatchEvent(new CustomEvent("moor:unauthorized"));
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    throw new Error(`${res.status}: ${await readErrorMessage(res)}`);
  }
  if (res.status === 204) return parser(undefined);
  return parser(await res.json());
}

export const api = {
  auth: {
    status: async (): Promise<{ authenticated: boolean; needsSetup?: true }> => {
      try {
        return (
          (await request("/api/auth/status", parse(authStatusSchema))) ?? {
            authenticated: false,
          }
        );
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("503:")) {
          return { authenticated: false, needsSetup: true };
        }
        throw err;
      }
    },
    login: (password: string) =>
      request("/api/auth/login", parse(okSchema), {
        method: "POST",
        body: JSON.stringify({ password }),
      }),
    logout: () => request("/api/auth/logout", parse(okSchema), { method: "POST" }),
  },
  projects: {
    list: () => request("/api/projects", parse(projectsSchema)),
    get: (id: number) => request(`/api/projects/${id}`, parse(projectSchema)),
    create: (data: CreateProjectRequest) =>
      request("/api/projects", parse(projectSchema), {
        method: "POST",
        body: JSON.stringify(data),
      }),
    update: (id: number, data: UpdateProjectRequest) =>
      request(`/api/projects/${id}`, parse(projectSchema), {
        method: "PUT",
        body: JSON.stringify(data),
      }),
    delete: (id: number) =>
      request(`/api/projects/${id}`, parse(undefinedSchema), { method: "DELETE" }),
    build: (id: number) =>
      request(`/api/projects/${id}/build`, parse(messageSchema), { method: "POST" }),
    start: (id: number) =>
      request(`/api/projects/${id}/start`, parse(messageSchema), { method: "POST" }),
    stop: (id: number) =>
      request(`/api/projects/${id}/stop`, parse(messageSchema), { method: "POST" }),
    restart: (id: number) =>
      request(`/api/projects/${id}/restart`, parse(messageSchema), { method: "POST" }),
    run: (id: number) =>
      request(`/api/projects/${id}/run`, parse(messageSchema), { method: "POST" }),
    history: (id: number, fromMs: number, toMs: number) =>
      request(
        `/api/projects/${id}/stats/history?from=${fromMs}&to=${toMs}`,
        parse(projectHistorySchema),
      ),
    containerStats: (id: number) =>
      request(`/api/projects/${id}/container-stats`, parse(containerStatsSchema)),
    runStream: async (
      id: number,
      onLog: (text: string) => void,
      onDone: () => void,
      onError: (err: string) => void,
      noCache = false,
    ) => {
      const params = noCache ? "?nocache=true" : "";
      const res = await fetch(`/api/projects/${id}/run${params}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (res.status === 401) {
        window.dispatchEvent(new CustomEvent("moor:unauthorized"));
        return;
      }
      if (!res.ok || !res.body) {
        onError(await readErrorMessage(res));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";
        for (const part of parts) {
          const eventMatch = part.match(/^event: (\w+)\ndata: (.+)$/s);
          if (!eventMatch) continue;
          const [, event, raw] = eventMatch;
          if (raw === undefined) continue;
          const data: unknown = JSON.parse(raw);
          if (typeof data !== "string") continue;
          if (event === "log") onLog(data);
          else if (event === "done") onDone();
          else if (event === "error") onError(data);
        }
      }
    },
    logs: (id: number, since?: number) =>
      request(`/api/projects/${id}/logs${since ? `?since=${since}` : ""}`, parse(logsSchema)),
    exec: (id: number, command: string) =>
      request(`/api/projects/${id}/exec`, parse(execSchema), {
        method: "POST",
        body: JSON.stringify({ command }),
      }),
    buildOutput: (id: number) =>
      request(`/api/projects/${id}/build-output`, parse(buildOutputSchema)),
  },
  crons: {
    list: (projectId: number) => request(`/api/projects/${projectId}/crons`, parse(cronsSchema)),
    create: (projectId: number, data: CreateCronRequest) =>
      request(`/api/projects/${projectId}/crons`, parse(cronSchema), {
        method: "POST",
        body: JSON.stringify(data),
      }),
    update: (id: number, data: UpdateCronRequest) =>
      request(`/api/crons/${id}`, parse(cronSchema), { method: "PUT", body: JSON.stringify(data) }),
    delete: (id: number) =>
      request(`/api/crons/${id}`, parse(undefinedSchema), { method: "DELETE" }),
    run: (id: number) => request(`/api/crons/${id}/run`, parse(okSchema), { method: "POST" }),
  },
  ports: {
    list: (projectId: number) =>
      request(`/api/projects/${projectId}/ports`, parse(portMappingsSchema)),
  },
  envs: {
    list: (projectId: number) => request(`/api/projects/${projectId}/envs`, parse(envVarsSchema)),
    set: (projectId: number, vars: SetEnvVarsRequest) =>
      request(`/api/projects/${projectId}/envs`, parse(envVarsSchema), {
        method: "PUT",
        body: JSON.stringify(vars),
      }),
    delete: (projectId: number, key: string) =>
      request(
        `/api/projects/${projectId}/envs/${encodeURIComponent(key)}`,
        parse(undefinedSchema),
        {
          method: "DELETE",
        },
      ),
  },
  dns: {
    check: (domain: string) =>
      request("/api/dns-check", parse(dnsSchema), {
        method: "POST",
        body: JSON.stringify({ domain }),
      }),
  },
  server: {
    stats: () => request("/api/server/stats", parse(serverStatsSchema)),
  },
  runs: {
    list: (projectId: number, page = 1) =>
      request(`/api/projects/${projectId}/runs?page=${page}`, parse(runsSchema)),
    get: (id: number) => request(`/api/runs/${id}`, parse(runSchema)),
    stop: (id: number) => request(`/api/runs/${id}/stop`, parse(okSchema), { method: "POST" }),
  },
  terminalSessions: {
    list: (projectId: number) =>
      request(`/api/projects/${projectId}/terminal-sessions`, parse(terminalSessionsSchema)),
    kill: (execId: string) =>
      request(`/api/terminal-sessions/${execId}/kill`, parse(okSchema), { method: "POST" }),
  },
};

async function readErrorMessage(res: Response): Promise<string> {
  const text = await res.text();
  return parseErrorMessage(text, res.status);
}
