import test from "node:test";
import assert from "node:assert/strict";
import { toAnthropicRequest, OPENING_TURN } from "../src/providers/anthropic.js";

const sys = (content) => ({ role: "system", content });
const user = (content) => ({ role: "user", content });
const bot = (content) => ({ role: "assistant", content });

test("leading system messages become the system field", () => {
  const r = toAnthropicRequest([sys("A"), sys("B"), user("hi")]);
  assert.equal(r.system, "A\n\nB");
  assert.deepEqual(r.messages, [user("hi")]);
});

test("a greeting-first chat gets an opening user turn", () => {
  const r = toAnthropicRequest([sys("S"), bot("Hello!"), user("hey")]);
  assert.deepEqual(r.messages, [user(OPENING_TURN), bot("Hello!"), user("hey")]);
});

test("consecutive same-role turns (group chat) are merged", () => {
  const r = toAnthropicRequest([sys("S"), user("Me: hi"), user("Bob: yo"), bot("ok"), bot("more")]);
  assert.deepEqual(r.messages, [user("Me: hi\n\nBob: yo"), bot("ok\n\nmore")]);
});

test("post-history instructions attach to the final user turn, not the system prompt", () => {
  const r = toAnthropicRequest([sys("S"), user("hi"), bot("hello"), user("again"), sys("Stay in character.")]);
  assert.equal(r.system, "S");
  assert.equal(r.messages.at(-1).role, "user");
  assert.match(r.messages.at(-1).content, /^again\n\n\[Instructions for your next reply\]\nStay in character\.$/);
  assert.equal(r.messages.length, 3);
});

test("continuing (last turn is the assistant's) keeps it as the last turn; late instructions go to system", () => {
  const r = toAnthropicRequest([sys("S"), user("hi"), bot("partial"), sys("late")]);
  assert.equal(r.messages.at(-1).role, "assistant");
  assert.equal(r.system, "S\n\nlate");
});

test("empty messages are dropped", () => {
  const r = toAnthropicRequest([sys("S"), user("hi"), bot("  "), user("")]);
  assert.deepEqual(r.messages, [user("hi")]);
});

test("only system messages still yields a valid conversation", () => {
  const r = toAnthropicRequest([sys("S")]);
  assert.deepEqual(r.messages, [user(OPENING_TURN)]);
});

test("no system text means no system field", () => {
  assert.equal(toAnthropicRequest([user("hi")]).system, undefined);
});
