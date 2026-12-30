import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser } from "./support/parser.js";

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

test("a missing call close at EOF retains the arguments and marks the insertion point", () => {
  const parser = createParser();
  const source = 'message(STATUS\n"ok"';
  const call = parser.parse(source).rootNode.namedChild(0);
  assert.ok(call);
  assert.equal(call.type, "command_invocation");
  assert.deepEqual(
    call.childrenForFieldName("argument").map((n) => n.text),
    ["STATUS", '"ok"'],
  );
  const issue = call.childForFieldName("issue");
  assert.ok(issue);
  assert.equal(
    issue.toString(),
    "(syntax_issue (incomplete_syntax (missing_closing_parenthesis)))",
  );
  assert.deepEqual(
    [issue.startIndex, issue.endIndex],
    [source.length, source.length],
  );
  const complete = parser.parse(`${source})`).rootNode;
  assert.equal(complete.hasError, false);
  assert.equal(complete.descendantsOfType("syntax_issue").length, 0);
});

test("only an unpaired backslash continues a quoted line and keeps the following indentation", () => {
  const parser = createParser();
  for (const newline of ["\n", "\r\n"]) {
    for (const { slashes, escapes, starts } of [
      { slashes: "", escapes: 0, starts: [] },
      { slashes: "\\", escapes: 0, starts: [4] },
      { slashes: "\\\\", escapes: 1, starts: [] },
      { slashes: "\\\\\\", escapes: 1, starts: [6] },
    ]) {
      const source = `p("a${slashes}${newline}  b")`;
      const root = parser.parse(source).rootNode;
      assert.equal(root.hasError, false);
      assert.deepEqual(root.descendantsOfType("syntax_issue"), []);
      assert.equal(root.descendantsOfType("escape_identity").length, escapes);
      assert.deepEqual(
        root
          .descendantsOfType("line_continuation")
          .map((n) => [n.startIndex, n.text]),
        starts.map((start) => [start, `\\${newline}`]),
      );
      assert.ok(
        root.descendantsOfType("argument_text").at(-1)?.text.endsWith("  b"),
      );
    }
  }
});

test("a backslash before a newline is invalid in a word and literal in brackets and comments", () => {
  const parser = createParser();
  for (const newline of ["\n", "\r\n"]) {
    const text = `a\\${newline}b`;
    const source = `p(${text} [[${text}]] #[[${text}]] #a\\${newline})`;
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false);
    assert.deepEqual(root.descendantsOfType("line_continuation"), []);
    assert.deepEqual(
      root
        .descendantsOfType("syntax_issue")
        .map((n) => [
          n.firstNamedChild?.firstNamedChild?.type,
          n.startIndex,
          n.endIndex,
        ]),
      [["invalid_escape", 3, 4]],
    );
    assert.deepEqual(
      root.descendantsOfType("bracket_content").map((n) => n.text),
      [text, text],
    );
    assert.deepEqual(
      root.descendantsOfType("comment_text").map((n) => n.text),
      ["a\\"],
    );
  }
});

test("an escaped dollar stays literal and a nested reference interrupts a continued name", () => {
  const source = 'p("\\$E\\\nNV{z} \x24{a\\\n$EN\\\nV{b\\\nc}d\\\n$z}")';
  const root = createParser().parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(root.descendantsOfType("syntax_issue"), []);
  assert.deepEqual(
    root.descendantsOfType("argument_text").map((n) => n.text),
    ["E\\\nNV{z} "],
  );
  const [outer, inner] = root.descendantsOfType("variable_reference");
  assert.deepEqual(
    outer.childrenForFieldName("name").map((n) => n.text),
    ["a", "$EN\\\nV{b\\\nc}", "d\\\n$z"],
  );
  assert.equal(inner.childForFieldName("name")?.text, "b\\\nc");
  assert.deepEqual(
    root.descendantsOfType("line_continuation").map((n) => n.parent?.type),
    [
      "argument_text",
      "variable_reference",
      "ENV",
      "variable_name",
      "variable_name",
    ],
  );
});

