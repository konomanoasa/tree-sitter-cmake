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

#ifdef TREE_SITTER_REUSE_ALLOCATOR
#include <stdlib.h>
void *(*ts_current_calloc)(size_t, size_t) = calloc;
void (*ts_current_free)(void *) = free;
#endif

#include "../src/scanner.c"

static void scanner_state_round_trips(void) {
  Scanner *scanner = tree_sitter_cmake_external_scanner_create();
  char buffer[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  assert(tree_sitter_cmake_external_scanner_serialize(scanner, buffer) == 0);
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
    [LITERAL_NUL_START] = true,
    [BAD_CONTINUATION] = true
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
    {"\"a#\"", 2, REFERENCE_END},
    {"\"abc", 4, REFERENCE_END},
  };
  const bool valid[TOKEN_COUNT] = {
    [REFERENCE_END] = true,
    [BAD_CONTINUATION] = true,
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

static void reference_lookahead_ends_the_token_after_the_dollar(void) {
  const struct {
    const char *input;
    enum Token token;
    size_t position;
  } cases[] = {
    {"$\\\n{x}", VARIABLE_PREFIX, 3},
    {"$E\\\nNV{name}", ENVIRONMENT_PREFIX, 6},
    {"$CA\\\r\nCHE{v}", CACHE_PREFIX, 9},
    {"$CACHEX\\\n{v}", UNKNOWN_PREFIX, 9},
    {"$(MAKE_VAR)", TOKEN_COUNT, 1},
    {"$E\\\rNV{v}", TOKEN_COUNT, 4},
    {"$E\\\nNV", TOKEN_COUNT, 6},
    {"$E\\ \nNV{n}", TOKEN_COUNT, 3},
  };
  const bool valid[TOKEN_COUNT] = {
    [VARIABLE_PREFIX] = true,
    [ENVIRONMENT_PREFIX] = true,
    [CACHE_PREFIX] = true,
    [UNKNOWN_PREFIX] = true,
  };
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
    Scanner scanner = {0};
    TestLexer test = test_lexer(cases[i].input, strlen(cases[i].input));
    bool found =
      tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid);
    assert(found == (cases[i].token != TOKEN_COUNT));
    assert(test.position == cases[i].position);
    if (found) {
      assert(test.lexer.result_symbol == cases[i].token);
      assert(test.end == 1);
    }
  }
}

static void a_text_ends_before_continuations_that_do_not_join_it(void) {
  const bool text[TOKEN_COUNT] =
    {[TEXT_END] = true, [LAST_SLASH] = true, [UNICODE_TEXT] = true};
  const bool name[TOKEN_COUNT] =
    {[TEXT_END] = true, [LAST_SLASH] = true, [BAD_NAME] = true};
  const bool kind[TOKEN_COUNT] = {[TEXT_END] = true};
  const struct {
    const char *input;
    const bool *valid;
    bool ends;
    size_t position;
  } cases[] = {
    {"\\\n\\\r\n$E\\\nNV", text, false, 11},
    {"\\\n\\\r\n$E\\\nNV{v}", text, true, 11},
    {"\\\n\"", text, true, 2},
    {"\\\r\n\\\nx", name, false, 5},
    {"\\\n\r\nx", name, false, 4},
    {"\\\r\n\\\n@", name, true, 5},
    {"\\\n\\\nNV{v}", kind, false, 4},
    {"\\\n\\\n{v}", kind, true, 4},
    {"\\", kind, false, 1},
  };
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
    Scanner scanner = {0};
    TestLexer test = test_lexer(cases[i].input, strlen(cases[i].input));
    bool found = tree_sitter_cmake_external_scanner_scan(
      &scanner,
      &test.lexer,
      cases[i].valid
    );
    assert(found == cases[i].ends);
    assert(test.position == cases[i].position);
    if (found) assert(test.lexer.result_symbol == TEXT_END && test.end == 0);
  }
}

static void unquoted_continuations_consume_only_the_backslash(void) {
  const bool valid[TOKEN_COUNT] = {
    [LAST_SLASH] = true,
    [BAD_CONTINUATION] = true
  };
  const struct {
    const char *input;
    size_t position;
  } cases[] = {{"\\\nnext", 2}, {"\\\r\nnext", 3}};
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
    Scanner scanner = {0};
    TestLexer test = test_lexer(cases[i].input, strlen(cases[i].input));
    assert(
      tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid)
    );
    assert(test.lexer.result_symbol == BAD_CONTINUATION);
    assert(test.position == cases[i].position);
    assert(test.end == 1);
  }
}

static void bracket_lookahead_preserves_the_level_and_delimiter_edges(void) {
  Scanner scanner = {0};
  const bool argument[TOKEN_COUNT] = {[BRACKET_START] = true};
  const bool comment[TOKEN_COUNT] = {
    [LINE_MARK] = true,
    [BRACKET_COMMENT_MARK] = true
  };
  const bool close[TOKEN_COUNT] = {[BRACKET_CLOSE] = true};
  TestLexer test = test_lexer("[==[", 4);
  assert(
    tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, argument)
  );
  assert(test.lexer.result_symbol == BRACKET_START && test.end == 0);
  assert(scanner.equals == 2);
  test = test_lexer("]==]", 4);
  assert(tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, close));
  assert(test.lexer.result_symbol == BRACKET_CLOSE && test.end == 1);
  assert(scanner.equals == 0);
  test = test_lexer("#[=x", 4);
  assert(
    tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, comment)
  );
  assert(test.lexer.result_symbol == LINE_MARK && test.end == 1);
  assert(scanner.equals == 0);
  test = test_lexer("#[=[", 4);
  assert(
    tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, comment)
  );
  assert(test.lexer.result_symbol == BRACKET_COMMENT_MARK && test.end == 1);
  assert(scanner.equals == 1);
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
  reference_lookahead_ends_the_token_after_the_dollar();
  a_text_ends_before_continuations_that_do_not_join_it();
  unquoted_continuations_consume_only_the_backslash();
  bracket_lookahead_preserves_the_level_and_delimiter_edges();
  completed_items_keep_their_lookahead();
  Scanner scanner = {0};
  TestLexer test = test_lexer("m\n", 2);
  bool valid[TOKEN_COUNT] = {[NEXT_CALL] = true};
  assert(tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid));
  assert(test.lexer.result_symbol == NEXT_CALL);
  seek(&test, 1);
  assert(
    !tree_sitter_cmake_external_scanner_scan(&scanner, &test.lexer, valid)
  );
  return 0;
}
