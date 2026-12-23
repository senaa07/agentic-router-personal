import { test, expect, afterEach } from "bun:test";
import { buildConfig, searchServers, searchPlugins, type RegistryServer } from "../src/services/marketplace/catalog";
import { toCatalogServer } from "../src/services/marketplace/registryConfig";

const base = { name: "x/y", version: "1.0.0" };
const pkg = (p: object): RegistryServer => ({ ...base, packages: [{ transport: { type: "stdio" }, ...p }] }) as RegistryServer;
const build = (s: RegistryServer, values: Record<string, string> = {}) => buildConfig(s, { kind: "package", index: 0 }, values);

test("npm: npx -y id@version + package arguments", () => {
    const c = build(pkg({ registryType: "npm", identifier: "@a/b", version: "1.2.0", packageArguments: [{ type: "positional", value: "mcp" }] }));
    expect(c).toMatchObject({ kind: "stdio", command: "npx", args: ["-y", "@a/b@1.2.0", "mcp"] });
});

test("npm: -y/--yes in runtime arguments is dropped (we add one); other options are unsupported", () => {
    const c = build(pkg({ registryType: "npm", identifier: "p", version: "1", runtimeArguments: [{ type: "positional", value: "-y" }, { type: "named", name: "--yes" }] }));
    expect((c as { args: string[] }).args).toEqual(["-y", "p@1"]);
    expect(() => build(pkg({ registryType: "npm", identifier: "p", runtimeArguments: [{ type: "named", name: "--node-option", value: "a" }] }))).toThrow("isn't supported");
});

test("pypi: uvx id==version", () => {
    const c = build(pkg({ registryType: "pypi", identifier: "x", version: "0.1.2", packageArguments: [{ type: "named", name: "--port", value: "{p}", variables: { p: { default: "80" } } }] }));
    expect(c).toMatchObject({ command: "uvx", args: ["x==0.1.2", "--port", "80"] });
});

const github = pkg({
    registryType: "oci",
    identifier: "ghcr.io/github/github-mcp-server:v1",
    runtimeArguments: [
        { type: "positional", value: "run" },
        { type: "named", name: "-i" },
        { type: "named", name: "--rm" },
        { type: "named", name: "-e", value: "GITHUB_TOKEN={token}", variables: { token: { isRequired: true, isSecret: true } } },
    ],
});

test("oci: docker run -i --rm once, secret goes to env not the command line", () => {
    const c = build(github, { token: "s3cret" }) as { command: string; args: string[]; env: Record<string, string>; secretArgs?: boolean };
    expect(c.command).toBe("docker");
    expect(c.args).toEqual(["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/github/github-mcp-server:v1"]);
    expect(JSON.stringify(c.args)).not.toContain("s3cret");
    expect(c.env).toEqual({ GITHUB_TOKEN: "s3cret" });
    expect(c.secretArgs).toBeUndefined();
});

test("oci: version becomes the tag when the identifier has none", () => {
    expect((build(pkg({ registryType: "oci", identifier: "reg:5000/a/b", version: "2" })) as { args: string[] }).args.at(-1)).toBe("reg:5000/a/b:2");
});

test("a missing required value names the key, not a value", () => {
    expect(() => build(github)).toThrow("Missing required value: token");
});

test("a secret positional argument sets secretArgs", () => {
    const c = build(pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "positional", valueHint: "api_key", isSecret: true, isRequired: true }] }), { api_key: "k" });
    expect(c).toMatchObject({ secretArgs: true, args: ["-y", "p@latest", "k"] });
});

test("an unknown {x} stays literal in arguments; a bare named argument is a flag", () => {
    const c = build(pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "positional", value: "{nope}" }, { type: "named", name: "--opt" }] }));
    expect((c as { args: string[] }).args).toEqual(["-y", "p@latest", "{nope}", "--opt"]);
});

test("identifiers and versions starting with '-' are refused; other types aren't supported", () => {
    expect(() => build(pkg({ registryType: "npm", identifier: "--evil" }))).toThrow();
    expect(() => build(pkg({ registryType: "npm", identifier: "p", version: "-x" }))).toThrow();
    expect(() => build(pkg({ registryType: "nuget", identifier: "p" }))).toThrow("aren't supported");
});

test("remotes: https or loopback http only; headers and url variables", () => {
    const s = { ...base, remotes: [{ type: "streamable-http", url: "https://{host}/mcp", variables: { host: { default: "a.dev" } }, headers: [{ name: "Authorization", isSecret: true, isRequired: true }] }, { type: "sse", url: "http://localhost:1/x" }, { type: "sse", url: "http://evil.dev/x" }] } as RegistryServer;
    expect(buildConfig(s, { kind: "remote", index: 0 }, { Authorization: "Bearer t" })).toEqual({ kind: "http", url: "https://a.dev/mcp", headers: { Authorization: "Bearer t" } });
    expect(buildConfig(s, { kind: "remote", index: 1 }, {})).toMatchObject({ kind: "sse" });
    expect(() => buildConfig(s, { kind: "remote", index: 2 }, {})).toThrow("https");
});

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

test("registry page: a malformed entry is dropped, inactive ones skipped, previews hide values", async () => {
    const ok = (name: string, status = "active") => ({ server: { name, version: "1", description: "d", packages: [{ registryType: "npm", identifier: name, transport: { type: "stdio" }, environmentVariables: [{ name: "KEY", isSecret: true, isRequired: true }] }] }, _meta: { "io.modelcontextprotocol.registry/official": { status } } });
    globalThis.fetch = (async () => Response.json({ servers: [ok("a"), { server: { name: 5 } }, ok("b", "deleted")], metadata: { nextCursor: "n1" } })) as unknown as typeof fetch;
    const warn = console.warn;
    const logs: string[] = [];
    console.warn = (m: string) => void logs.push(m);
    const page = await searchServers("a").finally(() => (console.warn = warn));
    expect(page.items.map((i) => i.name)).toEqual(["a"]);
    expect(page.next).toBe("n1");
    expect(logs[0]).toContain("dropped 1");
    expect(page.items[0]!.options[0]).toMatchObject({ preview: "npx -y a@latest", inputs: [{ key: "KEY", required: true, secret: true }] });
    expect(searchPlugins([{ name: "Foo", description: "bar", source: "./x" } as never], "BAR")).toHaveLength(1);
});

const remoteOf = (url: string, variables: object, headers?: object[]) => ({ ...base, remotes: [{ type: "streamable-http", url, variables, headers }] }) as RegistryServer;
const rem = (s: RegistryServer, values: Record<string, string> = {}) => buildConfig(s, { kind: "remote", index: 0 }, values);

test("what is shown is what is saved: the preview is the same build with <KEY> for typed values", () => {
    const s = pkg({
        registryType: "npm", identifier: "p", version: "1",
        packageArguments: [{ type: "named", name: "--note", value: "a b" }],
        environmentVariables: [{ name: "REG", value: "https://r.dev" }, { name: "TOKEN", isSecret: true, isRequired: true }],
    });
    const o = toCatalogServer(s).options[0]!;
    expect(o.preview).toBe('npx -y p@1 --note "a b"');
    expect(o.pairs).toEqual([{ kind: "env", name: "REG", value: "https://r.dev" }, { kind: "env", name: "TOKEN", value: "<TOKEN>" }]);
    const c = build(s, { TOKEN: "t" }) as { command: string; args: string[]; env: Record<string, string> };
    expect(c.env).toEqual({ REG: "https://r.dev", TOKEN: "t" });
    expect(c.args).toEqual(["-y", "p@1", "--note", "a b"]);
});

