import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-cmake";
import Parser from "tree-sitter";
import { createTreeSitter, root } from "../scripts/tree-sitter.js";
import { createParser } from "./support/parser.js";

const cases = [
  {
    source: "p(a$b $ENV{v} $CACHE{c})",
    expected: [
      ["function.call", "p"],
      ["punctuation.bracket", "("],
      ["string", "a$b"],
      ["punctuation.special", "$"],
      ["punctuation.special", "ENV"],
      ["punctuation.special", "{"],
      ["variable", "v"],
      ["punctuation.special", "}"],
      ["punctuation.special", "$"],
      ["punctuation.special", "CACHE"],
      ["punctuation.special", "{"],
      ["variable", "c"],
      ["punctuation.special", "}"],
      ["punctuation.bracket", ")"],
    ],
  },
  {
    source: `show("\${v}" [=[\${v}]=]) # hi`,
    expected: [
      ["function.call", "show"],
      ["punctuation.bracket", "("],
      ["punctuation.delimiter", '"'],
      ["punctuation.special", "$"],
      ["punctuation.special", "{"],
      ["variable", "v"],
      ["punctuation.special", "}"],
      ["punctuation.delimiter", '"'],
      ["punctuation.delimiter", "["],
      ["punctuation.delimiter", "="],
      ["punctuation.delimiter", "["],
      ["string", `\${v}`],
      ["punctuation.delimiter", "]"],
      ["punctuation.delimiter", "="],
      ["punctuation.delimiter", "]"],
      ["punctuation.bracket", ")"],
      ["comment", "#"],
      ["comment", " hi"],
    ],
  },
  {
    source: 'p(\x24{a"b"c} a"\x24{n"x})',
    expected: [
      ["function.call", "p"],
      ["punctuation.bracket", "("],
      ["punctuation.special", "$"],
      ["punctuation.special", "{"],
      ["variable", "a"],
      ["punctuation.delimiter", '"'],
      ["string", "b"],
      ["punctuation.delimiter", '"'],
      ["string", "c}"],
      ["string", "a"],
      ["punctuation.delimiter", '"'],
      ["punctuation.special", "$"],
      ["punctuation.special", "{"],
      ["variable", "n"],
      ["punctuation.delimiter", '"'],
      ["string", "x}"],
      ["punctuation.bracket", ")"],
    ],
  },
  {
    source: ")\np((x))",
    expected: [
      ["function.call", "p"],
      ["punctuation.bracket", "("],
      ["punctuation.bracket", "("],
      ["string", "x"],
      ["punctuation.bracket", ")"],
      ["punctuation.bracket", ")"],
    ],
  },
  {
    source: `IF(x)\nlog(#[[note]] "\${a$b}\\n`,
    expected: [
      ["keyword.conditional", "IF"],
      ["punctuation.bracket", "("],
      ["string", "x"],
      ["punctuation.bracket", ")"],
      ["function.call", "log"],
      ["punctuation.bracket", "("],
      ["comment", "#"],
      ["comment", "["],
      ["comment", "["],
      ["comment", "note"],
      ["comment", "]"],
      ["comment", "]"],
      ["punctuation.delimiter", '"'],
      ["punctuation.special", "$"],
      ["punctuation.special", "{"],
      ["variable", "a$b"],
      ["punctuation.special", "}"],
      ["string.escape", "\\n"],
    ],
  },
  {
    source: "if x\np(\x24{a\\é})\nendif\n",
    expected: [
      ["keyword.conditional", "if"],
      ["function.call", "x"],
      ["function.call", "p"],
      ["punctuation.bracket", "("],
      ["punctuation.special", "$"],
      ["punctuation.special", "{"],
      ["variable", "a"],
      ["string.escape", "\\"],
      ["punctuation.special", "}"],
      ["punctuation.bracket", ")"],
      ["keyword.conditional", "endif"],
    ],
  },
  {
    source:
      'p("a\\\nb\\\n$EN\\\nV{na\\\r\nme}$\\\nBA\\\nD\\\r\n{bad}$\\\n{n}")',
    expected: [
      ["function.call", "p"],
      ["punctuation.bracket", "("],
      ["punctuation.delimiter", '"'],
      ["string", "a\\\nb"],
      ["punctuation.special", "\\\n"],
      ["punctuation.special", "$"],
      ["punctuation.special", "EN\\\nV"],
      ["punctuation.special", "{"],
      ["variable", "na\\\r\nme"],
      ["punctuation.special", "}"],
      ["punctuation.special", "$"],
      ["punctuation.special", "\\\n"],
      ["punctuation.special", "BA\\\nD"],
      ["punctuation.special", "\\\r\n"],
      ["punctuation.special", "{"],
      ["variable", "bad"],
      ["punctuation.special", "}"],
      ["punctuation.special", "$"],
      ["punctuation.special", "\\\n"],
      ["punctuation.special", "{"],
      ["variable", "n"],
      ["punctuation.special", "}"],
      ["punctuation.delimiter", '"'],
      ["punctuation.bracket", ")"],
    ],
  },
];

test("final captures follow token boundaries in complete and incomplete calls", () => {
  const parser = createParser();
  const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);
  for (const { source, expected } of cases) {
    const captures = new Map();
    for (const { name, node } of query.captures(
      parser.parse(source).rootNode,
    )) {
      if (node.childCount) {
        assert.ok(
          [
            "argument_text",
            "variable_name",
            "reference_kind",
            "ENV",
            "CACHE",
          ].includes(node.type),
        );
        assert.ok(
          node.children.every((child) => child.type === "line_continuation"),
        );
      }
      if (node.type === "line_continuation") {
        assert.ok(
          [
            "quoted_argument",
            "variable_reference",
            "unsupported_reference",
          ].includes(node.parent?.type ?? ""),
        );
      }
      assert.ok(node.endIndex > node.startIndex);
      captures.set(node.startIndex, [name, node.text]);
    }
    assert.deepEqual([...captures.values()], expected);
  }
});

test("The CLI accepts the reference highlight query for source.cmake", () => {
  const runner = createTreeSitter();
  try {
    const sample = join(runner.directory, "CMakeLists.txt");
    const captures = join(runner.directory, "captures.txt");
    const config = JSON.parse(
      readFileSync(join(root, ".tsqueryrc.json"), "utf8"),
    );
    writeFileSync(sample, cases[0].source);
    writeFileSync(
      captures,
      `${Object.keys(config.valid_captures.highlights).join("\n")}\n`,
    );
    const result = runner.run([
      "highlight",
      "--check",
      "--captures-path",
      captures,
      "--scope",
      "source.cmake",
      "--config-path",
      runner.configPath,
      sample,
    ]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /Non-standard highlight captures/);
  } finally {
    runner.close();
  }
});
