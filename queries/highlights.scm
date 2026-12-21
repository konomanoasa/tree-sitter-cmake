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

(bracket_argument
  [
    (bracket_open)
    (bracket_close)
  ] @punctuation.delimiter)

(continued_variable_open
  (reference_open_fragment) @punctuation.special)

(continued_environment_open
  (reference_open_fragment) @punctuation.special)

(continued_cache_open
  (reference_open_fragment) @punctuation.special)

(variable_name) @variable

[
  (escape_identity)
  (escape_encoded)
  (escape_semicolon)
] @string.escape

(quoted_continuation) @punctuation.special

(line_comment
  [
    "#"
    (comment_text)
  ] @comment)

(bracket_comment
  [
    (bracket_comment_open)
    (bracket_content)
    (bracket_close)
  ] @comment)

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
