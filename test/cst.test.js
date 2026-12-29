import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser } from "./support/parser.js";

test("field lookup returns only direct children across aliased calls, references and issues", () => {
  const parser = createParser();
  const fields = [
    "open",
    "close",
    "name",
    "argument",
    "issue",
    "body",
    "branch",
  ];
  for (const source of [
    "if(x)\nelseif(y)\nelse()\nelse(z)\nendif()",
    "while(x)\nif(y)\nendwhile()\nendblock()",
    "if(unterminated",
    'p("\x24{a@}" \x24{\x24{x@}b:} k"\x24{n}" )',
    'p(\x24{a"b"c} a"\x24{n"x})',
    'p($BAD{x} "$E\\\nNX{$BAD{y}}")',
    "p(\x24{a\0\\q",
    "p()#[[\0]]\nif()#[[\0]]\nendif()#[[\0",
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false);
    const nodes = [root];
    for (const node of nodes) {
      const children = node.children;
      nodes.push(...children);
      for (const name of fields) {
        const direct = children.filter(
          (_, index) => node.fieldNameForChild(index) === name,
        );
        const label = [source, node.type, name].join(" ");
        assert.equal(node.childForFieldName(name)?.id, direct[0]?.id, label);
        assert.deepEqual(
          node.childrenForFieldName(name).map((c) => c.id),
          direct.map((c) => c.id),
          label,
        );
      }
    }
  }
});
