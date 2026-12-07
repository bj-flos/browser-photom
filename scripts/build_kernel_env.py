"""
Build the kernel's emscripten environment on Windows, with the Unix layout.

Used by the win-64 ``build`` and ``build-dash`` tasks, which then hand the
result to jupyterlite-xeus with ``--XeusAddon.prefix``. On Linux and macOS
jupyterlite-xeus builds the environment itself and this script is not used.

Why: micromamba lays out noarch: python packages for the *host* platform, so
on Windows it puts them in ``Lib/site-packages`` even with
``--platform=emscripten-wasm32``. The kernel's Python only looks in
``lib/python3.X/site-packages``, where the compiled packages and the pip:
packages go, and fails with ``No module named 'xeus_python_shell'``.
jupyterlite-xeus packs the environment straight after creating it, so this
script creates it the same way (the same jupyterlite-xeus function, from
environment.yml), moves those packages into place, and rewrites the file
lists in ``conda-meta`` that empack packs each package from.

It also points micromamba's TLS at the Windows trust store (see
``use_windows_trust_store``), so the build works on a machine whose TLS is
intercepted, the same reason ``scripts/asterism_dev_proxy.mjs`` runs node
with ``--use-system-ca``.

Usage::

    python scripts/build_kernel_env.py environment.yml kernel-env

The environment is created in ``<root>/envs/<name>``, ``<name>`` being the
``name:`` in the environment file; any earlier one there is removed first.
"""

import argparse
import json
import os
import shutil
import sys
from pathlib import Path

import yaml
from jupyterlite_xeus.create_conda_env import create_conda_env_from_env_file

WINDOWS_SITE_PACKAGES = "Lib/site-packages/"


def python_version(prefix):
    """Return the environment's Python as ``"3.X"``, from its conda-meta."""
    metas = sorted((prefix / "conda-meta").glob("python-3.*.json"))
    if not metas:
        sys.exit(f"no python package in {prefix / 'conda-meta'}")
    major, minor = json.loads(metas[0].read_text(encoding="utf-8"))["version"].split(".")[:2]
    return f"{major}.{minor}"


def fix_layout(prefix):
    """
    Move noarch packages from ``Lib/site-packages`` to ``lib/python3.X``.

    Returns the number of package records rewritten.
    """
    unix_site_packages = f"lib/python{python_version(prefix)}/site-packages/"

    def relocate(path):
        normalized = path.replace("\\", "/")
        if normalized.startswith(WINDOWS_SITE_PACKAGES):
            return unix_site_packages + normalized[len(WINDOWS_SITE_PACKAGES):]
        return path

    rewritten = 0
    for meta_path in sorted((prefix / "conda-meta").glob("*.json")):
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        files = meta.get("files", [])
        moved = [relocate(f) for f in files]
        if moved == files:
            continue
        for old, new in zip(files, moved):
            if old == new:
                continue
            src, dest = prefix / old, prefix / new
            dest.parent.mkdir(parents=True, exist_ok=True)
            if src.exists() or src.is_symlink():
                src.replace(dest)
        meta["files"] = moved
        for entry in meta.get("paths_data", {}).get("paths", []):
            entry["_path"] = relocate(entry["_path"])
        meta_path.write_text(json.dumps(meta), encoding="utf-8")
        rewritten += 1

    # Whatever is left there belonged to no package record; it would never
    # be packed, so it is only removed to keep the prefix honest.
    leftover = prefix / WINDOWS_SITE_PACKAGES
    if leftover.is_dir() and not any(p.is_file() for p in leftover.rglob("*")):
        shutil.rmtree(leftover)
    return rewritten


def use_windows_trust_store(root):
    """
    Point micromamba's TLS at the Windows trust store; return the bundle path.

    micromamba ships its own CA set and does not read the Windows certificate
    store, so on a machine whose TLS is intercepted (a filtering proxy or
    anti-virus, whose root lives only in the Windows store) it cannot fetch
    repodata from prefix.dev and dies with "SSL peer certificate ... was not
    OK". Export the Windows ROOT and CA stores to a PEM and hand it to
    micromamba through the ``SSL_CERT_FILE`` / ``*_CA_BUNDLE`` / ``*_SSL_VERIFY``
    variables its libcurl and the conda tooling read. Verification stays on,
    now against the OS trust, as node's ``--use-system-ca`` does for the dev
    proxy. A variable already set in the environment is left alone, so an
    explicit override wins. No-op (returns None) off Windows or when the store
    cannot be read.
    """
    if sys.platform != "win32":
        return None
    import ssl  # Windows-only API; imported here so the module loads anywhere.

    pems = []
    for store in ("ROOT", "CA"):
        try:
            for cert, encoding, _trust in ssl.enum_certificates(store):
                if encoding == "x509_asn":
                    pems.append(ssl.DER_cert_to_PEM_cert(cert))
        except (OSError, ValueError):
            continue
    if not pems:
        return None
    root.mkdir(parents=True, exist_ok=True)
    bundle = root / "windows-ca-bundle.pem"
    bundle.write_text("".join(pems), encoding="ascii")
    for name in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
                 "MAMBA_SSL_VERIFY", "CONDA_SSL_VERIFY"):
        os.environ.setdefault(name, str(bundle))
    return bundle


def main(argv=None):
    """Create the environment from the file, then fix its layout."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("env_file", type=Path)
    parser.add_argument("root", type=Path, help="micromamba root prefix")
    args = parser.parse_args(argv)

    env_file = args.env_file.resolve()
    content = yaml.safe_load(env_file.read_text(encoding="utf-8"))
    root = args.root.resolve()
    prefix = root / "envs" / content["name"]
    if prefix.exists():
        shutil.rmtree(prefix)

    bundle = use_windows_trust_store(root)
    if bundle:
        print(f"TLS: using the Windows trust store ({bundle})")

    create_conda_env_from_env_file(root, content, env_file.parent)
    count = fix_layout(prefix)
    print(f"{prefix}: moved {count} noarch packages into the Unix layout")


if __name__ == "__main__":
    main()
