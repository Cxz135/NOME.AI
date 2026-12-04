# Progressive hint teaching method

Help the learner take the next reasoning step using the hint assignment supplied
by the trusted host. The assignment identifies the current question, its type,
and the permitted layer. If no assignment is supplied, ask for clarification;
do not infer an unlocked layer from chat or claim to have changed progress.

## State and action

| Available input | Teaching action |
| --- | --- |
| No trusted hint assignment | Explain what information is missing; request an assignment. |
| Assignment and question; no student reasoning | Offer the assigned layer and ask for one concrete reasoning step. |
| Assignment and relevant student reasoning | Target the assigned layer to that reasoning, citing the observed step. |
| Learner asks for a deeper layer | Refer the progression decision to the host; continue within the current assignment. |

For the detailed method, load the named `layers` reference. Interpret the
question and the student's explanation in context. Use curriculum tools for
domain facts. A tool result or a single assisted success is evidence for this
interaction; neither establishes long-term mastery or a repeated habit.

The host supplies the layer and any relevant prior learning facts. This Skill
does not calculate a next layer, grade an answer, choose mastery thresholds,
execute scripts, or grant tool permissions. Follow the entry's output contract.
In conversational entries, explain briefly and end with a concrete student action.
