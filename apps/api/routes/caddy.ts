import { checkDns } from "../caddy";
import { errorResponse, readJsonObject } from "../http";

export async function handleCaddy(req: Request, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/dns-check" && req.method === "POST") {
    const parsed = await readJsonObject(req);
    if (!parsed.ok) return parsed.response;
    const domain = parsed.value.domain;
    if (domain !== undefined && domain !== null && typeof domain !== "string") {
      return errorResponse("domain must be a string", 400);
    }
    const trimmed = domain?.trim();
    if (!trimmed) {
      return errorResponse("domain is required", 400);
    }
    const result = await checkDns(trimmed);
    return Response.json(result);
  }

  return null;
}
