const assert = require("node:assert/strict");
const { test } = require("node:test");
const { sum } = require("./sum.js");

test("sum adds every number", () => {
  assert.equal(sum([1, 2, 3]), 6);
});