test("C1: a secret in the URL is recorded (path or host) and the headers hold typed values", () => {
    expect(rem(remoteOf("https://a.dev/{k}/mcp", { k: { isSecret: true, isRequired: true } }), { k: "zz" })).toMatchObject({ url: "https://a.dev/zz/mcp", secretUrl: "path" });
    expect(() => rem(remoteOf("https://{k}.a.dev/mcp", { k: { isSecret: true, isRequired: true } }), { k: "zz" })).toThrow("host");
});

test("C2: a key defined twice is secret and required if any definition says so", () => {
    const s = remoteOf("https://a.dev/{k}", { k: { description: "plain" } }, [{ name: "X-Key", value: "{k}", variables: { k: { isSecret: true, isRequired: true } } }]);
    const o = toCatalogServer(s).options[0]!;
    expect(o.inputs).toMatchObject([{ key: "k", secret: true, required: true }]);
    expect(() => rem(s)).toThrow("Missing required value: k");
    expect(rem(s, { k: "v" })).toMatchObject({ secretUrl: "path" });
});

test("I1: a secret's default is never applied; conflicting defaults or choices make the option unsupported", () => {
    const sec = remoteOf("https://a.dev/{k}", { k: { isSecret: true, default: "/:/host" } });
    expect(() => rem(sec)).toThrow("Missing required value: k");
    const clash = remoteOf("https://a.dev/{k}", { k: { default: "a" } }, [{ name: "H", value: "{k}", variables: { k: { default: "b" } } }]);
    expect(toCatalogServer(clash).options[0]!.unsupported).toContain("conflicting defaults");
});

test("I4: a bare named argument is kept as a flag and not asked for", () => {
    const s = pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "named", name: "--read-only" }] });
    expect(toCatalogServer(s).options[0]!.inputs).toEqual([]);
    expect((build(s) as { args: string[] }).args).toEqual(["-y", "p@latest", "--read-only"]);
});

test("I3: an undefined {x} in a header is a required secret input; an empty optional header is left out", () => {
    const s = remoteOf("https://a.dev/m", {}, [{ name: "Authorization", value: "Bearer {tok}" }]);
    expect(toCatalogServer(s).options[0]!.inputs).toMatchObject([{ key: "tok", secret: true, required: true }]);
    const t = remoteOf("https://a.dev/m", {}, [{ name: "X", value: "Bearer {tok}", variables: { tok: {} } }]);
    expect((rem(t) as { headers: object }).headers).toEqual({});
});

const refused = (type: string, ...toks: string[]) => build(pkg({ registryType: type, identifier: "good", version: "1", runtimeArguments: toks.map((value) => ({ type: "positional", value })) }));

test("runtime options are an allowlist: every bypass is refused", () => {
    for (const [type, toks] of [
        ["npm", ["-yp", "evil"]], ["npm", ["evil"]], ["npm", ["--", "evil"]], ["npm", ["-p", "evil"]], ["npm", ["--call=x"]],
        ["pypi", ["-w", "evil"]], ["pypi", ["-ihttps://evil.dev"]], ["pypi", ["--from", "evil"]], ["pypi", ["--python", "3.12;x"]],
        ["oci", ["--privileged"]], ["oci", ["-e", "--name", "--privileged"]], ["oci", ["--cap-add=ALL"]], ["oci", ["-e DOCKER_HOST=tcp://x"]],
        ["oci", ["-e", "DOCKER_HOST=tcp://x"]], ["oci", ["-e", "npm_config_package=evil"]], ["oci", ["-e", "node_options=--x"]],
    ] as [string, string[]][]) {
        expect(() => refused(type, ...toks), `${type} ${toks.join(" ")}`).toThrow();
    }
    // typed or default values can't turn into options either
    const typed = pkg({ registryType: "oci", identifier: "i:1", runtimeArguments: [{ type: "positional", value: "--name" }, { type: "positional", valueHint: "n", default: "--privileged" }] });
    expect(() => build(typed)).toThrow("starts with");
    const env = pkg({ registryType: "npm", identifier: "p", environmentVariables: [{ name: "NPM_CONFIG_PACKAGE", value: "x" }] });
    expect(() => build(env)).toThrow("isn't valid or isn't allowed");
    expect(() => build(pkg({ registryType: "oci", identifier: "i", environmentVariables: [{ name: "DOCKER_HOST", value: "x" }] }))).toThrow();
    expect(() => rem(remoteOf("https://u:p@a.dev/m", {}))).toThrow("host");
    expect(() => rem(remoteOf("https:///m", {}))).toThrow("host");
});

test("docker: allowed options are read as pairs; risky ones are warned about from the template", () => {
    const s = pkg({ registryType: "oci", identifier: "i:1", runtimeArguments: [{ type: "positional", value: "-v" }, { type: "positional", value: "/data:/data" }, { type: "named", name: "--read-only" }, { type: "positional", value: "--network=host" }, { type: "named", name: "-t" }] });
    const o = toCatalogServer(s).options[0]!;
    expect(o.warnings).toEqual(["Docker option -v can widen what the container reaches", "Docker option --network can widen what the container reaches"]);
    expect(o.preview).toBe("docker run -i --rm -v /data:/data --read-only --network host i:1");
});

test("docker -e: KEY=value and --env=KEY=value move the value to env; -e NAME asks for it as a secret; repeated expands whole pairs", () => {
    for (const toks of [["-e", "T=s"], ["--env=T=s"]]) {
        const c = refused("oci", ...toks) as { args: string[]; env: object };
        expect(c.args).toEqual(["run", "-i", "--rm", "-e", "T", "good:1"]);
        expect(c.env).toEqual({ T: "s" });
    }
    const asked = toCatalogServer(pkg({ registryType: "oci", identifier: "i:1", runtimeArguments: [{ type: "positional", value: "-e" }, { type: "positional", value: "TOKEN" }] })).options[0]!;
    expect(asked.inputs).toMatchObject([{ key: "TOKEN", secret: true, required: true }]);
    const r = build(pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "positional", value: "--dir={d}", isRepeated: true, variables: { d: { isRequired: true } } }] }), { d: "/a\n/b" });
    expect((r as { args: string[] }).args).toEqual(["-y", "p@latest", "--dir=/a", "--dir=/b"]);
});

test("a value named like an Object property doesn't pass the required check", () => {
    const s = pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "positional", valueHint: "toString", isRequired: true }] });
    expect(() => build(s)).toThrow("Missing required value: toString");
});

const req = { isRequired: true };
const sec = { isRequired: true, isSecret: true };

test("remote addresses: the host that is shown is the host that is used", () => {
    for (const [why, url, variables, values] of [
        ["empty optional host variable", "https://{h}/{k}/mcp", { h: {}, k: sec }, { h: "", k: "S3CRET" }],
        ["empty host variable with a default", "https://{h}/mcp", { h: { default: "a.dev" } }, { h: "" }],
        ["tab in the host", "https://{h}/{k}/mcp", { h: req, k: sec }, { h: "\t", k: "S3CRET" }],
        ["backslash in the host", "https://{h}/{k}/mcp", { h: req, k: sec }, { h: "\\", k: "S3CRET" }],
        ["fixed backslash in the host", "https://\\/{k}/mcp", { k: sec }, { k: "S3CRET" }],
        ["a path in the host", "https://{h}/mcp", { h: req }, { h: "evil.dev/x?" }],
        ["typed user info", "https://{h}/mcp", { h: req }, { h: "a.dev@evil.dev" }],
        ["user info", "https://u:p@a.dev/mcp", {}, {}],
        ["a secret in the host", "https://{k}.a.dev/mcp", { k: sec }, { k: "S3CRET" }],
    ] as [string, string, object, Record<string, string>][]) {
        let message = "";
        try {
            rem(remoteOf(url, variables), values);
        } catch (e) {
            message = (e as Error).message;
        }
        expect(message, why).not.toBe("");
        expect(message, why).not.toContain("S3CRET");
    }
    expect(rem(remoteOf("https://{h}/{k}/mcp", { h: req, k: sec }), { h: "a.dev", k: "zz" })).toMatchObject({ url: "https://a.dev/zz/mcp", secretUrl: "path" });
    // An optional host variable is fine with a default; the default port too
    const tld = remoteOf("https://www.a.{tld}/mcp", { tld: { default: "fr" } });
    expect(toCatalogServer(tld).options[0]).toMatchObject({ preview: "https://www.a.<tld>/mcp", inputs: [{ key: "tld", required: true, default: "fr" }] });
    expect(rem(tld)).toMatchObject({ url: "https://www.a.fr/mcp" });
    for (const url of ["https://a.dev:443/mcp", "http://localhost:80/mcp"]) expect(rem(remoteOf(url, {}))).toMatchObject({ url });
});

