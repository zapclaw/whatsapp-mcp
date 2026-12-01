import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient, ApiRequest, ApiResult } from "../../src/api/client.js";
import { listNumbersTool } from "../../src/tools/list-numbers.js";
import type { ToolContext } from "../../src/tools/shared.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureBody = (): { numbers: Record<string, unknown>[] } =>
  JSON.parse(readFileSync(join(here, "..", "fixtures", "rest", "list-numbers-200.json"), "utf8")).body;

const run = async (body: unknown) => {
  const answer: ApiResult<unknown> = { ok: true, status: 200, replayed: false, headers: new Headers(), body };
  const request = vi.fn(async (_req: ApiRequest) => answer);
  const client = { baseUrl: "https://api.example.test", transport: "stdio", request } as unknown as ApiClient;
  const ctx: ToolContext = { client, mode: "assistant", scopes: ["account:read"], credentialId: "test-credential" };
  return (await listNumbersTool.handler({}, ctx)) as {
    isError?: boolean;
    structuredContent?: { numbers: { qualityRating: string }[] };
  };
};

describe("whatsapp_list_numbers quality rating", () => {
  it("shows a null qualityRating (Meta health never read) as UNKNOWN", async () => {
    const body = fixtureBody();
    body.numbers[0] = { ...body.numbers[0]!, qualityRating: null };
    const result = await run(body);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent!.numbers[0]!.qualityRating).toBe("UNKNOWN");
    expect(result.structuredContent!.numbers[1]!.qualityRating).toBe("YELLOW");
    expect(() => listNumbersTool.outputSchema.parse(result.structuredContent)).not.toThrow();
  });

  it("keeps a rating of UNKNOWN and the three known ratings as they are", async () => {
    const body = fixtureBody();
    const ratings = ["GREEN", "YELLOW", "RED", "UNKNOWN"];
    body.numbers = ratings.map((qualityRating) => ({ ...body.numbers[0]!, qualityRating }));
    const result = await run(body);
    expect(result.structuredContent!.numbers.map((n) => n.qualityRating)).toEqual(ratings);
  });

  it("still refuses a rating that is not one of the known words", async () => {
    const body = fixtureBody();
    body.numbers[0] = { ...body.numbers[0]!, qualityRating: "PURPLE" };
    const result = await run(body);
    expect(result.isError).toBe(true);
  });

  it("does not accept null in the published output schema", () => {
    const body = fixtureBody();
    body.numbers[0] = { ...body.numbers[0]!, qualityRating: null };
    expect(() => listNumbersTool.outputSchema.parse(body)).toThrow();
  });
});
