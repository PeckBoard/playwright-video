import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { setHostFunctionsForTesting } from "peckboard-plugin-sdk";

import { queryParam, countErrors, summarizeRun, serveAuthed } from "../src/http";
import { PAGE } from "../src/page";
import type { RunMeta } from "../src/host";

const manifest = JSON.parse(
  readFileSync(new URL("../manifest.json", import.meta.url), "utf8"),
);

/// Split the page into its executable inline <script> bodies (theme stamp,
/// muxer, app). The replay frame's inert text/plain blocks don't match.
function scriptBlocks(html: string): string[] {
  const out: string[] = [];
  let idx = 0;
  for (;;) {
    const start = html.indexOf("<script>", idx);
    if (start < 0) break;
    const end = html.indexOf("</" + "script>", start);
    if (end < start) throw new Error("unterminated <script>");
    out.push(html.slice(start + "<script>".length, end));
    idx = end + 1;
  }
  return out;
}

/// Body of one inert `<script type="text/plain" id=...>` block.
function inertBlock(html: string, id: string): string {
  const open = '<script type="text/plain" id="' + id + '">';
  const start = html.indexOf(open);
  if (start < 0) throw new Error("missing block " + id);
  const end = html.indexOf("</" + "script>", start);
  return html.slice(start + open.length, end);
}

function responseBody(raw: string): { status: number; body: any } {
  const v = JSON.parse(raw);
  return { status: v.payload.status, body: JSON.parse(v.payload.body) };
}

describe("player page", () => {
  it("embeds exactly three syntactically valid scripts (theme stamp, muxer, app)", () => {
    const blocks = scriptBlocks(PAGE);
    expect(blocks.length).toBe(3);
    for (const src of blocks) {
      // Parse-only: constructing the Function throws on any syntax error.
      expect(() => new Function(src)).not.toThrow();
    }
  });

  it("stamps the ?theme= override onto <html> before the styles apply", () => {
    const [stamp] = scriptBlocks(PAGE);
    expect(stamp).toContain('get("theme")');
    expect(stamp).toContain("dataset.theme");
  });

  it("ships the replay frame sources as inert blocks with no script terminator", () => {
    const replay = inertBlock(PAGE, "rrweb-replay-src");
    const boot = inertBlock(PAGE, "replay-boot-src");
    const css = inertBlock(PAGE, "rrweb-replay-css");
    for (const s of [replay, boot, css]) expect(s.toLowerCase()).not.toContain("</scr" + "ipt");
    const kind = new Function(replay + "; return typeof rrwebReplay.Replayer;")() as string;
    expect(kind).toBe("function");
    expect(() => new Function(boot)).not.toThrow();
    expect(css).toContain(".replayer-mouse");
  });

  it("locks the replay frame down: scripts-only sandbox and a nonce CSP", () => {
    expect(PAGE).toContain('rf.setAttribute("sandbox", "allow-scripts")');
    expect(PAGE).toContain("script-src 'nonce-");
    expect(PAGE).toContain("connect-src 'none'");
  });

  it("vendored muxer defines the Mp4Muxer global the app script uses", () => {
    const [, muxer] = scriptBlocks(PAGE);
    // The vendored build must never contain a </script> terminator — it is
    // inlined into the page (scriptBlocks above would also mis-split).
    expect(muxer.toLowerCase()).not.toContain("</scr" + "ipt");
    const kinds = new Function(
      muxer + "; return [typeof Mp4Muxer, typeof Mp4Muxer.Muxer, typeof Mp4Muxer.ArrayBufferTarget];",
    )() as string[];
    expect(kinds).toEqual(["object", "function", "function"]);
  });

  it("wires the MP4 export UI", () => {
    expect(PAGE).toContain('<button id="export"');
    expect(PAGE).toContain("VideoEncoder.isConfigSupported");
    expect(PAGE).toContain("Mp4Muxer.ArrayBufferTarget");
  });
});

describe("queryParam", () => {
  it("extracts and decodes values", () => {
    expect(queryParam("id=abc&frame=0001.png", "frame")).toBe("0001.png");
    expect(queryParam("id=a%3Ab", "id")).toBe("a:b");
    expect(queryParam("id=x", "missing")).toBeUndefined();
  });
});

describe("manifest", () => {
  it("declares the sidebar entry, routes, and capabilities", () => {
    const m = manifest;
    const item = m.ui.items[0];
    expect(item.kind).toBe("sidebar");
    expect(item.id).toBe("playwright-tests");
    expect(item.path).toBe("/plugin-api/v1/playwright-video");
    expect(item.icon).toMatch(/^<svg /);
    expect(item.icon).toContain('stroke="currentColor"');
    expect(m.hooks).toContain("http.request.authed");
    const authed = m.routes.authed.map((r: any) => `${r.method} ${r.path}`);
    expect(authed).toContain("GET /api/plugin-ui/playwright-video/frame");
    expect(authed).toContain("GET /api/plugin-ui/playwright-video/dom");
    expect(m.version).toBe("1.0.0");
    expect(m.capabilities).toEqual(["browser-runs", "user-authority"]);
    expect(m.ui.connect ?? []).toEqual([]);
    expect(m.ui.popups ?? false).toBe(false);
  });
});

/// Install fake host functions: `name` → handler over the parsed input.
function installHost(fns: Record<string, (input: any) => any>) {
  const table: Record<string, (input: string) => string> = {};
  for (const [name, f] of Object.entries(fns)) {
    table[name] = (input: string) => JSON.stringify(f(JSON.parse(input)));
  }
  setHostFunctionsForTesting(table);
}

