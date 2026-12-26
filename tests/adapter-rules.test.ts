/**
 * The rules every fancy-git adapter shares, in PHP, Node and Python: the token
 * only ever goes out over https, no state means every state, and a page size is
 * always one the host takes.
 */
import { describe, expect, it } from "vitest";
import { GitError } from "@particle-academy/fancy-git";
import type { ReviewQuery } from "@particle-academy/fancy-git";
import { BitbucketProvider } from "../src/index.js";

const REF = { provider: "bitbucket" as const, owner: "team", name: "app" };
const REPO = { uuid: "{42}", links: { html: { href: "x" } }, is_private: true, description: "", values: [] };

function recording() {
  const sent: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    sent.push(String(input));
    return Response.json(REPO);
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

/** The raw query string `listReviews(query)` sends. */
async function sentQuery(query?: ReviewQuery): Promise<string> {
  const { fetch, sent } = recording();
  await new BitbucketProvider({ fetch }).listReviews(REF, query);
  return sent[0]!.split("?")[1]!;
}

describe("a base URL the token must not go to is refused before anything is sent", () => {
  it.each([
    ["plain http", "http://bb.example.test/2.0", "must use https"],
    ["upper-case HTTP", "HTTP://bb.example.test/2.0", "must use https"],
    ["another scheme", "ftp://bb.example.test/2.0", "must use https"],
    ["http with credentials", "http://hunter:hunter2@bb.example.test", "must use https"],
    ["credentials", "https://hunter:hunter2@bb.example.test/2.0", "must not contain credentials"],
    ["a user", "https://hunter2@bb.example.test/2.0", "must not contain credentials"],
    ["empty", "", "is empty"],
    ["relative", "bb.example.test/2.0", "absolute https URL"],
    ["scheme-relative", "//bb.example.test/2.0", "absolute https URL"],
    ["no host", "https:///2.0", "valid host name"],
    ["a space", "https://bb.example.test /2.0", "whitespace"],
    ["a leading space", " https://bb.example.test/2.0", "whitespace"],
    ["a trailing newline", "https://bb.example.test/2.0\n", "whitespace"],
    ["a control character", "https://bb.example.test/\x00", "control characters"],
    ["a backslash", "https://bb.example.test\\@evil.example", "backslash"],
    ["a query", "https://bb.example.test?x=1", "query string"],
    ["a fragment", "https://bb.example.test#x", "fragment"],
    ["a dot segment", "https://bb.example.test/../x", "plain segments"],
    ["a bad port", "https://bb.example.test:99999", "port"],
  ])("%s", async (_, baseUrl, why) => {
    const { fetch, sent } = recording();
    let error: unknown;
    try {
      await new BitbucketProvider({ token: "fake-token-0001", baseUrl, fetch }).repository(REF);
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).code).toBe("invalid_argument");
    expect((error as GitError).message).toContain(why);
    expect((error as GitError).message).not.toContain("hunter");
    expect((error as GitError).message).not.toContain("bb.example");
    expect(sent).toHaveLength(0);
  });

  it("reduces a base URL to one canonical form", async () => {
    const { fetch, sent } = recording();
    await new BitbucketProvider({ baseUrl: "HTTPS://BB.example.test:8443/2.0//", fetch }).repository(REF);
    expect(sent).toEqual(["https://bb.example.test:8443/2.0/repositories/team/app"]);
    expect(BitbucketProvider.normalizeBaseUrl("https://API.bitbucket.org/2.0/")).toBe("https://api.bitbucket.org/2.0");
  });
});

describe("the review list", () => {
  it.each([
    ["no query", undefined],
    ["no state", {}],
    ["an undefined state", { state: undefined }],
  ])("lists every state given %s", async (_, query) => {
    expect(await sentQuery(query)).toBe("state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&page=1&pagelen=30");
  });

  it.each([
    ["open", "OPEN"],
    ["draft", "OPEN"],
    ["merged", "MERGED"],
    ["closed", "DECLINED"],
  ] as const)("lists only what %s asks for", async (state, sent) => {
    expect(await sentQuery({ state })).toBe(`state=${sent}&page=1&pagelen=30`);
  });

  it.each([
    [undefined, 30],
    [10, 10],
    [50, 50],
    ["20", 20],
    [20.9, 20],
    [51, 50],
    [5000, 50],
    [1, 10],
    [0, 10],
    [-5, 10],
    [Number.POSITIVE_INFINITY, 50],
    [Number.NaN, 30],
    ["abc", 30],
    ["30&state=MERGED", 30],
    ["10/../..", 30],
    [true, 30],
    [null, 30],
    [[5], 30],
  ])("holds a limit of %s to %s, and lets it add nothing", async (limit, pagelen) => {
    expect(await sentQuery({ state: "open", limit: limit as number })).toBe(`state=OPEN&page=1&pagelen=${pagelen}`);
  });
});

describe("a draft pull request", () => {
  const PR = { id: 1, title: "T", state: "OPEN", links: { html: { href: "x" } }, source: { branch: { name: "f" } }, destination: { branch: { name: "main" } } };
  const INPUT = { title: "T", sourceBranch: "f", targetBranch: "main" };

  function answering(pull: Record<string, unknown>) {
    const bodies: any[] = [];
    const fetch = (async (_: string | URL | Request, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return Response.json(pull);
    }) as typeof globalThis.fetch;
    return { provider: new BitbucketProvider({ fetch }), bodies };
  }

  it("is opened as one when draft is true", async () => {
    const { provider, bodies } = answering({ ...PR, draft: true });
    expect((await provider.createReview(REF, { ...INPUT, draft: true })).state).toBe("draft");
    expect(bodies).toEqual([{ title: "T", source: { branch: { name: "f" } }, destination: { branch: { name: "main" } }, draft: true }]);
  });

  it.each([undefined, false, null, "false"])("draft %s sends no draft field", async (draft) => {
    const { provider, bodies } = answering(PR);
    expect((await provider.createReview(REF, { ...INPUT, draft: draft as boolean })).state).toBe("open");
    expect(bodies[0]).not.toHaveProperty("draft");
  });

  it.each([
    ["OPEN", true, "draft"],
    ["OPEN", false, "open"],
    ["OPEN", undefined, "open"],
    ["OPEN", "true", "open"],
    ["MERGED", true, "merged"],
    ["DECLINED", true, "closed"],
    ["SUPERSEDED", true, "closed"],
  ])("%s with draft %s reads as %s", async (state, draft, expected) => {
    const pull = { ...PR, state, draft };
    expect((await answering(pull).provider.getReview(REF, 1)).state).toBe(expected);
    expect((await answering({ values: [pull] }).provider.listReviews(REF)).items[0]!.state).toBe(expected);
  });
});
