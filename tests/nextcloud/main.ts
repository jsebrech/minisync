import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { connect, passwordOf, removeServers, servers, startServers, users, versionsOf } from "./server.ts";

// npm run nextcloud               starts the servers, and leaves them running
// npm run nextcloud -- stop       removes them, with everything in them
// npm run test:nextcloud          runs the live specs and the browser check, and removes the servers that it started

const [command = "start"] = process.argv.slice(2);

/** Run a script with node, and give its exit code */
function run(args: string[]): Promise<number> {
    return new Promise((resolve, reject) => {
        spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", ...args], {
            stdio: "inherit", env: { ...process.env, NEXTCLOUD_LIVE: "1" }
        }).on("error", reject).on("exit", (code) => resolve(code ?? 1));
    });
}

const fileOf = (name: string) => fileURLToPath(new URL(name, import.meta.url));

if (command === "start") {
    await startServers();
    for (const server of servers) {
        console.log(`\n${server.url} (${await versionsOf(server)})`);
        for (const user of users) {
            const { webdavUrl, password } = await connect(server, user);
            console.log(`  ${user}: password ${passwordOf(user)}, WebDAV ${webdavUrl} with app password ${password}`);
        }
    }
    console.log("\nnpm run nextcloud -- stop removes them");
} else if (command === "stop") {
    await removeServers(servers);
} else if (command === "test") {
    // Ctrl-C ends the script that runs, and then the servers are still removed
    process.on("SIGINT", () => {});
    const started = await startServers();
    try {
        for (const server of servers) console.log(`${server.url}: ${await versionsOf(server)}`);
        const codes = [
            await run(["--test", fileOf("../storage/stores/nextcloud.spec.ts")]),
            await run([fileOf("browser.ts")])
        ];
        process.exitCode = Math.max(...codes);
    } finally {
        await removeServers(started);
    }
} else {
    console.error(`unknown command: ${command}`);
    process.exitCode = 1;
}
