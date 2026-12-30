import tokens from "./src/tokens.json" with { type: "json" };

const blocks = Object.entries(tokens.blocks);
const closingWords = blocks.map(([word]) => `end${word}`);
const keywords = [
  ...Object.keys(tokens.blocks),
  ...closingWords,
  ...tokens.branches,
];

const problems = {
  incomplete_syntax: [
    ["open_at_eof", "_eof_boundary", "missing_opening_parenthesis"],
    ["close_at_eof", "_eof_boundary", "missing_closing_parenthesis"],
    ["quote_at_eof", "_eof_boundary", "missing_closing_quote"],
    ["bracket_at_eof", "_eof_boundary", "missing_bracket_close"],
    ["ref_at_eof", "_eof_boundary", "missing_reference_close"],
    ["name_cr_at_eof", "_name_cr_at_eof", "invalid_variable_character"],
    ["escape_at_eof", "_last_slash", "incomplete_escape"],
    ...closingWords.map((word) => [
      `eof_${word}`,
      "_block_eof",
      `missing_${word}`,
    ]),
  ],
  invalid_syntax: [
    ["line_end", "_next_call", "missing_line_ending"],
    ["open_before_token", "_no_open", "missing_opening_parenthesis"],
    ["after_bracket", "_adjacent_argument", "missing_argument_separator"],
    ["before_bracket", "_adjacent_bracket", "missing_argument_separator"],
    [
      "unclosed_ref",
      "_reference_end",
      "missing_reference_close",
      "_repairable",
    ],
    [
      "unknown_ref",
      "unknown_reference",
      "unsupported_reference",
      "_repairable",
    ],
    ["bad_name", "_bad_name", "invalid_variable_character", "_repairable"],
    ["bad_legacy_open", "bad_legacy_open", "invalid_variable_character"],
    ["bad_legacy_close", "bad_legacy_close", "invalid_variable_character"],
    ["bad_escape", "_bad_escape", "invalid_escape", "_repairable"],
    ["bad_continuation", "_bad_continuation", "invalid_escape"],
    ["escape_at_nul", "_slash_before_nul", "incomplete_escape"],
    ...closingWords.map((word) => [
      `before_${word}`,
      "_block_boundary",
      `missing_${word}`,
    ]),
    ["late_branch", "_late_branch_call", "branch_after_else", "_extendable"],
    [
      "stray_block",
      "_stray_block_call",
      "unexpected_block_command",
      "_extendable",
    ],
    ["invalid_bytes", "_invalid_bytes", "invalid_encoding"],
    ["bad_nul", "_invalid_nul", "unexpected_nul", "_repairable"],
    ["stray", "_stray", "unexpected_command_token"],
  ],
};

const problemRules = {};
for (const [outcome, rows] of Object.entries(problems)) {
  for (const [key, tokenName, reason, repair] of rows) {
    const reasonRule = `_${key}_reason`;
    const pendingRule = `_${key}_pending`;
    problemRules[reasonRule] = ($) => alias($[tokenName], $[reason]);
    if (repair)
      problemRules[pendingRule] = ($) => seq($[reasonRule], $[repair]);
    problemRules[`_${key}_outcome`] = ($) =>
      choice(
        alias($[reasonRule], $[outcome]),
        ...(repair ? [alias($[pendingRule], $.incomplete_syntax)] : []),
      );
  }
}

function issue($, key) {
  return field("issue", alias($[`_${key}_outcome`], $.syntax_issue));
}

const scannerCharacters = String.raw`\x00\x80-\u{10ffff}`;

function asciiText(excluded) {
  return new RegExp(`[^${excluded}${scannerCharacters}]+`, "u");
}

function inputIssues($) {
  return [issue($, "invalid_bytes"), issue($, "bad_nul")];
}

function bracket($, start) {
  return seq(
    field("open", start),
    repeat(choice($.bracket_content, ...inputIssues($))),
    choice(field("close", $.bracket_close), issue($, "bracket_at_eof")),
  );
}

function parentheses($) {
  return seq(
    field("open", "("),
    repeat($._argument_item),
    choice(field("close", ")"), issue($, "close_at_eof")),
  );
}