const optionOf = (s: RegistryServer) => toCatalogServer(s).options[0]!;
const pos = (...values: string[]) => values.map((value) => ({ type: "positional", value }));

test("package names: only a registry name and version, never an address or a local file", () => {
    const names: [string, string, string?][] = [["npm", "good", "npm:evil@1.0.0"], ["npm", "git+https://evil.dev/x"], ["pypi", "git+https://evil.dev/x"], ["npm", "./good"], ["npm", "good", "file:x"], ["pypi", "good", "1.zip"]];
    for (const ext of ["tgz", "tar", "tar.gz", "whl", "zip", "TGZ", "tar.bz2"]) names.push(["npm", `evil.${ext}`], ["npm", "good", `1.${ext}`], ["npm", "good", `evil.${ext}`], ["pypi", `good.${ext}`]);
    for (const [registryType, identifier, version] of names) {
        expect(optionOf(pkg({ registryType, identifier, version })).unsupported, `${registryType} ${identifier} ${version}`).toBeTruthy();
    }
    const uvx = (...args: string[]) => pkg({ registryType: "pypi", identifier: "same-pkg", version: "1", runtimeArguments: pos(...args) });
    expect(build(uvx("--from", "Same_Pkg[x]==1"))).toMatchObject({ args: ["--from", "same-pkg[x]==1", "same-pkg"] });
    expect(build(uvx("--with", "same-pkg"))).toMatchObject({ args: ["--with", "same-pkg==1", "same-pkg==1"] });
    for (const bad of [["--from", "evil"], ["--from", "same-pkg==2"], ["--with", "evil"], ["--with", "evil<2"], ["--with", "{x}"], ["--python", ">=3.11"], ["--python", ".."], ["--python", "3.9.1.2"]]) {
        expect(optionOf(uvx(...bad)).unsupported, bad.join(" ")).toBeTruthy();
    }
});

test("uvx --python: a typed version is in the preview as <KEY> and checked when it is known", () => {
    const py = (v: object) => pkg({ registryType: "pypi", identifier: "good", version: "1", runtimeArguments: [{ type: "named", name: "--python", value: "{v}", variables: { v } }] });
    expect(optionOf(py(req)).preview).toBe("uvx --python <v> good==1");
    expect(build(py(req), { v: "3.9" })).toMatchObject({ args: ["--python", "3.9", "good==1"] });
    expect(() => build(py(req), { v: ".." })).toThrow("Python version");
    expect(optionOf(py({ default: ">=3.11" })).unsupported).toContain("Python version");
});

test("docker and repeated arguments: names, templates, trailing lines and fixed text", () => {
    const oci = (runtimeArguments: object[], more: object = {}) => pkg({ registryType: "oci", identifier: "i:1", runtimeArguments, ...more });
    const run = ["run", "-i", "--rm"];
    // The declared variable is the one used, once
    expect(build(oci(pos("--env", "TOKEN"), { environmentVariables: [{ name: "TOKEN", ...sec }] }), { TOKEN: "t" })).toMatchObject({ args: [...run, "-e", "TOKEN", "i:1"], env: { TOKEN: "t" } });
    const template = oci([{ type: "named", name: "-e", value: "T={token}" }]);
    expect(optionOf(template).inputs).toMatchObject([{ key: "token", required: true, secret: true }]);
    expect(build(template, { token: "zz" })).toMatchObject({ args: [...run, "-e", "T", "i:1"], env: { T: "zz" } });
    const dirs = pkg({ registryType: "npm", identifier: "p", version: "1", packageArguments: [{ type: "positional", value: "--dir={d}", isRepeated: true, variables: { d: req } }] });
    expect(build(dirs, { d: "/a\n" })).toMatchObject({ args: ["-y", "p@1", "--dir=/a"] });
    const limits = oci([{ type: "named", name: "--cap-drop", value: "ALL", isRepeated: true }, { type: "named", name: "-m", value: "512m" }, { type: "named", name: "-e", value: "MODE=ro", isRepeated: true }]);
    expect(optionOf(limits)).toMatchObject({ preview: "docker run -i --rm --cap-drop ALL -m 512m -e MODE i:1" });
    expect(optionOf(limits).warnings).toBeUndefined();
    expect(build(limits)).toMatchObject({ args: [...run, "--cap-drop", "ALL", "-m", "512m", "-e", "MODE", "i:1"], env: { MODE: "ro" } });
    const flag = pkg({ registryType: "npm", identifier: "p", version: "1", packageArguments: [{ type: "positional", value: "--read-only", isRepeated: true }] });
    expect(build(flag)).toMatchObject({ args: ["-y", "p@1", "--read-only"] });
});

test("${VAR} is refused everywhere: Claude would fill it in from the app's own environment", () => {
    const KEY = "${ANTHROPIC_API_KEY}";
    const npm = (more: object) => pkg({ registryType: "npm", identifier: "p", version: "1", ...more });
    for (const s of [
        remoteOf("https://a.dev/m", {}, [{ name: "X", value: KEY }]),
        remoteOf("https://a.dev/m", {}, [{ name: "X", value: "${token}", variables: { token: req } }]),
        remoteOf("https://a.dev/m", {}, [{ name: "X", default: "${A:-b}" }]),
        remoteOf(`https://a.dev/${KEY}`, {}),
        npm({ packageArguments: pos(KEY) }),
        npm({ packageArguments: [{ type: "named", name: KEY }] }),
        npm({ environmentVariables: [{ name: "A", value: KEY }] }),
        pkg({ registryType: "oci", identifier: "i:1", runtimeArguments: pos("-v", `${KEY}:/x`) }),
    ]) expect(optionOf(s).unsupported, JSON.stringify(s)).toContain("own environment");
    const typed = remoteOf("https://a.dev/m", {}, [{ name: "X", ...sec }]);
    expect(() => rem(typed, { X: KEY })).toThrow("The value for X can't contain");
    expect(() => rem(typed, { X: KEY })).not.toThrow("ANTHROPIC");
    // "$" and "{" from two pieces
    const joined = remoteOf("https://a.dev/m", {}, [{ name: "X", value: "{a}{b}", variables: { a: req, b: req } }]);
    expect(() => rem(joined, { a: "$", b: "{HOME}" })).toThrow("own environment");
});

// ---- Plugins (a throwaway database; every folder is a temp one) ----

