import tokens from "./tokens.json" with { type: "json" };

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
    ["line_end", "_next_token", "missing_line_ending"],
    ["open_before_token", "_no_open", "missing_opening_parenthesis"],
    ["after_bracket", "_adjacent_argument", "missing_argument_separator"],
    ["before_bracket", "_adjacent_bracket", "missing_argument_separator"],
    ["ref_at_word", "_word_ref_end", "missing_reference_close"],
    ["ref_at_quote", "_quote_ref_end", "missing_reference_close"],
    ["unknown_ref", "_unknown_reference", "unsupported_reference"],
    [
      "quoted_unknown_ref",
      "_quoted_unknown_reference",
      "unsupported_reference",
    ],
    ["bad_word_name", "_bad_word_name", "invalid_variable_character"],
    ["bad_quoted_name", "_bad_quoted_name", "invalid_variable_character"],
    ["bad_legacy_open", "bad_legacy_open", "invalid_variable_character"],
    ["bad_legacy_close", "bad_legacy_close", "invalid_variable_character"],
    ["bad_escape", "_bad_escape", "invalid_escape"],
    ["bad_continuation", "_bad_continuation", "invalid_escape"],
    ["escape_at_nul", "_slash_before_nul", "incomplete_escape"],
    ...closingWords.map((word) => [
      `before_${word}`,
      "_block_boundary",
      `missing_${word}`,
    ]),
    ["late_branch", "_late_branch_call", "branch_after_else"],
    ["stray_block", "_stray_block_call", "unexpected_block_command"],
    ["invalid_bytes", "_invalid_bytes", "invalid_encoding"],
    ["bad_nul", "_invalid_nul", "unexpected_nul"],
    ["stray", "_stray", "unexpected_command_token"],
  ],
};

const repairableAfterNul = new Set([
  "bad_nul",
  "bad_escape",
  "bad_word_name",
  "bad_quoted_name",
  "unknown_ref",
  "ref_at_word",
]);
const problemRules = {};
for (const [outcome, rows] of Object.entries(problems)) {
  for (const [key, tokenName, reason] of rows) {
    const reasonRule = `_${key}_reason`;
    const pendingRule = `_${key}_pending`;
    const repairable = repairableAfterNul.has(key);
    problemRules[reasonRule] = ($) => alias($[tokenName], $[reason]);
    if (repairable)
      problemRules[pendingRule] = ($) => seq($[reasonRule], $._pending_legacy);
    problemRules[`_${key}_outcome`] = ($) =>
      choice(
        alias($[reasonRule], $[outcome]),
        ...(repairable ? [alias($[pendingRule], $.incomplete_syntax)] : []),
      );
  }
}

function issue($, key) {
  return field("issue", alias($[`_${key}_outcome`], $.syntax_issue));
}

const referenceNameText = /[A-Za-z0-9_.+/-]+/;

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

function joinedText($, part, join) {
  const continuation = seq(
    alias(join, $.line_continuation),
    repeat($.line_continuation),
  );
  return prec.right(seq(part, repeat(seq(optional(continuation), part))));
}

