import assert from 'node:assert/strict'
import { CHUNK, splitReasoning } from '../src/accounts/core/wire.js'

// Ordinary prose containing " thinking" must remain answer text and never latch reasoning mode.
const proseState = { inReasoning: false }
assert.deepEqual(splitReasoning('I am thinking about your question.', proseState), [
  { kind: CHUNK.TEXT, text: 'I am thinking about your question.' },
])
assert.equal(proseState.inReasoning, false)
assert.deepEqual(splitReasoning(' Here is the rest.', proseState), [
  { kind: CHUNK.TEXT, text: ' Here is the rest.' },
])

// Paired DeepSeek thinking delimiters split reasoning and answer text across chunk boundaries.
const tagState = { inReasoning: false }
assert.deepEqual(
  splitReasoning('Hi <｜begin▁of▁thinking｜>step 1', tagState),
  [
    { kind: CHUNK.TEXT, text: 'Hi ' },
    { kind: CHUNK.REASONING, text: 'step 1' },
  ],
)
assert.equal(tagState.inReasoning, true)
assert.deepEqual(
  splitReasoning(' step 2<｜end▁of▁thinking｜>Done!', tagState),
  [
    { kind: CHUNK.REASONING, text: ' step 2' },
    { kind: CHUNK.TEXT, text: 'Done!' },
  ],
)
assert.equal(tagState.inReasoning, false)

console.log('ok wire-split-reasoning-test: 2 cases passed')