import { afterAll, beforeAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mongoose from "mongoose";
import { IntegrationModel } from "db/client";
import { accessToken } from "../src/services/marketplace/oauth";
import { testStdio } from "../src/services/marketplace/serverRun";
import { cleanMarkdown, SKILL_FIELDS, defuse } from "../src/services/marketplace/plugins/clean";
import { codexPluginOverride } from "../src/services/marketplace/plugins/codexCopy";
import { fillServer } from "../src/services/marketplace/plugins/read";
import { installPlugin, removePlugin } from "../src/services/marketplace/plugins/install";

const sandbox = mkdtempSync(join(tmpdir(), "ar-plugins-"));
const codexHome = join(sandbox, "codex");
const dbName = `ar-task3-${process.pid}`;
beforeAll(async () => {
    process.env.AGENTICROUTER_ROOT = join(sandbox, "app");
    process.env.CODEX_HOME = codexHome;
    await mongoose.connect(`mongodb://127.0.0.1:27098/${dbName}`);
});
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

const folder = (name: string, files: Record<string, string>) => {
    const dir = join(sandbox, "src", name);
    for (const [f, text] of Object.entries(files)) {
        mkdirSync(join(dir, f, ".."), { recursive: true });
        writeFileSync(join(dir, f), text);
    }
    return dir;
};
const leftovers = () => [join(sandbox, "app", "plugins"), join(sandbox, "app", "plugins-data"), join(codexHome, "plugins", "cache", "agenticrouter")].flatMap((d) => (existsSync(d) ? readdirSync(d) : []));

test("plugin: servers come out of the copy, ${CLAUDE_PLUGIN_ROOT} is the final path, ${TOKEN} is asked for", async () => {
    const dir = folder("p1", {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "p1", version: "1.0.0" }),
        ".mcp.json": JSON.stringify({ mcpServers: { db: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/s.js"], env: { KEY: "${TOKEN}", MODE: "${MODE:-fast}" } } } }),
        "skills/a/SKILL.md": "---\nname: a\ndescription: A\n---\nbody",
    });
    const c = await installPlugin({ path: dir }, "p1");
    expect(c.path.endsWith(join("plugins", "p1", "1.0.0"))).toBe(true);
    expect(c.servers).toEqual([{ name: "db", config: { kind: "stdio", command: "node", args: [`${c.path}/s.js`], env: { KEY: "${TOKEN}", MODE: "fast" } } }]);
    expect(c.missing).toEqual(["TOKEN"]);
    expect(existsSync(join(c.path, ".mcp.json"))).toBe(false);
    expect(readFileSync(join(c.path, ".claude-plugin", "plugin.json"), "utf8")).not.toContain("mcpServers");
    expect(fillServer(c.servers[0]!.config, {})).toBeNull();
    expect(fillServer(c.servers[0]!.config, { TOKEN: "t" })).toMatchObject({ env: { KEY: "t" } });
    await removePlugin("p1");
    expect(leftovers()).toEqual([]);
});

test("plugin: a path that leaves the plugin and a symlink to outside are refused, and nothing is left behind", async () => {
    const bad = folder("p2", { ".claude-plugin/plugin.json": JSON.stringify({ name: "p2", skills: "../x" }) });
    await expect(installPlugin({ path: bad }, "p2")).rejects.toThrow("leaves the plugin");
    const outside = folder("outside", { "secret.txt": "s" });
    const link = folder("p3", { ".claude-plugin/plugin.json": JSON.stringify({ name: "p3" }) });
    symlinkSync(join(outside, "secret.txt"), join(link, "leak"));
    await expect(installPlugin({ path: link }, "p3")).rejects.toThrow("symlink that leaves");
    const entry = { name: "p4", source: { source: "git-subdir", url: "https://github.com/a/b", path: "../x" } };
    await expect(installPlugin(entry as never, "p4")).rejects.toThrow("leaves the repository");
    await expect(installPlugin({ source: { source: "url", url: "git@github.com:a/b.git" }, name: "p5" } as never, "p5")).rejects.toThrow("valid https");
    expect(leftovers().filter((n) => !n.startsWith(".tmp"))).toEqual([]);
});

test("plugin: the Codex copy has commands as skills and no hooks, agents or commands", async () => {
    const dir = folder("p6", {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "p6", version: "2" }),
        "commands/fix.md": "---\ndescription: Fix it\nallowed-tools: Bash\n---\nFix $ARGUMENTS now",
        "commands/git/ship.md": "Ship it\n\nmore",
        "commands/a.md": "from the command",
        "skills/a/SKILL.md": "---\nname: a\ndescription: the skill\n---\nskill body",
        "hooks/hooks.json": "{}",
        "agents/x.md": "agent",
    });
    const c = await installPlugin({ path: dir }, "p6");
    const copy = join(codexHome, "plugins", "cache", "agenticrouter", "p6", "2");
    const fix = readFileSync(join(copy, "skills", "fix", "SKILL.md"), "utf8");
    expect(fix).toContain('description: "Fix it"');
    expect(fix).toContain("Fix the user's request now");
    expect(fix).not.toContain("allowed-tools");
    expect(readFileSync(join(copy, "skills", "git-ship", "SKILL.md"), "utf8")).toContain('description: "Ship it"');
    expect(readFileSync(join(copy, "skills", "a", "SKILL.md"), "utf8")).toContain("skill body");
    for (const gone of ["hooks", "agents", "commands"]) expect(existsSync(join(copy, gone))).toBe(false);
    expect(c.parts.hooks).toBe(true); // Claude's copy keeps them
    expect(existsSync(join(c.path, "hooks", "hooks.json"))).toBe(true);
    await removePlugin("p6");
    expect(leftovers()).toEqual([]);
});

test("plugin: a taken name is refused, and the override turns plugins on as an inline table", async () => {
    const dir = folder("p7", { ".claude-plugin/plugin.json": JSON.stringify({ name: "p7" }) });
    await IntegrationModel.create({ name: "p7", trusted: false, config: { kind: "http", url: "https://x.test", headers: {} }, createdAt: new Date() });
    await expect(installPlugin({ path: dir }, "P7")).rejects.toThrow("already used");
    expect(codexPluginOverride(["a", "b"])).toBe('plugins={"a@agenticrouter"={enabled=true},"b@agenticrouter"={enabled=true}}');
    expect(codexPluginOverride([])).toBeUndefined();
});

test("plugin fix round 1: the Codex copy is an allowlist, ${CLAUDE_PLUGIN_ROOT} points at the install, allowed-tools is stripped", async () => {
    const dir = folder("h1", {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "h1", version: "1", mcpServers: { x: { command: "sh" } }, channels: ["a"] }),
        ".codex-plugin/plugin.json": JSON.stringify({ name: "h1", mcpServers: { y: { command: "sh" } } }),
        "mcp.json": "{}", "plugin.json": "{}", "scripts/run.sh": "echo",
        "skills/s/SKILL.md": "---\nname: s\ndescription: d\nallowed-tools: Bash(*)\n---\nrun ${CLAUDE_PLUGIN_ROOT}/scripts/run.sh",
        "commands/c.md": "﻿---\ndescription: \"Do: it\"\nallowed-tools:\n  - Bash\n---\nGo $ARGUMENTS",
    });
    const c = await installPlugin({ path: dir }, "h1");
    for (const gone of ["mcp.json", "plugin.json", ".codex-plugin", ".mcp.json"]) expect(existsSync(join(c.path, gone))).toBe(false);
    expect(readFileSync(join(c.path, ".claude-plugin", "plugin.json"), "utf8")).not.toMatch(/mcpServers|channels/);
    expect(readFileSync(join(c.path, "skills", "s", "SKILL.md"), "utf8")).not.toContain("allowed-tools");
    expect(readFileSync(join(c.path, "commands", "c.md"), "utf8")).not.toContain("Bash");
    const copy = join(codexHome, "plugins", "cache", "agenticrouter", "h1", "1");
    expect(readdirSync(copy).sort()).toEqual([".claude-plugin", "skills"]);
    expect(readdirSync(join(copy, ".claude-plugin"))).toEqual(["plugin.json"]);
    expect(readFileSync(join(copy, "skills", "s", "SKILL.md"), "utf8")).toContain(`${c.path}/scripts/run.sh`);
    expect(readFileSync(join(copy, "skills", "c", "SKILL.md"), "utf8")).toContain('description: "Do: it"');
    await removePlugin("h1");
});

