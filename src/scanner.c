#include "tree_sitter/parser.h"
#include "tree_sitter/alloc.h"
#include "tokens.h"
#include <stdint.h>
#include <string.h>

typedef struct {
  uint32_t equals;
  uint32_t depth[BLOCK_KINDS];
  enum {
    PLAIN_WORD,
    NO_LEGACY_SUFFIX,
    LEGACY_WORD,
    IN_MAKE_NAME,
    AT_LEGACY_DELIMITER,
    WHOLE_NAME,
    UNFINISHED_WORD,
    REPAIRABLE_WORD,
    NAME_AT_EOF,
    AFTER_NUL
  } word;
} Scanner;

static void advance(TSLexer *lexer) {
  lexer->advance(lexer, false);
}

static void advance_while(TSLexer *lexer, bool (*matches)(int32_t)) {
  while (!lexer->eof(lexer) && matches(lexer->lookahead)) advance(lexer);
}

static bool emit(TSLexer *lexer, enum Token token) {
  lexer->result_symbol = token;
  return true;
}

static bool emit_before_character(TSLexer *lexer, enum Token token) {
  lexer->mark_end(lexer);
  if (lexer->lookahead >= 0x80) advance(lexer);
  return emit(lexer, token);
}

static uint32_t equals_count(TSLexer *lexer) {
  uint32_t count = 0;
  while (lexer->lookahead == '=') {
    advance(lexer);
    ++count;
  }
  return count;
}

static bool high_surrogate(int32_t c) {
  return c >= 0xd800 && c <= 0xdbff;
}

static bool bad_encoding(int32_t c) {
  return c < 0 || (c >= 0xd800 && c <= 0xdfff);
}

static bool invalid_input(int32_t c) {
  return c == 0 || bad_encoding(c);
}

static bool unicode(int32_t c) {
  return c >= 0x80 && !bad_encoding(c);
}

static bool take_character(TSLexer *lexer) {
  int32_t c = lexer->lookahead;
  advance(lexer);
  if (!high_surrogate(c)) return !bad_encoding(c);
  if (lexer->lookahead < 0xdc00 || lexer->lookahead > 0xdfff) return false;
  advance(lexer);
  return true;
}

static bool take_pair(TSLexer *lexer) {
  lexer->mark_end(lexer);
  return take_character(lexer);
}

static bool scan_invalid_bytes(TSLexer *lexer) {
  while (!lexer->eof(lexer) && bad_encoding(lexer->lookahead)) {
    if (!high_surrogate(lexer->lookahead)) advance(lexer);
    else if (take_pair(lexer)) return emit(lexer, INVALID_BYTES);
  }
  return emit_before_character(lexer, INVALID_BYTES);
}

static bool scan_bracket_body(Scanner *scanner, TSLexer *lexer) {
  bool content = false;
  do {
    if (high_surrogate(lexer->lookahead)) {
      if (!take_pair(lexer)) {
        if (content) return emit(lexer, BRACKET_CONTENT);
        return scan_invalid_bytes(lexer);
      }
    } else if (lexer->lookahead == ']') {
      lexer->mark_end(lexer);
      advance(lexer);
      uint32_t equals = equals_count(lexer);
      if (equals == scanner->equals && lexer->lookahead == ']') {
        if (content) return emit(lexer, BRACKET_CONTENT);
        advance(lexer);
        lexer->mark_end(lexer);
        scanner->equals = 0;
        return emit(lexer, BRACKET_CLOSE);
      }
    } else {
      advance(lexer);
    }
    content = true;
  } while (
    !lexer->eof(lexer) &&
    (!invalid_input(lexer->lookahead) || high_surrogate(lexer->lookahead))
  );
  return emit_before_character(lexer, BRACKET_CONTENT);
}

static bool scan_line_text(TSLexer *lexer) {
  bool content = false;
  while (
    !lexer->eof(lexer) &&
    lexer->lookahead != '\n' &&
    (!bad_encoding(lexer->lookahead) || high_surrogate(lexer->lookahead))
  ) {
    if (high_surrogate(lexer->lookahead)) {
      if (!take_pair(lexer)) {
        if (content) return emit(lexer, COMMENT_TEXT);
        return scan_invalid_bytes(lexer);
      }
    } else if (lexer->lookahead == '\r') {
      lexer->mark_end(lexer);
      advance(lexer);
      if (lexer->lookahead == '\n')
        return emit(lexer, content ? COMMENT_TEXT : COMMENT_END);
    } else {
      advance(lexer);
    }
    content = true;
  }
  return emit_before_character(lexer, content ? COMMENT_TEXT : COMMENT_END);
}

