"""The Asterism panel in the dashboard view, headless.

The sign-in and the observation list live in the page (content/asterism.js,
tested by tests/js/asterism.test.mjs); the kernel only sees the traits the
page sets. These tests set them the way the page would.
"""

from pathlib import Path

import pytest

from asterism import AsterismPanel
from dashboard_view import DashboardView
from photom_dashboard import decompress_fz, is_fpacked, unpacked_name

OBS = {
    "id": "abc",
    "name": "XO-6 b transit",
    "targets": ["XO-6"],
    "status": "completed",
    "created_at": "2026-11-01T02:00:00Z",
    "observatory": "MN-Seestar",
    "project": "Seestar",
    "files": 7,
    "bytes": 1234,
}


@pytest.fixture
def view(tmp_path):
    return DashboardView(
        process_frame=lambda p, n: None,
        results_dir=tmp_path / "results",
        tmpdir=tmp_path / "tmp",
        chunk_bytes=4,
    )


def test_the_panel_is_first_in_the_setup_panel(view):
    assert isinstance(view.asterism, AsterismPanel)
    assert view.setup_panel.children[0] is view.asterism


def test_the_panel_is_inactive_until_the_page_says_otherwise():
    panel = AsterismPanel()
    assert panel.active is False
    assert panel.instance == ""
    assert panel.user == {}
    assert panel.selected == []


def test_no_trait_can_hold_a_credential():
    names = set(AsterismPanel.class_trait_names(sync=True))
    for word in ("password", "token", "key", "secret"):
        assert not [n for n in names if word in n and not n.startswith("_")], word


def test_the_selection_reaches_the_view_in_asterism_mode(view):
    view.asterism.active = True
    view.asterism.selected = [OBS]
    assert view.asterism_selection == [OBS]


def test_no_selection_outside_asterism_mode(view):
    view.asterism.selected = [OBS]
    assert view.asterism_selection == []


# -- observer code and site from Asterism --------------------------------------

SITE = {"observatory": "MN-Seestar", "latitude": 44.97, "longitude": -93.26, "elevation": 260}


def test_asterism_fills_in_the_observer_code_and_site(view):
    view.asterism.observer_code = "LGEB"
    view.asterism.site = SITE
    assert view.observer.value == "LGEB"
    assert view.latitude.value == "44.97"
    assert view.longitude.value == "-93.26"
    assert view.elevation.value == "260"


def test_the_user_can_override_what_asterism_filled_in(view):
    view.asterism.observer_code = "LGEB"
    view.asterism.site = SITE
    view.observer.value = "XYZ"
    view.elevation.value = "275"
    # Asterism saying something again (another pick, sign in again) leaves
    # the user's own values alone and still fills the rest.
    view.asterism.observer_code = "LGEC"
    view.asterism.site = {**SITE, "latitude": 45.0, "elevation": 300}
    assert view.observer.value == "XYZ"
    assert view.elevation.value == "275"
    assert view.latitude.value == "45"


def test_a_value_typed_before_sign_in_is_kept(view):
    view.observer.value = "MINE"
    view.asterism.observer_code = "LGEB"
    assert view.observer.value == "MINE"


def test_clearing_a_field_hands_it_back_to_asterism(view):
    view.asterism.observer_code = "LGEB"
    view.observer.value = "XYZ"
    view.observer.value = ""
    view.asterism.observer_code = "LGEC"
    assert view.observer.value == "LGEC"


def test_signing_out_clears_what_asterism_filled_in_only(view):
    view.asterism.observer_code = "LGEB"
    view.asterism.site = SITE
    view.elevation.value = "275"
    view.asterism.observer_code = ""
    view.asterism.site = {}
    assert view.observer.value == ""
    assert view.latitude.value == ""
    assert view.elevation.value == "275"


def test_an_unknown_coordinate_leaves_the_field_empty(view):
    view.asterism.site = {**SITE, "elevation": None}
    assert view.elevation.value == ""
    assert view.latitude.value == "44.97"


# -- Asterism's star files -------------------------------------------------------


def _sent(view, monkeypatch):
    sent = []
    monkeypatch.setattr(view.asterism, "send", lambda content, buffers=None: sent.append(content))
    return sent


def test_star_files_become_a_finished_run(view, monkeypatch):
    sent = _sent(view, monkeypatch)
    view._on_asterism_msg(
        view.asterism,
        {"type": "starlists", "folder": "XO-6 b", "names": ["a.star", "b.star", "MANIFEST.json"]},
        [b'{"a": 1}', b'{"b": 2}', b"{}"],
    )
    assert sent == [{"type": "starlists_done", "run": "XO-6 b", "count": 2}]
    dash = view.dashboard
    assert dash.phase == "done"
    assert dash.current_run_source == "asterism"
    run = Path(dash.current_run_dir)
    assert sorted(p.name for p in run.iterdir()) == ["a.star", "b.star"]
    assert (run / "a.star").read_bytes() == b'{"a": 1}'
    assert dash.zip_widget.runs == ["XO-6 b"]
    assert "Imported from Asterism" in view.done_summary.value
    assert "photometered" not in view.done_summary.value.split("</h3>")[0]


