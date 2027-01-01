import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Use only trusted, non-secret deployment settings. Slack tokens stay in Executor.
process.umask(0o077);
const settings = JSON.parse(await Bun.stdin.text());
const { signatureOwner, watchesUrl, issueBase, issuePrefixes } = settings;
function https(value) {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
}
if (typeof signatureOwner !== "string" || !/^[^\r\n<>]{1,80}$/.test(signatureOwner) ||
    !https(watchesUrl) || !new URL(watchesUrl).pathname.endsWith("/watches") ||
    (issueBase !== undefined && (!https(issueBase) || !issueBase.endsWith("/"))) ||
    (issuePrefixes !== undefined && (!Array.isArray(issuePrefixes) ||
      !issuePrefixes.every((s) => typeof s === "string" && /^[A-Z]{1,16}$/.test(s)))))
  throw new Error("Invalid private Slack build settings");
const assets = process.argv[2];
if (!assets) throw new Error("Provide the existing private app directory to preserve migrations and tool instructions.");
const migrations = await readdir(join(assets, "migrations"));
if (!migrations.length || !migrations.every((name) => /^[a-zA-Z0-9_-]+\.sql$/.test(name)))
  throw new Error("Expected the existing SQL migrations");
const guidePath = process.argv[3] ?? join(assets, "skills", "tools", "SKILL.md");
const guide = await readFile(guidePath, "utf8").catch(() => "");
const frontmatter = guide.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n/);
const instructions = guide.slice(frontmatter?.[0].length ?? 0).trim();
if (!frontmatter || !/^name:\s*tools\s*$/m.test(frontmatter[1]) ||
    !instructions.includes("messages.post") || !instructions.includes("watches.create"))
  throw new Error('Supply the Slack tools SKILL.md from Executor skills({ app: "slack", name: "tools" }) as the second argument.');

// Read literal tool metadata without importing or running the previous app.
const source = await readFile(join(assets, "index.ts"), "utf8");
const descriptions = Object.create(null);
const declaration = /const (\w+) = (?:query|mutation)\(\s*\{\s*description:\s*("(?:\\.|[^"\\])*")/g;
for (const [, name, literal] of source.matchAll(declaration)) {
  descriptions[name] = JSON.parse(literal);
}
for (const name of ["postMessage", "createWatch", "listIntakeWatches", "subscribeIntakeWatch",
                    "pendingIntakeWatch", "ackIntakeWatch", "deleteIntakeWatch"]) {
  if (!descriptions[name]) throw new Error("Missing private tool description for " + name);
}
const root = join(homedir(), ".local", "share", "slack-mcp-builds");
await mkdir(root, { recursive: true, mode: 0o700 });
const dir = await mkdtemp(join(root, "personal-"));
await mkdir(join(dir, "migrations"));
for (const name of migrations)
  await writeFile(join(dir, "migrations", name), await readFile(join(assets, "migrations", name)));
await mkdir(join(dir, "skills", "tools"), { recursive: true });
await writeFile(join(dir, "skills", "tools", "SKILL.md"), guide);
const files = ["blood.generated.js", "blood.generated.d.ts", "index.ts", "reads.ts", "transport.ts", "core.ts", "package.json"];
for (const name of files) await cp(join("executor-app", name), join(dir, name));
const type = (await readFile("executor-app/profile.ts", "utf8")).split("export const profile:")[0];
const profile = JSON.stringify({ signatureOwner, watchesUrl, issueBase, issuePrefixes, descriptions, instructions });
await writeFile(join(dir, "profile.ts"), type.replace(/^import .*\n/, "") +
  "export const profile: Profile | null = " + profile + ";\nexport const approval = {};\n");
console.log(dir);