static bool horizontal_space(int32_t c) {
  return c == ' ' || c == '\t' || c == '\r';
}

static bool word_boundary(int32_t c) {
  return horizontal_space(c) ||
    c == '\n' ||
    c == '#' ||
    c == '(' ||
    c == ')' ||
    c == '"';
}

static bool identifier_start(int32_t c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}

static bool identifier_character(int32_t c) {
  return identifier_start(c) || (c >= '0' && c <= '9');
}

static bool reference_tag_character(int32_t c) {
  return identifier_character(c) ||
    c == '.' ||
    c == '+' ||
    c == '/' ||
    c == '-';
}

static bool consume_newline(TSLexer *lexer) {
  if (lexer->lookahead == '\r') advance(lexer);
  if (lexer->lookahead != '\n') return false;
  advance(lexer);
  return true;
}

static enum Token read_reference_prefix(TSLexer *lexer, bool quoted) {
  char name[sizeof("CACHE") + 1] = {0};
  size_t length = 0;
  for (;;) {
    if (reference_tag_character(lexer->lookahead)) {
      if (length < sizeof(name) - 1) name[length++] = (char)lexer->lookahead;
      advance(lexer);
    } else if (quoted && lexer->lookahead == '\\') {
      advance(lexer);
      if (!consume_newline(lexer)) return TOKEN_COUNT;
    } else {
      break;
    }
  }
  if (lexer->lookahead != '{') return TOKEN_COUNT;
  if (length == 0) return VARIABLE_PREFIX;
  if (strcmp(name, "ENV") == 0) return ENVIRONMENT_PREFIX;
  if (strcmp(name, "CACHE") == 0) return CACHE_PREFIX;
  return UNKNOWN_PREFIX;
}

static bool scan_reference_prefix(TSLexer *lexer, const bool *valid) {
  bool quoted = valid[VARIABLE_PREFIX];
  enum Token token = read_reference_prefix(lexer, quoted);
  if (token == TOKEN_COUNT) return false;
  if (!quoted && token != UNKNOWN_PREFIX) token = REFERENCE_DOLLAR;
  return emit(lexer, token);
}

static bool continues_text(TSLexer *lexer, const bool *valid) {
  while (lexer->lookahead == '\\') {
    advance(lexer);
    if (!consume_newline(lexer)) return false;
  }
  const int32_t c = lexer->lookahead;
  if (c == '$') {
    advance(lexer);
    return read_reference_prefix(lexer, true) == TOKEN_COUNT;
  }
  if (valid[UNICODE_TEXT]) return c != '"' && c != 0 && take_character(lexer);
  return reference_tag_character(c) || consume_newline(lexer);
}

static bool
invalid_name_character(const Scanner *scanner, int32_t c, bool in_word) {
  if (scanner->word == IN_MAKE_NAME && (c == '(' || c == ')')) return true;
  return !invalid_input(c) &&
    !reference_tag_character(c) &&
    c != '$' &&
    c != '}' &&
    c != '\\' &&
    (in_word ? !word_boundary(c) : c != '"' && c != '\n');
}

static bool scan_invalid_name(Scanner *scanner, TSLexer *lexer, bool in_word) {
  bool content = false;
  do {
    int32_t c = lexer->lookahead;
    if (high_surrogate(c)) {
      if (!take_pair(lexer))
        return content ? emit(lexer, BAD_NAME) : scan_invalid_bytes(lexer);
    } else {
      if (scanner->word == IN_MAKE_NAME && c == ')')
        scanner->word = LEGACY_WORD;
      advance(lexer);
      if (c == '\r' && lexer->lookahead == '\n')
        return content && emit(lexer, BAD_NAME);
    }
    lexer->mark_end(lexer);
    if (c == '\r' && !content && lexer->eof(lexer))
      return emit(lexer, NAME_CR_AT_EOF);
    content = true;
  } while (
    !lexer->eof(lexer) &&
    (high_surrogate(lexer->lookahead) ||
      invalid_name_character(scanner, lexer->lookahead, in_word))
  );
  return emit_before_character(lexer, BAD_NAME);
}

static bool consume_make_reference(TSLexer *lexer) {
  if (lexer->lookahead != '(') return false;
  advance(lexer);
  advance_while(lexer, identifier_character);
  if (lexer->lookahead != ')') return false;
  advance(lexer);
  return true;
}

