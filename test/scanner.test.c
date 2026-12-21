#include "../src/tree_sitter/parser.h"
#include <assert.h>

typedef struct {
  TSLexer lexer;
  const char *input;
  size_t length;
  size_t position;
  size_t end;
  size_t width;
} TestLexer;

static void seek(TestLexer *test, size_t position) {
  const unsigned char *input = (const unsigned char *)test->input;
  test->position = position;
  test->width = 1;
  test->lexer.lookahead = position < test->length ? input[position] : 0;
  // Three bytes encode a character up to U+FFFF, also a lone surrogate.
  if (
    test->lexer.lookahead >= 0xe0 &&
    test->lexer.lookahead < 0xf0 &&
    position + 3 <= test->length
  ) {
    test->lexer.lookahead = (input[position] & 0x0f) << 12 |
      (input[position + 1] & 0x3f) << 6 |
      (input[position + 2] & 0x3f);
    test->width = 3;
  }
}

static void mock_advance(TSLexer *lexer, bool skip) {
  (void)skip;
  TestLexer *test = (TestLexer *)lexer;
  seek(test, test->position + test->width);
}

static void mock_mark_end(TSLexer *lexer) {
  TestLexer *test = (TestLexer *)lexer;
  test->end = test->position;
}

static bool mock_eof(const TSLexer *lexer) {
  const TestLexer *test = (const TestLexer *)lexer;
  return test->position == test->length;
}

static TestLexer test_lexer(const char *input, size_t length) {
  TestLexer test = {
    .lexer =
      {.advance = mock_advance, .mark_end = mock_mark_end, .eof = mock_eof},
    .input = input,
    .length = length,
  };
  seek(&test, 0);
  return test;
}

#include "../src/scanner.c"

static void scanner_state_round_trips(void) {
  Scanner *scanner = tree_sitter_cmake_external_scanner_create();
  char buffer[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  scanner->equals = 1025;
  scanner->word = AFTER_NUL;
  unsigned length =
    tree_sitter_cmake_external_scanner_serialize(scanner, buffer);
  assert(length <= sizeof(buffer));
  tree_sitter_cmake_external_scanner_deserialize(scanner, NULL, 0);
  assert(scanner->equals == 0 && scanner->word == PLAIN_WORD);
  tree_sitter_cmake_external_scanner_deserialize(scanner, buffer, length);
  assert(scanner->equals == 1025 && scanner->word == AFTER_NUL);
  tree_sitter_cmake_external_scanner_destroy(scanner);
}

static void repeated_nuls_look_ahead_once_per_word(void) {
  const char input[] = "\0x\0y)";
  TestLexer test = test_lexer(input, sizeof(input) - 1);
  Scanner scanner = {0};
  bool valid[TOKEN_COUNT] = {
    [INVALID_NUL_START] = true,
    [LITERAL_NUL_START] = true
  };
  assert(tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid));
  assert(test.lexer.result_symbol == INVALID_NUL_START);
  assert(test.position == 4 && test.end == 0);
  seek(&test, 2);
  assert(tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid));
  assert(test.lexer.result_symbol == INVALID_NUL_START);
  assert(test.position == 2 && test.end == 2);
}

static void nested_references_share_quote_lookahead(void) {
  const struct {
    const char *input;
    size_t position;
    enum Token token;
  } cases[] = {
    {"\"ab\"", 3, INTERRUPTED_REFERENCE},
    {"\"a#\"", 2, WORD_REF_END},
    {"\"abc", 4, WORD_REF_END},
  };
  const bool valid[TOKEN_COUNT] = {
    [WORD_REF_END] = true,
    [INTERRUPTED_REFERENCE] = true
  };
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
    Scanner scanner = {0};
    TestLexer test = test_lexer(cases[i].input, strlen(cases[i].input));
    for (int depth = 0; depth < 2; ++depth) {
      seek(&test, 0);
      assert(
        tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid)
      );
      assert(test.lexer.result_symbol == cases[i].token);
      assert(test.end == 0);
      assert(test.position == (depth == 0 ? cases[i].position : 0));
    }
  }
}

static void completed_items_keep_their_lookahead(void) {
  const struct {
    const char *input;
    bool valid[TOKEN_COUNT];
    bool found;
    enum Token token;
    size_t end;
  } cases[] = {
    {"$ENV{name}", {[REFERENCE_DOLLAR] = true}, true, REFERENCE_DOLLAR, 1},
    {"$CACHE", {[REFERENCE_DOLLAR] = true}, false, 0, 0},
    {"$E\\\nNV{name}",
      {[REFERENCE_DOLLAR] = true,
        [VARIABLE_PREFIX] = true,
        [ENVIRONMENT_PREFIX] = true},
      true,
      ENVIRONMENT_PREFIX,
      1},
    {"\n", {[COMMENT_END] = true}, true, COMMENT_END, 0},
    {"x\n", {[COMMENT_END] = true}, false, 0, 0},
    {"\xed\xa0\x80\n", {[COMMENT_END] = true}, false, 0, 0},
    {"else (", {[KW_ELSE] = true, [BLOCK_BOUNDARY] = true}, true, KW_ELSE, 4},
    {"p(", {[KW_ELSE] = true, [BLOCK_BOUNDARY] = true}, false, 0, 0},
  };
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
    Scanner scanner = {0};
    TestLexer test = test_lexer(cases[i].input, strlen(cases[i].input));
    assert(
      tree_sitter_cmake_external_scanner_scan(
        &scanner,
        &test.lexer,
        cases[i].valid
      ) == cases[i].found
    );
    if (!cases[i].found) continue;
    assert(test.lexer.result_symbol == cases[i].token);
    assert(test.end == cases[i].end);
  }
}

int main(void) {
  scanner_state_round_trips();
  repeated_nuls_look_ahead_once_per_word();
  nested_references_share_quote_lookahead();
  completed_items_keep_their_lookahead();
  Scanner scanner = {0};
  TestLexer test = test_lexer("m\n", 2);
  bool valid[TOKEN_COUNT] = {[NEXT_TOKEN] = true};
  assert(tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid));
  assert(test.lexer.result_symbol == NEXT_TOKEN);
  seek(&test, 1);
  assert(
    !tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid)
  );
  return 0;
}
