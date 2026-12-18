import { execFile } from "node:child_process";
import { tmpdir } from "node:os";

/**
 * Optional keyless web search through the WebRouter CLI
 * (https://github.com/Nimbleway/webrouter), run with `uvx`.
 * Queries go to WebRouter's keyless backends, starting with Nimble.
 * The child process only gets the variables below, so search API keys in
 * this app's environment are never passed to it.
 */
export const WEBROUTER_PACKAGE = "webrouter>=0.19,<0.20";

const MAX_QUERY_CHARS = 2000;
// Tavily returns short snippets; some WebRouter backends return a whole page.
const MAX_CONTENT_CHARS = 1000;
// The first run may download Python and WebRouter, so allow more than a normal search needs.
const TIMEOUT_MS = 60_000;
const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "SYSTEMROOT",
  "LOCALAPPDATA",
  "APPDATA",
  "USERPROFILE",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "UV_CACHE_DIR",
  "UV_PYTHON_INSTALL_DIR",
];

export type WebRouterResult = { title: string; url: string; content: string };

/** Copy only allowlisted variables. Names match case-insensitively (Windows, proxy variables). */
export function webRouterEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {};
  for (const name of ENV_ALLOWLIST) {
    const key =
      [name, name.toLowerCase()].find((k) => source[k] !== undefined) ??
      Object.keys(source).find(
        (k) => k.toUpperCase() === name && source[k] !== undefined,
      );
    if (key !== undefined) env[key] = source[key];
  }
  return env as NodeJS.ProcessEnv;
}

export function webRouterArgs(query: string, maxResults: number): string[] {
  return [
    "--python",
    ">=3.11",
    "--from",
    WEBROUTER_PACKAGE,
    "webrouter",
    "search",
    "-n",
    String(maxResults),
    "--no-data-apis",
    "--",
    query,
  ];
}

/** Keep http(s) results only and map them to the fields Tavily results use. */
export function parseWebRouterOutput(
  stdout: string,
  maxResults: number,
): WebRouterResult[] {
  const data = JSON.parse(stdout) as { results?: unknown };
  if (!data || !Array.isArray(data.results)) {
    throw new Error("Unexpected WebRouter output");
  }
  const results: WebRouterResult[] = [];
  for (const raw of data.results) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.url !== "string" || !/^https?:\/\//i.test(item.url)) {
      continue;
    }
    const content = [item.description, item.content].find(
      (v) => typeof v === "string" && v.trim(),
    ) as string | undefined;
    results.push({
      title:
        typeof item.title === "string" && item.title.trim()
          ? item.title.trim()
          : item.url,
      url: item.url,
      content: Array.from(content?.trim() ?? "")
        .slice(0, MAX_CONTENT_CHARS)
        .join(""),
    });
    if (results.length >= maxResults) break;
  }
  return results;
}

export function webRouterSearch(
  query: string,
  maxResults: number,
): Promise<{ query: string; results: WebRouterResult[] }> {
  const clipped = Array.from(query.trim()).slice(0, MAX_QUERY_CHARS).join("");
  return new Promise((resolve, reject) => {
    execFile(
      "uvx",
      webRouterArgs(clipped, maxResults),
      {
        // Run outside the app folder so no .env file sits next to the CLI.
        cwd: tmpdir(),
        env: webRouterEnv(),
        timeout: TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          const missingUv = (error as NodeJS.ErrnoException).code === "ENOENT";
          reject(
            new Error(
              missingUv
                ? "WebRouter search needs uv (uvx): https://docs.astral.sh/uv/"
                : "WebRouter search failed",
            ),
          );
          return;
        }
        try {
          resolve({
            query: clipped,
            results: parseWebRouterOutput(stdout, maxResults),
          });
        } catch {
          reject(new Error("WebRouter search returned unreadable output"));
        }
      },
    );
  });
}