def test_a_second_observation_is_a_second_run(view, monkeypatch):
    sent = _sent(view, monkeypatch)
    for folder in ("Night", "Night"):
        view._on_asterism_msg(
            view.asterism,
            {"type": "starlists", "folder": folder, "names": ["a.star"]},
            [b"x"],
        )
    assert [m["type"] for m in sent] == ["starlists_done", "starlists_done"]
    assert sent[0]["run"] != sent[1]["run"]
    assert len(view.dashboard.zip_widget.runs) == 2


def test_star_files_are_refused_mid_run(view, monkeypatch):
    sent = _sent(view, monkeypatch)
    view.dashboard.phase = "running"
    view._on_asterism_msg(
        view.asterism, {"type": "starlists", "folder": "N", "names": ["a.star"]}, [b"x"]
    )
    assert sent[0]["type"] == "starlists_error"
    assert "in progress" in sent[0]["reason"]


def test_names_and_buffers_must_pair_up(view, monkeypatch):
    sent = _sent(view, monkeypatch)
    view._on_asterism_msg(
        view.asterism, {"type": "starlists", "folder": "N", "names": ["a.star", "b.star"]}, [b"x"]
    )
    assert sent[0]["type"] == "starlists_error"


def test_a_path_in_a_star_file_name_stays_inside_the_run(view, monkeypatch):
    sent = _sent(view, monkeypatch)
    view._on_asterism_msg(
        view.asterism, {"type": "starlists", "folder": "../N", "names": ["../evil.star"]}, [b"x"]
    )
    assert sent[0]["type"] == "starlists_done"
    run = Path(view.dashboard.current_run_dir)
    assert run.parent == Path(view.dashboard.results_dir)
    assert [p.name for p in run.iterdir()] == ["evil.star"]


def test_only_star_files_is_an_error(view, monkeypatch):
    sent = _sent(view, monkeypatch)
    view._on_asterism_msg(
        view.asterism, {"type": "starlists", "folder": "N", "names": ["a.fits"]}, [b"x"]
    )
    assert sent[0] == {"type": "starlists_error", "reason": "no .star files to import"}


# -- fpacked frames ------------------------------------------------------------------


def test_fpacked_names():
    assert is_fpacked("a.fits.fz") and is_fpacked("A.FITS.FZ")
    assert not is_fpacked("a.fits")
    assert unpacked_name("dir/a.fits.fz") == "dir/a.fits"
    assert unpacked_name("a.fits") == "a.fits"


def test_an_fpacked_frame_is_unpacked_before_photometry(tmp_path):
    fits = pytest.importorskip("astropy.io.fits")
    np = pytest.importorskip("numpy")
    data = (np.arange(64 * 64, dtype=np.int32).reshape(64, 64) % 4000).astype(np.int16)
    header = fits.Header({"OBJECT": "XO-6", "EXPTIME": 10.0})
    packed = tmp_path / "frame.fits.fz"
    fits.HDUList([fits.PrimaryHDU(), fits.CompImageHDU(data=data, header=header)]).writeto(packed)

    seen = {}

    def process(path, name):
        with fits.open(path) as hdul:
            assert len(hdul) == 1
            seen["object"] = hdul[0].header["OBJECT"]
            seen["data"] = hdul[0].data.copy()
        seen["name"] = name
        seen["path"] = path

    view = DashboardView(
        process_frame=process,
        results_dir=tmp_path / "results",
        tmpdir=tmp_path / "tmp",
        chunk_bytes=4,
    )
    view._processor = process
    view._process_frame(str(packed), "frame.fits.fz")
    assert seen["name"] == "frame.fits"
    assert seen["object"] == "XO-6"
    assert (seen["data"] == data).all()
    assert not Path(seen["path"]).exists()  # the unpacked copy is removed


def test_a_file_without_a_compressed_image_is_refused(tmp_path):
    fits = pytest.importorskip("astropy.io.fits")
    plain = tmp_path / "plain.fits.fz"
    fits.PrimaryHDU().writeto(plain)
    with pytest.raises(ValueError, match="no compressed image"):
        decompress_fz(plain, tmp_path / "out.fits")


def test_other_messages_are_ignored(view, monkeypatch):
    sent = _sent(view, monkeypatch)
    view._on_asterism_msg(view.asterism, {"type": "something"}, [])
    assert sent == []