function continuedText($, part) {
  return prec.right(
    seq(
      part,
      repeat(seq(repeat($.line_continuation), part)),
      optional($._text_end),
    ),
  );
}

function referenceOpen($, prefix, kind) {
  return seq(
    field("open", alias(prefix, "$")),
    repeat($.line_continuation),
    ...(kind
      ? [
          field("open", alias($._reference_kind, kind)),
          repeat($.line_continuation),
        ]
      : []),
    field("open", "{"),
  );
}

function reference($, quoted) {
  const nested = quoted ? $.quoted_reference : $.word_reference;
  const open = quoted
    ? choice(
        referenceOpen($, $._variable_prefix),
        referenceOpen($, $._environment_prefix, "ENV"),
        referenceOpen($, $._cache_prefix, "CACHE"),
      )
    : field(
        "open",
        seq(
          alias($._reference_dollar, "$"),
          optional(choice("ENV", "CACHE")),
          "{",
        ),
      );
  return seq(
    choice(open, issue($, "unknown_ref")),
    repeat(
      choice(
        field(
          "name",
          choice(
            quoted ? alias($._quoted_name, $.variable_name) : $.variable_name,
            alias(nested, $.variable_reference),
            $.escape_sequence,
          ),
        ),
        ...inputIssues($),
        $.escape_prefix,
        ...(quoted
          ? [$.line_continuation, issue($, "name_cr_at_eof")]
          : [issue($, "bad_continuation")]),
        issue($, "bad_name"),
        issue($, "escape_at_nul"),
        issue($, "bad_escape"),
        issue($, "escape_at_eof"),
      ),
    ),
    choice(
      field("close", "}"),
      $._interrupted_reference,
      issue($, "unclosed_ref"),
      issue($, "ref_at_eof"),
    ),
  );
}

function repeatWithIssues(parts, problem) {
  const run = repeat(parts);
  return seq(run, repeat(seq(problem, run)));
}

function argumentText($, kind) {
  const quoted = kind !== "unquoted";
  const part = choice(
    quoted ? $._quoted_ascii : $._word_ascii,
    $._unicode_text,
    $._literal_dollar,
    ...(quoted ? [] : [$._make_reference]),
    ...(kind === "quoted" ? [] : [$._literal_nul, $._literal_tail]),
  );
  return kind === "quoted" ? continuedText($, part) : prec.right(repeat1(part));
}

function argumentParts($, kind) {
  const quoted = kind !== "unquoted";
  const allowsLegacyNul = kind !== "quoted";
  const text = choice(
    alias($[`${kind}_text`], $.argument_text),
    alias(quoted ? $.quoted_reference : $.word_reference, $.variable_reference),
    $.escape_sequence,
    $.escape_prefix,
    ...(kind === "quoted" ? [$.line_continuation] : []),
  );
  const problem = choice(
    ...inputIssues($),
    issue($, "bad_escape"),
    issue($, "escape_at_eof"),
    ...(quoted ? [] : [issue($, "bad_continuation")]),
    ...(allowsLegacyNul ? [issue($, "escape_at_nul")] : []),
  );
  if (quoted) return repeatWithIssues(text, problem);
  return seq(
    choice(text, problem),
    repeatWithIssues(choice(text, $.legacy_quoted), problem),
    $._word_end,
  );
}

function call($, name) {
  return seq(
    field("name", name),
    repeat(choice($._space, $._isolated_issues)),
    choice(
      parentheses($),
      issue($, "open_at_eof"),
      issue($, "open_before_token"),
    ),
  );
}

function invocation($, word) {
  return alias($[`${word}_call`], $.command_invocation);
}

function bodyNode(node) {
  return field("body", node);
}

function plainItem($, own = (node) => node) {
  return choice(
    $._layout,
    $._checked_name,
    ...blocks.map(([, node]) => own($[node])),
  );
}

function issueItem($, own = (node) => node) {
  return choice(
    seq($.bracket_comment, $._line_end),
    seq(own($.command_invocation), $._line_end),
    $._misplaced_line,
    $._isolated_issues,
    issue($, "stray"),
  );
}

function openingLine($, word) {
  return seq(field("open", invocation($, word)), $._line_end);
}

function clause($, line) {
  return seq(line, repeat($._body_item));
}