function quotedOpen($, prefix, kind) {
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
  const invalidName = quoted ? "bad_quoted_name" : "bad_word_name";
  const end = quoted ? "ref_at_quote" : "ref_at_word";
  return seq(
    quoted
      ? choice(
          quotedOpen($, $._variable_prefix),
          quotedOpen($, $._environment_prefix, "ENV"),
          quotedOpen($, $._cache_prefix, "CACHE"),
          issue($, "quoted_unknown_ref"),
        )
      : choice(
          field(
            "open",
            seq(
              alias($._reference_dollar, "$"),
              optional(choice("ENV", "CACHE")),
              "{",
            ),
          ),
          issue($, "unknown_ref"),
        ),
    repeat(
      choice(
        field(
          "name",
          choice(
            quoted ? alias($._quoted_name, $.variable_name) : $.variable_name,
            alias(quoted ? $._newline : $._make_name_dollar, $.variable_name),
            alias(nested, $.variable_reference),
            $.escape_sequence,
          ),
        ),
        ...inputIssues($),
        alias($._escape_prefix, $.escape_prefix),
        ...(quoted
          ? [$.line_continuation, issue($, "name_cr_at_eof")]
          : [issue($, "bad_continuation")]),
        issue($, invalidName),
        issue($, "escape_at_nul"),
        issue($, "bad_escape"),
        issue($, "escape_at_eof"),
      ),
    ),
    choice(
      field("close", "}"),
      $._interrupted_reference,
      issue($, end),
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
  return kind === "quoted"
    ? joinedText($, part, $._text_join)
    : prec.right(repeat1(part));
}

function argumentParts($, kind) {
  const quoted = kind !== "unquoted";
  const allowsLegacyNul = kind !== "quoted";
  const text = choice(
    alias($[`${kind}_text`], $.argument_text),
    alias(quoted ? $.quoted_reference : $.word_reference, $.variable_reference),
    $.escape_sequence,
    alias($._escape_prefix, $.escape_prefix),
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

function blockCall($, name) {
  return seq(
    field("name", alias(name, $.identifier)),
    repeat($._space),
    parentheses($),
  );
}

function invocation($, word) {
  return alias($[`${word}_call`], $.command_invocation);
}

function item($, inBody) {
  const call = $.command_invocation;
  return choice(
    $._space,
    $._newline,
    $._line_comment,
    seq($.bracket_comment, $._line_end),
    seq(inBody ? field("body", call) : call, $._line_end),
    ...blocks.map(([, node]) =>
      inBody ? field("body", $[node]) : alias($[node], $[node]),
    ),
    seq(issue($, "stray_block"), $._line_end),
    seq(issue($, "late_branch"), $._line_end),
    seq($._isolated_input, repeat1(choice(...inputIssues($)))),
    issue($, "stray"),
  );
}

function clause($, word) {
  return seq(
    field("open", invocation($, word)),
    $._line_end,
    repeat($._body_item),
  );
}

const keywordRules = Object.fromEntries(
  keywords.map((word) => [
    `${word}_call`,
    ($) => blockCall($, $[`_kw_${word}`]),
  ]),
);
const blockRules = Object.fromEntries(
  blocks.map(([word, node]) => [
    node,
    ($) => {
      const end = `end${word}`;
      return seq(
        clause($, word),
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
    $.bracket_open,
    $.bracket_comment_open,
    $.bracket_content,
    $.bracket_close,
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
    $._escape_prefix,
    $._unicode_escape,
    $._adjacent_bracket,
    $._adjacent_argument,
    $._word_end,
    $._single_bracket,
    $._legacy_start,
    $._word_ref_end,
    $._quote_ref_end,
    $._bad_word_name,
    $._bad_quoted_name,
    $._reference_dollar,
    $._variable_prefix,
    $._environment_prefix,
    $._cache_prefix,
    $._unknown_prefix,
    $._text_join,
    $._name_join,
    $._kind_join,
    $._last_slash,
    $._bad_continuation,
    $._eof_boundary,
    $._next_token,
    $._no_open,
    ...keywords.map((word) => $[`_kw_${word}`]),
    $._block_boundary,
    $._block_eof,
    $._orphan_name,
    $._late_branch_name,
    $._bad_command_word,
    $._unfinished_name_start,
    $._isolated_input,
    $._name_cr_at_eof,
    $._pending_legacy,
    $._interrupted_reference,
    $._bad_legacy_quote,
    $._recovery,
  ],
  rules: {
    source_file: ($) => repeat($._item),
    _invalid_nul: ($) => seq($._invalid_nul_start, $._nul),
    _literal_nul: ($) => seq($._literal_nul_start, $._nul),
    _item: ($) => item($, false),
    _body_item: ($) => item($, true),

    _stray_block_call: ($) => invocation($, "orphan"),
    orphan_call: ($) => blockCall($, $._orphan_name),
    _late_branch_call: ($) => invocation($, "late"),
    late_call: ($) => blockCall($, $._late_branch_name),
    ...keywordRules,
    ...blockRules,
    elseif_clause: ($) => clause($, "elseif"),
    else_clause: ($) => clause($, "else"),
    _line_end: ($) =>
      seq(
        repeat(choice($._space, $.bracket_comment)),
        optional($._line_comment),
        choice($._newline, $._eof_boundary, issue($, "line_end")),
      ),
    command_invocation: ($) =>
      seq(
        field("name", choice($.identifier, $._unfinished_name)),
        repeat($._space),
        choice(
          parentheses($),
          issue($, "open_at_eof"),
          issue($, "open_before_token"),
        ),
      ),
    _argument_item: ($) =>
      choice(
        $._space,
        $._newline,
        $._line_comment,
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
        $._unseparated_item,
      ),
    _unseparated_item: ($) =>
      choice(
        seq(
          choice($.bracket_comment, field("argument", $.bracket_argument)),
          issue($, "after_bracket"),
        ),
        seq(
          field(
            "argument",
            choice($.quoted_argument, $.parenthesized_arguments),
          ),
          issue($, "before_bracket"),
        ),
      ),
    parenthesized_arguments: parentheses,
    _line_comment: ($) => seq($.line_comment, $._comment_end),
    line_comment: ($) =>
      seq(
        alias($._line_mark, "#"),
        repeat(choice($.comment_text, issue($, "invalid_bytes"))),
      ),
    identifier: () => /[A-Za-z_][A-Za-z_0-9]*/,
    _unfinished_name: ($) => seq($._unfinished_name_start, $.identifier),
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
    _name_text: () => referenceNameText,
    variable_name: ($) =>
      prec.right(repeat1(choice($._name_text, $._literal_dollar))),
    _quoted_name: ($) =>
      joinedText($, choice($._name_text, $._literal_dollar), $._name_join),
    _reference_kind: ($) => joinedText($, $._name_text, $._kind_join),
    _quoted_unknown_reference: ($) =>
      seq(
        $._unknown_prefix,
        repeat(choice($._name_text, $.line_continuation)),
        $._unknown_open,
      ),
    _unknown_open: () => /\{/,
    _unknown_reference: () => token(seq("$", referenceNameText, "{")),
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
        seq($._bad_command_word, $.unquoted_argument),
      ),
    ...problemRules,
  },
});
