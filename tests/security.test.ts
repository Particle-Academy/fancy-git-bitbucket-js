/**
 * What a hostile server, remote or caller gets out of the adapter: never the
 * token. The cases are the ones the Python twin (fancy-git-bitbucket-py,
 * tests/test_hostile.py) already holds; each was found missing here while
 * porting.
 */
import { describe, expect, it } from "vitest";
import { GitError } from "@particle-academy/fancy-git";
import { BitbucketProvider } from "../src/index.js";

/** A token of no recognisable shape, so fancy-git's generic redaction cannot stand in for the adapter's own scrub. */
const TOKEN = "Zq7Lm2Vx9Pw4-opaque";
const API = "https://api.bitbucket.org/2.0";
const REF = { provider: "bitbucket" as const, owner: "team", name: "app" };
const REPO = { uuid: "{42}", links: { html: { href: "https://bitbucket.org/team/app" } }, mainbranch: { name: "main" }, is_private: true, description: "" };
const NEW_PULL = { title: "T", sourceBranch: "f", targetBranch: "main" };

interface Hop {
  url: string;
  method: string;
  authorization: string | null;
}

type Route = { status: number; location?: string; body?: unknown } | Error;

/**
 * A fetch answering from a route table. Unless told `redirect: "manual"` it
 * follows a Location itself and forwards every header, as an injected fetch
 * (a proxy agent, an instrumentation wrapper) is free to: global fetch strips
 * Authorization on a cross-origin hop, nothing obliges an injected one to.
 */