test("a continued reference missing its close reports the insertion point at a quote or EOF", () => {
  const parser = createParser();
  const prefix = 'p("$E\\\nNV{a\\\r\nb';
  for (const [suffix, category] of [
    ['")\nq()', "invalid_syntax"],
    ["", "incomplete_syntax"],
  ]) {
    const root = parser.parse(prefix + suffix).rootNode;
    assert.equal(root.hasError, false);
    const [ref] = root.descendantsOfType("variable_reference");
    const issue = ref.childForFieldName("issue");
    assert.ok(issue);
    assert.equal(issue.firstNamedChild?.type, category);
    assert.equal(
      issue.firstNamedChild?.firstNamedChild?.type,
      "missing_reference_close",
    );
    assert.deepEqual(
      [issue.startIndex, issue.endIndex],
      [prefix.length, prefix.length],
    );
  }
});

test("an escaped lone CR stays in a legacy argument and CRLF starts a separate quoted argument", () => {
  const parser = createParser();
  for (const { source, expected } of [
    { source: 'p(k"a\\\rb"z)', expected: ['k"a\\\rb"z'] },
    { source: 'p(k"a\\\r\nb"z)', expected: ["k", '"a\\\r\nb"', "z"] },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false);
    assert.equal(root.descendantsOfType("syntax_issue").length, 0);
    const call = root.firstNamedChild;
    assert.ok(call);
    assert.deepEqual(
      call.childrenForFieldName("argument").map((n) => n.text),
      expected,
    );
  }
});

test("a legacy quote interrupts all nested references with one issue on the delimiter", () => {
  const parser = createParser();
  for (const { source, side, start, refs } of [
    {
      source: 'p(\x24{\x24{x"q"}})',
      side: "open",
      start: 7,
      refs: ["\x24{\x24{x", "\x24{x"],
    },
    {
      source: 'p(a"$ENV{\x24{n"x}})',
      side: "close",
      start: 12,
      refs: ["$ENV{\x24{n", "\x24{n"],
    },
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false);
    assert.deepEqual(
      root.descendantsOfType("variable_reference").map((n) => n.text),
      refs,
    );
    assert.equal(root.descendantsOfType("syntax_issue").length, 1);
    const [legacy] = root.descendantsOfType("legacy_quoted");
    assert.equal(legacy.childForFieldName(side), null);
    const issue = legacy.childForFieldName("issue");
    assert.ok(issue);
    assert.deepEqual([issue.startIndex, issue.endIndex], [start, start + 1]);
    const reason = issue.firstNamedChild?.firstNamedChild;
    assert.equal(reason?.type, "invalid_variable_character");
    assert.equal(reason.childForFieldName(side)?.text, '"');
  }
});

test("quoted name newlines separate contiguous invalid characters and a lone CR remains invalid", () => {
  const parser = createParser();
  const source = 'p("\x24{a@\r\n:éb\r@c}" \x24{x@é:y})';
  const root = parser.parse(source).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root.descendantsOfType("variable_name").map((n) => n.text),
    ["a", "\r\n", "b", "c", "x", "y"],
  );
  assert.deepEqual(
    root
      .descendantsOfType("syntax_issue")
      .map((n) => [n.firstNamedChild?.firstNamedChild?.type, n.text]),
    [
      ["invalid_variable_character", "@"],
      ["invalid_variable_character", ":é"],
      ["invalid_variable_character", "\r@"],
      ["invalid_variable_character", "@é:"],
    ],
  );
});

