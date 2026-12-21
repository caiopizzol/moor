export function errorResponse(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export type JsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response };

export type JsonBodyResult = { ok: true; value: unknown } | { ok: false; response: Response };

export async function readJsonBody(req: Request): Promise<JsonBodyResult> {
  try {
    return { ok: true, value: await req.json() };
  } catch {
    return { ok: false, response: errorResponse("invalid JSON body", 400) };
  }
}

export async function readJsonObject(
  req: Request,
  options: { allowEmpty?: boolean } = {},
): Promise<JsonObjectResult> {
  let raw: unknown;
  try {
    if (options.allowEmpty) {
      const text = await req.text();
      if (text.length === 0) return { ok: true, value: {} };
      raw = JSON.parse(text);
    } else {
      raw = await req.json();
    }
  } catch {
    return { ok: false, response: errorResponse("invalid JSON body", 400) };
  }

  if (!isJsonObject(raw)) {
    return {
      ok: false,
      response: errorResponse("request body must be a JSON object", 400),
    };
  }

  return { ok: true, value: raw };
}

export async function responseErrorMessage(response: Response): Promise<string> {
  const text = await response.text();
  return parseErrorMessage(text, response.status);
}

export async function readJsonValue(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseErrorMessage(body: string, status: number): string {
  if (!body) return `HTTP ${status}`;

  try {
    const parsed: unknown = JSON.parse(body);
    if (isJsonObject(parsed) && "error" in parsed) {
      const error = parsed.error;
      return typeof error === "string" ? error : JSON.stringify(error);
    }
  } catch {
    return body;
  }

  return body;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
