import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTreeSitter } from "../scripts/tree-sitter.js";
import { createParser } from "./support/parser.js";

const parseOperationsPerReport = 100;

function point(source, index) {
  const lines = source.slice(0, index).split("\n");
  return { row: lines.length - 1, column: lines.at(-1).length };
}

function snapshot(node) {
  return [
    node.type,
    node.isNamed,
    node.isMissing,
    node.startIndex,
    node.endIndex,
    node.startPosition,
    node.endPosition,
    node.children.map((child, index) => [
      node.fieldNameForChild(index),
      snapshot(child),
    ]),
  ];
}

function verifyEdits(initial, edits) {
  const parser = createParser();
  let source = initial;
  let tree = parser.parse(source);
  for (const [removed, inserted, expectedIssues] of edits) {
    const start = source.indexOf(removed);
    assert.notEqual(start, -1);
    const oldEnd = start + removed.length;
    const next = source.slice(0, start) + inserted + source.slice(oldEnd);
    tree.edit({
      startIndex: start,
      oldEndIndex: oldEnd,
      newEndIndex: start + inserted.length,
      startPosition: point(source, start),
      oldEndPosition: point(source, oldEnd),
      newEndPosition: point(next, start + inserted.length),
    });
    tree = parser.parse(next, tree);
    const fresh = parser.parse(next).rootNode;
    assert.equal(fresh.hasError, false, fresh.toString());
    assert.deepEqual(
      fresh
        .descendantsOfType("syntax_issue")
        .map((n) => n.namedChild(0)?.namedChild(0)?.type),
      expectedIssues,
    );
    assert.deepEqual(snapshot(tree.rootNode), snapshot(fresh));
    source = next;
  }
}

test("changing the bracket length absorbs and then restores the following command", () => {
  verifyEdits("message(STATUS [=[body]=])\nmessage(STATUS tail)", [
    ["[=[", "[==[", ["missing_bracket_close", "missing_closing_parenthesis"]],
    ["]=]", "]==]", []],
    ["[==[", "[[", ["missing_bracket_close", "missing_closing_parenthesis"]],
    ["]==]", "]]", []],
  ]);
});

test("a closer moves from an orphan to its enclosing loop after the opener changes", () => {
  verifyEdits("if(x)\nendwhile()\nendif()", [
    ["if(x)", "while(x)", ["unexpected_block_command"]],
    ["endif()", "f()", []],
    ["endwhile()", "if_inner()", ["missing_endwhile"]],
  ]);
});

test("typing the name of a closing command ends its loop before the parentheses exist", () => {
  verifyEdits("foreach(x)\nendforeac\nq()", [
    ["endforeac", "endforeach", ["missing_opening_parenthesis"]],
    ["endforeach", "endforeach()", []],
    ["endforeach()", "endforeach_x()", ["missing_endforeach"]],
    ["\nq()", "", ["missing_endforeach"]],
    ["_x()", "", ["missing_opening_parenthesis"]],
    [
      "foreach(x)\n",
      "",
      ["unexpected_block_command", "missing_opening_parenthesis"],
    ],
  ]);
});

test("an isolated NUL around a call never changes how its other tokens are read", () => {
  verifyEdits("p (a)\nq()", [
    ["p ", "p \0", ["unexpected_nul"]],
    ["(a)", "(a) \0", ["unexpected_nul", "unexpected_nul"]],
    [
      "\nq",
      "\0q",
      [
        "unexpected_nul",
        "unexpected_command_token",
        "unexpected_nul",
        "unexpected_command_token",
      ],
    ],
    ["\0q", " q", ["unexpected_nul", "unexpected_nul", "missing_line_ending"]],
    [" q", "\nq", ["unexpected_nul", "unexpected_nul"]],
  ]);
});

test("switching a bracket comment to a line comment exposes the following command", () => {
  verifyEdits("#[[\np()\n]]\nq()", [
    ["#[[", "# [", ["unexpected_command_token"]],
    ["# [", "#[[", []],
  ]);
});

test("a missing reference close before the quote is repaired inside a CRLF file", () => {
  verifyEdits('\ufeffp("\x24{name}")\r\nq()', [
    ["name}", "name", ["missing_reference_close"]],
    ["name", "name}", []],
  ]);
});

test("editing a quote pair switches reference recovery between a delimiter and an argument boundary", () => {
  verifyEdits('p(\x24{a"x#y"} tail)\nq()', [
    ["x#y", "xy", ["invalid_variable_character"]],
    ["xy", "x#y", ["missing_reference_close"]],
    ["x#y", "x y", ["invalid_variable_character"]],
    ["a", "a}", []],
  ]);
  verifyEdits('p(a"\x24{n}"x)\nq()', [
    ["n}", "n", ["invalid_variable_character"]],
    ['a"', '"', ["missing_reference_close"]],
    ['p("', 'p(a"', ["invalid_variable_character"]],
    ["n", "n}", []],
  ]);
});

