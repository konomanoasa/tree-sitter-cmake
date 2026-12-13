import cmake from "@konomanoasa/tree-sitter-cmake";
import Parser from "tree-sitter";

export function createParser() {
  const parser = new Parser();
  parser.setLanguage(cmake);
  return parser;
}
