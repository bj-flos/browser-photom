"""The Asterism panel: sign in to Asterism and pick observations.

Shown only when the dashboard is opened with ``?asterism=true``; otherwise the
widget renders nothing. Even then the page shows only a "Use Asterism" button
until the user clicks it. The front end (``asterism.js``) reads the page's query
string, which the kernel cannot see, and sets ``active``.

Signing in happens entirely in the page: the password, API key and session
tokens stay in ``asterism.js`` and are sent only to the chosen Asterism
server. They are never traits, so they never reach the kernel. What the kernel
is told is the server (``instance``), who is signed in (``user``) and which of
their observations they picked (``selected``), for the steps that follow.

``_esm`` and ``_css`` are the files' text, for the reason given in
``dropzone.py``.
"""

from pathlib import Path

import anywidget
import traitlets

_ESM = Path(__file__).with_name("asterism.js").read_text(encoding="utf-8")
_CSS = Path(__file__).with_name("asterism.css").read_text(encoding="utf-8")


class AsterismPanel(anywidget.AnyWidget):
    """Asterism sign-in and observation picker, active with ?asterism=true."""

    _esm = _ESM
    _css = _CSS
    # Set by the page: True when the URL carries ?asterism=true.
    active = traitlets.Bool(False).tag(sync=True)
    # The Asterism server signed in to, as an origin
    # (https://scheduler.first-light-systems.com); "" before sign-in.
    instance = traitlets.Unicode("").tag(sync=True)
    # Who is signed in: {"id", "name", "username"}; {} when signed out.
    user = traitlets.Dict().tag(sync=True)
    # The signed-in user's AAVSO observer code from their Asterism profile
    # (``aavso_observer_code``); "" when the profile has none. The view
    # copies it into the form's observer-code field, where the user can
    # still change it.
    observer_code = traitlets.Unicode("").tag(sync=True)
    # The site of the picked observations' observatory: {"observatory",
    # "latitude", "longitude", "elevation"} (numbers or None); {} when
    # nothing is picked or the picks span more than one observatory. Copied
    # into the form like the observer code.
    site = traitlets.Dict().tag(sync=True)
    # The observations picked, newest first: dicts with id, name, targets,
    # status, created_at, observatory, site, project, files, bytes.
    selected = traitlets.List(traitlets.Dict()).tag(sync=True)
