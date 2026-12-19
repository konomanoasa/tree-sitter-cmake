import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  configuration,
  referencePlatform,
  root,
  run,
  unpackNpmArchive,
} from "./support/build.js";

test("npm metadata and bindings match the CMake grammar", {
  skip: !referencePlatform,
}, () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(
    readFileSync(join(root, "package-lock.json"), "utf8"),
  );
  assert.equal(pkg.name, "@konomanoasa/tree-sitter-cmake");
  assert.equal(lock.packages[""].name, pkg.name);
  assert.equal(lock.packages[""].version, pkg.version);
  for (const key of ["version", "description", "license"])
    assert.equal(pkg[key], configuration.metadata[key], key);
  assert.equal(
    pkg.repository,
    `git+${configuration.metadata.links.repository}.git`,
  );
  assert.deepEqual(
    Object.keys(configuration.bindings)
      .filter((k) => configuration.bindings[k])
      .sort(),
    ["node", "python", "rust"],
  );
});

test("Grammar names, scopes, paths and file types match the supported languages", () => {
  assert.deepEqual(
    configuration.grammars.map(
      ({ name, scope, path, "file-types": fileTypes }) => [
        name,
        scope,
        path,
        fileTypes,
      ],
    ),
    [["cmake", "source.cmake", ".", ["CMakeLists.txt"]]],
  );
});

test("checked-in parser, scanner tokens and ABI headers reproduce from the grammar", {
  skip: !referencePlatform,
}, () => {
  run(process.execPath, ["scripts/check-generated.js"]);
});

function assertArchiveGrammars(source, directory) {
  const generated = join(directory, "generated");
  const cliPackage = dirname(
    fileURLToPath(import.meta.resolve("tree-sitter-cli/package.json")),
  );
  const modules = join(directory, "node_modules");
  mkdirSync(modules);
  symlinkSync(cliPackage, join(modules, "tree-sitter-cli"), "junction");
  run(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      "import { generateParser } from './scripts/tree-sitter.js'; generateParser(process.argv[1]);",
      generated,
    ],
    source,
  );
  for (const { path } of configuration.grammars) {
    for (const file of [
      "grammar.json",
      "node-types.json",
      "parser.c",
      "tokens.h",
    ]) {
      const relative = join(path, "src", file);
      assert.ok(
        readFileSync(join(generated, relative)).equals(
          readFileSync(join(source, relative)),
        ),
        `npm archive differs after generation: ${relative}`,
      );
    }
  }
}

test("the npm archive regenerates its parser without the working tree", {
  skip: !referencePlatform,
}, () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "cmake-npm-"));
  assertArchiveGrammars(unpackNpmArchive(temp.path), temp.path);
});
