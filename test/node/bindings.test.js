import assert from "node:assert/strict";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-cmake";
import Parser from "tree-sitter";

test("The Node.js binding parses a bracket argument and exposes node types and highlights", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  assert.equal(parser.getLanguage(), language);
  const source = "message([=[ok]=])\n";
  const root = parser.parse(source).rootNode;
  assert.equal(root.type, "source_file");
  assert.equal(root.text, source);
  assert.equal(root.hasError, false);
  assert.equal(root.descendantsOfType("bracket_argument").length, 1);
  assert.ok(
    language.nodeTypeInfo.some(
      (node) => node.type === "bracket_argument" && node.named,
    ),
  );
  const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);
  assert.deepEqual(
    query
      .captures(root)
      .filter(({ name }) => name === "string")
      .map(({ node }) => node.text),
    ["ok"],
  );
});
