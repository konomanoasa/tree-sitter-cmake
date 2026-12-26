import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTreeSitter } from "../scripts/tree-sitter.js";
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

test("field lookup returns only direct children across aliased calls, references and issues", () => {
  const parser = createParser();
  const fields = [
    "open",
    "close",
    "name",
    "argument",
    "issue",
    "body",
    "branch",
  ];
  for (const source of [
    "if(x)\nelseif(y)\nelse()\nelse(z)\nendif()",
    "while(x)\nif(y)\nendwhile()\nendblock()",
    "if(unterminated",
    'p("\x24{a@}" \x24{\x24{x@}b:} k"\x24{n}" )',
    'p(\x24{a"b"c} a"\x24{n"x})',
    'p($BAD{x} "$E\\\nNX{$BAD{y}}")',
    "p(\x24{a\0\\q",
    "p()#[[\0]]\nif()#[[\0]]\nendif()#[[\0",
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false);
    const nodes = [root];
    for (const node of nodes) {
      const children = node.children;
      nodes.push(...children);
      for (const name of fields) {
        const direct = children.filter(
          (_, index) => node.fieldNameForChild(index) === name,
        );
        const label = [source, node.type, name].join(" ");
        assert.equal(node.childForFieldName(name)?.id, direct[0]?.id, label);
        assert.deepEqual(
          node.childrenForFieldName(name).map((c) => c.id),
          direct.map((c) => c.id),
          label,
        );
      }
    }
  }
});

test("argument text stops only at actual reference prefixes", () => {
  const source =
    'set(X "abc$def" a日$bc "$ENV{root}\x24{v}$CACHE{x}" [[\x24{v}]])';
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(root.descendantsOfType("syntax_issue"), []);
  assert.deepEqual(
    root.descendantsOfType("argument_text").map((n) => [n.text, n.childCount]),
    [
      ["X", 0],
      ["abc$def", 0],
      ["a日$bc", 0],
    ],
  );
  assert.deepEqual(
    root.descendantsOfType("bracket_content").map((n) => n.text),
    ["\x24{v}"],
  );
  const refs = root.descendantsOfType("variable_reference");
  assert.deepEqual(
    refs.map((n) => n.childrenForFieldName("open").map((part) => part.text)),
    [
      ["$", "ENV", "{"],
      ["$", "{"],
      ["$", "CACHE", "{"],
    ],
  );
});

test("a joined cache kind keeps its anonymous open field and both physical continuations", () => {
  const source = 'p("$CA\\\r\n\\\nCHE{ab\\\ncd}")';
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(root.descendantsOfType("syntax_issue"), []);
  const [ref] = root.descendantsOfType("variable_reference");
  const offset = source.indexOf("$");
  assert.deepEqual(
    ref.children.map((node, i) => [
      ref.fieldNameForChild(i),
      node.type,
      node.isNamed,
      node.startIndex - offset,
      node.endIndex - offset,
    ]),
    [
      ["open", "$", false, 0, 1],
      ["open", "CACHE", false, 1, 11],
      ["open", "{", false, 11, 12],
      ["name", "variable_name", true, 12, 18],
      ["close", "}", false, 18, 19],
    ],
  );
  assert.deepEqual(
    ref.childrenForFieldName("open").map((node) => node.text),
    ["$", "CA\\\r\n\\\nCHE", "{"],
  );
  assert.deepEqual(
    ref
      .descendantsOfType("line_continuation")
      .map((node) => [
        node.parent?.type,
        node.startIndex - offset,
        node.endIndex - offset,
      ]),
    [
      ["CACHE", 3, 6],
      ["CACHE", 6, 8],
      ["variable_name", 14, 16],
    ],
  );
});

test("an unsupported opener owns its delimiters and kind without taking the reference name or close", () => {
  const source = 'p("$\\\nBA\\\r\nD\\\n{x}")';
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  const [ref] = root.descendantsOfType("variable_reference");
  const issues = root.descendantsOfType("syntax_issue");
  assert.equal(issues.length, 1);
  const issue = issues[0];
  assert.equal(ref.childForFieldName("issue")?.id, issue.id);
  const outcome = issue.firstNamedChild;
  assert.equal(outcome?.type, "invalid_syntax");
  const reason = outcome?.firstNamedChild;
  assert.ok(reason);
  assert.equal(reason.type, "unsupported_reference");
  for (const node of [issue, outcome, reason]) {
    assert.deepEqual([node.startIndex, node.endIndex], [3, 15]);
  }
  assert.deepEqual(
    reason.children.map((child, i) => [
      reason.fieldNameForChild(i),
      child.type,
      child.text,
    ]),
    [
      ["open", "$", "$"],
      [undefined, "line_continuation", "\\\n"],
      ["open", "reference_kind", "BA\\\r\nD"],
      [undefined, "line_continuation", "\\\n"],
      ["open", "{", "{"],
    ],
  );
  assert.equal(ref.childForFieldName("open"), null);
  assert.equal(ref.childForFieldName("name")?.text, "x");
  assert.equal(ref.childForFieldName("close")?.text, "}");
});

test("only continuations inside a single text run belong to argument_text", () => {
  const source = 'p("\\\na\\\n\\\r\nb\\\n$E\\\nNV{x}\\\n" "$E\\\nNV")';
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(root.descendantsOfType("syntax_issue"), []);
  assert.deepEqual(
    root
      .descendantsOfType("argument_text")
      .map((node) => [node.text, node.childCount]),
    [
      ["a\\\n\\\r\nb", 2],
      ["$E\\\nNV", 1],
    ],
  );
  assert.deepEqual(
    root
      .descendantsOfType("line_continuation")
      .map((node) => node.parent?.type),
    [
      "quoted_argument",
      "argument_text",
      "argument_text",
      "quoted_argument",
      "ENV",
      "quoted_argument",
      "argument_text",
    ],
  );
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
    const node = root.descendantForIndex(index, index + 2);
    assert.deepEqual([node.type, node.text], [type, text], source);
  }
});
