import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

function fixture(t, dependencies = {}) {
	const root = mkdtempSync(join(tmpdir(), "workspace-hygiene-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "scripts"));
	mkdirSync(join(root, "packages", "example"), { recursive: true });
	writeFileSync(join(root, "packages", "example", "package.json"), "{}");
	writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: dependencies }));
	const script = join(root, "scripts", "check-no-nested-node-modules.mjs");
	copyFileSync(join(import.meta.dirname, "check-no-nested-node-modules.mjs"), script);
	return {
		root,
		add(path) {
			mkdirSync(join(root, path), { recursive: true });
		},
		write(path, content) {
			const target = join(root, path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content);
		},
		run() {
			const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
			assert.ifError(result.error);
			return { status: result.status, output: result.stdout + result.stderr };
		},
	};
}

const prefix = "packages/example/node_modules";

test("allows package-local dependencies recorded in the root lockfile", (t) => {
	const repo = fixture(t, { [`${prefix}/@pidesk/view-sdk`]: {}, [`${prefix}/undici-types`]: {} });
	repo.add(`${prefix}/@pidesk/view-sdk`);
	repo.add(`${prefix}/undici-types`);
	repo.add(`${prefix}/.vite/vitest`);
	assert.equal(repo.run().status, 0);
});

test("ignores test caches, binary links and npm metadata even without local dependencies", (t) => {
	const repo = fixture(t);
	repo.add(`${prefix}/.vite/vitest`);
	repo.add(`${prefix}/.vite-temp`);
	repo.add(`${prefix}/.bin`);
	repo.write(`${prefix}/.package-lock.json`, "{}");
	assert.equal(repo.run().status, 0);
});

test("rejects unexpected scoped and unscoped local packages", (t) => {
	const repo = fixture(t);
	repo.add(`${prefix}/@earendil-works/pi-ai`);
	repo.add(`${prefix}/unexpected`);
	const result = repo.run();
	assert.equal(result.status, 1);
	assert.match(result.output, /@earendil-works\/pi-ai/);
	assert.match(result.output, /unexpected/);
});

test("rejects unexpected transitive packages inside an allowed dependency", (t) => {
	const repo = fixture(t, { [`${prefix}/@pidesk/view-sdk`]: {} });
	repo.add(`${prefix}/@pidesk/view-sdk/node_modules/stale`);
	const result = repo.run();
	assert.equal(result.status, 1);
	assert.match(result.output, /@pidesk\/view-sdk\/node_modules\/stale/);
});

test("allows transitive placements explicitly recorded in the root lockfile", (t) => {
	const nested = `${prefix}/@pidesk/view-sdk/node_modules`;
	const repo = fixture(t, { [`${prefix}/@pidesk/view-sdk`]: {}, [`${nested}/@types/node`]: {} });
	repo.add(`${nested}/@types/node`);
	repo.add(`${nested}/.vite`);
	assert.equal(repo.run().status, 0);
});

test("does not inspect a linked workspace's dependencies under its symlink path", (t) => {
	const repo = fixture(t, { [`${prefix}/linked`]: { link: true, resolved: "packages/shared" } });
	repo.add(prefix);
	repo.add("packages/shared/node_modules/external");
	symlinkSync(join(repo.root, "packages/shared"), join(repo.root, `${prefix}/linked`), "junction");
	assert.equal(repo.run().status, 0);
});

test("still rejects a package-local lockfile", (t) => {
	const repo = fixture(t);
	repo.write("packages/example/package-lock.json", "{}");
	const result = repo.run();
	assert.equal(result.status, 1);
	assert.match(result.output, /example\/package-lock.json/);
});