test("editing a continued environment prefix reclassifies its reference and restores a contiguous opener", () => {
  verifyEdits('p("$EN\\\r\nV{n}")\nq()', [
    ["V", "X", ["unsupported_reference"]],
    ["X", "V", []],
    ["\r\n", "\n", []],
    ["\\\n", "", []],
    ["ENV", "CA\\\n\\\r\nCHE", []],
    ["n}", "n\\\nm}", []],
    ["\\\nm", "\\\n@", ["invalid_variable_character"]],
    ["@", "m", []],
  ]);
});

test("editing a legacy marker after NUL changes how the preceding word is diagnosed", () => {
  verifyEdits('p(a\0"k"\\q)', [
    ['"k"', "k", ["unexpected_nul", "invalid_escape"]],
    ["k", "$(v)", []],
    ["\0", "", ["invalid_escape"]],
  ]);
});

test("editing a make-style name restores ordinary parentheses and resets NUL handling", () => {
  verifyEdits("p(\x24{a$(n)b}\0z)", [
    ["(n)", "(n-)", ["missing_reference_close", "unexpected_nul"]],
    ["(n-)", "()", ["invalid_variable_character"]],
    ["$()", "t", ["unexpected_nul"]],
  ]);
  verifyEdits("p(\x24{$(n", [
    [
      "(n",
      "(n-",
      [
        "missing_reference_close",
        "missing_closing_parenthesis",
        "missing_closing_parenthesis",
      ],
    ],
    [
      "(n-",
      "(",
      [
        "missing_reference_close",
        "missing_closing_parenthesis",
        "missing_closing_parenthesis",
      ],
    ],
    [
      "(",
      "x(",
      [
        "missing_reference_close",
        "missing_closing_parenthesis",
        "missing_closing_parenthesis",
      ],
    ],
  ]);
});

test("ending and reopening an unfinished legacy word reclassifies earlier issues", () => {
  verifyEdits("p(x\0\\q", [
    [
      "\\q",
      "\\q ",
      ["unexpected_nul", "invalid_escape", "missing_closing_parenthesis"],
    ],
    [
      " ",
      '"y',
      [
        "unexpected_nul",
        "invalid_escape",
        "missing_closing_quote",
        "missing_closing_parenthesis",
      ],
    ],
    ['"y', '"y")', []],
  ]);
});

test("reusing a word after inserting a parenthesis preserves a repairable quote", () => {
  verifyEdits('p(a\0"\\q', [
    [
      "p",
      "p(",
      [
        "unexpected_nul",
        "invalid_escape",
        "missing_closing_quote",
        "missing_closing_parenthesis",
        "missing_closing_parenthesis",
      ],
    ],
    ["\\q", '\\q"))', []],
  ]);
});

test("repairing a broken command word restores its call without affecting the next line", () => {
  verifyEdits("p()\nq()", [
    ["p()", 'p\0"x"', ["unexpected_command_token"]],
    ['"x"', "k", ["unexpected_command_token", "unexpected_nul"]],
    ["\0k", "()", []],
  ]);
  const unfinishedQuote = [
    "missing_opening_parenthesis",
    "unexpected_command_token",
    "unexpected_nul",
    "missing_closing_quote",
  ];
  verifyEdits('p"\0', [
    ["\0", "\0\n", unfinishedQuote],
    ["\n", "", unfinishedQuote],
    ["\0", '\0"', ["unexpected_command_token"]],
  ]);
});

test("stopping at every progress report and resuming keeps comments, conditional branches and continued openers", () => {
  const parser = createParser();
  const program =
    "if(x) #c\nelseif(y)\nelse()\nendif()\n" +
    'p("$AA\\\nA\\\r\nA\\\r\nAAA\\\r\n\\\r\n\\\n{v}"\n' +
    '"a\\\nb\\\n$E\\\nNV{v\\\n$CA\\\r\n\\\nCHE{n\\\nm}}")\nq()';
  for (let lines = 0; lines < parseOperationsPerReport; ++lines) {
    const source = "\n".repeat(parseOperationsPerReport + lines) + program;
    const whole = parser.parse(source).rootNode;
    let stops = 0;
    let resumed;
    do {
      assert.ok(stops++ < source.length);
      resumed = parser.parse(source, null, { progressCallback: () => true });
    } while (!resumed);
    assert.ok(stops > 1);
    assert.equal(resumed.rootNode.hasError, false, `after ${lines} lines`);
    assert.deepEqual(snapshot(resumed.rootNode), snapshot(whole));
  }
});

