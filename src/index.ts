import { GitError } from "@particle-academy/fancy-git";
import type { GitErrorCode } from "@particle-academy/fancy-git";
import type { CheckSummary, Comparison, CreateReviewInput, GitProvider, GitRemote, HostedRepository, Page, ProviderRepositoryRef, Review, ReviewDetails, ReviewQuery } from "@particle-academy/fancy-git";

export interface BitbucketProviderOptions {
  token?: string | (() => string | Promise<string>);
  fetch?: typeof globalThis.fetch;
  /** `https://api.bitbucket.org/2.0` by default. Must be https. */
  baseUrl?: string;
}

function invalid(message: string): GitError {
  return new GitError("invalid_argument", message);
}

/** Trailing slashes stripped by scanning: `replace(/\/+$/, "")` is quadratic on a long run of slashes not at the end. */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return value.slice(0, end);
}

/** The fancy-git contract code for a Bitbucket HTTP status, the same table every adapter uses. */
function errorCodeFor(status: number): GitErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 405) return "unsupported";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "invalid_argument";
  if (status === 429) return "rate_limited";
  return "unknown";
}

/**
 * A revision or ref, encoded as one path segment. Refused when empty, when it
 * holds whitespace or a control character, or when it has a `.` or `..`
 * component: git allows none of those in a ref name, and the last would change
 * the API path. A ref with a slash (`feature/x`) is fine.
 */
function revisionSegment(value: string, label: string): string {
  if (typeof value !== "string" || value === "" || /[\x00-\x20\x7F]/.test(value) || value.split("/").some((part) => part === "." || part === "..")) {
    throw new GitError("invalid_argument", `Refusing this ${label}: a ref must be non-empty, with no whitespace, control character or "." or ".." component. Nothing was sent.`);
  }
  return encodeURIComponent(value);
}

/**
 * Remove this exact token from text, whatever its shape: a server, or a proxy
 * in front of it, can echo the credential back. A token under 8 characters is
 * left alone rather than mangle unrelated text.
 */
function scrub(text: string, token: string | undefined): string {
  return token && token.length >= 8 ? text.split(token).join("[REDACTED]") : text;
}

/** Why a fetch failed, from the error and its cause, as text only. */
function failureReason(error: unknown): string {
  const e = error as { name?: unknown; message?: unknown; cause?: { message?: unknown } } | null;
  const parts = [e?.message, e?.cause?.message].filter((part): part is string => typeof part === "string" && part !== "");
  return parts.length > 0 ? parts.join(": ") : typeof e?.name === "string" ? e.name : String(error);
}

const DEFAULT_PAGE_LENGTH = 30;
/** Bitbucket documents 10 as the least `pagelen` and 100 as the most, over all its lists. */
const MIN_PAGE_LENGTH = 10;
/** The pull request list takes less than the general 100: it answers 400 "Invalid pagelen" above 50. */
const MAX_PAGE_LENGTH = 50;

/**
 * The `pagelen` for a pull request list, held to what Bitbucket accepts.
 * A whole number written as a string counts as a number, because a limit often
 * comes from a query string; anything else that is not a number is the default.
 */
function pageLength(limit: unknown): number {
  const value = typeof limit === "string" && /^-?[0-9]+$/.test(limit) ? Number(limit) : limit;
  if (typeof value !== "number" || Number.isNaN(value)) return DEFAULT_PAGE_LENGTH;
  return Math.trunc(Math.max(MIN_PAGE_LENGTH, Math.min(MAX_PAGE_LENGTH, value)));
}

/** Every state of a pull request. Bitbucket lists only OPEN ones when it is given none. */
const ALL_STATES = ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"];

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * Bitbucket's error body (`{"type":"error","error":{"message":...}}`), bounded
 * and single-line, with the token scrubbed BEFORE the cut, so a token
 * straddling it cannot survive as a prefix.
 */