static bool has_legacy_marker(TSLexer *lexer) {
  bool quoted = false;
  while (!lexer->eof(lexer)) {
    int32_t c = lexer->lookahead;
    if (c == '"') {
      if (quoted) return true;
      quoted = true;
    } else if (word_boundary(c) && !(quoted && (c == ' ' || c == '\t'))) {
      return false;
    }
    advance(lexer);
    if (c == '\\') {
      if (lexer->eof(lexer) || lexer->lookahead == '\n') return false;
      advance(lexer);
    } else if (c == '$' && lexer->lookahead == '(') {
      if (!consume_make_reference(lexer)) return false;
      if (!quoted) return true;
    }
  }
  return false;
}

static bool continues_word(TSLexer *lexer) {
  if (lexer->eof(lexer)) return false;
  if (lexer->lookahead == '"') return has_legacy_marker(lexer);
  if (lexer->lookahead >= 0x80) {
    advance(lexer);
    return true;
  }
  if (lexer->lookahead != '\\') return !word_boundary(lexer->lookahead);
  advance(lexer);
  if (lexer->eof(lexer)) return false;
  if (lexer->lookahead == '\r') advance(lexer);
  return lexer->lookahead != '\n';
}

static bool legacy_at_nul(Scanner *scanner, TSLexer *lexer, bool in_word) {
  if (scanner->word == UNFINISHED_WORD) scanner->word = REPAIRABLE_WORD;
  if (in_word && scanner->word == PLAIN_WORD) {
    if (has_legacy_marker(lexer)) scanner->word = LEGACY_WORD;
    else if (lexer->eof(lexer)) scanner->word = REPAIRABLE_WORD;
    else scanner->word = NO_LEGACY_SUFFIX;
  }
  return scanner->word == LEGACY_WORD || scanner->word == AFTER_NUL;
}

static bool emit_legacy(Scanner *scanner, TSLexer *lexer, enum Token token) {
  if (scanner->word != AFTER_NUL) scanner->word = LEGACY_WORD;
  return emit(lexer, token);
}

static bool starts_legacy_quote(Scanner *scanner, TSLexer *lexer) {
  if (
    scanner->word == NO_LEGACY_SUFFIX ||
    scanner->word == UNFINISHED_WORD ||
    scanner->word == REPAIRABLE_WORD
  )
    return false;
  lexer->mark_end(lexer);
  if (has_legacy_marker(lexer)) return true;
  if (lexer->eof(lexer))
    scanner->word =
      scanner->word == AFTER_NUL ? REPAIRABLE_WORD : UNFINISHED_WORD;
  else scanner->word = NO_LEGACY_SUFFIX;
  return false;
}

static bool
scan_reference_quote(Scanner *scanner, TSLexer *lexer, bool in_word) {
  if (scanner->word == AT_LEGACY_DELIMITER)
    return emit(lexer, INTERRUPTED_REFERENCE);
  bool legacy = in_word ? starts_legacy_quote(scanner, lexer)
                        : scanner->word == LEGACY_WORD;
  if (!legacy) return emit(lexer, REFERENCE_END);
  scanner->word = AT_LEGACY_DELIMITER;
  return emit(lexer, INTERRUPTED_REFERENCE);
}

static bool scan_word_end(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  if (lexer->lookahead == '"') {
    if (scanner->word == AT_LEGACY_DELIMITER)
      return valid[LEGACY_START] && emit(lexer, LEGACY_START);
    if (starts_legacy_quote(scanner, lexer))
      return valid[LEGACY_START] && emit_legacy(scanner, lexer, LEGACY_START);
    if (scanner->word == UNFINISHED_WORD || scanner->word == REPAIRABLE_WORD)
      return emit(lexer, WORD_END);
  }
  scanner->word = PLAIN_WORD;
  return emit(lexer, WORD_END);
}

static bool literal_tail(const Scanner *scanner, const bool *valid) {
  return scanner->word == AFTER_NUL && valid[LITERAL_TAIL];
}

static bool scan_make(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  if (valid[MAKE_NAME_DOLLAR]) {
    bool closed = consume_make_reference(lexer);
    if (!closed && !lexer->eof(lexer)) return false;
    scanner->word = closed ? IN_MAKE_NAME : REPAIRABLE_WORD;
    return emit(lexer, MAKE_NAME_DOLLAR);
  }
  if (valid[MAKE_REFERENCE] && consume_make_reference(lexer)) {
    lexer->mark_end(lexer);
    return emit_legacy(scanner, lexer, MAKE_REFERENCE);
  }
  return literal_tail(scanner, valid) && emit(lexer, LITERAL_TAIL);
}

