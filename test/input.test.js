import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTreeSitter } from "../scripts/tree-sitter.js";
import { snapshot } from "./support/cst.js";
import { createParser } from "./support/parser.js";

test("invalid UTF-8 retains its byte range and independent syntax issues", () => {
  const runner = createTreeSitter();
  try {
    const path = join(runner.directory, "CMakeLists.txt");
    for (const [prefix, suffix, otherReason] of [
      ['p("日', '本")'],
      ['p("日\\\r\n', '本")'],
      ['p("\x24{a', '\\\nb}")'],
      ["p(a", "z)"],
      ["p([=[a", "z]=])"],
      ["#[[a", "z]]"],
      ["p([[x]]", ")", "(missing_argument_separator [0, 7] - [0, 7]"],
      ["p(#[[c]]", "a)", "(missing_argument_separator [0, 8] - [0, 8]"],
      ["p([[x]] ", ")"],
      ["#a", "z\np()"],
      ["p(${a", "z})"],
      ['p("\\', 'z")'],
      ['p(k"a\0\\', 'z")'],
      ["", "\np()"],
      ["p()", "\nq()"],
      ["p ", "(a)\nq()"],
      ["#[[c]] ", "\nq()"],
      ["if() ", " p()\nendif()", "(missing_line_ending [0, 8] - [0, 8]"],
      ["a", "b\np()", "(unexpected_command_token [0, 0] - [0, 4]"],
      ["", "xyz\np()", "(unexpected_command_token [0, 0] - [0, 5]"],
    ]) {
      writeFileSync(
        path,
        Buffer.concat([
          Buffer.from(prefix),
          Buffer.from([0xff, 0xfe]),
          Buffer.from(suffix),
        ]),
      );
      const result = runner.run([
        "parse",
        "--encoding",
        "utf8",
        "--scope",
        "source.cmake",
        "--config-path",
        runner.configPath,
        path,
      ]);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const lines = prefix.split("\n");
      const row = lines.length - 1;
      const col = Buffer.byteLength(lines[row]);
      assert.ok(
        result.stdout.includes(
          `(invalid_encoding [${row}, ${col}] - [${row}, ${col + 2}]`,
        ),
        result.stdout,
      );
      assert.equal(
        result.stdout.match(/\(syntax_issue /g)?.length,
        otherReason ? 2 : 1,
        result.stdout,
      );
      if (otherReason)
        assert.ok(result.stdout.includes(otherReason), result.stdout);
    }
  } finally {
    runner.close();
  }
});

test("consecutive lone surrogates are one issue after the text, name or backslash before them", () => {
  const parser = createParser();
  for (const [prefix, suffix, type] of [
    ["p(é", "é)", "argument_text"],
    ['p("é', 'é")', "argument_text"],
    ['p(x"é', 'é")', "argument_text"],
    ["é", "é", "argument_text"],
    ["p(\\", "é)", "escape_prefix"],
    ["p(\x24{é", "é})", "invalid_variable_character"],
    ["p([[é", "é]])", "bracket_content"],
    ["#é", "é", "comment_text"],
  ]) {
    for (const lone of ["\ud800", "\ud800\ud800", "\udc00\ud800"]) {
      const root = parser.parse(`${prefix}${lone}${suffix}`).rootNode;
      assert.equal(root.hasError, false, root.toString());
      const start = prefix.length;
      assert.deepEqual(
        root
          .descendantsOfType("invalid_encoding")
          .map((n) => [n.startIndex, n.endIndex]),
        [[start, start + lone.length]],
        prefix,
      );
      const before = root.descendantForIndex(start - 1, start);
      assert.deepEqual([before.type, before.endIndex], [type, start], prefix);
    }
  }
});

test("NUL is retained in line comments and localized in arguments and bracket comments", () => {
  const parser = createParser();
  for (const [source, expected] of [
    ["#a\0b\np()", []],
    ["p()\0q()", [3]],
    ['p("a\0b")', [4]],
    ['p("a\\\n\0\\\r\nb")', [6]],
    ["p(a\0b)", [3]],
    ["p([[a\0b]])", [5]],
    ["#[[a\0b]]", [4]],
  ]) {
    const root = parser.parse(String(source)).rootNode;
    assert.equal(root.hasError, false, root.toString());
    assert.deepEqual(
      root.descendantsOfType("unexpected_nul").map((n) => n.startIndex),
      expected,
    );
  }
});

test("BOM, CRLF and a lone CR preserve argument and line boundaries", () => {
  const parser = createParser();
  const src = '\ufeffp(\r\n"日本"\rz) #tail\r\nq()';
  const root = parser.parse(src).rootNode;
  assert.equal(root.hasError, false);
  const [first, second] = root.descendantsOfType("command_invocation");
  assert.deepEqual([first.startIndex, first.endIndex], [1, src.indexOf(" #")]);
  assert.deepEqual(
    first
      .childrenForFieldName("argument")
      .map((node) => [node.text, node.startPosition]),
    [
      ['"日本"', { row: 1, column: 0 }],
      ["z", { row: 1, column: 5 }],
    ],
  );
  assert.deepEqual(second.startPosition, { row: 2, column: 0 });
  assert.deepEqual(
    root.descendantsOfType("line_comment").map((n) => n.text),
    ["#tail"],
  );
  assert.equal(root.descendantsOfType("syntax_issue").length, 0);
});

test("a UTF-16 buffer boundary inside a character preserves the original leaf boundaries", () => {
  const parser = createParser();
  for (const [source, type, text] of [
    ['set(x "a😀b")\n', "argument_text", "a😀b"],
    ['p("a\\\n😀\\\r\nb")', "argument_text", "a\\\n😀\\\r\nb"],
    ['p("$\\\n\\\n😀")', "argument_text", "$\\\n\\\n😀"],
    ["set(x [[a😀b]])\n", "bracket_content", "a😀b"],
    ["#a日本😀éz\n", "comment_text", "a日本😀éz"],
    ["p(\x24{a😀b})\n", "invalid_variable_character", "😀"],
    ["p(\\😀)\n", "escape_identity", "\\😀"],
    ["😀\n", "argument_text", "😀"],
    ["\0😀\n", "argument_text", "😀"],
    ['p(a"x"\0\\😀)\n', "argument_text", "\0\\😀"],
  ]) {
    const index = source.search(/[\ud800-\udbff]/);
    const root = parser.parse((start) =>
      source.slice(start, start <= index ? index + 1 : undefined),
    ).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(
      snapshot(root),
      snapshot(parser.parse(source).rootNode),
      source,
    );
    const node = root.descendantForIndex(index, index + 2);
    assert.deepEqual([node.type, node.text], [type, text], source);
  }
});

test("legacy words retain their NUL-terminated expansion and their original lexical extent", () => {
  const parser = createParser();
  for (const { source, args, reasons } of [
    { source: 'p(a\0"q y"\\k z)', args: ['a\0"q y"\\k', "z"], reasons: [] },
    {
      source: 'p(k"b\0\x24{open" z)',
      args: ['k"b\0\x24{open"', "z"],
      reasons: [],
    },
    {
      source: "p(x$(V)\0$(N) \x24{v})",
      args: ["x$(V)\0$(N)", "\x24{v}"],
      reasons: [],
    },
    {
      source: 'p(k"\x24{v\0}")',
      args: ['k"\x24{v\0}"'],
      reasons: ["missing_reference_close"],
    },
    {
      source: "p(a\\\0$(V))",
      args: ["a\\\0$(V)"],
      reasons: ["incomplete_escape"],
    },
    {
      source: 'p(a\0 "q" b\0$(n) c\0)',
      args: ["a\0", '"q"', "b\0$(n)", "c\0"],
      reasons: ["unexpected_nul", "unexpected_nul"],
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false);
    const call = root.firstNamedChild;
    assert.ok(call);
    assert.deepEqual(
      call.childrenForFieldName("argument").map((n) => n.text),
      args,
      source,
    );
    assert.deepEqual(
      root
        .descendantsOfType("syntax_issue")
        .map((n) => n.firstNamedChild?.firstNamedChild?.type),
      reasons,
      source,
    );
  }
});

test("a NUL between the tokens of a call line adds only its own issue", () => {
  for (const { source, call, issues } of [
    { source: "p()\0\nq()", call: "p()", issues: [["unexpected_nul", 3, 4]] },
    {
      source: "p \0(a)\nq()",
      call: "p \0(a)",
      issues: [["unexpected_nul", 2, 3]],
    },
    {
      source: "p() \0 q()",
      call: "p()",
      issues: [
        ["unexpected_nul", 4, 5],
        ["missing_line_ending", 6, 6],
      ],
    },
    {
      source: "p \0\nq()",
      call: "p \0",
      issues: [
        ["unexpected_nul", 2, 3],
        ["missing_opening_parenthesis", 3, 3],
      ],
    },
  ]) {
    const root = createParser().parse(source).rootNode;
    assert.equal(root.hasError, false);
    assert.equal(root.firstNamedChild?.text, call, JSON.stringify(source));
    assert.deepEqual(
      root
        .descendantsOfType("syntax_issue")
        .map((node) => [
          node.firstNamedChild?.firstNamedChild?.type,
          node.startIndex,
          node.endIndex,
        ]),
      issues,
      JSON.stringify(source),
    );
  }
});

test("an unexpected word keeps embedded NULs and never promotes its identifier fragments to calls", () => {
  for (const { word, nuls } of [
    { word: 'x\0"q y"', nuls: [] },
    { word: "\0$(v)", nuls: [] },
    { word: "x\0y", nuls: [1] },
    { word: "\0x", nuls: [0] },
  ]) {
    const root = createParser().parse(`${word}\np()`).rootNode;
    assert.equal(root.hasError, false);
    assert.deepEqual(
      root.descendantsOfType("command_invocation").map((node) => node.text),
      ["p()"],
    );
    assert.deepEqual(
      root
        .descendantsOfType("unexpected_command_token")
        .map((node) => node.text),
      [word],
    );
    assert.deepEqual(
      root.descendantsOfType("unexpected_nul").map((node) => node.startIndex),
      nuls,
    );
  }
});
