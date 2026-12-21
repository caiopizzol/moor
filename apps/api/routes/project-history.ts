import { errorResponse } from "../http";
import { getProjectHistory } from "../project-history";

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function handleProjectHistory(req: Request, url: URL): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/projects\/(\d+)\/stats\/history$/);
  if (!match || req.method !== "GET") return null;
  const projectId = Number(match[1]);

  const now = Date.now();
  const toRaw = url.searchParams.get("to");
  const fromRaw = url.searchParams.get("from");
  const toNum = Number(toRaw);
  const fromNum = Number(fromRaw);
  const toMs = toRaw !== null && Number.isFinite(toNum) && toNum >= 0 ? toNum : now;
  const fromMs =
    fromRaw !== null && Number.isFinite(fromNum) && fromNum >= 0
      ? fromNum
      : toMs - DEFAULT_WINDOW_MS;
  if (fromMs > toMs) {
    return Response.json({ error: "from must be <= to" }, { status: 400 });
  }

  const history = getProjectHistory(projectId, fromMs, toMs);
  if (!history) return errorResponse("Project not found", 404);
  return Response.json({ from_ms: fromMs, to_ms: toMs, ...history });
}
