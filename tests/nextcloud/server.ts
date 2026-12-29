import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { NextcloudConnection } from "../../src/storage/index.ts";

/** A Nextcloud in a container */
export interface Server {
    /** the name of its container */
    name: string;
    url: string;
    /** whether the web server has the rule that lets the app turn off links */
    unshareRule: boolean;
}

/** The origin that the servers allow */
export const TEST_ORIGIN = "http://localhost:8990";

/** Two servers, for sharing across servers, and to test both ways of unsharing */
export const servers: [Server, Server] = [
    { name: "minisync-nextcloud-1", url: "http://127.0.0.1:8981", unshareRule: false },
    { name: "minisync-nextcloud-2", url: "http://127.0.0.1:8982", unshareRule: true }
];

export const users = ["alice", "bob"] as const;
export type User = typeof users[number];
/** The password to log in with on the website */
export const passwordOf = (user: User) => `${user}-test-password`;

const IMAGE = process.env.NEXTCLOUD_IMAGE || "nextcloud:35.0.4-apache";
// the add-on as released. Downloaded once: Nextcloud's app store refuses a computer that starts many servers in a day
const ADD_ON = {
    url: "https://github.com/digital-blueprint/webapppassword/releases/download/v26.11.0/webapppassword-26.11.0.tar.gz",
    sha256: "bd63fb594cd1a52c5c1f3618d24098c4d203d6499f7b707843ce5c5cd170bf50",
    file: fileURLToPath(new URL("../../node_modules/.cache/minisync/webapppassword-26.11.0.tar.gz", import.meta.url))
};
const START_TIMEOUT = 180_000;
// the server caches its settings: old ones were seen until 3.7 seconds after a change
const SETTINGS_DELAY = 5000;
// and app passwords for 10 seconds
const PASSWORD_DELAY = 11_000;

const execute = promisify(execFile);
const docker = async (...args: string[]) => (await execute("docker", args)).stdout.trim();
const fileOf = (name: string) => fileURLToPath(new URL(name, import.meta.url));
export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Start the servers that aren't running, wait until all are ready, and return those that were started */
export async function startServers(): Promise<Server[]> {
    const running = (await docker("ps", "--format", "{{.Names}}")).split("\n");
    const started = servers.filter(({ name }) => !running.includes(name));
    if (started.length) await downloadAddOn();
    try {
        await Promise.all(started.map(start));
        await Promise.all(servers.map(ready));
    } catch (error) {
        await removeServers(started);
        throw error;
    }
    return started;
}

/** Remove servers, with everything in them */
export async function removeServers(list: Server[]): Promise<void> {
    if (list.length) await docker("rm", "--force", "--volumes", ...list.map(({ name }) => name));
}

/** The versions of Nextcloud and of the add-on */
export async function versionsOf(server: Server): Promise<string> {
    const { versionstring } = await (await fetch(server.url + "/status.php")).json() as { versionstring: string };
    const addOn = await occ(server, "config:app:get", "webapppassword", "installed_version");
    return `Nextcloud ${versionstring}, WebAppPassword ${addOn}`;
}

/** Forget the tries with a wrong password or link, from this computer */
export async function forgetTries(server: Server): Promise<void> {
    const address = await docker("inspect", "--format", "{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}", server.name);
    await occ(server, "security:bruteforce:reset", address);
}

/** Revoke all app passwords of a user, and wait until that takes effect */
export async function revokePasswords(server: Server, user: User): Promise<void> {
    const tokens = JSON.parse(await occ(server, "user:auth-tokens:list", "--output=json", user)) as Array<{ id: number }>;
    for (const { id } of tokens) await occ(server, "user:auth-tokens:delete", user, String(id));
    await wait(PASSWORD_DELAY);
}