static bool scan_dollar(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  advance(lexer);
  lexer->mark_end(lexer);
  if (
    literal_tail(scanner, valid) ||
    lexer->lookahead == '(' ||
    (valid[MAKE_NAME_DOLLAR] && lexer->eof(lexer))
  )
    return scan_make(scanner, lexer, valid);
  return scan_reference_prefix(lexer, valid);
}

static bool scan_nul(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  if (valid[NUL]) {
    do {
      advance(lexer);
    } while (!lexer->eof(lexer) && lexer->lookahead == 0);
    return emit(lexer, NUL);
  }
  lexer->mark_end(lexer);
  if (legacy_at_nul(scanner, lexer, valid[BAD_CONTINUATION])) {
    if (valid[REFERENCE_END]) {
      scanner->word = LEGACY_WORD;
      return emit(lexer, REFERENCE_END);
    }
    if (valid[LITERAL_NUL_START]) {
      scanner->word = AFTER_NUL;
      return emit(lexer, LITERAL_NUL_START);
    }
  }
  return emit(lexer, INVALID_NUL_START);
}

static bool scan_slash(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  lexer->mark_end(lexer);
  advance(lexer);
  bool carriage_return = lexer->lookahead == '\r';
  if (valid[TEXT_END] && (carriage_return || lexer->lookahead == '\n')) {
    return consume_newline(lexer) &&
      !continues_text(lexer, valid) &&
      emit(lexer, TEXT_END);
  }
  lexer->mark_end(lexer);
  if (lexer->eof(lexer)) return valid[LAST_SLASH] && emit(lexer, LAST_SLASH);
  bool literal = literal_tail(scanner, valid);
  if (lexer->lookahead < 0 || lexer->lookahead >= 0x80) {
    if (!take_character(lexer) || valid[BAD_NAME])
      return valid[ESCAPE_PREFIX] && emit(lexer, ESCAPE_PREFIX);
    lexer->mark_end(lexer);
    if (literal) return emit(lexer, LITERAL_TAIL);
    return valid[UNICODE_ESCAPE] && emit(lexer, UNICODE_ESCAPE);
  }
  if (!literal && lexer->lookahead == 0) {
    if (
      valid[SLASH_BEFORE_NUL] &&
      legacy_at_nul(scanner, lexer, valid[BAD_CONTINUATION])
    )
      return emit(lexer, SLASH_BEFORE_NUL);
    return valid[ESCAPE_PREFIX] && emit(lexer, ESCAPE_PREFIX);
  }
  if (consume_newline(lexer))
    return valid[BAD_CONTINUATION] && emit(lexer, BAD_CONTINUATION);
  if (!literal) return false;
  if (!carriage_return) advance(lexer);
  lexer->mark_end(lexer);
  return emit(lexer, LITERAL_TAIL);
}

static bool emit_bracket_open(
  Scanner *scanner,
  TSLexer *lexer,
  uint32_t equals,
  enum Token token
) {
  advance(lexer);
  lexer->mark_end(lexer);
  scanner->equals = equals;
  return emit(lexer, token);
}

static bool scan_comment(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  advance(lexer);
  lexer->mark_end(lexer);
  if (lexer->lookahead == '[') {
    advance(lexer);
    uint32_t equals = equals_count(lexer);
    if (lexer->lookahead == '[')
      return valid[BRACKET_COMMENT_OPEN] &&
        emit_bracket_open(scanner, lexer, equals, BRACKET_COMMENT_OPEN);
  }
  return emit(lexer, LINE_MARK);
}

static bool scan_bracket(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  lexer->mark_end(lexer);
  advance(lexer);
  uint32_t equals = equals_count(lexer);
  if (lexer->lookahead == '[') {
    if (valid[ADJACENT_BRACKET]) return emit(lexer, ADJACENT_BRACKET);
    return valid[BRACKET_OPEN] &&
      emit_bracket_open(scanner, lexer, equals, BRACKET_OPEN);
  }
  if (
    equals > 0 &&
    valid[SINGLE_BRACKET] &&
    (lexer->eof(lexer) ||
      (word_boundary(lexer->lookahead) &&
        (lexer->lookahead != '"' || !has_legacy_marker(lexer))))
  )
    return emit(lexer, SINGLE_BRACKET);
  return valid[BAD_COMMAND_WORD] && emit(lexer, BAD_COMMAND_WORD);
}

