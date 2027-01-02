import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Timetables } from "./load";
import { inputs, query, queryError } from "./queries";

import { passInputs, passQuery, type PassMethod } from "./passes";

const tables = new Timetables();
const server = new McpServer({ name: "train-api", version: "0.1.0" });

const descriptions = {
  coverage: "Check loaded operators, dates, pass and timetable freshness before planning a trip.",
  places: "Find towns and stations by name. Use timetable IDs for journeys. Entries with timetable=false have no loaded service.",
  journeys: "Find rail journeys including changes. Check each operator before booking. Interrail seat availability is unknown.",
  reachable: "List destinations by shortest journey duration. Returns the first 20 by default and the total count.",
};

for (const name of Object.keys(inputs) as (keyof typeof inputs)[]) {
  server.registerTool(`train_${name}`, {
    description: descriptions[name],
    inputSchema: inputs[name],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const state = await tables.readyWithin(10000, name !== "coverage");
    if (state === "loading") {
      return { isError: true, content: [{ type: "text", text: "Timetables are still loading. Retry this tool shortly." }] };
    }
    if (!state) {
      return { isError: true, content: [{ type: "text", text: "Timetables unavailable. Check TRAIN_API or build public/v2." }] };
    }
    try {
      const params = name === "reachable" ? { limit: 20, ...args } : args ?? {};
      const data = query(state, name, params);
      return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: queryError(error).message }] };
    }
  });
}

const passDescriptions = {
  passes: "List European rail passes, subscriptions and discount cards. Prices are indicative, in EUR per stated period.",
  passes_for_destination: "Discover passes by country or city. Country matches do not imply coverage of a specific train.",
  compare_passes: "Compare terms and indicative prices for two or three pass IDs. Optionally check a destination country.",
};

for (const name of Object.keys(passInputs) as PassMethod[]) {
  server.registerTool(`train_${name}`, {
    description: passDescriptions[name],
    inputSchema: passInputs[name],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, async (args: Record<string, unknown>): Promise<CallToolResult> => {
    try {
      const needsCity = typeof args.destination === "string" && !/^[a-z]{2}$/i.test(args.destination);
      const state = needsCity ? await tables.readyWithin(10000) : tables.current;
      if (state === "loading") {
        return { isError: true, content: [{ type: "text", text: "City names are still loading. Retry this tool shortly." }] };
      }
      const data = passQuery(state, name, args);
      return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: queryError(error).message }] };
    }
  });
}

await server.connect(new StdioServerTransport());
tables.start();