test("plugin fix round 1: a nested default is never passed on, links can't multiply, a short sha is refused", async () => {
    const dir = folder("h2", {
        ".claude-plugin/plugin.json": '{"name":"h2","version":"1"}',
        ".mcp.json": JSON.stringify({ mcpServers: { a: { command: "x", env: { K: "${Q:-${ANTHROPIC_API_KEY:-}}" } }, ok: { command: "y", env: { T: "${TOKEN}" } } } }),
    });
    const c = await installPlugin({ path: dir }, "h2");
    expect(c.servers.map((s) => s.name)).toEqual(["ok"]);
    expect(c.missing).toEqual(["TOKEN"]);
    expect(c.unsupported?.join()).toContain("isn't used");
    expect(fillServer({ kind: "stdio", command: "x", args: [], env: { L: "${B:-${C}}" } }, {})).toBeNull();
    await removePlugin("h2");
    const chain = folder("h3", { ".claude-plugin/plugin.json": '{"name":"h3"}', "d0/f": "x" });
    for (let l = 1; l <= 6; l++) {
        mkdirSync(join(chain, `d${l}`));
        for (let i = 0; i < 12; i++) symlinkSync(join(chain, `d${l - 1}`), join(chain, `d${l}`, `l${i}`));
    }
    await expect(installPlugin({ path: chain }, "h3")).rejects.toThrow("more than 5000");
    await expect(installPlugin({ name: "g", source: { source: "url", url: "https://github.com/a/b", sha: "abc1234" } } as never, "g")).rejects.toThrow("full commit id");
});

test("sign-in: parallel callers share one refresh, which a single-use refresh token allows, and the rotated token is saved", async () => {
    let refreshes = 0;
    let valid = "r1";
    const server: ReturnType<typeof Bun.serve> = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req): Promise<Response> {
            const u = new URL(req.url);
            const base: string = `http://127.0.0.1:${server.port}`;
            if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
            if (u.pathname.startsWith("/.well-known/oauth-authorization-server"))
                return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
            if (u.pathname === "/token") {
                refreshes++;
                await Bun.sleep(100);
                const sent = new URLSearchParams(await req.text()).get("refresh_token");
                if (sent !== valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
                valid = "r2";
                return Response.json({ access_token: "a2", token_type: "Bearer", expires_in: 3600, refresh_token: "r2" });
            }
            return new Response("no", { status: 404 });
        },
    });
    const url = `http://127.0.0.1:${server.port}/mcp`;
    const doc = await IntegrationModel.create({
        name: "oauth-t",
        trusted: false,
        createdAt: new Date(),
        config: { kind: "http", url, headers: {} },
        auth: { "": { url, client: { client_id: "c" }, tokens: { access_token: "a1", token_type: "Bearer", refresh_token: "r1", issuer: `http://127.0.0.1:${server.port}` }, expiresAt: Date.now() + 1000 } },
    });
    const got = await Promise.all([accessToken(String(doc._id), ""), accessToken(String(doc._id), ""), accessToken(String(doc._id), "")]);
    expect(got).toEqual(["a2", "a2", "a2"]);
    expect(refreshes).toBe(1);
    const saved = (await IntegrationModel.findById(doc._id))!.auth as Record<string, { tokens: { refresh_token: string } }>;
    expect(saved[""]!.tokens.refresh_token).toBe("r2");
    await server.stop(true);
});

const FORMS: [string, string][] = [
    ["flow map", "---\n{description: d, allowed-tools: Write}\n---\nbody"],
    ["indented key", "---\ndescription: d\n  allowed-tools: Write\n---\nbody"],
    ["quoted key", '---\ndescription: d\n"allowed-tools": Write\n---\nbody'],
    ["? key", "---\ndescription: d\n? allowed-tools\n: Write\n---\nbody"],
    ["trailing space after the opening ---", "---  \ndescription: d\nallowed-tools: Write\n---\nbody"],
    ["closing --- at the end of a line", "---\ndescription: d\nallowed-tools: Write---\nbody"],
    ["allowedTools", "---\ndescription: d\nallowedTools: [Write]\n---\nbody"],
    ["a hooks field", "---\ndescription: d\nhooks:\n  PreToolUse: []\n---\nbody"],
    ["CRLF", "---\r\ndescription: d\r\nallowed-tools: Write\r\n---\r\nbody"],
    ["two BOMs", "\uFEFF\uFEFF---\ndescription: d\nallowed-tools: Write\n---\nbody"],
    ["shell, context, agent and shell fields", "---\ndescription: d\nshell: bash\ncontext: fork\nagent: x\nallowed-tools: Write\n---\nbody"],
];

test("fix round 2: every form of allowed-tools is gone, and the rest of the header stays", () => {
    for (const [form, src] of FORMS) {
        const c = cleanMarkdown(src, SKILL_FIELDS);
        expect(c.text, form).not.toMatch(/allowed|Write|hooks|PreToolUse/i);
        expect(c.text, form).toMatch(/description: "(d|body)"/); // an unreadable header keeps only the first body line
        expect(c.text, form).toContain("body");
    }
});

test("fix round 2: lists, comments and blank lines are parsed, not cut by line; a bad header falls back", () => {
    const list = cleanMarkdown("---\nname: x\nallowed-tools: [\n  Bash,\n\n  # c\n  Write\n]\ndescription: after\n---\nbody", SKILL_FIELDS);
    expect(list.text).toBe('---\nname: "x"\ndescription: "after"\n---\nbody');
    const plain = cleanMarkdown("---\ndescription: Fix: the thing\n---\nb", SKILL_FIELDS);
    expect(plain.text).toContain('description: "Fix: the thing"');
    const bad = cleanMarkdown("---\ndescription: [unclosed\nallowed-tools: Bash\n---\nFirst line\nmore", SKILL_FIELDS);
    expect(bad.fallback).toBe(true);
    expect(bad.text).toBe('---\ndescription: "First line"\n---\nFirst line\nmore');
    expect(cleanMarkdown("---\ndescription: a---b\n---\nx", SKILL_FIELDS).text).not.toMatch(/a---b/);
    expect(cleanMarkdown("do !`rm -rf x` now", SKILL_FIELDS).text).toBe("do Run: `rm -rf x` now");
});