async function errorMessage(response: Response, token: string | undefined): Promise<string> {
  let message = response.statusText || "no reason given";
  try {
    const content = JSON.parse(await response.text());
    if (typeof content?.error?.message === "string") message = content.error.message;
    else if (typeof content?.message === "string") message = content.message;
  } catch {
    // not JSON: keep the status text
  }
  const line = scrub(message, token).replace(/[\x00-\x1F\x7F]+/g, " ");
  return line.length > 500 ? `${line.slice(0, 500)}...` : line;
}

export class BitbucketProvider implements GitProvider {
  /** How many times a GET that answered 5xx is sent again. Never a POST. */
  static readonly GET_RETRIES = 2;
  /** The wait before retry n is n times this. */
  static readonly RETRY_DELAY_MS = 100;

  readonly kind = "bitbucket" as const;
  private readonly baseUrl: string;
  private readonly fetcher: typeof globalThis.fetch;
  constructor(private readonly options: BitbucketProviderOptions = {}) {
    this.baseUrl = BitbucketProvider.normalizeBaseUrl(options.baseUrl ?? "https://api.bitbucket.org/2.0");
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  /**
   * Validate a base URL and return its canonical form: https, a lower-case
   * host, an optional port and path, and no trailing slash.
   *
   * The URL is deliberately NOT echoed in the error, because a rejected URL may
   * be one carrying a password.
   */
  static normalizeBaseUrl(url: string): string {
    // Control characters, whitespace and backslashes first: parsers disagree
    // about all three, and a URL two parsers read differently is how a request
    // reaches a host other than the one that was checked.
    if (typeof url !== "string" || url === "" || /[\x00-\x20\x7F\\]/.test(url)) {
      throw invalid("The Bitbucket base URL is empty or contains whitespace, control characters or a backslash.");
    }

    const separator = url.indexOf("://");
    if (separator < 1) {
      throw invalid("The Bitbucket base URL must be an absolute https URL, such as https://api.bitbucket.org/2.0.");
    }
    if (url.slice(0, separator).toLowerCase() !== "https") {
      throw invalid("The Bitbucket base URL must use https. Over plain http the access token is readable by anything on the network path.");
    }
    if (url.includes("?") || url.includes("#")) {
      throw invalid("The Bitbucket base URL must not contain a query string or fragment.");
    }

    const rest = url.slice(separator + 3);
    const slash = rest.indexOf("/");
    const authority = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
    if (authority.includes("@")) {
      throw invalid("The Bitbucket base URL must not contain credentials. Pass the token as the token option.");
    }

    const match = /^(\[[^\]]*\]|[^:]*)(?::([0-9]{1,5}))?$/.exec(authority);
    const host = match?.[1] ?? "";
    const port = match?.[2] === undefined ? undefined : Number(match[2]);
    const isHostname = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/.test(host);
    const isIpv6 = /^\[[0-9a-f:.]+\]$/.test(host) && URL.canParse(`https://${host}`);
    if ((!isHostname && !isIpv6) || (port !== undefined && (port < 1 || port > 65535))) {
      throw invalid("The Bitbucket base URL does not have a valid host name and port.");
    }

    // Plain segments only: no percent-encoding, no empty or dot segments.
    const path = trimTrailingSlashes(slash === -1 ? "" : rest.slice(slash + 1));
    if (path !== "" && path.split("/").some((part) => !/^[A-Za-z0-9._~-]+$/.test(part) || /^\.+$/.test(part))) {
      throw invalid("The Bitbucket base URL path may only be made of plain segments, such as /2.0.");
    }

    return `https://${authority}${path === "" ? "" : `/${path}`}`;
  }

