import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.GITHUB_TOKEN = "test-token";
process.env.GITHUB_REPO = "owner/repo";
process.env.GITHUB_BRANCH = "main";
process.env.GITHUB_DATA_PREFIX = "new-website/data";

type Call = { method: string; url: string; headers: Record<string, string>; body?: unknown };
let calls: Call[] = [];
let handler: (c: Call) => Response;

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const call: Call = {
    method: init?.method ?? "GET",
    url: String(input),
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
  calls.push(call);
  return handler(call);
}) as typeof fetch;

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

let gh: typeof import("./github");
before(async () => {
  gh = await import("./github");
});

beforeEach(() => {
  calls = [];
  gh.clearGithubCache();
});

test("batch write creates exactly one commit for many files", async () => {
  handler = (c) => {
    if (c.url.endsWith("/git/blobs")) return json({ sha: `blob-${calls.length}` }, 201);
    if (c.url.includes("/git/ref/heads/main")) return json({ object: { sha: "head1" } });
    if (c.url.includes("/git/commits/head1")) return json({ tree: { sha: "tree1" } });
    if (c.url.endsWith("/git/trees")) return json({ sha: "tree2" }, 201);
    if (c.url.endsWith("/git/commits")) return json({ sha: "commit2" }, 201);
    if (c.url.includes("/git/refs/heads/main")) return json({});
    throw new Error("unexpected " + c.url);
  };
  const files = Array.from({ length: 9 }, (_, i) => ({ relativePath: `portal/2026/classes/c${i}/homework.json`, text: `{"i":${i}}` }));
  await gh.writeGithubBatch(files, "Update homework");

  assert.equal(calls.filter((c) => c.url.endsWith("/git/commits") && c.method === "POST").length, 1);
  assert.equal(calls.filter((c) => c.method === "PATCH").length, 1);
  assert.equal(calls.filter((c) => c.url.includes("/contents/")).length, 0, "no per-file contents PUTs");
});

test("batch write rebases and retries when the branch moved (422 not fast-forward)", async () => {
  let patches = 0;
  handler = (c) => {
    if (c.url.endsWith("/git/blobs")) return json({ sha: "b" }, 201);
    if (c.url.includes("/git/ref/heads/main")) return json({ object: { sha: patches === 0 ? "h1" : "h2" } });
    if (c.url.includes("/git/commits/h")) return json({ tree: { sha: "t" } });
    if (c.url.endsWith("/git/trees")) return json({ sha: "t2" }, 201);
    if (c.url.endsWith("/git/commits")) return json({ sha: "c" }, 201);
    if (c.method === "PATCH") {
      patches++;
      return patches === 1 ? json({ message: "Update is not a fast forward" }, 422) : json({});
    }
    throw new Error("unexpected " + c.url);
  };
  await gh.writeGithubBatch([{ relativePath: "a.json", text: "{}" }, { relativePath: "b.json", text: "{}" }], "m");
  assert.equal(patches, 2);
  assert.equal(calls.filter((c) => c.url.endsWith("/git/blobs")).length, 2, "blobs created once, not per attempt");
  const commitBodies = calls.filter((c) => c.url.endsWith("/git/commits")).map((c) => c.body as { parents: string[] });
  assert.deepEqual(commitBodies.at(-1)?.parents, ["h2"]);
});

test("reads revalidate with ETag so other instances' saves are seen immediately", async () => {
  let version = 1;
  handler = (c) => {
    const etag = `"v${version}"`;
    if (c.headers["If-None-Match"] === etag) return new Response(null, { status: 304 });
    return json({ type: "file", sha: `s${version}`, path: "x", content: Buffer.from(`{"v":${version}}`).toString("base64") }, 200, { etag });
  };

  assert.equal(await gh.readGithubText("portal/manifest.json"), '{"v":1}');
  assert.equal(await gh.readGithubText("portal/manifest.json"), '{"v":1}');
  assert.equal(calls.at(-1)?.headers["If-None-Match"], '"v1"', "second read is a conditional request");

  version = 2; // another instance saved
  assert.equal(await gh.readGithubText("portal/manifest.json"), '{"v":2}');
});

test("missing files return null", async () => {
  handler = () => json({ message: "Not Found" }, 404);
  assert.equal(await gh.readGithubText("nope.json"), null);
});

test("repo privacy check: public or unreachable repo counts as NOT private", async () => {
  handler = () => json({ private: false });
  assert.equal(await gh.isGithubRepoPrivate(), false);
});