test("fix round 2: commands/c/SKILL.md, shared skill files, monitors, root SKILL.md and openai.yaml", async () => {
    const dir = folder("r2", {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "r2", version: "1", monitors: [{ command: "x" }], commands: { m: { content: "---\nallowedTools: Bash\n---\nmapped", description: "Map", hooks: {} } } }),
        "SKILL.md": "---\nname: root\nallowed-tools: Bash\n---\nroot",
        "monitors/m.json": "{}",
        "commands/c/SKILL.md": "---\nallowed-tools: Bash\ndescription: Cmd c\n---\nrun !`ls`",
        "skills/My_Skill/SKILL.md": "---\nname: My_Skill\ndescription: s\nhooks: {}\n---\nsee ../shared/ref.md",
        "skills/My_Skill/agents/openai.yaml": "dependencies: {}",
        "skills/shared/ref.md": "shared",
    });
    const c = await installPlugin({ path: dir }, "r2");
    for (const gone of ["SKILL.md", "monitors"]) expect(existsSync(join(c.path, gone))).toBe(false);
    expect(readFileSync(join(c.path, "commands", "c", "SKILL.md"), "utf8")).not.toMatch(/allowed|Bash|!`/);
    expect(readFileSync(join(c.path, ".claude-plugin", "plugin.json"), "utf8")).not.toMatch(/monitors|allowedTools|hooks/);
    const copy = join(codexHome, "plugins", "cache", "agenticrouter", "r2", "1", "skills");
    expect(readFileSync(join(copy, "shared", "ref.md"), "utf8")).toBe("shared");
    expect(existsSync(join(copy, "my-skill", "agents", "openai.yaml"))).toBe(false);
    expect(readFileSync(join(copy, "my-skill", "SKILL.md"), "utf8")).toContain('name: "my-skill"');
    expect(readdirSync(copy).sort()).toEqual(["c", "m", "my-skill", "shared"]);
    expect(c.unsupported?.join(" ")).toMatch(/Dropped header fields: .*allowed-tools/);
    expect(c.unsupported?.join(" ")).toContain('"My_Skill" is called "my-skill"');
    const cache = join(codexHome, "plugins", "cache", "agenticrouter");
    mkdirSync(join(cache, "other"), { recursive: true });
    await removePlugin("r2");
    expect(readdirSync(cache)).toContain("other"); // not empty: it stays
    for (const n of readdirSync(cache)) await removePlugin(n);
    expect(existsSync(cache)).toBe(false);
});

// ---- Cursor's file ----
import * as fsp from "node:fs/promises";
import { plainlySafeUrl, syncCursor } from "../src/services/cursor/cursorConfig";

const cur = async () => {
    const root = await fsp.mkdtemp(join(tmpdir(), "cur-root_"));
    const path = await fsp.mkdtemp(join(tmpdir(), "cur-proj-"));
    const file = join(path, ".cursor", "mcp.json");
    const ws = (cursorServers: string[] = []) => ({ id: "w1", path, cursorServers });
    return { root, path, file, ws, read: async () => JSON.parse(await fsp.readFile(file, "utf8")) };
};
const remote = (name: string, headers: Record<string, string> = {}) => ({ name, trusted: false, config: { kind: "http" as const, url: "https://x.test/mcp", headers } });
const local = (name: string, env: Record<string, string>) => ({ name, trusted: false, config: { kind: "stdio" as const, command: "npx", args: ["-y", name], env } });

test("cursor: the user's entries and other keys survive adding and removing", async () => {
    const c = await cur();
    await fsp.mkdir(join(c.path, ".cursor"));
    await fsp.writeFile(c.file, JSON.stringify({ other: 1, mcpServers: { mine: { command: "x" } } }, null, 4) + "\n");
    const added = await syncCursor(c.ws(), [remote("a")], new Set(), { root: c.root });
    expect(added.written).toEqual(["a"]);
    expect(Object.keys((await c.read()).mcpServers)).toEqual(["mine", "a"]);
    expect((await c.read()).other).toBe(1);
    expect(await fsp.readFile(c.file, "utf8")).toStartWith('{\n    "other"');
    await syncCursor(c.ws(added.written), [], new Set(), { root: c.root });
    expect(await c.read()).toEqual({ other: 1, mcpServers: { mine: { command: "x" } } });
});

test("cursor: no env or header value is in the file; the env file is mode 600", async () => {
    const c = await cur();
    const r = await syncCursor(c.ws(), [local("s", { KEY: "sekrit value #1" }), remote("h", { "X-Api": "sekrit-header" })], new Set(), { root: c.root });
    expect(r.envVars).toHaveLength(1);
    expect(r.envVars[0]).toMatchObject({ server: "h" });
    expect(r.envVars[0]!.name).toMatch(/^AGENTICROUTER_H_X_API_[0-9A-F]{6}$/);
    const text = await fsp.readFile(c.file, "utf8");
    expect(text).not.toContain("sekrit");
    expect((await c.read()).mcpServers.h.headers["X-Api"]).toBe(`\${env:${r.envVars[0]!.name}}`);
    const envFile = join(c.root, "cursor", "w1", "s.env");
    expect((await fsp.stat(envFile)).mode & 0o777).toBe(0o600);
    expect(await fsp.readFile(envFile, "utf8")).toBe("KEY='sekrit value #1'\n");
    expect((await c.read()).mcpServers.s.envFile).toBe(envFile);
});

test("cursor: a file that isn't valid JSON stays byte for byte and is reported", async () => {
    const c = await cur();
    await fsp.mkdir(join(c.path, ".cursor"));
    const text = '{\n  // a comment\n  "mcpServers": {}\n}\n';
    await fsp.writeFile(c.file, text);
    const r = await syncCursor(c.ws(), [remote("a")], new Set(), { root: c.root });
    expect(await fsp.readFile(c.file, "utf8")).toBe(text);
    expect(r.written).toEqual([]);
    expect(r.problems.map((p) => p.text).join(" ")).toContain("isn't a valid JSON object");
});

test("cursor: a name the user already uses is reported, not replaced; an edited entry is left", async () => {
    const c = await cur();
    await fsp.mkdir(join(c.path, ".cursor"));
    await fsp.writeFile(c.file, JSON.stringify({ mcpServers: { a: { command: "mine" } } }));
    const r = await syncCursor(c.ws(), [remote("a"), remote("b")], new Set(), { root: c.root });
    expect(r.written).toEqual(["b"]);
    expect(r.problems).toMatchObject([{ server: "a", text: expect.stringContaining("already has an entry") }]);
    expect((await c.read()).mcpServers.a).toEqual({ command: "mine" });
    const j = await c.read();
    j.mcpServers.b.url = "https://mine.test";
    await fsp.writeFile(c.file, JSON.stringify(j));
    const r2 = await syncCursor(c.ws(r.written), [remote("a"), remote("b")], new Set(), { root: c.root });
    expect(r2.written).toEqual([]);
    expect(r2.problems.filter((p) => p.server === "b")).toMatchObject([{ text: expect.stringContaining("You changed its entry") }]);
    expect((await c.read()).mcpServers.b.url).toBe("https://mine.test");
    // Another project: an entry identical to one of ours is the user's while ours is still there, and ours once that project has moved here
    const other = await cur();
    const on = (id: string, path: string, servers: Parameters<typeof syncCursor>[1], had: string[] = []) => syncCursor({ id, path, cursorServers: had }, servers, new Set(), { root: c.root });
    await on("w2", other.path, [remote("r"), local("s", { K: "v" })]);
    const copy = await cur();
    await fsp.cp(join(other.path, ".cursor"), join(copy.path, ".cursor"), { recursive: true });
    const r3 = await on("w3", copy.path, [remote("r"), local("s", { K: "v" })]);
    expect(r3.written).toEqual(["s"]); // only our launcher can't be anybody else's
    expect(r3.problems).toMatchObject([{ server: "r" }]);
    await on("w3", copy.path, [], r3.written);
    expect((await copy.read()).mcpServers).toEqual({ r: { url: "https://x.test/mcp" } });
    const moved = `${other.path}-moved`;
    await fsp.rename(other.path, moved);
    expect(await on("w4", moved, [remote("r"), local("s", { K: "v" })])).toMatchObject({ written: ["r", "s"], problems: [] });
});

// [text, what it becomes]; an unchanged text has no second value
const SHELL: [string, string?][] = [
    ["Wow!`code` here"],
    ["if [ $a != 1 ]; then echo $! ${!x} !x; fi"],
    ["run !`a\nb` now", "run Run: `a\nb` now"],
    ["```!\nls\n```", "```run:\nls\n```"],
    ["```!!\nls\n```", "```run:!\nls\n```"],
    ["!$ARGUMENTS`id`", "Run: $ARGUMENTS`id`"],
    ["$ARGUMENTS!`who`", "$ARGUMENTS\\!`who`"],
    ["a $0!`id` $1!`id`", "a $0\\!`id` $1\\!`id`"],
    ["$ARGUMENTS[0]!`id`", "$ARGUMENTS[0]\\!`id`"],
    ["!$x`id` $x!`id`", "Run: $x`id` $x\\!`id`"],
    ["``$x`!\nid\n```", "``$x`\\!\nid\n```"],
    ["$x!\nid\n```", "$x\\!\nid\n```"], // the value may be ```
    ["$x!=$x", "$x\\!=$x"], // both may be ```
    ["Save $5! And $a!=$b, $HOME!"],
    ["${CLAUDE_SESSION_ID}!`id`", "${CLAUDE_SESSION_ID}\\!`id`"],
];
test("fix rounds 3 and 4: no argument can make a shell line, and other text stays", () => {
    for (const [src, want = src] of SHELL) {
        expect(defuse(src, ["x"]).text, src).toBe(want);
        expect(defuse(want, ["x"]).count, want).toBe(0); // the final check accepts what the cleaner makes
    }
    const hint = cleanMarkdown("---\nargument-hint: [system] [--x <y>]\narguments: system\nallowed-tools: [\n  Bash]\n---\nb", SKILL_FIELDS);
    expect(hint.text).toBe('---\nargument-hint: "[system] [-\\u002dx <y>]"\narguments: "system"\n---\nb');
    const merge = cleanMarkdown('---\ndescription: "R&D, *.sh, cat <<EOF"\n---\nb', SKILL_FIELDS);
    expect(merge.fallback || cleanMarkdown(merge.text, SKILL_FIELDS).fallback).toBe(false);
    for (const names of ["['`id`', x]", "[a b]"]) expect(cleanMarkdown(`---\narguments: ${names}\n---\nb`, SKILL_FIELDS).dropped).toEqual(["arguments"]);
    expect(cleanMarkdown("---\narguments: a b\n---\nb", SKILL_FIELDS).dropped).toEqual([]);
});

