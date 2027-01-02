import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Timetables, type State } from "./load";
import { inputs, query, queryError, QueryError } from "./queries";
import { passInputs, passQuery, type PassMethod } from "./passes";
export type { State } from "./load";

const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
};

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

// Only serve the generated timetable layout beside a local v2 index.
const apiFile = /^\/(?:v2\/cities|v[12]\/index|v[12]\/[a-z0-9-]+\/stations|v2\/[a-z0-9-]+\/(?:interrail|max-jeune|max-senior)|v1\/[a-z0-9-]+\/(?:interrail|max-jeune|max-senior)\/(?:all|fees|from\/[a-z0-9-]+))\.json$/;

function parameters(url: URL) {
  const values: Record<string, string | number> = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (key in values) throw new QueryError(400, `Repeated parameter: ${key}`);
    values[key] = ["results", "maxTrains", "limit"].includes(key) && /^\d+$/.test(value) ? Number(value) : value;
  }
  return values;
}

export function handle(req: IncomingMessage, res: ServerResponse, state: State | null, base?: string): void {
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET" });
    res.end();
    return;
  }
  if (req.method !== "GET") return send(res, 405, { error: "GET only" });
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return send(res, 400, { error: "Invalid URL" });
  }
  const path = url.pathname;
  if (path === "/health") return send(res, state ? 200 : 503, {
    ok: !!state, timetables: state?.loaded.index.dataAsOf ?? state?.loaded.index.updatedAt ?? null,
  });
  if (path === "/") {
    return send(res, 200, {
      name: "train-api journey search",
      endpoints: ["/v2/passes", "/v2/passes_for_destination?destination=IT", "/v2/compare_passes?ids=interrail,italia-in-tour", "/v2/coverage", "/v2/places?q=madr", "/v2/journeys?from=madrid&to=amsterdam&date=YYYY-MM-DD&time=08:00", "/v2/reachable?from=madrid&date=YYYY-MM-DD"],
      source: "https://github.com/offware-apps/train-api",
    });
  }
  if (base && !/^https?:/.test(base) && basename(resolve(base)) === "v2" && apiFile.test(path)) {
    const file = createReadStream(join(dirname(resolve(base)), path));
    res.once("close", () => file.destroy());
    file.once("error", () => {
      if (res.headersSent) res.destroy();
      else send(res, 404, { error: "No such timetable" });
    });
    file.once("open", () => {
      res.writeHead(200, headers);
      file.pipe(res);
    });
    return;
  }
  const name = path.slice(4);
  if (path.startsWith("/v2/") && Object.hasOwn(passInputs, name)) {
    try {
      const params = parameters(url);
      const input = name === "compare_passes" && typeof params.ids === "string"
        ? { ...params, ids: params.ids.split(",") } : params;
      return send(res, 200, passQuery(state, name as PassMethod, input));
    } catch (error) {
      const { status, message } = queryError(error);
      return send(res, status, { error: message });
    }
  }
  if (!path.startsWith("/v2/") || !Object.hasOwn(inputs, name)) return send(res, 404, { error: "not found" });
  if (!state) return send(res, 503, { error: "timetables are loading" });
  try {
    send(res, 200, query(state, name as keyof typeof inputs, parameters(url)));
  } catch (error) {
    const { status, message } = queryError(error);
    send(res, status, { error: message });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tables = new Timetables();
  tables.start();
  const port = Number(process.env.PORT ?? 8080);
  createServer((req, res) => handle(req, res, tables.current, tables.base))
    .listen(port, process.env.HOST, () => console.log(`[server] listening on :${port}`));
}
