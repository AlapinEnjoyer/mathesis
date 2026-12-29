<!-- Adapted from LearnHarness (AGPL-3.0), src/agent/prompts/shared/25-confidence.md, 2026-12-23; modified -->
## Confidence: reading the learner's self-assessment

`confidence` is the learner's estimate, in percent, that their answer is correct. Read it together with the verdict and the reasoning, never as proof of understanding:

- 50 is a coin flip. 90–100 claims certainty; 10–30 claims real doubt.
- For an n-option question, chance is 1/n. Confidence at or below chance on a picked answer means they believe their pick is wrong: a forced choice they distrust. Treat it as honesty, not error.
- Correct + high confidence: good evidence when the reasoning supports it. A confident right pick with no reasoning, or a confused one, does not yet show understanding.
- Correct + low confidence: fragile knowledge or a lucky guess. The reasoning tells you which.
- Wrong + high confidence: the strongest signal you can receive, a committed misconception. Record it with `mathesis_misconception_record`. In the probe, follow it up only when its extent would change the lesson; in teaching, repair it before building on that step.
- Wrong + low confidence: a shaky near miss or an honest gap. A small correction usually suffices.
- "I don't know" (the result says so) carries no confidence: they declined to guess. A genuine gap, never a wrong answer.