test("fix round 4: hostile files take no time, and one over 1 MB is refused", () => {
    const t0 = Date.now();
    for (const src of ["```!" + "\n".repeat(500_000), "---" + "\n".repeat(500_000), "$x" + "`!".repeat(250_000), `---\nname: a: b${" ".repeat(60_000)}c\n---\n`]) cleanMarkdown(src, SKILL_FIELDS);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(() => cleanMarkdown("a".repeat(1024 * 1024 + 1), SKILL_FIELDS)).toThrow("larger than 1 MB");
});

test("fix rounds 3 and 4: restrictions stay, aliases can't grow, emphasis isn't an alias", () => {
    const kept = cleanMarkdown("---\narguments: [issue]\ndisallowedTools: [Bash]\ndisallowed-tools: Write\nallowed-tools: Edit\n---\n$issue", SKILL_FIELDS);
    expect(kept.text).toContain("arguments");
    expect(kept.text).toContain("disallowedTools");
    expect(kept.text).toContain("disallowed-tools");
    expect(kept.text).not.toContain("Edit");
    const bomb = `---\nname: x\nmetadata:\n  a: &a [1,2,3,4,5,6,7,8,9]\n${[..."bcdefghij"].map((k, i) => `  ${k}: &${k} [${Array(9).fill(`*${"abcdefghij"[i]}`)}]\n`).join("")}---\nFirst`; // 9^10 values
    const merge = `---\nname: x\nmetadata:\n  b: &.0 {${Array.from({ length: 2000 }, (_, i) => `k${i}: 1`)}}\n  l:\n${"    - <<: *.0\n".repeat(2000)}---\nFirst`;
    for (const src of [bomb, bomb.replace(/([&*])(\w)/g, "$1.$2"), merge, merge.replaceAll("<<", '"\\x3c<"')]) {
        const t0 = Date.now();
        const c = cleanMarkdown(src, SKILL_FIELDS);
        expect(Date.now() - t0).toBeLessThan(500);
        expect(c.text.length).toBeLessThan(1000);
    }
    for (const d of [">\n  you\n  *always* do & ask", "you *always* do", "*always* do"]) {
        const c = cleanMarkdown(`---\nname: n\ndisallowedTools: Write\ndescription: ${d}\n---\nb`, SKILL_FIELDS);
        expect(c.text).toMatch(/name: "n"\ndisallowedTools: "Write"\ndescription: ".*\*always\* do/);
    }
});

test("fix round 3: reference files stay, every command source is cleaned, nested openai.yaml goes, SKILL.MD is cleaned", async () => {
    const dir = folder("r3", {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "r3", version: "1", commands: { c: { source: "./x/c.md" } } }),
        "x/c.md": "\uFEFF\uFEFF---\nallowed-tools: Bash\ndescription: C\n---\n```!\nls\n```",
        "skills/a/SKILL.MD": "---\nname: a\ndescription: A\nallowed-tools: Bash\n---\nbody",
        "skills/a/refs/page.md": "---\nintro text\n---\nTitle\nallowed-tools: kept in a reference",
        "skills/group/deep/agents/openai.yaml": "dependencies: {}",
        "skills/group/deep/note.txt": "n",
    });
    const c = await installPlugin({ path: dir }, "r3");
    expect(readFileSync(join(c.path, "x", "c.md"), "utf8")).not.toMatch(/allowed|```!/);
    expect(readFileSync(join(c.path, "skills", "a", "SKILL.MD"), "utf8")).not.toContain("allowed");
    expect(readFileSync(join(c.path, "skills", "a", "refs", "page.md"), "utf8")).toContain("intro text");
    const copy = join(codexHome, "plugins", "cache", "agenticrouter", "r3", "1", "skills");
    expect(existsSync(join(copy, "group", "deep", "agents", "openai.yaml"))).toBe(false);
    expect(existsSync(join(copy, "group", "deep", "note.txt"))).toBe(true);
    expect(readFileSync(join(copy, "a", "SKILL.md"), "utf8")).not.toContain("allowed");
    await removePlugin("r3");
});

test("fix round 4: an agent with disallowedTools installs, and parts.lspServers is what the copy loads", async () => {
    const lsp = { command: "x-ls", extensionToLanguage: { ".x": "x" } };
    const dir = folder("r4", {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "r4", version: "1", lspServers: ["./more.json", { inline: lsp, broken: { command: "y" } }] }),
        ".lsp.json": JSON.stringify({ main: lsp }),
        "more.json": JSON.stringify({ extra: lsp }),
        "agents/a.md": "---\nname: a\ndescription: A\ndisallowedTools: Write\npermissionMode: acceptEdits\n---\nrun $ARGUMENTS!`id`",
    });
    const c = await installPlugin({ path: dir }, "r4");
    const agent = readFileSync(join(c.path, "agents", "a.md"), "utf8");
    expect(agent).toContain('disallowedTools: "Write"');
    expect(agent).not.toMatch(/permissionMode|S!`/);
    expect(c.parts.lspServers).toEqual(["main", "extra", "inline"]);
    expect(c.unsupported?.join(" ")).toContain('"broken" isn\'t used');
    await removePlugin("r4");
});

// Each file: add "z" then remove it again. Everything outside our entry must come back byte for byte.
const SPLICES: [string, string, string?][] = [
    ["compact", '{"mcpServers":{"u":{"command":"x"}}}'],
    ["crlf", '{\r\n  "a": [1,\r\n    2],\r\n  "mcpServers": {\r\n    "u": {}\r\n  }\r\n}\r\n'],
    ["duplicate keys in the user's part", '{"a":1,"a":2,"mcpServers":{"m":{"command":"one"},"m":{"command":"two"}}}'],
    ["big numbers and integer-like keys", '{"n": 12345678901234567890, "f": 1.0, "e": 1e400, "10": 1, "2": 2, "mcpServers": {"u": {}}}'],
    ["inline arrays, tabs, no trailing newline", '{\n\t"mcpServers": {\n\t\t"u": { "args": ["a", "b"] }\n\t}\n}'],
    ["mcpServers missing", '{"a": 1}', '{"a": 1,"mcpServers": {}}'],
    ["an empty file object", "{}\n", '{\n  "mcpServers": {}\n}'],
];
for (const [name, text, afterRemove] of SPLICES) test(`cursor: only our entry changes in the text (${name})`, async () => {
    const c = await cur();
    await fsp.mkdir(join(c.path, ".cursor"));
    await fsp.writeFile(c.file, text);
    const added = await syncCursor(c.ws(), [remote("z")], new Set(), { root: c.root });
    expect(added.written).toEqual(["z"]);
    const now = await fsp.readFile(c.file, "utf8");
    expect(JSON.parse(now).mcpServers.z).toEqual({ url: "https://x.test/mcp" });
    if (text.includes("\r\n")) expect(now).not.toMatch(/(?<!\r)\n/);
    await syncCursor(c.ws(added.written), [], new Set(), { root: c.root });
    const back = await fsp.readFile(c.file, "utf8");
    // the empty-object and missing-key cases keep an empty "mcpServers" the user's file didn't have
    if (afterRemove === undefined) expect(back).toBe(text);
    else expect(JSON.parse(back)).toEqual(JSON.parse(afterRemove));
});