const keywordRules = Object.fromEntries(
  keywords.map((word) => [
    `${word}_call`,
    ($) => call($, alias($[`_kw_${word}`], $.identifier)),
  ]),
);
const openingRules = Object.fromEntries(
  blocks.map(([word]) => [`_${word}_line`, ($) => openingLine($, word)]),
);
const blockRules = Object.fromEntries(
  blocks.map(([word, node]) => [
    node,
    ($) => {
      const end = `end${word}`;
      return seq(
        clause($, $[`_${word}_line`]),
        ...(word === "if"
          ? [
              repeat(field("branch", $.elseif_clause)),
              optional(field("branch", $.else_clause)),
            ]
          : []),
        choice(
          seq(field("close", invocation($, end)), $._line_end),
          issue($, `eof_${end}`),
          issue($, `before_${end}`),
        ),
      );
    },
  ]),
);

export default grammar({
  name: "cmake",
  extras: () => [],
  inline: ($) => [$._argument_item],
  externals: ($) => [
    $._bracket_start,
    $._bracket_comment_mark,
    $.bracket_content,
    $._bracket_close,
    $._line_mark,
    $.comment_text,
    $._comment_end,
    $._invalid_bytes,
    $._nul,
    $._invalid_nul_start,
    $._literal_nul_start,
    $._literal_tail,
    $._unicode_text,
    $._make_reference,
    $._make_name_dollar,
    $._slash_before_nul,
    $.escape_prefix,
    $._unicode_escape,
    $._adjacent_bracket,
    $._adjacent_argument,
    $._word_end,
    $._single_bracket,
    $._legacy_start,
    $._reference_end,
    $._bad_name,
    $._reference_dollar,
    $._variable_prefix,
    $._environment_prefix,
    $._cache_prefix,
    $._unknown_prefix,
    $._text_end,
    $._last_slash,
    $._bad_continuation,
    $._eof_boundary,
    $._next_call,
    $._no_open,
    ...keywords.map((word) => $[`_kw_${word}`]),
    $._block_boundary,
    $._block_eof,
    $._orphan_name,
    $._late_branch_name,
    $._bad_command_word,
    $._checked_name,
    $._isolated_input,
    $._name_cr_at_eof,
    $._repairable,
    $._extendable,
    $._interrupted_reference,
    $._bad_legacy_quote,
    $._recovery,
  ],
  rules: {
    source_file: ($) => seq(repeat($._item_run), repeat($._plain_item)),
    _invalid_nul: ($) => seq($._invalid_nul_start, $._nul),
    _literal_nul: ($) => seq($._literal_nul_start, $._nul),
    _item_run: ($) => seq(repeat($._plain_item), issueItem($)),
    _plain_item: ($) => plainItem($),
    _body_item: ($) => choice(plainItem($, bodyNode), issueItem($, bodyNode)),

    _stray_block_call: ($) => invocation($, "orphan"),
    orphan_call: ($) => call($, alias($._orphan_name, $.identifier)),
    _late_branch_call: ($) => invocation($, "late"),
    late_call: ($) => call($, alias($._late_branch_name, $.identifier)),
    ...keywordRules,
    ...openingRules,
    _layout: ($) => choice($._blank, $._line_comment),
    _blank: ($) => choice($._space, $._newline),
    _misplaced_line: ($) =>
      seq(
        choice(issue($, "stray_block"), issue($, "late_branch")),
        $._line_end,
      ),
    _stray_word: ($) => seq($._bad_command_word, $.unquoted_argument),
    ...blockRules,
    elseif_clause: ($) => clause($, openingLine($, "elseif")),
    else_clause: ($) => clause($, openingLine($, "else")),
    _line_end: ($) =>
      seq(
        repeatWithIssues(
          choice($._space, $.bracket_comment),
          choice($._isolated_issues, issue($, "stray")),
        ),
        optional($._line_comment),
        choice($._newline, $._eof_boundary, issue($, "line_end")),
      ),
    _isolated_issues: ($) =>
      seq($._isolated_input, repeat1(choice(...inputIssues($)))),
    command_invocation: ($) => call($, $.identifier),
    _argument_item: ($) =>
      choice(
        $._layout,
        $.bracket_comment,
        field(
          "argument",
          choice(
            $.bracket_argument,
            $.quoted_argument,
            $.parenthesized_arguments,
            $.unquoted_argument,
          ),
        ),
        $._unseparated_argument,
        $._unseparated_bracket,
      ),
    _unseparated_argument: ($) =>
      seq(
        choice($.bracket_comment, field("argument", $.bracket_argument)),
        issue($, "after_bracket"),
      ),
    _unseparated_bracket: ($) =>
      seq(
        field("argument", choice($.quoted_argument, $.parenthesized_arguments)),
        issue($, "before_bracket"),
      ),
    parenthesized_arguments: parentheses,
    _line_comment: ($) => seq($.line_comment, $._comment_end),
    line_comment: ($) =>
      seq(
        alias($._line_mark, "#"),
        repeat(choice($.comment_text, issue($, "invalid_bytes"))),
      ),
    identifier: () => /[A-Za-z_][A-Za-z_0-9]*/,
    _quoted_ascii: () => asciiText(String.raw`"$\\`),
    _word_ascii: () => asciiText(String.raw` \t\r\n()#"$\\`),
    _literal_dollar: () => /\$/,
    unquoted_text: ($) => argumentText($, "unquoted"),
    quoted_text: ($) => argumentText($, "quoted"),
    legacy_text: ($) => argumentText($, "legacy"),
    unquoted_argument: ($) =>
      choice(
        seq($._single_bracket, alias("[", $.argument_text)),
        argumentParts($, "unquoted"),
      ),
    bad_legacy_open: ($) => field("open", alias($._bad_legacy_quote, '"')),
    bad_legacy_close: ($) => field("close", alias($._bad_legacy_quote, '"')),
    legacy_quoted: ($) =>
      seq(
        $._legacy_start,
        choice(field("open", '"'), issue($, "bad_legacy_open")),
        argumentParts($, "legacy"),
        choice(field("close", '"'), issue($, "bad_legacy_close")),
      ),
    quoted_argument: ($) =>
      seq(
        field("open", '"'),
        argumentParts($, "quoted"),
        choice(field("close", '"'), issue($, "quote_at_eof")),
      ),
    word_reference: ($) => reference($, false),
    quoted_reference: ($) => reference($, true),
    _name_text: () => /[A-Za-z0-9_.+/-]+/,
    variable_name: ($) =>
      prec.right(
        repeat1(choice($._name_text, $._literal_dollar, $._make_name_dollar)),
      ),
    _quoted_name: ($) =>
      continuedText($, choice($._name_text, $._literal_dollar, $._newline)),
    _reference_kind: ($) => continuedText($, $._name_text),
    unknown_reference: ($) =>
      referenceOpen($, $._unknown_prefix, $.reference_kind),
    escape_sequence: ($) =>
      choice(
        $.escape_identity,
        alias($._unicode_escape, $.escape_identity),
        $.escape_encoded,
        $.escape_semicolon,
      ),
    escape_identity: () =>
      new RegExp(String.raw`\\[^A-Za-z0-9;\n${scannerCharacters}]`, "u"),
    escape_encoded: () => token(prec(1, /\\[nrt]/)),
    escape_semicolon: () => "\\;",
    line_continuation: () => /\\\r?\n/,
    _bad_escape: () => /\\[A-Za-z0-9]/,
    bracket_level: () => /=+/,
    _opening_brackets: ($) => seq("[", optional($.bracket_level), "["),
    bracket_open: ($) => seq($._bracket_start, $._opening_brackets),
    bracket_comment_open: ($) =>
      seq(alias($._bracket_comment_mark, "#"), $._opening_brackets),
    bracket_close: ($) =>
      seq(alias($._bracket_close, "]"), optional($.bracket_level), "]"),
    bracket_argument: ($) => bracket($, $.bracket_open),
    bracket_comment: ($) => bracket($, $.bracket_comment_open),
    _space: () => /[ \t]+|\r/,
    _newline: () => /\r?\n/,
    _stray: ($) =>
      choice(
        ")",
        $.parenthesized_arguments,
        $.quoted_argument,
        $.bracket_argument,
        $._stray_word,
      ),
    ...problemRules,
  },
});