function routed(routes: Record<string, Route>) {
  const sent: Hop[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    let url = String(input);
    for (let hop = 0; hop < 10; hop++) {
      sent.push({ url, method: (init.method ?? "GET").toUpperCase(), authorization: new Headers(init.headers).get("authorization") });
      const route = routes[url] ?? { status: 404, body: { type: "error", error: { message: "no route" } } };
      if (route instanceof Error) throw route;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (route.location) headers.location = route.location;
      const response = new Response(route.body === undefined ? null : JSON.stringify(route.body), { status: route.status, headers });
      if (route.location && init.redirect !== "manual") {
        url = new URL(route.location, url).toString();
        continue;
      }
      return response;
    }
    throw new Error("too many hops");
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

function provider(fetch: typeof globalThis.fetch, token: string | (() => string) | undefined = TOKEN) {
  return new BitbucketProvider({ token, fetch });
}

async function caught(call: () => Promise<unknown>): Promise<GitError> {
  try {
    await call();
  } catch (error) {
    expect(error).toBeInstanceOf(GitError);
    return error as GitError;
  }
  throw new Error("Expected a GitError, and none was thrown.");
}

/** Everything a logger could print: message, stack, every own property (non-enumerable ones too, `cause` included), recursively. */
function everyText(value: unknown, seen = new Set<unknown>()): string {
  if (value === null || typeof value !== "object") return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const own = Object.getOwnPropertyNames(value).map((key) => `${key}=${everyText((value as Record<string, unknown>)[key], seen)}`);
  return [String(value), ...own].join("\n");
}

describe("the token never appears in an error", () => {
  it("a network failure that quotes the Authorization header leaves no trace of the token", async () => {
    const fetch = (async (_url: string, init: RequestInit = {}) => {
      const auth = new Headers(init.headers).get("authorization");
      // fancy-git's generic redaction catches `Bearer <token>`, not the bare token.
      throw new TypeError(`fetch failed: ${auth}; proxy saw ${TOKEN}`, { cause: new Error(`proxy rejected ${TOKEN}`) });
    }) as unknown as typeof globalThis.fetch;

    const error = await caught(() => provider(fetch).createReview(REF, NEW_PULL));

    expect(error.code).toBe("unknown");
    expect(everyText(error)).not.toContain(TOKEN);
  });

  it("an error body that echoes the token is scrubbed", async () => {
    for (const body of [{ type: "error", error: { message: `bad credentials ${TOKEN}` } }, { message: `${TOKEN}${TOKEN}` }]) {
      const { fetch } = routed({ [`${API}/repositories/team/app`]: { status: 401, body } });
      const error = await caught(() => provider(fetch).repository(REF));
      expect(everyText(error)).not.toContain(TOKEN);
      expect(error.message).toContain("[REDACTED]");
    }
  });

  it("no prefix of the token survives the 500-character cut", async () => {
    const { fetch } = routed({ [`${API}/repositories/team/app`]: { status: 401, body: { message: "x".repeat(495) + TOKEN } } });
    expect((await caught(() => provider(fetch).repository(REF))).message).not.toContain("Zq7Lm");
  });

  it("a malformed token is refused before anything is sent, without echoing it", async () => {
    for (const token of [`${TOKEN}\n`, `${TOKEN}\r\nX-Evil: 1`, "Zq7Lm2Vx9 Pw4-opaque", "Zq7Lm2Vx9\u0000Pw4-opaque", "tökén-Zq7Lm2Vx9"]) {
      for (const given of [token, () => token]) {
        const { fetch, sent } = routed({ [`${API}/repositories/team/app`]: { status: 200, body: REPO } });
        const error = await caught(() => provider(fetch, given).repository(REF));
        expect(error.code).toBe("invalid_argument");
        expect(sent).toHaveLength(0);
        expect(everyText(error)).not.toContain("Zq7Lm2Vx9");
      }
    }
  });
});

describe("the token never follows a redirect to another origin", () => {
  const START = `${API}/repositories/team/app`;

  for (const status of [301, 302, 303, 307, 308]) {
    for (const location of [
      "https://evil.example/steal",
      "http://api.bitbucket.org/2.0/repositories/team/app",
      "https://api.bitbucket.org:444/x",
      "https://api.bitbucket.org.evil.example/x",
      "//evil.example/x",
    ]) {
      it(`does not follow a ${status} to ${location}`, async () => {
        const target = new URL(location, START).toString();
        const { fetch, sent } = routed({ [START]: { status, location }, [target]: { status: 200, body: REPO } });

        const error = await caught(() => provider(fetch).repository(REF));

        expect(error.code).toBe("unknown");
        expect(sent.map((hop) => hop.url)).toEqual([START]);
      });
    }
  }

  it("follows a redirect on the same origin, with the token", async () => {
    const moved = `${API}/repositories/team/renamed`;
    const { fetch, sent } = routed({ [START]: { status: 301, location: moved }, [moved]: { status: 200, body: REPO } });

    expect((await provider(fetch).repository(REF)).id).toBe("{42}");
    expect(sent.map((hop) => hop.url)).toEqual([START, moved]);
    expect(sent[1]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("never redirects a write, even on the same origin", async () => {
    const pulls = `${START}/pullrequests`;
    const { fetch, sent } = routed({ [pulls]: { status: 307, location: `${API}/x` }, [`${API}/x`]: { status: 201, body: {} } });

    await caught(() => provider(fetch).createReview(REF, NEW_PULL));

    expect(sent.map((hop) => hop.url)).toEqual([pulls]);
  });

  it("ends a same-origin redirect loop", async () => {
    const { fetch, sent } = routed({ [START]: { status: 302, location: START } });

    await caught(() => provider(fetch).repository(REF));

    expect(sent.length).toBeLessThanOrEqual(6);
  });
});

describe("owner, name and refs cannot move the request", () => {
  it("refuses an owner or name that is not one plain segment, before anything is sent", async () => {
    for (const [field, value] of [["owner", "."], ["owner", ".."], ["name", "."], ["name", ".."], ["owner", ""], ["name", "app\n"]] as const) {
      const { fetch, sent } = routed({});
      const error = await caught(() => provider(fetch).repository({ ...REF, [field]: value }));
      expect(error.code).toBe("invalid_argument");
      expect(sent).toHaveLength(0);
    }
  });

  it("refuses a dot-segment owner in every operation", async () => {
    const { fetch, sent } = routed({});
    const bitbucket = provider(fetch);
    const ref = { ...REF, owner: ".." };
    for (const call of [
      () => bitbucket.listReviews(ref),
      () => bitbucket.getReview(ref, 1),
      () => bitbucket.createReview(ref, NEW_PULL),
      () => bitbucket.compare(ref, "main", "f"),
      () => bitbucket.checks(ref, "main"),
    ]) {
      expect((await caught(call)).code).toBe("invalid_argument");
    }
    expect(sent).toHaveLength(0);
  });

  it("refuses a dot-segment revision or ref", async () => {
    for (const value of [".", "..", "", "../../user", "main\r\n"]) {
      const { fetch, sent } = routed({});
      const bitbucket = provider(fetch);
      for (const call of [() => bitbucket.checks(REF, value), () => bitbucket.compare(REF, value, "main"), () => bitbucket.compare(REF, "main", value)]) {
        expect((await caught(call)).code).toBe("invalid_argument");
      }
      expect(sent).toHaveLength(0);
    }
  });

  it("refuses a review number that is not an integer", async () => {
    for (const number of ["1/../../x", "..", 1.5, -1]) {
      const { fetch, sent } = routed({});
      const error = await caught(() => provider(fetch).getReview(REF, number as unknown as number));
      expect(error.code).toBe("invalid_argument");
      expect(sent).toHaveLength(0);
    }
  });

  it("refuses a review page size that is not a positive integer, before anything is sent", async () => {
    for (const limit of ["30&state=MERGED", "10/../..", 0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { fetch, sent } = routed({});
      const error = await caught(() => provider(fetch).listReviews(REF, { limit: limit as unknown as number }));
      expect(error.code).toBe("invalid_argument");
      expect(sent).toHaveLength(0);
    }
  });

  it("clamps a review page size to Bitbucket's documented 10..100", async () => {
    for (const [limit, pagelen] of [[1, "10"], [10, "10"], [30, "30"], [100, "100"], [5000, "100"], [undefined, "30"]] as const) {
      const { fetch, sent } = routed({});
      await caught(() => provider(fetch).listReviews(REF, limit === undefined ? {} : { limit }));
      expect(new URL(sent[0]!.url).searchParams.get("pagelen")).toBe(pagelen);
      expect(new URL(sent[0]!.url).searchParams.get("state")).toBe("OPEN");
    }
  });

  it("still sends a workspace UUID and a ref with a slash, encoded", async () => {
    const url = `${API}/repositories/%7Ba1b2%7D/app/commit/feature%2Fx/statuses`;
    const { fetch, sent } = routed({ [url]: { status: 200, body: { values: [] } } });

    await provider(fetch).checks({ ...REF, owner: "{a1b2}" }, "feature/x");

    expect(sent.map((hop) => hop.url)).toEqual([url]);
  });
});