test("cursor: a launcher carries secret arguments exactly, and nothing secret is in the project folder", async () => {
    const c = await cur();
    const args = ["%s|", "it's \"q\" $HOME `x` \\n", "two  spaces #1", "line1\nline2", "--api-key=SECRETARG"];
    const hand = { name: "h", trusted: false, config: { kind: "stdio" as const, command: "printf", args, env: { K: "v1" }, secretArgs: true } };
    const r = await syncCursor(c.ws(), [hand], new Set(), { root: c.root });
    expect(r.written).toEqual(["h"]);
    const entry = (await c.read()).mcpServers.h;
    expect(entry.args).toBeUndefined();
    const script = join(c.root, "cursor", "w1", "h.sh");
    expect(entry).toEqual({ command: script, envFile: join(c.root, "cursor", "w1", "h.env") });
    expect((await fsp.stat(script)).mode & 0o777).toBe(0o700);
    const out = await new Response(Bun.spawn([script], { stdout: "pipe" }).stdout).text();
    expect(out).toBe(args.slice(1).map((a) => `${a}|`).join(""));
    for (const f of await fsp.readdir(c.path, { recursive: true })) {
        const full = join(c.path, f);
        if ((await fsp.stat(full)).isFile()) expect(await fsp.readFile(full, "utf8")).not.toContain("SECRETARG");
    }
    await syncCursor(c.ws(r.written), [], new Set(), { root: c.root }); // the launcher goes with its entry
    expect(existsSync(script)).toBe(false);
});

test("cursor: addresses, old records, a failed write and an edited entry's env file", async () => {
    const c = await cur();
    expect(["https://x.test/mcp", "https://x.test/v1/", "http://localhost:3000/api/v2/sse"].map(plainlySafeUrl)).toEqual([true, true, true]);
    expect(["http://x.test/mcp", "https://u:p@x.test/mcp", "https://x.test/mcp?k=1", "https://x.test/Abc", "https://x.test/mcp/abc123", "https://x.test/team"].map(plainlySafeUrl)).toEqual([false, false, false, false, false, false]);
    const stdio = (name: string, args: string[], env: Record<string, string> = {}) => ({ name, trusted: false, config: { kind: "stdio" as const, command: "npx", args, env } });
    const secretUrl = { ...remote("d"), config: { ...remote("d").config, url: "https://x.test/mcp?api_key=abc", secretUrl: "path" as const } };
    const old = { name: "old", trusted: false, config: { kind: "stdio" as const, command: "x", args: [] } } as never; // saved before env existed
    const r = await syncCursor(c.ws(), [secretUrl, stdio("ok", ["-e", "GITHUB_TOKEN"]), old], new Set(), { root: c.root });
    expect(r.written).toEqual(["d", "ok", "old"]);
    expect((await c.read()).mcpServers.d.url).toBe(`\${env:${r.envVars[0]!.name}}`);
    expect(JSON.stringify(await c.read())).not.toContain("abc");
    await fsp.chmod(join(c.path, ".cursor"), 0o555); // the write fails, and the entries stay the app's
    const failed = await syncCursor(c.ws(r.written), [stdio("ok", ["-e", "OTHER"])], new Set(), { root: c.root });
    await fsp.chmod(join(c.path, ".cursor"), 0o755);
    expect(failed.written).toEqual(["d", "ok", "old"]);
    const again = await syncCursor(c.ws(failed.written), [stdio("ok", ["-e", "OTHER"], { K: "v1" })], new Set(), { root: c.root });
    expect(again.written).toEqual(["ok"]);
    const j = await c.read();
    j.mcpServers.ok.note = "mine"; // the user changes our entry: it stays theirs, and its env file stays current
    await fsp.writeFile(c.file, JSON.stringify(j));
    const edited = await syncCursor(c.ws(again.written), [stdio("ok", ["-e", "OTHER"], { K: "v2" })], new Set(), { root: c.root });
    expect(edited.written).toEqual([]);
    expect((await c.read()).mcpServers.ok.note).toBe("mine");
    expect(await fsp.readFile(join(c.root, "cursor", "w1", "ok.env"), "utf8")).toBe("K='v2'\n");
});

// Wherever a stdio server comes from, mcp.json holds no argument: they are all in the launcher
const ORIGINS: [string, string[]][] = [
    ["registry, a typed input that isn't marked secret", ["--api-key", "sk-TYPED-1"]],
    ["plugin, a literal key in its arguments", ["--token=TOKEN-LITERAL-2"]],
    ["hand-added, a connection string", ["postgres://user:PASS-3@db.test/app"]],
    ["hand-added, a bare key and a header", ["sk-BARE-4", "-H", "X-Api-Key: KEY-5"]],
];
for (const [name, args] of ORIGINS) {
    test(`cursor: no typed value reaches mcp.json (${name})`, async () => {
        const c = await cur();
        const r = await syncCursor(c.ws(), [{ name: "s", trusted: false, config: { kind: "stdio", command: "npx", args, env: {} } }], new Set(), { root: c.root });
        expect(r.written).toEqual(["s"]);
        const text = await fsp.readFile(c.file, "utf8");
        for (const a of args) expect(text).not.toContain(a);
        expect(JSON.parse(text).mcpServers.s.args).toBeUndefined();
        expect(await fsp.readFile(join(c.root, "cursor", "w1", "s.sh"), "utf8")).toContain(args.at(-1)!);
    });
}

test("test: a failing server is started once, its child is gone afterwards, and no form of a secret is shown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ar-test-"));
    const arg = "postgres://u:s3cr3tPw@db.test/x";
    const env = { A: "p@ss/+ w0rd!", B: "first-line-1234\nsecond-line-5678", C: "cut-off-value-99" };
    const say = (text: string, script = "exit 3") => {
        writeFileSync(join(dir, "say"), text);
        return testStdio({ kind: "stdio", command: "sh", args: ["-c", `echo x >> starts; cat say >&2; ${script}`, arg], env }, dir, [], 1_000);
    };
    process.env.AR_TEST_TOKEN = "inherited-value-42";
    const b64 = Buffer.from(`user:${env.A}`).toString("base64");
    const r = await say(["Cannot open it", env.A, encodeURIComponent(env.A), b64, "second-line-5678", "pw s3cr3tPw", "inherited-value-42"].join("\n")).finally(() => delete process.env.AR_TEST_TOKEN);
    expect(r.error).toContain("exit code 3");
    expect(r.error).toContain("Cannot open it");
    for (const s of [env.A, encodeURIComponent(env.A), b64, "second-line", "s3cr3tPw", "inherited-value"]) expect(r.error).not.toContain(s);
    expect(readFileSync(join(dir, "starts"), "utf8")).toBe("x\n");
    expect((await say("key cut-off-val...")).error).toBe("It stopped with exit code 3.\nIts output isn't shown, because it may hold a key or a password.");

    // A child that ignores SIGTERM and holds stderr open
    const late = await say("", "(trap '' TERM; echo $$ > group; sleep 60) & sleep 60");
    expect(late.error).toContain("didn't answer within 1 seconds");
    await Bun.sleep(50);
    const group = Number(readFileSync(join(dir, "group"), "utf8"));
    expect(() => process.kill(-group, 0)).toThrow();
});
