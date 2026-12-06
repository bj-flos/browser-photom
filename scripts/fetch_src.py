"""
Clone or update one of the source checkouts environment.yml installs from.

Used by the ``fetch-*`` pixi tasks in place of a shell one-liner, so the same
task runs on Linux, macOS and Windows (pixi's task shell has no ``test``).

Usage::

    python scripts/fetch_src.py <url> <directory>             # pull --ff-only
    python scripts/fetch_src.py <url> <directory> --rev <sha> # fetch, checkout

The checkout is cloned only when ``<directory>`` is missing. Otherwise the
pull, fetch or checkout runs as is and a failure (a dirty tree, an unfetched
commit) stops the task with git's own error, rather than being hidden behind
a clone that fails on "destination path already exists".

Clones are full, not shallow, so hatch-vcs sees the tags.
"""

import argparse
import subprocess
import sys
from pathlib import Path


def git(*args):
    """Run git with ``args``, echoing the command; exit on failure."""
    print("+ git " + " ".join(args), flush=True)
    result = subprocess.run(["git", *args], check=False)
    if result.returncode != 0:
        sys.exit(result.returncode)


def main(argv=None):
    """Clone ``url`` into ``directory`` if missing, then update or pin it."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("url")
    parser.add_argument("directory", type=Path)
    parser.add_argument(
        "--rev",
        help="check out this commit (detached HEAD) instead of pulling",
    )
    args = parser.parse_args(argv)

    if not args.directory.is_dir():
        git("clone", args.url, str(args.directory))
    if args.rev:
        git("-C", str(args.directory), "fetch")
        git("-C", str(args.directory), "checkout", args.rev)
    else:
        git("-C", str(args.directory), "pull", "--ff-only")


if __name__ == "__main__":
    main()
