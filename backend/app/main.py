"""Normal application entry: the self-built kernel owns teaching execution.

Legacy orchestrator/profile libraries remain for historical tests only. They are
not initialized here and no legacy model or learning-write router is mounted.
"""
from tutor_app.server import create_app

app = create_app()
