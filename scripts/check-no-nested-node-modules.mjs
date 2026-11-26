// Workspace hygiene: dependencies should resolve from root node_modules via npm
// workspaces. A package-local node_modules directory is allowed only when the
// root lockfile intentionally places dependencies there (for example, a bundled
// dependency whose version differs from other workspaces). Unexpected nested
// packages and package-local lockfiles still indicate an isolated install.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dirname, "..");
const packagesDir = join(repoRoot, "packages");
const lockfile = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
const expectedDependencies = new Set(Object.keys(lockfile.packages ?? {}));
const violations = [];

function installedDependencies(nodeModules) {
	return readdirSync(nodeModules, { withFileTypes: true })
		.filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
		.flatMap((entry) => {
			if (!entry.name.startsWith("@")) return [entry.name];
			return readdirSync(join(nodeModules, entry.name), { withFileTypes: true })
				.filter((pkg) => !pkg.name.startsWith(".") && (pkg.isDirectory() || pkg.isSymbolicLink()))
				.map((pkg) => `${entry.name}/${pkg.name}`);
		});
}

function checkNodeModules(nodeModules, prefix) {
	for (const dependency of installedDependencies(nodeModules)) {
		const lockPath = `${prefix}/${dependency}`;
		if (!expectedDependencies.has(lockPath)) {
			violations.push(lockPath);
			continue;
		}
		const packageDir = join(nodeModules, dependency);
		const nested = join(packageDir, "node_modules");
		// Linked workspace packages keep their dependencies at their real path.
		if (!lstatSync(packageDir).isSymbolicLink() && existsSync(nested)) {
			checkNodeModules(nested, `${lockPath}/node_modules`);
		}
	}
}

for (const name of readdirSync(packagesDir)) {
	const pkgDir = join(packagesDir, name);
	if (!existsSync(join(pkgDir, "package.json"))) continue;
	const nodeModules = join(pkgDir, "node_modules");
	if (existsSync(nodeModules)) checkNodeModules(nodeModules, `packages/${name}/node_modules`);
	if (existsSync(join(pkgDir, "package-lock.json"))) violations.push(`packages/${name}/package-lock.json`);
}

if (violations.length > 0) {
	console.error(`❌ Unexpected nested dependency artifacts found:\n${violations.map((v) => `  - ${v}`).join("\n")}`);
	console.error("   Run `npm install` from the workspace root and remove dependencies not recorded in its lockfile.");
	process.exit(1);
}
console.log("✅ No unexpected nested dependencies or package-local lockfiles in packages/.");
