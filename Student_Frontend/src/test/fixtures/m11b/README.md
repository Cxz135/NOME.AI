# M11B captured responses

`overview.json`, `history.json`, and `settings.json` are API response data captured
from the isolated full application during the M11B browser acceptance on 2026-11-15
(Asia/Taipei). The database used the repository's real seed and two admitted electric
field questions. `tutor-demo-student` is a disposable test actor, not a real learner.

The overview was captured after a wrong answer, an offline scripted teaching reply,
a correct answer, and settlement. History is the unconverted calculus seed; settings
was captured after changing the daily goal through the browser. There are no provider
credentials or service tokens in these fixtures. The later HTTP regression run adds
more test episodes; the screenshot therefore contains more records than this capture.

These fixtures verify presentation of a real contract. Real adapters, synchronization,
identity collisions, and retirement are tested in `Student-Backend/test/tutor/`;
the fixture replay is not evidence of an online model run.