describe("dom route", () => {
  it("rejects a missing id", () => {
    const res = responseBody(
      serveAuthed({
        method: "GET",
        path: "/api/plugin-ui/playwright-video/dom",
        query: "",
      }),
    );
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain("id");
  });

  it("passes offset through and forwards eof", () => {
    let seen: any = null;
    installHost({
      browser_run_dom: (input) => {
        seen = input;
        return { events: [{ type: 4 }], next_offset: 40, eof: true, truncated: false };
      },
    });
    const res = responseBody(
      serveAuthed({
        method: "GET",
        path: "/api/plugin-ui/playwright-video/dom",
        query: "id=run-1&offset=40",
      }),
    );
    expect(seen).toEqual({ run_id: "run-1", offset: 40 });
    expect(res.status).toBe(200);
    expect(res.body.eof).toBe(true);
    expect(res.body.next_offset).toBe(40);
    expect(res.body.events).toEqual([{ type: 4 }]);
  });
});

describe("browser-runs endpoints over the host", () => {
  const authed = (path: string, query = "") =>
    responseBody(serveAuthed({ method: "GET", path, query }));

  it("summarizes the run list", () => {
    installHost({
      browser_runs: () => ({
        runs: [
          {
            id: "r1",
            name: "login",
            url: "http://app",
            session_id: "s1",
            started_ms: 1,
            steps: [{ n: 1, ts_ms: 1, action: "goto", frame: "0001.png" }],
            request_count: 3,
            error_count: 1,
          },
        ],
      }),
    });
    const res = authed("/api/plugin-ui/playwright-video/runs");
    expect(res.status).toBe(200);
    expect(res.body.runs[0]).toMatchObject({
      id: "r1",
      step_count: 1,
      frame_count: 1,
      request_count: 3,
      error_count: 1,
    });
  });

  it("passes run and frame ids to the host", () => {
    const seen: any[] = [];
    installHost({
      browser_run: (i) => (seen.push(i), { run: { id: i.run_id, steps: [] } }),
      browser_run_frame: (i) => (seen.push(i), { base64: "iVBORw0K" }),
    });
    expect(authed("/api/plugin-ui/playwright-video/run", "id=r%201").body.run.id).toBe("r 1");
    expect(
      authed("/api/plugin-ui/playwright-video/frame", "id=r1&frame=0001.png").body.base64,
    ).toBe("iVBORw0K");
    expect(seen).toEqual([{ run_id: "r 1" }, { run_id: "r1", frame: "0001.png" }]);
  });

  it("reports a denied host call as a 400", () => {
    setHostFunctionsForTesting({
      browser_runs: () => {
        throw "denied: capability 'browser-runs' not granted";
      },
    });
    const res = authed("/api/plugin-ui/playwright-video/runs");
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain("denied");
  });

  it("answers 404 for an unknown endpoint", () => {
    expect(authed("/api/plugin-ui/playwright-video/nope").status).toBe(404);
  });
});

describe("countErrors", () => {
  const base: RunMeta = {
    id: "r1",
    name: "t",
    url: "u",
    session_id: "s",
    started_ms: 0,
    steps: [],
  };

  it("counts failed/4xx requests and console errors", () => {
    const r: RunMeta = {
      ...base,
      network: [
        { id: 1, ts_ms: 0, method: "GET", url: "a", resource_type: "xhr", status: 200 },
        { id: 2, ts_ms: 0, method: "GET", url: "b", resource_type: "xhr", status: 404 },
        { id: 3, ts_ms: 0, method: "GET", url: "c", resource_type: "xhr", failure: "net::ERR" },
        { id: 4, ts_ms: 0, method: "GET", url: "d", resource_type: "xhr" },
      ],
      console_events: [
        { ts_ms: 0, level: "error", text: "boom" },
        { ts_ms: 0, level: "warning", text: "meh" },
      ],
    };
    expect(countErrors(r)).toBe(3);
  });

  it("treats capture-less legacy runs as error-free", () => {
    expect(countErrors(base)).toBe(0);
  });
});

describe("summarizeRun", () => {
  const base: RunMeta = {
    id: "r1",
    name: "t",
    url: "u",
    session_id: "s",
    started_ms: 0,
    steps: [
      { n: 0, ts_ms: 0, action: "open", frame: "0000.png" },
      { n: 1, ts_ms: 5, action: "click" },
    ],
  };

  it("uses core-precomputed counts from a slim RunSummary payload", () => {
    const s = summarizeRun({ ...base, request_count: 41, error_count: 7 });
    expect(s.request_count).toBe(41);
    expect(s.error_count).toBe(7);
    expect(s.step_count).toBe(2);
    expect(s.frame_count).toBe(1);
  });

  it("falls back to computing counts from a legacy full meta", () => {
    const s = summarizeRun({
      ...base,
      network: [
        { id: 1, ts_ms: 0, method: "GET", url: "a", resource_type: "xhr", status: 500 },
        { id: 2, ts_ms: 0, method: "GET", url: "b", resource_type: "xhr", status: 200 },
      ],
      console_events: [{ ts_ms: 0, level: "error", text: "boom" }],
    });
    expect(s.request_count).toBe(2);
    expect(s.error_count).toBe(2);
  });

  it("handles a capture-less legacy meta (no network fields at all)", () => {
    const s = summarizeRun(base);
    expect(s.request_count).toBe(0);
    expect(s.error_count).toBe(0);
  });
});
