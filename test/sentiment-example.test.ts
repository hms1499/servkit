import { expect, test, vi } from "vitest";
import { main } from "../src/cli.js";
import { stubFetch } from "./helpers.js";

test("the README quickstart runs offline from real recordings, without any key", async () => {
  vi.stubEnv("SERV_API_KEY", "");
  const f = stubFetch();
  let out = "";
  let err = "";
  const argv = ["run", "examples/sentiment/graph.ts", "--backend", "replay", "--fixtures", "examples/sentiment/fixtures"];
  const code = await main([...argv, "--input", '{"text":"I love this product"}'], {
    out: (s) => (out += s),
    err: (s) => (err += s),
  });
  expect(err).toContain("[REPLAY]");
  expect(code).toBe(0);
  expect(JSON.parse(out).verdict).toBe("POSITIVE");
  expect(f).not.toHaveBeenCalled();
});
