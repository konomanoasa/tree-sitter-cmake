import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-cmake";
import Parser from "tree-sitter";
import { createTreeSitter, root } from "../scripts/tree-sitter.js";
import { createParser } from "./support/parser.js";

const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);

function finalCaptures(rootNode) {
  const captures = new Map();
  for (const { name, node } of query.captures(rootNode))
    captures.set(node.startIndex, [name, node.text]);
  return [...captures.values()];
}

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
  for (const { source, expected } of cases) {
    const { rootNode } = parser.parse(source);
    for (const { node } of query.captures(rootNode)) {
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
    }
    assert.deepEqual(finalCaptures(rootNode), expected);
  }
});

test("a block command is a keyword only where it opens, divides or closes its block", () => {
  const source =
    "foreach(x)\nendforeach()\nWHILE(x)\nendwhile()\n" +
    "function(f)\nendfunction()\nmacro(m)\nendmacro()\n" +
    "block()\nendblock()\n" +
    "if(x)\nelseif(y)\nelse()\nelse()\nendif()\nendif()";
  const { rootNode } = createParser().parse(source);
  assert.deepEqual(
    finalCaptures(rootNode).filter(([name]) =>
      /^(function|keyword)/.test(name),
    ),
    [
      ["keyword.repeat", "foreach"],
      ["keyword.repeat", "endforeach"],
      ["keyword.repeat", "WHILE"],
      ["keyword.repeat", "endwhile"],
      ["keyword.function", "function"],
      ["keyword.function", "endfunction"],
      ["keyword.function", "macro"],
      ["keyword.function", "endmacro"],
      ["keyword", "block"],
      ["keyword", "endblock"],
      ["keyword.conditional", "if"],
      ["keyword.conditional", "elseif"],
      ["keyword.conditional", "else"],
      ["function.call", "else"],
      ["keyword.conditional", "endif"],
      ["function.call", "endif"],
    ],
  );
});

test("removing a delimiter and putting it back keeps the captures of a fresh parse", () => {
  const parser = createParser();
  const source = 'if(NOT "\x24{x}")\np([[y]]) # z\nendif()';
  for (const delimiter of ["(", '"', "{", "}", ")"]) {
    const start = source.indexOf(delimiter);
    const end = start + delimiter.length;
    let tree = parser.parse(source);
    for (const { next, oldEnd, newEnd } of [
      { next: source.replace(delimiter, ""), oldEnd: end, newEnd: start },
      { next: source, oldEnd: start, newEnd: end },
    ]) {
      tree.edit({
        startIndex: start,
        oldEndIndex: oldEnd,
        newEndIndex: newEnd,
        startPosition: { row: 0, column: start },
        oldEndPosition: { row: 0, column: oldEnd },
        newEndPosition: { row: 0, column: newEnd },
      });
      tree = parser.parse(next, tree);
      assert.deepEqual(
        finalCaptures(tree.rootNode),
        finalCaptures(parser.parse(next).rootNode),
        next,
      );
    }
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