test("make-style tokens inside unquoted reference names retain the argument and diagnose their parentheses", () => {
  const root = createParser().parse(
    "p(\x24{a$(v):b} \x24{$()} \x24{a$(v)}\0z)",
  ).rootNode;
  const call = root.firstNamedChild;
  assert.ok(call);
  assert.deepEqual(
    call.childrenForFieldName("argument").map((arg) => arg.text),
    ["\x24{a$(v):b}", "\x24{$()}", "\x24{a$(v)}\0z"],
  );
  assert.deepEqual(
    root
      .descendantsOfType("syntax_issue")
      .map((n) => [n.firstNamedChild?.firstNamedChild?.type, n.text]),
    [
      ["invalid_variable_character", "("],
      ["invalid_variable_character", "):"],
      ["invalid_variable_character", "()"],
      ["invalid_variable_character", "("],
      ["invalid_variable_character", ")"],
    ],
  );
  assert.equal(root.hasError, false);
});

test("escaped multibyte characters retain their source range when rejected in variable names", () => {
  const root = createParser().parse(
    'p(\\é "\\界" \x24{a\\éb} "$ENV{\\界:@}" k"$CACHE{\\😀}")',
  ).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root.descendantsOfType("escape_identity").map((n) => n.text),
    ["\\é", "\\界"],
  );
  assert.deepEqual(
    root.descendantsOfType("escape_prefix").map((n) => n.text),
    ["\\", "\\", "\\"],
  );
  assert.deepEqual(
    root
      .descendantsOfType("syntax_issue")
      .map((n) => [n.firstNamedChild?.firstNamedChild?.type, n.text]),
    [
      ["invalid_variable_character", "é"],
      ["invalid_variable_character", "界:@"],
      ["invalid_variable_character", "😀"],
    ],
  );
});

test("EOF distinguishes repairable legacy prefixes and CRLF from terminated errors", () => {
  for (const { source, suffix, issues, remaining } of [
    {
      source: "p(a\0\\q\x24{a@}$BAD{x}",
      suffix: "$(v))",
      issues: [
        "unexpected_nul",
        "invalid_escape",
        "invalid_variable_character",
        "unsupported_reference",
        "missing_closing_parenthesis",
      ],
      remaining: [],
    },
    {
      source: 'p(a"q\0\\q',
      suffix: '")',
      issues: [
        "unexpected_nul",
        "invalid_escape",
        "missing_closing_quote",
        "missing_closing_parenthesis",
      ],
      remaining: [],
    },
    {
      source: 'p(a\0\x24{x"q',
      suffix: '")',
      issues: [
        "unexpected_nul",
        "missing_reference_close",
        "missing_closing_quote",
        "missing_closing_parenthesis",
      ],
      remaining: [],
    },
    {
      source: 'p(a\0"$BAD{x}',
      suffix: '")',
      issues: [
        "unexpected_nul",
        "unsupported_reference",
        "missing_closing_quote",
        "missing_closing_parenthesis",
      ],
      remaining: [],
    },
    {
      source: "p(a\0\0x\0$(n",
      suffix: "))",
      issues: [
        "unexpected_nul",
        "unexpected_nul",
        "missing_closing_parenthesis",
        "missing_closing_parenthesis",
      ],
      remaining: [],
    },
    {
      source: 'p("\x24{a\r',
      suffix: '\n}")',
      issues: [
        "invalid_variable_character",
        "missing_reference_close",
        "missing_closing_quote",
        "missing_closing_parenthesis",
      ],
      remaining: [],
    },
    {
      source: "p(\x24{a\x24{$(n",
      suffix: ")}})",
      issues: [
        "missing_reference_close",
        "missing_reference_close",
        "missing_closing_parenthesis",
        "missing_closing_parenthesis",
      ],
      remaining: ["invalid_variable_character", "invalid_variable_character"],
    },
  ]) {
    const parser = createParser();
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false);
    assert.deepEqual(
      root
        .descendantsOfType("syntax_issue")
        .map((node) => [
          node.firstNamedChild?.type,
          node.firstNamedChild?.firstNamedChild?.type,
        ]),
      issues.map((reason) => ["incomplete_syntax", reason]),
      source,
    );
    const repaired = parser.parse(source + suffix).rootNode;
    assert.equal(repaired.hasError, false);
    assert.deepEqual(
      repaired
        .descendantsOfType("syntax_issue")
        .map((node) => node.firstNamedChild?.firstNamedChild?.type),
      remaining,
      source,
    );
  }

  for (const source of [
    "p(a\0\\q )",
    "p(a\0$(n-",
    'p("\0\\q',
    'p(a"q\0#',
    'p("\0$BAD{x}',
    'p("\x24{a\rb}")',
    "p(\x24{a$(n-",
  ]) {
    const root = createParser().parse(source).rootNode;
    assert.equal(root.hasError, false);
    assert.equal(
      root.firstNamedChild?.descendantsOfType("syntax_issue")[0]
        ?.firstNamedChild?.type,
      "invalid_syntax",
      source,
    );
  }

  for (const [source, outcome] of [
    ['if"\0', "incomplete_syntax"],
    ['if"\0\n', "invalid_syntax"],
    ['if "\0', "invalid_syntax"],
    ["\0\\", "incomplete_syntax"],
    ["\0\\\n", "invalid_syntax"],
    ["\0\\\r\n", "invalid_syntax"],
  ]) {
    const root = createParser().parse(source).rootNode;
    assert.equal(root.hasError, false);
    assert.equal(
      root.descendantsOfType("unexpected_nul")[0]?.parent?.type,
      outcome,
      source,
    );
  }
});

