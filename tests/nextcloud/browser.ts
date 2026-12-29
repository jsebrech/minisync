import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";

import type { PageConfig, PageResult } from "./page.ts";
import { connect, servers, stopSharing, TEST_ORIGIN } from "./server.ts";

// checks the built store in Chrome, against the servers, which `npm run test:nextcloud` starts: only a browser asks the
// servers for permission. The page (page.ts) does the checks, and sends the results back to this script

const OTHER_ORIGIN = "http://localhost:8991";
const TIMEOUT = 120_000;
const CHROMES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
];

const chrome = process.env.CHROME_PATH || CHROMES.find(existsSync);
if (!chrome) throw new Error("no Chrome was found: put its path in CHROME_PATH (it can be in .env)");

const read = (name: string) => readFile(fileURLToPath(new URL(name, import.meta.url)), "utf8");
const library = await read("../../dist/minisync.js");
const page = (await transform(await read("page.ts"), { loader: "ts", format: "esm", target: "es2022" })).code;
const connections = await Promise.all(servers.map(async (server) =>
    ({ connection: await connect(server, "alice"), unshareRule: server.unshareRule })));

const results: PageResult[] = [];
let finish: () => void;
const finished = new Promise<void>((resolve) => { finish = resolve; });

async function answer(request: IncomingMessage, allowed: boolean): Promise<{ type?: string, body: string }|null> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const received = () => JSON.parse(Buffer.concat(chunks).toString()) as unknown;
    switch (request.url) {
        case "/": return { type: "text/html", body: "<!doctype html><script type=\"module\" src=\"/page.js\"></script>" };
        case "/page.js": return { type: "text/javascript", body: page };
        case "/minisync.js": return { type: "text/javascript", body: library };
        case "/config": {
            const config: PageConfig = { allowed, servers: connections, next: allowed ? OTHER_ORIGIN : null };
            return { type: "application/json", body: JSON.stringify(config) };
        }
        case "/result": {
            const result = received() as PageResult;
            results.push(result);
            console.log(result.error ? `✖ ${result.name}\n${result.error}` : `✔ ${result.name}`);
            return { body: "" };
        }
        case "/stop-sharing": {
            const { server, link } = received() as { server: number, link: string };
            await stopSharing(servers[server], "alice", link);
            return { body: "" };
        }
        case "/done":
            finish();
            return { body: "" };
        default: return null;
    }
}

const pages = [TEST_ORIGIN, OTHER_ORIGIN].map((origin) => {
    const listener = (request: IncomingMessage, response: ServerResponse) => {
        answer(request, origin === TEST_ORIGIN).then((reply) => {
            response.writeHead(reply ? 200 : 404, { "Content-Type": reply?.type ?? "text/plain" }).end(reply?.body);
        }, (error: unknown) => {
            console.error(error);
            response.writeHead(500).end();
        });
    };
    return createServer(listener).listen(Number(new URL(origin).port), "localhost");
});

const profile = await mkdtemp(join(tmpdir(), "minisync-chrome-"));
const browser = spawn(chrome, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--user-data-dir=" + profile, TEST_ORIGIN
], { stdio: "ignore" });
const closed = new Promise<string>((resolve) => {
    browser.on("error", (error) => resolve(`Chrome didn't start: ${error.message}`));
    browser.on("exit", () => resolve("Chrome stopped before the checks were done"));
});
let timer: NodeJS.Timeout|undefined;
const problem = await Promise.race([
    finished.then(() => null), closed,
    new Promise<string>((resolve) => { timer = setTimeout(() => resolve("the checks took too long"), TIMEOUT); })
]);
clearTimeout(timer);
browser.kill();
await closed;
for (const server of pages) {
    server.close();
    server.closeAllConnections();
}
await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

if (problem) console.error(problem);
if (problem || results.some(({ error }) => error)) process.exitCode = 1;
