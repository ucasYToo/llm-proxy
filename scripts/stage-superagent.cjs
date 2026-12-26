// Keep the pinned package's code and assets, but let npm resolve the host's
// dependency tree. Bundling hoisted node_modules can mix Express 4 and 5.
const fs = require("node:fs");
const path = require("node:path");
const host = require("../package.json");
const source = path.resolve(path.dirname(require.resolve("claude-super-agent")), "..");
const agent = require(path.join(source, "package.json"));

if (host.devDependencies[agent.name] !== `file:vendor/${agent.name}-${agent.version}.tgz`) {
  throw new Error("SuperAgent version mismatch. Reinstall dependencies before building.");
}
for (const [name, version] of Object.entries(agent.dependencies)) {
  if (!name.startsWith("@types/") && host.dependencies[name] !== version) {
    throw new Error(`Sync SuperAgent dependency ${name}@${version} in package.json`);
  }
}
const target = path.resolve(__dirname, "../dist/vendor/claude-super-agent");
for (const entry of ["package.json", "LICENSE", "dist", "bin", "web", "templates"]) {
  fs.cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
}
