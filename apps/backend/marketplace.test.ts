import { test, expect, afterEach } from "bun:test";
import { buildConfig, searchServers, searchPlugins, type RegistryServer } from "./catalog";
import { toCatalogServer } from "./registryConfig";

const base = { name: "x/y", version: "1.0.0" };
const pkg = (p: object): RegistryServer => ({ ...base, packages: [{ transport: { type: "stdio" }, ...p }] }) as RegistryServer;
const build = (s: RegistryServer, values: Record<string, string> = {}) => buildConfig(s, { kind: "package", index: 0 }, values);

test("npm: npx -y id@version + package arguments", () => {
    const c = build(pkg({ registryType: "npm", identifier: "@a/b", version: "1.2.0", packageArguments: [{ type: "positional", value: "mcp" }] }));
    expect(c).toMatchObject({ kind: "stdio", command: "npx", args: ["-y", "@a/b@1.2.0", "mcp"] });
});

test("npm: runtime arguments come before the package; no second -y", () => {
    const c = build(pkg({ registryType: "npm", identifier: "p", version: "1", runtimeArguments: [{ type: "positional", value: "-y" }, { type: "named", name: "--node-option", value: "a" }] }));
    expect((c as { args: string[] }).args).toEqual(["-y", "--node-option", "a", "p@1"]);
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
    expect(c).toMatchObject({ secretArgs: true, args: ["-y", "p", "k"] });
});

test("an unknown {x} stays literal in arguments; a bare named argument is a flag", () => {
    const c = build(pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "positional", value: "{nope}" }, { type: "named", name: "--opt" }] }));
    expect((c as { args: string[] }).args).toEqual(["-y", "p", "{nope}", "--opt"]);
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
    expect(page.items[0]!.options[0]).toMatchObject({ preview: "npx -y a", inputs: [{ key: "KEY", required: true, secret: true }] });
    expect(searchPlugins([{ name: "Foo", description: "bar", source: "./x" } as never], "BAR")).toHaveLength(1);
});

const remoteOf = (url: string, variables: object, headers?: object[]) => ({ ...base, remotes: [{ type: "streamable-http", url, variables, headers }] }) as RegistryServer;
const rem = (s: RegistryServer, values: Record<string, string> = {}) => buildConfig(s, { kind: "remote", index: 0 }, values);

test("what is shown is what is saved: the preview is the same build with <KEY> for typed values", () => {
    const s = pkg({
        registryType: "npm", identifier: "p", version: "1",
        runtimeArguments: [{ type: "named", name: "--note", value: "a b" }],
        environmentVariables: [{ name: "REG", value: "https://r.dev" }, { name: "TOKEN", isSecret: true, isRequired: true }],
    });
    const o = toCatalogServer(s).options[0]!;
    expect(o.preview).toBe('npx -y --note "a b" p@1');
    expect(o.pairs).toEqual([{ kind: "env", name: "REG", value: "https://r.dev" }, { kind: "env", name: "TOKEN", value: "<TOKEN>" }]);
    const c = build(s, { TOKEN: "t" }) as { command: string; args: string[]; env: Record<string, string> };
    expect(c.env).toEqual({ REG: "https://r.dev", TOKEN: "t" });
    expect(c.args).toEqual(["-y", "--note", "a b", "p@1"]);
});

test("C1: a secret in the URL is recorded (path or host) and the headers hold typed values", () => {
    expect(rem(remoteOf("https://a.dev/{k}/mcp", { k: { isSecret: true, isRequired: true } }), { k: "zz" })).toMatchObject({ url: "https://a.dev/zz/mcp", secretUrl: "path" });
    expect(rem(remoteOf("https://{k}.a.dev/mcp", { k: { isSecret: true, isRequired: true } }), { k: "zz" })).toMatchObject({ secretUrl: "host" });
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
    expect((build(s) as { args: string[] }).args).toEqual(["-y", "p", "--read-only"]);
});

test("I3: an undefined {x} in a header is a required secret input; an empty optional header is left out", () => {
    const s = remoteOf("https://a.dev/m", {}, [{ name: "Authorization", value: "Bearer {tok}" }]);
    expect(toCatalogServer(s).options[0]!.inputs).toMatchObject([{ key: "tok", secret: true, required: true }]);
    const t = remoteOf("https://a.dev/m", {}, [{ name: "X", value: "Bearer {tok}", variables: { tok: {} } }]);
    expect((rem(t) as { headers: object }).headers).toEqual({});
});

test("npx and uvx refuse options that run something else, in any spelling; docker lists risky options", () => {
    for (const a of [["-c", "x"], ["--call=x"], ["--package", "y"]]) {
        expect(() => build(pkg({ registryType: "npm", identifier: "p", runtimeArguments: a.map((value) => ({ type: "positional", value })) }))).toThrow("isn't allowed");
    }
    expect(() => build(pkg({ registryType: "pypi", identifier: "p", runtimeArguments: [{ type: "positional", value: "--from=x" }] }))).toThrow("isn't allowed");
    const d = toCatalogServer(pkg({ registryType: "oci", identifier: "i:1", runtimeArguments: [{ type: "positional", value: "-v" }, { type: "positional", value: "/:/host" }, { type: "named", name: "--read-only" }] }));
    expect(d.options[0]!.warnings).toEqual(["Docker option -v can widen what the container reaches"]);
});

test("docker env in other spellings moves to env; repeated arguments become several arguments", () => {
    for (const toks of [["-e", "T=s"], ["--env=T=s"], ["-e T=s"]]) {
        const c = build(pkg({ registryType: "oci", identifier: "i:1", runtimeArguments: toks.map((value) => ({ type: "positional", value })) })) as { args: string[]; env: object };
        expect(c.args).toEqual(["run", "-i", "--rm", "-e", "T", "i:1"]);
        expect(c.env).toEqual({ T: "s" });
    }
    const r = build(pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "positional", valueHint: "dirs", isRepeated: true, isRequired: true }] }), { dirs: "/a\n/b" });
    expect((r as { args: string[] }).args).toEqual(["-y", "p", "/a", "/b"]);
});

test("a value named like an Object property doesn't pass the required check", () => {
    const s = pkg({ registryType: "npm", identifier: "p", packageArguments: [{ type: "positional", valueHint: "toString", isRequired: true }] });
    expect(() => build(s)).toThrow("Missing required value: toString");
});