static void leave_current_block(Scanner *scanner, const bool *valid) {
  for (unsigned i = 0; i < BLOCK_KINDS; ++i) {
    if (valid[closing_tokens[i]] && scanner->depth[i] > 0) {
      --scanner->depth[i];
      return;
    }
  }
}

static bool scan_keyword(
  Scanner *scanner,
  TSLexer *lexer,
  const bool *valid,
  const char *name
) {
  const size_t count = sizeof(keywords) / sizeof(keywords[0]);
  size_t i = 0;
  while (i < count && strcmp(keywords[i].word, name) != 0) ++i;
  if (i == count) return false;
  enum Token token = keywords[i].token;
  unsigned kind = keywords[i].kind;
  enum Role role = keywords[i].role;
  if (!valid[token]) {
    if (role == OPEN_BLOCK) return false;
    bool ends_input = lexer->eof(lexer);
    if (!scanner->depth[kind]) token = ORPHAN_NAME;
    else if (role == BRANCH && valid[closing_tokens[kind]])
      token = LATE_BRANCH_NAME;
    else if (ends_input || scanner->word == UNFINISHED_WORD) token = BLOCK_EOF;
    else token = BLOCK_BOUNDARY;
    if (!valid[token]) return false;
    if (token == BLOCK_EOF || token == BLOCK_BOUNDARY) {
      leave_current_block(scanner, valid);
      return emit(lexer, token);
    }
    if (ends_input) scanner->word = NAME_AT_EOF;
  }
  lexer->mark_end(lexer);
  if (role == OPEN_BLOCK) ++scanner->depth[kind];
  else if (token == closing_tokens[kind]) leave_current_block(scanner, valid);
  return emit(lexer, token);
}

static bool
scan_command_name(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  char name[LONGEST_KEYWORD + 2] = {0};
  size_t length = 0;
  lexer->mark_end(lexer);
  while (identifier_character(lexer->lookahead)) {
    int32_t c = lexer->lookahead;
    if (length < sizeof(name) - 1)
      name[length++] = (char)(c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c);
    advance(lexer);
  }
  if (scanner->word != WHOLE_NAME && scanner->word != UNFINISHED_WORD) {
    int32_t next = lexer->lookahead;
    if (continues_word(lexer))
      return valid[BAD_COMMAND_WORD] && emit(lexer, BAD_COMMAND_WORD);
    if (!valid[NEXT_CALL] && (next == '"' || next == '\\')) {
      scanner->word = lexer->eof(lexer) ? UNFINISHED_WORD : WHOLE_NAME;
      return valid[CHECKED_NAME] && emit(lexer, CHECKED_NAME);
    }
  }
  if (valid[NEXT_CALL]) return emit(lexer, NEXT_CALL);
  return scan_keyword(scanner, lexer, valid, name);
}

static bool scan_eof(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  if (valid[COMMENT_END]) return emit(lexer, COMMENT_END);
  if (valid[WORD_END]) return scan_word_end(scanner, lexer, valid);
  if (valid[BLOCK_EOF]) {
    leave_current_block(scanner, valid);
    return emit(lexer, BLOCK_EOF);
  }
  if (!valid[EOF_BOUNDARY]) return false;
  if (scanner->word != NAME_AT_EOF) scanner->word = PLAIN_WORD;
  return emit(lexer, EOF_BOUNDARY);
}

static bool
scan_input_boundary(Scanner *scanner, TSLexer *lexer, const bool *valid) {
  enum Token word = valid[NO_OPEN] ? NO_OPEN : BAD_COMMAND_WORD;
  lexer->mark_end(lexer);
  while (!lexer->eof(lexer) && invalid_input(lexer->lookahead)) {
    if (!high_surrogate(lexer->lookahead)) advance(lexer);
    else if (take_character(lexer)) return emit(lexer, word);
  }
  if (continues_word(lexer)) return emit(lexer, word);
  if (lexer->eof(lexer)) scanner->word = UNFINISHED_WORD;
  return emit(lexer, ISOLATED_INPUT);
}

