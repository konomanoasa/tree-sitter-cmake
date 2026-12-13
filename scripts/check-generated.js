import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateParser, root } from "./tree-sitter.js";

using temp = mkdtempDisposableSync(join(tmpdir(), "cmake-generated-"));
if (generateParser(temp.path) !== 0)
  throw new Error("Parser generation failed.");
for (const file of [
  "grammar.json",
  "node-types.json",
  "parser.c",
  "tokens.h",
  "tree_sitter/alloc.h",
  "tree_sitter/array.h",
  "tree_sitter/parser.h",
]) {
  const current = readFileSync(join(root, "src", file));
  if (!current.equals(readFileSync(join(temp.path, "src", file)))) {
    throw new Error(`Regenerate src/${file}`);
  }
}
