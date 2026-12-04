# M11A actual model/browser capture

Synthetic student only, captured 2026-11-14. See summary.json for the persistent request budget. Requests and responses contain no authorization headers, keys or reasoning_content.

- call-1..4: initial hint turn. Call 3 used a node ID as a source ID and was rejected; call 4 corrected it successfully, but the pre-fix loop exhausted its four-request budget before a final answer.
- call-5..7: a new QA turn after the approved terminal-tool fix. Actual Neo4j and LearnerState reads, a durable question, Python process restart and browser refresh, then one validated terminal plan.
- call-8: a structured, fact-cited candidate interpretation.
- jobs.json / JSONL: application receipts and execution journal, including the failed turn.
- learning-results.json: canonical TS actions and M9 state after both episodes settled and the hypothesis was disputed.

These files are historical one-run evidence, not a reusable online budget reset or a teaching-effect benchmark. tests/curriculum/test_terminal.py replays the real bad/corrected envelopes against real content schemas and disposable Neo4j.