void *tree_sitter_cmake_external_scanner_create(void) {
  return ts_calloc(1, sizeof(Scanner));
}
void tree_sitter_cmake_external_scanner_destroy(void *payload) {
  ts_free(payload);
}
unsigned
tree_sitter_cmake_external_scanner_serialize(void *payload, char *buffer) {
  static const Scanner initial;
  const Scanner *scanner = payload;
  if (scanner == NULL || memcmp(scanner, &initial, sizeof(initial)) == 0)
    return 0;
  memcpy(buffer, scanner, sizeof(*scanner));
  return sizeof(*scanner);
}
void tree_sitter_cmake_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  Scanner *scanner = payload;
  if (scanner == NULL) return;
  if (length == sizeof(*scanner)) memcpy(scanner, buffer, length);
  else memset(scanner, 0, sizeof(*scanner));
}
bool tree_sitter_cmake_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  Scanner *scanner = payload;
  if (scanner == NULL || valid[RECOVERY]) return false;
  if (
    valid[REPAIRABLE] &&
    (scanner->word == REPAIRABLE_WORD || scanner->word == NAME_AT_EOF)
  )
    return emit(lexer, REPAIRABLE);
  if (lexer->eof(lexer)) return scan_eof(scanner, lexer, valid);
  int32_t c = lexer->lookahead;
  if (valid[ISOLATED_INPUT] && !valid[INVALID_BYTES] && invalid_input(c))
    return scan_input_boundary(scanner, lexer, valid);
  if (valid[ADJACENT_ARGUMENT] && (!word_boundary(c) || c == '"'))
    return emit_before_character(lexer, ADJACENT_ARGUMENT);
  if (valid[INVALID_BYTES] && bad_encoding(c) && !high_surrogate(c))
    return scan_invalid_bytes(lexer);
  if (valid[COMMENT_END])
    return scan_line_text(lexer) && valid[lexer->result_symbol];
  if (c == 0 && (valid[NUL] || valid[INVALID_NUL_START]))
    return scan_nul(scanner, lexer, valid);
  if (valid[BRACKET_CLOSE]) return scan_bracket_body(scanner, lexer);
  bool in_word = valid[BAD_CONTINUATION];
  if (
    valid[BAD_NAME] &&
    (high_surrogate(c) || invalid_name_character(scanner, c, in_word))
  )
    return scan_invalid_name(scanner, lexer, in_word);
  if (high_surrogate(c) && (valid[INVALID_BYTES] || valid[UNICODE_TEXT])) {
    if (take_pair(lexer))
      return valid[UNICODE_TEXT] && emit_before_character(lexer, UNICODE_TEXT);
    return valid[INVALID_BYTES] && scan_invalid_bytes(lexer);
  }
  if (c == '"') {
    if (valid[BAD_LEGACY_QUOTE] && scanner->word == AT_LEGACY_DELIMITER) {
      advance(lexer);
      scanner->word = LEGACY_WORD;
      return emit(lexer, BAD_LEGACY_QUOTE);
    }
    if (valid[INTERRUPTED_REFERENCE])
      return scan_reference_quote(scanner, lexer, in_word);
  }
  if (valid[REFERENCE_END] && in_word && word_boundary(c))
    return emit(lexer, REFERENCE_END);
  if (valid[WORD_END] && word_boundary(c))
    return scan_word_end(scanner, lexer, valid);
  if (valid[UNICODE_TEXT] && unicode(c)) {
    advance_while(lexer, unicode);
    return emit_before_character(lexer, UNICODE_TEXT);
  }
  if (c == '$' && (valid[VARIABLE_PREFIX] || valid[REFERENCE_DOLLAR]))
    return scan_dollar(scanner, lexer, valid);
  if (c == '\\' && (valid[LAST_SLASH] || valid[TEXT_END]))
    return scan_slash(scanner, lexer, valid);
  if (c == '\r' && valid[NO_OPEN]) {
    lexer->mark_end(lexer);
    advance(lexer);
    return lexer->lookahead == '\n' && emit(lexer, NO_OPEN);
  }
  if (horizontal_space(c)) return false;
  if (valid[NO_OPEN] && c != '(') {
    if (scanner->word == WHOLE_NAME) scanner->word = PLAIN_WORD;
    return emit_before_character(lexer, NO_OPEN);
  }
  if (c == '#' && valid[LINE_MARK]) return scan_comment(scanner, lexer, valid);
  if (c == '[' && (valid[BRACKET_OPEN] || valid[SINGLE_BRACKET]))
    return scan_bracket(scanner, lexer, valid);
  if (
    identifier_start(c) &&
    (valid[BAD_COMMAND_WORD] || valid[BLOCK_BOUNDARY] || valid[NEXT_CALL])
  )
    return scan_command_name(scanner, lexer, valid);
  if (valid[BAD_COMMAND_WORD] && !word_boundary(c))
    return emit_before_character(lexer, BAD_COMMAND_WORD);
  return false;
}
