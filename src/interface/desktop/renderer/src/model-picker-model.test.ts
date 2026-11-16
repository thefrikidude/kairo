import assert from "node:assert/strict";
import test from "node:test";
import { splitModels } from "./model-picker-model.js";

const names = (list: { name: string }[]) => list.map((item) => item.name);
const choice = (name: string) => ({ value: name, name });

test("Claude's list keeps the newest of each family up front and the rest under more", () => {
  const { main, more } = splitModels(
    [
      "Default (recommended)",
      "Opus 5.5",
      "Sonnet 5.5",
      "Fable 5.2",
      "Haiku 5.5",
      "Fable 5.1",
      "Haiku 4.5",
      "Sonnet 5",
      "Opus 5",
      "Fable 5",
      "Opus 4.8",
      "Opus 4.7",
      "Opus 4.6",
      "Sonnet 4.6",
    ].map(choice),
  );
  assert.deepEqual(names(main), ["Opus 5.5", "Sonnet 5.5", "Fable 5.2", "Haiku 5.5"]);
  assert.deepEqual(names(more), [
    "Default (recommended)",
    "Fable 5.1",
    "Haiku 4.5",
    "Sonnet 5",
    "Opus 5",
    "Fable 5",
    "Opus 4.8",
    "Opus 4.7",
    "Opus 4.6",
    "Sonnet 4.6",
  ]);
});

test("a version written before the family works the same way", () => {
  const { main, more } = splitModels(["6 Luna", "5.6 Terra", "5.6 Luna"].map(choice));
  assert.deepEqual(names(main), ["6 Luna", "5.6 Terra"]);
  assert.deepEqual(names(more), ["5.6 Luna"]);
});

test("names that follow no pattern all stay up front", () => {
  const { main, more } = splitModels(["fast", "smart"].map(choice));
  assert.deepEqual(names(main), ["fast", "smart"]);
  assert.deepEqual(more, []);
});
