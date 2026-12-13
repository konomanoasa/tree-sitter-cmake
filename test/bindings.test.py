import unittest
from importlib.resources import files
from types import CapsuleType

import tree_sitter_cmake as grammar

from tree_sitter import Language, Parser, Query, QueryCursor


class BindingsTest(unittest.TestCase):
    def test_language_capsule_parses_a_bracket_argument_and_exposes_highlights(
        self,
    ):
        capsule = grammar.language()
        self.assertIsInstance(capsule, CapsuleType)
        language = Language(capsule)
        self.assertEqual(language.name, "cmake")
        source = b"message([=[ok]=])\n"
        root = Parser(language).parse(source).root_node
        self.assertEqual(root.type, "source_file")
        self.assertEqual(root.text, source)
        self.assertFalse(root.has_error)
        query = Query(language, grammar.HIGHLIGHTS_QUERY)
        captures = QueryCursor(query).captures(root)
        self.assertEqual([node.text for node in captures["string"]], [b"ok"])

    def test_package_contains_python_type_files(self):
        package = files(grammar)
        for filename in ("binding.pyi", "py.typed"):
            with self.subTest(filename=filename):
                self.assertTrue(package.joinpath(filename).is_file())


if __name__ == "__main__":
    unittest.main()