  identify(remote: GitRemote): ProviderRepositoryRef | null {
    const match = remote.fetchUrl.match(/^(?:https?:\/\/|ssh:\/\/git@|git@)([^/:]+)[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
    if (!match || match[1] !== "bitbucket.org") return null;
    return { provider: this.kind, owner: match[2]!, name: match[3]! };
  }

  async repository(ref: ProviderRepositoryRef): Promise<HostedRepository> {
    const data = await this.request(`/repositories/${this.key(ref)}`);
    return { provider: this.kind, owner: ref.owner, name: ref.name, id: data.uuid, webUrl: data.links.html.href, defaultBranch: data.mainbranch?.name ?? "main", private: data.is_private, description: data.description || undefined };
  }

  async listReviews(ref: ProviderRepositoryRef, query: ReviewQuery = {}): Promise<Page<Review>> {
    const states = !query.state ? ALL_STATES : query.state === "merged" ? ["MERGED"] : query.state === "closed" ? ["DECLINED"] : ["OPEN"];
    const page = query.cursor ?? "1";
    const data = await this.request(`/repositories/${this.key(ref)}/pullrequests?${states.map((state) => `state=${state}`).join("&")}&page=${encodeURIComponent(page)}&pagelen=${pageLength(query.limit)}`);
    return { items: data.values.map((item: any) => this.mapReview(item)), ...(data.next ? { nextCursor: new URL(data.next).searchParams.get("page") ?? undefined } : {}), total: data.size };
  }

  async getReview(ref: ProviderRepositoryRef, number: number): Promise<ReviewDetails> {
    if (!Number.isSafeInteger(number) || number < 0) {
      throw new GitError("invalid_argument", "Refusing a pull request number that is not a non-negative integer. Nothing was sent.");
    }
    const data = await this.request(`/repositories/${this.key(ref)}/pullrequests/${number}`);
    return { ...this.mapReview(data), body: data.description || undefined, createdAt: data.created_on, updatedAt: data.updated_on };
  }

  async createReview(ref: ProviderRepositoryRef, input: CreateReviewInput): Promise<Review> {
    const data = await this.request(`/repositories/${this.key(ref)}/pullrequests`, { method: "POST", body: JSON.stringify({ title: input.title, description: input.body, source: { branch: { name: input.sourceBranch } }, destination: { branch: { name: input.targetBranch } }, ...(input.draft === true ? { draft: true } : {}) }) });
    return this.mapReview(data);
  }

  async compare(ref: ProviderRepositoryRef, base: string, head: string): Promise<Comparison> {
    revisionSegment(base, "base");
    const data = await this.request(`/repositories/${this.key(ref)}/commits/${revisionSegment(head, "head")}?exclude=${encodeURIComponent(base)}`);
    return { aheadBy: data.values.length, behindBy: 0, commits: data.values.map((commit: any) => ({ id: commit.hash, shortId: commit.hash.slice(0, 7), parents: commit.parents.map((parent: any) => parent.hash), authorName: commit.author?.raw ?? "unknown", authorEmail: "", authoredAt: commit.date, subject: commit.message.split("\n", 1)[0] })) };
  }

  async checks(ref: ProviderRepositoryRef, revision: string): Promise<CheckSummary[]> {
    const data = await this.request(`/repositories/${this.key(ref)}/commit/${revisionSegment(revision, "revision")}/statuses`);
    return data.values.map((status: any) => ({ id: status.key, name: status.name || status.key, state: status.state === "SUCCESSFUL" ? "passed" : status.state === "INPROGRESS" ? "running" : status.state === "STOPPED" ? "cancelled" : "failed", webUrl: status.url, startedAt: status.created_on, completedAt: status.updated_on }));
  }

  /**
   * The owner and name as two encoded path segments. `encodeURIComponent("..")`
   * is `..`, so an owner of `..` would move the request to another endpoint
   * carrying the same token: anything that is not one plain segment is
   * refused. A workspace UUID (`{…}`) is fine. The value is not echoed.
   */
  private key(ref: ProviderRepositoryRef) {
    for (const [value, label] of [[ref.owner, "owner (workspace)"], [ref.name, "repository name"]] as const) {
      if (typeof value !== "string" || value === "" || value === "." || value === ".." || /[/\\\x00-\x20\x7F]/.test(value)) {
        throw new GitError("invalid_argument", `Refusing this Bitbucket ${label}: it must be one non-empty path segment, not "." or "..", with no slash, backslash, whitespace or control character. Nothing was sent.`);
      }
    }
    return `${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.name)}`;
  }
  private mapReview(item: any): Review {
    return { id: item.id.toString(), number: item.id, title: item.title, state: item.state === "MERGED" ? "merged" : item.state === "OPEN" ? (item.draft === true ? "draft" : "open") : "closed", webUrl: item.links.html.href, sourceBranch: item.source.branch.name, targetBranch: item.destination.branch.name, author: item.author?.display_name ?? "unknown" };
  }
  /**
   * One request. A GET that answers 5xx is retried, at most GET_RETRIES times;
   * a POST is never replayed, because Bitbucket may already hold what it
   * created. Every failure is a `GitError` carrying the fancy-git code.
   */
  private async request(path: string, init: RequestInit = {}) {
    const given = typeof this.options.token === "function" ? await this.options.token() : this.options.token;
    // Undefined or "" is anonymous, as before. Anything else must be visible
    // ASCII: a stray newline is a header injection, and fetch's own header
    // check would quote the whole value, token included.
    if (given !== undefined && given !== null && given !== "" && (typeof given !== "string" || !/^[\x21-\x7E]+$/.test(given))) {
      throw new GitError("invalid_argument", "The Bitbucket token is not a string, or contains whitespace, control or non-ASCII characters, which no Bitbucket token does. Nothing was sent.");
    }
    const token = given || undefined;
    const method = (init.method ?? "GET").toUpperCase();
    const what = `${method} ${path.split("?", 1)[0]}`;
    const origin = new URL(this.baseUrl).origin;
    let target = `${this.baseUrl}${path}`;
    let redirects = 0;
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        // Redirects are handled here, never by fetch: an injected fetch is not
        // bound to strip Authorization on a cross-origin hop.
        response = await this.fetcher(target, { ...init, redirect: "manual", headers: { Accept: "application/json", "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers } });
      } catch (error) {
        // Text only, scrubbed: nothing that holds the request is kept.
        throw new GitError("unknown", `Bitbucket request ${what} could not be completed: ${scrub(failureReason(error), token)}`);
      }
      if ((response.status >= 300 && response.status < 400 && response.status !== 304) || response.type === "opaqueredirect") {
        await response.body?.cancel().catch(() => undefined);
        target = BitbucketProvider.redirectTarget(method, what, target, origin, response);
        if (++redirects > MAX_REDIRECTS) {
          throw new GitError("unknown", `Bitbucket answered ${what} with too many redirects.`, response.status);
        }
        attempt--;
        continue;
      }
      if (method !== "GET" || response.status < 500 || response.status > 599 || attempt >= BitbucketProvider.GET_RETRIES) break;
      await response.body?.cancel().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, BitbucketProvider.RETRY_DELAY_MS * (attempt + 1)));
    }
    if (!response.ok) {
      throw new GitError(errorCodeFor(response.status), `Bitbucket answered ${what} with ${response.status}: ${await errorMessage(response, token)}`, response.status);
    }
    return response.json();
  }

  /**
   * Where a redirect may be followed: only a GET, only a real redirect status,
   * and only to the same origin (scheme, host and port) as the base URL, so
   * the token never goes anywhere else. Anything else is refused.
   */
  private static redirectTarget(method: string, what: string, current: string, origin: string, response: Response): string {
    const location = response.headers.get("location") ?? "";
    let next: URL | undefined;
    if (location !== "" && !/[\x00-\x20\x7F\\]/.test(location)) {
      try {
        next = new URL(location, current);
      } catch {
        next = undefined;
      }
    }
    const sameOrigin = next !== undefined && next.username === "" && next.password === "" && next.origin === origin;
    if (method !== "GET" || !REDIRECT_STATUS.has(response.status) || !sameOrigin) {
      throw new GitError("unknown", `Bitbucket answered ${what} with ${response.status || "a redirect"}, a redirect this adapter does not follow. Only a GET to the same origin is followed, so the token stays with the base URL.`, response.status || undefined);
    }
    return next!.toString();
  }
}