test("a missing separator after a bracket persists when a surrogate pair is completed", () => {
  verifyEdits("p([[x]] \ud83d)", [
    [" ", "", ["missing_argument_separator", "invalid_encoding"]],
    [")", "\ude42)", ["missing_argument_separator"]],
    ["]]", "]] ", []],
  ]);
});

test("completing a surrogate pair extends the text, name or escape before it", () => {
  for (const [prefix, suffix, expectedIssues] of [
    ["p(é", ")", []],
    ['p("x\\\n', '")', []],
    ["p(\\", ")", []],
    ["p(\x24{é", "})", ["invalid_variable_character"]],
    ["p([[é", "]])", []],
    ["#é", "\np()", []],
  ]) {
    verifyEdits(`${prefix}\ud83d${suffix}`, [
      [suffix, `\ude42${suffix}`, expectedIssues],
    ]);
  }
});

test("editing a UTF-8 continuation byte recomputes the preceding error and word boundary", () => {
  const runner = createTreeSitter();
  try {
    const path = join(runner.directory, "CMakeLists.txt");
    const parse = (bytes, ...edits) => {
      writeFileSync(path, bytes);
      const result = runner.run([
        "parse",
        "--encoding",
        "utf8",
        "--scope",
        "source.cmake",
        "--config-path",
        runner.configPath,
        path,
        ...edits,
      ]);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return result.stdout;
    };
    for (const { initial, edit, final, range } of [
      {
        initial: Buffer.from([0x70, 0x28, 0xff, 0xe6, 0x97, 0xa5, 0x29]),
        edit: "0,5 1 x",
        final: Buffer.from([0x70, 0x28, 0xff, 0xe6, 0x97, 0x78, 0x29]),
        range: "(invalid_encoding [0, 2] - [0, 5]",
      },
      {
        initial: Buffer.from("日\np()"),
        edit: "0,2 1 #",
        final: Buffer.from([0xe6, 0x97, 0x23, 0x0a, 0x70, 0x28, 0x29]),
        range: "(invalid_encoding [0, 0] - [0, 2]",
      },
    ]) {
      const fresh = parse(final);
      assert.ok(fresh.includes(range), fresh);
      assert.equal(fresh.match(/\(syntax_issue /g)?.length, 1, fresh);
      assert.equal(parse(initial, "--edits", edit), fresh);
    }
  } finally {
    runner.close();
  }
});

test("forming and removing a reference splits and rejoins the surrounding text", () => {
  verifyEdits('set(X "abc$def")', [
    ["$def", "$ENV{def}", []],
    ["ENV", "", []],
    ["{def}", "def", []],
  ]);
});

test("editing the opening brace moves preceding continuations into and out of the text", () => {
  verifyEdits('p("a\\\n$ENV{x}")\nq()', [
    ["{", "", []],
    ["x", "{x", []],
    ["\\\n", "\\\\\n", []],
    ["\\\\\n", "\\\\\\\r\n", []],
    ["\\\\\\\r\n", "\\\r\n\\\n", []],
    ["ENV", "E\\\nNV", []],
    ["{", "", []],
    ["x", "{x", []],
  ]);
});

test("adding the first argument of a file does not reread the long comment behind it", () => {
  const comment = `#[[${"text ".repeat(200)}]]\n`;
  const next = `p(a)\n${comment}`;
  const parser = createParser();
  const tree = parser.parse(`p()\n${comment}`);
  tree.edit({
    startIndex: 2,
    oldEndIndex: 2,
    newEndIndex: 3,
    startPosition: { row: 0, column: 2 },
    oldEndPosition: { row: 0, column: 2 },
    newEndPosition: { row: 0, column: 3 },
  });
  const commentStart = next.indexOf("#[[");
  let reread = 0;
  const edited = parser.parse((index) => {
    if (index > commentStart && index < next.length) reread += 1;
    return next[index] ?? null;
  }, tree);
  assert.equal(reread, 0);
  assert.deepEqual(
    snapshot(edited.rootNode),
    snapshot(parser.parse(next).rootNode),
  );
});

test("a text or name reused by an unrelated edit still joins across its continuations", () => {
  verifyEdits('p("a\\\n\x24{b}")', [
    ["b", "c", []],
    ["{", "", []],
  ]);
  verifyEdits('p("\x24{\\\na\\\n\\\n}")', [
    ["{", "{@", ["invalid_variable_character"]],
    ["}", "b}", ["invalid_variable_character"]],
  ]);
});