test("a misplaced closing or branching command is incomplete only while its name can still grow", () => {
  for (const [source, reason, outcome] of [
    ["endif", "unexpected_block_command", "incomplete_syntax"],
    ["endif ", "unexpected_block_command", "invalid_syntax"],
    ['endif"x', "unexpected_block_command", "invalid_syntax"],
    ['endif \0"', "unexpected_block_command", "invalid_syntax"],
    ["if()\nelse()\nelse", "branch_after_else", "incomplete_syntax"],
    ["if()\nelse()\nelse(", "branch_after_else", "invalid_syntax"],
    ["if()\nelse()\nelse \0\\", "branch_after_else", "invalid_syntax"],
    ["while()\nif()\nendwhile", "missing_endif", "incomplete_syntax"],
    ['while()\nif()\nendwhile"x', "missing_endif", "incomplete_syntax"],
    ["while()\nif()\nendwhile ", "missing_endif", "invalid_syntax"],
  ]) {
    const root = createParser().parse(source).rootNode;
    assert.equal(root.hasError, false);
    const reasons = root.descendantsOfType(reason);
    assert.deepEqual(
      reasons.map((node) => node.parent?.type),
      [outcome],
      source,
    );
  }
});

test("an incomplete escape after an identifier preserves the command name", () => {
  for (const tail of ["\\", "\\\n", "\\\r\n"]) {
    const root = createParser().parse(`if${tail}`).rootNode;
    assert.equal(root.hasError, false);
    assert.deepEqual(
      root.descendantsOfType("identifier").map((node) => node.text),
      ["if"],
    );
    assert.deepEqual(
      root
        .descendantsOfType("missing_opening_parenthesis")
        .map((node) => node.startIndex),
      [2],
    );
  }
});

test("a missing opening parenthesis follows a lone CR and precedes CRLF", () => {
  for (const { source, position } of [
    { source: "p\r\nq()", position: 1 },
    { source: "p \r\nq()", position: 2 },
    { source: "p\r\r\nq()", position: 2 },
    { source: "p\r\t\nq()", position: 3 },
    { source: "p\r", position: 2 },
  ]) {
    const root = createParser().parse(source).rootNode;
    assert.equal(root.hasError, false);
    const label = JSON.stringify(source);
    assert.deepEqual(
      root
        .descendantsOfType("syntax_issue")
        .map((node) => [
          node.firstNamedChild?.firstNamedChild?.type,
          node.startIndex,
          node.endIndex,
        ]),
      [["missing_opening_parenthesis", position, position]],
      label,
    );
    assert.equal(root.firstNamedChild?.endIndex, position, label);
  }
});
