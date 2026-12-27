(command_invocation
  name: (identifier) @function.call)

(argument_text) @string

(bracket_argument
  (bracket_content) @string)

(command_invocation
  [
    "("
    ")"
  ] @punctuation.bracket)

(parenthesized_arguments
  [
    "("
    ")"
  ] @punctuation.bracket)

[
  "$"
  "ENV"
  "CACHE"
  "{"
  "}"
] @punctuation.special

"\"" @punctuation.delimiter

(bracket_open
  [
    "["
    (bracket_level)
  ] @punctuation.delimiter)

(bracket_argument
  (bracket_close
    [
      "]"
      (bracket_level)
    ] @punctuation.delimiter))

(variable_name) @variable

[
  (escape_identity)
  (escape_encoded)
  (escape_semicolon)
  (escape_prefix)
] @string.escape

(quoted_argument
  (line_continuation) @punctuation.special)

(variable_reference
  (line_continuation) @punctuation.special)

(unsupported_reference
  (_) @punctuation.special)

(line_comment
  [
    "#"
    (comment_text)
  ] @comment)

(bracket_comment_open
  [
    "#"
    "["
    (bracket_level)
  ] @comment)

(bracket_comment
  [
    (bracket_content) @comment
    (bracket_close
      [
        "]"
        (bracket_level)
      ] @comment)
  ])

(if_block
  open: (command_invocation
    name: (identifier) @keyword.conditional))

(if_block
  close: (command_invocation
    name: (identifier) @keyword.conditional))

(elseif_clause
  open: (command_invocation
    name: (identifier) @keyword.conditional))

(else_clause
  open: (command_invocation
    name: (identifier) @keyword.conditional))

(foreach_block
  open: (command_invocation
    name: (identifier) @keyword.repeat))

(foreach_block
  close: (command_invocation
    name: (identifier) @keyword.repeat))

(while_block
  open: (command_invocation
    name: (identifier) @keyword.repeat))

(while_block
  close: (command_invocation
    name: (identifier) @keyword.repeat))

(function_definition
  open: (command_invocation
    name: (identifier) @keyword.function))

(function_definition
  close: (command_invocation
    name: (identifier) @keyword.function))

(macro_definition
  open: (command_invocation
    name: (identifier) @keyword.function))

(macro_definition
  close: (command_invocation
    name: (identifier) @keyword.function))

(block
  open: (command_invocation
    name: (identifier) @keyword))

(block
  close: (command_invocation
    name: (identifier) @keyword))