/** Turn off a link as the user does on Nextcloud's page, without the add-on */
export async function stopSharing(server: Server, user: User, link: string): Promise<void> {
    const headers = {
        "Authorization": "Basic " + btoa(`${user}:${passwordOf(user)}`), "OCS-APIRequest": "true", "Accept": "application/json"
    };
    const api = server.url + "/ocs/v2.php/apps/files_sharing/api/v1/shares";
    const { ocs } = await (await fetch(api, { headers })).json() as { ocs: { data: Array<{ id: string, url: string }> } };
    const share = ocs.data.find(({ url }) => url === link);
    if (!share) throw new Error("there is no such link");
    const { ok, status } = await fetch(`${api}/${share.id}`, { method: "DELETE", headers });
    if (!ok) throw new Error(`the link can't be deleted: ${status}`);
}

/** Run Nextcloud's command line tool */
export function occ({ name }: Server, ...args: string[]): Promise<string> {
    return docker("exec", "--user", "www-data", name, "php", "occ", ...args);
}

/** Change settings, and wait until they take effect */
export async function configure(server: Server, ...commands: string[][]): Promise<void> {
    for (const command of commands) await occ(server, ...command);
    await wait(SETTINGS_DELAY);
}

/** A connection with a new app password */
export async function connect(server: Server, user: User): Promise<NextcloudConnection> {
    const output = await docker("exec", "--user", "www-data", "--env", "NC_PASS=" + passwordOf(user), server.name,
        "php", "occ", "user:auth-tokens:add", "--password-from-env", user);
    return {
        webdavUrl: `${server.url}/remote.php/dav/files/${user}/`,
        loginName: user,
        password: output.split("\n").at(-1)!.trim()
    };
}

/** Get the add-on, unless an earlier run did */
async function downloadAddOn(): Promise<void> {
    const isRight = (contents: Uint8Array) => createHash("sha256").update(contents).digest("hex") === ADD_ON.sha256;
    const cached = await readFile(ADD_ON.file).catch(() => null);
    if (cached && isRight(cached)) return;
    const reply = await fetch(ADD_ON.url);
    if (!reply.ok) throw new Error(`the add-on can't be downloaded: ${reply.status}`);
    const contents = new Uint8Array(await reply.arrayBuffer());
    if (!isRight(contents)) throw new Error("the add-on that was downloaded has another checksum");
    await mkdir(dirname(ADD_ON.file), { recursive: true });
    await writeFile(ADD_ON.file, contents);
}

async function start({ name, url, unshareRule }: Server): Promise<void> {
    // one that was stopped
    await docker("rm", "--force", "--volumes", name).catch(() => {});
    await docker("create", "--name", name, "--publish", `${new URL(url).host}:80`,
        "--env", "SQLITE_DATABASE=nextcloud",
        "--env", "NEXTCLOUD_ADMIN_USER=admin", "--env", "NEXTCLOUD_ADMIN_PASSWORD=admin-test-password",
        "--env", "NEXTCLOUD_TRUSTED_DOMAINS=127.0.0.1 localhost",
        "--env", "TEST_ORIGIN=" + TEST_ORIGIN, IMAGE);
    await docker("cp", ADD_ON.file, name + ":/tmp/webapppassword.tar.gz");
    // copied, as not every runtime can mount this folder
    await docker("cp", fileOf("setup.sh"), name + ":/docker-entrypoint-hooks.d/post-installation/setup.sh");
    if (unshareRule) await docker("cp", fileOf("unshare-rule.conf"), name + ":/etc/apache2/conf-enabled/unshare-rule.conf");
    await docker("start", name);
}

/** Wait until a server is installed and set up: it only answers after that */
async function ready({ name, url }: Server): Promise<void> {
    for (const end = Date.now() + START_TIMEOUT; Date.now() < end; await wait(500)) {
        const status = await fetch(url + "/status.php").then((reply) => reply.json(), () => null) as { installed?: boolean }|null;
        if (status?.installed) return;
        if (await docker("inspect", "--format", "{{.State.Running}}", name) !== "true") break;
    }
    throw new Error(`${name} didn't start:\n` + await docker("logs", "--tail", "30", name));
}
